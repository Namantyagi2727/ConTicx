// The break-it page's runs. A run is a small real booking for a practice show,
// made with the same functions as every other booking. What goes wrong is
// arranged from out here, by the order in which those functions are called:
// there is no switch for it in the normal code.

import { createHash, createHmac, randomUUID } from "node:crypto";
import { trustedOrigin } from "./app-origin";
import { ensureOrderPayment } from "./booking";
import {
  isPracticeEvent,
  practiceEventId,
  PRACTICE_SEATS,
  type AccountCode,
  type EntryView,
  type RunView,
  type ScenarioId,
  type StepView,
} from "./break-it-scenarios";
import { compareMovements, type StripeMovement } from "./compare-movements";
import { HOLD_DURATION_MS, SERVICE_FEE_RATE } from "./constants";
import { bookedForOrder, entriesOfOrder } from "./ledger";
import { errorKind, logEvent, runLogged } from "./log";
import { readOrderStatement } from "./order-statement";
import { readPaymentOrder } from "./payment-orders";
import { redis } from "./redis";
import { rk } from "./redis-keys";
import { refundTickets, type RefundOutcome } from "./refunds";
import {
  peekBookingAttempt,
  peekOrder,
  readSeatCounter,
  reconcilePaymentById,
  reserveBookingAttempt,
} from "./store";
import { confirmWithTestCard, findMessage, listRefunds, refundOutsideApp, retrievePayment } from "./stripe";
import { handleStripeMessage } from "./stripe-messages";
import type { Order } from "./types";

const RUN_TTL_SECONDS = 24 * 60 * 60;
const ORDER_TTL_SECONDS = 3 * 24 * 60 * 60;
// A run that takes longer has stopped: its server is gone.
const RUN_LIMIT_MS = 120_000;
const TICKET_CENTS = 4000;
const TIER = "GA";
const ACCOUNTS: AccountCode[] = ["stripe_balance", "stripe_fees", "sales", "refunds", "owed_to_buyers"];

interface RunRecord {
  owner: string;
  orderId: string | null;
  view: RunView;
}

const runKey = (runId: string) => rk(`break_it:${runId}`);
const runsKey = (owner: string) => rk(`break_it_runs:${owner}`);
const busyKey = (owner: string) => rk(`break_it_busy:${owner}`);

// Only the visitor who started it gets to see a run. Anyone else gets the same
// answer as for a run that doesn't exist.
export async function readRun(owner: string, runId: string): Promise<RunView | null> {
  const record = await redis.get<RunRecord>(runKey(runId));
  if (!record || record.owner !== owner) return null;
  const { view } = record;
  if (view.status === "running" && Date.now() - Date.parse(view.startedAt) > RUN_LIMIT_MS) {
    return { ...view, status: "failed" };
  }
  return view;
}

export async function ownRuns(owner: string) {
  const ids = await redis.zrange<string[]>(runsKey(owner), 0, 9, { rev: true });
  const views = await Promise.all(ids.map((id) => readRun(owner, id)));
  return views.flatMap((v) =>
    v ? [{ id: v.id, scenario: v.scenario, status: v.status, startedAt: v.startedAt }] : []
  );
}

export type ClaimResult = { kind: "claimed" } | { kind: "exists" } | { kind: "taken" } | { kind: "busy"; runId: string };

// One run at a time per visitor, and one start per run id, whoever sends it.
export async function claimRun(owner: string, runId: string, scenario: ScenarioId): Promise<ClaimResult> {
  if (await redis.exists(runKey(runId))) {
    return (await readRun(owner, runId)) ? { kind: "exists" } : { kind: "taken" };
  }
  const free = await redis.set(busyKey(owner), runId, { nx: true, px: RUN_LIMIT_MS });
  if (free !== "OK") {
    const other = await redis.get<string>(busyKey(owner));
    if (other !== runId) return { kind: "busy", runId: other ?? runId };
  }
  const record: RunRecord = {
    owner,
    orderId: null,
    view: {
      id: runId,
      scenario,
      status: "running",
      startedAt: new Date().toISOString(),
      finishedAt: null,
      steps: [],
      entries: [],
      accounts: accountsOf([]),
      totalCents: 0,
      statement: null,
      verdict: null,
    },
  };
  const made = await redis.set(runKey(runId), record, { nx: true, ex: RUN_TTL_SECONDS });
  if (made !== "OK") {
    if (await readRun(owner, runId)) return { kind: "exists" };
    // Somebody else sent the same id a moment earlier. Theirs is not ours to wait for.
    await releaseBusy(owner, runId);
    return { kind: "taken" };
  }
  await redis.eval(
    "redis.call('ZADD', KEYS[1], ARGV[1], ARGV[2]) return redis.call('EXPIRE', KEYS[1], ARGV[3])",
    [runsKey(owner)],
    [String(Date.now()), runId, String(RUN_TTL_SECONDS)]
  );
  return { kind: "claimed" };
}

export async function dropClaim(owner: string, runId: string): Promise<void> {
  await redis.del(runKey(runId));
  await redis.zrem(runsKey(owner), runId);
  await releaseBusy(owner, runId);
}

async function releaseBusy(owner: string, runId: string): Promise<void> {
  await redis.eval(
    "if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end return 0",
    [busyKey(owner)],
    [runId]
  );
}

// Runs a claimed scenario to its end and saves every step on the way.
export async function runScenario(owner: string, runId: string): Promise<RunView> {
  const record = await redis.get<RunRecord>(runKey(runId));
  if (!record || record.owner !== owner) throw new Error("run was not claimed");
  const run = new Run(record);
  try {
    await SCENARIO_STEPS[record.view.scenario](run);
    await run.finish();
  } catch (err) {
    logEvent("error", "break_it.failed", { errorKind: errorKind(err) });
    await run.fail(err instanceof RunStopped ? err.reason : "Something answered with an error, so this run stopped here.");
  } finally {
    await releaseBusy(owner, runId).catch(() => {});
  }
  return run.view;
}

// What the stores say right after a step. Every text on the page is chosen from
// this, not from what we expected: online, Stripe's own message can arrive
// first and book a payment before the next step does.
interface Seen {
  booked: boolean; // the payment is in the books
  validTickets: number;
  newEntries: number;
  newKinds: EntryView["kind"][];
}

type Text = string | ((seen: Seen) => string);
const wording = (text: Text, seen: Seen) => (typeof text === "string" ? text : text(seen));

class RunStopped extends Error {
  constructor(readonly reason: Text) {
    super("run stopped");
  }
}

interface StepResult {
  outcome: StepView["outcome"] | ((seen: Seen) => StepView["outcome"]);
  detail: Text;
}

class Run {
  readonly view: RunView;
  // Not the visitor's own id: the order never shows up among their tickets and
  // can't be opened through the normal order pages.
  private readonly buyer: string;
  private readonly attemptId = randomUUID();
  private order: Order | null = null;

  constructor(private readonly saved: RunRecord) {
    this.view = saved.view;
    this.buyer = createHash("sha256").update(`${saved.owner}:break-it:${saved.view.id}`).digest("hex");
  }

  // Does something, looks at what it changed, and only then says so.
  async step(title: string, options: { simulated?: boolean }, act: () => Promise<StepResult>): Promise<void> {
    const result = await act();
    await this.record(title, options.simulated ?? false, result.outcome, result.detail);
    await this.save();
  }

  private async record(
    title: string,
    simulated: boolean,
    outcome: StepResult["outcome"],
    detail: Text
  ): Promise<void> {
    // Counted from the steps and not from the last look, so an entry that came
    // in between is listed too.
    const listed = new Set(this.view.steps.flatMap((s) => s.newEntryIds));
    await this.readBooks();
    const newEntryIds = this.view.entries.map((e) => e.id).filter((id) => !listed.has(id));
    const after = await this.situation();
    const seen: Seen = {
      booked: this.view.entries.length > 0,
      validTickets: after.validTickets,
      newEntries: newEntryIds.length,
      newKinds: this.view.entries.filter((e) => newEntryIds.includes(e.id)).map((e) => e.kind),
    };
    this.view.steps.push({
      title,
      detail: wording(detail, seen),
      simulated,
      outcome: typeof outcome === "string" ? outcome : outcome(seen),
      at: new Date().toISOString(),
      newEntryIds,
      after,
    });
  }

  // The same steps as a booking in the shop: hold the seats, save the order,
  // set up the payment. Safe to call twice at once, like the shop's route.
  async book(quantity: number): Promise<Order> {
    const now = Date.now();
    const ticketCents = TICKET_CENTS * quantity;
    const feeCents = Math.round(ticketCents * SERVICE_FEE_RATE);
    const candidate: Order = {
      id: randomUUID(),
      eventId: practiceEventId(this.view.id),
      eventDate: new Date(now + 30 * 24 * 60 * 60 * 1000).toISOString(),
      tierName: TIER,
      quantity,
      unitPriceCents: TICKET_CENTS,
      feeCents,
      amountCents: ticketCents + feeCents,
      currency: "USD",
      status: "pending",
      holdExpiresAt: now + HOLD_DURATION_MS,
      createdAt: now,
      ownerHash: this.buyer,
      attemptId: this.attemptId,
    };
    const reserved = await reserveBookingAttempt(candidate, PRACTICE_SEATS, ORDER_TTL_SECONDS);
    const orderId = reserved.result === "created" ? candidate.id : reserved.boundOrderId;
    const order = orderId ? await peekOrder(orderId) : undefined;
    if (!order) throw new RunStopped("The seats could not be held, so this run stopped here.");
    // From here on the run has an order, whatever happens to its payment.
    this.order = order;
    this.saved.orderId = order.id;

    for (let attempt = 0; attempt < 8; attempt++) {
      const payment = await ensureOrderPayment(order);
      if (payment.kind === "ready") {
        return payment.order;
      }
      if (payment.kind !== "processing") break;
      await sleep(400);
    }
    throw new RunStopped("The seats are held, but Stripe did not set up the payment, so this run stopped here.");
  }

  get booked(): Order {
    if (!this.order) throw new Error("nothing booked yet");
    return this.order;
  }

  async paymentId(): Promise<string> {
    const id = (await readPaymentOrder(this.booked.id))?.paymentId;
    if (!id) throw new Error("no saved payment");
    return id;
  }

  async finish(): Promise<void> {
    await this.readBooks();
    const real = await stripeMovementsOf(await this.paymentId());
    if (!real) throw new RunStopped("Stripe could not be asked for the comparison at the end.");
    if (real === "refund_waiting") {
      throw new RunStopped(
        "Stripe has the refund, but its money has not left yet, so the books can't show it. This run stopped here."
      );
    }
    const comparison = compareMovements(real, await bookedForOrder(this.booked.id));
    this.view.verdict = {
      balanced: this.view.totalCents === 0,
      matchesStripe: comparison.findings.length === 0,
      stripeMovements: real.length,
      problems: this.view.statement?.problems ?? [],
    };
    this.view.status = "done";
    this.view.finishedAt = new Date().toISOString();
    await this.save();
  }

  async fail(reason: Text): Promise<void> {
    this.view.status = "failed";
    this.view.finishedAt = new Date().toISOString();
    this.view.verdict = null;
    try {
      await this.record("The run stopped", false, "stopped", reason);
    } catch {
      // Then without the last look. The page shows the run as failed anyway.
    }
    await this.save().catch(() => {});
  }

  // The answer to holding the seats can get lost while the seats are held. The
  // attempt is saved in the same step as the order, so it leads there.
  private async findOrder(): Promise<void> {
    const orderId = await peekBookingAttempt(this.buyer, this.attemptId);
    this.order = (orderId ? await peekOrder(orderId) : undefined) ?? null;
    if (this.order) this.saved.orderId = this.order.id;
  }

  private async readBooks(): Promise<void> {
    if (!this.order) await this.findOrder();
    if (!this.order) return;
    const [entries, statement] = await Promise.all([
      entriesOfOrder(this.order.id),
      readOrderStatement(this.order.id),
    ]);
    // Numbered in the order this run first saw them. The database's numbers
    // have gaps, because every order shares them.
    const known = this.view.entries;
    const fresh = entries.filter((e) => !known.some((k) => k.id === e.id));
    this.view.entries = [...known, ...fresh.map((e, i) => ({ ...e, number: known.length + i + 1 }))];
    this.view.statement = statement;
    this.view.accounts = accountsOf(this.view.entries);
    this.view.totalCents = sumOf(this.view.entries.flatMap((e) => e.lines));
  }

  private async situation(): Promise<StepView["after"]> {
    const order = this.order ? await peekOrder(this.order.id) : undefined;
    return {
      orderStatus: order?.status ?? "none",
      validTickets: this.view.statement?.tickets.valid ?? 0,
      seatsLeft: (await readSeatCounter(practiceEventId(this.view.id), TIER)) ?? PRACTICE_SEATS,
      accounts: this.view.accounts,
    };
  }

  private async save(): Promise<void> {
    await redis.set(runKey(this.view.id), this.saved, { ex: RUN_TTL_SECONDS });
  }
}

const sumOf = (lines: { cents: number }[]) => lines.reduce((total, l) => total + l.cents, 0);
const accountsOf = (entries: EntryView[]) =>
  ACCOUNTS.map((account) => ({
    account,
    cents: sumOf(entries.flatMap((e) => e.lines).filter((l) => l.account === account)),
  }));
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// The only place in the app that pays. It refuses unless the order is a practice
// order, its payment's id is saved and it is still open, and unless Stripe itself
// calls it a test payment. The Stripe client refuses anything but a test key on each call.
export async function payAsBuyer(
  orderId: string
): Promise<{ kind: "paid" } | { kind: "refused"; code: string } | { kind: "unsure" }> {
  const saved = await readPaymentOrder(orderId);
  if (!saved || !isPracticeEvent(saved.eventId)) throw new Error("only a practice order is paid here");
  if (!saved?.paymentId || saved.closed) throw new Error("no saved payment to pay");
  const read = await retrievePayment(saved.paymentId);
  if (!read.ok) return { kind: "unsure" };
  if (read.payment.livemode || read.payment.orderId !== orderId) throw new Error("not a test payment of this order");
  const origin = trustedOrigin();
  if (!origin) throw new Error("APP_ORIGIN is not set");
  return confirmWithTestCard(saved.paymentId, `conticx-break-it-${randomUUID()}`, `${origin}/break-it`);
}

const PAID_TEXT: Text = (seen) =>
  seen.booked
    ? "Stripe's test card pays. The money is at Stripe now. Stripe's own message about it was fast: the payment is in our books already."
    : "Stripe's test card pays. The money is at Stripe now, and nothing is in our books yet.";

async function pay(run: Run): Promise<StepResult> {
  let refused = false;
  for (let attempt = 0; attempt < 3; attempt++) {
    const paid = await payAsBuyer(run.booked.id);
    if (paid.kind === "paid") return { outcome: "ok", detail: PAID_TEXT };
    // Not a clear yes. Stripe's own record of the payment decides.
    const read = await retrievePayment(await run.paymentId());
    if (read.ok && read.payment.status === "succeeded") return { outcome: "ok", detail: PAID_TEXT };
    refused = read.ok;
    await sleep(500);
  }
  throw new RunStopped(
    refused
      ? "Stripe's test card did not go through, so this run stopped here."
      : "Stripe stopped answering while the card was paying, so we can't say yet whether it paid. This run stopped here."
  );
}

// What a status check or an expired hold would do.
async function settle(run: Run): Promise<void> {
  const paymentId = await run.paymentId();
  for (let attempt = 0; attempt < 5; attempt++) {
    const result = await reconcilePaymentById(paymentId);
    if (result.result === "paid") return;
    if (result.result !== "transient") break;
    await sleep(500);
  }
  throw new RunStopped((seen) =>
    seen.booked
      ? "The payment is in our books, but the last part could not be finished yet, so this run stopped here."
      : "The payment could not be booked yet, so this run stopped here."
  );
}

// Lets both finish before anything else happens, also if one fails.
async function bothAtOnce<T>(act: () => Promise<T>): Promise<[T, T]> {
  const [a, b] = await Promise.allSettled([act(), act()]);
  if (a.status === "rejected") throw a.reason;
  if (b.status === "rejected") throw b.reason;
  return [a.value, b.value];
}

// Stripe writes its messages a moment after the fact.
async function messageAbout(type: string, objectId: string, since: number): Promise<string> {
  for (let attempt = 0; attempt < 20; attempt++) {
    const message = await findMessage(type, objectId, since);
    if (message) return JSON.stringify(message);
    await sleep(500);
  }
  throw new RunStopped("Stripe had not written its message after ten seconds, so this run stopped here.");
}

// Hands a message to the handler that takes Stripe's, signed like Stripe's.
async function deliver(body: string): Promise<{ status: number; reason: string }> {
  const secret = process.env.STRIPE_WEBHOOK_SECRET;
  if (!secret) throw new RunStopped("This server has no secret for Stripe's messages, so this run stopped here.");
  const time = Math.floor(Date.now() / 1000);
  const signature = createHmac("sha256", secret).update(`${time}.${body}`).digest("hex");
  const request = new Request("http://localhost/api/webhooks/stripe", {
    method: "POST",
    headers: { "content-type": "application/json", "stripe-signature": `t=${time},v1=${signature}` },
    body,
  });
  const response = await runLogged("webhook.receive", request, (log) => handleStripeMessage(request, log));
  const answer = (await response.json().catch(() => ({}))) as { reason?: string };
  return { status: response.status, reason: answer.reason ?? "" };
}

async function stripeMovementsOf(paymentId: string): Promise<StripeMovement[] | "refund_waiting" | null> {
  const [read, refunds] = await Promise.all([retrievePayment(paymentId), listRefunds(paymentId)]);
  if (!read.ok || !refunds) return null;
  if (refunds.some((r) => !r.movement && r.status !== "failed" && r.status !== "canceled")) return "refund_waiting";
  const real = [
    { movement: read.payment.movement, type: "charge", source: "ch_" },
    ...refunds.flatMap((r) => [
      { movement: r.movement, type: "refund", source: r.id },
      { movement: r.failureMovement, type: "refund_failure", source: r.id },
    ]),
  ];
  return real.flatMap(({ movement, type, source }) =>
    movement
      ? [{ id: movement.id, net: movement.net, fee: movement.fee, created: movement.created, type, sourceId: source, paymentId }]
      : []
  );
}

const tickets = (n: number) => (n === 1 ? "one ticket" : `${n} tickets`);

async function bookAndPay(run: Run, quantity: number): Promise<number> {
  await run.step("Book", {}, async () => {
    await run.book(quantity);
    return { outcome: "ok", detail: `Hold ${tickets(quantity)} of ten and set up the payment at Stripe.` };
  });
  const since = Math.floor(Date.now() / 1000);
  await run.step("Pay", {}, () => pay(run));
  return since;
}

// Looks at the payment as a status check would, and says whether that changed
// anything.
async function look(run: Run, title: string, why: string): Promise<void> {
  await run.step(title, {}, async () => {
    await settle(run);
    return {
      outcome: (seen) => (seen.newEntries > 0 ? "ok" : "nothing_new"),
      detail: (seen) =>
        `${why} ${
          seen.newEntries > 0
            ? "The payment goes into the books, and then the ticket is valid."
            : "It was in the books already, so there was nothing left to write down."
        }`,
    };
  });
}

const SCENARIO_STEPS: Record<ScenarioId, (run: Run) => Promise<void>> = {
  async pay_twice(run) {
    await run.step("Book, twice at once", {}, async () => {
      const [a, b] = await bothAtOnce(() => run.book(1));
      if (a.id !== b.id) throw new Error("two orders for one booking");
      return {
        outcome: "ok",
        detail: "The same booking arrives two times at the same moment. Both got the same order, and one ticket is held.",
      };
    });
    await run.step("Pay, twice at once", {}, async () => {
      const both = await bothAtOnce(() => payAsBuyer(run.booked.id));
      const count = (kind: string) => both.filter((r) => r.kind === kind).length;
      const start = "Two payment attempts leave at the same moment.";
      if (count("paid") === 1 && count("refused") === 1) {
        return { outcome: "refused", detail: `${start} Stripe took one and turned the other away.` };
      }
      if (count("paid") === 0) await pay(run);
      return {
        outcome: "ok",
        detail: `${start} Not both got a clear answer, so we asked Stripe: the order has one payment, and it is paid.`,
      };
    });
    await run.step("Write it down, twice at once", {}, async () => {
      await bothAtOnce(() => settle(run));
      return {
        outcome: "ok",
        detail: (seen) =>
          "Two requests look at the payment at the same moment." +
          (run.view.entries.length === 1 && seen.validTickets === 1 ? " One entry, one ticket." : ""),
      };
    });
  },

  async same_message_twice(run) {
    const since = await bookAndPay(run, 1);
    let message = "";
    await run.step("Stripe writes its message", {}, async () => {
      message = await messageAbout("payment_intent.succeeded", await run.paymentId(), since);
      return { outcome: "ok", detail: "We read Stripe's own message about this payment." };
    });
    await run.step("Two copies arrive at once", { simulated: true }, async () => {
      const answers = await bothAtOnce(() => deliver(message));
      const accepted = answers.filter((a) => a.status === 200).length;
      if (accepted < 2) await settle(run);
      return {
        outcome: "ok",
        detail: (seen) =>
          [
            "We deliver the message two times at the same moment.",
            accepted === 2
              ? "Both were accepted."
              : "Not both could be handled at once. Stripe would send them again, so we looked at the payment once more.",
            seen.newEntries === 0 ? "Stripe's own message was faster and had it booked already." : "",
            run.view.entries.length === 1 && seen.validTickets === 1 ? "The payment is in the books once." : "",
          ]
            .filter(Boolean)
            .join(" "),
      };
    });
    await run.step("A third copy arrives later", { simulated: true }, async () => {
      const answer = await deliver(message);
      return answer.status === 200
        ? {
            outcome: (seen) => (seen.newEntries === 0 ? "nothing_new" : "ok"),
            detail: `We deliver the same message again. ${
              answer.reason === "duplicate" ? "We know this message already." : "There was nothing left to write down."
            }`,
          }
        : { outcome: "refused", detail: "We deliver the same message again. It could not be handled right now, and Stripe would send it again." };
    });
  },

  async wrong_order(run) {
    const since = await bookAndPay(run, 1);
    let refundId = "";
    await run.step("Refund, before we know of the payment", {}, async () => {
      refundId = await refundOutsideApp(await run.paymentId(), `conticx-break-it-refund-${run.view.id}`);
      return {
        outcome: "ok",
        detail: (seen) =>
          `The money goes back at Stripe, as if someone refunded it in Stripe's dashboard. ${
            seen.booked ? "Stripe's own message about the payment was faster, so our books know the payment." : "Our books are still empty."
          }`,
      };
    });
    let paidMessage = "";
    let refundMessage = "";
    await run.step("Stripe writes both messages", {}, async () => {
      const paymentId = await run.paymentId();
      const found = await Promise.allSettled([
        messageAbout("payment_intent.succeeded", paymentId, since),
        messageAbout("refund.created", refundId, since),
      ]);
      const failed = found.find((f) => f.status === "rejected");
      if (failed) throw failed.reason;
      [paidMessage, refundMessage] = found.map((f) => (f.status === "fulfilled" ? f.value : ""));
      return { outcome: "ok", detail: "We read Stripe's own two messages." };
    });
    await run.step("The refund message arrives first", { simulated: true }, async () => {
      const { status } = await deliver(refundMessage);
      if (status !== 200) await settle(run);
      return {
        outcome: (seen) => (seen.newEntries > 0 || status !== 200 ? "ok" : "nothing_new"),
        detail: (seen) =>
          `We deliver the later message before the earlier one. A message only says: look at this payment. ${
            seen.newEntries === 0
              ? "This time it brought nothing new."
              : seen.newKinds.includes("sale")
                ? seen.newKinds.includes("refund")
                  ? "So both entries are written, the payment first."
                  : "So the payment is written. No money has moved for the refund so far."
                : "The payment was booked already, so now the refund follows."
          }`,
      };
    });
    await run.step("The payment message arrives last", { simulated: true }, async () => {
      const { status } = await deliver(paidMessage);
      return status === 200
        ? {
            outcome: (seen) => (seen.newEntries === 0 ? "nothing_new" : "ok"),
            detail: (seen) =>
              `We deliver the earlier message. ${seen.newEntries === 0 ? "Everything was in the books already." : "What was missing is written down."}`,
          }
        : { outcome: "refused", detail: "We deliver the earlier message. It could not be handled right now, and Stripe would send it again." };
    });
  },

  async cut_after_paying(run) {
    await bookAndPay(run, 1);
    await run.step("The connection breaks", { simulated: true }, async () => ({
      outcome: "ok",
      detail: (seen) =>
        seen.booked
          ? "Our server stops here. This time Stripe's own message had reached us before that, so the payment is booked without us doing anything."
          : "Our server stops here. The buyer has paid, we have written down nothing, and there is no ticket.",
    }));
    await look(
      run,
      "The next look at the order",
      "The buyer opens the order page, or the hold runs out. Both ask Stripe about the payment."
    );
    await look(run, "And once more", "Somebody looks again.");
  },

  async two_refunds(run) {
    await bookAndPay(run, 2);
    await run.step("Write it down", {}, async () => {
      await settle(run);
      return {
        outcome: (seen) => (seen.newEntries > 0 ? "ok" : "nothing_new"),
        detail: (seen) =>
          seen.newEntries > 0
            ? "The payment goes into the books, and the tickets are valid."
            : "Stripe's own message was faster: the payment is in the books already, and the tickets are valid.",
      };
    });
    await run.step("Return both tickets, twice at once", {}, async () => {
      const order = await peekOrder(run.booked.id);
      if (!order) throw new Error("order is gone");
      const ids = [randomUUID(), randomUUID()];
      const first = await Promise.allSettled(ids.map((id) => refundTickets(order, id, 2)));
      const answers: RefundOutcome[] = first.map((f) => (f.status === "fulfilled" ? f.value : "processing"));
      for (let i = 0; i < ids.length; i++) {
        for (let attempt = 0; attempt < 10 && answers[i] === "processing"; attempt++) {
          await sleep(500);
          answers[i] = await refundTickets((await peekOrder(order.id)) ?? order, ids[i], 2);
        }
      }
      const start = "Two requests for the same two tickets arrive at the same moment.";
      const count = (outcome: RefundOutcome) => answers.filter((a) => a === outcome).length;
      if (count("refunded") === 2) throw new Error("two refunds for the same tickets");
      if (count("refunded") === 0) {
        throw new RunStopped(
          count("refund_refused") > 0
            ? `${start} Stripe refused to pay back, so this run stopped here.`
            : `${start} The refund could not be finished yet, so this run stopped here.`
        );
      }
      return count("too_many") === 1
        ? {
            outcome: "refused",
            detail: `${start} One was paid back. The other was turned away: there were no tickets left to return.`,
          }
        : { outcome: "ok", detail: `${start} One was paid back. The other did not get a clear answer.` };
    });
  },
};
