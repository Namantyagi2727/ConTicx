# Walkthrough recording script

About two minutes around the break-it page. No recording has been made yet.

## Setup

Record against [your own Stripe sandbox](../README.md#run-against-your-own-stripe-sandbox)
if you can: the payments are then real test-mode payments. Set `APP_ORIGIN` and
`STRIPE_WEBHOOK_SECRET`, or the runs can't start or deliver messages.

Otherwise use the checkout harness (see the
[README](../README.md#the-break-it-page)) and **say that Stripe is a stand-in**.
The page's own wording still says Stripe's test mode.

Use a private window. A visitor gets 5 runs an hour, so don't rehearse in the
window you record.

## Script

1. **Open `/break-it` (15 s).** Read the headline. "Test mode, no real money."
   Point at *Real* and *Simulated* on the cards.
2. **Pay twice (30 s).** Press **Run it**. Both bookings give one order, and the
   books get one sale: $40.00 ticket plus $4.00 fee. Show the entry and Stripe's
   fee, then *Total of all lines*: $0.00.
3. **The connection breaks after paying (30 s).** Point at the **Simulated**
   label: the server isn't really stopped. After paying, the books are empty.
   The next look writes the sale. Looking again adds nothing.
4. **Two refunds at once (30 s).** Two tickets, $88.00. One request is paid
   back, the other is turned away. All ten seats are free again. Stripe's fee
   stays as our cost.
5. **Result (15 s).** Read the result lines: the books balance, they match
   Stripe, no problems with the order. Say it only if the page does.

## If there is time

In a terminal, with the same settings, run `npm run check:books` and show the
report ([operations](operations.md#the-daily-check)). It compares movements
older than 15 minutes, so runs made just now aren't in that comparison yet.
