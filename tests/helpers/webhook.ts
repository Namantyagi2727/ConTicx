// An independent signer for webhook tests. Deliberately not Stripe's own
// helper: the check under test is Stripe's, and it should not be tested
// against itself. Scheme, as documented: HMAC-SHA256 over "<timestamp>.<body>",
// sent as "t=<timestamp>,v1=<hex>".

import { createHmac, randomUUID } from "node:crypto";
import { TEST_STRIPE_WEBHOOK_SECRET } from "../setup/constants";

export function signWebhookBody(
  rawBody: string,
  secret: string = TEST_STRIPE_WEBHOOK_SECRET,
  timestamp: number = Math.floor(Date.now() / 1000)
): string {
  const digest = createHmac("sha256", secret).update(`${timestamp}.${rawBody}`, "utf8").digest("hex");
  return `t=${timestamp},v1=${digest}`;
}

// Omit `signature` to send no signature header at all.
export function makeWebhookRequest(rawBody: string, signature?: string): Request {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (signature !== undefined) headers["stripe-signature"] = signature;
  return new Request("http://localhost/api/webhooks/stripe", { method: "POST", headers, body: rawBody });
}

// An event as Stripe sends it. The status inside is whatever the test says:
// the app must not believe it.
export function eventBody(options: {
  type?: string;
  paymentId: string;
  id?: string;
  status?: string;
  livemode?: boolean;
}): string {
  return JSON.stringify({
    id: options.id ?? `evt_${randomUUID().replace(/-/g, "").slice(0, 20)}`,
    object: "event",
    type: options.type ?? "payment_intent.succeeded",
    livemode: options.livemode ?? false,
    created: Math.floor(Date.now() / 1000),
    data: { object: { id: options.paymentId, object: "payment_intent", status: options.status ?? "succeeded" } },
  });
}

// A message about a refund: it names its payment, as Stripe's does.
export function signedRefundEvent(type: string, refundId: string, paymentId: string): Request {
  const body = JSON.stringify({
    id: `evt_${randomUUID().replace(/-/g, "").slice(0, 20)}`,
    object: "event",
    type,
    livemode: false,
    created: Math.floor(Date.now() / 1000),
    data: { object: { id: refundId, object: "refund", payment_intent: paymentId } },
  });
  return makeWebhookRequest(body, signWebhookBody(body));
}

export function signedEvent(options: Parameters<typeof eventBody>[0]): Request {
  const body = eventBody(options);
  return makeWebhookRequest(body, signWebhookBody(body));
}
