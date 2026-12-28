// Fixed, loopback-only endpoints and made-up credentials for the tests: a
// local Redis (through the serverless-redis-http adapter), a local Postgres
// and an in-process stand-in for Stripe. Nothing here points at a real
// service and nothing is read from .env.local (see vitest.config.ts and
// tests/setup/target-guard.ts).

// The test files share one Redis, one Postgres and one port, so they run one
// after another within a set. A set is one group of containers with ports of
// its own, and several sets run side by side (scripts/run-tests.ts). Set 0 is
// the one you start by hand.
export function testPorts(set: number) {
  if (!Number.isInteger(set) || set < 0 || set > 9) throw new Error("CONTICX_TEST_SET must be 0 to 9");
  const base = 38000 + set * 100;
  return { postgres: base + 77, redis: base + 78, redisRest: base + 79, stripe: base + 171 };
}

const ports = testPorts(Number(process.env.CONTICX_TEST_SET ?? 0));

// Names and passwords must match docker-compose.test.yml.
export const TEST_REDIS_URL = `http://127.0.0.1:${ports.redisRest}`;
export const TEST_REDIS_TOKEN = "conticx_test_token";
export const TEST_DATABASE_NAME = "conticx_test";
// The owner applies the migrations; the app logs in with far fewer rights.
export const TEST_DATABASE_ADMIN_URL = `postgres://conticx_owner:conticx_test_owner@127.0.0.1:${ports.postgres}/${TEST_DATABASE_NAME}`;
export const TEST_DATABASE_URL = `postgres://conticx_app_test:conticx_test_app@127.0.0.1:${ports.postgres}/${TEST_DATABASE_NAME}`;

export const TEST_STRIPE_PORT = ports.stripe;
export const TEST_STRIPE_API_BASE = `http://127.0.0.1:${TEST_STRIPE_PORT}`;
export const TEST_STRIPE_SECRET_KEY = "sk_test_fake_secret_key";
export const TEST_STRIPE_PUBLISHABLE_KEY = "pk_test_fake_publishable_key";
export const TEST_STRIPE_WEBHOOK_SECRET = "whsec_fake_webhook_secret";

// Hosts the network guard treats as local. Anything else is blocked.
export const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

// Trusted application origin for the test run (APP_ORIGIN). Plain http, so the
// guest cookie is not Secure here; the https case has a unit test.
export const TEST_APP_ORIGIN = "http://localhost";
