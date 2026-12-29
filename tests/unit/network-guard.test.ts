import { afterEach, describe, expect, it, vi } from "vitest";
import { retrievePayment } from "@/lib/stripe";
import {
  BlockedNetworkError,
  installNetworkGuard,
  isBlocked,
  restoreNetworkGuard,
} from "../setup/network-guard";

// The decision is tested as a pure function, without sockets. An installed
// guard must throw right away for a host that isn't allowed, again without
// contacting it.

afterEach(() => {
  vi.unstubAllEnvs();
  restoreNetworkGuard();
  installNetworkGuard("block-all"); // the default for unit tests
});

describe("isBlocked", () => {
  it("block-all blocks every host, loopback included", () => {
    expect(isBlocked("http://127.0.0.1:38079/ping", "block-all")).toBe(true);
    expect(isBlocked("http://localhost/x", "block-all")).toBe(true);
  });

  it("loopback-only blocks remote hosts", () => {
    expect(isBlocked("https://fancy-cat-1234.upstash.io", "loopback-only")).toBe(true);
    expect(isBlocked("https://api.stripe.com/v1/payment_intents", "loopback-only")).toBe(true);
    expect(isBlocked("http://10.0.0.5:38079", "loopback-only")).toBe(true);
  });

  it("loopback-only allows loopback hosts", () => {
    expect(isBlocked("http://127.0.0.1:38079/ping", "loopback-only")).toBe(false);
    expect(isBlocked("http://localhost:38171/v1/payment_intents", "loopback-only")).toBe(false);
    expect(isBlocked("http://[::1]:38079", "loopback-only")).toBe(false);
  });
});

describe("installed guard", () => {
  it("throws synchronously for a disallowed host without connecting", () => {
    installNetworkGuard("loopback-only");
    expect(() => fetch("https://api.stripe.com/v1/payment_intents")).toThrow(BlockedNetworkError);
  });

  it("block-all throws even for loopback", () => {
    installNetworkGuard("block-all");
    expect(() => fetch("http://127.0.0.1:38079/ping")).toThrow(BlockedNetworkError);
  });

  it("stops Stripe's own client when it aims at the real Stripe", async () => {
    vi.stubEnv("STRIPE_API_BASE", undefined);
    installNetworkGuard("loopback-only");
    const guarded = globalThis.fetch;
    const attempts: { url: string; error: unknown }[] = [];
    globalThis.fetch = ((input: string, init?: RequestInit) => {
      try {
        return guarded(input, init);
      } catch (error) {
        attempts.push({ url: String(input), error });
        throw error;
      }
    }) as typeof fetch;

    expect(await retrievePayment("pi_any")).toEqual({ ok: false, category: "transient" });
    expect(attempts).toHaveLength(1);
    expect(attempts[0].url).toMatch(/^https:\/\/api\.stripe\.com\//);
    expect(attempts[0].error).toBeInstanceOf(BlockedNetworkError);
  });
});
