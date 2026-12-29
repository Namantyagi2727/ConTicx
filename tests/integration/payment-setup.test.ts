// Setting up a payment when things go wrong, through the real routes: Stripe
// answers with errors, a request stalls past the hold, money turns up for an
// order that can't take it, or Redis loses its data.

import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { POST as createOrder } from "@/app/api/orders/route";
import { POST as webhook } from "@/app/api/webhooks/stripe/route";
import { nextPaymentTry, openPaymentOrder, readPaymentOrder } from "@/lib/payment-orders";
import {
  getReconciliationFlag,
  getRemainingInventory,
  InventoryStateError,
  peekOrder,
  reserveAndCreateOrder,
} from "@/lib/store";
import type { Order } from "@/lib/types";
import { emptyTestDatabase } from "../helpers/database";
import { waitFor } from "../helpers/faults";
import { createOwnedOrder, newGuest, orderRequest } from "../helpers/guest";
import { makeOrder } from "../helpers/orders";
import { flushTestRedis, makeTestRedis } from "../helpers/redis";
import { signedEvent } from "../helpers/webhook";
import { getFake } from "../setup/integration";

const VIP = { eventId: "midnight-parade", tierName: "VIP", quantity: 1 };
const seatsLeft = async () => Number(await makeTestRedis().get("inventory:midnight-parade:VIP"));

async function book(cookie: string, attemptId: string) {
  const res = await createOrder(orderRequest(cookie, { ...VIP, attemptId }));
  return { status: res.status, body: await res.json() };
}

// Moves an order's hold into the past, as if ten minutes went by.
async function expireHold(orderId: string): Promise<void> {
  const redis = makeTestRedis();
  const order = (await redis.get<Order>(`order:${orderId}`))!;
  const past = Date.now() - 1000;
  await redis.set(`order:${orderId}`, JSON.stringify({ ...order, holdExpiresAt: past }));
  await redis.zadd("pending_holds", { score: past, member: orderId });
}

describe("Stripe answers 500 and saves it", () => {
  it("moves on to a new key and gets the buyer through", async () => {
    const fake = getFake();
    fake.createErrors = { count: 1, when: "before" };
    const cookie = await newGuest();
    const attempt = randomUUID();

    expect(await book(cookie, attempt)).toMatchObject({ status: 202, body: { code: "processing" } });
    const second = await book(cookie, attempt);
    expect(second).toMatchObject({ status: 200, body: { code: "ready" } });

    const keys = fake.createCalls().map((c) => c.idempotencyKey);
    expect(new Set(keys).size).toBe(2);
    expect(fake.allPayments()).toHaveLength(1);
    expect(await seatsLeft()).toBe(9);
  });

  it("uses the payment Stripe made despite the error, and makes no second one", async () => {
    const fake = getFake();
    fake.createErrors = { count: 1, when: "after" };
    const result = await book(await newGuest(), randomUUID());
    expect(result).toMatchObject({ status: 200, body: { code: "ready" } });
    expect(fake.allPayments()).toHaveLength(1);
    expect(fake.createCalls()).toHaveLength(1);
  });

  it("does not move on while it can't look the payment up", async () => {
    const fake = getFake();
    fake.createErrors = { count: 1, when: "after" };
    fake.listReturns500 = true;
    const cookie = await newGuest();
    const attempt = randomUUID();
    const first = await book(cookie, attempt);
    expect(first.status).toBe(202);
    expect((await readPaymentOrder(first.body.orderId))?.createTry).toBe(1);

    fake.listReturns500 = false;
    expect((await book(cookie, attempt)).body.code).toBe("ready");
    expect(fake.allPayments()).toHaveLength(1);
  });

  it("gives the order up after three tries, and frees its seat when the hold ends", async () => {
    const fake = getFake();
    fake.createErrors = { count: 99, when: "before" };
    const cookie = await newGuest();
    const attempt = randomUUID();
    await book(cookie, attempt);
    await book(cookie, attempt);
    const third = await book(cookie, attempt);
    expect(third).toMatchObject({ status: 409, body: { code: "attempt_given_up" } });

    // It stays given up, even when Stripe is well again.
    fake.createErrors.count = 0;
    expect((await book(cookie, attempt)).body.code).toBe("attempt_given_up");
    expect(fake.createCalls()).toHaveLength(3);

    expect(await seatsLeft()).toBe(9);
    await expireHold(third.body.orderId);
    expect(await getRemainingInventory("midnight-parade", "VIP", 10)).toBe(10);
    expect((await peekOrder(third.body.orderId))?.status).toBe("expired");
  });
});

describe("an order given up while its hold still runs", () => {
  it("hands out no secret when an earlier answer finally arrives", async () => {
    const fake = getFake();
    let arrived!: () => void;
    let letGo!: () => void;
    const reached = new Promise<void>((r) => (arrived = r));
    const released = new Promise<void>((r) => (letGo = r));
    fake.createGates.push({ arrived, response: released });
    const slow = book(await newGuest(), randomUUID());
    await reached;
    await waitFor(() => fake.allPayments().length === 1);
    const orderId = fake.allPayments()[0].metadata.order_id;
    for (const from of [1, 2, 3]) await nextPaymentTry(orderId, from);

    letGo();
    const late = await slow;
    expect(late).toMatchObject({ status: 409, body: { code: "attempt_given_up" } });
    expect(JSON.stringify(late.body)).not.toContain("_secret_");
    expect((await peekOrder(orderId))?.paymentId).toBeUndefined();
  });
});

describe("an expired order without a saved payment", () => {
  it("is freed, and a create request that wakes up later hands out nothing", async () => {
    const fake = getFake();
    let arrived!: () => void;
    let letGo!: () => void;
    const reached = new Promise<void>((r) => (arrived = r));
    const released = new Promise<void>((r) => (letGo = r));
    fake.createGates.push({ arrived, response: released });

    const slow = book(await newGuest(), randomUUID());
    await reached;
    await waitFor(() => fake.allPayments().length === 1);
    const orderId = fake.allPayments()[0].metadata.order_id;
    expect(await seatsLeft()).toBe(9);

    // The hold ends while Stripe's answer is still on its way.
    await expireHold(orderId);
    expect(await getRemainingInventory("midnight-parade", "VIP", 10)).toBe(10);

    letGo();
    const late = await slow;
    expect(late.status).toBe(409);
    expect(late.body.code).toBe("attempt_closed");
    expect(JSON.stringify(late.body)).not.toContain("_secret_");
    expect(await readPaymentOrder(orderId)).toMatchObject({ paymentId: null, closed: "hold_expired" });
    expect(await seatsLeft()).toBe(10);
  });

  it("keeps its seat while Postgres can't be asked", async () => {
    const fake = getFake();
    fake.createErrors = { count: 1, when: "before" };
    const { body } = await book(await newGuest(), randomUUID());
    await expireHold(body.orderId);

    const url = process.env.DATABASE_URL;
    const { closeDb } = await import("@/lib/db");
    await closeDb();
    process.env.DATABASE_URL = "postgres://conticx_app_test:wrong@127.0.0.1:1/conticx_test";
    try {
      expect(await getRemainingInventory("midnight-parade", "VIP", 10)).toBe(9);
      expect((await peekOrder(body.orderId))?.status).toBe("pending");
    } finally {
      await closeDb();
      process.env.DATABASE_URL = url;
    }
    expect(await getRemainingInventory("midnight-parade", "VIP", 10)).toBe(10);
  });

  it("recovers a payment id that was saved but not copied to Redis", async () => {
    const { orderId, paymentId } = await createOwnedOrder();
    const redis = makeTestRedis();
    const order = (await redis.get<Order>(`order:${orderId}`))!;
    delete order.paymentId;
    await redis.set(`order:${orderId}`, JSON.stringify(order));
    getFake().pay(paymentId);

    await expireHold(orderId);
    expect(await getRemainingInventory("midnight-parade", "VIP", 10)).toBe(9);
    expect(await peekOrder(orderId)).toMatchObject({ status: "succeeded", paymentId });
  });
});

describe("money for an order that can't take it", () => {
  it("is flagged for a person when the order was closed", async () => {
    const fake = getFake();
    fake.createErrors = { count: 1, when: "before" };
    const { body } = await book(await newGuest(), randomUUID());
    await expireHold(body.orderId);
    await getRemainingInventory("midnight-parade", "VIP", 10);

    const order = (await peekOrder(body.orderId))!;
    fake.seedPayment({ id: "pi_late", orderId: order.id, amount: order.amountCents, status: "succeeded" });
    const res = await webhook(signedEvent({ paymentId: "pi_late" }));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ handled: false, reason: "unmatched_money" });
    expect((await getReconciliationFlag(order.id))?.reason).toBe("money_without_order_order_hold_expired");
    // Nobody gets a ticket from it, and the seat stays free.
    expect((await peekOrder(order.id))?.status).toBe("expired");
    expect(await seatsLeft()).toBe(10);
  });

  it("is flagged when a second payment for the same order is paid", async () => {
    const { orderId } = await createOwnedOrder();
    getFake().seedPayment({ id: "pi_second", orderId, amount: 11000, status: "succeeded" });
    const res = await webhook(signedEvent({ paymentId: "pi_second" }));
    expect(await res.json()).toMatchObject({ reason: "unmatched_money" });
    expect((await getReconciliationFlag(orderId))?.reason).toBe("money_without_order_payment_order_mismatch");
    expect((await peekOrder(orderId))?.status).toBe("pending");
  });
});

describe("Redis lost its data", () => {
  // One buyer finds no seat counter. Before they can ask Postgres whether the
  // show is new, another one starts the counter and writes their order. (The
  // Redis client asks for its answers in base64, hence the second spelling.)
  async function whileAnotherBuysFirst<T>(act: () => Promise<T>): Promise<T> {
    const real = globalThis.fetch;
    let overtaken = false;
    globalThis.fetch = (async (input: string, init?: RequestInit) => {
      const res = await real(input, init);
      if (!overtaken && /UNSEEDED|VU5TRUVERUQ/.test(await res.clone().text())) {
        overtaken = true;
        const first = makeOrder();
        expect(await reserveAndCreateOrder(first, 10)).toBe("created");
        expect(await openPaymentOrder(first)).toBe("open");
      }
      return res;
    }) as typeof fetch;
    try {
      return await act();
    } finally {
      globalThis.fetch = real;
      expect(overtaken).toBe(true);
    }
  }

  it("is not what a new show looks like when two first buyers come at once", async () => {
    expect(await whileAnotherBuysFirst(() => reserveAndCreateOrder(makeOrder(), 10))).toBe("created");
    expect(await seatsLeft()).toBe(8);
    await flushTestRedis();
    await emptyTestDatabase();
    expect(await whileAnotherBuysFirst(() => getRemainingInventory("midnight-parade", "VIP", 10))).toBe(9);
  });

  it("turns nobody away: twenty first buyers of a new show, twenty times", async () => {
    for (let round = 0; round < 20; round++) {
      await Promise.all([flushTestRedis(), emptyTestDatabase()]);
      const results = await Promise.all(
        Array.from({ length: 20 }, async () => {
          const order = makeOrder();
          const result = await reserveAndCreateOrder(order, 1000);
          if (result === "created") await openPaymentOrder(order);
          return result;
        })
      );
      expect(new Set(results)).toEqual(new Set(["created"]));
    }
  });

  it("stops booking instead of selling every seat again", async () => {
    await createOwnedOrder();
    await flushTestRedis();

    await expect(getRemainingInventory("midnight-parade", "VIP", 10)).rejects.toBeInstanceOf(InventoryStateError);
    const res = await book(await newGuest(), randomUUID());
    expect(res).toMatchObject({ status: 503, body: { code: "inventory_unavailable" } });
    // A tier nobody ever booked still starts normally.
    expect(await getRemainingInventory("midnight-parade", "GA", 50)).toBe(50);
  });
});

describe("settings that belong to another installation", () => {
  it("takes no booking with another Stripe account", async () => {
    await createOwnedOrder();
    const { forgetInstallation } = await import("@/lib/installation");
    forgetInstallation();
    getFake().accountId = "acct_other";
    const res = await book(await newGuest(), randomUUID());
    expect(res).toMatchObject({ status: 503, body: { code: "payments_unavailable" } });
    expect(await seatsLeft()).toBe(9);
  });

  it("takes no booking with a new database under used Redis data", async () => {
    await createOwnedOrder();
    const { forgetInstallation } = await import("@/lib/installation");
    forgetInstallation();
    await emptyTestDatabase();
    const res = await book(await newGuest(), randomUUID());
    expect(res).toMatchObject({ status: 503, body: { code: "payments_unavailable" } });
    expect(await seatsLeft()).toBe(9);
  });
});

describe("a paid order that isn't settled here yet", () => {
  it("is never called expired after its hold ran out", async () => {
    const fake = getFake();
    const cookie = await newGuest();
    const attempt = randomUUID();
    const { body } = await book(cookie, attempt);
    fake.pay(fake.allPayments()[0].id);
    await expireHold(body.orderId);
    fake.getReturns500 = true;
    const again = await book(cookie, attempt);
    expect(again).toMatchObject({ status: 409, body: { code: "attempt_closed", orderStatus: "pending" } });
  });
});
