// The one function that writes money down. It takes a paid payment as Stripe
// shows it now, reads its refunds, and books whatever the books don't have
// yet. Stripe's messages, the status page, hold expiry and refunds all end up
// here, so it doesn't matter who comes first or how often.
//
// It throws when Postgres fails. Callers treat that as "try again".

import {
  bookPayment,
  bookRefund,
  bookRefundFailure,
  noteRefundId,
  refuseRefund,
} from "./ledger";
import { listRefunds, type ProviderPayment, type ProviderRefund } from "./stripe";

export type Booked =
  // Our sale. Seats follow returnedTickets.
  // outsideRefund: money left that none of our requests asked for.
  | { kind: "sale"; returnedTickets: number; outsideRefund: boolean }
  // Money no order can take. Booked as owed to the buyer.
  | { kind: "unmatched" }
  // The database refused the numbers, for example another currency. Trying
  // again won't help; a person must look.
  | { kind: "refused" }
  // Stripe hasn't shown the movement, or the refunds, yet.
  | { kind: "not_ready"; reason: string };

export async function bookPaidPayment(
  payment: ProviderPayment,
  readRefunds?: (paymentId: string) => Promise<ProviderRefund[] | null>
): Promise<Booked> {
  try {
    return await book(payment, readRefunds);
  } catch (err) {
    // SQLSTATE class 23: one of our own rules in db/002_ledger.sql said no.
    const code = (err as { code?: unknown } | null)?.code;
    if (typeof code === "string" && code.startsWith("23")) return { kind: "refused" };
    throw err;
  }
}

async function book(
  payment: ProviderPayment,
  // Hold expiry reads the refunds under its own time budget.
  readRefunds: (paymentId: string) => Promise<ProviderRefund[] | null> = listRefunds
): Promise<Booked> {
  const orderId = payment.orderId;
  if (payment.status !== "succeeded" || payment.livemode || !orderId) {
    return { kind: "not_ready", reason: "not_bookable" };
  }
  if (!payment.movement) return { kind: "not_ready", reason: "fee_record_missing" };

  const booked = await bookPayment(orderId, payment.id, payment.movement);
  let returned = booked.returnedTickets;
  let outsideRefund = false;

  // Always, not only when Stripe shows money as refunded: a refund that failed
  // no longer counts there, but both of its movements belong in the books.
  const refunds = await readRefunds(payment.id);
  if (!refunds) return { kind: "not_ready", reason: "refunds_unavailable" };
  let waiting = false;
  for (const refund of refunds) {
    const failed = refund.status === "failed" || refund.status === "canceled";
    if (!refund.requestId && !failed) outsideRefund = true;
    if (refund.movement) {
      returned = Math.max(returned, await bookRefund(orderId, payment.id, refund, refund.movement, failed));
      if (refund.failureMovement) {
        await bookRefundFailure(orderId, payment.id, refund, refund.failureMovement);
      } else if (failed) {
        // The money left and must come back, but Stripe doesn't show it yet.
        waiting = true;
      }
    } else if (refund.requestId) {
      // No money has moved. Either it never will, or it still waits.
      if (failed) await refuseRefund(refund.requestId, `stripe_${refund.status}`);
      else await noteRefundId(refund.requestId, refund.id);
    }
  }
  if (waiting) return { kind: "not_ready", reason: "refund_failure_record_missing" };
  return booked.kind === "sale" ? { kind: "sale", returnedTickets: returned, outsideRefund } : { kind: "unmatched" };
}
