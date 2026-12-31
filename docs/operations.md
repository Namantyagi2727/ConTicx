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
`payment_intent.canceled`, `payment_intent.payment_failed`, `charge.updated`,
`charge.refunded`, `refund.created`, `refund.updated` and `refund.failed`. Put
its signing secret in `STRIPE_WEBHOOK_SECRET`. Messages are never rate limited.

## Read an order's books

As the owner or the app login. Replace the order id.

```sql
select sold, paid_cents, refunded_cents, fee_cents, balance_cents, owed_cents,
       valid_tickets, returned_tickets, open_tickets, done_cents, failed_later
  from conticx.order_statement
 where order_id = '11111111-1111-4111-8111-111111111111';

select e.id, e.kind, e.stripe_txn_id, e.stripe_payment_id, e.corrects,
       l.account, l.amount_cents, e.note
  from conticx.entry e join conticx.line l on l.entry_id = e.id
 where e.order_id = '11111111-1111-4111-8111-111111111111'
 order by e.id, l.account;
```

In the lines, money into an account is positive, so a sale shows as negative on
`sales`. The view turns `paid_cents` and `owed_cents` positive.

## Problem names

`readOrderStatement` in [`lib/order-statement.ts`](../lib/order-statement.ts)
compares the books, the tickets and the seats in Redis. **No command or page
prints these names yet.** Find them with the queries above and the order's
status in Redis. "Look again" means a status check (the buyer opens the ticket
page) or a message from Stripe for that payment. A message already handled is
skipped if Stripe sends it again.

| Name | Meaning | What to do |
| --- | --- | --- |
| `paid_without_ticket` | Sale booked, no paid order in Redis | Look again. If the order ended another way (`conflict_...`), refund it in the Stripe dashboard |
| `ticket_without_sale` | Paid order in Redis, no sale booked | Look again, then compare with Stripe |
| `seats_behind_tickets` | Returned tickets and freed seats differ | Look again. If the counter itself was lost, set it to the capacity minus the seats the orders in Redis hold (`seats.held`), not minus the valid tickets in Postgres: returns still to come free their seats by themselves |
| `ticket_without_money` | Valid tickets, all money went back | Compare with Stripe. A person decides |
| `money_and_tickets_differ` | Money back doesn't match our finished refunds, for example a part refund made in the dashboard | The order is also flagged `refund_outside_app`. A person decides. No command cancels a ticket. What the buyer can still get back is lowered by that money |
| `refund_failed_later` | Ticket returned, the money came back to us | See below |
| `refund_open_long` | A request open for over an hour | See below |
| `owed_to_buyer` | We hold money no order can take | See below |
| `held_too_long` | Unpaid an hour after its hold ran out, seats still taken | Check Stripe and Postgres answer, then the order's flag. `money_not_bookable` means it was paid but the books refuse it, for example in another currency |

## Correct a wrong entry

Owner only, by hand. Give the wrong entry's id and the **difference** between
the right and the wrong numbers, in cents. It needs at least two accounts, adds
up to zero and leaves out zeros. Each entry can be corrected once. Here the fee
was booked as 317 and should be 320:

```sql
select conticx.correct_entry(
  (select id from conticx.entry
    where stripe_txn_id = 'txn_...' and corrects is null),
  '{"stripe_fees": 3, "stripe_balance": -3}',
  'fee was 3.20, not 3.17');
```

Both entries stay visible, and from then on the entry counts together with its
correction. If the two still differ from Stripe's numbers, the next look at that
payment fails with an error instead of passing over it.

## A refund that needs a person

```sql
select id, order_id, tickets, amount_cents, status, stripe_refund_id, created_at
  from conticx.refund_request
 where status = 'failed_later'
    or (status = 'open' and created_at < now() - interval '1 hour');
```

- **Open, under 20 hours:** the buyer's **Check again** continues it safely.
- **Open, over 20 hours:** it is never sent again. Look at the payment in the
  Stripe dashboard for a refund whose `refund_request_id` metadata is the
  request's `id`. If there is one, look again at the order to book it. If there
  is certainly none, the owner can end the request, which frees its tickets and
  money: `select conticx.refuse_refund('<request id>', 'checked_by_hand');`
- **`failed_later`:** the money is back in our balance and the tickets stay
  returned. Decide how the buyer gets it. Don't bring the tickets back.

## Money owed to a buyer

```sql
select order_id, owed_cents from conticx.order_statement where owed_cents <> 0;
```

The second query under [Read an order's books](#read-an-orders-books) gives the
payment id. Refund that payment in full in the Stripe dashboard. Stripe's
message books it against `owed_to_buyers`, and `owed_cents` returns to 0.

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
  same Stripe sandbox, [give it back](#money-owed-to-a-buyer). Give every
  deployment its own sandbox: otherwise each one flags the other's sales.
- **`conflict_...`** means Stripe's answer disagrees with an order that already
  ended. Compare the two by hand.
- A flag stays after its order is settled. The report shows the current status
  next to it.
- A refund made in the dashboard is booked when something looks at that order: a
  message from Stripe or a status check. If it gave everything back, the ticket
  is void. A part of it is flagged `refund_outside_app`. If it fails later, the
  money is booked back the same way. Disputes and payouts are never booked.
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

New guest sessions, new bookings, refund requests and status checks are
limited. A refused request gets `429 rate_limited` with `Retry-After`. Retries
of an existing booking are not limited. Raise the overall cap with
`CONTICX_DEMO_BOOKINGS_PER_HOUR`.
