# Testing

## What you need

- Node 24, pinned in [`.nvmrc`](../.nvmrc). CI uses it. Node 23 works with
  warnings from npm.
  `package.json` declares no `engines.node` on purpose, so this does not choose
  the hosting runtime.
- Docker, for the integration tests.
- `npm ci`.

## Commands

```bash
npm run lint
npm run typecheck          # next typegen && tsc --noEmit (includes tests)
npm run test:unit          # no Docker needed
npm run test:integration   # needs Docker
npm test                   # both, needs Docker
npm run build
```

`typecheck` runs `next typegen` first because the route types are generated,
not committed.

`npm test` ([`scripts/run-tests.ts`](../scripts/run-tests.ts)) starts four sets
of containers with ports of their own, spreads the integration files over them,
runs the sets side by side, and removes them again. At the end it checks that
every test file on disk really ran. `CONTICX_TEST_SETS` changes the number of
sets. Only one such run fits on a machine at a time: a second one says so and
stops. The random tests print their seeds.

To run single files, stop the harness first (it uses the same ports), start the
containers once and name the files:

```bash
docker compose -f docker-compose.test.yml up -d --wait
npm test -- refunds break-it
docker compose -f docker-compose.test.yml down
```

## Local services

`docker-compose.test.yml` runs throwaway containers, pinned by digest, bound
to `127.0.0.1`, with nothing kept after they stop. These are the ports of the
set you start by hand. The sets of `npm test` add 100, 200, 300 and 400:

| Service | Port | What it is |
| --- | --- | --- |
| `postgres` | 38077 | Postgres 16 |
| `redis` | 38078 | Redis 7 |
| `srh` | 38079 | `serverless-redis-http`, so the real Upstash client works unchanged |

Stripe is replaced by a stand-in inside the test process
([`tests/fakes/stripe.ts`](../tests/fakes/stripe.ts), port 38171).

The test setup applies the migrations in [`db/`](../db) as the database owner
and creates a login for the app with the `conticx_app` role. Before each
integration test it empties Redis and the Postgres tables. So don't keep
anything you care about in these containers.

## Isolation

The tests never read `.env.local`.

- `vitest.config.ts` sets local addresses and made-up test keys before any app
  module is imported.
- The target guard (`tests/setup/target-guard.ts`) stops the integration run
  unless Redis, the Stripe stand-in and Postgres are on this machine, the
  Redis token is the test token and the database is the test database.
- The network guard (`tests/setup/network-guard.ts`) wraps `fetch`. Unit tests
  block every request. Integration tests allow loopback only and refuse
  redirects. It does not see raw sockets, so Postgres is covered by the target
  guard.
- `scripts/spike-test.ts` refuses any target that is not on this machine.

## Isolated build

`npm run build` in a normal checkout reads `.env.local`. For a build that
cannot see it, export the tracked files to an empty directory and use
placeholder values on `.invalid` hosts:

```bash
TMP=$(mktemp -d)
git archive HEAD | tar -x -C "$TMP"
cd "$TMP"
npm ci
env -i PATH="$PATH" HOME="$HOME" \
  UPSTASH_REDIS_REST_URL=https://redis.invalid \
  UPSTASH_REDIS_REST_TOKEN=build_placeholder_token \
  STRIPE_SECRET_KEY=sk_test_placeholder_build \
  NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY=pk_test_placeholder_build \
  npm run build
```

The only outside request the build makes is to Google Fonts. CI does the same
build.

## What the tests cover

889 tests in 45 files (193 unit, 696 integration). They check raw Redis and
Postgres data and the requests the stand-in received, not only HTTP answers.

`npm run test:stripe` is separate: 11 checks of what the app relies on, against
Stripe's real test mode. It needs `STRIPE_SECRET_KEY` (a test key, from the
shell or `.env.local`) and is never part of `npm test`. Use another sandbox than
the app's: its payments would show up in the daily check.

- **Seats:** no overselling under concurrent bookings, one release per order,
  no partial writes on bad input, and no reset when a counter is lost.
- **Booking attempts:** replays and concurrent submissions give one order.
- **Payment setup:** lost answers, crashes between steps, Stripe errors, and
  the race between saving a payment id and closing the order.
- **Stripe messages:** bad, altered and repeated deliveries, live events, and
  messages that don't match their order.
- **Status checks and hold expiry:** the shared status rule, cancel then read
  again, time limits on waiting for Stripe.
- **Guests:** one guest can't read another's orders, and origin checks.
- **Modes and limits:** browse-only refusals, test keys only, usage limits.
- **Also:** checkout under React Strict Mode (jsdom), show dates, venue time,
  the calendar file, and logs without secrets.

## Ledger, refunds and random crashes

All four are in [`tests/integration/`](../tests/integration).

| File | What it covers |
| --- | --- |
| `ledger-database.test.ts` | What the database refuses by itself, with the app's login and the owner's. One Stripe number, one entry. Refund counts and limits. Corrections |
| `refunds.test.ts` | Returns through the real routes: rounding, repeats and requests at the same moment, refusals, unsure answers, the 20-hour limit, late failures, dashboard refunds, messages in any order, money for a closed order |
| `order-statement.test.ts` | An order's numbers, and each problem name made to happen |
| `random-crashes.test.ts` | Seeded random rounds: guests want the same ten seats while Stripe fails and two servers break between steps. Redis, Postgres and the stand-in are compared along the way and at the end |

A failed random run prints the settings that repeat it (`CHAOS_SEED`,
`CHAOS_ROUND`). `CHAOS_ROUNDS` sets the number of rounds. A failure that needs
a race may take a few repeats.

What they do not prove:

- Refunds, their timing and their failures are the stand-in's, not Stripe's.
- The random rounds only try the faults and orders they happen to pick.
- Their recovery step calls `finishOpenRefunds` and delivers some messages
  again. In the app only the daily check calls the first on a schedule, and
  only on a deployment.

## Daily check and break-it page

| File | What it covers |
| --- | --- |
| `tests/unit/compare-movements.test.ts` | The comparison alone: each difference found once, under the right name, with totals that explain each other |
| `tests/integration/daily-check.test.ts` | Planted differences, unfinished work done first, the compared span, many pages, orders moving during a check, a check that can't finish, saved reports, the daily call and the command |
| `tests/integration/break-it.test.ts` | Each scenario through the real routes, every step compared with Postgres, Redis and the stand-in. Runs that break part way, who can read a run, limits, paying only in test mode. `BREAK_IT_ALL=1` breaks each scenario at every call, not a few |
| `tests/unit/break-it-page.test.ts` | The page in jsdom: what it says before, during and after a run, lost answers and reloads |

They don't run `vercel.json`'s schedule or a real browser, and Stripe's
messages and movements come from the stand-in.

## What they do not show

- The stand-in is not Stripe. It implements only what the app calls, as Stripe
  documents it. Real answers, signing, delivery retries and timing are not
  covered.
- The card form is stubbed. Nothing is shown about Stripe's real form or
  redirects.
- The Redis adapter is not hosted Upstash, and local Postgres is not a hosted
  database behind a connection pooler.
- No load testing, and nothing about a deployed site or its cookies.

## Checkout harness

```bash
docker compose -f docker-compose.test.yml up -d --wait
tests/browser/checkout-harness/run.sh [APP_ORIGIN]   # default http://127.0.0.1:3000
```

It runs the real app from a temporary copy of the current commit, with the two
Stripe browser packages replaced by stubs
(`tests/browser/checkout-harness/`) and a stand-in for the Stripe API. The
stubs record what checkout passes to them on `window.__STRIPE_STUB__`.
`localStorage.stripeStubMode` picks what pressing Pay does: `success`
(default), `decline`, `incomplete`, `redirect` or `hang`.

It empties the test Redis and Postgres when it starts. A control port (38172)
lists the stand-in's payments and moves their status; see the top of
[`fake-provider.ts`](../tests/browser/checkout-harness/fake-provider.ts).
