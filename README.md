# ConTicx

ConTicx is a concert-ticket booking app built with Next.js, Upstash Redis,
Postgres and Stripe in **test mode**. You browse three fictional Brooklyn
shows, pick a GA or VIP tier, get a ten-minute seat hold, pay with a Stripe
test card, and get a QR-code ticket you can add to your calendar.

It is a portfolio project. The interesting part is the booking and payment
work underneath: seats that can't be oversold, signed Stripe messages, guest
ownership without accounts, retries that don't book twice, and careful
handling of payments whose outcome is not known. **It is not production
software.** It takes no real money.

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
    routes["guest session, orders, order status"]
    booking["lib/booking, lib/store<br/>holds and payment rules"]
    webhook["webhook route<br/>Stripe signature check"]
  end

  redis[("Upstash Redis<br/>seats, holds, orders, limits")]
  pg[("Postgres<br/>order row: payment id or closed")]
  stripe["Stripe API<br/>(test mode)"]

  pages -->|"/api/*"| gate
  gate -->|"browse-only (default)"| refuse
  gate -->|"full"| routes
  routes --> booking
  webhook --> booking
  booking <--> redis
  booking <--> pg
  booking -->|"create, read, list, cancel"| stripe
  pages --> form
  form -->|"confirm card"| stripe
  stripe -->|"signed message"| webhook
```

- **Redis** hands out seats. Each state change is one Lua script.
- **Postgres** holds one row per order: which Stripe payment belongs to it and
  for how much, or that the order was closed before a payment was saved.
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

## Key decisions

| Decision | Why |
| --- | --- |
| The server works out prices from the event list. The browser sends only event, tier, quantity and a booking-attempt id. | The browser never decides what it pays. |
| Each seat change is one Redis Lua script that checks its inputs before the first write. | Lua does not roll back. Concurrent buyers can't oversell. |
| The client secret is handed out only after Postgres saved the payment id. | A closed order has no payable payment, so its seats are safe to free. |
| Stripe's messages are signature-checked and only mean "look at this payment". The app reads it again and matches id, order, amount and currency. | Forged, late, repeated or out-of-order messages can't mark an order paid wrongly. |
| Messages, status checks and hold expiry share one status rule (`lib/payment-policy.ts`): `succeeded` is paid, `canceled` frees the seats, anything else stays open. | The three paths can't disagree. |
| A payment made for one of our orders that can't take it is flagged for a person. | It is never silently dropped. |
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
npm run test:stripe        # 8 checks against Stripe's real test mode, needs a test key
```

411 tests in 35 files (110 unit, 301 integration). Integration tests call the
real route handlers against a local Redis and Postgres and a stand-in for
Stripe, and check stored data and the requests made, not only HTTP responses. A guard on `fetch` blocks any
non-local address. Details, including what the tests do not prove, are in
[`docs/testing.md`](docs/testing.md).

`scripts/spike-test.ts` sends concurrent bookings to a local instance and
checks the seat counter.

## Observability

This is **structured logging with request correlation, not distributed
tracing**. The booking, order-status, and webhook routes run inside a small
wrapper ([`lib/log.ts`](lib/log.ts)) that gives each request a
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
- **Refunds are off.** The refund endpoint answers `503`. A refund made in the
  Stripe dashboard is not picked up: the ticket stays valid.
- **ConTicx counts as the seller.** A real ticket shop would owe most of the
  money to the event organiser. That is not modelled.
- **No background recovery.** Uncertain or refused payments stay held and are
  flagged for a person. Flags are not cleared automatically. See
  [`docs/operations.md`](docs/operations.md).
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
  report, unresolved orders.
- [`docs/deploy-prerequisites.md`](docs/deploy-prerequisites.md): what must be
  true before a deployment.
- [`docs/walkthrough.md`](docs/walkthrough.md): demo recording script.
