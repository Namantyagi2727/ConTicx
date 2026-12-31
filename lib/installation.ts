// One database, one Redis namespace, one Stripe account. The first booking
// claims the pairing on both sides: Postgres remembers the namespace and the
// account, Redis remembers the database. After that, a server with other
// settings takes no bookings. Checked once per server process.

import { claimInstallation } from "./payment-orders";
import { redis } from "./redis";
import { redisKeyPrefix, rk } from "./redis-keys";
import { stripeAccount, type ProviderRequestOptions } from "./stripe";

let confirmed: string | null = null;

export async function installationMatches(options?: ProviderRequestOptions): Promise<boolean> {
  const namespace = redisKeyPrefix();
  const settings = [
    namespace,
    process.env.STRIPE_SECRET_KEY,
    process.env.DATABASE_URL,
    process.env.UPSTASH_REDIS_REST_URL,
  ].join("|");
  if (confirmed === settings) return true;

  const account = await stripeAccount(options);
  // An account that settles in another currency would convert every payment,
  // and our books are in dollars only.
  if (account.currency !== null && account.currency !== "USD") return false;
  const id = await claimInstallation(namespace, account.id);
  if (!id) return false;
  await redis.set(rk("installation"), id, { nx: true });
  if ((await redis.get<string>(rk("installation"))) !== id) return false;

  confirmed = settings;
  return true;
}

// For tests.
export function forgetInstallation(): void {
  confirmed = null;
}
