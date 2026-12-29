# Saved results

The numbers in the README and where they come from. Run on 2026-12-28 on a Mac
(Node 23, Docker), code at commit `a52fa6b`. Everything ran against the
stand-in for Stripe. **Nothing here has run against real Stripe yet.**

## Tests

```text
$ npm test
passed  unit: 193 of 193 tests, 14 files, 8.6 s
passed  integration set 1: 96 of 96 tests, 5 files, 26.2 s
passed  integration set 2: 128 of 128 tests, 10 files, 36.6 s
passed  integration set 4: 244 of 244 tests, 7 files, 37.6 s
passed  integration set 3: 225 of 225 tests, 9 files, 45.9 s
All passed: 886 of 886 tests, 45 files, 4 sets.
```

`npm run lint`, `npm run typecheck` and `npm run build` passed on the same code,
the build from a clean export after `npm ci`.

The random crash test prints what it did. One of its runs that day:

```text
random crashes, seed 899982834: 30 rounds, 861 actions, crashes redis 57 / stripe 47 / postgres 52,
64 payments, 60 refunds, 12 late failures, 20.8 s
```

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
| 11 checks against real test mode | `tests/live/stripe.test.ts`. Not run yet |
