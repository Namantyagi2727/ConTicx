import { describe, expect, it } from "vitest";
import {
  getRemainingInventory,
  InventoryStateError,
  reserveAndCreateOrder,
  transitionOrder,
} from "@/lib/store";
import { openPaymentOrder } from "@/lib/payment-orders";
import type { Order } from "@/lib/types";
import { makeOrder } from "../helpers/orders";
import { makeTestRedis } from "../helpers/redis";

// A missing seat counter means either a new tier or lost data. The init record
// next to it, and the orders Postgres knows, tell the two apart. Lost data is
// refused everywhere and never starts again at "full".

const EVENT_ID = "midnight-parade";
const TIER = "VIP";
const INV_KEY = `inventory:${EVENT_ID}:${TIER}`;
const INIT_KEY = `inventory_init:${EVENT_ID}:${TIER}`;
const CAPACITY = 10;

describe("inventory initialization vs lost counter", () => {
  it("a genuinely new tier seeds the counter and a persistent init record", async () => {
    const r = makeTestRedis();
    expect(await r.exists(INV_KEY)).toBe(0);
    expect(await r.exists(INIT_KEY)).toBe(0);

    expect(await getRemainingInventory(EVENT_ID, TIER, CAPACITY)).toBe(CAPACITY);

    expect(await r.get<number>(INV_KEY)).toBe(CAPACITY);
    expect(await r.exists(INIT_KEY)).toBe(1); // evidence the tier was initialized
  });

  it("refuses to reset availability when only the counter is lost", async () => {
    const r = makeTestRedis();
    const order = makeOrder({ quantity: 1 });
    expect(await reserveAndCreateOrder(order, CAPACITY)).toBe("created");
    expect(await r.exists(INIT_KEY)).toBe(1);
    expect(await r.get<number>(INV_KEY)).toBe(CAPACITY - 1);

    // Delete ONLY the counter; init record + order + hold remain.
    await r.del(INV_KEY);
    expect(await r.exists(INV_KEY)).toBe(0);
    expect(await r.exists(INIT_KEY)).toBe(1);

    // 1. Availability read must not silently reseed to full.
    await expect(getRemainingInventory(EVENT_ID, TIER, CAPACITY)).rejects.toBeInstanceOf(
      InventoryStateError
    );
    expect(await r.exists(INV_KEY)).toBe(0); // not recreated

    // 2. A new reservation must refuse without recreating the counter.
    const another = makeOrder({ quantity: 1 });
    expect(await reserveAndCreateOrder(another, CAPACITY)).toBe("lost");
    expect(await r.exists(INV_KEY)).toBe(0);
    expect(await r.get(`order:${another.id}`)).toBeNull();

    // 3. A release transition for the existing order must refuse, not
    //    fabricate a counter from incomplete accounting.
    expect(await transitionOrder(order.id, "pending", "failed", true)).toBe("error");
    expect(await r.exists(INV_KEY)).toBe(0);
    expect((await r.get<Order>(`order:${order.id}`))!.status).toBe("pending"); // unchanged
  });

  it("refuses a reservation when Redis is empty but Postgres knows an order for the tier", async () => {
    const r = makeTestRedis();
    await openPaymentOrder(makeOrder());

    expect(await reserveAndCreateOrder(makeOrder(), CAPACITY)).toBe("lost");
    expect(await r.keys("*")).toEqual([]);
  });
});
