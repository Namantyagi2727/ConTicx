// The books, as the app sees them: thin wrappers around the functions in
// db/002_ledger.sql, which do the work and the refusing.

import { db } from "./db";
import type { EntryView } from "./break-it-scenarios";
import type { BookedMovement } from "./compare-movements";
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

// A refund can only be asked for after its sale was booked, and only counts as
// done together with its entry. If one of these entries is missing, it was
// lost. Finishing such an order would quietly write it again, so the finishing
// run leaves it alone and the daily check reports it.
function booksAreWhole() {
  return db()`
    exists (select 1 from conticx.entry s where s.stripe_payment_id = o.stripe_payment_id and s.kind = 'sale')
    and not exists (
      select 1 from conticx.refund_request d
       where d.order_id = o.order_id and d.status in ('done', 'failed_later')
         and not exists (select 1 from conticx.entry e
                          where e.stripe_refund_id = d.stripe_refund_id and e.kind = 'refund'))`;
}

// Orders whose tickets were returned lately. If the last step, freeing their
// seats in Redis, didn't happen, nothing else in Postgres shows it.
export async function lateReturns(limit: number): Promise<{ orderId: string; paymentId: string; returned: number }[]> {
  const rows = await db()`
    select o.order_id, o.stripe_payment_id, o.returned_tickets
      from conticx.refund_request r join conticx.payment_order o using (order_id)
     where r.status in ('done', 'failed_later') and r.settled_at > now() - interval '3 days'
       and ${booksAreWhole()}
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
       and ${booksAreWhole()}
     order by r.created_at limit ${limit}::integer`;
  return rows.map(toRequest);
}

// What the books hold for a span of Stripe's time (seconds), one row per
// movement, corrections included.
// `alsoIds`: movements to look up whatever time their entry has, so an entry
// with a wrong time is found as such and not called missing.
export async function bookedMovements(
  from: number | null,
  to: number,
  alsoIds: string[] = []
): Promise<BookedMovement[]> {
  const rows = await db()`
    select ${bookedColumns()} from conticx.entry e join conticx.line l on l.entry_id = e.id
     where (e.stripe_created_at <= to_timestamp(${to}::bigint)
            and (${from}::bigint is null or e.stripe_created_at >= to_timestamp(${from}::bigint)))
        or e.stripe_txn_id = any(${alsoIds}::text[])
     group by e.stripe_txn_id order by min(e.id)`;
  return rows.map(toBooked);
}

// The entries of one order as they were written, for showing them.
export async function entriesOfOrder(orderId: string): Promise<Omit<EntryView, "number">[]> {
  const rows = await db()`
    select e.id::text as id, e.kind, e.stripe_txn_id,
           to_char(e.stripe_created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as stripe_time,
           (select json_agg(json_build_object('account', l.account, 'cents', l.amount_cents) order by l.account)
              from conticx.line l where l.entry_id = e.id) as lines
      from conticx.entry e where e.order_id = ${orderId}::uuid order by e.id`;
  return rows.map((r) => ({
    id: Number(r.id),
    kind: r.kind,
    stripeId: r.stripe_txn_id,
    stripeTime: r.stripe_time,
    lines: r.lines,
  }));
}

export async function bookedForOrder(orderId: string): Promise<BookedMovement[]> {
  const rows = await db()`
    select ${bookedColumns()} from conticx.entry e join conticx.line l on l.entry_id = e.id
     where e.order_id = ${orderId}::uuid group by e.stripe_txn_id order by min(e.id)`;
  return rows.map(toBooked);
}

function bookedColumns() {
  return db()`e.stripe_txn_id as id, min(e.order_id::text) as order_id,
              coalesce(sum(l.amount_cents) filter (where l.account = 'stripe_balance'), 0)::text as net,
              coalesce(sum(l.amount_cents) filter (where l.account = 'stripe_fees'), 0)::text as fee,
              extract(epoch from min(e.stripe_created_at))::bigint::text as created`;
}

function toBooked(row: Record<string, unknown>): BookedMovement {
  return {
    id: row.id as string,
    orderId: row.order_id as string,
    net: Number(row.net),
    fee: Number(row.fee),
    created: Number(row.created),
  };
}

export async function countEntries(): Promise<number> {
  const [row] = await db()`select count(*)::integer as n from conticx.entry`;
  return row.n;
}

// The books as a whole. Both numbers must be zero; the database makes sure of
// it, and the daily check looks anyway.
export async function booksOutOfBalance(): Promise<{ totalCents: number; badEntries: number }> {
  const [row] = await db()`
    select (select coalesce(sum(amount_cents), 0)::text from conticx.line) as total,
           (select count(*)::integer from (
              select e.id from conticx.entry e left join conticx.line l on l.entry_id = e.id
               group by e.id having count(l.entry_id) < 2 or sum(l.amount_cents) <> 0) bad) as bad`;
  return { totalCents: Number(row.total), badEntries: row.bad };
}

// Payments we saved for an order whose hold is over, without a booked sale.
export async function unsettledPayments(
  limit: number
): Promise<{ orderId: string; paymentId: string; eventId: string }[]> {
  const rows = await db()`
    select o.order_id, o.stripe_payment_id, o.event_id from conticx.payment_order o
     where o.stripe_payment_id is not null and o.hold_expires_at < now()
       and o.created_at > now() - interval '7 days'
       and not exists (select 1 from conticx.entry e
                        where e.stripe_payment_id = o.stripe_payment_id and e.kind in ('sale', 'unmatched_payment'))
     order by o.created_at limit ${limit}::integer`;
  return rows.map((r) => ({ orderId: r.order_id, paymentId: r.stripe_payment_id, eventId: r.event_id }));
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
