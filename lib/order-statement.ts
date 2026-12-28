// The one place to read an order whole: its money from the books, its tickets
// from Postgres, and the seats Redis holds for it, with a list of what doesn't
// fit together. It only reads.

import { db } from "./db";
import { peekOrder } from "./store";
import type { OrderStatus } from "./types";

export type StatementProblem =
  | "paid_without_ticket" // the sale is booked, Redis has no paid order
  | "ticket_without_sale" // Redis has a paid order, no sale is booked
  | "seats_behind_tickets" // returned tickets and freed seats differ
  | "ticket_without_money" // valid tickets although all money went back
  | "money_and_tickets_differ" // what went back isn't what was returned
  | "refund_failed_later" // the ticket is returned, its money came back to us
  | "refund_open_long" // a refund not settled after an hour
  | "owed_to_buyer" // money we hold that no order can take
  | "held_too_long"; // still unpaid an hour after its hold ran out, seats taken

export interface OrderStatement {
  orderId: string;
  eventId: string | null;
  tierName: string | null;
  money: {
    priceCents: number | null; // what the order costs
    paidCents: number;
    refundedCents: number;
    feeCents: number; // Stripe's
    balanceCents: number; // what this order left in our Stripe balance
    owedCents: number;
    entries: number;
  };
  tickets: { bought: number; valid: number; returned: number; refunding: number };
  seats: { held: number; orderStatus: OrderStatus | null }; // null: Redis doesn't know it
  problems: StatementProblem[];
}

const LONG_OPEN_MS = 60 * 60 * 1000;

export async function readOrderStatement(orderId: string): Promise<OrderStatement | null> {
  const [rows, order] = await Promise.all([
    db()`select event_id, tier_name, quantity, amount_cents::text as amount_cents, sold,
                paid_cents::text as paid_cents, refunded_cents::text as refunded_cents,
                fee_cents::text as fee_cents, balance_cents::text as balance_cents,
                owed_cents::text as owed_cents, done_cents::text as done_cents,
                failed_cents::text as failed_cents, entries,
                valid_tickets, returned_tickets, open_tickets, failed_later,
                floor(extract(epoch from oldest_open) * 1000)::text as oldest_open_ms
           from conticx.order_statement where order_id = ${orderId}::uuid`,
    peekOrder(orderId),
  ]);
  const row = rows[0];
  if (!row && !order) return null;

  const cents = (value: unknown) => Number(value ?? 0);
  const sold: boolean = row?.sold ?? false;
  const valid: number = row?.valid_tickets ?? 0;
  const returned: number = row?.returned_tickets ?? 0;
  const paid = cents(row?.paid_cents);
  const refunded = cents(row?.refunded_cents);
  const owed = cents(row?.owed_cents);

  const status = order?.status ?? null;
  const hasTicket = status === "succeeded" || status === "refunded";
  const freed = order?.ticketsReturned ?? 0;
  const held = !order ? 0 : hasTicket ? order.quantity - freed : status === "pending" ? order.quantity : 0;

  const problems: StatementProblem[] = [];
  if (sold && !hasTicket) problems.push("paid_without_ticket");
  if (!sold && hasTicket) problems.push("ticket_without_sale");
  if (sold && hasTicket && freed !== returned) problems.push("seats_behind_tickets");
  if (sold && valid > 0 && refunded >= paid) problems.push("ticket_without_money");
  // What the buyer should have back: the whole price once no ticket is left,
  // otherwise what our own requests gave for the returned ones.
  const done = cents(row?.done_cents);
  const due = valid === 0 ? paid : done + cents(row?.failed_cents);
  if (sold && refunded !== due) {
    const cameBack = (row?.failed_later ?? 0) > 0;
    if (cameBack && refunded < due) problems.push("refund_failed_later");
    if (!cameBack || refunded !== done) problems.push("money_and_tickets_differ");
  }
  if (row?.oldest_open_ms && Date.now() - Number(row.oldest_open_ms) > LONG_OPEN_MS) {
    problems.push("refund_open_long");
  }
  if (owed !== 0) problems.push("owed_to_buyer");
  if (order && status === "pending" && Date.now() - order.holdExpiresAt > LONG_OPEN_MS) {
    problems.push("held_too_long");
  }

  return {
    orderId,
    eventId: row?.event_id ?? order?.eventId ?? null,
    tierName: row?.tier_name ?? order?.tierName ?? null,
    money: {
      priceCents: row?.amount_cents ? Number(row.amount_cents) : (order?.amountCents ?? null),
      paidCents: paid,
      refundedCents: refunded,
      feeCents: cents(row?.fee_cents),
      balanceCents: cents(row?.balance_cents),
      owedCents: owed,
      entries: row?.entries ?? 0,
    },
    tickets: {
      bought: sold ? (row?.quantity ?? 0) : 0,
      valid,
      returned,
      refunding: row?.open_tickets ?? 0,
    },
    seats: { held, orderStatus: status },
    problems,
  };
}
