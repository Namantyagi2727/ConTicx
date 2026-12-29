// The server side of the break-it page, through its real routes.
//
// The page promises to show what really happened. So every step is compared
// with the three places that know: Postgres, Redis and the stand-in for Stripe,
// read at the moment the step is saved. The texts are checked too: whatever a
// sentence claims must be true then, also when something goes wrong.
//
//   BREAK_IT_ALL=1     breaks each scenario at every single call, not at a few
//   BREAK_IT_ALL=2/4   the second quarter of that, for several runs side by side
//   CHAOS_SEED         repeats a run's choice of calls

import { createHash, randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { GET as readRunRoute } from "@/app/api/break-it/[runId]/route";
import { GET as overviewRoute, POST as startRoute } from "@/app/api/break-it/route";
import { GET as readOrder } from "@/app/api/orders/[id]/route";
import { GET as readRefund, POST as postRefund } from "@/app/api/orders/[id]/refund/route";
import { GET as orderStatus } from "@/app/api/orders/[id]/status/route";
import { GET as myTickets, POST as bookRoute } from "@/app/api/orders/route";
import { POST as webhook } from "@/app/api/webhooks/stripe/route";
import { payAsBuyer } from "@/lib/break-it";
import { SCENARIOS, type RunView, type ScenarioId, type StepView } from "@/lib/break-it-scenarios";
import { lastCheck, runDailyCheck } from "@/lib/daily-check";
import { hashGuestCredential } from "@/lib/guest-session";
import { forgetInstallation } from "@/lib/installation";
import { closePaymentOrder, openPaymentOrder, savePaymentId } from "@/lib/payment-orders";
import { clientKey } from "@/lib/rate-limit";
import type { Order } from "@/lib/types";
import { expectBooksMatchStripe } from "../helpers/books";
import { Chaos, DEAD, outside, Random, type Crash, type Service } from "../helpers/chaos";
import { adminDb, emptyTestDatabase } from "../helpers/database";
import { waitFor } from "../helpers/faults";
import { createOwnedOrder, guestRequest, newGuest, orderRequest } from "../helpers/guest";
import { makeOrder } from "../helpers/orders";
import { flushTestRedis, makeTestRedis } from "../helpers/redis";
import { signedEvent, signedRefundEvent } from "../helpers/webhook";
import { TEST_APP_ORIGIN } from "../setup/constants";
import { getFake } from "../setup/integration";

const LATER = () => Date.now() + 20 * 60 * 1000;
const IDS = SCENARIOS.map((s) => s.id);
type FetchInput = Parameters<typeof fetch>[0];

async function start(cookie: string | null, scenario: string, runId: string = randomUUID(), ip?: string) {
  const request = guestRequest("/api/break-it", { method: "POST", cookie, body: { scenario, runId } });
  if (ip) request.headers.set("x-forwarded-for", ip);
  const res = await startRoute(request);
  return { status: res.status, body: await res.json() };
}

async function read(cookie: string, runId: string) {
  const res = await readRunRoute(guestRequest(`/api/break-it/${runId}`, { cookie }), { params: Promise.resolve({ runId }) });
  return { status: res.status, body: await res.json() };
}

// The page's own pauses (400 and 500 ms) shortened, everything else untouched.
const realTimeout = globalThis.setTimeout;
function shortPauses(): void {
  globalThis.setTimeout = ((act: () => void, ms?: number, ...rest: unknown[]) =>
    realTimeout(act, ms === 400 || ms === 500 ? 2 : ms, ...(rest as []))) as typeof setTimeout;
}

// Redis keys without an expiry date, ids left out.
async function keptForGood(expected: string[]): Promise<string[]> {
  const redis = makeTestRedis();
  const kept: string[] = [];
  for (const key of await redis.keys("*")) {
    if ((await redis.ttl(key)) === -1 && !expected.includes(key)) kept.push(key.replace(/[0-9a-f-]{36,64}/g, "*"));
  }
  return [...new Set(kept)].sort();
}

function wrapFetch(around: (url: string, body: string, method: string, go: () => Promise<Response>) => Promise<Response>): void {
  const real = globalThis.fetch;
  globalThis.fetch = (input: FetchInput, init?: RequestInit) =>
    around(
      typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
      typeof init?.body === "string" ? init.body : "",
      init?.method ?? "GET",
      () => real(input, init)
    );
}

// ---------------------------------------------------------------------------
// What really happened, noted beside the run.
// ---------------------------------------------------------------------------

interface Truth {
  entries: number[];
  accounts: Record<string, number>;
  orderStatus: string;
  validTickets: number;
  seatsLeft: number;
  paidAtStripe: boolean;
  kinds: string[]; // of the entries, in the same order
  payments: number; // of this order at Stripe, paid or not
  unbooked: number; // movements at Stripe that the books don't have
  refunds: { moved: boolean; waiting: boolean }[]; // at Stripe
}

async function truthOf(runId: string): Promise<Truth> {
  const redis = makeTestRedis();
  const [row] = await adminDb()`
    select o.order_id, s.valid_tickets,
           (select coalesce(json_agg(e.id order by e.id), '[]') from conticx.entry e where e.order_id = o.order_id) as entries,
           (select coalesce(json_object_agg(account, cents), '{}') from (
              select l.account, sum(l.amount_cents) as cents from conticx.entry e join conticx.line l on l.entry_id = e.id
               where e.order_id = o.order_id group by l.account) x) as accounts, o.stripe_payment_id
      from conticx.payment_order o join conticx.order_statement s using (order_id)
     where o.event_id = ${`break-it-${runId}`}`;
  // Looked up in Redis itself: the order exists there, and holds seats, a
  // moment before Postgres has a row for it.
  const keys = await redis.keys("order:*");
  const orders = keys.length > 0 ? await redis.mget<(Order | null)[]>(...keys) : [];
  const order = orders.find((o) => o?.eventId === `break-it-${runId}`) ?? null;
  const seats = await redis.get<number>(`inventory:break-it-${runId}:GA`);
  const booked = await adminDb()`select stripe_txn_id, kind from conticx.entry where order_id = ${row?.order_id ?? null}::uuid order by id`;
  const refunds = getFake().allRefunds().filter((x) => x.payment_intent === row?.stripe_payment_id);
  const sources = [`ch_${String(row?.stripe_payment_id).slice(3)}`, ...refunds.map((x) => x.id)];
  const moved = getFake().allMovements().filter((m) => sources.includes(m.source));
  return {
    kinds: booked.map((e) => e.kind),
    payments: getFake().allPayments().filter((p) => p.metadata.order_id === row?.order_id).length,
    unbooked: moved.filter((m) => !booked.some((e) => e.stripe_txn_id === m.id)).length,
    refunds: refunds.map((x) => ({ moved: x.balance_transaction !== null, waiting: x.status === "pending" })),
    entries: row?.entries ?? [],
    accounts: row?.accounts ?? {},
    orderStatus: order?.status ?? "none",
    validTickets: row?.valid_tickets ?? 0,
    seatsLeft: seats ?? 10,
    paidAtStripe: row?.stripe_payment_id ? getFake().getPayment(row.stripe_payment_id)?.status === "succeeded" : false,
  };
}

class Witness {
  readonly steps = new Map<number, Truth>(); // by step number, at the moment it was saved
  readonly confirms: number[] = []; // what Stripe answered to each attempt to pay
  readonly messages: number[] = []; // what our handler answered to each message
  readonly delivered: string[] = []; // the event ids of those messages, in order
  readonly written = new Map<string, string>(); // Stripe's messages we read: id and type
  private said = 0;
  readonly messagesByStep = new Map<number, number[]>();
  readonly confirmsByStep = new Map<number, number[]>();
  private paid = 0;

  install(): void {
    for (const level of ["log", "info", "warn", "error"] as const) {
      vi.spyOn(console, level).mockImplementation((line: unknown) => {
        try {
          const entry = JSON.parse(String(line)) as { op?: string; status?: number; webhookEventId?: string };
          if (entry.op === "webhook.receive" && entry.status) {
            this.messages.push(entry.status);
            this.delivered.push(entry.webhookEventId ?? "");
          }
        } catch {
          // not one of our log lines
        }
      });
    }
    wrapFetch(async (url, body, method, go) => {
      const saved = method === "POST" ? savedRun(body) : null;
      if (saved && saved.steps.length > 0 && !this.steps.has(saved.steps.length)) {
        const n = saved.steps.length;
        this.messagesByStep.set(n, this.messages.slice(this.said));
        this.confirmsByStep.set(n, this.confirms.slice(this.paid));
        [this.said, this.paid] = [this.messages.length, this.confirms.length];
        this.steps.set(n, await outside(() => truthOf(saved.id)));
      }
      const res = await go();
      if (url.endsWith("/confirm")) this.confirms.push(res.status);
      if (url.includes("/v1/events") && res.ok) {
        const { data } = (await res.clone().json()) as { data: { id: string; type: string }[] };
        for (const event of data) this.written.set(event.id, event.type);
      }
      return res;
    });
  }
}

// The run inside a Redis request that saves one.
function savedRun(body: string): RunView | null {
  if (!body.includes('"break_it:')) return null;
  const parsed = JSON.parse(body) as unknown[];
  const commands = (Array.isArray(parsed[0]) ? parsed : [parsed]) as unknown[][];
  const set = commands.find((c) => String(c[0]).toLowerCase() === "set" && String(c[1]).startsWith("break_it:"));
  return set ? (JSON.parse(String(set[2])) as { view: RunView }).view : null;
}

// Every claim of a run that isn't true. Empty when the page is honest.
async function lies(run: RunView, seen: Witness): Promise<string[]> {
  const found: string[] = [];
  const lie = (step: StepView | null, what: string) => found.push(`${run.scenario}, ${step ? `"${step.title}"` : "the run"}: ${what}`);
  const [requests] = await adminDb()`
    select count(*)::int as n, count(*) filter (where status = 'open')::int as open from conticx.refund_request`;
  const listed = new Set<number>();

  for (const [i, step] of run.steps.entries()) {
    const truth = seen.steps.get(i + 1);
    const messages = seen.messagesByStep.get(i + 1) ?? [];
    const confirms = seen.confirmsByStep.get(i + 1) ?? [];
    const says = (text: RegExp) => text.test(step.detail);
    if (truth) {
      const { after } = step;
      for (const key of ["orderStatus", "validTickets", "seatsLeft"] as const) {
        if (after[key] !== truth[key]) lie(step, `${key} is ${truth[key]}, it says ${after[key]}`);
      }
      for (const { account, cents } of after.accounts) {
        if (cents !== (truth.accounts[account] ?? 0)) lie(step, `${account} is ${truth.accounts[account] ?? 0}, it says ${cents}`);
      }
      const added = truth.entries.filter((id) => !listed.has(id));
      if (added.join() !== step.newEntryIds.join()) lie(step, `${added.length} new entries, it lists ${step.newEntryIds.length}`);
      const before = truth.kinds.slice(0, truth.entries.length - added.length);
      const now = truth.kinds.slice(before.length);
      added.forEach((id) => listed.add(id));

      // What a sentence says about entries, the refund and its money.
      const claims: [RegExp, boolean, string][] = [
        [/goes? into the books|payment is written/, now.includes("sale"), "says the payment is written down now"],
        [/both entries are written/i, now.join() === "sale,refund", "says both entries are written"],
        [/now the refund follows/, before.includes("sale") && now.includes("refund"), "says the refund follows"],
        [/One was paid back/, truth.kinds.includes("refund"), "says one was paid back"],
        [/money has not left/, truth.refunds.some((x) => x.waiting && !x.moved), "says the refund's money still waits"],
        [/The money goes back at Stripe/, truth.refunds.length === 1, "says there is a refund at Stripe"],
        [/refused to pay back/, truth.refunds.length === 0, "says Stripe refused to pay back"],
        [/booked already|in our books already|our books know the payment|in the books already|The payment is in our books/,
          truth.kinds.includes("sale"), "says the payment is booked"],
        [/Everything was in the books already|nothing left to write down|nothing new/,
          now.length === 0 && truth.unbooked === 0, "says nothing was left to write down"],
        [/What was missing is written down/, now.length > 0, "says something was written down"],
        [/the order has one payment, and it is paid/, truth.payments === 1 && truth.paidAtStripe, "says there is one paid payment"],
        [/one ticket is held/, truth.seatsLeft === 9 && truth.orderStatus !== "none", "says one ticket is held"],
        [/The seats are held/, truth.seatsLeft < 10 && truth.orderStatus === "pending", "says the seats are held"],
        [/the tickets are valid|the ticket is valid/, truth.validTickets > 0, "says there are valid tickets"],
      ];
      for (const [text, holds, claim] of claims) {
        if (says(text) && !holds) lie(step, `${claim}; the books have ${truth.kinds.join(", ") || "nothing"}, new: ${now.join(", ") || "nothing"}`);
      }

      if (says(/nothing is in our books yet|books are still empty|written down nothing/) && truth.entries.length > 0) {
        lie(step, "says nothing is booked, but it is");
      }
      if (says(/there is no ticket/) && truth.validTickets > 0) lie(step, "says there is no ticket, but there is");
      if (says(/The money is at Stripe now|The buyer has paid/) && !truth.paidAtStripe) lie(step, "says it is paid, but it isn't");
      if (says(/did not go through/) && truth.paidAtStripe) lie(step, "says the card did not go through, but it paid");
      if (says(/could not be booked/) && truth.entries.length > 0) lie(step, "says it could not be booked, but it is");
      if (says(/One entry, one ticket|in the books once/) && !(truth.entries.length === 1 && truth.validTickets === 1)) {
        lie(step, `says one entry and one ticket, there are ${truth.entries.length} and ${truth.validTickets}`);
      }
    }
    step.newEntryIds.forEach((id) => listed.add(id));
    if (!truth) continue; // this step's own save failed, so nobody took notes
    const accepted = messages.filter((m) => m === 200).length;
    if (says(/Both were accepted/) && accepted < 2) lie(step, `says both messages were accepted, the answers were ${messages.join(", ")}`);
    if (step.simulated && step.outcome === "nothing_new" && accepted < 1) lie(step, `says accepted, the answer was ${messages.join(", ")}`);
    if (says(/turned the other away/)) {
      const taken = confirms.filter((c) => c === 200).length;
      if (confirms.length !== 2 || taken !== 1 || !confirms.some((c) => c >= 400 && c < 500)) {
        lie(step, `says Stripe took one payment and turned one away, its answers were ${confirms.join(", ")}`);
      }
    }
    if (says(/no tickets left to return/) && requests.n !== 1) lie(step, `says one request was turned away, ${requests.n} were taken`);
    if (says(/still on its way at Stripe/) && requests.open === 0 && !getFake().allRefunds().some((r) => r.status === "pending")) {
      lie(step, "says a refund is on its way, but there is none");
    }
  }
  if (run.status === "done" && !(run.verdict?.balanced && run.verdict.matchesStripe)) lie(null, "done, but it doesn't add up");
  if (run.status !== "done" && run.verdict !== null) lie(null, `${run.status}, but it has a verdict`);
  if (run.status === "failed" && run.steps.length > 0 && run.steps.at(-1)!.outcome !== "stopped") lie(null, "failed, but the last step doesn't say so");
  return found;
}

// ---------------------------------------------------------------------------

beforeEach(() => {
  shortPauses();
});
afterEach(() => {
  globalThis.setTimeout = realTimeout;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

// title, simulated, outcome, new entries, order, valid tickets, seats left
type Row = [string, boolean, StepView["outcome"], string[], string, number, number];
const BOOK: Row = ["Book", false, "ok", [], "pending", 0, 9];
const PAY: Row = ["Pay", false, "ok", [], "pending", 0, 9];
const EXPECTED: Record<ScenarioId, Row[]> = {
  pay_twice: [
    ["Book, twice at once", false, "ok", [], "pending", 0, 9],
    ["Pay, twice at once", false, "refused", [], "pending", 0, 9],
    ["Write it down, twice at once", false, "ok", ["sale"], "succeeded", 1, 9],
  ],
  same_message_twice: [
    BOOK,
    PAY,
    ["Stripe writes its message", false, "ok", [], "pending", 0, 9],
    ["Two copies arrive at once", true, "ok", ["sale"], "succeeded", 1, 9],
    ["A third copy arrives later", true, "nothing_new", [], "succeeded", 1, 9],
  ],
  wrong_order: [
    BOOK,
    PAY,
    ["Refund, before we know of the payment", false, "ok", [], "pending", 0, 9],
    ["Stripe writes both messages", false, "ok", [], "pending", 0, 9],
    ["The refund message arrives first", true, "ok", ["sale", "refund"], "refunded", 0, 10],
    ["The payment message arrives last", true, "nothing_new", [], "refunded", 0, 10],
  ],
  cut_after_paying: [
    BOOK,
    PAY,
    ["The connection breaks", true, "ok", [], "pending", 0, 9],
    ["The next look at the order", false, "ok", ["sale"], "succeeded", 1, 9],
    ["And once more", false, "nothing_new", [], "succeeded", 1, 9],
  ],
  two_refunds: [
    ["Book", false, "ok", [], "pending", 0, 8],
    ["Pay", false, "ok", [], "pending", 0, 8],
    ["Write it down", false, "ok", ["sale"], "succeeded", 2, 8],
    ["Return both tickets, twice at once", false, "refused", ["refund"], "refunded", 0, 10],
  ],
};

describe("each scenario", () => {
  it.each(IDS)("%s: every step says what happened", async (id) => {
    const seen = new Witness();
    seen.install();
    const { status, body } = await start(await newGuest(), id);
    const run = body as RunView;
    expect(status).toBe(200);
    expect(await lies(run, seen)).toEqual([]);

    const kind = (n: number) => run.entries.find((e) => e.id === n)!.kind;
    expect(
      run.steps.map((s) => [
        s.title, s.simulated, s.outcome, s.newEntryIds.map(kind), s.after.orderStatus, s.after.validTickets, s.after.seatsLeft,
      ])
    ).toEqual(EXPECTED[id]);
    // What the scenario says about itself: acted parts only where it admits them.
    expect(run.steps.some((s) => s.simulated)).toBe(SCENARIOS.find((s) => s.id === id)!.simulated !== null);

    const refunded = id === "wrong_order" || id === "two_refunds";
    const price = id === "two_refunds" ? 8800 : 4400;
    const fee = Math.round(price * 0.029) + 30;
    const accounts = {
      stripe_balance: (refunded ? 0 : price) - fee, stripe_fees: fee, sales: -price, refunds: refunded ? price : 0, owed_to_buyers: 0,
    };
    const order = Object.keys(accounts);
    expect(run.entries.map((e) => e.number)).toEqual(run.entries.map((_, i) => i + 1));
    expect(run.accounts).toEqual(order.map((account) => ({ account, cents: accounts[account as keyof typeof accounts] })));
    expect(run.steps.at(-1)!.after.accounts).toEqual(run.accounts);
    expect(run.steps.every((s) => s.after.accounts.map((a) => a.account).join() === order.join())).toBe(true);
    expect(run).toMatchObject({
      status: "done", totalCents: 0, verdict: { balanced: true, matchesStripe: true, stripeMovements: refunded ? 2 : 1, problems: [] },
    });

    await expectBooksMatchStripe();
    expect(getFake().allPayments()).toHaveLength(1);
    expect(seen.confirms.filter((c) => c === 200)).toHaveLength(1);
    expect(seen.confirms).toHaveLength(id === "pay_twice" ? 2 : 1);
    const paid = "payment_intent.succeeded";
    const messages: Partial<Record<ScenarioId, string[]>> = { same_message_twice: [paid, paid, paid], wrong_order: ["refund.created", paid] };
    expect(seen.delivered.map((e) => seen.written.get(e))).toEqual(messages[id] ?? []);
    if (id === "same_message_twice") expect(new Set(seen.delivered).size).toBe(1);
    expect(await runDailyCheck({ now: LATER() })).toMatchObject({ status: "clean", movements: refunded ? 2 : 1 });
  });
});

describe("the texts stay true when something goes wrong", () => {
  const seatsAreHeld = () => outside(async () => (await makeTestRedis().zcard("pending_holds")) > 0);

  // Online, Stripe sends its message to us as well, and it can be faster.
  it.each(IDS)("%s: Stripe's own message arrives first", async (id) => {
    const seen = new Witness();
    seen.install();
    wrapFetch(async (url, _body, _method, go) => {
      const res = await go();
      if (url.endsWith("/confirm") && res.status === 200) {
        const paymentId = url.split("/").at(-2)!;
        expect((await webhook(signedEvent({ paymentId }))).status).toBe(200);
      }
      return res;
    });
    const { body } = await start(await newGuest(), id);
    expect(await lies(body, seen)).toEqual([]);
  });

  // Answers 500 instead of passing on what `match` picks, `times` times.
  function failStripe(match: (url: string, method: string) => boolean, times: number, after = false): void {
    wrapFetch(async (url, _body, method, go) => {
      if (!url.includes("/v1/") || !match(url, method) || times <= 0) return go();
      times--;
      if (after) await go();
      return Response.json({ error: { type: "api_error" } }, { status: 500 });
    });
  }
  const paymentRead = (url: string, method: string) => method === "GET" && /payment_intents\/pi_/.test(url);

  it("the two copies are turned away at first", async () => {
    const seen = new Witness();
    seen.install();
    let delivering = false;
    wrapFetch(async (url, _body, method, go) => {
      if (url.includes("/v1/events")) delivering = true;
      if (delivering && paymentRead(url, method) && seen.messages.length < 2) return Response.json({ error: {} }, { status: 500 });
      return go();
    });
    const { body } = await start(await newGuest(), "same_message_twice");
    expect(seen.messages.slice(0, 2)).toEqual([503, 503]);
    expect(await lies(body, seen)).toEqual([]);
  });

  it("neither of two payments at once gets an answer", async () => {
    const seen = new Witness();
    seen.install();
    failStripe((url) => url.endsWith("/confirm"), 2);
    const { body } = await start(await newGuest(), "pay_twice");
    expect(await lies(body, seen)).toEqual([]);
  });

  it("the card paid, but Stripe can't be asked any more", async () => {
    const seen = new Witness();
    seen.install();
    let paid = false;
    wrapFetch(async (url, _body, method, go) => {
      const isPay = url.endsWith("/confirm");
      if (isPay) await go();
      paid ||= isPay;
      return isPay || (paid && paymentRead(url, method)) ? Response.json({ error: {} }, { status: 500 }) : go();
    });
    const { body } = await start(await newGuest(), "cut_after_paying");
    expect(body.status).toBe("failed");
    expect(await lies(body, seen)).toEqual([]);
  });

  it("the payment is booked, but Redis fails after it", async () => {
    const seen = new Witness();
    seen.install();
    wrapFetch(async (_url, body, _method, go) =>
      body.includes("bad_tickets_returned") ? Response.json({ error: "test" }, { status: 500 }) : go()
    );
    const { body } = await start(await newGuest(), "cut_after_paying");
    expect(body.status).toBe("failed");
    expect(body.entries).toHaveLength(1);
    expect(await lies(body, seen)).toEqual([]);
  });

  it("the seats are held, but Stripe refuses to set up the payment", async () => {
    const seen = new Witness();
    seen.install();
    getFake().createRefusal = { status: 400, code: "parameter_invalid" };
    const { body } = await start(await newGuest(), "cut_after_paying");
    expect(body.status).toBe("failed");
    expect(await lies(body, seen)).toEqual([]);
  });

  it("the seats are held, but the answer to that gets lost", async () => {
    const seen = new Witness();
    seen.install();
    let lost = false;
    wrapFetch(async (_url, body, _method, go) => {
      const res = await go();
      if (lost || !body.includes("bad_attempt_key") || !(await seatsAreHeld())) return res;
      lost = true;
      return Response.json({ error: "test" }, { status: 500 });
    });
    const { body } = await start(await newGuest(), "cut_after_paying");
    expect(lost).toBe(true);
    expect(body.status).toBe("failed");
    expect(body.steps.at(-1).after).toMatchObject({ orderStatus: "pending", seatsLeft: 9 });
    expect(await lies(body, seen)).toEqual([]);
  });

  it("Stripe refuses both refunds for good", async () => {
    const seen = new Witness();
    seen.install();
    getFake().refundRefusal = "charge_disputed";
    const { body } = await start(await newGuest(), "two_refunds");
    expect(body.status).toBe("failed");
    expect(await lies(body, seen)).toEqual([]);
  });

  // A new sandbox has little money, so a refund can wait before it moves any.
  it.each<ScenarioId>(["wrong_order", "two_refunds"])("%s: the refund's money doesn't leave yet", async (id) => {
    const seen = new Witness();
    seen.install();
    getFake().refundMode = "waiting";
    const { body } = await start(await newGuest(), id);
    const run = body as RunView;
    expect(run).toMatchObject({ status: "failed", verdict: null });
    expect(run.entries.map((e) => e.kind)).toEqual(["sale"]);
    expect(await lies(run, seen)).toEqual([]);
    for (const step of run.steps) {
      expect(step.detail).not.toMatch(/both entries|refund follows|paid back|refund is (written|booked|in the books)/i);
    }
    if (id === "wrong_order") {
      const half = run.steps.find((s) => s.title === "The refund message arrives first")!;
      expect(half).toMatchObject({ outcome: "ok", newEntryIds: [run.entries[0].id], after: { orderStatus: "succeeded", validTickets: 1 } });
      expect(half.detail).toContain("So the payment is written. No money has moved for the refund so far.");
    }

    // Later the money leaves. Stripe says so; our own request also finds out by itself.
    const [refund, ...others] = getFake().allRefunds();
    expect(others).toEqual([]);
    getFake().settleRefund(refund.id);
    if (id === "wrong_order") expect((await webhook(signedRefundEvent("refund.updated", refund.id, refund.payment_intent))).status).toBe(200);
    await adminDb()`update conticx.refund_request set created_at = now() - interval '2 minutes'`;
    expect(await runDailyCheck({ now: LATER() })).toMatchObject({ status: "clean", movements: 2 });
    await expectBooksMatchStripe();
    expect(await truthOf(run.id)).toMatchObject({ orderStatus: "refunded", validTickets: 0, seatsLeft: 10, kinds: ["sale", "refund"] });
  });

  it("the outside refund fails before its money left", async () => {
    const seen = new Witness();
    seen.install();
    getFake().refundMode = "waiting";
    wrapFetch(async (url, _body, method, go) => {
      const res = await go();
      if (method === "POST" && url.endsWith("/v1/refunds")) getFake().failRefund(getFake().allRefunds()[0].id);
      return res;
    });
    const { body } = await start(await newGuest(), "wrong_order");
    expect(await lies(body, seen)).toEqual([]);
  });

  it("the finished run can't be saved", async () => {
    const seen = new Witness();
    seen.install();
    let failed = false;
    wrapFetch(async (_url, body, _method, go) => {
      if (failed || savedRun(body)?.status !== "done") return go();
      failed = true;
      return Response.json({ error: "test" }, { status: 500 });
    });
    const { body } = await start(await newGuest(), "pay_twice");
    expect(failed).toBe(true);
    expect(body.status).toBe("failed");
    expect(await lies(body, seen)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Every scenario, broken at its calls to Redis, Postgres and Stripe.
// ---------------------------------------------------------------------------

describe("a run that breaks at any call", () => {
  const chaos = new Chaos();
  const unexplained: string[] = [];
  const untrue: string[] = [];
  const outcomes: Record<string, number> = {};
  const seed = Number(process.env.CHAOS_SEED ?? Math.floor(Math.random() * 1e9));

  async function fresh(): Promise<string> {
    await Promise.all([flushTestRedis(), emptyTestDatabase()]);
    getFake().reset();
    forgetInstallation();
    return newGuest();
  }

  // Time passes: holds and the run's own limit are over, nothing is young.
  async function timePasses(runId: string): Promise<void> {
    await makeTestRedis().eval(
      `for _, id in ipairs(redis.call('ZRANGE', 'pending_holds', 0, -1)) do redis.call('ZADD', 'pending_holds', 'XX', 1, id) end
       local raw = redis.call('GET', KEYS[1])
       if raw then
         local run = cjson.decode(raw)
         run.view.startedAt = ARGV[1]
         redis.call('SET', KEYS[1], cjson.encode(run))
       end
       return 1`,
      [`break_it:${runId}`],
      [new Date(Date.now() - 121_000).toISOString()]
    );
    await adminDb()`update conticx.payment_order set hold_expires_at = now() - interval '1 minute'`;
    await adminDb()`update conticx.refund_request set created_at = now() - interval '2 minutes'`;
  }

  async function breakOnce(id: ScenarioId, crash: Crash): Promise<void> {
    const cookie = await fresh();
    const where = `${id}, ${crash.effect} ${crash.when} ${crash.service} call ${crash.step}`;
    const wrong = (what: string) => unexplained.push(`${where}: ${what}`);
    const seen = new Witness();
    const guard = globalThis.fetch;
    seen.install();
    const undo = chaos.install();
    const server = await chaos.server();
    server.arm(crash);
    const runId = randomUUID();
    const answer = await server.run(async () => {
      const res = await server.app.breakIt.POST(
        guestRequest("/api/break-it", { method: "POST", cookie, body: { scenario: id, runId } })
      );
      return { status: res.status, body: await res.json() };
    });
    await chaos.quiet();
    undo();
    globalThis.fetch = guard;
    const end = answer === DEAD ? "server gone" : String(answer.body.status ?? answer.body.code);
    outcomes[end] = (outcomes[end] ?? 0) + 1;

    const owner = hashGuestCredential(cookie.split("=")[1]);
    const busy = await makeTestRedis().pttl(`break_it_busy:${owner}`);
    if (busy === -1 || busy > 120_000) wrong("the visitor is blocked for longer than the limit time");
    if (answer !== DEAD && answer.body.status && crash.service !== "redis" && busy !== -2) wrong("the run is over, but still counts as going");
    if (answer !== DEAD && answer.body.steps) {
      untrue.push(...(await lies(answer.body as RunView, seen)).map((l) => `${where}: ${l}`));
    }

    await timePasses(runId);
    await makeTestRedis().del(`break_it_busy:${owner}`);
    const later = await read(cookie, runId);
    if (later.status === 200) {
      const run = later.body as RunView;
      if (run.status === "running") wrong("it is still running after the limit time");
      if (run.status === "failed" && run.verdict !== null) untrue.push(`${where}: failed, but it has a verdict`);
    }
    const next = await start(cookie, "pay_twice");
    if (next.body.status !== "done") wrong(`the next run ends with ${next.body.status ?? next.body.code}`);

    await timePasses(runId);
    const report = await runDailyCheck({ now: LATER() });
    if (report.status !== "clean") wrong(`the daily check says ${JSON.stringify(report.findings.map((f) => [f.kind, f.detail.problem ?? ""]))}`);
    await expectBooksMatchStripe().catch(() => wrong("the books don't match Stripe"));
    const redis = makeTestRedis();
    if ((await redis.zcard("pending_holds")) > 0) wrong("a hold is left");
    const rows = await adminDb()`select order_id, event_id, stripe_payment_id from conticx.payment_order`;
    for (const row of rows) {
      const order = await redis.get<Order>(`order:${row.order_id}`);
      const paid = row.stripe_payment_id && getFake().getPayment(row.stripe_payment_id)?.status;
      const valid = order && ["succeeded", "refunded"].includes(order.status) ? order.quantity - (order.ticketsReturned ?? 0) : 0;
      const seats = await redis.get<number>(`inventory:${row.event_id}:GA`);
      if ((seats ?? 10) + valid !== 10) wrong(`${seats} seats left and ${valid} valid tickets`);
      if (paid === "succeeded" ? !order || order.status === "expired" : valid > 0) wrong(`payment ${paid}, order ${order?.status}`);
      if (paid === "requires_payment_method") wrong("a payment is still open");
    }
  }

  beforeAll(async () => {
    shortPauses();
    vi.stubEnv("HOLD_EXPIRY_PROVIDER_BUDGET_MS", "600000");
    const random = new Random(seed);
    const cases: [ScenarioId, Crash][] = [];
    for (const id of IDS) {
      // How many calls does it make when nothing goes wrong?
      const cookie = await fresh();
      const undo = chaos.install();
      const server = await chaos.server();
      server.arm(null);
      await server.run(() =>
        server.app.breakIt.POST(guestRequest("/api/break-it", { method: "POST", cookie, body: { scenario: id, runId: randomUUID() } }))
      );
      undo();
      const all: [ScenarioId, Crash][] = [];
      for (const service of ["redis", "stripe", "postgres"] as Service[]) {
        for (let step = 1; step <= server.calls[service]; step++) {
          for (const when of ["before", "after"] as const) {
            for (const effect of ["death", "error"] as const) all.push([id, { service, step, when, effect }]);
          }
        }
      }
      if (process.env.BREAK_IT_ALL) cases.push(...all);
      else {
        for (const service of ["redis", "stripe", "postgres"]) {
          cases.push(...random.shuffle(all.filter(([, c]) => c.service === service)).slice(0, 2));
        }
      }
    }
    const part = process.env.BREAK_IT_ALL?.match(/^(\d+)\/(\d+)$/);
    for (const [i, [id, crash]] of cases.entries()) {
      if (part && i % Number(part[2]) !== Number(part[1]) - 1) continue;
      await breakOnce(id, crash);
    }
    process.stdout.write(`\nbroken runs, seed ${seed}: ${JSON.stringify(outcomes)}\n`);
  }, 900_000);

  afterAll(() => chaos.stop());

  it("leaves no Redis key for good, wherever the server dies", async () => {
    const left: string[] = [];
    shortPauses();
    for (let step = 1, dead = true; dead; step++) {
      const cookie = await fresh();
      const undo = chaos.install();
      const server = await chaos.server();
      server.arm({ service: "redis", step, when: "after", effect: "death" });
      dead =
        DEAD ===
        (await server.run(() =>
          server.app.breakIt.POST(
            guestRequest("/api/break-it", { method: "POST", cookie, body: { scenario: "cut_after_paying", runId: randomUUID() } })
          )
        ));
      await chaos.quiet();
      undo();
      left.push(...(await keptForGood(["installation", "pending_holds"])).map((key) => `Redis call ${step}: ${key}`));
    }
    expect(left).toEqual([]);
  }, 60_000);

  it("leaves no seat, payment or money unexplained, and the visitor can go on", () => {
    expect(unexplained, `seed ${seed}`).toEqual([]);
    if (process.env.BREAK_IT_ALL) return;
    expect(outcomes["server gone"]).toBeGreaterThan(0);
    expect(outcomes.failed).toBeGreaterThan(0);
  });

  it("never claims something that isn't so", () => {
    expect(untrue, `seed ${seed}`).toEqual([]);
  });
});

// ---------------------------------------------------------------------------

describe("a run belongs to its visitor", () => {
  it("is unknown to anyone else, and never starts twice", async () => {
    const cookie = await newGuest();
    const { body } = await start(cookie, "pay_twice");
    expect((await read(cookie, body.id)).status).toBe(200);
    const stranger = await newGuest();
    const foreign = await read(stranger, body.id);
    expect(foreign).toEqual(await read(stranger, randomUUID()));
    expect(foreign.status).toBe(404);
    const taken = await start(stranger, "pay_twice", body.id);
    expect(taken.status).toBe(400);
    expect(JSON.stringify(taken.body)).not.toContain(body.statement.orderId);
    const owner = hashGuestCredential(cookie.split("=")[1]);
    for (const secret of [owner, cookie.split("=")[1], "_secret_"]) expect(JSON.stringify(body)).not.toContain(secret);
    const overviewOf = async (as: string) => (await overviewRoute(guestRequest("/api/break-it", { cookie: as }))).json();
    expect((await overviewOf(stranger)).runs).toEqual([]);

    expect((await start(cookie, "two_refunds", body.id)).body).toMatchObject({ id: body.id, scenario: "pay_twice" });
    expect(getFake().allPayments()).toHaveLength(1);
    expect((await overviewOf(cookie)).runs).toHaveLength(1);
    // The turned-away start doesn't count as a run of the stranger's.
    expect((await start(stranger, "pay_twice")).body.status).toBe("done");
  });

  it("never shows its order through the shop's routes, not even to its own visitor", async () => {
    const cookie = await newGuest();
    const stranger = await newGuest();
    const { body } = await start(cookie, "same_message_twice");
    const id: string = body.statement.orderId;
    const params = { params: Promise.resolve({ id }) };
    // Somebody who guesses how the run's buyer is derived still has no cookie for it.
    const derived = `${hashGuestCredential(cookie.split("=")[1])}:break-it:${body.id}`;
    const buyer = createHash("sha256").update(derived).digest("hex");
    expect((await makeTestRedis().get<Order>(`order:${id}`))!.ownerHash).toBe(buyer);
    const name = cookie.split("=")[0];
    for (const [as, answer] of [
      [cookie, 404], [stranger, 404], [`${name}=${derived}`, 401], [`${name}=${buyer}`, 401], [`${name}=${buyer.slice(0, 43)}`, 401],
    ] as const) {
      const get = (path: string) => guestRequest(`/api/orders/${id}${path}`, { cookie: as });
      const post = guestRequest(`/api/orders/${id}/refund`, { method: "POST", cookie: as, body: { requestId: randomUUID(), tickets: 1 } });
      const statuses = await Promise.all([
        readOrder(get(""), params), orderStatus(get("/status"), params), readRefund(get("/refund"), params), postRefund(post, params),
      ]);
      expect(statuses.map((r) => r.status)).toEqual([answer, answer, answer, answer]);
    }
    expect((await (await myTickets(guestRequest("/api/orders", { cookie }))).json()).orders).toEqual([]);
    expect(getFake().allRefunds()).toEqual([]);
  });

  it("gives an id sent by two visitors at once to one of them, and blocks neither", async () => {
    const [a, b] = [await newGuest(), await newGuest()];
    for (let round = 0; round < 5; round++) {
      const runId = randomUUID();
      const before = getFake().allPayments().length;
      const answers = await Promise.all([start(a, "pay_twice", runId), start(b, "cut_after_paying", runId)]);
      expect(answers.map((r) => r.status).sort()).toEqual([200, 400]);
      expect(getFake().allPayments()).toHaveLength(before + 1);
      const loser = answers[0].status === 400 ? a : b;
      expect((await read(loser, runId)).status).toBe(404);
      expect((await start(loser, "pay_twice")).status).toBe(200);
    }
  });
});

// ---------------------------------------------------------------------------

describe("limits and cost", () => {
  const LIMITED = () => vi.stubEnv("CONTICX_RATE_LIMITS", "on");
  const payments = () => getFake().allPayments().length;

  it("starts one run at a time and one per id, however many requests arrive", async () => {
    const cookie = await newGuest();
    const same = randomUUID();
    const answers = await Promise.all(Array.from({ length: 6 }, () => start(cookie, "cut_after_paying", same)));
    expect(answers.every((a) => a.status === 200 && a.body.id === same)).toBe(true);
    expect(payments()).toBe(1);

    const ids = Array.from({ length: 6 }, () => randomUUID());
    const different = await Promise.all(ids.map((id) => start(cookie, "cut_after_paying", id)));
    const started = different.filter((a) => a.status === 200);
    expect(started).toHaveLength(1);
    for (const a of different.filter((x) => x.status !== 200)) {
      expect(a).toMatchObject({ status: 409, body: { code: "run_in_progress", runId: started[0].body.id } });
    }
    expect(payments()).toBe(2);
  });

  it("allows 5 an hour per visitor, 10 per address, 40 an hour and 150 a day", async () => {
    LIMITED();
    const redis = makeTestRedis();
    const first = await newGuest();
    for (let i = 0; i < 5; i++) expect((await start(first, "pay_twice", undefined, "192.0.2.1")).status).toBe(200);
    expect((await start(first, "pay_twice", undefined, "192.0.2.2")).status).toBe(429);
    // Failed runs count too: they cost as much.
    getFake().confirmRefusal = "card_declined";
    const second = await newGuest();
    for (let i = 0; i < 5; i++) expect((await start(second, "pay_twice", undefined, "192.0.2.1")).body.status).toBe("failed");
    getFake().confirmRefusal = null;
    const third = await newGuest();
    expect((await start(third, "pay_twice", undefined, "192.0.2.1")).status).toBe(429);
    for (const [bucket, limit] of [["break_it_all", 40], ["break_it_all_day", 150]] as const) {
      const key = `rate:${bucket}:all`;
      const used = Number(await redis.get(key));
      expect(used).toBeGreaterThanOrEqual(10);
      await redis.set(key, limit - 1, { keepTtl: true });
      const many = await Promise.all(
        Array.from({ length: 4 }, async (_, i) => start(await newGuest(), "pay_twice", undefined, `198.51.100.${limit + i}`))
      );
      expect(many.map((m) => m.status).sort()).toEqual([200, 429, 429, 429]);
      await redis.set(key, used, { keepTtl: true });
    }
  });

  it("charges nothing for a refused start, and leaves nothing behind", async () => {
    LIMITED();
    const cookie = await newGuest();
    await start(cookie, "pay_twice");
    const redis = makeTestRedis();
    await redis.set("rate:break_it_all:all", 40, { keepTtl: true });
    const [keys, calls] = [(await redis.keys("*")).sort(), getFake().calls.length];
    const refused = randomUUID();
    expect(await start(cookie, "pay_twice", refused)).toMatchObject({ status: 429, body: { code: "rate_limited" } });
    expect((await read(cookie, refused)).status).toBe(404);
    // Without the window's own counters, the store looks the same.
    expect((await redis.keys("*")).filter((k) => !k.startsWith("rate:break_it_read")).sort()).toEqual(keys);
    expect(getFake().calls).toHaveLength(calls);
    // The same id works once there is room again.
    await redis.set("rate:break_it_all:all", 1, { keepTtl: true });
    expect((await start(cookie, "pay_twice", refused)).body.status).toBe("done");
  });

  it("turns away everything that isn't a proper start before any work", async () => {
    const cookie = await newGuest();
    const good = { scenario: "pay_twice", runId: randomUUID() };
    const post = (body: unknown, options: { cookie?: string | null; origin?: string | null } = {}) =>
      startRoute(guestRequest("/api/break-it", { method: "POST", cookie, body, ...options }));
    expect((await post(good, { cookie: null })).status).toBe(401);
    expect((await post(good, { cookie: `conticx_guest=${"a".repeat(43)}` })).status).toBe(401);
    for (const origin of [null, "null", "https://evil.example", `${TEST_APP_ORIGIN}.evil.example`]) {
      expect((await post(good, { origin })).status).toBe(403);
    }
    for (const body of [
      { ...good, padding: "x".repeat(5000) }, { ...good, runId: "../x" }, { ...good, runId: [good.runId] }, { ...good, runId: null },
      { ...good, scenario: "constructor" }, { ...good, scenario: ["pay_twice"] }, [good], "text", null, {},
    ]) {
      expect((await post(body)).status).toBe(400);
    }
    const endless = new Request("http://localhost/api/break-it", {
      method: "POST", headers: { cookie, origin: TEST_APP_ORIGIN }, duplex: "half",
      body: new ReadableStream({ pull: (c) => c.enqueue(new Uint8Array(1024)) }),
    } as RequestInit);
    expect((await startRoute(endless)).status).toBe(400);
    expect(getFake().calls).toEqual([]);
    expect(await makeTestRedis().keys("break_it*")).toEqual([]);
  });

  it("lets a run be read about once a second, on a limit of its own, without asking Stripe", async () => {
    LIMITED();
    const cookie = await newGuest();
    const { body } = await start(cookie, "pay_twice");
    const calls = getFake().calls.length;
    for (let i = 0; i < 150; i++) expect((await read(cookie, body.id)).status).toBe(200);
    expect((await read(cookie, body.id)).status).toBe(429);
    expect((await read(await newGuest(), body.id)).status).toBe(404);
    expect(getFake().calls).toHaveLength(calls);
    const redis = makeTestRedis();
    expect(await redis.keys("rate:status*")).toEqual([]);
    await redis.set("rate:break_it_read_all:all", 10_000);
    expect((await read(await newGuest(), body.id)).status).toBe(429);
  });

  it("limits reading per address too, whoever reads", async () => {
    LIMITED();
    const [a, b] = [await newGuest(), await newGuest()];
    const { body } = await start(a, "pay_twice", undefined, "192.0.2.1");
    const from = (cookie: string, ip: string) => {
      const request = guestRequest(`/api/break-it/${body.id}`, { cookie });
      request.headers.set("x-forwarded-for", ip);
      return request;
    };
    const readFrom = async (cookie: string, ip: string) =>
      (await readRunRoute(from(cookie, ip), { params: Promise.resolve({ runId: body.id }) })).status;
    expect(await readFrom(a, "192.0.2.1")).toBe(200);
    const key = `rate:break_it_read_client:${clientKey(from(a, "192.0.2.1"))}`;
    const redis = makeTestRedis();
    expect(Number(await redis.get(key))).toBe(1);
    expect(await redis.ttl(key)).toBeGreaterThan(3500);
    await redis.set(key, 1498, { keepTtl: true });
    expect([await readFrom(a, "192.0.2.1"), await readFrom(b, "192.0.2.1")]).toEqual([200, 404]);
    expect([await readFrom(a, "192.0.2.1"), await readFrom(b, "192.0.2.1")]).toEqual([429, 429]);
    expect(await readFrom(a, "192.0.2.2")).toBe(200);
  });

  it("asks Stripe only a few times per run, also when Stripe is slow with its messages", async () => {
    const cookie = await newGuest();
    await start(cookie, "pay_twice"); // the first run of a server also reads the account
    const used: Record<string, number> = {};
    for (const id of IDS) {
      const before = getFake().calls.length;
      expect((await start(cookie, id)).body.status).toBe("done");
      used[id] = getFake().calls.length - before;
    }
    getFake().eventsLate = true;
    for (const id of ["same_message_twice", "wrong_order"] as const) {
      const before = getFake().calls.length;
      expect((await start(cookie, id)).body).toMatchObject({ status: "failed", verdict: null });
      used[`${id}, no message`] = getFake().calls.length - before;
    }
    getFake().eventsLate = false;
    getFake().confirmRefusal = "card_declined";
    const before = getFake().calls.length;
    expect((await start(cookie, "pay_twice")).body).toMatchObject({ status: "failed", verdict: null });
    used["pay_twice, card refused"] = getFake().calls.length - before;
    process.stdout.write(`\ncalls to Stripe per run: ${JSON.stringify(used)}\n`);
    expect(Math.max(...IDS.map((id) => used[id]))).toBeLessThanOrEqual(25);
    expect(Math.max(...Object.values(used))).toBeLessThanOrEqual(60);
  });

  it.each(["done", "failed"])("leaves nothing in Redis for good after a run that is %s", async (end) => {
    const cookie = await newGuest();
    if (end === "failed") getFake().confirmRefusal = "card_declined";
    for (const id of IDS) expect((await start(cookie, id)).body.status).toBe(end);
    getFake().confirmRefusal = null;
    await makeTestRedis().eval(
      "for _, id in ipairs(redis.call('ZRANGE', 'pending_holds', 0, -1)) do redis.call('ZADD', 'pending_holds', 'XX', 1, id) end return 1", [], []
    );
    expect(await runDailyCheck({ now: LATER() })).toMatchObject({ status: "clean" });
    expect(await keptForGood(["installation"])).toEqual([]);
  });
});

// ---------------------------------------------------------------------------

describe("paying is only ever a test, and only for a run", () => {
  const confirms = () => getFake().calls.filter((c) => c.path.endsWith("/confirm"));

  // A practice order as a run makes it, with its payment saved.
  async function practiceOrder(change: Partial<Order> = {}) {
    const order = makeOrder({ eventId: `break-it-${randomUUID()}`, tierName: "GA", ...change });
    await openPaymentOrder(order);
    return order;
  }

  it.each([
    ["STRIPE_SECRET_KEY", "sk_live_x"], ["STRIPE_SECRET_KEY", "rk_live_x"], ["STRIPE_SECRET_KEY", ""],
    ["NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY", "pk_live_x"], ["NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY", ""],
  ])("starts nothing once %s is %j, also after start-up", async (name, value) => {
    const cookie = await newGuest();
    expect((await start(cookie, "pay_twice")).body.status).toBe("done");
    const calls = getFake().calls.length;
    vi.stubEnv(name, value);
    expect((await start(cookie, "pay_twice")).status).toBe(503);
    expect(getFake().calls).toHaveLength(calls);
  });

  it.each(["sk_live_x", ""])("pays nothing when the key becomes %j in the middle of a run", async (key) => {
    wrapFetch(async (url, _body, method, go) => {
      const res = await go();
      if (method === "POST" && url.endsWith("/v1/payment_intents")) vi.stubEnv("STRIPE_SECRET_KEY", key);
      return res;
    });
    const { body } = await start(await newGuest(), "cut_after_paying");
    expect(body).toMatchObject({ status: "failed", verdict: null });
    expect(confirms()).toEqual([]);
    expect(getFake().calls.every((c) => c.method)).toBe(true);
  });

  it("refuses a payment Stripe calls live, or that belongs to another order", async () => {
    const order = await practiceOrder();
    getFake().seedPayment({ id: "pi_live", orderId: order.id, amount: order.amountCents, livemode: true });
    await savePaymentId(order.id, "pi_live");
    await expect(payAsBuyer(order.id)).rejects.toThrow();
    const other = await practiceOrder();
    getFake().seedPayment({ id: "pi_other", orderId: order.id, amount: order.amountCents });
    await savePaymentId(other.id, "pi_other");
    await expect(payAsBuyer(other.id)).rejects.toThrow();
    expect(confirms()).toEqual([]);
  });

  it("refuses an order without a saved payment, a closed one and an unknown one", async () => {
    const unsaved = await practiceOrder();
    getFake().seedPayment({ id: "pi_unsaved", orderId: unsaved.id, amount: unsaved.amountCents });
    await expect(payAsBuyer(unsaved.id)).rejects.toThrow();
    await closePaymentOrder(unsaved);
    await expect(payAsBuyer(unsaved.id)).rejects.toThrow();
    await expect(payAsBuyer(randomUUID())).rejects.toThrow();
    expect(confirms()).toEqual([]);
  });

  it("refuses a normal visitor's order", async () => {
    const { orderId, paymentId } = await createOwnedOrder();
    await payAsBuyer(orderId).catch(() => {});
    expect(confirms()).toEqual([]);
    expect(getFake().getPayment(paymentId)?.status).toBe("requires_payment_method");
  });

  it("has one place that pays", () => {
    const files = ["lib", "app", "components"].flatMap((dir) =>
      readdirSync(join(process.cwd(), dir), { recursive: true, encoding: "utf8" })
        .filter((f) => /\.tsx?$/.test(f))
        .map((f) => join(dir, f))
    );
    const uses = (pattern: RegExp) =>
      files.flatMap((f) => [...readFileSync(join(process.cwd(), f), "utf8").matchAll(pattern)].map(() => f));
    // The server confirms a payment once, and only payAsBuyer asks for it. The
    // checkout form is the buyer's own browser, with Stripe's script.
    expect(uses(/paymentIntents\s*\.\s*confirm\b/g)).toEqual(["lib/stripe.ts"]);
    expect(uses(/\bconfirmWithTestCard\(/g).sort()).toEqual(["lib/break-it.ts", "lib/stripe.ts"]);
    expect(uses(/pm_card_|payment_method:/g)).toEqual(["lib/stripe.ts", "lib/stripe.ts"]);
    expect(new Set(uses(/\bpayAsBuyer\(/g))).toEqual(new Set(["lib/break-it.ts"]));
    expect(new Set(uses(/\brefundOutsideApp\(/g))).toEqual(new Set(["lib/break-it.ts", "lib/stripe.ts"]));
    expect(uses(/confirm:\s*["'t]/g)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------

describe("the shop next to it", () => {
  it("keeps its seats, limits, demand and ticket list, and the daily check stays clean", async () => {
    const redis = makeTestRedis();
    const visitor = await newGuest();
    vi.stubEnv("CONTICX_RATE_LIMITS", "on");
    const bought = await createOwnedOrder(visitor, 2);
    getFake().pay(bought.paymentId);
    expect((await webhook(signedEvent({ paymentId: bought.paymentId }))).status).toBe(200);
    const list = async () => (await myTickets(guestRequest("/api/orders", { cookie: visitor }))).json();
    const shop = async () => {
      const keys = (await redis.keys("*")).filter((k) => /^(inventory|inventory_init|demand|rate:booking|rate:refund|rate:status)/.test(k));
      const own = keys.filter((k) => !k.includes("break-it-")).sort();
      return Object.fromEntries(await Promise.all(own.map(async (k) => [k, await redis.get(k)])));
    };
    const [tickets, before] = [await list(), await shop()];
    expect(tickets.orders).toHaveLength(1);

    // Runs of two visitors, with a booking in the shop between them.
    const other = await newGuest();
    const [runs, booking] = await Promise.all([
      (async () => {
        const all: RunView[] = [];
        for (const id of IDS) all.push((await start(visitor, id, undefined, "192.0.2.9")).body);
        return all;
      })(),
      (async () => {
        await waitFor(async () => (await redis.keys("inventory:break-it-*")).length > 0);
        await start(other, "two_refunds", undefined, "192.0.2.10");
        return bookRoute(orderRequest(other, { eventId: "neon-nights", tierName: "GA", quantity: 1 }));
      })(),
    ]);
    expect(runs.map((r) => r.status)).toEqual(IDS.map(() => "done"));
    expect(booking.status).toBe(200);
    expect(await list()).toEqual(tickets);
    const after = await shop();
    for (const [key, value] of Object.entries(before)) if (!/:all$|:booking_client|rate:booking/.test(key)) expect(after[key], key).toEqual(value);
    expect(Number(after["rate:booking_all:all"])).toBe(Number(before["rate:booking_all:all"]) + 1);
    expect(Object.keys(after).filter((k) => /demand/.test(k)).sort()).toEqual(["demand:midnight-parade", "demand:neon-nights"]);

    expect(await runDailyCheck({ now: LATER() })).toMatchObject({ status: "clean", orders: 8 });
    // Days later Redis has forgotten the runs. The books keep them.
    const forgotten = [
      ...(await redis.keys("*break-it-*")), ...(await redis.keys("break_it*")),
      ...runs.map((r) => `order:${r.statement!.orderId}`),
    ];
    await redis.del(...(forgotten as [string, ...string[]]));
    expect(await runDailyCheck({ now: LATER(), all: true })).toMatchObject({ status: "clean", orders: 8 });
    expect(await list()).toEqual(tickets);
    await expectBooksMatchStripe();
  });
});

describe("the last daily check on the page", () => {
  it("is called stale once it is older than 26 hours", async () => {
    const cookie = await newGuest();
    const shown = async () => (await (await overviewRoute(guestRequest("/api/break-it", { cookie }))).json()).lastCheck;
    expect(await shown()).toBeNull();
    await start(cookie, "pay_twice");
    await runDailyCheck({ now: LATER() });
    expect(await shown()).toMatchObject({ status: "clean", movements: 1, differences: 0, stale: false });
    for (const [age, stale] of [["25 hours 59 minutes", false], ["26 hours 1 minute", true]] as const) {
      await adminDb().begin(async (tx) => {
        await tx`set local session_replication_role = replica`; // reports refuse changes
        await tx`update conticx.check_run set finished_at = now() - ${age}::interval`;
      });
      expect(await shown()).toEqual(await lastCheck());
      expect(await shown()).toMatchObject({ status: "clean", stale });
    }
  });
});
