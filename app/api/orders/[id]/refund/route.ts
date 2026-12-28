import { bookingUnavailable, paymentsUnavailableResponse } from "@/lib/app-mode";
import { checkRequestOrigin } from "@/lib/app-origin";
import { installationMatches } from "@/lib/installation";
import { refundOptions, refundRequests } from "@/lib/ledger";
import { runLogged, type RequestLog } from "@/lib/log";
import {
  isValidAttemptId,
  jsonNoStore,
  readSmallJson,
  loadOwnedOrder,
  orderNotFound,
  originRejected,
  sessionRequired,
} from "@/lib/order-access";
import { readOrderStatement } from "@/lib/order-statement";
import { limitRefund, limitStatusCheck, rateLimitedResponse } from "@/lib/rate-limit";
import { needsPerson, refundTickets, showStarted, type RefundOutcome } from "@/lib/refunds";
import type { Order } from "@/lib/types";

// Returning tickets, for the order's own guest only.
//
// GET   what can be returned and what each choice gives back. Reads only.
// POST  { requestId, tickets, amountCents }: returns that many tickets.
//       amountCents is what the buyer was shown and confirmed. The browser
//       makes one requestId per decision; sending it again never refunds twice.
//         200 refunded         the money is on its way back, tickets returned
//         202 processing       unsure or under way; repeat the same requestId
//         409 refund_refused | too_many | not_paid | amount_changed |
//             too_late | request_conflict | needs_person
//                              nothing more happens by itself
export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

export async function GET(request: Request, { params }: Params) {
  return runLogged("refund.read", request, async (log) => {
    const unavailable = bookingUnavailable();
    if (unavailable) return unavailable;
    const lookup = await loadOwnedOrder(request, (await params).id);
    if (lookup.kind === "no_session") return sessionRequired();
    if (lookup.kind === "not_found") return orderNotFound();
    log.set({ orderId: lookup.order.id });
    const limited = await limitStatusCheck(lookup.order.ownerHash ?? "");
    if (!limited.ok) return rateLimitedResponse(limited);
    return jsonNoStore(await refundView(lookup.order));
  });
}

export async function POST(request: Request, { params }: Params) {
  return runLogged("refund.create", request, async (log) => handle(request, (await params).id, log));
}

const STATUS: Record<Exclude<RefundOutcome, "not_found">, number> = {
  refunded: 200,
  processing: 202,
  refund_refused: 409,
  too_many: 409,
  not_paid: 409,
  amount_changed: 409,
  too_late: 409,
  request_conflict: 409,
  needs_person: 409,
};

async function handle(request: Request, id: string, log: RequestLog): Promise<Response> {
  const unavailable = bookingUnavailable();
  if (unavailable) return unavailable;
  const origin = checkRequestOrigin(request);
  if (!origin.ok) return originRejected(origin);
  const lookup = await loadOwnedOrder(request, id);
  if (lookup.kind === "no_session") return sessionRequired();
  if (lookup.kind === "not_found") return orderNotFound();
  const { order } = lookup;
  log.set({ orderId: order.id });

  const body = await readSmallJson(request);
  const requestId = body?.requestId;
  const tickets = body?.tickets;
  const amountCents = body?.amountCents ?? null;
  if (
    !isValidAttemptId(requestId) ||
    typeof tickets !== "number" ||
    !Number.isInteger(tickets) ||
    (amountCents !== null && !Number.isSafeInteger(amountCents))
  ) {
    return jsonNoStore({ code: "invalid_request", error: "Missing or invalid refund request" }, 400);
  }
  if (tickets < 1 || tickets > order.quantity) {
    return jsonNoStore({ code: "too_many", ...(await refundView(order)) }, 409);
  }

  const limited = await limitRefund(request, order.ownerHash ?? "");
  if (!limited.ok) {
    log.set({ reason: `rate_limited_${limited.bucket}` });
    return rateLimitedResponse(limited);
  }
  // Another account's key would refund, or fail to find, someone else's money.
  if (!(await installationMatches())) return paymentsUnavailableResponse();

  const outcome = await refundTickets(order, requestId, tickets, amountCents as number | null);
  log.set({ outcome });
  if (outcome === "not_found") return orderNotFound();
  return jsonNoStore(
    {
      code: outcome,
      ...(outcome === "processing" ? { retryAfterMs: 2000 } : {}),
      ...(await refundView(order)),
    },
    STATUS[outcome]
  );
}

async function refundView(order: Order) {
  const [statement, options, requests] = await Promise.all([
    readOrderStatement(order.id),
    refundOptions(order.id),
    refundRequests(order.id),
  ]);
  const paidHere = order.status === "succeeded" || order.status === "refunded";
  return {
    orderId: order.id,
    tickets: statement?.tickets ?? { bought: 0, valid: 0, returned: 0, refunding: 0 },
    paidCents: statement?.money.paidCents ?? 0,
    refundedCents: statement?.money.refundedCents ?? 0,
    options: paidHere && !showStarted(order) ? options : [],
    requests: requests.map((r) => ({
      id: r.id,
      tickets: r.tickets,
      amountCents: r.amountCents,
      status: needsPerson(r) ? "needs_person" : r.status,
    })),
  };
}
