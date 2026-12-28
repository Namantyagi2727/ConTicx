# Operations

How to run this version and deal with orders that need a person. Stripe test
mode only. The hosted demo at <https://conticx.vercel.app> still runs the
previous version, so none of this applies to it yet.

## Settings

The variables are listed in [`.env.example`](../.env.example) and in the
README. A deployment needs `CONTICX_MODE=full`, `APP_ORIGIN`, the two Stripe
test keys, `STRIPE_WEBHOOK_SECRET`, `DATABASE_URL` (app login), the Upstash
pair, and `CONTICX_REDIS_PREFIX` if the Redis database holds anything else.
Don't set `STRIPE_API_BASE` or give the app `DATABASE_ADMIN_URL`.

- Booking routes answer `503 payments_unavailable` unless both Stripe keys are
  test keys and `DATABASE_URL` is set.
- A live key anywhere in the environment stops the build and the server.

## Database

1. Apply the tables as the owner. Each file in `db/` runs once:

   ```bash
   DATABASE_ADMIN_URL=postgres://... npx tsx scripts/migrate.ts
   ```

2. Once, create the app's login as a member of `conticx_app`:

   ```sql
   create role conticx_web login password '...' in role conticx_app;
   ```

3. Use that login in `DATABASE_URL`.

The first new booking ties the database to one Redis namespace and one Stripe
account. A server with a different pair takes no new bookings.

## Webhook

In the Stripe dashboard (test mode), add an endpoint at
`https://<your host>/api/webhooks/stripe` for `payment_intent.succeeded`,
`payment_intent.canceled` and `payment_intent.payment_failed`. Put its signing
secret in `STRIPE_WEBHOOK_SECRET`. Messages are never rate limited.

## Operator report

`scripts/demo-ops.ts` prints, for one namespace: order counts by status,
pending holds, flagged orders with reasons, seats left per tier, and the
overall usage counters. It is read-only and does not read `.env.local`.

```bash
CONTICX_REDIS_PREFIX=<namespace> \
UPSTASH_REDIS_REST_URL=... UPSTASH_REDIS_REST_TOKEN=... \
npx tsx scripts/demo-ops.ts
```

It needs `CONTICX_REDIS_PREFIX` to be set.

## Unresolved orders

- **Expired holds** need nothing. A later request settles them: with no saved
  payment the order is closed and the seats freed. With a payment, the app
  cancels it, reads it again, and frees the seats only if it is `canceled`. If
  Stripe or Postgres does not answer, the seats stay held.
- **Flagged orders** keep their seats if still pending. A later message or
  status check may settle them. To check the pending ones with a payment now:

  ```bash
  CONTICX_REDIS_PREFIX=<namespace> \
  UPSTASH_REDIS_REST_URL=... UPSTASH_REDIS_REST_TOKEN=... \
  STRIPE_SECRET_KEY=... NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY=... \
  DATABASE_URL=... \
  npx tsx scripts/demo-ops.ts --recheck
  ```

- **`money_without_order_...`** means Stripe took a payment that no order can
  accept. The app logs `payment.unmatched_money`. Find the payment in the
  Stripe dashboard by its `order_id` metadata. If no other deployment uses the
  same Stripe sandbox, refund it there. Give every deployment its own sandbox:
  otherwise each one flags the other's sales.
- **`conflict_...`** means Stripe's answer disagrees with an order that already
  ended. Compare the two by hand.
- A flag stays after its order is settled. The report shows the current status
  next to it.
- The app does not notice refunds made in the dashboard. A ticket stays valid.
- Don't edit counters or delete orders by hand while payments may be in
  flight.

## Starting with fresh data

Sold seats stay sold. To start again, use a **new Redis namespace and a new,
migrated database together**. One without the other is refused at the next booking. Check the
report first for pending holds and flagged orders.

If the report or booking says a seat counter is missing for a tier that
Postgres knows, booking for that tier stops. Redis data was lost and a person
has to decide what was sold.

## Usage limits

New guest sessions, new bookings and status checks are limited. A refused
request gets `429 rate_limited` with `Retry-After`. Retries of an existing
booking are not limited. Raise the overall cap with
`CONTICX_DEMO_BOOKINGS_PER_HOUR`.
