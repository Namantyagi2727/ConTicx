// Refuses to run the integration tests against anything but the local test
// services. Called once before any test touches Redis, Postgres or Stripe. It
// looks at the same variables the app reads, so a stray value in the shell or
// in CI can't aim a destructive test at a real database.

import { LOOPBACK_HOSTS, TEST_DATABASE_NAME, TEST_REDIS_TOKEN } from "./constants";

export class RemoteTargetError extends Error {
  constructor(message: string) {
    super(`[target-guard] ${message}`);
    this.name = "RemoteTargetError";
  }
}

// Never puts the value in the message: a connection string holds a password.
function assertLoopback(label: string, value: string | undefined): URL {
  if (!value) throw new RemoteTargetError(`${label} is not set`);
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new RemoteTargetError(`${label} is not a valid URL`);
  }
  if (!LOOPBACK_HOSTS.has(url.hostname)) {
    throw new RemoteTargetError(`${label} is not a loopback host: ${url.hostname}`);
  }
  return url;
}

export interface TargetEnv {
  UPSTASH_REDIS_REST_URL?: string;
  UPSTASH_REDIS_REST_TOKEN?: string;
  KV_REST_API_URL?: string;
  KV_REST_API_TOKEN?: string;
  STRIPE_API_BASE?: string;
  DATABASE_URL?: string;
}

// Pure, so it can be tested with made-up values.
export function assertLocalTargets(env: TargetEnv): void {
  assertLoopback("UPSTASH_REDIS_REST_URL", env.UPSTASH_REDIS_REST_URL);
  // @upstash/redis also reads the KV_* names.
  if (env.KV_REST_API_URL) assertLoopback("KV_REST_API_URL", env.KV_REST_API_URL);
  assertLoopback("STRIPE_API_BASE", env.STRIPE_API_BASE);

  // The network guard can't see Postgres (a raw socket, not fetch), so the
  // address and the database name are both checked here.
  const database = assertLoopback("DATABASE_URL", env.DATABASE_URL);
  if (database.pathname !== `/${TEST_DATABASE_NAME}` || database.search !== "") {
    throw new RemoteTargetError("DATABASE_URL is not the dedicated test database");
  }

  if (env.UPSTASH_REDIS_REST_TOKEN !== TEST_REDIS_TOKEN) {
    throw new RemoteTargetError("UPSTASH_REDIS_REST_TOKEN is not the dedicated test token");
  }
}

export function assertLocalTargetsFromProcessEnv(): void {
  assertLocalTargets(process.env as TargetEnv);
}
