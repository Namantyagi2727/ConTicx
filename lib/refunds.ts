// Returning tickets. The buyer's request is written down and its money set
// aside in Postgres before Stripe hears about it, so two requests can never
// give back more than was paid. What Stripe answers doesn't settle anything:
// the list of refunds at Stripe does, through the same function that books
// everything else.

import {
  askForRefund,
  lateReturns,
  refundRequests,
  refuseRefund,
  stalledRefundRequests,
  type RefundRequest,
} from "./ledger";
import { listRefunds, sendRefund } from "./stripe";
import { peekOrder, reconcilePaymentById } from "./store";
import type { Order } from "./types";

// Stripe may forget a repeat key after 24 hours, and then the same request
// would be a second refund. Well before that, only a person may continue.
export const RESEND_LIMIT_MS = 20 * 60 * 60 * 1000;

export type RefundOutcome =
  | "refunded"
  | "processing"
  | "refund_refused"
  | "too_many"
  | "not_paid"
  | "amount_changed"
  | "too_late"
  | "request_conflict"
  | "needs_person"
  | "not_found";

export function needsPerson(request: RefundRequest, now = Date.now()): boolean {
  return (
    request.status === "failed_later" ||
    (request.status === "open" && now - request.createdAt > RESEND_LIMIT_MS)
  );
}

// `order` is the caller's own order (ownership checked). It must be paid in
// both stores: a refund before the ticket exists would free a seat twice.
// `confirmedCents` is the amount the buyer saw; if it would differ now, nothing
// happens.
export async function refundTickets(
  order: Order,
  requestId: string,
  tickets: number,
  confirmedCents: number | null = null
): Promise<RefundOutcome> {
  if (order.status !== "succeeded" && order.status !== "refunded") return "not_paid";
  if (!(await find(order.id, requestId))) {
    // A new request. Tickets can be returned until the show starts.
    if (showStarted(order)) return "too_late";
    // Look at Stripe first, so a refund made outside the app is counted before
    // we promise an amount. Without an answer nothing is written yet.
    const looked = order.paymentId ? await reconcilePaymentById(order.paymentId) : null;
    if (looked?.result !== "paid") return "processing";
  }
  const asked = await askForRefund(requestId, order.id, order.ownerHash ?? "", tickets, confirmedCents);
  switch (asked) {
    case "conflict":
      return "request_conflict";
    case "too_many":
    case "not_paid":
    case "amount_changed":
    case "not_found":
      return asked;
  }

  const request = await find(order.id, requestId);
  if (!request) return "processing";
  if (request.status === "open") await pursueRefund(request, asked === "ok");
  // Asked again after it was done: finish what may have stopped after the
  // books, which is freeing the seats.
  else if (request.status !== "refused") await reconcilePaymentById(request.paymentId);
  return outcomeOf((await find(order.id, requestId)) ?? request);
}

export function showStarted(order: Order, now = Date.now()): boolean {
  const start = Date.parse(order.eventDate);
  return Number.isFinite(start) && now >= start;
}

async function find(orderId: string, requestId: string): Promise<RefundRequest | undefined> {
  return (await refundRequests(orderId)).find((r) => r.id === requestId);
}

function outcomeOf(request: RefundRequest): RefundOutcome {
  if (needsPerson(request)) return "needs_person";
  if (request.status === "done") return "refunded";
  if (request.status === "refused") return "refund_refused";
  return "processing";
}

// Takes an open request as far as it goes now. Safe to repeat at any point.
// `isNew`: nothing was ever sent for it, so there is nothing to look up first.
export async function pursueRefund(request: RefundRequest, isNew = false): Promise<void> {
  if (!isNew) {
    const known = await listRefunds(request.paymentId);
    if (!known) return; // Stripe can't say, so nothing is sent.
    if (known.some((r) => r.requestId === request.id)) {
      await reconcilePaymentById(request.paymentId);
      return;
    }
    if (needsPerson(request)) return;
  }

  const sent = await sendRefund(request);
  if (sent.kind === "no") {
    // Refused. Only final if this request really isn't among the refunds: an
    // earlier try may have gone through and caused the refusal.
    const known = await listRefunds(request.paymentId);
    if (known && !known.some((r) => r.requestId === request.id)) await refuseRefund(request.id, sent.code);
  }
  await reconcilePaymentById(request.paymentId);
}

// Continues requests that stopped halfway, and frees seats of returned tickets
// that Redis doesn't know about yet. For the daily run, which comes
// with the daily check; until then nothing calls it on a schedule.
export async function finishOpenRefunds(
  limit = 50,
  deadline = Infinity
): Promise<{ looked: number; failed: number }> {
  const stalled = await stalledRefundRequests(limit);
  let failed = 0;
  for (const request of stalled) {
    if (Date.now() > deadline) break;
    try {
      await pursueRefund(request);
    } catch {
      failed++; // it stays open, the next run tries again
    }
  }
  let behind = 0;
  for (const { orderId, paymentId, returned } of await lateReturns(5000)) {
    if (Date.now() > deadline) break;
    try {
      const order = await peekOrder(orderId);
      if (!order || (order.ticketsReturned ?? 0) >= returned) continue;
      behind++;
      await reconcilePaymentById(paymentId);
    } catch {
      failed++;
    }
  }
  return { looked: stalled.length + behind, failed };
}

// Continues this order's own open requests, for the status page.
export async function finishOrderRefunds(orderId: string): Promise<Order | undefined> {
  for (const request of await refundRequests(orderId)) {
    if (request.status === "open" && Date.now() - request.createdAt > 60_000) await pursueRefund(request);
  }
  return peekOrder(orderId);
}
