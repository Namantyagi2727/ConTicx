# ConTicx · Concert ticket payments

What happens if two buyers grab the last ticket or Stripe sends the same payment event three times? ConTicx uses atomic Redis holds for inventory and a double-entry ledger in Postgres. **Stripe runs in test mode. No real money moves.**

[Try five failures locally](#the-break-it-page) · [Inspect the ledger](#the-ledger) · [See the architecture](#architecture)

![A sample $99 sale splits into $95.83 in the Stripe balance and $3.17 in fees. The ledger lines sum to zero.](README-art/ledger.svg)

Two tickets cost $99 in this example. The ledger records the sale, Stripe’s fee and the remaining balance in whole cents. Postgres rejects an entry if its lines don’t add up to zero.

## The break-it page

`/break-it` runs a problem on a small order with its own practice seats, through
the same code as a real booking, and shows every step, every entry and whether
the books still match Stripe.

| Problem | Real in Stripe test mode | Simulated |
| --- | --- | --- |
| Pay twice | Both bookings and both payment attempts | Nothing |
| The same message twice | The payment and Stripe's message | We deliver the message three times |
| Messages in the wrong order | The payment, the refund, both messages | We deliver the later one first |
| The connection breaks after paying | The payment | The server isn't stopped: we skip what follows paying, then recover |
| Two refunds at once | The payment, both requests, the refund | Nothing |

![The end of a break-it run: the last two steps, every entry, and a total of zero](docs/screenshots/break-it-desktop.jpg)

*Taken with the local stand-in for Stripe.*

To try it on your machine (Node 24, Docker, npm):

```bash
npm ci
docker compose -f docker-compose.test.yml up -d --wait
tests/browser/checkout-harness/run.sh
```

Then open <http://127.0.0.1:3000/break-it>. This harness uses a **stand-in for
Stripe**, so nothing in it is real Stripe. For real test-mode payments, use
[your own sandbox](#run-against-your-own-stripe-sandbox).

Stop it with Ctrl+C, and the containers with
`docker compose -f docker-compose.test.yml down`.

The harness runs a copy of the current commit, never reads `.env.local`, and
empties the test databases when it starts. Checkout there has a labelled stub
(`TEST PAYMENT FORM (STUB)`), and a payment stays unpaid until you move it:

```bash
curl -s http://127.0.0.1:38172/payments   # find the payment_id
curl -s -X POST "http://127.0.0.1:38172/set-status?payment_id=<id>&status=succeeded"
```

**The live demo at <https://conticx.vercel.app> still runs the previous
version, with a different payment provider.** This version is not deployed. A
recording script is in [`docs/walkthrough.md`](docs/walkthrough.md).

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
    pages["Next.js pages<br/>event, checkout, ticket, My Tickets, break-it"]
    form["Stripe Payment Element<br/>(cards only)"]
  end

  subgraph server["Next.js route handlers"]
    gate{"CONTICX_MODE"}
    refuse["503 browse_only<br/>no database, no Stripe"]
    routes["guest session, orders,<br/>order status, refunds, break-it"]
    booking["lib/booking, lib/store<br/>holds and payment rules"]
    books["lib/ledger-sync, lib/refunds<br/>books money, returns tickets"]
    webhook["webhook route<br/>Stripe signature check"]
    check["daily check<br/>compares, never repairs"]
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
  check --> books
  check -->|"list balance movements"| stripe
  check --> pg
  check --> redis
```

- **Redis** hands out seats. Each state change is one Lua script.
- **Postgres** holds the order rows (payment id and amount, or closed), the
  ledger, the refund requests and the check reports.
- **Stripe** says what happened to the money.
- The event list is a static module. There is no background worker: expired
  holds are settled on later requests, and by the daily check.

### How a payment is set up

Redis holds the seats, Postgres writes the order row, Stripe creates the payment
(the order id is part of the repeat key), and Postgres saves the payment id.
Only then does the browser get the client secret. If Stripe keeps answering with
a server error, the order is given up after three tries and nothing is charged.

A declined card can be retried until the hold ends. Then the app cancels the
payment, reads it again, and frees the seats only if it is `canceled`. No answer
keeps them held.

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

A buyer can return some or all tickets until the show starts. **You get back
everything you paid for the returned tickets, the 10% service fee included, in
proportion.** Stripe does not return its fee. ConTicx carries it.

The request is saved in Postgres before Stripe hears of it, so two requests
can't take more than was paid. An unsure answer keeps it open, and a repeat
looks at Stripe before sending again. After 20 hours it is never sent again: a
person takes over. If a refund fails later, the money is booked back, the
tickets stay returned and a person decides.

## The daily check

It first finishes work that stopped halfway. Then it compares every Stripe
balance movement since the last finished check with the books, except those of
the last 15 minutes, reads every order, and counts the seats. It saves a report
and **repairs no difference** ([how to run it](docs/operations.md#the-daily-check)).

On a deployment with `CRON_SECRET` set, `vercel.json` runs it once a day.
**This version is not deployed, and locally nothing runs by itself.**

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
| The daily check reports and never repairs. | A wrong automatic fix would hide what happened. |
| The break-it page calls the normal steps one by one and stops early. | No sabotage switch sits in the booking code. |
| A booking-attempt id, one per *Get tickets* click, is bound to one order. | Reloads and retries return the same order, hold and price. |
| Guests instead of accounts: a random HttpOnly cookie. Only its hash is stored. | Order ids are not access credentials. |
| If Postgres knows orders for a tier but Redis has no seat counter, booking stops. | Lost Redis data must not put sold seats back on sale. |
| A database belongs to one Redis namespace and one Stripe account. New bookings are refused if they don't match. | Two sets of data can't mix. |
| `CONTICX_MODE=full` is the only way to enable booking. A live Stripe key anywhere in the environment stops the build and the server. | A forgotten setting fails safe, and live money can't be taken. |
| All Redis keys can sit under a namespace (`CONTICX_REDIS_PREFIX`). Usage limits and structured logs are on. | A shared database stays separate, public traffic is bounded, secrets stay out of logs. |

## What it does

- Browse three fictional Brooklyn shows, pick GA or VIP, up to 4 tickets.
- A ten-minute seat hold with a countdown. Reloading resumes the booking.
- Pay by card in Stripe's form. Get a QR-code ticket and a calendar file.
- Return some or all tickets. **My Tickets** lists this browser's orders.
- Break a payment on `/break-it` and watch the books.
- Check the books against Stripe: `npm run check:books`.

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
and `UPSTASH_REDIS_REST_TOKEN=conticx_test_token`. Then open exactly the address
in `APP_ORIGIN`, <http://localhost:3000>. With any other one, `127.0.0.1`
included, the pages show but booking is refused.

| Variable | Purpose |
| --- | --- |
| `CONTICX_MODE` | `full` enables booking. Anything else is browse-only |
| `APP_ORIGIN` | The app's exact origin. Booking requests from any other origin are refused |
| `STRIPE_SECRET_KEY` | Test secret key (`sk_test_` or `rk_test_`) |
| `NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY` | Test publishable key (`pk_test_`) |
| `STRIPE_WEBHOOK_SECRET` | Signing secret (`whsec_`). Without it, Stripe's messages are refused |
| `CRON_SECRET` | Optional, at least 16 characters. Lets the daily check be started over HTTP |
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
npm test                   # unit + integration, starts its own containers
npm run build
npm run test:stripe        # 11 checks against real test mode: use another sandbox
```

889 tests in 45 files (193 unit, 696 integration), saved in
[`docs/results.md`](docs/results.md).
They check stored data and the requests made to a stand-in for Stripe. What they
cover and don't prove is in [`docs/testing.md`](docs/testing.md).

## Logs

The booking, order-status, refund, webhook, break-it and daily-check routes
write one JSON line per request ([`lib/log.ts`](lib/log.ts)) with a
server-generated id, also sent as `X-Request-Id`. Only allow-listed fields are
written. There is no tracing or external monitoring.

## Known limitations

- **Test mode only.** Live keys are refused. Cards and US dollars only.
- **The automated tests use a stand-in**, not Stripe.
- **One Stripe sandbox per database.** Anything else in it shows up as a
  difference.
- **A refund made in the Stripe dashboard** is picked up when something looks at
  that order: a message from Stripe, a status check or the daily check. A full
  one cancels the tickets. A part one leaves them valid and flags the order.
- **A pending dashboard refund isn't counted yet.** A buyer's own request for
  the full price stays "processing" meanwhile. No extra money leaves.
- **Disputes and payouts aren't booked.** The check shows them apart.
- **ConTicx counts as the seller.** A real ticket shop would owe most of the
  money to the organiser. That is not modelled.
- **Little background recovery.** At most once a day, and only when deployed.
  Flags are not cleared automatically.
- **No organizer view**, no admin login, and tickets only in the browser that
  bought them.
- **Usage limits are coarse** fixed windows. Break-it runs: one at a time and 5
  an hour per visitor, 10 an hour per address, 40 an hour and 150 a day in all.
- **Fictional shows** with dates that move with today. A bought ticket keeps its
  date.
- **Not production-ready.** No load testing and no production review.

## Releases and hosting

Tagged releases **v0.1.0** and **v0.1.1** are on
[GitHub](https://github.com/Namantyagi2727/ConTicx/releases). The hosted demo
runs an earlier version, not this code. Automatic Vercel Git deployments are disabled
in [`vercel.json`](vercel.json), so merging does not change it.

## Documentation

- [`docs/testing.md`](docs/testing.md): how the tests work and what they show.
- [`docs/operations.md`](docs/operations.md): database, daily check, reports,
  unresolved orders and refunds.
- [`docs/deploy-prerequisites.md`](docs/deploy-prerequisites.md): what must be
  true before a deployment.
- [`docs/results.md`](docs/results.md): the saved results behind the numbers here.
- [`docs/walkthrough.md`](docs/walkthrough.md): recording script.
