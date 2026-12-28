import { describe, expect, it } from "vitest";
import { POST as createOrder } from "@/app/api/orders/route";
import { getEvent } from "@/lib/events";
import { readPaymentOrder } from "@/lib/payment-orders";
import type { Order } from "@/lib/types";
import { getFake } from "../setup/integration";
import { makeTestRedis } from "../helpers/redis";
import { newGuest, orderRequest as guestOrderRequest } from "../helpers/guest";

// More orders at once than there are seats, and every successful order has its
// stored record, its own payment and its hold. Through the real route, store,
// Redis and Postgres and the stand-in for Stripe, checking RAW counters and
// stored records, never the clamped numbers a page shows.

const EVENT_ID = "midnight-parade";
const TIER = "VIP"; // 10 total — see lib/events.ts

// One guest places every order, which also covers one visitor owning many
// bookings.
function orderRequest(cookie: string, quantity: number): Request {
  return guestOrderRequest(cookie, { eventId: EVENT_ID, tierName: TIER, quantity });
}

describe("POST /api/orders under concurrency", () => {
  it("never oversells a tier and persists exactly the successful orders", async () => {
    const tier = getEvent(EVENT_ID)!.tiers.find((t) => t.name === TIER)!;
    const capacity = tier.totalInventory;
    const requestCount = capacity + 5; // 15 requests for 10 seats

    const guest = await newGuest();
    const responses = await Promise.all(
      Array.from({ length: requestCount }, () => createOrder(orderRequest(guest, 1)))
    );

    const statuses = responses.map((r) => r.status);
    const succeeded = statuses.filter((s) => s === 200).length;
    const rejected = statuses.filter((s) => s === 400).length;

    // Exactly `capacity` succeed; the rest are cleanly rejected.
    expect(succeeded).toBe(capacity);
    expect(rejected).toBe(requestCount - capacity);

    const r = makeTestRedis();

    // Raw counter sits exactly at zero — no oversell, no drift below 0.
    const remaining = await r.get<number>(`inventory:${EVENT_ID}:${TIER}`);
    expect(remaining).toBe(0);

    // One persisted order and one hold per success.
    const orderKeys = await r.keys("order:*");
    expect(orderKeys.length).toBe(capacity);
    expect(await r.zcard("pending_holds")).toBe(capacity);

    // Exactly one payment per success, each under its own repeat key
    // (reservations that lost the race never reach Stripe).
    const createCalls = getFake().createCalls();
    expect(createCalls.length).toBe(capacity);
    expect(new Set(createCalls.map((c) => c.idempotencyKey)).size).toBe(capacity);
    expect(getFake().allPayments()).toHaveLength(capacity);

    // Each successful response maps to a stored, pending order that has
    // a payment id and a matching hold entry.
    const bodies = await Promise.all(
      responses.filter((res) => res.status === 200).map((res) => res.json())
    );
    for (const body of bodies) {
      const order = await r.get<Order>(`order:${body.orderId}`);
      expect(order).not.toBeNull();
      expect(order!.status).toBe("pending");
      // Its own payment, for its own price, saved in Postgres as well.
      const payment = getFake().getPayment(order!.paymentId!)!;
      expect(payment.metadata.order_id).toBe(body.orderId);
      expect(payment.amount).toBe(order!.amountCents);
      expect(await readPaymentOrder(body.orderId)).toMatchObject({ paymentId: payment.id, closed: null });
      // The payment id stays on the server; the browser gets the order id
      // and that payment's secret only.
      expect(body.clientSecret).toBe(payment.client_secret);
      expect(body.paymentId).toBeUndefined();
      expect(order!.ownerHash).toMatch(/^[0-9a-f]{64}$/);
      const holdScore = await r.zscore("pending_holds", body.orderId);
      expect(holdScore).not.toBeNull();
    }
  });
});
