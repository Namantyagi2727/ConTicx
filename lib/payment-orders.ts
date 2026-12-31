// The Postgres side of a booking (db/001_payment_orders.sql): which Stripe
// payment belongs to an order, or that the order was closed before one was
// saved. Exactly one of the two can happen.

import { db } from "./db";
import type { Order } from "./types";

export interface PaymentOrder {
  orderId: string;
  eventId: string;
  amountCents: number;
  createTry: number;
  paymentId: string | null;
  closed: "hold_expired" | "given_up" | null;
}

export async function readPaymentOrder(orderId: string): Promise<PaymentOrder | null> {
  const rows = await db()`
    select order_id, event_id, amount_cents::text as amount_cents, create_try, stripe_payment_id, close_reason
      from conticx.payment_order where order_id = ${orderId}::uuid`;
  const row = rows[0];
  if (!row) return null;
  return {
    orderId: row.order_id,
    eventId: row.event_id,
    amountCents: Number(row.amount_cents),
    createTry: row.create_try,
    paymentId: row.stripe_payment_id,
    closed: row.close_reason,
  };
}

function holdEnd(order: Order): string {
  return new Date(order.holdExpiresAt).toISOString();
}

// Writes the order's row, or finds the one already there.
export async function openPaymentOrder(order: Order): Promise<"open" | "closed" | "conflict"> {
  const [row] = await db()`
    select conticx.open_payment_order(
      ${order.id}::uuid, ${order.ownerHash ?? ""}::text, ${order.eventId}::text, ${order.tierName}::text,
      ${order.quantity}::integer, ${order.amountCents}::bigint, ${order.currency}::text,
      ${holdEnd(order)}::timestamptz) as result`;
  return row.result;
}

// The gate before a buyer can pay: only "saved" or "same" allows handing out
// the payment's secret or confirming it.
export async function savePaymentId(
  orderId: string,
  paymentId: string
): Promise<"saved" | "same" | "closed" | "conflict" | "not_found"> {
  const [row] = await db()`
    select conticx.save_payment_id(${orderId}::uuid, ${paymentId}::text) as result`;
  return row.result;
}

// "closed" proves that no payment id was saved and that none can be any more.
export async function closePaymentOrder(order: Order): Promise<"closed" | "has_payment"> {
  const [row] = await db()`
    select conticx.close_payment_order(
      ${order.id}::uuid, ${order.ownerHash ?? ""}::text, ${order.eventId}::text, ${order.tierName}::text,
      ${order.quantity}::integer, ${order.amountCents}::bigint, ${order.currency}::text,
      ${holdEnd(order)}::timestamptz, 'hold_expired') as result`;
  return row.result;
}

// After a saved error from Stripe: next try, or give the order up.
export async function nextPaymentTry(orderId: string, from: number): Promise<void> {
  await db()`select conticx.next_payment_try(${orderId}::uuid, ${from}::integer)`;
}

// Does Postgres know any order for this tier? Used when Redis has no seat
// counter: then "new tier" and "lost data" must not be confused.
export async function tierHasOrders(eventId: string, tierName: string): Promise<boolean> {
  const [row] = await db()`
    select exists (select 1 from conticx.payment_order
                    where event_id = ${eventId} and tier_name = ${tierName}) as known`;
  return row.known;
}

// The installation's id, or null when these settings belong to another one.
export async function claimInstallation(redisNamespace: string, stripeAccountId: string): Promise<string | null> {
  const [row] = await db()`
    select conticx.claim_installation(${redisNamespace}::text, ${stripeAccountId}::text) as id`;
  return row.id;
}
