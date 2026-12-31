// Can a dollar, a seat or a ticket vanish, appear or be counted twice?
//
// Random rounds against the real routes. A few guests want the same ten seats.
// They book, pay, poll, return tickets and repeat themselves, partly at the
// same moment, while Stripe has bad days and servers break between any two
// steps (tests/helpers/chaos.ts says how). After every action the things that
// must always hold are checked, by comparing three independent sources: Redis,
// the tables in Postgres, and what really happened at the stand-in for Stripe.
// At the end of a round the faults stop, only the normal recovery runs, and
// then everything has to fit exactly.
//
//   CHAOS_SEED    the run to repeat (printed by every run)
//   CHAOS_ROUND   only this round of it
//   CHAOS_ROUNDS  how many rounds
//
// A seed repeats every choice. Actions at the same moment can still meet in
// another order, so a failure that needs a race may take a few repeats.

import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { POST as postRefund } from "@/app/api/orders/[id]/refund/route";
import { POST as webhook } from "@/app/api/webhooks/stripe/route";
import { finishOpenRefunds } from "@/lib/refunds";
import { readOrderStatement, type StatementProblem } from "@/lib/order-statement";
import type { Order } from "@/lib/types";
import type { FakePayment, FakeRefund } from "../fakes/stripe";
import { expectBooksMatchStripe } from "../helpers/books";
import { Chaos, DEAD, Random, type Crash, type Server, type Service } from "../helpers/chaos";
import { adminDb, emptyTestDatabase } from "../helpers/database";
import { failRedisCommand } from "../helpers/faults";
import { createOwnedOrder, guestRequest, newGuest, orderRequest } from "../helpers/guest";
import { flushTestRedis, makeTestRedis } from "../helpers/redis";
import { makeWebhookRequest, signedEvent, signedRefundEvent, signWebhookBody } from "../helpers/webhook";
import { getFake } from "../setup/integration";

const EVENT = "midnight-parade";
const TIER = "VIP";
const CAPACITY = 10;
const PRICE = 11000; // one ticket, service fee included
const DEFAULT_ROUNDS = 30;
const STEPS = 16;

// ---------------------------------------------------------------------------
// What the guests know, and what they did.
// ---------------------------------------------------------------------------

interface RefundAsked {
  id: string;
  tickets: number;
  cents: number | null; // the amount the buyer confirmed
}

interface Booking {
  name: string; // for the trace
  cookie: string;
  attemptId: string;
  quantity: number;
  secrets: Set<string>;
  refunds: RefundAsked[];
}

interface Message {
  id: string;
  type: string;
  paymentId: string;
  refundId?: string;
  sent: number;
  accepted: boolean;
}

// Everything the three stores hold, read while nothing is running.
interface Picture {
  counter: number | null;
  orders: Order[];
  holds: string[];
  flags: Map<string, string>;
  rows: Map<string, Row>;
  entries: Entry[];
  requests: Map<string, Request_>;
}
interface Row {
  id: string;
  payment: string | null;
  closed: string | null;
  quantity: number;
  amount: number;
  returned: number;
}
interface Entry {
  kind: string;
  txn: string;
  order: string;
  payment: string;
  refund: string | null;
  lines: Record<string, number>;
}
interface Request_ {
  id: string;
  order: string;
  tickets: number;
  amount: number;
  status: string;
}

async function takePicture(): Promise<Picture> {
  const redis = (await makeTestRedis().eval(
    `local orders, flags = {}, {}
     for _, k in ipairs(redis.call('KEYS', 'order:*')) do table.insert(orders, redis.call('GET', k)) end
     for _, k in ipairs(redis.call('KEYS', 'reconcile:*')) do
       table.insert(flags, string.sub(k, 11)); table.insert(flags, cjson.decode(redis.call('GET', k)).reason)
     end
     return {redis.call('GET', KEYS[1]) or '', orders, redis.call('ZRANGE', 'pending_holds', 0, -1), flags}`,
    [`inventory:${EVENT}:${TIER}`],
    []
  )) as [string | number, (string | Order)[], string[], string[]];
  const [row] = await adminDb()`
    select (select coalesce(json_agg(json_build_object('id', order_id, 'payment', stripe_payment_id,
              'closed', close_reason, 'quantity', quantity, 'amount', amount_cents, 'returned', returned_tickets)), '[]')
              from conticx.payment_order) as rows,
           (select coalesce(json_agg(json_build_object('kind', kind, 'txn', stripe_txn_id, 'order', order_id,
              'payment', stripe_payment_id, 'refund', stripe_refund_id, 'lines',
              (select coalesce(json_object_agg(account, amount_cents), '{}') from conticx.line where entry_id = e.id))), '[]')
              from conticx.entry e) as entries,
           (select coalesce(json_agg(json_build_object('id', id, 'order', order_id, 'tickets', tickets,
              'amount', amount_cents, 'status', status)), '[]') from conticx.refund_request) as requests`;
  const flags = new Map<string, string>();
  for (let i = 0; i < redis[3].length; i += 2) flags.set(redis[3][i], redis[3][i + 1]);
  return {
    counter: redis[0] === "" ? null : Number(redis[0]),
    orders: redis[1].map((o) => (typeof o === "string" ? (JSON.parse(o) as Order) : o)),
    holds: redis[2],
    flags,
    rows: new Map((row.rows as Row[]).map((r) => [r.id, r])),
    entries: row.entries as Entry[],
    requests: new Map((row.requests as Request_[]).map((r) => [r.id, r])),
  };
}

const hasTicket = (o: Order) => o.status === "succeeded" || o.status === "refunded";
const validTickets = (o: Order) => (hasTicket(o) ? o.quantity - (o.ticketsReturned ?? 0) : 0);
const requestOf = (r: FakeRefund) => r.metadata.refund_request_id as string | undefined;
const isLive = (r: FakeRefund) => r.status !== "failed" && r.status !== "canceled";
const sum = (numbers: number[]) => numbers.reduce((a, b) => a + b, 0);

function must(holds: boolean, message: string): asserts holds {
  if (!holds) throw new Error(message);
}

// ---------------------------------------------------------------------------
// One round.
// ---------------------------------------------------------------------------

const counts: Record<string, number> = {};
const count = (what: string, by = 1) => (counts[what] = (counts[what] ?? 0) + by);

class Round {
  readonly trace: string[] = [];
  private readonly bookings: Booking[] = [];
  private readonly messages: Message[] = [];
  private readonly strays = new Set<string>(); // payments nobody booked
  private readonly secretsOut = new Set<string>(); // payment ids whose secret a buyer has
  private readonly seenPayments = new Map<string, string>();
  private readonly seenRefunds = new Map<string, string>();
  private picture!: Picture;
  private cookies: string[] = [];
  private readonly wanted: number;

  constructor(
    private readonly random: Random,
    private readonly chaos: Chaos,
    private readonly servers: Server[]
  ) {
    this.wanted = random.int(3, 7);
    chaos.log = (line) => this.trace.push(line);
  }

  async play(): Promise<void> {
    await Promise.all([flushTestRedis(), emptyTestDatabase()]);
    getFake().reset();
    this.chaos.saved500.clear();
    for (const s of this.servers) s.app.installation.forgetInstallation();
    this.cookies = await Promise.all([newGuest(), newGuest(), newGuest()]);
    this.picture = await takePicture();
    for (let step = 1; step <= STEPS; step++) await this.step(step);
    await this.recover();
    await this.checkEnd();
  }

  private say(line: string): void {
    this.trace.push(line);
  }

  // --- choosing ------------------------------------------------------------

  private async step(step: number): Promise<void> {
    const { random, chaos } = this;
    chaos.now = step;
    this.say(`step ${step}`);
    await chaos.deliverLate(step);
    this.stripeWeather();

    const together = random.chance(0.4) ? random.int(2, 4) : 1;
    const plans: (() => Promise<void>)[] = [];
    for (let i = 0; i < together; i++) plans.push(this.choose());
    if (together > 1) count("steps with several actions at once");

    for (let i = 0; i < this.servers.length; i++) {
      if (this.servers[i].dead) this.servers[i] = await chaos.server();
      this.servers[i].arm(random.chance(0.45) ? this.crash() : null);
    }
    const waits = plans.map(() => (together > 1 ? random.int(0, 12) : 0));
    await Promise.all(
      plans.map(async (plan, i) => {
        if (waits[i]) await new Promise((resolve) => setTimeout(resolve, waits[i]));
        await plan();
      })
    );
    await this.settleDown();
  }

  private async settleDown(): Promise<void> {
    await this.chaos.quiet();
    this.collectMessages();
    this.picture = await takePicture();
    await this.checkAlways();
  }

  private crash(): Crash {
    const { random } = this;
    const service = random.pick<Service>(["redis", "stripe", "postgres"]);
    const when = random.pick(
      service === "redis"
        ? (["before", "after", "late", "again"] as const)
        : service === "stripe"
          ? (["before", "after", "after", "late"] as const)
          : (["before", "after"] as const)
    );
    return {
      service,
      step: random.int(1, service === "redis" ? 9 : service === "stripe" ? 4 : 7),
      when,
      effect: when !== "again" && random.chance(0.5) ? "death" : "error",
    };
  }

  // How Stripe behaves during this step.
  private stripeWeather(): void {
    const { random } = this;
    const fake = getFake();
    if (fake.createErrors.count === 0 && random.chance(0.12)) {
      fake.createErrors = { count: random.int(1, 4), when: random.pick(["before", "after"]) };
    }
    // Stays until a refund meets it.
    if (fake.refundErrors.count === 0 && random.chance(0.12)) {
      fake.refundErrors = { count: 1, when: random.pick(["before", "after"]) };
    }
    fake.refundAnswersLost = random.chance(0.1) ? 1 : 0;
    fake.listReturns500 = random.chance(fake.createErrors.count ? 0.4 : 0.05);
    fake.refundListReturns500 = random.chance(0.1);
    fake.getReturns500 = random.chance(0.05);
    fake.accountReturns500 = random.chance(0.05);
    fake.movementsLate = random.chance(fake.movementsLate ? 0.6 : 0.1);
    fake.refundMode = random.chance(0.4) ? "waiting" : "instant";
    // Slow answers leave more room for two requests to pass each other.
    fake.delayMs = random.chance(0.4) ? random.int(2, 10) : 0;
    const on = [
      fake.createErrors.count && `${fake.createErrors.count} creates answer 500 (${fake.createErrors.when})`,
      fake.refundErrors.count && `a refund answers 500 (${fake.refundErrors.when})`,
      fake.refundAnswersLost && "a refund answer is lost",
      fake.listReturns500 && "payment list fails",
      fake.refundListReturns500 && "refund list fails",
      fake.getReturns500 && "payment reads fail",
      fake.accountReturns500 && "account read fails",
      fake.movementsLate && "fee records late",
      fake.refundMode === "waiting" && "refunds wait",
    ].filter(Boolean);
    if (on.length) this.say(`   Stripe: ${on.join(", ")}`);
  }

  // Picks an action that makes sense now and fixes all its random choices, so
  // that they don't depend on what runs beside it.
  private choose(): () => Promise<void> {
    const { random, picture } = this;
    const fake = getFake();
    const server = random.pick([0, 1]);
    const known = this.bookings.filter((b) => this.orderOf(b));
    const paid = known.filter((b) => hasTicket(this.orderOf(b)!));
    const pending = known.filter((b) => this.orderOf(b)!.status === "pending");
    const payable = pending.filter((b) => b.secrets.size > 0);
    const asked = known.filter((b) => b.refunds.length > 0);
    const refunds = fake.allRefunds();
    const waiting = refunds.filter((r) => r.status === "pending");
    const gone = refunds.filter((r) => r.status === "succeeded");
    const succeeded = fake.allPayments().filter((p) => p.status === "succeeded");

    const options: [number, () => () => Promise<void>][] = [];
    const offer = (weight: number, make: () => () => Promise<void>) => options.push([weight, make]);

    if (this.bookings.length < this.wanted) {
      offer(8, () => {
        const b: Booking = {
          name: `B${this.bookings.length + 1}`,
          cookie: random.pick(this.cookies),
          attemptId: randomUUID(),
          quantity: random.int(1, 4),
          secrets: new Set(),
          refunds: [],
        };
        this.bookings.push(b);
        return () => this.book(server, b, "books");
      });
    }
    if (this.bookings.length) {
      offer(3, () => {
        const b = random.pick(this.bookings);
        const other = random.chance(0.05);
        return () => this.book(server, b, "books again", other ? (b.quantity % 4) + 1 : b.quantity);
      });
      offer(1, () => {
        const b = random.pick(this.bookings);
        return () =>
          Promise.all([this.book(server, b, "books twice, 1st"), this.book(1 - server, b, "books twice, 2nd")]).then(() => {
            count("same booking twice at once");
          });
      });
    }
    if (payable.length) {
      offer(7, () => {
        const b = random.pick(payable);
        const card = random.chance(0.8) ? "ok" : "declined";
        return async () => this.pay(b, card);
      });
      offer(4, () => {
        const b = random.pick(payable);
        // The buyer pays while the hold runs out.
        return async () => {
          await Promise.all([this.expire(server, b), this.soon(random.int(0, 9), () => this.pay(b, "ok"))]);
        };
      });
    }
    const open = this.messages.filter((m) => !m.accepted);
    if (this.messages.length) {
      offer(open.length ? 5 : 1, () => {
        const m = random.pick(open.length && random.chance(0.85) ? open : this.messages);
        const twice = random.chance(0.15);
        return async () => {
          await Promise.all([this.deliver(server, m), ...(twice ? [this.deliver(1 - server, m)] : [])]);
        };
      });
    }
    if (known.length) {
      offer(4, () => {
        const b = random.pick(known);
        return () => this.poll(server, b);
      });
    }
    if (pending.length) {
      offer(2, () => {
        const b = random.pick(pending);
        return () => this.expire(server, b);
      });
      offer(1.5, () => {
        const b = random.pick(pending);
        // The hold runs out while the buyer sends the booking again.
        return async () => {
          await Promise.all([this.book(server, b, "books again"), this.expire(1 - server, b)]);
        };
      });
      offer(0.3, () => {
        const b = random.pick(pending);
        const refund = this.newRefund(b);
        return () => this.refund(server, b, refund, "asks for a refund too early");
      });
    }
    offer(1, () => () => this.sweep(server));
    if (paid.length) {
      offer(6, () => {
        const b = random.pick(paid);
        const refund = this.newRefund(b);
        return () => this.refund(server, b, refund, "returns");
      });
      offer(2, () => {
        const b = random.pick(paid);
        const [one, two] = [this.newRefund(b), this.newRefund(b)];
        return () =>
          Promise.all([
            this.refund(server, b, one, "returns, two at once"),
            this.refund(1 - server, b, two, "returns, two at once"),
          ]).then(() => {
            count("two refunds at once");
          });
      });
      offer(2.5, () => {
        const b = random.pick(paid);
        const refund = this.newRefund(b);
        return () =>
          Promise.all([
            this.refund(server, b, refund, "double-clicks its refund"),
            this.refund(1 - server, b, refund, "double-clicks its refund"),
          ]).then(() => {
            count("same refund twice at once");
          });
      });
      offer(0.7, () => {
        const b = random.pick(paid);
        return () => this.lookAtRefund(server, b);
      });
    }
    if (asked.length) {
      offer(3, () => {
        const b = random.pick(asked);
        const refund = random.pick(b.refunds);
        const twice = random.chance(0.2);
        return async () => {
          await Promise.all([
            this.refund(server, b, refund, "repeats its refund"),
            ...(twice ? [this.refund(1 - server, b, refund, "repeats its refund")] : []),
          ]);
          count("refund request repeated");
        };
      });
      offer(3, () => () => this.finishRun(server));
    }
    if (waiting.length) {
      offer(7, () => {
        const r = random.pick(waiting);
        return random.chance(0.5) ? async () => this.settle(r) : async () => this.failRefund(r);
      });
    }
    if (gone.length) {
      offer(3, () => {
        const r = random.pick(gone);
        return async () => this.failRefund(r);
      });
    }
    if (succeeded.length) {
      offer(1, () => {
        const p = random.pick(succeeded);
        const part = random.pick([1, 1, 0.5, 0.25]);
        return async () => this.dashboardRefund(p, part);
      });
    }
    if (known.length) {
      offer(0.5, () => {
        const order = random.chance(0.8) ? random.pick(picture.orders) : undefined;
        const n = this.strays.size + 1;
        return async () => this.strayPayment(n, order);
      });
    }

    let at = random.next() * sum(options.map(([weight]) => weight));
    const [, make] = options.find(([weight]) => (at -= weight) < 0) ?? options[0];
    count("actions");
    return make();
  }

  private soon(ms: number, act: () => void): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms)).then(act);
  }

  private orderOf(b: Booking): Order | undefined {
    return this.picture.orders.find((o) => o.attemptId === b.attemptId);
  }

  private newRefund(b: Booking): RefundAsked {
    const { random } = this;
    const order = this.orderOf(b)!;
    const tickets = random.chance(0.4) ? 1 : random.int(1, Math.max(1, random.chance(0.9) ? validTickets(order) : order.quantity));
    const price = tickets * PRICE; // right: every ticket costs the same
    const kind = random.next();
    const cents = kind < 0.45 ? null : kind < 0.85 ? price : price + random.pick([-1, 1, PRICE]);
    const refund = { id: randomUUID(), tickets, cents };
    b.refunds.push(refund);
    return refund;
  }

  // --- acting --------------------------------------------------------------

  private async call(server: number, what: string, request: (app: Server["app"]) => Promise<Response>) {
    const res = await this.servers[server].run(() => request(this.servers[server].app));
    if (res === DEAD) {
      this.say(`   ${what}: no answer`);
      return null;
    }
    const text = await res.text();
    const body = (text ? JSON.parse(text) : {}) as Record<string, unknown>;
    this.say(`   ${what}: ${res.status} ${body.code ?? body.status ?? body.reason ?? body.error ?? ""}`);
    if (body.code !== "ready") must(!text.includes("_secret_"), `${what}: a payment secret in an answer that isn't "ready"`);
    return { status: res.status, body };
  }

  private async book(server: number, b: Booking, what: string, quantity = b.quantity): Promise<void> {
    const answer = await this.call(server, `${b.name} ${what} (${quantity})`, (app) =>
      app.orders.POST(orderRequest(b.cookie, { eventId: EVENT, tierName: TIER, quantity, attemptId: b.attemptId }))
    );
    if (what !== "books") count("bookings repeated");
    if (!answer) return;
    if (answer.body.code === "sold_out") count("sold out");
    if (answer.body.code === "attempt_given_up") count("payments given up");
    if (answer.body.code !== "ready") return;

    // The buyer can pay from now on. Its payment id must be saved already.
    const secret = String(answer.body.clientSecret);
    const paymentId = secret.split("_secret_")[0];
    const [row] = await adminDb()`
      select stripe_payment_id, closed_at from conticx.payment_order where order_id = ${String(answer.body.orderId)}::uuid`;
    must(
      row?.stripe_payment_id === paymentId && row.closed_at === null,
      `${b.name} got the secret of ${paymentId}, but Postgres has ${row?.stripe_payment_id ?? "no payment"}${row?.closed_at ? ", closed" : ""}`
    );
    must(getFake().getPayment(paymentId)?.metadata.order_id === answer.body.orderId, `${b.name} got another order's secret`);
    b.secrets.add(secret);
    this.secretsOut.add(paymentId);
  }

  // The buyer types a card into Stripe's form. No server of ours is involved.
  private pay(b: Booking, card: "ok" | "declined"): void {
    const payment = [...b.secrets].map((s) => getFake().getPayment(s.split("_secret_")[0])!).find((p) => p.status !== "canceled");
    if (!payment || payment.status === "succeeded") return this.say(`   ${b.name} pays: Stripe says no`);
    getFake().pay(payment.id, card);
    this.say(`   ${b.name} pays ${payment.id.slice(0, 8)}: ${card}`);
    count(card === "ok" ? "payments" : "declined cards");
    if (card === "declined") this.newMessage("payment_intent.payment_failed", payment.id);
  }

  private async deliver(server: number, m: Message): Promise<void> {
    if (m.accepted || m.sent > 0) count("messages repeated");
    if (this.messages.some((o) => o.paymentId === m.paymentId && !o.accepted && o.sent === 0 && this.messages.indexOf(o) < this.messages.indexOf(m))) {
      count("messages out of order");
    }
    m.sent++;
    const object = m.refundId
      ? { id: m.refundId, object: "refund", payment_intent: m.paymentId }
      : { id: m.paymentId, object: "payment_intent" };
    const body = JSON.stringify({ id: m.id, object: "event", type: m.type, livemode: false, created: 1, data: { object } });
    const answer = await this.call(server, `message ${m.type} ${(m.refundId ?? m.paymentId).slice(0, 8)}`, (app) =>
      app.webhook.POST(makeWebhookRequest(body, signWebhookBody(body)))
    );
    if (answer?.status === 200) m.accepted = true;
  }

  private async poll(server: number, b: Booking): Promise<void> {
    const id = this.orderOf(b)!.id;
    await this.call(server, `${b.name} polls`, (app) =>
      app.status.GET(guestRequest(`/api/orders/${id}/status`, { cookie: b.cookie }), { params: Promise.resolve({ id }) })
    );
    count("polls");
  }

  // Any page view does an expiry pass.
  private async sweep(server: number): Promise<void> {
    const s = this.servers[server];
    const left = await s.run(() => s.app.store.getRemainingInventory(EVENT, TIER, CAPACITY).catch((e: Error) => e.name));
    this.say(`   expiry pass: ${left === DEAD ? "no answer" : `${left} left`}`);
  }

  private async expire(server: number, b?: Booking): Promise<void> {
    await makeTestRedis().eval(
      `for _, id in ipairs(redis.call('ZRANGE', 'pending_holds', 0, -1)) do
         if ARGV[1] == '' or ARGV[1] == id then
           local raw = redis.call('GET', 'order:' .. id)
           if raw then
             local order = cjson.decode(raw)
             order.holdExpiresAt = tonumber(ARGV[2])
             redis.call('SET', 'order:' .. id, cjson.encode(order))
           end
           redis.call('ZADD', 'pending_holds', 'XX', ARGV[2], id)
         end
       end
       return 1`,
      [],
      [b ? this.orderOf(b)!.id : "", String(Date.now() - 1000)]
    );
    this.say(`   ${b ? `the hold of ${b.name}` : "every hold"} runs out`);
    count("holds run out");
    await this.sweep(server);
  }

  private async refund(server: number, b: Booking, r: RefundAsked, what: string): Promise<void> {
    const id = this.orderOf(b)!.id;
    const answer = await this.call(server, `${b.name} ${what} (${r.tickets}, ${r.cents ?? "any amount"}, ${r.id.slice(0, 4)})`, (app) =>
      app.refund.POST(
        guestRequest(`/api/orders/${id}/refund`, {
          method: "POST",
          cookie: b.cookie,
          body: { requestId: r.id, tickets: r.tickets, ...(r.cents === null ? {} : { amountCents: r.cents }) },
        }),
        { params: Promise.resolve({ id }) }
      )
    );
    if (!answer) return;
    if (answer.body.code === "amount_changed") count("wrong refund amount refused");
    if (answer.body.code === "refunded") {
      const made = getFake().allRefunds().filter((f) => requestOf(f) === r.id && f.balance_transaction);
      must(made.length === 1, `${b.name} was told "refunded" for ${r.id}, Stripe has ${made.length} refunds for it`);
    }
  }

  private async lookAtRefund(server: number, b: Booking): Promise<void> {
    const id = this.orderOf(b)!.id;
    await this.call(server, `${b.name} looks at its refunds`, (app) =>
      app.refund.GET(guestRequest(`/api/orders/${id}/refund`, { cookie: b.cookie }), { params: Promise.resolve({ id }) })
    );
  }

  // The finishing run takes requests older than a minute.
  private async finishRun(server: number): Promise<void> {
    await adminDb()`
      update conticx.refund_request set created_at = least(created_at, now() - interval '2 minutes') where status = 'open'`;
    const s = this.servers[server];
    const done = await s.run(() => s.app.refunds.finishOpenRefunds().catch((e: Error) => e.name));
    this.say(`   finishing run: ${done === DEAD ? "no answer" : JSON.stringify(done)}`);
    count("finishing runs");
  }

  private settle(r: FakeRefund): void {
    if (r.status !== "pending") return;
    getFake().settleRefund(r.id);
    this.say(`   Stripe: the money of ${r.id.slice(0, 8)} leaves`);
    count("waiting refunds settled");
  }

  private failRefund(r: FakeRefund): void {
    if (!isLive(r)) return;
    const left = r.balance_transaction !== null;
    getFake().failRefund(r.id);
    this.say(`   Stripe: ${r.id.slice(0, 8)} fails ${left ? "after" : "before"} its money left`);
    count(left ? (requestOf(r) ? "late failures" : "late failures of dashboard refunds") : "refunds failed before the money left");
  }

  private dashboardRefund(p: FakePayment, part: number): void {
    const fake = getFake();
    const back = sum(fake.allRefunds().filter((r) => r.payment_intent === p.id && isLive(r)).map((r) => r.amount));
    const amount = Math.floor((p.amount - back) * part);
    if (amount <= 0) return;
    const mode = fake.refundMode;
    fake.refundMode = "instant";
    const made = fake.dashboardRefund(p.id, amount);
    fake.refundMode = mode;
    this.say(`   dashboard: ${made.id.slice(0, 8)} gives back ${amount} of ${p.id.slice(0, 8)}`);
    count("dashboard refunds");
  }

  // Money for an order that can't take it, for example a second payment
  // somebody confirmed by hand.
  private strayPayment(n: number, order?: Order): void {
    const id = `pi_stray${n}`;
    getFake().seedPayment({ id, orderId: order?.id ?? randomUUID(), amount: order?.amountCents ?? PRICE, status: "succeeded" });
    this.strays.add(id);
    this.say(`   a payment nobody asked for: ${id} for ${order ? `a ${order.status} order` : "an unknown order"}`);
    count("payments no order can take");
  }

  // --- Stripe's messages ---------------------------------------------------

  private newMessage(type: string, paymentId: string, refundId?: string): void {
    if (this.random.chance(0.3)) return void count("messages never sent");
    this.messages.push({
      id: `evt_${randomUUID().replace(/-/g, "")}`, type, paymentId, refundId, sent: 0, accepted: false,
    });
  }

  // Stripe writes a message about everything that changed in this step.
  private collectMessages(): void {
    for (const p of getFake().allPayments()) {
      if (this.seenPayments.get(p.id) === p.status) continue;
      this.seenPayments.set(p.id, p.status);
      if (p.status === "succeeded" || p.status === "canceled") this.newMessage(`payment_intent.${p.status}`, p.id);
    }
    for (const r of getFake().allRefunds()) {
      const before = this.seenRefunds.get(r.id);
      if (before === r.status) continue;
      this.seenRefunds.set(r.id, r.status);
      this.newMessage(before === undefined ? "refund.created" : r.status === "failed" ? "refund.failed" : "refund.updated", r.payment_intent, r.id);
    }
  }

  // --- what must always hold -----------------------------------------------

  private async checkAlways(): Promise<void> {
    const { picture } = this;
    const fake = getFake();
    const refunds = fake.allRefunds();

    // The books: every entry adds up, and is one real movement, taken once.
    const [totals] = await adminDb()`
      select coalesce(sum(amount_cents), 0)::text as total,
             (select count(*) from (select 1 from conticx.entry e left join conticx.line l on l.entry_id = e.id
                group by e.id having count(l.account) < 2 or coalesce(sum(l.amount_cents), 1) <> 0) x)::int as wrong
        from conticx.line`;
    must(totals.total === "0" && totals.wrong === 0, `the books don't add up: total ${totals.total}, ${totals.wrong} wrong entries`);
    const real = new Map(fake.allMovements().map((m) => [m.id, m]));
    const booked = new Set<string>();
    for (const e of picture.entries) {
      const m = real.get(e.txn);
      must(m !== undefined, `booked, but not at Stripe: ${e.kind} ${e.txn}`);
      must(!booked.has(e.txn), `booked twice: ${e.kind} ${e.txn}`);
      booked.add(e.txn);
      must(
        (e.lines.stripe_balance ?? 0) === m.net && (e.lines.stripe_fees ?? 0) === m.fee,
        `${e.kind} ${e.txn} has other amounts than Stripe`
      );
      const kinds = m.type === "charge" ? ["sale", "unmatched_payment"] : [m.type === "refund" ? "refund" : "refund_failed"];
      must(kinds.includes(e.kind), `a ${m.type} is booked as ${e.kind}`);
      must(e.refund === null || e.refund === m.source, `${e.kind} ${e.txn} names the wrong refund`);
      must(fake.getPayment(e.payment)?.metadata.order_id === e.order, `${e.kind} ${e.txn} is booked for the wrong order`);
    }

    // Refunds: one per request, for its amount, and never more than was paid.
    for (const r of picture.requests.values()) {
      const made = refunds.filter((f) => requestOf(f) === r.id);
      must(made.length <= 1, `request ${r.id} has ${made.length} refunds at Stripe`);
      must(made.every((f) => f.amount === r.amount), `request ${r.id} gave back another amount`);
      const moved = made.some((f) => f.balance_transaction);
      if (r.status === "refused") must(!moved, `request ${r.id} is refused, but its money left`);
      if (r.status === "done" || r.status === "failed_later") must(moved, `request ${r.id} is ${r.status}, but no money left`);
      const asked = this.bookings.flatMap((b) => b.refunds).find((a) => a.id === r.id);
      must(asked !== undefined && asked.tickets === r.tickets, `request ${r.id} isn't what the buyer asked for`);
      must(asked.cents === null || asked.cents === r.amount, `request ${r.id} gives ${r.amount}, the buyer confirmed ${asked.cents}`);
    }
    // A new repeat key would be a second refund as soon as two sends overlap.
    const keys = new Map<string, string | null>();
    for (const c of fake.refundCalls()) {
      const id = c.body["metadata[refund_request_id]"];
      must(c.idempotencyKey !== null && (keys.get(id) ?? c.idempotencyKey) === c.idempotencyKey, `request ${id} was sent with a new repeat key`);
      keys.set(id, c.idempotencyKey);
    }
    for (const row of picture.rows.values()) {
      const entries = picture.entries.filter((e) => e.order === row.id);
      const paid = -sum(entries.map((e) => e.lines.sales ?? 0));
      const back = sum(entries.map((e) => e.lines.refunds ?? 0));
      must(entries.filter((e) => e.kind === "sale").length <= 1, `order ${row.id} is sold twice`);
      must(back <= paid, `order ${row.id} got back ${back} of ${paid}`);
      const reserved = [...picture.requests.values()].filter((r) => r.order === row.id && r.status !== "refused");
      must(sum(reserved.map((r) => r.amount)) <= row.amount, `the requests of order ${row.id} are worth more than its price`);
      must(sum(reserved.map((r) => r.tickets)) <= row.quantity, `the requests of order ${row.id} return more tickets than it has`);
      // A ticket only counts as returned once its money has left.
      const { own, everything } = this.returnedAtStripe(row);
      must(row.returned <= (everything ? row.quantity : own), `order ${row.id}: ${row.returned} tickets returned, money left for ${own}`);
    }

    // Tickets and seats.
    let taken = 0;
    for (const o of picture.orders) {
      const row = picture.rows.get(o.id);
      const sold = picture.entries.some((e) => e.order === o.id && e.kind === "sale");
      if (hasTicket(o)) must(sold, `order ${o.id} has a ticket, but no booked sale`);
      must((o.ticketsReturned ?? 0) <= (row?.returned ?? 0), `order ${o.id} freed seats before Postgres counted them as returned`);
      if (o.status === "expired" || o.status === "failed") {
        // Its seats are free, so nobody may have paid or still be able to.
        for (const p of fake.allPayments()) {
          if (p.metadata.order_id !== o.id || !(p.id === row?.payment || this.secretsOut.has(p.id))) continue;
          must(p.status === "canceled", `the seats of order ${o.id} are free, but its payment is ${p.status}`);
        }
      }
      const valid = sold ? row!.quantity - row!.returned : 0;
      taken += Math.max(o.status === "pending" ? o.quantity : validTickets(o), valid);
    }
    must(
      picture.counter === null || (picture.counter >= 0 && picture.counter + taken <= CAPACITY),
      `oversold: ${picture.counter} seats left, ${taken} held or sold, capacity ${CAPACITY}`
    );
  }

  // Which tickets of an order must count as returned, by Stripe's side alone.
  private returnedAtStripe(row: Row) {
    const moved = getFake().allRefunds().filter((r) => r.payment_intent === row.payment && r.balance_transaction);
    const mine = moved.filter((r) => requestOf(r));
    const own = sum(mine.map((r) => this.picture.requests.get(requestOf(r)!)?.tickets ?? 0));
    return {
      own,
      ownCents: sum(mine.map((r) => r.amount)),
      byHand: moved.length > mine.length,
      // All the money was away at some moment.
      everything: moved.length > mine.length && sum(moved.map((r) => r.amount)) >= row.amount,
      back: sum(moved.filter(isLive).map((r) => r.amount)),
    };
  }

  // --- the end of a round --------------------------------------------------

  // No more faults, and only what happens by itself or by a visitor: expiry,
  // the status page, repeated requests, the finishing run.
  private async recover(): Promise<void> {
    const { random, chaos } = this;
    const fake = getFake();
    this.say("recovery");
    await chaos.deliverLate();
    Object.assign(fake, {
      createErrors: { count: 0, when: "before" }, refundErrors: { count: 0, when: "before" }, refundAnswersLost: 0,
      listReturns500: false, refundListReturns500: false, getReturns500: false, accountReturns500: false,
      movementsLate: false, refundMode: "instant", delayMs: 0,
    });
    for (const [i, s] of this.servers.entries()) if (s.dead) this.servers[i] = await chaos.server();
    for (const s of this.servers) s.arm(null);
    for (const r of fake.allRefunds()) {
      if (r.status === "pending" && random.chance(0.8)) {
        if (random.chance(0.7)) this.settle(r);
        else this.failRefund(r);
      }
    }
    // Nothing but its message leads to money no order can take.
    for (const id of this.strays) {
      await this.deliver(0, { id: `evt_${randomUUID()}`, type: "payment_intent.succeeded", paymentId: id, sent: 0, accepted: false });
    }

    this.picture = await takePicture();
    const repeats = this.bookings.flatMap((b) =>
      this.orderOf(b) ? b.refunds.filter(() => random.chance(0.6)).map((r) => ({ b, r })) : []
    );
    // Some buyers never come back. Only a refund we didn't start, or one that
    // failed later, needs a message or a look at the status page to be found.
    const visitors = this.bookings.filter((b) => {
      const order = this.orderOf(b);
      const byThemselves = fake
        .allRefunds()
        .some((r) => r.payment_intent === order?.paymentId && (!requestOf(r) || r.failure_balance_transaction));
      return order !== undefined && (random.chance(0.6) || byThemselves);
    });
    const parts = random.shuffle<() => Promise<void>>([
      () => this.expire(random.int(0, 1)),
      async () => {
        for (const b of random.shuffle(visitors)) await this.poll(random.int(0, 1), b);
      },
      async () => {
        for (const { b, r } of repeats) await this.refund(random.int(0, 1), b, r, "repeats its refund");
      },
      () => this.finishRun(random.int(0, 1)),
    ]);
    for (let pass = 0; pass < 2; pass++) for (const part of parts) await part();
    // Money that reached a closed order meanwhile.
    for (const id of this.strays) {
      await this.deliver(0, { id: `evt_${randomUUID()}`, type: "payment_intent.succeeded", paymentId: id, sent: 0, accepted: false });
    }
    await this.settleDown();
  }

  private async checkEnd(): Promise<void> {
    const { picture } = this;
    const fake = getFake();
    this.say("end");
    const missing = fake.allMovements().filter((m) => !picture.entries.some((e) => e.txn === m.id));
    must(
      missing.length === 0,
      `at Stripe, but not in the books: ${missing.map((m) => `${m.type} ${m.amount} (${m.source.slice(0, 8)})`).join(", ")}`
    );
    await expectBooksMatchStripe();

    // Seats: every one is free, or belongs to a valid ticket.
    must(picture.holds.length === 0 && picture.orders.every((o) => o.status !== "pending"), "an order is still pending");
    const valid = sum(picture.orders.map(validTickets));
    if (picture.counter !== null) {
      must(picture.counter + valid === CAPACITY, `${picture.counter} seats left and ${valid} valid tickets, capacity ${CAPACITY}`);
    }

    // Every payment is a sale with its ticket, or owed to a buyer and flagged.
    for (const p of fake.allPayments().filter((p) => p.status === "succeeded")) {
      const id = p.metadata.order_id;
      const row = picture.rows.get(id);
      const kind = picture.entries.find((e) => e.payment === p.id && ["sale", "unmatched_payment"].includes(e.kind))?.kind;
      if (row?.payment === p.id) {
        const order = picture.orders.find((o) => o.id === id);
        must(kind === "sale" && order !== undefined && hasTicket(order), `${p.id} is paid, but it is ${kind} and its order ${order?.status}`);
      } else {
        must(kind === "unmatched_payment", `${p.id} belongs to no order, but is booked as ${kind}`);
        must(/^(money_|conflict_succeeded)/.test(picture.flags.get(id) ?? ""), `money for order ${id} isn't flagged for a person`);
      }
    }

    for (const id of new Set([...picture.orders.map((o) => o.id), ...picture.entries.map((e) => e.order)])) {
      await this.checkOrder(id);
    }
    for (const r of picture.requests.values()) {
      if (r.status === "open") {
        // Fine only if Stripe still waits, or a person has to look: a saved
        // error under this key, or money taken by hand in the dashboard.
        const made = fake.allRefunds().find((f) => requestOf(f) === r.id);
        const byHand = fake.allRefunds().some((f) => f.payment_intent === picture.rows.get(r.order)?.payment && !requestOf(f));
        must(
          made ? made.status === "pending" : this.chaos.saved500.has(r.id) || byHand,
          `request ${r.id} is still open, Stripe has ${made ? `a ${made.status} refund` : "none"}`
        );
      }
      count(`requests ${r.status}`);
      if (r.status === "done" && r.tickets < picture.rows.get(r.order)!.quantity) count("part refunds");
    }
    count("refunds", fake.allRefunds().filter((r) => r.balance_transaction).length);
  }

  private async checkOrder(id: string): Promise<void> {
    const { picture } = this;
    const statement = (await readOrderStatement(id))!;
    const row = picture.rows.get(id);
    const order = picture.orders.find((o) => o.id === id);
    const required = new Set<StatementProblem>();
    const allowed = new Set<StatementProblem>();

    if (sum(picture.entries.filter((e) => e.order === id).map((e) => e.lines.owed_to_buyers ?? 0)) !== 0) required.add("owed_to_buyer");
    const sold = picture.entries.some((e) => e.order === id && e.kind === "sale");
    if (sold) {
      const r = this.returnedAtStripe(row!);
      must(
        row!.returned === r.own || (r.everything && row!.returned === row!.quantity),
        `order ${id}: ${row!.returned} tickets returned, money left for ${r.own}`
      );
      if (r.byHand && r.back >= row!.amount) must(row!.returned === row!.quantity, `order ${id}: all money is back, but a ticket is valid`);
      must((order!.ticketsReturned ?? 0) === row!.returned, `order ${id}: ${row!.returned} tickets returned, ${order!.ticketsReturned ?? 0} seats freed`);
      // The buyer has a ticket or its money, or somebody is told.
      const due = row!.returned === row!.quantity ? row!.amount : r.ownCents;
      if (r.back < due) {
        must(statement.problems.length > 0, `order ${id}: ${due} should be back, ${r.back} is, and nothing shows it`);
        required.add("refund_failed_later");
        allowed.add("money_and_tickets_differ");
      }
      if (r.back > due) {
        required.add("money_and_tickets_differ");
        allowed.add("ticket_without_money");
      }
    }
    for (const p of required) must(statement.problems.includes(p), `order ${id}: the statement doesn't show ${p}`);
    for (const p of statement.problems) must(required.has(p) || allowed.has(p), `order ${id}: unexpected ${p}`);
  }
}

// ---------------------------------------------------------------------------

// A kind of trouble that never happened proves nothing, so a normal run fails
// without it. The rare ones get a few more rounds first.
const EXTRA_ROUNDS = 15;
const KINDS = [
  "steps with several actions at once", "same booking twice at once", "bookings repeated", "sold out",
  "payments", "declined cards", "holds run out", "polls",
  "messages repeated", "messages out of order", "messages never sent",
  "refunds", "part refunds", "two refunds at once", "same refund twice at once", "refund request repeated", "wrong refund amount refused", "finishing runs",
  "waiting refunds settled", "refunds failed before the money left", "late failures",
  "dashboard refunds", "payments no order can take",
  "redis before", "redis after", "redis late", "redis again",
  "stripe before", "stripe after", "stripe late", "postgres before", "postgres after", "death", "error",
  "POST /v1/payment_intents", "POST /v1/refunds", "GET /v1/refunds", "GET /v1/payment_intents",
];

describe("random crashes", () => {
  const chaos = new Chaos();
  const servers: Server[] = [];

  beforeAll(async () => {
    vi.stubEnv("HOLD_EXPIRY_PROVIDER_BUDGET_MS", "600000");
    for (const method of ["log", "info", "warn", "error"] as const) vi.spyOn(console, method).mockImplementation(() => {});
  });

  afterAll(async () => {
    await chaos.stop();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("never loses, invents or doubles a dollar, a seat or a ticket", { timeout: 600_000 }, async () => {
    const seed = Number(process.env.CHAOS_SEED ?? Math.floor(Math.random() * 1e9));
    const only = process.env.CHAOS_ROUND ? Number(process.env.CHAOS_ROUND) : null;
    const rounds = Number(process.env.CHAOS_ROUNDS ?? DEFAULT_ROUNDS);
    chaos.install();
    servers.push(await chaos.server(), await chaos.server());

    const checksKinds = only === null && rounds >= DEFAULT_ROUNDS;
    const neverSeen = () => {
      const seen: Record<string, number> = { ...counts, ...chaos.moments, ...chaos.stripeErrors };
      return KINDS.filter((kind) => !seen[kind]);
    };
    const goesOn = (n: number) => n <= rounds || (checksKinds && n <= rounds + EXTRA_ROUNDS && neverSeen().length > 0);

    const started = Date.now();
    for (let n = only ?? 1; only === null ? goesOn(n) : n === only; n++) {
      const round = new Round(new Random(seed * 1000 + n), chaos, servers);
      try {
        await round.play();
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        throw new Error(
          `${message}\n\nRepeat with CHAOS_SEED=${seed} CHAOS_ROUND=${n} (after ${Date.now() - started} ms). What happened:\n${round.trace.join("\n")}`,
          { cause: err }
        );
      }
      count("rounds");
    }

    const crashes = chaos.crashes;
    process.stdout.write(
      `\nrandom crashes, seed ${seed}: ${counts.rounds} rounds, ${counts.actions} actions, ` +
        `crashes redis ${crashes.redis} / stripe ${crashes.stripe} / postgres ${crashes.postgres}, ` +
        `${counts.payments ?? 0} payments, ${counts.refunds ?? 0} refunds, ${counts["late failures"] ?? 0} late failures, ` +
        `${((Date.now() - started) / 1000).toFixed(1)} s\n`
    );
    if (process.env.CHAOS_DETAILS) {
      process.stdout.write(`${JSON.stringify({ ...counts, ...chaos.moments, ...chaos.stripeErrors }, null, 1)}\n`);
    }
    if (!checksKinds) return;
    expect(neverSeen(), `seed ${seed}: these never happened`).toEqual([]);
  });
});

// The shortest way to each fault the random rounds led to. All fixed since.
describe("found by random crashes", () => {
  async function refundedByHandThenFailed() {
    const { orderId, paymentId } = await createOwnedOrder();
    getFake().pay(paymentId);
    expect((await webhook(signedEvent({ paymentId }))).status).toBe(200);
    const made = getFake().dashboardRefund(paymentId, PRICE);
    expect((await webhook(signedRefundEvent("refund.created", made.id, paymentId))).status).toBe(200);
    getFake().failRefund(made.id);
    // 200: Stripe will not send it again.
    expect((await webhook(signedRefundEvent("refund.failed", made.id, paymentId))).status).toBe(200);
    return orderId;
  }

  it("books the money that comes back when a dashboard refund fails later", async () => {
    await refundedByHandThenFailed();
    await expectBooksMatchStripe();
  });

  it("books a dashboard refund that had already failed when its first message arrived", async () => {
    const { paymentId } = await createOwnedOrder();
    getFake().pay(paymentId);
    expect((await webhook(signedEvent({ paymentId }))).status).toBe(200);
    const made = getFake().dashboardRefund(paymentId, PRICE);
    getFake().failRefund(made.id);
    expect((await webhook(signedRefundEvent("refund.failed", made.id, paymentId))).status).toBe(200);
    await expectBooksMatchStripe();
  });

  it("shows a buyer who has neither ticket nor money after a dashboard refund failed", async () => {
    const orderId = await refundedByHandThenFailed();
    const statement = await readOrderStatement(orderId);
    expect(statement?.tickets.valid).toBe(0);
    expect(statement?.problems).not.toEqual([]);
  });

  // Half the price was given back by hand, then the buyer returned the ticket
  // for the other half. Whichever half fails, $55 is still with us.
  it.each(["the dashboard's half", "the buyer's half"])("shows that money is missing when %s fails later", async (which) => {
    const { orderId, paymentId, cookie } = await createOwnedOrder();
    getFake().pay(paymentId);
    const byHand = getFake().dashboardRefund(paymentId, PRICE / 2);
    expect((await webhook(signedEvent({ paymentId }))).status).toBe(200);
    const res = await postRefund(
      guestRequest(`/api/orders/${orderId}/refund`, { method: "POST", cookie, body: { requestId: randomUUID(), tickets: 1 } }),
      { params: Promise.resolve({ id: orderId }) }
    );
    expect(res.status).toBe(200);
    const failing = which === "the dashboard's half" ? byHand : getFake().allRefunds()[1];
    getFake().failRefund(failing.id);
    expect((await webhook(signedRefundEvent("refund.failed", failing.id, paymentId))).status).toBe(200);

    await expectBooksMatchStripe();
    const statement = await readOrderStatement(orderId);
    expect(statement).toMatchObject({ tickets: { valid: 0 }, money: { paidCents: PRICE, refundedCents: PRICE / 2 } });
    expect(statement?.problems).toContain("refund_failed_later");
  });

  it("frees the seat of a booked refund without anybody opening the status page", async () => {
    const { orderId, paymentId, cookie } = await createOwnedOrder();
    getFake().pay(paymentId);
    expect((await webhook(signedEvent({ paymentId }))).status).toBe(200);
    // It stops after the refund is booked, before Redis hears about it. The same
    // script also runs before the refund, so it may only fail once there is one.
    const restore = failRedisCommand((body) => getFake().allRefunds().length > 0 && body.includes("BAD_TICKETS_RETURNED"));
    const res = await postRefund(
      guestRequest(`/api/orders/${orderId}/refund`, { method: "POST", cookie, body: { requestId: randomUUID(), tickets: 1 } }),
      { params: Promise.resolve({ id: orderId }) }
    );
    expect(res.status).toBe(503);
    restore();
    const [request] = await adminDb()`select status from conticx.refund_request where order_id = ${orderId}`;
    expect(request.status).toBe("done");
    const freeSeats = async () => Number(await makeTestRedis().get(`inventory:${EVENT}:${TIER}`));
    expect(await freeSeats()).toBe(CAPACITY - 1);
    expect(await finishOpenRefunds()).toEqual({ looked: 1, failed: 0 });
    expect(await freeSeats()).toBe(CAPACITY);
  });
});
