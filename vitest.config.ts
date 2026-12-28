import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
import {
  TEST_APP_ORIGIN,
  TEST_DATABASE_URL,
  TEST_REDIS_TOKEN,
  TEST_REDIS_URL,
  TEST_STRIPE_API_BASE,
  TEST_STRIPE_PUBLISHABLE_KEY,
  TEST_STRIPE_SECRET_KEY,
  TEST_STRIPE_WEBHOOK_SECRET,
} from "./tests/setup/constants";

const root = fileURLToPath(new URL(".", import.meta.url));

// Explicit test environment, set before any application module is
// imported. These are the ONLY values lib/redis.ts, lib/db.ts and
// lib/stripe.ts will see — all loopback, all fake. .env.local is never consulted
// (envDir:false below, and these are not VITE_-prefixed so Vite would
// not surface them anyway), and the target guard re-checks them before
// the integration suite does anything.
const testEnv = {
  UPSTASH_REDIS_REST_URL: TEST_REDIS_URL,
  UPSTASH_REDIS_REST_TOKEN: TEST_REDIS_TOKEN,
  DATABASE_URL: TEST_DATABASE_URL,
  STRIPE_API_BASE: TEST_STRIPE_API_BASE,
  STRIPE_SECRET_KEY: TEST_STRIPE_SECRET_KEY,
  NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY: TEST_STRIPE_PUBLISHABLE_KEY,
  STRIPE_WEBHOOK_SECRET: TEST_STRIPE_WEBHOOK_SECRET,
  APP_ORIGIN: TEST_APP_ORIGIN,
  // The suite exercises the full booking flow; browse-only mode is tested
  // by switching this per test.
  CONTICX_MODE: "full",
  // The suite creates many bookings on purpose; the demo's usage limits are
  // switched on per test where they are what is being tested.
  CONTICX_RATE_LIMITS: "off",
  // The daily check looks twice at what doesn't fit; 12 seconds apart for real.
  DAILY_CHECK_PAUSE_MS: "600",
};

export default defineConfig({
  // Don't load .env* files into the test run at all.
  envDir: false,
  // Mirror the app's "@/..." path alias (tsconfig paths) without pulling
  // in an extra plugin.
  resolve: {
    alias: { "@": root },
  },
  test: {
    // Files run one at a time across the whole run. The integration
    // suite binds the fake to a fixed port and shares a single local
    // Redis, so two files running at once would collide; races are
    // forced explicitly in-test, never by parallelism.
    fileParallelism: false,
    hookTimeout: 30000,
    testTimeout: 20000,
    projects: [
      {
        extends: true,
        test: {
          name: "unit",
          environment: "node",
          include: ["tests/unit/**/*.test.ts"],
          setupFiles: ["tests/setup/unit.ts"],
          env: testEnv,
        },
      },
      {
        extends: true,
        test: {
          name: "integration",
          environment: "node",
          include: ["tests/integration/**/*.test.{ts,tsx}"],
          setupFiles: ["tests/setup/integration.ts"],
          env: testEnv,
        },
      },
    ],
  },
});
