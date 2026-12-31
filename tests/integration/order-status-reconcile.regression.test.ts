import { describe, expect, it } from "vitest";
import { GET as orderStatus } from "@/app/api/orders/[id]/status/route";
import { forgetInstallation } from "@/lib/installation";
import { getReconciliationFlag, updateOrderStatus } from "@/lib/store";
import type { Order } from "@/lib/types";
import { getFake } from "../setup/integration";
import { bookedMovements } from "../helpers/books";
import { makeTestRedis, snapshotRedis } from "../helpers/redis";
import { createOwnedOrder, guestRequest } from "../helpers/guest";

// The buyer's status refresh follows the same binding and outcome rules as
// Stripe's messages and hold expiry. The payment id comes from the stored,
// owned order, never from the browser. A finished order is still compared with
// Stripe: its state and seat stay put and a contradiction is recorded. Who may
// call this is covered in guest-authorization.regression.test.ts.

const INV_KEY = "inventory:midnight-parade:VIP";
const r = makeTestRedis();

function poll(orderId: string, cookie: string) {
  return orderStatus(guestRequest(`/api/orders/${orderId}/status`, { cookie }), {
    params: Promise.resolve({ id: orderId }),
  });
}

async function statusOf(orderId: string): Promise<string> {
  return (await r.get<Order>(`order:${orderId}`))!.status;
}

async function counter(): Promise<number> {
  return Number(await r.get<number>(INV_KEY));
}

function paymentReads(): string[] {
  return getFake()
    .calls.filter((c) => c.method === "GET" && c.path.startsWith("/v1/payment_intents/"))
    .map((c) => c.path);
}

describe("[regression] order status refresh uses the shared reconciliation policy", () => {
  it("keeps the seat after a declined card, and shows paid once another card works", async () => {
    const { orderId, paymentId, cookie } = await createOwnedOrder();
    const before = await counter();
    getFake().pay(paymentId, "declined");

    const res = await poll(orderId, cookie);

    expect(res.status).toBe(200);
    expect((await res.json()).status).toBe("pending"); // the order, not the payment
    expect(await statusOf(orderId)).toBe("pending");
    expect(await counter()).toBe(before);
    expect(await getReconciliationFlag(orderId)).toBeNull(); // normal, nothing for a person

    getFake().pay(paymentId);
    expect((await (await poll(orderId, cookie)).json()).status).toBe("succeeded");
    expect(await counter()).toBe(before);
  });

  it("marks a verified, bound success paid without releasing", async () => {
    const { orderId, paymentId, cookie } = await createOwnedOrder();
    const before = await counter();
    getFake().pay(paymentId);

    const res = await poll(orderId, cookie);

    expect((await res.json()).status).toBe("succeeded");
    expect(await statusOf(orderId)).toBe("succeeded");
    expect(await counter()).toBe(before);
  });

  it("releases a confirmed cancellation exactly once under repeated and simultaneous polling", async () => {
    const { orderId, paymentId, cookie } = await createOwnedOrder();
    const before = await counter();
    getFake().getPayment(paymentId)!.status = "canceled";

    const res = await poll(orderId, cookie);
    expect((await res.json()).status).toBe("expired");
    await Promise.all([poll(orderId, cookie), poll(orderId, cookie)]);

    expect(await statusOf(orderId)).toBe("expired");
    expect(await counter()).toBe(before + 1);
    expect(await getReconciliationFlag(orderId)).toBeNull();
  });

  it("reads only the order's own payment: a rogue payment naming the order binds nothing", async () => {
    const { orderId, paymentId, cookie } = await createOwnedOrder();
    const before = await counter();
    getFake().seedPayment({ id: "pi_rogue", orderId, amount: 11000, status: "succeeded" });
    const reads0 = paymentReads().length;

    const res = await poll(orderId, cookie);

    expect(res.status).toBe(200);
    expect(paymentReads().slice(reads0)).toEqual([`/v1/payment_intents/${paymentId}`]);
    expect(await statusOf(orderId)).toBe("pending");
    expect(await counter()).toBe(before);
  });

  it("applies the amount binding check: mismatched money gives no ticket and is flagged", async () => {
    const { orderId, paymentId, cookie } = await createOwnedOrder();
    const before = await counter();
    getFake().pay(paymentId).amount = 1;

    const res = await poll(orderId, cookie);

    expect((await res.json()).status).toBe("pending");
    expect(await statusOf(orderId)).toBe("pending");
    expect(await counter()).toBe(before);
    expect((await getReconciliationFlag(orderId))?.reason).toBe("money_without_order_amount_mismatch");
  });

  it("records, rather than overwrites, a success conflicting with an owned terminal order", async () => {
    const { orderId, paymentId, cookie } = await createOwnedOrder();
    await updateOrderStatus(orderId, "expired"); // already released locally
    const afterRelease = await counter();
    getFake().pay(paymentId); // late, authoritative
    const reads0 = paymentReads();

    const res = await poll(orderId, cookie);

    // Stripe WAS asked, with the order's own payment id ...
    expect(paymentReads().slice(reads0.length)).toEqual([`/v1/payment_intents/${paymentId}`]);
    // ... but the terminal state and inventory are untouched (no ticket) ...
    expect((await res.json()).status).toBe("expired");
    expect(await statusOf(orderId)).toBe("expired");
    expect(await counter()).toBe(afterRelease);
    // ... and the conflict is recorded through the shared policy.
    expect((await getReconciliationFlag(orderId))?.reason).toBe("conflict_succeeded_over_expired");
    expect(await r.zscore("reconcile_needed", orderId)).not.toBeNull();
  });

  it("re-polling a settled owned order keeps it settled without a second effect", async () => {
    const { orderId, paymentId, cookie } = await createOwnedOrder();
    getFake().pay(paymentId);
    await poll(orderId, cookie);
    const afterPaid = await counter();

    await poll(orderId, cookie);

    expect(await statusOf(orderId)).toBe("succeeded");
    expect(await counter()).toBe(afterPaid);
    expect(await getReconciliationFlag(orderId)).toBeNull();
  });

  it("never puts a malformed stored payment id into a Stripe path", async () => {
    const { orderId, cookie } = await createOwnedOrder();
    const stored = (await r.get<Order>(`order:${orderId}`))!;
    stored.paymentId = "../refunds?x=1";
    await r.set(`order:${orderId}`, stored);
    const calls = getFake().calls.length;

    const res = await poll(orderId, cookie);

    expect(res.status).toBe(200);
    expect((await res.json()).status).toBe("pending");
    expect(getFake().calls.length).toBe(calls);
  });

  it("returns the stored view and does nothing when the database belongs to another account", async () => {
    const { orderId, paymentId, cookie } = await createOwnedOrder();
    getFake().pay(paymentId);
    forgetInstallation();
    getFake().accountId = "acct_other";
    const before = await snapshotRedis(r);
    const reads = paymentReads().length;

    const res = await poll(orderId, cookie);

    expect(res.status).toBe(200);
    expect((await res.json()).status).toBe("pending");
    expect(paymentReads()).toHaveLength(reads);
    expect(await bookedMovements()).toEqual([]);
    expect(await snapshotRedis(r)).toBe(before);

    getFake().accountId = "acct_fake";
    expect((await (await poll(orderId, cookie)).json()).status).toBe("succeeded");
  });

  it("returns the stored view, without provider detail, when Stripe fails", async () => {
    // Canceled at Stripe, so a guess would free the seat.
    const { orderId, paymentId, cookie } = await createOwnedOrder();
    const before = await counter();
    getFake().getPayment(paymentId)!.status = "canceled";
    getFake().getReturns500 = true;

    const res = await poll(orderId, cookie);
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.status).toBe("pending");
    expect(await counter()).toBe(before);
    expect(Object.keys(body).sort()).toEqual(
      [
        "amountCents",
        "createdAt",
        "currency",
        "eventDate",
        "eventId",
        "feeCents",
        "holdExpiresAt",
        "id",
        "quantity",
        "status",
        "ticketsReturned",
        "tierName",
        "unitPriceCents",
      ].sort()
    );
  });
});
