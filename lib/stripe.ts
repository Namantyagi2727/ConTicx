// Everything the server asks Stripe, in test mode only. The secret key has no
// NEXT_PUBLIC_ prefix, so it never reaches the browser, and card details never
// reach this server: the buyer types them into Stripe's own form.
//
// Every answer is sorted into a few outcomes. "Unsure" stays unsure: a
// timeout or an error never counts as proof that no payment exists.

import Stripe from "stripe";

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
  return {
    id: raw.id,
    status: raw.status,
    amount: raw.amount,
    currency: raw.currency.toUpperCase(),
    orderId: typeof orderId === "string" && orderId !== "" ? orderId : null,
    livemode: raw.livemode !== false,
    clientSecret: typeof raw.client_secret === "string" ? raw.client_secret : null,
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
      await stripe().paymentIntents.retrieve(paymentId, {}, { timeout: timeoutFor(options) })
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

// The account behind the secret key. Throws when Stripe does not answer.
export async function stripeAccountId(options?: ProviderRequestOptions): Promise<string> {
  const account = await stripe().accounts.retrieveCurrent({}, { timeout: timeoutFor(options) });
  return account.id;
}
