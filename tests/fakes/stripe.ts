// A small in-process stand-in for the Stripe API. It implements only what the
// app calls, with the behaviour the app relies on, as Stripe documents it:
//
//   - An Idempotency-Key stores the first answer, 500s included, and returns
//     it again. The same key with other parameters is an error. A second
//     request while the first is still running gets a 409.
//   - A payment starts as requires_payment_method. A declined card puts it
//     back there. A canceled payment can't be paid, a succeeded one can't be
//     canceled.
//   - Lists return the newest first, 100 at most, with has_more.
//   - Every change to the balance is a movement (txn_...) with amount, fee and
//     net. A paid charge has one, a refund has one, and a refund that fails
//     after the money left has a second one that brings it back.
//   - The refunds of a payment can't add up to more than was paid.
//
// It is not a Stripe simulator. What the real test mode does is checked by
// the separate live tests. Tests switch special cases on with explicit knobs.

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";

export interface RecordedCall {
  method: string;
  path: string;
  query: Record<string, string>;
  body: Record<string, string>;
  idempotencyKey: string | null;
}

export interface FakePayment {
  id: string;
  object: "payment_intent";
  client_secret: string;
  status: string;
  amount: number;
  currency: string; // lower case, as Stripe returns it
  created: number; // seconds
  livemode: boolean;
  metadata: Record<string, string>;
}

export interface FakeMovement {
  id: string;
  object: "balance_transaction";
  type: string;
  amount: number;
  fee: number;
  net: number;
  currency: string;
  created: number;
  source: string;
}

export interface FakeRefund {
  id: string;
  object: "refund";
  status: string;
  amount: number;
  payment_intent: string;
  created: number;
  metadata: Record<string, string>;
  balance_transaction: string | null;
  failure_balance_transaction: string | null;
}

// Per-request control over POST /v1/payment_intents, consumed one per create
// call in arrival order. Driven by promises, never by sleeps.
export interface CreateGate {
  arrived?: () => void; // called when the request reaches the fake
  beforeStore?: Promise<void>; // awaited before the payment is made
  response?: Promise<void>; // awaited after it is made, before the answer
}

interface SavedAnswer {
  fingerprint: string;
  answer: { status: number; body: unknown } | null; // null while running
}

export class FakeStripe {
  readonly calls: RecordedCall[] = [];
  private readonly payments = new Map<string, FakePayment>();
  private readonly keys = new Map<string, SavedAnswer>();
  private readonly charges = new Map<string, { id: string; movement: string }>(); // by payment id
  private readonly refunds = new Map<string, FakeRefund>();
  private readonly movements = new Map<string, FakeMovement>();
  private readonly events: { id: string; type: string; created: number; object: unknown }[] = [];
  private server: Server | null = null;
  private seq = 0;

  accountId = "acct_fake";
  accountCurrency = "usd";
  // Every answer waits this long: drives the app's own time limit.
  delayMs = 0;
  getReturnsNonJson = false;
  getReturns500 = false;
  listReturns500 = false;
  accountReturns500 = false;
  // Reads fail once a cancel request was seen.
  getFailsAfterCancel = false;
  readonly getDelayMsFor = new Map<string, number>();
  // The cancel is applied, but the answer comes late.
  cancelDelayMs = 0;
  // The cancel is refused; if set, the payment also moves to this status, as
  // when the buyer paid at the same moment.
  cancelRefused = false;
  statusAfterRefusedCancel: string | null = null;
  // The payment is made, but the answer comes late.
  createResponseDelayMs = 0;
  // Number of create calls to answer with a 500. "after" also makes the
  // payment, "before" does not.
  createErrors: { count: number; when: "before" | "after" } = { count: 0, when: "before" };
  // Refuses every create request with this answer.
  createRefusal: { status: number; code: string } | null = null;
  readonly createGates: CreateGate[] = [];
  // Stripe has not written its messages yet.
  eventsLate = false;
  // The list of balance movements answers 500.
  movementListReturns500 = false;
  // Refuses every confirm request with this code.
  confirmRefusal: string | null = null;
  // Stripe is late with the fee record of paid charges.
  movementsLate = false;
  // Refund lists answer 500.
  refundListReturns500 = false;
  // Like createErrors, for POST /v1/refunds.
  refundErrors: { count: number; when: "before" | "after" } = { count: 0, when: "before" };
  // The connection breaks after a refund was made: no answer at all.
  refundAnswersLost = 0;
  // Refuses every refund with this code.
  refundRefusal: string | null = null;
  // "waiting": new refunds stay pending and move no money until settleRefund().
  refundMode: "instant" | "waiting" = "instant";

  async start(port = 0): Promise<string> {
    this.server = createServer((req, res) => {
      this.handle(req, res).catch(() => fail(res, 500, "api_error"));
    });
    await new Promise<void>((resolve, reject) => {
      this.server!.once("error", reject);
      this.server!.listen(port, "127.0.0.1", resolve);
    });
    const address = this.server.address();
    if (!address || typeof address === "string") throw new Error("fake stripe failed to bind a port");
    return `http://127.0.0.1:${address.port}`;
  }

  async stop(): Promise<void> {
    if (!this.server) return;
    const server = this.server;
    this.server = null;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  reset(): void {
    this.calls.length = 0;
    this.payments.clear();
    this.keys.clear();
    this.charges.clear();
    this.refunds.clear();
    this.movements.clear();
    this.events.length = 0;
    this.eventsLate = false;
    this.movementListReturns500 = false;
    this.confirmRefusal = null;
    this.movementsLate = false;
    this.refundListReturns500 = false;
    this.refundErrors = { count: 0, when: "before" };
    this.refundAnswersLost = 0;
    this.refundRefusal = null;
    this.refundMode = "instant";
    this.seq = 0;
    this.accountId = "acct_fake";
    this.accountCurrency = "usd";
    this.delayMs = 0;
    this.getReturnsNonJson = false;
    this.getReturns500 = false;
    this.listReturns500 = false;
    this.accountReturns500 = false;
    this.getFailsAfterCancel = false;
    this.getDelayMsFor.clear();
    this.cancelDelayMs = 0;
    this.cancelRefused = false;
    this.statusAfterRefusedCancel = null;
    this.createResponseDelayMs = 0;
    this.createErrors = { count: 0, when: "before" };
    this.createRefusal = null;
    this.createGates.length = 0;
  }

  createCalls(): RecordedCall[] {
    return this.calls.filter((c) => c.method === "POST" && c.path === "/v1/payment_intents");
  }

  cancelCalls(): RecordedCall[] {
    return this.calls.filter((c) => c.method === "POST" && c.path.endsWith("/cancel"));
  }

  getPayment(id: string): FakePayment | undefined {
    return this.payments.get(id);
  }

  // In the order they were made.
  allPayments(): FakePayment[] {
    return [...this.payments.values()];
  }

  // The buyer pays in Stripe's form. Throws where Stripe would refuse, so a
  // test can't pay a canceled payment by accident.
  pay(id: string, card: "ok" | "declined" = "ok"): FakePayment {
    const payment = this.payments.get(id);
    if (!payment) throw new Error(`fake stripe: no payment ${id}`);
    if (payment.status === "canceled" || payment.status === "succeeded") {
      throw new Error(`fake stripe: a ${payment.status} payment can't be paid`);
    }
    payment.status = card === "ok" ? "succeeded" : "requires_payment_method";
    if (card === "ok") {
      this.chargeOf(payment);
      this.note("payment_intent.succeeded", { ...payment });
    }
    return payment;
  }

  refundCalls(): RecordedCall[] {
    return this.calls.filter((c) => c.method === "POST" && c.path === "/v1/refunds");
  }

  allRefunds(): FakeRefund[] {
    return [...this.refunds.values()];
  }

  // Everything that ever changed the balance, oldest first. The truth the
  // books are compared with.
  allMovements(): FakeMovement[] {
    for (const payment of this.payments.values()) this.chargeOf(payment);
    return [...this.movements.values()];
  }

  // Money leaving for our bank account. The app doesn't book it.
  payout(amount: number): string {
    return this.move("payout", -amount, 0, `po_${++this.seq}`);
  }

  // A buyer's bank takes a payment back, with a fee. The app doesn't book it.
  dispute(paymentId: string): string {
    return this.move("adjustment", -this.payments.get(paymentId)!.amount, 1500, `du_${++this.seq}`);
  }

  // Changes a movement behind everyone's back, or removes it. Plants a
  // difference for the daily check to find.
  tamper(id: string, change: Partial<FakeMovement> | null): void {
    if (change === null) this.movements.delete(id);
    else Object.assign(this.movements.get(id)!, change);
  }

  private note(type: string, object: unknown): void {
    const id = `evt_${++this.seq}${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    this.events.push({ id, type, created: Math.floor(Date.now() / 1000), object });
  }

  balance(): number {
    return this.allMovements().reduce((sum, m) => sum + m.net, 0);
  }

  // A refund somebody makes in Stripe's dashboard.
  dashboardRefund(paymentId: string, amount: number): FakeRefund {
    const made = this.makeRefund(paymentId, amount, {});
    if (typeof made === "string") throw new Error(`fake stripe: ${made}`);
    return made;
  }

  // The money of a waiting refund leaves now.
  settleRefund(id: string): void {
    const refund = this.refunds.get(id)!;
    if (refund.balance_transaction) return;
    refund.balance_transaction = this.move("refund", -refund.amount, 0, refund.id);
    refund.status = "succeeded";
  }

  // The bank sends a refund back. If its money had left, it returns.
  failRefund(id: string): void {
    const refund = this.refunds.get(id)!;
    if (refund.status === "failed") return;
    refund.status = "failed";
    if (refund.balance_transaction) {
      refund.failure_balance_transaction = this.move("refund_failure", refund.amount, 0, refund.id);
    }
  }

  private move(type: string, amount: number, fee: number, source: string): string {
    const id = `txn_${++this.seq}${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const created = Math.floor(Date.now() / 1000);
    this.movements.set(id, {
      id, object: "balance_transaction", type, amount, fee, net: amount - fee, currency: "usd", created, source,
    });
    return id;
  }

  // The charge of a paid payment, made the first time it is needed: tests may
  // set a payment to succeeded directly.
  private chargeOf(payment: FakePayment): { id: string; movement: string } | null {
    if (payment.status !== "succeeded") return null;
    let charge = this.charges.get(payment.id);
    if (!charge) {
      const id = `ch_${payment.id.slice(3)}`;
      const fee = Math.round(payment.amount * 0.029) + 30;
      charge = { id, movement: this.move("charge", payment.amount, fee, id) };
      this.charges.set(payment.id, charge);
    }
    return charge;
  }

  private refundedOf(paymentId: string): number {
    return this.allRefunds()
      .filter((r) => r.payment_intent === paymentId && r.status !== "failed" && r.status !== "canceled")
      .reduce((sum, r) => sum + r.amount, 0);
  }

  // Returns the refund, or the error code Stripe would answer.
  private makeRefund(paymentId: string, amount: number, metadata: Record<string, string>): FakeRefund | string {
    const payment = this.payments.get(paymentId);
    if (!payment || !this.chargeOf(payment)) return "resource_missing";
    const left = payment.amount - this.refundedOf(paymentId);
    if (left === 0) return "charge_already_refunded";
    if (!(amount > 0) || amount > left) return "amount_too_large_for_this_fake";
    const refund: FakeRefund = {
      id: `re_${++this.seq}${randomUUID().replace(/-/g, "").slice(0, 16)}`,
      object: "refund",
      status: "pending",
      amount,
      payment_intent: paymentId,
      created: Math.floor(Date.now() / 1000),
      metadata,
      balance_transaction: null,
      failure_balance_transaction: null,
    };
    this.refunds.set(refund.id, refund);
    if (this.refundMode === "instant") this.settleRefund(refund.id);
    this.note("refund.created", { ...refund });
    return refund;
  }

  private showPayment(payment: FakePayment): unknown {
    const charge = this.chargeOf(payment);
    if (!charge) return { ...payment, latest_charge: null };
    return {
      ...payment,
      latest_charge: {
        id: charge.id,
        object: "charge",
        amount_refunded: this.refundedOf(payment.id),
        balance_transaction: this.movementsLate ? null : this.movements.get(charge.movement),
      },
    };
  }

  private showSource(id: string): unknown {
    const refund = this.refunds.get(id);
    if (refund) return { id, object: "refund", payment_intent: refund.payment_intent };
    const paid = [...this.charges].find(([, charge]) => charge.id === id);
    return { id, object: "charge_or_other", ...(paid ? { payment_intent: paid[0] } : {}) };
  }

  private showRefund(refund: FakeRefund): unknown {
    const show = (id: string | null) => (id ? this.movements.get(id) : null);
    return {
      ...refund,
      balance_transaction: show(refund.balance_transaction),
      ...(refund.failure_balance_transaction
        ? { failure_balance_transaction: show(refund.failure_balance_transaction) }
        : {}),
    };
  }

  // Puts a payment in place directly, for states a test can't reach otherwise.
  seedPayment(p: Partial<FakePayment> & { id: string; orderId?: string }): FakePayment {
    const { orderId, ...rest } = p;
    const payment: FakePayment = {
      object: "payment_intent",
      client_secret: `${p.id}_secret_seed`,
      status: "requires_payment_method",
      amount: 0,
      currency: "usd",
      created: Math.floor(Date.now() / 1000),
      livemode: false,
      metadata: orderId ? { order_id: orderId } : {},
      ...rest,
    };
    this.payments.set(payment.id, payment);
    return payment;
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const path = url.pathname;
    const method = req.method ?? "GET";
    const body = Object.fromEntries(new URLSearchParams(await readText(req)));
    const header = req.headers["idempotency-key"];
    const idempotencyKey = typeof header === "string" ? header : null;
    this.calls.push({ method, path, query: Object.fromEntries(url.searchParams), body, idempotencyKey });

    if (this.delayMs > 0) await sleep(this.delayMs);
    if (!/^(Bearer|Basic) \S+/.test(req.headers.authorization ?? "")) return fail(res, 401, "invalid_request_error");

    if (method === "GET" && path === "/v1/account") {
      if (this.accountReturns500) return fail(res, 500, "api_error");
      return send(res, 200, {
        id: this.accountId,
        object: "account",
        default_currency: this.accountCurrency,
      });
    }

    if (method === "POST" && path === "/v1/payment_intents") return this.create(res, body, idempotencyKey);

    if (method === "GET" && path === "/v1/payment_intents") {
      if (this.listReturns500) return fail(res, 500, "api_error");
      return this.list(res, url.searchParams);
    }

    const cancel = path.match(/^\/v1\/payment_intents\/([^/]+)\/cancel$/);
    if (method === "POST" && cancel) return this.cancel(res, decodeURIComponent(cancel[1]));

    const confirm = path.match(/^\/v1\/payment_intents\/([^/]+)\/confirm$/);
    if (method === "POST" && confirm) {
      const payment = this.payments.get(decodeURIComponent(confirm[1]));
      if (!payment) return fail(res, 404, "invalid_request_error", "resource_missing");
      if (this.confirmRefusal) return fail(res, 402, "card_error", this.confirmRefusal);
      if (payment.status === "succeeded" || payment.status === "canceled") {
        return fail(res, 400, "invalid_request_error", "payment_intent_unexpected_state");
      }
      this.pay(payment.id);
      return send(res, 200, this.showPayment(payment));
    }

    if (method === "GET" && path === "/v1/events") {
      const gte = Number(url.searchParams.get("created[gte]") ?? 0);
      const type = url.searchParams.get("type");
      const rows = this.eventsLate ? [] : this.events.filter((e) => e.created >= gte && (!type || e.type === type));
      return send(res, 200, {
        object: "list",
        url: "/v1/events",
        has_more: false,
        data: [...rows].reverse().map(({ object, ...event }) => ({
          ...event, object: "event", livemode: false, data: { object },
        })),
      });
    }

    if (method === "GET" && path === "/v1/balance_transactions") {
      if (this.movementListReturns500) return fail(res, 500, "api_error");
      const gte = Number(url.searchParams.get("created[gte]") ?? 0);
      const lte = Number(url.searchParams.get("created[lte]") ?? Infinity);
      const limit = Math.min(Number(url.searchParams.get("limit") ?? 10), 100);
      let rows = this.allMovements().reverse().filter((m) => m.created >= gte && m.created <= lte);
      const after = url.searchParams.get("starting_after");
      if (after) rows = rows.slice(rows.findIndex((m) => m.id === after) + 1);
      return send(res, 200, {
        object: "list",
        url: "/v1/balance_transactions",
        has_more: rows.length > limit,
        data: rows.slice(0, limit).map((m) => ({ ...m, source: this.showSource(m.source) })),
      });
    }

    const get = path.match(/^\/v1\/payment_intents\/([^/]+)$/);
    if (method === "GET" && get) {
      if (this.getReturnsNonJson) {
        res.writeHead(200, { "content-type": "text/html" });
        res.end("<html>not json</html>");
        return;
      }
      if (this.getReturns500 || (this.getFailsAfterCancel && this.cancelCalls().length > 0)) {
        return fail(res, 500, "api_error");
      }
      const id = decodeURIComponent(get[1]);
      const wait = this.getDelayMsFor.get(id);
      if (wait) await sleep(wait);
      const payment = this.payments.get(id);
      return payment
        ? send(res, 200, this.showPayment(payment))
        : fail(res, 404, "invalid_request_error", "resource_missing");
    }

    if (method === "POST" && path === "/v1/refunds") return this.createRefund(res, body, idempotencyKey);

    if (method === "GET" && path === "/v1/refunds") {
      if (this.refundListReturns500) return fail(res, 500, "api_error");
      const limit = Math.min(Number(url.searchParams.get("limit") ?? 10), 100);
      let rows = this.allRefunds()
        .reverse()
        .filter((r) => r.payment_intent === url.searchParams.get("payment_intent"));
      const after = url.searchParams.get("starting_after");
      if (after) rows = rows.slice(rows.findIndex((r) => r.id === after) + 1);
      return send(res, 200, {
        object: "list",
        url: "/v1/refunds",
        has_more: rows.length > limit,
        data: rows.slice(0, limit).map((r) => this.showRefund(r)),
      });
    }

    fail(res, 404, "invalid_request_error", "fake_unhandled_route");
  }

  private async create(res: ServerResponse, body: Record<string, string>, key: string | null): Promise<void> {
    const gate = this.createGates.shift();
    gate?.arrived?.();

    const fingerprint = JSON.stringify(Object.entries(body).sort());
    let saved = key ? this.keys.get(key) : undefined;
    if (saved) {
      if (saved.fingerprint !== fingerprint) return fail(res, 400, "idempotency_error");
      if (!saved.answer) return fail(res, 409, "idempotency_error", "idempotency_key_in_use");
      return send(res, saved.answer.status, saved.answer.body);
    }
    // Refused before the request starts to run, so nothing is saved.
    if (this.createRefusal) {
      return fail(res, this.createRefusal.status, "invalid_request_error", this.createRefusal.code);
    }
    saved = { fingerprint, answer: null };
    if (key) this.keys.set(key, saved);

    if (gate?.beforeStore) await gate.beforeStore;
    const failing = this.createErrors.count > 0;
    if (failing) this.createErrors.count--;

    let payment: FakePayment | null = null;
    if (!failing || this.createErrors.when === "after") {
      const id = `pi_${++this.seq}${randomUUID().replace(/-/g, "").slice(0, 16)}`;
      payment = {
        id,
        object: "payment_intent",
        client_secret: `${id}_secret_${randomUUID().slice(0, 12)}`,
        status: "requires_payment_method",
        amount: Number(body.amount),
        currency: body.currency ?? "usd",
        created: Math.floor(Date.now() / 1000),
        livemode: false,
        metadata: metadataOf(body),
      };
      this.payments.set(id, payment);
    }
    saved.answer =
      failing || !payment
        ? { status: 500, body: errorBody("api_error") }
        : { status: 200, body: { ...payment } };

    if (gate?.response) await gate.response;
    if (this.createResponseDelayMs > 0) await sleep(this.createResponseDelayMs);
    send(res, saved.answer.status, saved.answer.body);
  }

  private createRefund(res: ServerResponse, body: Record<string, string>, key: string | null): void {
    const fingerprint = JSON.stringify(Object.entries(body).sort());
    const saved = key ? this.keys.get(key) : undefined;
    if (saved) {
      if (saved.fingerprint !== fingerprint) return fail(res, 400, "idempotency_error");
      return send(res, saved.answer!.status, saved.answer!.body);
    }
    const failing = this.refundErrors.count > 0;
    if (failing) this.refundErrors.count--;

    let answer: { status: number; body: unknown };
    if (this.refundRefusal) {
      answer = { status: 400, body: errorBody("invalid_request_error", this.refundRefusal) };
    } else if (failing && this.refundErrors.when === "before") {
      answer = { status: 500, body: errorBody("api_error") };
    } else {
      // Without an amount Stripe gives back everything that is left.
      const paid = this.payments.get(body.payment_intent)?.amount ?? 0;
      const amount = body.amount === undefined ? paid - this.refundedOf(body.payment_intent) : Number(body.amount);
      const made = this.makeRefund(body.payment_intent, amount, metadataOf(body));
      if (typeof made === "string") answer = { status: 400, body: errorBody("invalid_request_error", made) };
      else if (failing) answer = { status: 500, body: errorBody("api_error") };
      else answer = { status: 200, body: this.showRefund(made) };
    }
    if (key) this.keys.set(key, { fingerprint, answer });
    if (this.refundAnswersLost > 0) {
      this.refundAnswersLost--;
      res.destroy();
      return;
    }
    send(res, answer.status, answer.body);
  }

  private list(res: ServerResponse, query: URLSearchParams): void {
    const gte = Number(query.get("created[gte]") ?? 0);
    const limit = Math.min(Number(query.get("limit") ?? 10), 100);
    let rows = this.allPayments().reverse().filter((p) => p.created >= gte);
    const after = query.get("starting_after");
    if (after) rows = rows.slice(rows.findIndex((p) => p.id === after) + 1);
    send(res, 200, {
      object: "list",
      url: "/v1/payment_intents",
      has_more: rows.length > limit,
      data: rows.slice(0, limit),
    });
  }

  private async cancel(res: ServerResponse, id: string): Promise<void> {
    const payment = this.payments.get(id);
    if (this.cancelRefused) {
      if (payment && this.statusAfterRefusedCancel) payment.status = this.statusAfterRefusedCancel;
      return fail(res, 400, "invalid_request_error", "payment_intent_unexpected_state");
    }
    if (!payment) return fail(res, 404, "invalid_request_error", "resource_missing");
    if (payment.status === "succeeded" || payment.status === "canceled") {
      return fail(res, 400, "invalid_request_error", "payment_intent_unexpected_state");
    }
    payment.status = "canceled";
    if (this.cancelDelayMs > 0) await sleep(this.cancelDelayMs);
    send(res, 200, payment);
  }
}

function metadataOf(body: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(body)) {
    const match = key.match(/^metadata\[(.+)\]$/);
    if (match) out[match[1]] = value;
  }
  return out;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function readText(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", () => resolve(""));
  });
}

function errorBody(type: string, code?: string): unknown {
  return { error: { type, ...(code ? { code } : {}), message: `fake stripe: ${code ?? type}` } };
}

function send(res: ServerResponse, status: number, payload: unknown): void {
  if (res.writableEnded || res.destroyed) return;
  res.writeHead(status, { "content-type": "application/json", "request-id": `req_${randomUUID().slice(0, 12)}` });
  res.end(JSON.stringify(payload));
}

function fail(res: ServerResponse, status: number, type: string, code?: string): void {
  send(res, status, errorBody(type, code));
}
