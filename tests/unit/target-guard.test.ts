import { describe, expect, it } from "vitest";
import { assertLocalTargets, RemoteTargetError } from "../setup/target-guard";

// Made-up settings only: the guard reads configuration and never contacts a
// host to prove a point.

const local = {
  UPSTASH_REDIS_REST_URL: "http://127.0.0.1:38079",
  UPSTASH_REDIS_REST_TOKEN: "conticx_test_token",
  STRIPE_API_BASE: "http://127.0.0.1:38171",
  DATABASE_URL: "postgres://app:pw@127.0.0.1:38077/conticx_test",
};

describe("assertLocalTargets", () => {
  it("passes for loopback targets with the test token", () => {
    expect(() => assertLocalTargets(local)).not.toThrow();
  });

  it("rejects a hosted Upstash URL", () => {
    expect(() =>
      assertLocalTargets({ ...local, UPSTASH_REDIS_REST_URL: "https://fancy-cat-1234.upstash.io" })
    ).toThrow(RemoteTargetError);
  });

  it("rejects the real Stripe, named or by leaving the setting out", () => {
    expect(() => assertLocalTargets({ ...local, STRIPE_API_BASE: "https://api.stripe.com" })).toThrow(
      /STRIPE_API_BASE is not a loopback host/
    );
    expect(() => assertLocalTargets({ ...local, STRIPE_API_BASE: undefined })).toThrow(
      /STRIPE_API_BASE is not set/
    );
  });

  it("rejects a non-loopback Redis host", () => {
    expect(() =>
      assertLocalTargets({ ...local, UPSTASH_REDIS_REST_URL: "http://10.0.0.5:38079" })
    ).toThrow(/loopback/);
  });

  it("rejects a KV_REST_API_URL alias that points remote", () => {
    expect(() =>
      assertLocalTargets({ ...local, KV_REST_API_URL: "https://fancy-cat-1234.upstash.io" })
    ).toThrow(RemoteTargetError);
  });

  it("rejects a non-test Redis token", () => {
    expect(() =>
      assertLocalTargets({ ...local, UPSTASH_REDIS_REST_TOKEN: "prod-looking-token" })
    ).toThrow(/test token/);
  });

  it("rejects a missing Redis URL", () => {
    expect(() =>
      assertLocalTargets({ ...local, UPSTASH_REDIS_REST_URL: undefined })
    ).toThrow(/not set/);
  });

  it.each([
    ["a hosted database", "postgres://app:pw@db.example.com/conticx_test"],
    ["a list of hosts with a remote one", "postgres://app:pw@127.0.0.1,db.example.com/conticx_test"],
    ["another local database", "postgres://app:pw@127.0.0.1:38077/conticx"],
    ["a parameter that could change the host", "postgres://app:pw@127.0.0.1/conticx_test?host=db.example.com"],
    ["a missing one", undefined],
  ])("rejects %s", (_, url) => {
    expect(() => assertLocalTargets({ ...local, DATABASE_URL: url })).toThrow(RemoteTargetError);
  });

  it("keeps the database password out of its message", () => {
    let message = "";
    try {
      assertLocalTargets({ ...local, DATABASE_URL: "postgres://app:hunter2@db.example.com/conticx_test" });
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toContain("DATABASE_URL");
    expect(message).not.toContain("hunter2");
  });
});
