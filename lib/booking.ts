// Sets up the Stripe payment for a booked order.
//
//   1. Postgres: write the order's row (or find it, or find it closed).
//   2. Stripe: create the payment. The order id is part of the repeat key, so
//      a retry after a crash or a lost answer gets the same payment.
//   3. Postgres: save the payment id. This and closing the order exclude each
//      other, so it also decides whether the order can still be paid.
//   4. Only now hand out the payment's secret.
//
// Nothing here frees a seat. A payment whose id was not saved cannot be paid,
// because nobody has its secret.

import {
  createPayment,
  findPaymentForOrder,
  retrievePayment,
  type ProviderPayment,
} from "./stripe";
import { nextPaymentTry, openPaymentOrder, readPaymentOrder, savePaymentId } from "./payment-orders";
import { attachPaymentId, flagForReconciliation, peekOrder, reconcileRetrievedPayment } from "./store";
import type { Order } from "./types";

export type EnsurePaymentResult =
  | { kind: "ready"; order: Order; clientSecret: string }
  // Not settled yet; the buyer's browser retries the same booking.
  | { kind: "processing"; order: Order; reason: string }
  // Paid, or its hold ran out.
  | { kind: "closed"; order: Order }
  // Stripe refused this request. The seats stay held.
  | { kind: "refused"; order: Order; reason: string }
  // Three tries failed. Nothing was charged and nothing can be.
  | { kind: "given_up"; order: Order };

function bookable(order: Order, now = Date.now()): boolean {
  return order.status === "pending" && now < order.holdExpiresAt;
}

function belongsToOrder(order: Order, payment: ProviderPayment): boolean {
  return (
    !payment.livemode &&
    payment.orderId === order.id &&
    payment.amount === order.amountCents &&
    payment.currency === order.currency
  );
}

function processing(order: Order, reason: string): EnsurePaymentResult {
  return { kind: "processing", order, reason };
}

async function flagged(order: Order, reason: string): Promise<EnsurePaymentResult> {
  await flagForReconciliation(order.id, reason);
  return processing(order, reason);
}

// Saves the payment id, then checks the hold once more against the stored
// order: a request that stalled must not hand out a secret for a freed seat.
async function adopt(order: Order, payment: ProviderPayment): Promise<EnsurePaymentResult> {
  if (!belongsToOrder(order, payment)) return flagged(order, "payment_identity_mismatch");

  const saved = await savePaymentId(order.id, payment.id);
  if (saved === "closed") return closedOrGivenUp(order);
  if (saved === "conflict") {
    // Another request saved a different payment first. That one counts.
    const row = await readPaymentOrder(order.id);
    return row?.paymentId ? resume(order, row.paymentId) : flagged(order, "payment_id_conflict");
  }
  if (saved === "not_found") return flagged(order, "payment_order_missing");
  return handOver(order, payment);
}

async function handOver(order: Order, payment: ProviderPayment): Promise<EnsurePaymentResult> {
  const attached = await attachPaymentId(order.id, payment.id);
  if (attached === "conflict") return flagged(order, "payment_attach_conflict");
  if (attached !== "ok" && attached !== "noop") return processing(order, "payment_attach_failed");

  const current = await peekOrder(order.id);
  if (!current || !bookable(current)) return { kind: "closed", order: current ?? order };
  if (!payment.clientSecret) return processing(current, "client_secret_unavailable");
  return { kind: "ready", order: current, clientSecret: payment.clientSecret };
}

// The order already has a saved payment: read it again and carry on.
async function resume(order: Order, paymentId: string): Promise<EnsurePaymentResult> {
  const read = await retrievePayment(paymentId);
  if (!read.ok) {
    return read.category === "not_found"
      ? flagged(order, "saved_payment_not_found")
      : processing(order, "provider_unavailable");
  }
  if (!belongsToOrder(order, read.payment)) return flagged(order, "payment_identity_mismatch");
  const result = await handOver(order, read.payment);
  if (result.kind !== "ready") return result;
  if (read.payment.status !== "succeeded" && read.payment.status !== "canceled") return result;
  // Already settled at Stripe: settle the order too, don't show a card form.
  await reconcileRetrievedPayment(read.payment, paymentId);
  const current = (await peekOrder(order.id)) ?? order;
  return current.status === "pending"
    ? processing(current, "settling")
    : { kind: "closed", order: current };
}

async function closedOrGivenUp(order: Order): Promise<EnsurePaymentResult> {
  const row = await readPaymentOrder(order.id);
  return { kind: row?.closed === "given_up" ? "given_up" : "closed", order };
}

export async function ensureOrderPayment(order: Order): Promise<EnsurePaymentResult> {
  if (!bookable(order)) return { kind: "closed", order };

  const opened = await openPaymentOrder(order);
  if (opened === "closed") return closedOrGivenUp(order);
  if (opened === "conflict") return flagged(order, "payment_order_conflict");

  const row = await readPaymentOrder(order.id);
  if (!row) return processing(order, "payment_order_missing");
  if (row.paymentId) return resume(order, row.paymentId);

  const created = await createPayment({
    orderId: order.id,
    createTry: row.createTry,
    amount: order.amountCents,
    currency: order.currency,
    description: `${order.quantity} x ${order.tierName}, ${order.eventId}`,
  });
  switch (created.kind) {
    case "created":
      return adopt(order, created.payment);
    case "unsure":
      // The same repeat key settles it on the next try.
      return processing(order, `payment_create_${created.reason}`);
    case "refused": {
      const reason = `payment_create_refused_${created.status}${created.code ? `_${created.code}` : ""}`;
      await flagForReconciliation(order.id, reason);
      return { kind: "refused", order, reason };
    }
    case "saved_error": {
      // The same key would repeat this error for a day. Did the payment get
      // made anyway? If not, move on to a new key. An extra payment that
      // turns up later is harmless: only one id can be saved.
      const found = await findPaymentForOrder(order.id, order.createdAt);
      if (found.kind === "found") return adopt(order, found.payment);
      if (found.kind === "unknown") return processing(order, "payment_lookup_unavailable");
      await nextPaymentTry(order.id, row.createTry);
      const after = await readPaymentOrder(order.id);
      if (after?.closed === "given_up") return { kind: "given_up", order };
      return processing(order, `payment_create_http_${created.status}`);
    }
  }
}
