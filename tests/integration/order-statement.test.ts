// The one place to read an order: its numbers, and every problem it can name,
// each made to happen and then checked against the same order in good shape.

import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { POST as postRefund } from "@/app/api/orders/[id]/refund/route";
import { POST as webhook } from "@/app/api/webhooks/stripe/route";
import { readOrderStatement } from "@/lib/order-statement";
import { reserveAndCreateOrder } from "@/lib/store";
import type { Order } from "@/lib/types";
import { expectBooksMatchStripe } from "../helpers/books";
import { adminDb } from "../helpers/database";
import { failRedisCommand } from "../helpers/faults";
import { createOwnedOrder, guestRequest } from "../helpers/guest";
import { makeOrder } from "../helpers/orders";
import { makeTestRedis, snapshotRedis } from "../helpers/redis";
import { signedEvent, signedRefundEvent } from "../helpers/webhook";
import { getFake } from "../setup/integration";

const r = makeTestRedis();
const seatsLeft = async () => Number(await r.get("inventory:midnight-parade:VIP"));
const problems = async (orderId: string) => (await readOrderStatement(orderId))!.problems;
const paidNews = (paymentId: string) => webhook(signedEvent({ paymentId }));
const refundNews = (type: string, refundId: string, paymentId: string) =>
  webhook(signedRefundEvent(type, refundId, paymentId));

async function paidOrder(quantity: number) {
  const made = await createOwnedOrder(undefined, quantity);
  getFake().pay(made.paymentId);
  expect((await paidNews(made.paymentId)).status).toBe(200);
  expect(await problems(made.orderId)).toEqual([]);
  return made;
}

async function refund(orderId: string, cookie: string, tickets: number): Promise<string> {
  const res = await postRefund(
    guestRequest(`/api/orders/${orderId}/refund`, { method: "POST", cookie, body: { requestId: randomUUID(), tickets } }),
    { params: Promise.resolve({ id: orderId }) }
  );
  return (await res.json()).code;
}

async function dashboardRefund(paymentId: string, amount: number) {
  const made = getFake().dashboardRefund(paymentId, amount);
  expect((await refundNews("refund.created", made.id, paymentId)).status).toBe(200);
  return made;
}

// Runs `then` right after the app asked Stripe for a refund, answered or not.
function onceRefundIsAsked(then: () => void): () => void {
  const previous = globalThis.fetch;
  globalThis.fetch = (async (input: string, init?: RequestInit) => {
    const asked = String(input).endsWith("/v1/refunds") && init?.method === "POST";
    try {
      return await previous(input, init);
    } finally {
      if (asked) then();
    }
  }) as typeof fetch;
  return () => {
    globalThis.fetch = previous;
  };
}

// The money is booked, but Redis fails before the ticket or seats follow.
async function withoutTheTicketStep(work: () => Promise<unknown>): Promise<void> {
  const dispose = failRedisCommand((b) => b.includes("BAD_RETURNED"));
  try {
    await work();
  } finally {
    dispose();
  }
}

describe("an order's numbers", () => {
  it("are nothing for an order nobody knows", async () => {
    expect(await readOrderStatement(randomUUID())).toBeNull();
  });

  it("follow an order from its hold to the last returned ticket", async () => {
    const { orderId, paymentId, cookie } = await createOwnedOrder(undefined, 3);
    const none = { paidCents: 0, refundedCents: 0, feeCents: 0, balanceCents: 0, owedCents: 0, entries: 0 };
    expect(await readOrderStatement(orderId)).toEqual({
      orderId,
      eventId: "midnight-parade",
      tierName: "VIP",
      money: { priceCents: 33000, ...none },
      tickets: { bought: 0, valid: 0, returned: 0, refunding: 0 },
      seats: { held: 3, orderStatus: "pending" },
      problems: [],
    });

    getFake().pay(paymentId);
    await paidNews(paymentId);
    const paid = { priceCents: 33000, paidCents: 33000, refundedCents: 0, feeCents: 987, balanceCents: 32013, owedCents: 0, entries: 1 };
    expect(await readOrderStatement(orderId)).toMatchObject({
      money: paid,
      tickets: { bought: 3, valid: 3, returned: 0, refunding: 0 },
      seats: { held: 3, orderStatus: "succeeded" },
      problems: [],
    });

    await refund(orderId, cookie, 1);
    expect(await readOrderStatement(orderId)).toMatchObject({
      money: { ...paid, refundedCents: 11000, balanceCents: 21013, entries: 2 },
      tickets: { bought: 3, valid: 2, returned: 1, refunding: 0 },
      seats: { held: 2, orderStatus: "succeeded" },
      problems: [],
    });

    await refund(orderId, cookie, 2);
    expect(await readOrderStatement(orderId)).toMatchObject({
      money: { ...paid, refundedCents: 33000, balanceCents: -987, entries: 3 },
      tickets: { bought: 3, valid: 0, returned: 3, refunding: 0 },
      seats: { held: 0, orderStatus: "refunded" },
      problems: [],
    });
    await expectBooksMatchStripe();
  });

  it("hold no seat once an unpaid order has ended, and name no problem", async () => {
    const { orderId, paymentId } = await createOwnedOrder(undefined, 2);
    getFake().getPayment(paymentId)!.status = "canceled";
    await webhook(signedEvent({ paymentId, type: "payment_intent.canceled" }));
    expect(await readOrderStatement(orderId)).toMatchObject({
      tickets: { bought: 0, valid: 0 }, seats: { held: 0, orderStatus: "expired" }, problems: [],
    });
  });

  it("are there for an order only Redis knows, and for one only the books know", async () => {
    const order = makeOrder({ quantity: 2, amountCents: 22000 });
    await reserveAndCreateOrder(order, 10);
    expect(await readOrderStatement(order.id)).toMatchObject({
      eventId: "midnight-parade", money: { priceCents: 22000, entries: 0 }, seats: { held: 2 }, problems: [],
    });

    const orderId = randomUUID();
    getFake().seedPayment({ id: "pi_orphan", orderId, amount: 11000, status: "succeeded" });
    await paidNews("pi_orphan");
    expect(await readOrderStatement(orderId)).toMatchObject({
      eventId: null, money: { priceCents: null, paidCents: 0, owedCents: 11000, entries: 1 },
      tickets: { bought: 0, valid: 0 }, seats: { held: 0, orderStatus: null }, problems: ["owed_to_buyer"],
    });
  });

  it("are only read: nothing is written and Stripe isn't asked", async () => {
    const { orderId, cookie } = await paidOrder(2);
    await refund(orderId, cookie, 1);
    const calls = getFake().calls.length;
    const before = [await snapshotRedis(r), JSON.stringify(await adminDb()`select * from conticx.order_statement`)];
    await readOrderStatement(orderId);
    expect([await snapshotRedis(r), JSON.stringify(await adminDb()`select * from conticx.order_statement`)]).toEqual(before);
    expect(getFake().calls).toHaveLength(calls);
  });
});

describe("every problem it can name", () => {
  it("paid_without_ticket: the sale is booked, but Redis never made it a ticket", async () => {
    const { orderId, paymentId } = await createOwnedOrder();
    getFake().pay(paymentId);
    await withoutTheTicketStep(() => paidNews(paymentId));
    expect(await readOrderStatement(orderId)).toMatchObject({
      seats: { held: 1, orderStatus: "pending" }, problems: ["paid_without_ticket"],
    });
    await paidNews(paymentId);
    expect(await problems(orderId)).toEqual([]);
  });

  it("paid_without_ticket: Redis lost the order", async () => {
    const { orderId } = await paidOrder(1);
    await r.del(`order:${orderId}`);
    expect(await readOrderStatement(orderId)).toMatchObject({
      seats: { held: 0, orderStatus: null }, problems: ["paid_without_ticket"],
    });
  });

  it.each(["succeeded", "refunded"] as const)("ticket_without_sale: Redis says %s, the books know no payment", async (status) => {
    const { orderId, paymentId } = await createOwnedOrder();
    const order = (await r.get<Order>(`order:${orderId}`))!;
    await r.set(`order:${orderId}`, { ...order, status });
    expect(await problems(orderId)).toEqual(["ticket_without_sale"]);

    await r.set(`order:${orderId}`, order);
    getFake().pay(paymentId);
    await paidNews(paymentId);
    expect(await problems(orderId)).toEqual([]);
  });

  it("seats_behind_tickets: a ticket was returned, its seat isn't free yet", async () => {
    const { orderId, paymentId, cookie } = await paidOrder(2);
    const dispose = onceRefundIsAsked(() => failRedisCommand((b) => b.includes("BAD_RETURNED")));
    try {
      await refund(orderId, cookie, 1);
    } finally {
      dispose();
    }
    expect(await readOrderStatement(orderId)).toMatchObject({
      tickets: { valid: 1, returned: 1 }, seats: { held: 2 }, problems: ["seats_behind_tickets"],
    });
    expect(await seatsLeft()).toBe(8);
    await refundNews("charge.refunded", getFake().allRefunds()[0].id, paymentId);
    expect(await problems(orderId)).toEqual([]);
    expect(await seatsLeft()).toBe(9);
    await expectBooksMatchStripe();
  });

  it("ticket_without_money: all money went back, but a ticket is still valid", async () => {
    const { orderId, cookie } = await paidOrder(2);
    await refund(orderId, cookie, 1);
    expect(await problems(orderId)).toEqual([]);
    // Only a correction by hand gets here: that refund was really of both tickets.
    await adminDb()`select conticx.correct_entry(id, '{"refunds": 11000, "stripe_balance": -11000}'::jsonb, 'both')
      from conticx.entry where kind = 'refund'`;
    expect(await problems(orderId)).toEqual(["ticket_without_money", "money_and_tickets_differ"]);
  });

  it("money_and_tickets_differ: part of the money went back without a ticket", async () => {
    const { orderId, paymentId, cookie } = await paidOrder(2);
    await dashboardRefund(paymentId, 5000);
    expect(await problems(orderId)).toEqual(["money_and_tickets_differ"]);
    // Once all the money is back, and all tickets with it, it fits again.
    await dashboardRefund(paymentId, 17000);
    expect(await readOrderStatement(orderId)).toMatchObject({ tickets: { valid: 0, returned: 2 }, problems: [] });
    expect(await refund(orderId, cookie, 1)).toBe("too_many");
    await expectBooksMatchStripe();
  });

  it("refund_failed_later: the ticket is returned, the money came back to us", async () => {
    const { orderId, paymentId, cookie } = await paidOrder(2);
    await refund(orderId, cookie, 1);
    expect(await problems(orderId)).toEqual([]);
    const { id } = getFake().allRefunds()[0];
    getFake().failRefund(id);
    await refundNews("refund.failed", id, paymentId);
    expect(await readOrderStatement(orderId)).toMatchObject({
      money: { refundedCents: 0 }, tickets: { valid: 1, returned: 1 }, problems: ["refund_failed_later"],
    });
    await expectBooksMatchStripe();
  });

  it("a refund from the dashboard that fails later is a problem too: no ticket, and no money back", async () => {
    const { orderId, paymentId, cookie } = await paidOrder(2);
    // An earlier refused request makes the app look at the refunds each time.
    getFake().refundRefusal = "charge_disputed";
    expect(await refund(orderId, cookie, 1)).toBe("refund_refused");
    const made = await dashboardRefund(paymentId, 22000);
    expect(await problems(orderId)).toEqual([]);
    getFake().failRefund(made.id);
    await refundNews("refund.failed", made.id, paymentId);

    await expectBooksMatchStripe();
    const statement = (await readOrderStatement(orderId))!;
    expect(statement).toMatchObject({ money: { paidCents: 22000, refundedCents: 0 }, tickets: { valid: 0, returned: 2 } });
    expect(statement.problems).toEqual(["refund_failed_later"]);
  });

  it("refund_failed_later: named until the buyer gets that money another way, and only for exactly that much", async () => {
    const { orderId, paymentId, cookie } = await paidOrder(2);
    await refund(orderId, cookie, 1);
    const { id } = getFake().allRefunds()[0];
    getFake().failRefund(id);
    await refundNews("refund.failed", id, paymentId);
    await dashboardRefund(paymentId, 6000);
    expect(await problems(orderId)).toEqual(["refund_failed_later", "money_and_tickets_differ"]);
    await dashboardRefund(paymentId, 5000);
    expect(await problems(orderId)).toEqual([]);
    // The other ticket is still worth its own half.
    expect(await refund(orderId, cookie, 1)).toBe("refunded");
    expect(await readOrderStatement(orderId)).toMatchObject({
      money: { refundedCents: 22000 }, tickets: { valid: 0, returned: 2 }, problems: [],
    });
    await expectBooksMatchStripe();
  });

  it("refund_failed_later: the dashboard's refund of the rest fails after one of ours went through", async () => {
    const { orderId, paymentId, cookie } = await paidOrder(2);
    await refund(orderId, cookie, 1);
    const rest = await dashboardRefund(paymentId, 11000);
    expect(await problems(orderId)).toEqual([]);
    getFake().failRefund(rest.id);
    await refundNews("refund.failed", rest.id, paymentId);
    await expectBooksMatchStripe();
    // Two tickets returned, one paid back.
    const statement = (await readOrderStatement(orderId))!;
    expect(statement).toMatchObject({ money: { refundedCents: 11000 }, tickets: { valid: 0, returned: 2 } });
    expect(statement.problems).toContain("refund_failed_later");
  });

  it.each(["ours", "the dashboard's"])(
    "refund_failed_later: part from the dashboard, the rest from us, then %s fails",
    async (which) => {
      const { orderId, paymentId, cookie } = await paidOrder(2);
      const theirs = await dashboardRefund(paymentId, 10000);
      expect(await refund(orderId, cookie, 2)).toBe("refunded");
      expect(await readOrderStatement(orderId)).toMatchObject({
        money: { refundedCents: 22000 }, tickets: { valid: 0, returned: 2 }, problems: [],
      });
      const id = which === "ours" ? getFake().allRefunds()[1].id : theirs.id;
      getFake().failRefund(id);
      await refundNews("refund.failed", id, paymentId);
      expect(await problems(orderId)).toContain("refund_failed_later");
      // Given back once more, nothing is missing.
      await dashboardRefund(paymentId, which === "ours" ? 12000 : 10000);
      expect(await problems(orderId)).toEqual([]);
      await expectBooksMatchStripe();
    }
  );

  it("held_too_long: still unpaid more than an hour after the hold ended", async () => {
    const { orderId, paymentId } = await createOwnedOrder();
    const endHold = async (minutesAgo: number) => {
      const order = (await r.get<Order>(`order:${orderId}`))!;
      await r.set(`order:${orderId}`, { ...order, holdExpiresAt: Date.now() - minutesAgo * 60_000 });
    };
    await endHold(59);
    expect(await problems(orderId)).toEqual([]);
    await endHold(61);
    expect(await readOrderStatement(orderId)).toMatchObject({ seats: { held: 1 }, problems: ["held_too_long"] });
    getFake().pay(paymentId);
    await paidNews(paymentId);
    expect(await problems(orderId)).toEqual([]);
  });

  it.each<[string, Partial<Order>]>([
    ["price", { amountCents: 21999 }],
    ["owner", { ownerHash: "0".repeat(64) }],
    ["show", { eventId: "neon-nights" }],
    ["tier", { tierName: "GA" }],
    ["state: refunded, with tickets left", { status: "refunded" }],
  ])("stores_differ: Redis has another %s than Postgres", async (_, change) => {
    const { orderId } = await paidOrder(2);
    const order = (await r.get<Order>(`order:${orderId}`))!;
    await r.set(`order:${orderId}`, { ...order, ...change });
    expect(await problems(orderId)).toEqual(["stores_differ"]);
    await r.set(`order:${orderId}`, order);
    expect(await problems(orderId)).toEqual([]);
  });

  it("stores_differ: another number of tickets, and not refunded although all are returned", async () => {
    const { orderId, cookie } = await paidOrder(2);
    const change = async (to: Partial<Order>) => r.set(`order:${orderId}`, { ...(await r.get<Order>(`order:${orderId}`))!, ...to });
    await change({ quantity: 3 });
    expect(await problems(orderId)).toEqual(["stores_differ"]);
    await change({ quantity: 2 });
    await refund(orderId, cookie, 2);
    expect(await problems(orderId)).toEqual([]);
    await change({ status: "succeeded" });
    expect(await problems(orderId)).toEqual(["stores_differ"]);
  });

  it("stores_differ: also before it is paid", async () => {
    const { orderId } = await createOwnedOrder();
    await r.set(`order:${orderId}`, { ...(await r.get<Order>(`order:${orderId}`))!, amountCents: 1 });
    expect(await problems(orderId)).toEqual(["stores_differ"]);
  });

  it("money_and_tickets_differ: a ticket is returned in both stores, but nobody asked for it", async () => {
    const { orderId } = await paidOrder(2);
    await adminDb()`update conticx.payment_order set returned_tickets = 1 where order_id = ${orderId}`;
    await r.set(`order:${orderId}`, { ...(await r.get<Order>(`order:${orderId}`))!, ticketsReturned: 1 });
    expect(await problems(orderId)).toEqual(["money_and_tickets_differ"]);
  });

  it("refund_open_long: only after an hour, and only while it is open", async () => {
    const { orderId, paymentId, cookie } = await paidOrder(2);
    getFake().refundMode = "waiting";
    expect(await refund(orderId, cookie, 1)).toBe("processing");
    const makeOld = (minutes: number) =>
      adminDb()`update conticx.refund_request set created_at = now() - ${`${minutes} minutes`}::interval`;
    expect(await readOrderStatement(orderId)).toMatchObject({ tickets: { valid: 2, refunding: 1 }, problems: [] });
    await makeOld(59);
    expect(await problems(orderId)).toEqual([]);
    await makeOld(61);
    expect(await problems(orderId)).toEqual(["refund_open_long"]);

    const { id } = getFake().allRefunds()[0];
    getFake().settleRefund(id);
    await refundNews("refund.updated", id, paymentId);
    expect(await readOrderStatement(orderId)).toMatchObject({ tickets: { valid: 1, refunding: 0 }, problems: [] });
    await expectBooksMatchStripe();
  });

  it("owed_to_buyer: a second payment for a paid order, until it is given back", async () => {
    const { orderId } = await paidOrder(1);
    getFake().seedPayment({ id: "pi_second", orderId, amount: 11000, status: "succeeded" });
    await paidNews("pi_second");
    expect(await readOrderStatement(orderId)).toMatchObject({
      money: { paidCents: 11000, owedCents: 11000 }, tickets: { valid: 1 }, problems: ["owed_to_buyer"],
    });
    await dashboardRefund("pi_second", 11000);
    expect(await readOrderStatement(orderId)).toMatchObject({
      money: { paidCents: 11000, refundedCents: 0, owedCents: 0 }, tickets: { valid: 1, returned: 0 }, problems: [],
    });
    expect(await seatsLeft()).toBe(9);
    await expectBooksMatchStripe();
  });

  it("a refused refund is none", async () => {
    const { orderId, cookie } = await paidOrder(2);
    getFake().refundRefusal = "charge_disputed";
    expect(await refund(orderId, cookie, 1)).toBe("refund_refused");
    expect(await problems(orderId)).toEqual([]);
  });
});
