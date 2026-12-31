// The books, as the app sees them: thin wrappers around the functions in
// db/002_ledger.sql, which do the work and the refusing.

import { db } from "./db";
import type { Movement, ProviderRefund } from "./stripe";

const at = (m: Movement) => new Date(m.created * 1000).toISOString();

export async function bookPayment(
  orderId: string,
  paymentId: string,
  m: Movement
): Promise<{ kind: "sale" | "unmatched_payment"; returnedTickets: number }> {
  const [row] = await db()`
    select kind, returned_tickets from conticx.book_payment(
      ${orderId}::uuid, ${paymentId}::text, ${m.id}::text, ${at(m)}::timestamptz,
      ${m.amount}::bigint, ${m.fee}::bigint, ${m.net}::bigint, ${m.currency}::text)`;
  return { kind: row.kind, returnedTickets: row.returned_tickets };
}

// Returns how many of the order's tickets are returned now.
export async function bookRefund(
  orderId: string,
  paymentId: string,
  refund: ProviderRefund,
  m: Movement,
  failed: boolean
): Promise<number> {
  const [row] = await db()`
    select conticx.book_refund(
      ${orderId}::uuid, ${paymentId}::text, ${refund.id}::text, ${refund.requestId}::uuid,
      ${m.id}::text, ${at(m)}::timestamptz,
      ${m.amount}::bigint, ${m.fee}::bigint, ${m.net}::bigint, ${m.currency}::text, ${failed}::boolean) as returned`;
  return row.returned;
}

export async function bookRefundFailure(
  orderId: string,
  paymentId: string,
  refund: ProviderRefund,
  m: Movement
): Promise<void> {
  await db()`
    select conticx.book_refund_failure(
      ${orderId}::uuid, ${paymentId}::text, ${refund.id}::text, ${m.id}::text, ${at(m)}::timestamptz,
      ${m.amount}::bigint, ${m.fee}::bigint, ${m.net}::bigint, ${m.currency}::text)`;
}

export type AskRefundResult =
  | "ok"
  | "same"
  | "conflict"
  | "not_paid"
  | "too_many"
  | "amount_changed"
  | "not_found";

export async function askForRefund(
  requestId: string,
  orderId: string,
  ownerHash: string,
  tickets: number,
  confirmedCents: number | null
): Promise<AskRefundResult> {
  const [row] = await db()`
    select result from conticx.request_refund(
      ${requestId}::uuid, ${orderId}::uuid, ${ownerHash}::text, ${tickets}::integer,
      ${confirmedCents}::bigint)`;
  return row.result;
}

export async function noteRefundId(requestId: string, refundId: string): Promise<void> {
  await db()`select conticx.note_refund_id(${requestId}::uuid, ${refundId}::text)`;
}

export async function refuseRefund(requestId: string, reason: string): Promise<boolean> {
  const [row] = await db()`select conticx.refuse_refund(${requestId}::uuid, ${reason}::text) as refused`;
  return row.refused;
}

export interface RefundRequest {
  id: string;
  orderId: string;
  paymentId: string;
  tickets: number;
  amountCents: number;
  status: "open" | "done" | "refused" | "failed_later";
  createdAt: number; // epoch ms
}

function toRequest(row: Record<string, unknown>): RefundRequest {
  return {
    id: row.id as string,
    orderId: row.order_id as string,
    paymentId: row.stripe_payment_id as string,
    tickets: row.tickets as number,
    amountCents: Number(row.amount_cents),
    status: row.status as RefundRequest["status"],
    createdAt: Number(row.created_ms),
  };
}

export async function refundRequests(orderId: string): Promise<RefundRequest[]> {
  const rows = await db()`
    select r.id, r.order_id, o.stripe_payment_id, r.tickets, r.amount_cents::text as amount_cents, r.status,
           floor(extract(epoch from r.created_at) * 1000)::text as created_ms
      from conticx.refund_request r join conticx.payment_order o using (order_id)
     where r.order_id = ${orderId}::uuid order by r.created_at, r.id`;
  return rows.map(toRequest);
}

// Orders whose tickets were returned lately. If the last step, freeing their
// seats in Redis, didn't happen, nothing else in Postgres shows it.
export async function lateReturns(limit: number): Promise<{ orderId: string; paymentId: string; returned: number }[]> {
  const rows = await db()`
    select o.order_id, o.stripe_payment_id, o.returned_tickets
      from conticx.refund_request r join conticx.payment_order o using (order_id)
     where r.status in ('done', 'failed_later') and r.settled_at > now() - interval '3 days'
     group by o.order_id
     order by max(r.settled_at) desc
     limit ${limit}::integer`;
  return rows.map((r) => ({ orderId: r.order_id, paymentId: r.stripe_payment_id, returned: r.returned_tickets }));
}

// Open requests older than a minute, oldest first: work that stopped halfway.
// Those over 20 hours old are a person's and must not crowd out the others.
export async function stalledRefundRequests(limit: number): Promise<RefundRequest[]> {
  const rows = await db()`
    select r.id, r.order_id, o.stripe_payment_id, r.tickets, r.amount_cents::text as amount_cents, r.status,
           floor(extract(epoch from r.created_at) * 1000)::text as created_ms
      from conticx.refund_request r join conticx.payment_order o using (order_id)
     where r.status = 'open' and r.created_at < now() - interval '1 minute'
       and r.created_at > now() - interval '20 hours'
     order by r.created_at limit ${limit}::integer`;
  return rows.map(toRequest);
}

// Tickets with a refund under way, for the orders that have one.
export async function ticketsBeingRefunded(orderIds: string[]): Promise<Map<string, number>> {
  if (orderIds.length === 0) return new Map();
  const rows = await db()`
    select order_id, sum(tickets)::integer as tickets from conticx.refund_request
     where status = 'open' and order_id = any(${orderIds}::uuid[]) group by order_id`;
  return new Map(rows.map((r) => [r.order_id, r.tickets]));
}

// What each possible number of tickets would give back now, by the same rule
// the database uses when it is asked.
export async function refundOptions(orderId: string): Promise<{ tickets: number; amountCents: number }[]> {
  const rows = await db()`
    select n as tickets, conticx.refund_amount(l.cents, l.tickets, n)::text as amount_cents
      from conticx.order_statement s
     cross join lateral conticx.refund_left(s.order_id) l
     cross join lateral generate_series(1, l.tickets) n
     where s.order_id = ${orderId}::uuid and s.sold and conticx.refund_amount(l.cents, l.tickets, n) > 0
     order by n`;
  return rows.map((r) => ({ tickets: r.tickets, amountCents: Number(r.amount_cents) }));
}
