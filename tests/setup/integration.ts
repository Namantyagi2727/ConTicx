// Setup for the integration tests, in the same worker as the tests. vitest
// applies `test.env` before any test module is imported, so the app already
// has the local addresses. This file refuses anything else, checks that the
// local services answer, starts the stand-in for Stripe, and installs the
// loopback-only network guard. Before each test it empties Redis and Postgres
// and resets the stand-in.

import { afterAll, afterEach, beforeAll, beforeEach } from "vitest";
import { closeDb } from "@/lib/db";
import { forgetInstallation } from "@/lib/installation";
import { TEST_STRIPE_PORT } from "./constants";
import { assertLocalTargetsFromProcessEnv } from "./target-guard";
import { installNetworkGuard, restoreNetworkGuard } from "./network-guard";
import { FakeStripe } from "../fakes/stripe";
import { closeAdminDb, emptyTestDatabase, prepareTestDatabase } from "../helpers/database";
import { flushTestRedis, pingTestRedis } from "../helpers/redis";

declare global {
  var __CONTICX_FAKE__: FakeStripe | undefined;
}

const fake = new FakeStripe();
const START = "Start the local test services with:\n  docker compose -f docker-compose.test.yml up -d --wait\n";

beforeAll(async () => {
  assertLocalTargetsFromProcessEnv();
  if (!(await pingTestRedis())) throw new Error(`Local test Redis is not reachable. ${START}`);
  try {
    await prepareTestDatabase();
  } catch (err) {
    throw new Error(`Local test Postgres is not ready (${err instanceof Error ? err.message : "error"}). ${START}`);
  }
  await fake.start(TEST_STRIPE_PORT);
  globalThis.__CONTICX_FAKE__ = fake;
  installNetworkGuard("loopback-only");
});

beforeEach(async () => {
  await Promise.all([flushTestRedis(), emptyTestDatabase()]);
  fake.reset();
  forgetInstallation();
});

afterEach(() => {
  // In case a test that wrapped fetch forgot to restore it.
  installNetworkGuard("loopback-only");
});

afterAll(async () => {
  restoreNetworkGuard();
  await Promise.all([fake.stop(), closeDb(), closeAdminDb()]);
  globalThis.__CONTICX_FAKE__ = undefined;
});

export function getFake(): FakeStripe {
  if (!globalThis.__CONTICX_FAKE__) throw new Error("fake stripe not started: integration setup did not run");
  return globalThis.__CONTICX_FAKE__;
}
