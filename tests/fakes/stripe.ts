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
  private server: Server | null = null;
  private seq = 0;

  accountId = "acct_fake";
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
    this.seq = 0;
    this.accountId = "acct_fake";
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
    return payment;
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
      return send(res, 200, { id: this.accountId, object: "account" });
    }

    if (method === "POST" && path === "/v1/payment_intents") return this.create(res, body, idempotencyKey);

    if (method === "GET" && path === "/v1/payment_intents") {
      if (this.listReturns500) return fail(res, 500, "api_error");
      return this.list(res, url.searchParams);
    }

    const cancel = path.match(/^\/v1\/payment_intents\/([^/]+)\/cancel$/);
    if (method === "POST" && cancel) return this.cancel(res, decodeURIComponent(cancel[1]));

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
      return payment ? send(res, 200, payment) : fail(res, 404, "invalid_request_error", "resource_missing");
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
