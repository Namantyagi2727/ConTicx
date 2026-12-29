// TEST STUB for "@stripe/stripe-js/pure", aliased in by
// next.config.harness.ts. The real package loads Stripe.js from
// js.stripe.com; this stub loads nothing over the network and only records
// how checkout called it (or, in mode "blocked", fails to load).

import { stubEvent, stubMode, stubRecord } from "./stub-recorder";

export interface StubStripe {
  __stub: true;
}

export function loadStripe(publishableKey: string): Promise<StubStripe> {
  stubRecord().loadStripe = {
    // Prefix only: enough to show which key family was passed.
    publishableKeyPrefix: String(publishableKey).slice(0, 8),
  };
  stubEvent("loadStripe");
  if (stubMode() === "blocked") return Promise.reject(new Error("Failed to load Stripe.js (stub)"));
  return Promise.resolve({ __stub: true });
}
