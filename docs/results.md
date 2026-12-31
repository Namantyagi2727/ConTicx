# Saved results

The numbers in the README and where they come from. Run on 2026-12-28 on a Mac
(Node 23, Docker), with that day's version: ledger, refunds, daily check and
break-it page. Everything ran against the stand-in for Stripe, except the 11
checks against Stripe's real test mode (`npm run test:stripe`): 11 of 11 passed
on 2026-12-31, run by hand. They are not part of CI.

## Tests

```text
$ npm test
passed  unit: 193 of 193 tests, 14 files, 8.7 s
passed  integration set 1: 96 of 96 tests, 5 files, 33.5 s
passed  integration set 2: 128 of 128 tests, 10 files, 42.6 s
passed  integration set 4: 246 of 246 tests, 7 files, 44.2 s
passed  integration set 3: 226 of 226 tests, 9 files, 51.6 s
All passed: 889 of 889 tests, 45 files, 4 sets.
```

`npm run lint`, `npm run typecheck` and `npm run build` passed on the same code,
the build from a clean export after `npm ci`.

The random tests pick new cases every time and print their seeds. Complete runs
that evening, one after another, all 889 of 889:

| Run | Load of the 12-core Mac | Random crashes, seed | Broken runs, seed |
| --- | --- | --- | --- |
| 1 | 15 to 18 | 859899854 | 942439961 |
| 2 | 12 to 18 | 68293803 | 677927432 |
| 3 | 10 to 17 | 711705110 | 745598277 |
| 4, six cores kept busy | 25 to 45 | 243312539 | 686790332 |
| 5, six cores kept busy | 25 to 45 | 389842395 | 668173732 |

Runs 4 and 5 used that day's last code. Between runs 3 and 4 only tests and the
test runner changed. To repeat one:
`CHAOS_SEED=859899854 npm test -- random-crashes`.

With all twelve cores kept busy, one complete run passed and two failed. At a
load of 100 to 200, connections to the test containers and time limits run out.
No failure showed a wrong amount.

## Other numbers

| In the README | Where it is set or proven |
| --- | --- |
| $99.00 for two GA tickets, service fee 10% | `priceCents: 4500` in `lib/events.ts`, `SERVICE_FEE_RATE` in `lib/constants.ts` |
| $3.17 Stripe fee | An example with 2.9% + $0.30. The books take the real fee from Stripe |
| Three shows | `SHOWS` in `lib/events.ts` |
| Ten-minute hold | `HOLD_DURATION_MS` in `lib/constants.ts` |
| Three tries to set up a payment | `create_try between 1 and 3` in `db/001_payment_orders.sql` |
| 10000 ms per Stripe request | `DEFAULT_TIMEOUT_MS` in `lib/stripe.ts` |
| `CRON_SECRET` of 16 characters | `app/api/cron/daily-check/route.ts` |
| Up to 4 tickets | `MAX_QUANTITY_PER_ORDER` in `lib/constants.ts` |
| 20 hours, 15 minutes | `RESEND_LIMIT_MS` in `lib/refunds.ts`, `SETTLE_SECONDS` in `lib/daily-check.ts`; tested in `refunds.test.ts` and `daily-check.test.ts` |
| Break-it runs: 5, 10, 40 and 150 | `BREAK_IT_BUCKETS` in `lib/rate-limit.ts`; tested in `break-it.test.ts` |
| 60 bookings an hour, 5 times that a day | `DEFAULT_BOOKINGS_PER_HOUR` in `lib/rate-limit.ts` |
| 11 checks against real test mode | `tests/live/stripe.test.ts`. 11 of 11 passed on 2026-12-31, run by hand, not part of CI |
