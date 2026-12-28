// Two decisions shared by every path that maps Stripe's state onto an order
// (Stripe's messages, the status page, hold expiry): does this payment belong
// to this order, and what does its status justify. One place, so the paths
// cannot disagree.

import type { ProviderPayment } from "./stripe";
import type { Order, OrderStatus } from "./types";

export type BindOutcome =
  | { kind: "ok" }
  | { kind: "retry"; reason: string }
  | { kind: "reject"; reason: string };

// `requestedPaymentId` is the id the caller used to read the payment. The
// stored order must point back at exactly that id.
export function bindPaymentToOrder(
  order: Order,
  payment: ProviderPayment,
  requestedPaymentId: string
): BindOutcome {
  if (payment.id !== requestedPaymentId) return { kind: "reject", reason: "returned_payment_id_mismatch" };
  if (payment.livemode) return { kind: "reject", reason: "live_payment" };
  if (payment.orderId !== order.id) return { kind: "reject", reason: "order_association_mismatch" };
  // The order's payment id is not copied to Redis yet.
  if (!order.paymentId) return { kind: "retry", reason: "association_not_ready" };
  if (order.paymentId !== requestedPaymentId) return { kind: "reject", reason: "payment_order_mismatch" };
  if (order.amountCents !== payment.amount) return { kind: "reject", reason: "amount_mismatch" };
  if (order.currency !== payment.currency) return { kind: "reject", reason: "currency_mismatch" };
  return { kind: "ok" };
}

export type Decision =
  | { action: "succeed"; to: OrderStatus; release: boolean; reason: string }
  | { action: "release"; to: OrderStatus; release: boolean; reason: string }
  | { action: "pending"; reason: string };

//   succeeded   paid, keep the seat. Can't be canceled any more.
//   canceled    can never be paid, so the seat is free.
//   the rest    still open. That includes a declined card: Stripe moves the
//               payment back to requires_payment_method and the buyer may try
//               another card until the hold runs out.
export function decideFromStatus(status: string): Decision {
  switch (status) {
    case "succeeded":
      return { action: "succeed", to: "succeeded", release: false, reason: "succeeded" };
    case "canceled":
      return { action: "release", to: "expired", release: true, reason: "canceled" };
    default:
      return { action: "pending", reason: `open_${status.replace(/[^a-z0-9_]/gi, "").slice(0, 32) || "unknown"}` };
  }
}
