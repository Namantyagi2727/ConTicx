import { randomUUID } from "crypto";
import { errorKind, logEvent, runLogged, type RequestLog } from "@/lib/log";
import { bookingUnavailable, paymentsUnavailableResponse } from "@/lib/app-mode";
import { getEvent } from "@/lib/events";
import {
  GUEST_ORDER_LIST_LIMIT,
  HOLD_DURATION_MS,
  MAX_QUANTITY_PER_ORDER,
  SERVICE_FEE_RATE,
} from "@/lib/constants";
import {
  getRemainingInventory,
  InventoryStateError,
  listGuestOrders,
  peekBookingAttempt,
  peekOrder,
  recordDemandSignal,
  reserveBookingAttempt,
} from "@/lib/store";
import { ensureOrderPayment } from "@/lib/booking";
import { ticketsBeingRefunded } from "@/lib/ledger";
import { installationMatches } from "@/lib/installation";
import { checkRequestOrigin } from "@/lib/app-origin";
import { authenticateGuest, ownsOrder } from "@/lib/guest-session";
import { limitNewBooking, rateLimitedResponse } from "@/lib/rate-limit";
import {
  isValidAttemptId,
  jsonNoStore,
  originRejected,
  readSmallJson,
  sessionRequired,
  toOrderView,
} from "@/lib/order-access";
import type { Order } from "@/lib/types";

export const dynamic = "force-dynamic";

function soldOutMessage(remaining: number, tierName: string): string {
  if (remaining <= 0) return `${tierName} is sold out.`;
  return `Only ${remaining} ${tierName} ${remaining === 1 ? "ticket is" : "tickets are"} left.`;
}

// Lists the current guest's own orders, newest first (My Tickets). Reads only
// this guest's order index — no hold expiry, no provider call — and re-checks
// ownership on every order before returning its allow-listed fields.
export async function GET(request: Request) {
  return runLogged("order.list", request, () => listOrders(request));
}

async function listOrders(request: Request): Promise<Response> {
  const unavailable = bookingUnavailable();
  if (unavailable) return unavailable;
  const guest = await authenticateGuest(request);
  if (!guest) return sessionRequired();
  const orders = await listGuestOrders(guest.ownerHash, GUEST_ORDER_LIST_LIMIT);
  const own = orders.filter((o) => ownsOrder(o, guest.ownerHash));
  // The list still opens without Postgres, only without this detail.
  const refunding = await ticketsBeingRefunded(own.map((o) => o.id)).catch((err) => {
    logEvent("warn", "order.list_without_refunds", { errorKind: errorKind(err) });
    return new Map<string, number>();
  });
  return jsonNoStore({
    orders: own.map((o) => ({ ...toOrderView(o), ticketsRefunding: refunding.get(o.id) ?? 0 })),
  });
}

// Books a checkout attempt: reserves inventory with a 10-minute hold AND
// persists the order, then makes sure the order's provider payment exists.
// The charged amount is always computed here — tier price × quantity, plus
// a flat SERVICE_FEE_RATE service fee on that subtotal — the client only
// ever sends eventId, tierName, quantity, and its booking attemptId.
//
// The request must come from the trusted origin and already carry a valid
// guest session (POST /api/guest-session); the order is bound to that guest
// inside the atomic reservation, and this route never issues a cookie.
//
// Idempotent per booking attempt (Phase 1B.5): the same guest submitting
// the same attemptId with the same tickets gets the SAME order back — same
// hold expiry, pricing, and payment — however many times it retries, and
// concurrent submissions reserve once. Response contract (all no-store):
//   200 { code: "ready", clientSecret, ... }      booking + payment ready
//   202 { code: "processing", retryAfterMs, ... } payment still being set
//        up or its outcome is uncertain; retry the SAME attempt
//   409 { code: "attempt_conflict" }              attempt reused with
//        different tickets; nothing changed
//   409 { code: "attempt_closed", orderStatus }   the attempt's order is
//        paid, failed, or its hold lapsed ("pending": lapsed, not settled
//        yet, may have been paid); never re-booked
//   409 { code: "attempt_given_up" }              Stripe answered with errors
//        three times; nothing was charged and nothing can be
//   502 { code: "payment_setup_failed", held: true } provider refused this
//        create request; the hold is KEPT (a refusal does not prove no
//        payment exists) and flagged; retrying the same attempt is allowed
//   400/503 { code, error }                       invalid request, sold
//        out, or inventory/service unavailable
export async function POST(request: Request) {
  return runLogged("booking.create", request, (log) => handleBooking(request, log));
}

async function handleBooking(request: Request, log: RequestLog): Promise<Response> {
  const unavailable = bookingUnavailable();
  if (unavailable) return unavailable;
  const origin = checkRequestOrigin(request);
  if (!origin.ok) return originRejected(origin);
  const guest = await authenticateGuest(request);
  if (!guest) return sessionRequired();

  const body = await readSmallJson(request);
  const eventId = typeof body?.eventId === "string" ? body.eventId : "";
  const tierName = body?.tierName;
  const quantity = Number(body?.quantity);
  const attemptId = body?.attemptId;

  if (!isValidAttemptId(attemptId)) {
    return jsonNoStore({ code: "invalid_request", error: "Missing or invalid booking attempt" }, 400);
  }

  const event = getEvent(eventId);
  if (!event) {
    return jsonNoStore({ code: "invalid_request", error: "Unknown event" }, 400);
  }

  const tier = event.tiers.find((t) => t.name === tierName);
  if (!tier) {
    return jsonNoStore({ code: "invalid_request", error: "Unknown ticket tier" }, 400);
  }

  if (!Number.isInteger(quantity) || quantity < 1 || quantity > MAX_QUANTITY_PER_ORDER) {
    return jsonNoStore(
      { code: "invalid_request", error: `Quantity must be between 1 and ${MAX_QUANTITY_PER_ORDER}` },
      400
    );
  }

  // This database must belong to this Redis namespace and Stripe account, or
  // two sets of books would mix. Retries too: a server restarted with another
  // account's key must not create the payment there.
  let matches: boolean;
  try {
    matches = await installationMatches();
  } catch (err) {
    log.set({ reason: "installation_check_failed", errorKind: errorKind(err) });
    return paymentsUnavailableResponse();
  }
  if (!matches) {
    log.set({ reason: "installation_mismatch" });
    return paymentsUnavailableResponse();
  }

  // Friendly pre-check for a nice error message in the common case — the
  // atomic reserve below is what actually prevents overselling under real
  // concurrency. Skipped when this attempt is already bound to an order: a
  // retry must reach its own reservation even if the tier has since sold
  // out (those seats are already its). If inventory state can't be
  // established safely (e.g. a lost counter), refuse rather than guess.
  const alreadyBound = await peekBookingAttempt(guest.ownerHash, attemptId);
  if (!alreadyBound) {
    // Only a NEW booking attempt is charged against the demo's limits; a
    // retry of an existing attempt always resumes it.
    const limited = await limitNewBooking(request, guest.ownerHash);
    if (!limited.ok) {
      log.set({ reason: `rate_limited_${limited.bucket}` });
      return rateLimitedResponse(limited);
    }
    let remaining: number;
    try {
      remaining = await getRemainingInventory(event.id, tier.name, tier.totalInventory);
    } catch (err) {
      if (err instanceof InventoryStateError) {
        return jsonNoStore({ code: "inventory_unavailable", error: "Inventory temporarily unavailable" }, 503);
      }
      throw err;
    }
    if (quantity > remaining) {
      return jsonNoStore({ code: "sold_out", error: soldOutMessage(remaining, tier.name) }, 400);
    }
  }

  const subtotalCents = tier.priceCents * quantity;
  const feeCents = Math.round(subtotalCents * SERVICE_FEE_RATE);
  const now = Date.now();
  const candidate: Order = {
    id: randomUUID(),
    eventId: event.id,
    tierName: tier.name,
    quantity,
    unitPriceCents: tier.priceCents,
    feeCents,
    amountCents: subtotalCents + feeCents,
    currency: "USD",
    status: "pending",
    holdExpiresAt: now + HOLD_DURATION_MS,
    createdAt: now,
    ownerHash: guest.ownerHash,
    attemptId,
    // The catalogue's dates move with today; this order's date stays.
    eventDate: event.date,
  };

  // Atomic reserve + persist + attempt binding: either the seats are
  // reserved AND the order, its hold, its owner index entry, and its attempt
  // record are stored, or nothing is. An attempt already bound to an order
  // returns that order instead. "lost" means the counter for an initialized
  // tier is missing — refuse rather than reset to full.
  const reservation = await reserveBookingAttempt(candidate, tier.totalInventory);
  let order: Order;
  let replayed = false;
  switch (reservation.result) {
    case "created":
      order = candidate;
      // Counts toward the event page's demand signal; never blocks a booking.
      await recordDemandSignal(event.id).catch(() => {});
      break;
    case "attempt_exists": {
      const bound = reservation.boundOrderId ? await peekOrder(reservation.boundOrderId) : undefined;
      if (!bound || !ownsOrder(bound, guest.ownerHash)) {
        return jsonNoStore({ code: "error", error: "Could not load this booking" }, 500);
      }
      order = bound;
      replayed = true;
      break;
    }
    case "attempt_conflict":
      return jsonNoStore(
        {
          code: "attempt_conflict",
          error: "This booking was started with different tickets. Start a new booking to change them.",
        },
        409
      );
    case "sold_out": {
      // Lost a race with another buyer between the pre-check and here —
      // report the current count (guarding the re-read too).
      let nowRemaining = 0;
      try {
        nowRemaining = await getRemainingInventory(event.id, tier.name, tier.totalInventory);
      } catch (err) {
        if (!(err instanceof InventoryStateError)) throw err;
      }
      return jsonNoStore({ code: "sold_out", error: soldOutMessage(nowRemaining, tier.name) }, 400);
    }
    case "lost":
      return jsonNoStore({ code: "inventory_unavailable", error: "Inventory temporarily unavailable" }, 503);
    default:
      // exists / conflict (fresh UUID: not expected) / error
      return jsonNoStore({ code: "error", error: "Could not create order" }, 500);
  }

  log.set({ orderId: order.id, eventId: order.eventId, replayed });

  const summary = {
    orderId: order.id,
    holdExpiresAt: order.holdExpiresAt,
    feeCents: order.feeCents,
    amountCents: order.amountCents,
    eventDate: order.eventDate,
    replayed,
  };

  let outcome;
  try {
    outcome = await ensureOrderPayment(order);
  } catch (err) {
    // Infrastructure failure mid-way: the reservation stands and the attempt
    // stays bound, so a retry of the same attempt resumes it.
    log.set({ reason: "payment_setup_error", errorKind: errorKind(err) });
    return jsonNoStore({ code: "processing", retryAfterMs: 2000, ...summary }, 202);
  }

  switch (outcome.kind) {
    case "ready":
      // The widget needs the client secret; the provider payment id is not
      // returned — the browser navigates by the order id.
      return jsonNoStore({ code: "ready", clientSecret: outcome.clientSecret, ...summary });
    case "processing":
      log.set({ reason: outcome.reason });
      return jsonNoStore({ code: "processing", retryAfterMs: 2000, ...summary }, 202);
    case "closed": {
      // "pending" here means the hold ran out but Stripe's side isn't settled:
      // the buyer may have paid, so never call it expired.
      return jsonNoStore(
        { code: "attempt_closed", orderStatus: outcome.order.status, ...summary },
        409
      );
    }
    case "given_up":
      log.set({ reason: "payment_setup_given_up" });
      return jsonNoStore(
        {
          code: "attempt_given_up",
          error: "We could not set up payment for this booking. Nothing was charged. Please start a new booking.",
          ...summary,
        },
        409
      );
    case "refused":
      log.set({ reason: outcome.reason });
      return jsonNoStore(
        { code: "payment_setup_failed", held: true, error: "Could not set up payment", ...summary },
        502
      );
  }
}
