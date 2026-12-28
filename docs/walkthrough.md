# Walkthrough recording script

A 2 to 3 minute screen recording. None has been made yet.

**Say that payments are simulated.** Part 2 uses the checkout harness: a
stand-in for Stripe and a stub card form. Keep the
`TEST PAYMENT FORM (STUB)` box visible.

## Setup

```bash
npm ci
docker compose -f docker-compose.test.yml up -d --wait
tests/browser/checkout-harness/run.sh            # http://127.0.0.1:3000
```

For Part 1, in a second terminal, build a browse-only copy with no settings:

```bash
TMP=$(mktemp -d) && git archive HEAD | tar -x -C "$TMP" && cd "$TMP"
npm ci && env -i PATH="$PATH" HOME="$HOME" npx next build
env -i PATH="$PATH" HOME="$HOME" npx next start -p 3001   # http://localhost:3001
```

Use a fresh browser profile or a private window.

## Part 1: browse-only (30 s)

1. Open <http://localhost:3001> and point out the browse-only note.
2. Open a show. The buy controls are replaced by the explanation.
3. Say: booking, order and webhook routes refuse on the server, and no
   credentials are needed.

## Part 2: booking, simulated payments (90 s)

1. Open <http://127.0.0.1:3000>, choose **Midnight Parade**, **VIP**, quantity
   **2**, and press **Get tickets**.
2. Show the total ($200 + $20 fee), the ten-minute countdown and the stub.
3. Reload. Same order, and the countdown continues.
4. In the browser console, set `localStorage.stripeStubMode = "decline"` and
   press **Pay**. The card is declined and the seats stay held.
5. Run `localStorage.removeItem("stripeStubMode")` and press **Pay** again.
6. The confirmation page waits until the payment succeeds at the stand-in. In
   a terminal, find the payment id and move it:

   ```bash
   curl -s http://127.0.0.1:38172/payments
   curl -s -X POST "http://127.0.0.1:38172/set-status?payment_id=<id>&status=succeeded"
   ```

7. The ticket appears. Press **Add to calendar**.
8. Open **My tickets**.

## Part 3: underneath (30 s, optional)

- A log line from the harness terminal (`"event":"request"`) and the matching
  `X-Request-Id` header.
- The confirmation URL in a private window: *This order isn't available*.
- `npm test`.
