# ConTicx

ConTicx is a concert-ticket booking app built with Next.js, Upstash Redis,
Postgres and Stripe in **test mode**. You browse three fictional Brooklyn
shows, pick a GA or VIP tier, get a ten-minute seat hold, pay with a Stripe
test card, and get a QR-code ticket you can add to your calendar.

It is a portfolio project. The interesting part is the booking and payment
work underneath: seats that can't be oversold, a ledger for the money, refunds,
signed Stripe messages, guest ownership without accounts, retries that don't
book twice, and careful handling of payments whose outcome is not known.
**It is not production software.** It takes no real money.

## Demo

**The live demo at <https://conticx.vercel.app> still runs the previous
version of this app, with a different payment provider.** It does not match
the code described here.

To see this version, run it locally. The checkout harness runs the real app
against a local Redis, with a stand-in for Stripe and a clearly labelled stub
(`TEST PAYMENT FORM (STUB)`) instead of the card form. See
[Run the demo locally](#run-the-demo-locally). Payments in that mode are
simulated. They show the app's own behaviour, not that it works with Stripe.

A recording script is in [`docs/walkthrough.md`](docs/walkthrough.md).

## Screenshots

| Event page (full mode) | Checkout (stub form) | Ticket |
| --- | --- | --- |
| ![Event page](docs/screenshots/event-desktop.jpg) | ![Checkout](docs/screenshots/checkout-desktop.jpg) | ![Ticket](docs/screenshots/ticket-desktop.jpg) |

| Browse-only home | Browse-only event (mobile) | Ticket (mobile) | My Tickets (mobile) |
| --- | --- | --- | --- |
| ![Browse-only home](docs/screenshots/browse-home-desktop.jpg) | ![Browse-only event](docs/screenshots/browse-event-mobile.jpg) | ![Ticket mobile](docs/screenshots/ticket-mobile.jpg) | ![My Tickets](docs/screenshots/my-tickets-mobile.jpg) |

## Architecture

```mermaid
flowchart LR
  subgraph browser["Browser"]
    pages["Next.js pages<br/>event, checkout, ticket, My Tickets"]
    form["Stripe Payment Element<br/>(cards only)"]
  end

  subgraph server["Next.js route handlers"]
    gate{"CONTICX_MODE"}
    refuse["503 browse_only<br/>no database, no Stripe"]
    routes["guest session, orders,<br/>order status, refunds"]
    booking["lib/booking, lib/store<br/>holds and payment rules"]
    books["lib/ledger-sync, lib/refunds<br/>books money, returns tickets"]
    webhook["webhook route<br/>Stripe signature check"]
  end

  redis[("Upstash Redis<br/>seats, holds, orders, limits")]
  pg[("Postgres<br/>order rows, ledger,<br/>refund requests")]
  stripe["Stripe API<br/>(test mode)"]

  pages -->|"/api/*"| gate
  gate -->|"browse-only (default)"| refuse
  gate -->|"full"| routes
  routes --> booking
  webhook --> booking
  booking <--> redis
  booking <--> pg
  routes --> books
  booking --> books
  books <--> pg
  books -->|"read payment, send and list refunds"| stripe
  booking -->|"create, read, list, cancel"| stripe
  pages --> form
  form -->|"confirm card"| stripe
  stripe -->|"signed message"| webhook
```

- **Redis** hands out seats. Each state change is one Lua script.
- **Postgres** holds the order rows (payment id and amount, or closed), the
  ledger and the refund requests.
- **Stripe** says what happened to the money.
- The event list is a static module. There is no background worker: expired
  holds are settled on later requests, a few at a time.

### How a payment is set up

1. Redis holds the seats and creates the order.
2. Postgres writes the order row.
3. Stripe creates the payment. The order id is part of the repeat key, so a
   retry gets the same payment.
4. Postgres saves the payment id. Saving and closing the order exclude each
   other.
5. Only now does the browser get the payment's client secret.

If Stripe answers with a server error, the app looks for the payment in
Stripe's list. If it is not there, it tries again with a new repeat key. There
are three tries. After the third the order is given up: nothing was charged,
the buyer is told to start a new booking, and the seats go back on sale when
the hold ends.

A declined card does not end the order. The buyer can try again until the
hold runs out. The seats are freed then: the app cancels the payment at
Stripe, reads it again, and frees the seats only if it is `canceled`. A
`succeeded` payment is a sale. No answer keeps the seats held.

## The ledger

Double entry in whole cents, in Postgres
([`db/002_ledger.sql`](db/002_ledger.sql)). The lines of one entry add up to
zero. The accounts are the Stripe balance, Stripe's fees, sales, refunds, and
**owed to buyers**: money that arrived for a closed, unknown or already paid
order. Two GA tickets for $99.00, with a $3.17 Stripe fee:

| Entry (cents) | Stripe balance | Fees | Sales | Refunds | Owed to buyers |
| --- | ---: | ---: | ---: | ---: | ---: |
| Sale | +9583 | +317 | −9900 | | |
| Refund of one ticket | −4950 | | | +4950 | |
| Instead of a sale: money for a closed order | +9583 | +317 | | | −9900 |

Amounts and fees are Stripe's own, never worked out by the app.

**The database itself refuses** an entry with fewer than two lines or a sum
other than zero, a line added to an older entry, and any change, delete or
truncate. The app's login can only read and call fixed functions. A correction
is a new entry, made by the database owner
([how](docs/operations.md#correct-a-wrong-entry)).

**One Stripe movement, one entry.** Each change to the Stripe balance has its
own id (`txn_...`). A repeated or late message finds it already booked. The same
id with other amounts is an error.

**Money first, ticket second.** An order becomes paid only after its payment is
in the books. If Postgres is down there is no ticket yet. If Redis fails
afterwards, the books are right and the ticket follows on the next look.

## Refunds

A buyer can return some or all tickets from the ticket page. **You get back
everything you paid for the returned tickets, the 10% service fee included, in
proportion.** Stripe does not return its fee. ConTicx carries it. Tickets can be
returned until the show starts.

1. The page shows the exact amount and the buyer confirms it.
2. The app looks at the payment at Stripe, so a refund made elsewhere counts.
   Then Postgres locks the order, checks it and saves the request, which sets
   the tickets and money aside.
3. Stripe gets the refund, with the request id as repeat key.
4. The app books what Stripe lists, then frees the seats.

- **Two at once:** the second waits for the lock and sees the first. Together
  they can't take more than was paid.
- **Unsure answer** (timeout, server error, anything unknown): the request stays
  open. A repeat looks for it at Stripe before sending it again. Only a short
  list of clear refusals ends it and gives the tickets back.
- **20-hour limit:** Stripe may forget a repeat key after 24 hours. A request
  still open after 20 hours is never sent again. A person takes over.
- **Fails later:** the money is booked back, the tickets stay returned (their
  seats may be sold again), and a person decides.

**Nothing runs by itself.** An open request moves on when the buyer's page
repeats it, or on a status check once it is a minute old. `finishOpenRefunds`
exists for the rest, such as a seat that wasn't freed because Redis failed at
the last step, but nothing calls it on a schedule yet.

## Key decisions

| Decision | Why |
| --- | --- |
| The server works out prices from the event list. The browser sends only event, tier, quantity and a booking-attempt id. | The browser never decides what it pays. |
| Each seat change is one Redis Lua script that checks its inputs before the first write. | Lua does not roll back. Concurrent buyers can't oversell. |
| The client secret is handed out only after Postgres saved the payment id. | A closed order has no payable payment, so its seats are safe to free. |
| Stripe's messages are signature-checked and only mean "look at this payment". The app reads it again and matches id, order, amount and currency. | Forged, late, repeated or out-of-order messages can't mark an order paid wrongly. |
| Messages, status checks and hold expiry share one status rule (`lib/payment-policy.ts`): `succeeded` is paid, `canceled` frees the seats, anything else stays open. | The three paths can't disagree. |
| A payment made for one of our orders that can't take it is flagged for a person. | It is never silently dropped. |
| A refund request is saved in Postgres before Stripe hears of it. | Two requests can't give back more than was paid, and a crash leaves a trace. |
| Money is booked from Stripe's balance movements, by functions in the database. | No movement counts twice, and the app can't edit the books. |
| A booking-attempt id, one per *Get tickets* click, is bound to one order. | Reloads and retries return the same order, hold and price. |
| Guests instead of accounts: a random HttpOnly cookie. Only its hash is stored. | Order ids are not access credentials. |
| If Postgres knows orders for a tier but Redis has no seat counter, booking stops. | Lost Redis data must not put sold seats back on sale. |
| A database belongs to one Redis namespace and one Stripe account. New bookings are refused if they don't match. | Two sets of data can't mix. |
| `CONTICX_MODE=full` is the only way to enable booking. A live Stripe key anywhere in the environment stops the build and the server. | A forgotten setting fails safe, and live money can't be taken. |
| All Redis keys can sit under a namespace (`CONTICX_REDIS_PREFIX`). Usage limits and structured logs are on. | A shared database stays separate, public traffic is bounded, secrets stay out of logs. |

## What it does

- Browse events, pick a tier and a quantity (up to 4).
- Checkout holds the seats for ten minutes and shows a countdown. Reloading
  resumes the same booking.
- Pay with a card in Stripe's form. The confirmation page refreshes the
  order's status from Stripe on the server until it resolves.
- Tickets show doors and show times, a QR code of the order id, and an
  **Add to calendar (.ics)** download.
- Return some or all tickets and get the money back.
- **My Tickets** lists the orders this browser owns.

## Run the demo locally

Requirements: Node 24 (see `.nvmrc`), Docker and npm.

```bash
npm ci
docker compose -f docker-compose.test.yml up -d --wait
tests/browser/checkout-harness/run.sh
```

Then open <http://127.0.0.1:3000>. `run.sh` runs a copy of the current commit
with local settings only and never reads `.env.local`. It empties the test
databases when it starts. A simulated payment stays unpaid until you move it:

```bash
curl -s http://127.0.0.1:38172/payments   # find the payment_id
curl -s -X POST "http://127.0.0.1:38172/set-status?payment_id=<id>&status=succeeded"
```

## Run against your own Stripe sandbox

You need test-mode Stripe keys, an Upstash-compatible Redis and Postgres. For
a quick try, the containers in `docker-compose.test.yml` provide both
databases. Their data is thrown away when they stop, and the tests and the
harness empty them.

The database has two logins. The **owner** creates the tables and is used only
by `scripts/migrate.ts`. The **app login** is a member of the role
`conticx_app`: it can read the tables and change them only through a few
functions.

```bash
docker compose -f docker-compose.test.yml up -d --wait
DATABASE_ADMIN_URL=postgres://conticx_owner:conticx_test_owner@127.0.0.1:38077/conticx_test \
  npx tsx scripts/migrate.ts
docker compose -f docker-compose.test.yml exec postgres \
  psql -U conticx_owner -d conticx_test \
  -c "create role conticx_web login password 'change-me' in role conticx_app"
cp .env.example .env.local   # then fill it in
npm run dev
```

For the local containers, set `UPSTASH_REDIS_REST_URL=http://127.0.0.1:38079`
and `UPSTASH_REDIS_REST_TOKEN=conticx_test_token`.

| Variable | Purpose |
| --- | --- |
| `CONTICX_MODE` | `full` enables booking. Anything else is browse-only |
| `APP_ORIGIN` | The app's exact origin. Booking requests from any other origin are refused |
| `STRIPE_SECRET_KEY` | Test secret key (`sk_test_` or `rk_test_`) |
| `NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY` | Test publishable key (`pk_test_`) |
| `STRIPE_WEBHOOK_SECRET` | Signing secret (`whsec_`). Without it, Stripe's messages are refused |
| `DATABASE_URL` | Postgres, app login |
| `DATABASE_ADMIN_URL` | Postgres, owner. Only for `scripts/migrate.ts`, which reads no `.env` file |
| `UPSTASH_REDIS_REST_URL` / `UPSTASH_REDIS_REST_TOKEN` | Redis |
| `CONTICX_REDIS_PREFIX` | Optional key namespace, e.g. `dev1` |
| `CONTICX_RATE_LIMITS` / `CONTICX_DEMO_BOOKINGS_PER_HOUR` | `off` disables usage limits. Overall hourly booking cap (default 60, daily 5 times that) |
| `STRIPE_TIMEOUT_MS` | Optional time limit per Stripe request (default 10000) |
| `STRIPE_API_BASE` | Optional, for a stand-in on this machine only (`http://` loopback) |

To receive Stripe's messages locally, forward them to
`/api/webhooks/stripe`, for example with the Stripe CLI:
`stripe listen --forward-to localhost:3000/api/webhooks/stripe`. It prints the
signing secret to use.

Test cards: `4242 4242 4242 4242` succeeds, `4000 0000 0000 0002` is
declined. Use any future expiry and any 3-digit CVC. Don't enter a real card.

### Browse-only

Leave `CONTICX_MODE` unset. No other variables are needed.

## Testing

```bash
npm run lint
npm run typecheck          # next typegen && tsc --noEmit
npm run test:unit          # no Docker needed
npm test                   # unit + integration (Docker services required)
npm run build
npm run test:stripe        # 10 checks against Stripe's real test mode, needs a test key
```

686 tests in 40 files (140 unit, 546 integration).
Integration tests call the real route handlers against a local Redis and
Postgres and a stand-in for Stripe, and check stored data and the requests
made, not only HTTP responses. A guard on `fetch` blocks any non-local address. Details, including what the tests do not prove, are in
[`docs/testing.md`](docs/testing.md).

`scripts/spike-test.ts` sends concurrent bookings to a local instance and
checks the seat counter.

## Observability

This is **structured logging with request correlation, not distributed
tracing**. The booking, order-status, refund and webhook routes run inside a
small wrapper ([`lib/log.ts`](lib/log.ts)) that gives each request a
server-generated id, returns it as `X-Request-Id`, and writes one JSON line
through the runtime console:

```json
{"ts":"…","level":"info","event":"request","requestId":"req_…","op":"booking.create","outcome":"ready","status":200,"durationMs":29,"orderId":"…","eventId":"midnight-parade","replayed":false}
```

- Only allow-listed fields are written. Errors are logged by class name
  only, because Redis error messages can embed command arguments such as an
  order's owner hash.
- An inbound `x-request-id` / `x-vercel-id` is kept separately as
  `upstreamRequestId`, and only if it is short and well-formed.
- Logging failures are swallowed and never change a response.

No external monitoring service or logging dependency is used.

## Known limitations

- **Test mode only.** Live keys are refused. Cards and US dollars only.
- **Not checked against real Stripe by the automated tests.** They use a
  stand-in.
- **A refund made in the Stripe dashboard is picked up only when something
  looks at that order:** a message from Stripe or a status check. A full one
  cancels the tickets. After a part one the tickets stay valid and the order is
  flagged for a person.
- **Disputes and payouts aren't booked.**
- **ConTicx counts as the seller.** A real ticket shop would owe most of the
  money to the event organiser. That is not modelled.
- **No background recovery.** Unfinished refunds wait for a request. Uncertain
  or refused payments stay held and are flagged for a person. Flags are not
  cleared automatically. See [`docs/operations.md`](docs/operations.md).
- **No organizer view** and no admin login.
- **Same-browser tickets only.** No accounts, email or recovery on another
  device.
- **Usage limits are coarse.** Fixed windows per client address, guest and
  overall.
- **Fictional shows.** Their dates are worked out from today (3, 4 and 6 weeks
  after the current week, moving each Monday), so they stay in the future. A
  bought ticket keeps its date. Times are shown in the venue's time zone.
- **Not production-ready.** No load testing and no production review.

## Releases and hosting

Tagged releases **v0.1.0**, **v0.1.1** and **v0.2.0** are on
[GitHub](https://github.com/Namantyagi2727/ConTicx/releases). The hosted demo
runs one of those releases, not this code. Automatic Vercel Git deployments
are disabled in [`vercel.json`](vercel.json), so merging does not change it.

## Documentation

- [`docs/testing.md`](docs/testing.md): how the tests work and what they show.
- [`docs/operations.md`](docs/operations.md): database setup, the operator
  report, the books, unresolved orders and refunds.
- [`docs/deploy-prerequisites.md`](docs/deploy-prerequisites.md): what must be
  true before a deployment.
- [`docs/walkthrough.md`](docs/walkthrough.md): demo recording script.
