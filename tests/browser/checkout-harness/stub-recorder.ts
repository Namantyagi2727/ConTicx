// Shared recorder for the Stripe stubs (test-only; used by the checkout
// browser harness and the checkout tests, never by the application build).
// Everything the checkout page hands to Stripe is recorded on
// window.__STRIPE_STUB__ so a check can read it back, and each event is also
// logged to the console with a "[stripe-stub]" prefix.

export type StubMode = "success" | "decline" | "incomplete" | "redirect" | "hang" | "blocked";

const OTHER_MODES: StubMode[] = ["decline", "incomplete", "redirect", "hang", "blocked"];

export interface StubRecord {
  loadStripe?: { publishableKeyPrefix: string };
  elements?: { clientSecret: unknown; hasAppearance: boolean; stripeIsPromise: boolean };
  paymentElement?: { id: unknown; wallets: unknown };
  confirmPayment?: { returnUrl: unknown; redirect: unknown; receivedElements: boolean };
  events: string[];
}

declare global {
  interface Window {
    __STRIPE_STUB__?: StubRecord;
  }
}

export function stubRecord(): StubRecord {
  if (typeof window === "undefined") return { events: [] };
  window.__STRIPE_STUB__ ??= { events: [] };
  return window.__STRIPE_STUB__;
}

export function stubEvent(name: string, detail?: unknown): void {
  const record = stubRecord();
  record.events.push(name);
  console.info(`[stripe-stub] ${name}`, detail ?? "");
}

// The behaviour the stub simulates, chosen per browser via
// localStorage.stripeStubMode (default "success"): "blocked" fails the load of
// Stripe.js, the others are outcomes of confirmPayment. It is read on every
// call, so a declined buyer can be switched to success for the retry.
export function stubMode(): StubMode {
  try {
    const mode = window.localStorage.getItem("stripeStubMode") as StubMode | null;
    if (mode && OTHER_MODES.includes(mode)) return mode;
  } catch {
    // storage unavailable: fall through to the default
  }
  return "success";
}
