import { describe, expect, it } from "vitest";
import { applyPaidOrder, reserveAndCreateOrder } from "@/lib/store";
import type { Order } from "@/lib/types";
import { makeOrder } from "../helpers/orders";
import { makeTestRedis } from "../helpers/redis";

// Returning tickets frees their seats exactly once, however many calls arrive
// together or are repeated. This is about our seats only, not about the refund
// at Stripe.

const EVENT_ID = "midnight-parade";
const TIER = "VIP";
const INV_KEY = `inventory:${EVENT_ID}:${TIER}`;
const CAPACITY = 10;
const r = makeTestRedis();
const seats = async () => (await r.get<number>(INV_KEY))!;
const stored = async (id: string) => (await r.get<Order>(`order:${id}`))!;

async function seedPaidOrder(quantity = 1): Promise<Order> {
  const order = makeOrder({ quantity });
  expect(await reserveAndCreateOrder(order, CAPACITY)).toBe("created");
  expect(await applyPaidOrder(order, 0)).toBe("applied");
  return order;
}

describe("concurrent refunds release a seat exactly once", () => {
  it("applies one release under a concurrent double refund", async () => {
    const order = await seedPaidOrder();
    const before = await seats(); // 9 after one reserve

    const both = await Promise.all([applyPaidOrder(order, 1), applyPaidOrder(order, 1)]);

    // Exactly one call returned the ticket; the other was a no-op.
    expect(both.sort()).toEqual(["applied", "noop"]);
    expect(await seats()).toBe(before + 1); // released once, not twice
    expect(await stored(order.id)).toMatchObject({ status: "refunded", ticketsReturned: 1 });
    expect(await r.zscore("pending_holds", order.id)).toBeNull();
  });

  it("does not release again when the same refund is retried after a lost response", async () => {
    const order = await seedPaidOrder();
    const before = await seats();

    expect(await applyPaidOrder(order, 1)).toBe("applied");
    expect(await seats()).toBe(before + 1);
    // The caller never saw the response and retries the same operation.
    expect(await applyPaidOrder(order, 1)).toBe("noop");
    expect(await seats()).toBe(before + 1); // retry added nothing
  });

  it("frees only the difference when parts arrive together or in the wrong order", async () => {
    const order = await seedPaidOrder(4);
    expect(await seats()).toBe(6);

    await Promise.all([applyPaidOrder(order, 1), applyPaidOrder(order, 3), applyPaidOrder(order, 2)]);
    expect(await seats()).toBe(9);
    expect(await stored(order.id)).toMatchObject({ status: "succeeded", ticketsReturned: 3 });

    // Late news about an earlier state takes nothing back.
    expect(await applyPaidOrder(order, 0)).toBe("noop");
    expect(await applyPaidOrder(order, 1)).toBe("noop");
    expect(await seats()).toBe(9);
    expect((await stored(order.id)).ticketsReturned).toBe(3);

    expect(await applyPaidOrder(order, 4)).toBe("applied");
    expect(await seats()).toBe(10);
    expect((await stored(order.id)).status).toBe("refunded");
  });

  it("changes nothing for more tickets than were bought, or an order that ended unpaid", async () => {
    const order = await seedPaidOrder(2);
    expect(await applyPaidOrder(order, 3)).toBe("error");
    expect(await applyPaidOrder(order, -1)).toBe("error");
    await r.set(`order:${order.id}`, { ...(await stored(order.id)), status: "expired" });
    expect(await applyPaidOrder(order, 2)).toBe("conflict");
    expect(await seats()).toBe(8);
    expect(await stored(order.id)).toMatchObject({ status: "expired", ticketsReturned: 0 });
  });
});
