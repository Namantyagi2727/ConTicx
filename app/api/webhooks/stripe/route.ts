import { NextResponse } from "next/server";
import { errorKind, runLogged, type RequestLog } from "@/lib/log";
import { bookingUnavailable } from "@/lib/app-mode";
import { isWebhookEventProcessed, markWebhookEventProcessed, reconcilePaymentById } from "@/lib/store";
import { installationMatches } from "@/lib/installation";
import { isValidPaymentId } from "@/lib/stripe";
import { readBoundedBody, verifyWebhook, WEBHOOK_SIGNATURE_HEADER } from "@/lib/webhook-security";

// Stripe's messages. A message is only a hint to look at a payment: it can be
// late, repeated or out of order, so no status or amount is taken from it. The
// payment is read again at Stripe and settled through the same rules as the
// status page and hold expiry.
export const dynamic = "force-dynamic";

const MAX_BODY_BYTES = 256 * 1024;

const HANDLED = new Set([
  "payment_intent.succeeded",
  "payment_intent.canceled",
  "payment_intent.payment_failed",
  "charge.updated",
  "charge.refunded",
  "refund.created",
  "refund.updated",
  "refund.failed",
]);

// The payment a message is about: the object itself, or the one it names.
function paymentIdOf(object: unknown): unknown {
  const o = object as { object?: unknown; id?: unknown; payment_intent?: unknown } | null | undefined;
  return o?.object === "payment_intent" ? o.id : o?.payment_intent;
}

export async function POST(request: Request) {
  return runLogged("webhook.receive", request, (log) => handle(request, log));
}

function answer(status: number, body: Record<string, unknown>): Response {
  return NextResponse.json(body, { status });
}

async function handle(request: Request, log: RequestLog): Promise<Response> {
  const unavailable = bookingUnavailable();
  if (unavailable) return unavailable;

  // The signature covers the exact bytes, so read them once and never re-serialize.
  const rawBody = await readBoundedBody(request, MAX_BODY_BYTES);
  if (rawBody === null) return answer(413, { error: "Payload too large" });

  // No parsing, Redis, Postgres or Stripe before this passes.
  const check = verifyWebhook(
    rawBody,
    request.headers.get(WEBHOOK_SIGNATURE_HEADER),
    process.env.STRIPE_WEBHOOK_SECRET
  );
  if (!check.ok) {
    log.set({ reason: `signature_${check.reason}` });
    if (check.reason === "no_secret") return answer(503, { error: "Webhook verification not configured" });
    if (check.reason === "malformed_body") return answer(400, { error: "Malformed payload" });
    return answer(401, { error: "Invalid signature" });
  }

  const event = check.event;
  if (typeof event?.id !== "string" || event.id === "" || typeof event.type !== "string") {
    return answer(400, { error: "Malformed payload" });
  }
  log.set({ webhookEventId: event.id });
  // Test mode only: a live message is never acted on.
  if (event.livemode !== false) {
    log.set({ reason: "live_event" });
    return answer(400, { error: "Live events are not accepted" });
  }
  if (!HANDLED.has(event.type)) {
    return answer(200, { received: true, handled: false, reason: "unsupported_event" });
  }
  const paymentId = paymentIdOf(event.data?.object);
  if (!isValidPaymentId(paymentId)) return answer(400, { error: "Malformed payload" });

  // Any failure below answers 503 without marking the event, so Stripe sends
  // it again.
  try {
    // Saves a read for a repeated message. What prevents a double effect is
    // the guarded transition, not this.
    if (await isWebhookEventProcessed(event.id)) {
      return answer(200, { received: true, handled: true, reason: "duplicate" });
    }

    // Books of another installation must not get this payment.
    if (!(await installationMatches())) {
      log.set({ reason: "installation_mismatch" });
      return answer(503, { error: "Not configured for this account" });
    }

    const outcome = await reconcilePaymentById(paymentId);
    switch (outcome.result) {
      case "unknown_payment":
        log.set({ reason: "unknown_payment" });
        return answer(422, { error: "Unknown payment" });

      case "mismatch":
        log.set({ reason: `binding_${outcome.reason}` });
        return answer(422, { error: "Binding check failed" });

      case "not_ready":
        return answer(503, { error: "Not ready" });

      case "transient":
        return answer(503, { error: "Temporarily unavailable" });

      case "not_final":
        // For example a declined card: the buyer may try another one until the
        // hold ends. Not marked as handled, nothing was decided.
        if (event.type !== "payment_intent.succeeded" && event.type !== "payment_intent.canceled") {
          return answer(200, { received: true, handled: false, reason: "still_open" });
        }
        return answer(503, { received: true, handled: false, reason: "not_final" });

      case "unmatched_money":
        // Recorded for a person; sending it again would change nothing.
        log.set({ reason: `money_without_order_${outcome.reason}` });
        await markWebhookEventProcessed(event.id);
        return answer(200, { received: true, handled: false, reason: "unmatched_money" });

      case "conflict":
        // The order already ended differently. Recorded, not overwritten.
        log.set({ reason: `conflict_over_${outcome.current}` });
        await markWebhookEventProcessed(event.id);
        return answer(200, { received: true, handled: false, reason: "conflict" });

      case "paid":
        await markWebhookEventProcessed(event.id);
        return answer(200, { received: true, handled: true, status: "succeeded" });

      case "released":
        await markWebhookEventProcessed(event.id);
        return answer(200, { received: true, handled: true, reason: "released" });
    }
  } catch (err) {
    log.set({ reason: "processing_error", errorKind: errorKind(err) });
    return answer(503, { error: "Processing failed" });
  }
}
