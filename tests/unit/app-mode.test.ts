// The settings check in front of every booking route: test mode only, and
// nothing half-configured. It replaces an older copy of these rules that lived
// in the tests and that the app never ran.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bookingReady, bookingUnavailable, testPaymentsConfigured } from "@/lib/app-mode";
import { localStripeBase, stripe } from "@/lib/stripe";

// The environment in vitest.config.ts is a complete one; each test breaks a part.
beforeEach(() => {
  vi.stubEnv("STRIPE_API_BASE", undefined); // the real Stripe, as when deployed
});
afterEach(() => {
  vi.unstubAllEnvs();
});

describe("test payments only", () => {
  it("accepts a well-formed test configuration", () => {
    expect(testPaymentsConfigured()).toBe(true);
    expect(bookingReady()).toBe(true);
    expect(bookingUnavailable()).toBeNull();
  });

  it.each([
    ["sk_test_x", true],
    ["rk_test_x", true], // a restricted key
    ["sk_live_x", false],
    ["rk_live_x", false],
    ["pk_test_x", false], // the public key in the wrong place
    ["xsk_test_x", false],
    ["", false],
    [undefined, false],
  ])("secret key %s: %s", (key, accepted) => {
    vi.stubEnv("STRIPE_SECRET_KEY", key);
    expect(testPaymentsConfigured()).toBe(accepted);
    if (!accepted) expect(() => stripe()).toThrow(/not a test key/);
  });

  it.each([
    ["pk_test_x", true],
    ["pk_live_x", false],
    ["sk_test_x", false], // would put a secret in the browser code
    ["", false],
    [undefined, false],
  ])("publishable key %s: %s", (key, accepted) => {
    vi.stubEnv("NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY", key);
    expect(testPaymentsConfigured()).toBe(accepted);
  });

  it.each([
    ["http://127.0.0.1:38171", true],
    ["http://localhost:38171", true],
    ["http://[::1]:38171", true],
    ["https://api.stripe.com", false], // the default needs no setting
    ["http://api.stripe.com", false],
    ["https://127.0.0.1:38171", false],
    ["http://127.0.0.1.evil.example", false],
    ["http://127.0.0.1@evil.example", false],
    ["http://127.0.0.1:38171/v2", false],
    ["not a url", false],
  ])("stand-in for Stripe at %s: %s", (base, accepted) => {
    vi.stubEnv("STRIPE_API_BASE", base);
    expect(testPaymentsConfigured()).toBe(accepted);
    if (!accepted) expect(() => localStripeBase()).toThrow();
  });
});

describe("booking stays off until everything is there", () => {
  it.each([
    ["CONTICX_MODE", undefined, "browse_only"],
    ["CONTICX_MODE", "FULL", "browse_only"], // only the exact word turns it on
    ["STRIPE_SECRET_KEY", undefined, "payments_unavailable"],
    ["NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY", undefined, "payments_unavailable"],
    ["DATABASE_URL", undefined, "payments_unavailable"],
    ["CONTICX_REDIS_PREFIX", "Bad Prefix!", "payments_unavailable"],
  ])("%s=%s answers %s", async (name, value, code) => {
    vi.stubEnv(name, value);
    expect(bookingReady()).toBe(false);
    const res = bookingUnavailable()!;
    expect(res.status).toBe(503);
    expect((await res.json()).code).toBe(code);
  });
});
