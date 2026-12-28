// Everything the server asks Stripe, in test mode only. The secret key has no
// NEXT_PUBLIC_ prefix, so it never reaches the browser, and card details never
// reach this server: the buyer types them into Stripe's own form.
//
// Every answer is sorted into a few outcomes. "Unsure" stays unsure: a
// timeout or an error never counts as proof that no payment exists.

import Stripe from "stripe";
import type { StripeMovement } from "./compare-movements";

const DEFAULT_TIMEOUT_MS = 10_000;

function requestTimeoutMs(): number {
  const raw = Number(process.env.STRIPE_TIMEOUT_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_TIMEOUT_MS;
}

// A caller with its own time budget (hold expiry) can lower the time limit.
export interface ProviderRequestOptions {
  timeoutMs?: number;
}

function timeoutFor(options?: ProviderRequestOptions): number {
  const cap = options?.timeoutMs;
  return cap !== undefined && Number.isFinite(cap) && cap > 0
    ? Math.min(requestTimeoutMs(), Math.ceil(cap))
    : requestTimeoutMs();
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

// STRIPE_API_BASE points the client at a local stand-in for tests and the
// offline demo. Anything that is not plain http on this machine is refused.
export function localStripeBase(): URL | null {
  const raw = process.env.STRIPE_API_BASE;
  if (!raw) return null;
  const url = new URL(raw);
  if (url.protocol !== "http:" || !LOOPBACK_HOSTS.has(url.hostname) || url.pathname !== "/") {
    throw new Error("STRIPE_API_BASE may only point at this machine");
  }
  return url;
}

export function isTestSecretKey(key: string | undefined): key is string {
  return /^(sk|rk)_test_/.test(key ?? "");
}

let cached: { key: string; base: string; client: Stripe } | null = null;

export function stripe(): Stripe {
  const key = process.env.STRIPE_SECRET_KEY;
  if (!isTestSecretKey(key)) throw new Error("STRIPE_SECRET_KEY is missing or not a test key");
  const base = localStripeBase();
  const baseId = base?.origin ?? "";
  if (cached && cached.key === key && cached.base === baseId) return cached.client;
  const client = new Stripe(key, {
    // fetch, looked up per call and never cached: payment state must be fresh,
    // and the tests' network guard watches fetch.
    httpClient: Stripe.createFetchHttpClient(((input: RequestInfo | URL, init?: RequestInit) =>
      globalThis.fetch(input, { ...init, cache: "no-store" })) as typeof fetch),
    // Retries are decided by our own code, with a repeat key it controls.
    maxNetworkRetries: 0,
    telemetry: false,
    ...(base ? { protocol: "http" as const, host: base.hostname, port: base.port } : {}),
  });
  cached = { key, base: baseId, client };
  return client;
}

// One change to our Stripe balance. Its id and its numbers go into the books
// as they are (db/002_ledger.sql).
export interface Movement {
  id: string;
  amount: number; // cents, negative when money leaves
  fee: number;
  net: number;
  currency: string;
  created: number; // Stripe's own time, in seconds
}

const MOVEMENT_ID_RE = /^txn_[A-Za-z0-9_]{1,120}$/;

function toMovement(raw: unknown): Movement | null {
  const m = raw as Partial<Movement> | null | undefined;
  if (
    !m ||
    typeof m !== "object" ||
    typeof m.id !== "string" ||
    !MOVEMENT_ID_RE.test(m.id) ||
    !Number.isSafeInteger(m.amount) ||
    !Number.isSafeInteger(m.fee) ||
    !Number.isSafeInteger(m.net) ||
    !Number.isSafeInteger(m.created) ||
    typeof m.currency !== "string"
  ) {
    return null;
  }
  const { id, amount, fee, net, created } = m as Movement;
  return { id, amount, fee, net, created, currency: m.currency.toUpperCase() };
}

// The few payment fields this app relies on.
export interface ProviderPayment {
  id: string;
  status: string;
  amount: number;
  currency: string; // upper case, as in our orders
  orderId: string | null; // our order id, from the payment's metadata
  livemode: boolean;
  // Only ever forwarded to the order's owner, and only once the payment id is
  // saved (lib/booking.ts). Never logged.
  clientSecret: string | null;
  // The balance movement of the paid charge. Null while unpaid, and for a
  // moment after paying if Stripe is late with it. Only on a payment read with
  // retrievePayment.
  movement: Movement | null;
  // How much of it Stripe shows as refunded.
  refundedCents: number;
}

const PAYMENT_ID_RE = /^pi_[A-Za-z0-9_]{1,120}$/;
export function isValidPaymentId(id: unknown): id is string {
  return typeof id === "string" && PAYMENT_ID_RE.test(id);
}

function toPayment(raw: Stripe.PaymentIntent): ProviderPayment | null {
  if (
    !raw ||
    !isValidPaymentId(raw.id) ||
    typeof raw.status !== "string" ||
    typeof raw.amount !== "number" ||
    typeof raw.currency !== "string"
  ) {
    return null;
  }
  const orderId = raw.metadata?.order_id;
  const charge = typeof raw.latest_charge === "object" ? raw.latest_charge : null;
  return {
    id: raw.id,
    status: raw.status,
    amount: raw.amount,
    currency: raw.currency.toUpperCase(),
    orderId: typeof orderId === "string" && orderId !== "" ? orderId : null,
    livemode: raw.livemode !== false,
    clientSecret: typeof raw.client_secret === "string" ? raw.client_secret : null,
    movement: toMovement(charge?.balance_transaction),
    refundedCents: charge?.amount_refunded ?? 0,
  };
}

function httpStatus(err: unknown): number | null {
  return err instanceof Stripe.errors.StripeError && typeof err.statusCode === "number"
    ? err.statusCode
    : null;
}

export type RetrievePaymentResult =
  | { ok: true; payment: ProviderPayment }
  | { ok: false; category: "not_found" | "transient" };

export async function retrievePayment(
  paymentId: string,
  options?: ProviderRequestOptions
): Promise<RetrievePaymentResult> {
  try {
    const payment = toPayment(
      await stripe().paymentIntents.retrieve(
        paymentId,
        { expand: ["latest_charge.balance_transaction"] },
        { timeout: timeoutFor(options) }
      )
    );
    return payment ? { ok: true, payment } : { ok: false, category: "transient" };
  } catch (err) {
    return { ok: false, category: httpStatus(err) === 404 ? "not_found" : "transient" };
  }
}

// created      the payment exists; its id is not saved yet.
// saved_error  Stripe answered 5xx. It keeps that answer under the repeat key,
//              so the same key would only repeat it. A payment may still exist.
// refused      Stripe refused this request (other 4xx).
// unsure       no answer, or one that a later repeat with the same key settles.
export type CreatePaymentResult =
  | { kind: "created"; payment: ProviderPayment }
  | { kind: "saved_error"; status: number }
  | { kind: "refused"; status: number; code: string | null }
  | { kind: "unsure"; reason: string };

const UNSURE_4XX = new Set([408, 409, 425, 429]);

export async function createPayment(request: {
  orderId: string;
  createTry: number;
  amount: number;
  currency: string;
  description: string;
}): Promise<CreatePaymentResult> {
  try {
    const payment = toPayment(
      await stripe().paymentIntents.create(
        {
          amount: request.amount,
          currency: request.currency.toLowerCase(),
          // Cards only: bank payments can fail days after they looked paid.
          allowed_payment_method_types: ["card"],
          // Stripe's default records the fee later, up to an hour. This asks
          // for it together with the payment.
          capture_method: "automatic",
          description: request.description,
          metadata: { order_id: request.orderId },
        },
        {
          idempotencyKey: `conticx-order-${request.orderId}-${request.createTry}`,
          timeout: timeoutFor(),
        }
      )
    );
    return payment ? { kind: "created", payment } : { kind: "unsure", reason: "unreadable_answer" };
  } catch (err) {
    const status = httpStatus(err);
    if (status === null) return { kind: "unsure", reason: "no_answer" };
    if (status >= 500) return { kind: "saved_error", status };
    if (status >= 400 && !UNSURE_4XX.has(status)) {
      const code = err instanceof Stripe.errors.StripeError ? err.code : undefined;
      return { kind: "refused", status, code: code && /^[a-z0-9_]{1,64}$/.test(code) ? code : null };
    }
    return { kind: "unsure", reason: `http_${status}` };
  }
}

// Looks for payments made for an order, in Stripe's list and not its search,
// which can lag behind by a minute or more. "unknown" when Stripe did not
// answer or the list was too long to read to the end.
const LIST_PAGES = 5;
export type FindPaymentResult =
  | { kind: "found"; payment: ProviderPayment }
  | { kind: "none" }
  | { kind: "unknown" };

export async function findPaymentForOrder(orderId: string, orderCreatedAt: number): Promise<FindPaymentResult> {
  // Five minutes of slack for clocks that disagree.
  const gte = Math.floor(orderCreatedAt / 1000) - 300;
  let startingAfter: string | undefined;
  try {
    for (let page = 0; page < LIST_PAGES; page++) {
      const list = await stripe().paymentIntents.list(
        { created: { gte }, limit: 100, ...(startingAfter ? { starting_after: startingAfter } : {}) },
        { timeout: timeoutFor() }
      );
      for (const raw of list.data) {
        const payment = toPayment(raw);
        if (payment?.orderId === orderId) return { kind: "found", payment };
      }
      if (!list.has_more || list.data.length === 0) return { kind: "none" };
      startingAfter = list.data[list.data.length - 1].id;
    }
  } catch {
    // fall through
  }
  return { kind: "unknown" };
}

// Asks Stripe to cancel. The answer never decides anything: the caller reads
// the payment again. "unknown" when the cancel may not have been carried out
// (no answer, busy, or a server error), so it has to be asked for again.
export async function cancelPayment(
  paymentId: string,
  options?: ProviderRequestOptions
): Promise<"responded" | "unknown"> {
  try {
    await stripe().paymentIntents.cancel(
      paymentId,
      { cancellation_reason: "abandoned" },
      { timeout: timeoutFor(options) }
    );
    return "responded";
  } catch (err) {
    const status = httpStatus(err);
    return status === null || status >= 500 || UNSURE_4XX.has(status) ? "unknown" : "responded";
  }
}

export interface ProviderRefund {
  id: string;
  status: string;
  amount: number;
  // Our refund request, if we started it.
  requestId: string | null;
  movement: Movement | null;
  // The money coming back, when the refund failed after it had left.
  failureMovement: Movement | null;
}

const REFUND_ID_RE = /^(re|pyr)_[A-Za-z0-9_]{1,120}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// Every refund of a payment, oldest first. Null when Stripe did not answer or
// sent something we can't read: never a shorter list.
export async function listRefunds(
  paymentId: string,
  options?: ProviderRequestOptions
): Promise<ProviderRefund[] | null> {
  const refunds: ProviderRefund[] = [];
  let startingAfter: string | undefined;
  try {
    for (;;) {
      const page = await stripe().refunds.list(
        {
          payment_intent: paymentId,
          limit: 100,
          expand: ["data.balance_transaction", "data.failure_balance_transaction"],
          ...(startingAfter ? { starting_after: startingAfter } : {}),
        },
        { timeout: timeoutFor(options) }
      );
      for (const raw of page.data) {
        if (!REFUND_ID_RE.test(raw.id) || typeof raw.amount !== "number") return null;
        const movement = toMovement(raw.balance_transaction);
        const failureMovement = toMovement(raw.failure_balance_transaction);
        // A movement that is there but unreadable must not look like none.
        if ((raw.balance_transaction && !movement) || (raw.failure_balance_transaction && !failureMovement)) {
          return null;
        }
        const requestId = raw.metadata?.refund_request_id;
        refunds.push({
          id: raw.id,
          status: raw.status ?? "unknown",
          amount: raw.amount,
          requestId: requestId && UUID_RE.test(requestId) ? requestId : null,
          movement,
          failureMovement,
        });
      }
      if (!page.has_more || page.data.length === 0) return refunds.reverse();
      startingAfter = page.data[page.data.length - 1].id;
    }
  } catch {
    return null;
  }
}

// sent    Stripe has it (whatever its status).
// no      a clear refusal: this payment can't be refunded.
// unsure  anything else. The list of refunds decides, not this answer.
export type SendRefundResult = { kind: "sent" } | { kind: "no"; code: string } | { kind: "unsure" };

const REFUND_REFUSALS = new Set(["charge_already_refunded", "charge_disputed", "refund_disputed_payment"]);

export async function sendRefund(request: {
  id: string;
  orderId: string;
  paymentId: string;
  amountCents: number;
}): Promise<SendRefundResult> {
  try {
    await stripe().refunds.create(
      {
        payment_intent: request.paymentId,
        amount: request.amountCents,
        metadata: { refund_request_id: request.id, order_id: request.orderId },
      },
      { idempotencyKey: `conticx-refund-${request.id}`, timeout: timeoutFor() }
    );
    return { kind: "sent" };
  } catch (err) {
    const code = err instanceof Stripe.errors.StripeError ? err.code : undefined;
    const status = httpStatus(err);
    if (status !== null && status >= 400 && status < 500 && code && REFUND_REFUSALS.has(code)) {
      return { kind: "no", code };
    }
    return { kind: "unsure" };
  }
}

// Every balance movement in a time span by Stripe's clock (seconds, both ends
// included), oldest first. Null when Stripe did not give us all of it.
export async function listMovements(from: number | null, to: number): Promise<StripeMovement[] | null> {
  const movements: StripeMovement[] = [];
  let startingAfter: string | undefined;
  try {
    for (;;) {
      const page = await stripe().balanceTransactions.list(
        {
          created: { ...(from === null ? {} : { gte: from }), lte: to },
          limit: 100,
          expand: ["data.source"],
          ...(startingAfter ? { starting_after: startingAfter } : {}),
        },
        { timeout: timeoutFor() }
      );
      for (const raw of page.data) {
        const m = toMovement(raw);
        if (!m) return null;
        const source = raw.source as string | { id?: string; payment_intent?: unknown } | null;
        const payment = typeof source === "object" ? source?.payment_intent : null;
        movements.push({
          id: m.id,
          net: m.net,
          fee: m.fee,
          created: m.created,
          type: raw.type,
          sourceId: typeof source === "string" ? source : (source?.id ?? null),
          paymentId: isValidPaymentId(payment) ? payment : null,
        });
      }
      if (!page.has_more || page.data.length === 0) return movements.reverse();
      startingAfter = page.data[page.data.length - 1].id;
    }
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Only for the break-it page. stripe() refuses anything but a test key on
// every call, so none of this can touch real money.
// ---------------------------------------------------------------------------

// Pays with Stripe's test card, as a buyer would in Stripe's form. The card
// that puts the money straight into the available balance, so a refund right
// after it doesn't have to wait. Call it through payAsBuyer only.
export async function confirmWithTestCard(
  paymentId: string,
  repeatKey: string,
  returnUrl: string
): Promise<{ kind: "paid" } | { kind: "refused"; code: string } | { kind: "unsure" }> {
  try {
    const payment = await stripe().paymentIntents.confirm(
      paymentId,
      { payment_method: "pm_card_bypassPending", return_url: returnUrl },
      { idempotencyKey: repeatKey, timeout: timeoutFor() }
    );
    return payment.status === "succeeded" ? { kind: "paid" } : { kind: "refused", code: payment.status };
  } catch (err) {
    const status = httpStatus(err);
    const code = err instanceof Stripe.errors.StripeError ? err.code : undefined;
    return status !== null && status >= 400 && status < 500 && code
      ? { kind: "refused", code }
      : { kind: "unsure" };
  }
}

// A refund the app knows nothing about, as if made in Stripe's dashboard.
export async function refundOutsideApp(paymentId: string, repeatKey: string): Promise<string> {
  const refund = await stripe().refunds.create(
    { payment_intent: paymentId },
    { idempotencyKey: repeatKey, timeout: timeoutFor() }
  );
  return refund.id;
}

// Stripe's own message about a payment or refund, once Stripe has written it.
export async function findMessage(type: string, objectId: string, since: number): Promise<Stripe.Event | null> {
  const list = await stripe().events.list(
    { type, created: { gte: since - 5 }, limit: 100 },
    { timeout: timeoutFor() }
  );
  return list.data.find((e) => (e.data.object as { id?: string }).id === objectId) ?? null;
}

export function isStripeError(err: unknown): boolean {
  return err instanceof Stripe.errors.StripeError;
}

// The account behind the secret key. Throws when Stripe does not answer.
export async function stripeAccount(
  options?: ProviderRequestOptions
): Promise<{ id: string; currency: string | null }> {
  const account = await stripe().accounts.retrieveCurrent({}, { timeout: timeoutFor(options) });
  return { id: account.id, currency: account.default_currency?.toUpperCase() ?? null };
}
