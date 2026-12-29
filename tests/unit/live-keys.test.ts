// A live Stripe key anywhere in the environment stops the server.

import { afterEach, describe, expect, it, vi } from "vitest";
import { register } from "@/instrumentation";
import { liveKeyNames, refuseLiveKeys } from "@/lib/live-keys";

afterEach(() => {
  vi.unstubAllEnvs();
});

function messageOf(run: () => void): string {
  try {
    run();
  } catch (err) {
    return (err as Error).message;
  }
  throw new Error("expected it to throw");
}

describe("live keys", () => {
  it.each(["sk_live_abc", "rk_live_abc", "pk_live_abc", "  sk_live_abc\n"])("refuses %j", (value) => {
    expect(() => refuseLiveKeys({ STRIPE_SECRET_KEY: value })).toThrow(/test mode only/);
  });

  it("finds them under any name, and names every one", () => {
    const env = { PATH: "/usr/bin", OLD_KEY: "sk_live_1", STRIPE_SECRET_KEY: "sk_test_1", UNRELATED: "pk_live_2" };
    expect(liveKeyNames(env)).toEqual(["OLD_KEY", "UNRELATED"]);
    expect(messageOf(() => refuseLiveKeys(env))).toMatch(/OLD_KEY, UNRELATED/);
  });

  it("never puts the key itself in the message", () => {
    expect(messageOf(() => refuseLiveKeys({ A: "sk_live_topsecret" }))).not.toMatch(/sk_live|topsecret/);
  });

  it("lets test keys, empty and unset values pass", () => {
    const env = { A: "sk_test_1", B: "rk_test_1", C: "pk_test_1", D: "", E: undefined, F: "about sk_live_ keys" };
    expect(liveKeyNames(env)).toEqual([]);
    expect(() => refuseLiveKeys(env)).not.toThrow();
  });

  it("is what the server runs at start, on its real environment", () => {
    expect(() => register()).not.toThrow();
    vi.stubEnv("SOME_OTHER_NAME", "rk_live_abc");
    expect(() => register()).toThrow(/SOME_OTHER_NAME/);
  });
});
