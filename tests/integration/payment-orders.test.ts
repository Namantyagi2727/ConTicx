// The order row in Postgres: saving a payment id and closing the order
// exclude each other, and the app's login can't get around the functions.

import { randomUUID } from "node:crypto";
import postgres from "postgres";
import { afterAll, describe, expect, it } from "vitest";
import {
  claimInstallation,
  closePaymentOrder,
  nextPaymentTry,
  openPaymentOrder,
  readPaymentOrder,
  savePaymentId,
} from "@/lib/payment-orders";
import { adminDb } from "../helpers/database";
import { makeOrder } from "../helpers/orders";
import { TEST_DATABASE_URL } from "../setup/constants";

const paymentId = () => `pi_${randomUUID().replace(/-/g, "")}`;

describe("save a payment id or close the order, never both", () => {
  it("lets exactly one win, 300 times at the same moment", async () => {
    const wins = { saved: 0, closed: 0 };
    for (let round = 0; round < 30; round++) {
      await Promise.all(
        Array.from({ length: 10 }, async (_, i) => {
          const order = makeOrder();
          await openPaymentOrder(order);
          const id = paymentId();
          // Alternate which request leaves first, so both sides get to win.
          const save = () => savePaymentId(order.id, id);
          const close = () => closePaymentOrder(order);
          const [saved, closed] =
            i % 2 === 0
              ? await Promise.all([save(), close()])
              : await Promise.all([close(), save()]).then(([c, s]) => [s, c] as const);

          const row = await readPaymentOrder(order.id);
          if (saved === "saved") {
            expect(closed).toBe("has_payment");
            expect(row).toMatchObject({ paymentId: id, closed: null });
            wins.saved++;
          } else {
            expect(saved).toBe("closed");
            expect(closed).toBe("closed");
            expect(row).toMatchObject({ paymentId: null, closed: "hold_expired" });
            wins.closed++;
          }
        })
      );
    }
    expect(wins.saved + wins.closed).toBe(300);
    // If one side never won, this would not have tested a race.
    expect(wins.saved).toBeGreaterThan(0);
    expect(wins.closed).toBeGreaterThan(0);
  });

  it("closes an order whose row was never written, and keeps it closed", async () => {
    const order = makeOrder();
    expect(await closePaymentOrder(order)).toBe("closed");
    expect(await openPaymentOrder(order)).toBe("closed");
    expect(await savePaymentId(order.id, paymentId())).toBe("closed");
  });

  it("keeps the first payment id and refuses another, or one used elsewhere", async () => {
    const [a, b] = [makeOrder(), makeOrder()];
    await openPaymentOrder(a);
    await openPaymentOrder(b);
    const id = paymentId();
    expect(await savePaymentId(a.id, id)).toBe("saved");
    expect(await savePaymentId(a.id, id)).toBe("same");
    expect(await savePaymentId(a.id, paymentId())).toBe("conflict");
    expect(await savePaymentId(b.id, id)).toBe("conflict");
    expect(await savePaymentId(randomUUID(), paymentId())).toBe("not_found");
  });

  it("answers conflict when the same order id comes back with another price", async () => {
    const order = makeOrder();
    expect(await openPaymentOrder(order)).toBe("open");
    expect(await openPaymentOrder(order)).toBe("open");
    expect(await openPaymentOrder({ ...order, amountCents: 1 })).toBe("conflict");
  });

  it("counts a try once however many requests saw the same error, then gives up", async () => {
    const order = makeOrder();
    await openPaymentOrder(order);
    await Promise.all([1, 1, 1, 1].map((from) => nextPaymentTry(order.id, from)));
    expect((await readPaymentOrder(order.id))?.createTry).toBe(2);
    await nextPaymentTry(order.id, 2);
    await nextPaymentTry(order.id, 3);
    expect(await readPaymentOrder(order.id)).toMatchObject({ createTry: 3, closed: "given_up" });
    expect(await savePaymentId(order.id, paymentId())).toBe("closed");
  });
});

describe("the database refuses on its own", () => {
  const app = postgres(TEST_DATABASE_URL, { max: 1, prepare: false, onnotice: () => {} });
  afterAll(() => app.end({ timeout: 5 }));

  it("gives the app's login no way to write a table directly", async () => {
    const order = makeOrder();
    await openPaymentOrder(order);
    await expect(app`update conticx.payment_order set amount_cents = 1`).rejects.toThrow(/permission denied/);
    await expect(app`delete from conticx.payment_order`).rejects.toThrow(/permission denied/);
    await expect(app`truncate conticx.payment_order`).rejects.toThrow(/permission denied/);
    await expect(app`insert into conticx.installation (redis_namespace, stripe_account_id) values ('x', 'y')`).rejects.toThrow(/permission denied/);
    await expect(app`drop table conticx.payment_order`).rejects.toThrow(/must be owner/);
  });

  it("refuses a closed order with a payment id even from the owner", async () => {
    const order = makeOrder();
    await openPaymentOrder(order);
    await savePaymentId(order.id, paymentId());
    await expect(
      adminDb()`update conticx.payment_order set closed_at = now(), close_reason = 'hold_expired'
                 where order_id = ${order.id}`
    ).rejects.toThrow(/closed_or_payable/);
  });
});

describe("one database, one Redis namespace, one Stripe account", () => {
  it("belongs to whoever booked first", async () => {
    const id = await claimInstallation("one:", "acct_1");
    expect(id).toBeTruthy();
    expect(await claimInstallation("one:", "acct_1")).toBe(id);
    expect(await claimInstallation("two:", "acct_1")).toBeNull();
    expect(await claimInstallation("one:", "acct_2")).toBeNull();
  });
});
