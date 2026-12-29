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

**One Stripe sandbox per database.** The daily check reads every movement in the
sandbox. Anything else made there shows up as `missing_in_books`, also the
payments of `npm run test:stripe`. Run those checks with the keys of another
sandbox.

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

## The daily check

Run it by hand with the deployment's settings in the environment (it reads no
`.env` file):

```bash
STRIPE_SECRET_KEY=... NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY=... DATABASE_URL=... \
UPSTASH_REDIS_REST_URL=... UPSTASH_REDIS_REST_TOKEN=... \
CONTICX_REDIS_PREFIX=<namespace, if used> \
npm run check:books                      # since the last finished check
npm run check:books -- --all             # everything since the beginning
npm run check:books -- --book pi_...     # book what is missing for one payment
```

To try it on the harness, use the values in
[`run.sh`](../tests/browser/checkout-harness/run.sh), `STRIPE_API_BASE`
included. Without it the command would ask the real Stripe. Payments of the last
15 minutes don't count yet.

Exit code: `0` clean, `1` differences, `2` unfinished or not set up. `--book`
ends with `0` if the money is in the books now, otherwise `1`. It never changes
an existing entry. Use it only for this deployment's payments: another one's
would be booked as money owed to a buyer.

It first settles expired holds, unsettled payments and stalled refunds. Then it
compares every movement older than 15 minutes, starting a day before the end of
the last finished check. It goes further back if that check still had an older difference, or if
something older was written into the books since, such as a correction. Orders
and seats are always all read. What doesn't fit is looked at again after a
pause, so a booking in progress isn't a difference. **It never repairs one.**

**Schedule.** [`vercel.json`](../vercel.json) calls `/api/cron/daily-check`
daily at 09:00 UTC. Set `CRON_SECRET` (at least 16 characters) on the
deployment. Without it the route answers `503`. A wrong token gets `401`. An
unfinished check answers `503`. Not tried on a deployment yet.

**Read the last report:**

```sql
select r.id, r.finished_at, r.status, r.reason, r.movements, r.orders,
       r.stripe_cents, r.booked_cents, r.not_booked_cents,
       f.kind, f.is_difference, f.stripe_txn_id, f.order_id, f.detail
  from conticx.check_run r
  left join conticx.check_finding f on f.run_id = r.id
 where r.id = (select max(id) from conticx.check_run)
 order by f.id;
```

Reports are only ever added.

| Finding | Meaning | What a person does |
| --- | --- | --- |
| `missing_in_books` | A payment or refund at Stripe has no entry | `--book` with `detail.payment`, if it is this deployment's |
| `only_in_books` | An entry with no movement at Stripe. Serious | Check the sandbox and keys. If the entry is wrong, [correct it](#correct-a-wrong-entry) to zero |
| `numbers_differ` | Amount, fee or time differ | [Correct](#correct-a-wrong-entry) the amount or fee. A wrong time can't be corrected |
| `not_booked` | A payout, dispute or other kind. Not a difference | Nothing. It is counted in the total |
| `order_problem` | One order doesn't fit, see `detail.problem` | See [Problem names](#problem-names) |
| `seats_differ` | A show's seat counter isn't capacity minus held seats | Find the orders. A person decides |
| `books_out_of_balance` | The ledger doesn't add up to zero | The database refuses this, so find out who changed it |

`finished_entries` says how many entries the finishing work wrote just before
the comparison. A sale that was booked once and is gone is never written again
by the check: it shows as `missing_in_books`.

**A new Stripe sandbox starts with an empty balance.** A full refund is a little
more than its payment brought in, because Stripe keeps the fee, so it waits at
Stripe until there is enough. Before showing the break-it page, buy a few
tickets with the test card `4000 0000 0000 0077`, which fills the available
balance at once, and don't return them.

A report with status `unfinished` proves nothing. Fix what `reason` names (for
example `stripe_unavailable`) and run it again.

## Problem names

`readOrderStatement` in [`lib/order-statement.ts`](../lib/order-statement.ts)
compares the books, the tickets and the seats in Redis. The daily check
reports them as `order_problem`. "Look again" means a status check (the buyer opens the ticket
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
| `stores_differ` | Redis and Postgres disagree about an order's price, buyer, number of tickets or state | Postgres and Stripe are right about the money. Find out who changed Redis |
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

New guest sessions, new bookings, refund requests, status checks and break-it
runs are limited. A refused request gets `429 rate_limited` with `Retry-After`. Retries
of an existing booking are not limited. Raise the overall cap with
`CONTICX_DEMO_BOOKINGS_PER_HOUR`.
