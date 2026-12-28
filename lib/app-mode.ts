// Application mode.
//
//   full         booking, payments, tickets and Stripe's messages. Needs
//                Redis, Postgres, Stripe TEST keys, APP_ORIGIN and
//                STRIPE_WEBHOOK_SECRET.
//   browse-only  the catalogue and event pages only. Every booking, order,
//                status and webhook route answers 503 before touching Redis,
//                Postgres or Stripe. Needs no settings at all.
//
// CONTICX_MODE=full is the only way to enable booking; anything else is
// browse-only, so a deployment that forgets the setting fails safe.
//
// Full mode is test mode only. Live keys stop the server at start
// (instrumentation.ts), and booking routes also refuse unless both keys are
// test keys. The check reads only the shape of the settings and never logs
// them.

import { jsonNoStore } from "./order-access";
import { redisKeyPrefixIsValid } from "./redis-keys";
import { isTestSecretKey, localStripeBase } from "./stripe";

export type AppMode = "full" | "browse-only";

export function appMode(): AppMode {
  return process.env.CONTICX_MODE === "full" ? "full" : "browse-only";
}

export function bookingEnabled(): boolean {
  return appMode() === "full";
}

// Both keys are test keys, and a local stand-in for Stripe is really local.
export function testPaymentsConfigured(): boolean {
  if (!isTestSecretKey(process.env.STRIPE_SECRET_KEY)) return false;
  if (!(process.env.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY ?? "").startsWith("pk_test_")) return false;
  try {
    localStripeBase();
    return true;
  } catch {
    return false;
  }
}

// Full mode with test payments, a database, and a valid key namespace.
export function bookingReady(): boolean {
  return (
    bookingEnabled() &&
    testPaymentsConfigured() &&
    Boolean(process.env.DATABASE_URL) &&
    redisKeyPrefixIsValid()
  );
}

export function browseOnlyResponse() {
  return jsonNoStore(
    { code: "browse_only", error: "Booking is turned off in this browse-only demo." },
    503
  );
}

export function paymentsUnavailableResponse() {
  return jsonNoStore(
    { code: "payments_unavailable", error: "Booking is temporarily unavailable." },
    503
  );
}

// The gate every booking, order, status, and webhook route runs first: null
// when the request may proceed, otherwise the refusal to return.
export function bookingUnavailable(): Response | null {
  if (!bookingEnabled()) return browseOnlyResponse();
  if (!bookingReady()) return paymentsUnavailableResponse();
  return null;
}
