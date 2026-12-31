import { connect, createServer, type AddressInfo, type Socket } from "node:net";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { POST as createOrderRoute } from "@/app/api/orders/route";
import { POST as webhook } from "@/app/api/webhooks/stripe/route";
import { HOLD_EXPIRY_BATCH_SIZE } from "@/lib/constants";
import { closeDb } from "@/lib/db";
import { forgetInstallation, installationMatches } from "@/lib/installation";
import { openPaymentOrder, readPaymentOrder, savePaymentId } from "@/lib/payment-orders";
import {
  attachPaymentId,
  flagForReconciliation,
  getOrder,
  getReconciliationFlag,
  reserveAndCreateOrder,
  resetExpiryBudgetWindow,
  updateOrderStatus,
} from "@/lib/store";
import type { Order } from "@/lib/types";
import { getFake } from "../setup/integration";
import { accountTotals, expectBooksMatchStripe } from "../helpers/books";
import { createOwnedOrder, newGuest, orderRequest } from "../helpers/guest";
import { beforeRedisCommandOnce, failRedisCommand, rejectRequests, waitFor } from "../helpers/faults";
import { makeOrder } from "../helpers/orders";
import { makeTestRedis, snapshotRedis } from "../helpers/redis";
import { signedEvent } from "../helpers/webhook";
import { TEST_DATABASE_URL } from "../setup/constants";

// What happens when a hold runs out. The payment is read at Stripe, canceled
// once if it is still open, and read again: only what Stripe then says decides,
// never the answer to the cancel. An unsure result keeps the seat. An order
// without a saved payment is closed in Postgres first, and only then is its
// seat freed.

const EVENT_ID = "midnight-parade";
const INV_KEY = `inventory:${EVENT_ID}:VIP`;
const r = makeTestRedis();

beforeEach(() => {
  // The time budget is shared within a window; start every test with a new one.
  resetExpiryBudgetWindow();
});

afterEach(() => {
  delete process.env.STRIPE_TIMEOUT_MS;
  delete process.env.HOLD_EXPIRY_PROVIDER_BUDGET_MS;
});

const createOrder = () => createOwnedOrder();

// Push an order's hold into the past and re-score its index entry so the
// next lazy-expiry pass selects it.
async function expireHold(orderId: string, ageMs = 60_000): Promise<void> {
  const order = (await r.get<Order>(`order:${orderId}`))!;
  const past = Date.now() - ageMs;
  order.holdExpiresAt = past;
  await r.set(`order:${orderId}`, order);
  await r.zadd("pending_holds", { score: past, member: orderId });
}

// Any store read runs one lazy-expiry pass.
async function runExpiryPass(): Promise<void> {
  await getOrder(`probe-${randomUUID()}`);
}

async function statusOf(orderId: string): Promise<string> {
  return (await r.get<Order>(`order:${orderId}`))!.status;
}

async function counter(key = INV_KEY): Promise<number> {
  return Number(await r.get<number>(key));
}

async function inIndex(orderId: string): Promise<boolean> {
  return (await r.zscore("pending_holds", orderId)) !== null;
}

async function inReconcileIndex(orderId: string): Promise<boolean> {
  return (await r.zscore("reconcile_needed", orderId)) !== null;
}

const cancelCalls = () => getFake().cancelCalls().length;
// Everything about payments; a server's first pass also reads the account once.
const paymentCalls = () => getFake().calls.filter((c) => c.path.startsWith("/v1/payment_intents")).length;
const accountCalls = () => getFake().calls.filter((c) => c.path === "/v1/account").length;
const flagOf = async (orderId: string) => (await getReconciliationFlag(orderId))?.reason;

function paymentReads(): number {
  return getFake().calls.filter((c) => c.method === "GET" && c.path.startsWith("/v1/payment_intents/")).length;
}

// An expired order without a payment, as plain Redis data: what is left when
// the booking stopped right after the reservation, before Postgres knew of it.
async function seedStrandedOrder(): Promise<string> {
  const order = makeOrder({ holdExpiresAt: Date.now() - 60_000 });
  await r.set(`order:${order.id}`, order);
  await r.zadd("pending_holds", { score: order.holdExpiresAt, member: order.id });
  await r.set(INV_KEY, 9);
  return order.id;
}

// The same through the real reservation, with its row in Postgres.
async function seedUnpaidExpiredOrder(): Promise<string> {
  const order = makeOrder({ holdExpiresAt: Date.now() - 60_000 });
  expect(await reserveAndCreateOrder(order, 10)).toBe("created");
  expect(await openPaymentOrder(order)).toBe("open");
  return order.id;
}

// Runs `hook` once, between Redis answering the read of this order and the app
// seeing the answer: the app then works with an outdated copy.
function afterOrderReadOnce(orderId: string, hook: () => Promise<void>): () => void {
  const previous = globalThis.fetch;
  let fired = false;
  globalThis.fetch = (async (input: string, init?: RequestInit) => {
    const res = await previous(input, init);
    const body = typeof init?.body === "string" ? init.body : "";
    if (!fired && body.includes(`"order:${orderId}"`) && /"get"/i.test(body)) {
      fired = true;
      await hook();
    }
    return res;
  }) as typeof fetch;
  return () => {
    globalThis.fetch = previous;
    expect(fired).toBe(true); // or the test did not test anything
  };
}

const isReconcileRecord = (b: string) => b.includes('"EVAL"') && b.includes("RECONCILE:");

// ---------------------------------------------------------------------------

describe("[regression] a cancellation response never decides the outcome", () => {
  it("cancel refused, then an authoritative 'succeeded': paid, and nothing released", async () => {
    const { orderId } = await createOrder();
    const afterReserve = await counter();
    getFake().cancelRefused = true;
    getFake().statusAfterRefusedCancel = "succeeded"; // the buyer paid at that moment
    await expireHold(orderId);

    await runExpiryPass();

    expect(cancelCalls()).toBe(1);
    expect(await statusOf(orderId)).toBe("succeeded"); // from the re-read, not the refusal
    expect(await counter()).toBe(afterReserve); // seat kept
  });

  it.each(["requires_payment_method", "requires_action", "processing"])(
    "cancel refused and the payment still '%s': seat kept, flagged, never paid",
    async (status) => {
      const { orderId, paymentId } = await createOrder();
      const afterReserve = await counter();
      getFake().getPayment(paymentId)!.status = status;
      getFake().cancelRefused = true;
      await expireHold(orderId);

      await runExpiryPass();

      expect(cancelCalls()).toBe(1);
      expect(await statusOf(orderId)).toBe("pending");
      expect(await counter()).toBe(afterReserve);
      expect((await getReconciliationFlag(orderId))?.reason).toBe("cancel_then_not_final");
      expect(await inIndex(orderId)).toBe(true); // tried again by a later pass
      expect(await inReconcileIndex(orderId)).toBe(true);

      // Later news about the payment still settles it.
      getFake().pay(paymentId);
      expect((await webhook(signedEvent({ paymentId }))).status).toBe(200);
      expect(await statusOf(orderId)).toBe("succeeded");
      expect(await counter()).toBe(afterReserve);
    }
  );

  it("cancel refused once: a later pass cancels it after all and frees the seat once", async () => {
    const { orderId } = await createOrder();
    const afterReserve = await counter();
    getFake().cancelRefused = true;
    await expireHold(orderId);
    const scoreBefore = Number(await r.zscore("pending_holds", orderId));
    await runExpiryPass();
    // Behind the other holds, so one that never settles can't starve them.
    expect(Number(await r.zscore("pending_holds", orderId))).toBeGreaterThan(scoreBefore);

    getFake().cancelRefused = false;
    await runExpiryPass();
    await runExpiryPass();

    expect(await statusOf(orderId)).toBe("expired");
    expect(await counter()).toBe(afterReserve + 1);
    expect(await inIndex(orderId)).toBe(false);
  });

  it("cancel refused because it already was canceled: the seat is released once", async () => {
    const { orderId } = await createOrder();
    const afterReserve = await counter();
    getFake().cancelRefused = true;
    getFake().statusAfterRefusedCancel = "canceled";
    await expireHold(orderId);

    await runExpiryPass();
    await runExpiryPass();

    expect(await statusOf(orderId)).toBe("expired");
    expect(await counter()).toBe(afterReserve + 1);
    expect(await inIndex(orderId)).toBe(false);
  });
});

describe("[regression] confirmed finality at Stripe releases exactly once", () => {
  it("a successful cancellation confirmed by the re-read releases the seat once", async () => {
    const { orderId, paymentId } = await createOrder();
    const afterReserve = await counter();
    await expireHold(orderId);

    await runExpiryPass();

    expect(cancelCalls()).toBe(1);
    expect(getFake().getPayment(paymentId)!.status).toBe("canceled"); // nobody can pay it any more
    expect(await statusOf(orderId)).toBe("expired");
    expect(await counter()).toBe(afterReserve + 1);
  });

  it("a declined card keeps the seat until the hold ends, then it is released once", async () => {
    const { orderId, paymentId } = await createOrder();
    const afterReserve = await counter();
    getFake().pay(paymentId, "declined");

    await runExpiryPass(); // the hold still runs
    expect(cancelCalls()).toBe(0);
    expect(await statusOf(orderId)).toBe("pending");
    expect(await counter()).toBe(afterReserve);

    await expireHold(orderId);
    await runExpiryPass();
    expect(await statusOf(orderId)).toBe("expired");
    expect(await counter()).toBe(afterReserve + 1);
  });

  it("a payment Stripe already reports as canceled is released without another cancel", async () => {
    const { orderId, paymentId } = await createOrder();
    const afterReserve = await counter();
    getFake().getPayment(paymentId)!.status = "canceled";
    await expireHold(orderId);

    await runExpiryPass();

    expect(cancelCalls()).toBe(0);
    expect(await statusOf(orderId)).toBe("expired");
    expect(await counter()).toBe(afterReserve + 1);
  });

  it("two expiry passes over the same hold release at most once (sequential and concurrent)", async () => {
    const { orderId } = await createOrder();
    const afterReserve = await counter();
    await expireHold(orderId);

    await Promise.all([runExpiryPass(), runExpiryPass()]);
    await runExpiryPass();

    expect(await statusOf(orderId)).toBe("expired");
    expect(await counter()).toBe(afterReserve + 1); // never +2
    expect(cancelCalls()).toBe(1);
  });
});

describe("[regression] inconclusive evidence retains the allocation", () => {
  it("canceled, but the re-read is inconclusive: retained and flagged", async () => {
    const { orderId } = await createOrder();
    const afterReserve = await counter();
    getFake().getFailsAfterCancel = true; // first read fine, re-read 500s
    await expireHold(orderId);

    await runExpiryPass();

    expect(cancelCalls()).toBe(1);
    expect(await statusOf(orderId)).toBe("pending");
    expect(await counter()).toBe(afterReserve);
    expect((await getReconciliationFlag(orderId))?.reason).toBe("cancel_issued_retrieve_inconclusive");
    expect(await inIndex(orderId)).toBe(true);

    // A later pass can confirm it once Stripe answers.
    getFake().getFailsAfterCancel = false;
    await runExpiryPass();
    expect(await counter()).toBe(afterReserve + 1);
  });

  it.each<[string, () => void]>([
    ["non-JSON", () => (getFake().getReturnsNonJson = true)],
    ["5xx", () => (getFake().getReturns500 = true)],
    ["timeout", () => {
      getFake().delayMs = 300;
      process.env.STRIPE_TIMEOUT_MS = "50";
    }],
  ])("a %s answer guesses no terminal outcome and makes no cancel", async (_, breakStripe) => {
    // Canceled at Stripe, so a guess would free the seat.
    const { orderId, paymentId } = await createOrder();
    const afterReserve = await counter();
    getFake().getPayment(paymentId)!.status = "canceled";
    await expireHold(orderId);
    breakStripe();

    await runExpiryPass();

    expect(cancelCalls()).toBe(0);
    expect(await statusOf(orderId)).toBe("pending");
    expect(await counter()).toBe(afterReserve);
    expect(await inIndex(orderId)).toBe(true); // retried next pass
  });

  it.each([
    ["succeeded", "money_without_order_amount_mismatch"],
    ["canceled", "amount_mismatch"],
    ["requires_payment_method", "amount_mismatch"],
  ])("a '%s' payment over another amount decides nothing; retained and flagged", async (status, reason) => {
    const { orderId, paymentId } = await createOrder();
    const afterReserve = await counter();
    Object.assign(getFake().getPayment(paymentId)!, { status, amount: 1 });
    await expireHold(orderId);

    await runExpiryPass();

    expect(cancelCalls()).toBe(0);
    expect(await statusOf(orderId)).toBe("pending");
    expect(await counter()).toBe(afterReserve);
    expect((await getReconciliationFlag(orderId))?.reason).toBe(reason);
    expect(await inIndex(orderId)).toBe(false);
    expect(await inReconcileIndex(orderId)).toBe(true);
  });

  it("a saved payment Stripe says it doesn't know frees nothing; retained and flagged", async () => {
    const { orderId } = await createOrder();
    const afterReserve = await counter();
    const stored = (await r.get<Order>(`order:${orderId}`))!;
    await r.set(`order:${orderId}`, { ...stored, paymentId: "pi_not_there" });
    await expireHold(orderId);

    await runExpiryPass();

    expect(await statusOf(orderId)).toBe("pending");
    expect(await counter()).toBe(afterReserve);
    expect((await getReconciliationFlag(orderId))?.reason).toBe("provider_unknown_payment");
    expect(await inReconcileIndex(orderId)).toBe(true);
  });
});

describe("[regression] an expired order without a saved payment", () => {
  it.each([
    ["Postgres never heard of", seedStrandedOrder],
    ["has an open row in Postgres", seedUnpaidExpiredOrder],
  ])("that %s is closed there and its seat freed once", async (_, seed) => {
    const orderId = await seed();
    const before = await counter();

    await Promise.all([runExpiryPass(), runExpiryPass()]);
    await runExpiryPass();

    expect(await readPaymentOrder(orderId)).toMatchObject({ paymentId: null, closed: "hold_expired" });
    expect(await statusOf(orderId)).toBe("expired");
    expect(await counter()).toBe(before + 1);
    expect(await inIndex(orderId)).toBe(false);
    expect(await getReconciliationFlag(orderId)).toBeNull(); // nothing left for a person
    expect(paymentCalls()).toBe(0);
    // Free for good: no payment can be saved for it now.
    expect(await savePaymentId(orderId, "pi_too_late")).toBe("closed");
  });

  it("does not act on a stale snapshot: a payment saved mid-expiry is kept and settled", async () => {
    // Expiry reads the order without a payment id. Before it acts on that, the
    // booking saves the id and the buyer pays.
    const orderId = await seedUnpaidExpiredOrder();
    const before = await counter();
    getFake().seedPayment({ id: "pi_saved_late", orderId, amount: 11000, status: "succeeded" });
    const dispose = afterOrderReadOnce(orderId, async () => {
      expect(await savePaymentId(orderId, "pi_saved_late")).toBe("saved");
      expect(await attachPaymentId(orderId, "pi_saved_late")).toBe("ok");
    });
    try {
      await runExpiryPass();
    } finally {
      dispose();
    }

    expect(await r.get(`order:${orderId}`)).toMatchObject({ paymentId: "pi_saved_late", status: "succeeded" });
    expect(await counter()).toBe(before);
    expect(await getReconciliationFlag(orderId)).toBeNull();
    expect((await readPaymentOrder(orderId))?.closed).toBeNull();
  });

  it("does not free the seat when Redis has a payment that Postgres doesn't, and books the money as owed", async () => {
    // Must not happen: the two stores disagree. It is not the payment Postgres
    // saved for this order, so it buys no ticket and goes to a person.
    const orderId = await seedUnpaidExpiredOrder();
    const before = await counter();
    getFake().seedPayment({ id: "pi_only_redis", orderId, amount: 11000, status: "succeeded" });
    const dispose = beforeRedisCommandOnce(
      (b) => b.includes('"EVAL"') && b.includes('"EXPIRED"'),
      async () => {
        // The Redis client is still sending its batch; without this turn the
        // hook's own command would join that batch and wait for itself.
        await new Promise((resolve) => setImmediate(resolve));
        expect(await attachPaymentId(orderId, "pi_only_redis")).toBe("ok");
      }
    );
    try {
      await runExpiryPass();
    } finally {
      dispose();
    }

    expect(await r.get(`order:${orderId}`)).toMatchObject({ paymentId: "pi_only_redis", status: "pending" });
    expect(await counter()).toBe(before);
    expect((await getReconciliationFlag(orderId))?.reason).toBe("closed_order_has_payment");
    expect(await inIndex(orderId)).toBe(true);

    await runExpiryPass();
    await runExpiryPass();
    expect(await statusOf(orderId)).toBe("pending");
    expect(await counter()).toBe(before); // still nothing freed
    expect(await accountTotals()).toMatchObject({ sales: 0, owed_to_buyers: -11000 });
    await expectBooksMatchStripe();
    expect(await flagOf(orderId)).toBe("money_without_order_not_this_orders_payment");
    expect(await inReconcileIndex(orderId)).toBe(true);
    expect(await inIndex(orderId)).toBe(false);
  });

  it("closed in Postgres but not freed in Redis: the next pass frees it, once", async () => {
    const orderId = await seedUnpaidExpiredOrder();
    const before = await counter();
    const dispose = failRedisCommand((b) => b.includes('"EVAL"'));
    try {
      await runExpiryPass();
    } finally {
      dispose();
    }
    expect((await readPaymentOrder(orderId))?.closed).toBe("hold_expired");
    expect(await statusOf(orderId)).toBe("pending");
    expect(await counter()).toBe(before);
    expect(await inIndex(orderId)).toBe(true);

    await runExpiryPass();
    await runExpiryPass();
    expect(await statusOf(orderId)).toBe("expired");
    expect(await counter()).toBe(before + 1);
  });

  it("is kept and flagged when the seat counter is gone, instead of inventing one", async () => {
    const orderId = await seedStrandedOrder();
    await r.del(INV_KEY);

    await runExpiryPass();

    expect(await statusOf(orderId)).toBe("pending");
    expect(await r.exists(INV_KEY)).toBe(0);
    expect((await getReconciliationFlag(orderId))?.reason).toBe("expiry_release_failed");
    expect(await inReconcileIndex(orderId)).toBe(true);
  });
});

describe("[regression] inconclusive cancellation outcomes are recorded", () => {
  it("a cancel timeout retains, flags, keeps the hold eligible, and a later pass resolves it", async () => {
    const { orderId, paymentId } = await createOrder();
    const afterReserve = await counter();
    getFake().cancelDelayMs = 4000; // Stripe still applies it
    // Long enough for the read before it, also on a busy machine.
    process.env.STRIPE_TIMEOUT_MS = "1000";
    await expireHold(orderId);

    await runExpiryPass();

    expect(cancelCalls()).toBe(1);
    expect(await statusOf(orderId)).toBe("pending");
    expect(await counter()).toBe(afterReserve);
    expect((await getReconciliationFlag(orderId))?.reason).toBe("cancel_outcome_unknown");
    expect(await inIndex(orderId)).toBe(true); // eligible for a lazy retry
    expect(await inReconcileIndex(orderId)).toBe(true); // and discoverable

    // The cancellation was in fact processed; the next pass reads that.
    await waitFor(() => getFake().getPayment(paymentId)!.status === "canceled");
    await runExpiryPass();

    expect(await statusOf(orderId)).toBe("expired");
    expect(await counter()).toBe(afterReserve + 1);
  });

  it("a cancel transport rejection retains and flags without guessing", async () => {
    const { orderId } = await createOrder();
    const afterReserve = await counter();
    await expireHold(orderId);
    const dispose = rejectRequests((url) => url.endsWith("/cancel"));
    try {
      await runExpiryPass();
    } finally {
      dispose();
    }

    expect(cancelCalls()).toBe(0); // never reached Stripe
    expect(await statusOf(orderId)).toBe("pending");
    expect(await counter()).toBe(afterReserve);
    expect((await getReconciliationFlag(orderId))?.reason).toBe("cancel_outcome_unknown");
    expect(await inIndex(orderId)).toBe(true);
  });

  it.each([408, 409, 425, 429, 500, 503])(
    "a cancel answered with %i is as unsure as no answer: kept, flagged, and freed by a later pass",
    async (status) => {
      const { orderId } = await createOrder();
      const afterReserve = await counter();
      await expireHold(orderId);
      const previous = globalThis.fetch;
      globalThis.fetch = ((input: string, init?: RequestInit) =>
        String(input).endsWith("/cancel")
          ? Promise.resolve(Response.json({ error: { type: "api_error", message: "injected" } }, { status }))
          : previous(input, init)) as typeof fetch;
      try {
        await runExpiryPass();
      } finally {
        globalThis.fetch = previous;
      }

      expect(await statusOf(orderId)).toBe("pending");
      expect(await counter()).toBe(afterReserve);
      expect(await flagOf(orderId)).toBe("cancel_outcome_unknown");
      expect(await inIndex(orderId)).toBe(true);
      expect(await inReconcileIndex(orderId)).toBe(true);

      await runExpiryPass();
      expect(await statusOf(orderId)).toBe("expired");
      expect(await counter()).toBe(afterReserve + 1);
    }
  );

  it("if recording the cancel-outcome flag fails, the hold stays in pending work, behind the others", async () => {
    const { orderId } = await createOrder();
    const afterReserve = await counter();
    await expireHold(orderId);
    const scoreBefore = Number(await r.zscore("pending_holds", orderId));
    const undoReject = rejectRequests((url) => url.endsWith("/cancel"));
    const undoFail = failRedisCommand(isReconcileRecord);
    try {
      await expect(runExpiryPass()).resolves.toBeUndefined(); // the read itself succeeds
    } finally {
      undoFail();
      undoReject();
    }

    expect(await statusOf(orderId)).toBe("pending");
    expect(await counter()).toBe(afterReserve);
    expect(await getReconciliationFlag(orderId)).toBeNull(); // not recorded...
    expect(await inReconcileIndex(orderId)).toBe(false);
    // ...so still pending work, only later in the queue.
    expect(Number(await r.zscore("pending_holds", orderId))).toBeGreaterThan(scoreBefore);
    await runExpiryPass();
    expect(await statusOf(orderId)).toBe("expired");
    expect(await counter()).toBe(afterReserve + 1);
  });

  it.each(["succeeded", "canceled"])(
    "if recording fails for a '%s' payment that doesn't fit the order, it is not dequeued",
    async (status) => {
      const { orderId, paymentId } = await createOrder();
      const afterReserve = await counter();
      Object.assign(getFake().getPayment(paymentId)!, { status, amount: 1 });
      await expireHold(orderId);
      const dispose = failRedisCommand(isReconcileRecord);
      try {
        await runExpiryPass();
      } finally {
        dispose();
      }

      expect(await statusOf(orderId)).toBe("pending");
      expect(await counter()).toBe(afterReserve);
      expect(await getReconciliationFlag(orderId)).toBeNull();
      expect(await inIndex(orderId)).toBe(true); // still discoverable as pending work
    }
  );
});

describe("an expired hold whose order is missing from Redis", () => {
  async function seedLostOrder(): Promise<string> {
    const orderId = randomUUID();
    await r.set(INV_KEY, 9);
    await r.zadd("pending_holds", { score: Date.now() - 60_000, member: orderId });
    return orderId;
  }

  it("is flagged before it leaves the queue, and no seat is freed on a guess", async () => {
    const orderId = await seedLostOrder();
    await runExpiryPass();
    expect(await flagOf(orderId)).toBe("order_missing");
    expect(await inReconcileIndex(orderId)).toBe(true);
    expect(await inIndex(orderId)).toBe(false);
    expect(await counter()).toBe(9);
  });

  it("stays in the queue when the flag can't be written", async () => {
    const orderId = await seedLostOrder();
    const dispose = failRedisCommand(isReconcileRecord);
    try {
      await runExpiryPass();
    } finally {
      dispose();
    }
    expect(await inIndex(orderId)).toBe(true);
    await runExpiryPass();
    expect(await flagOf(orderId)).toBe("order_missing");
  });

  it("is not confused with an order that is simply finished, which leaves without a flag", async () => {
    const { orderId } = await createOrder();
    await updateOrderStatus(orderId, "succeeded");
    await r.zadd("pending_holds", { score: Date.now() - 60_000, member: orderId });
    await runExpiryPass();
    expect(await inIndex(orderId)).toBe(false);
    expect(await flagOf(orderId)).toBeUndefined();
  });
});

describe("a flag about money is never replaced by a lesser one", () => {
  it("survives expiry flagging the same order, whether or not the hold leaves the queue", async () => {
    const MONEY = "money_without_order_payment_order_mismatch";
    const { orderId, paymentId } = await createOrder();
    getFake().seedPayment({ id: "pi_second", orderId, amount: 11000, status: "succeeded" });
    await webhook(signedEvent({ paymentId: "pi_second" }));
    expect(await flagOf(orderId)).toBe(MONEY);
    await expireHold(orderId);

    const dispose = rejectRequests((url) => url.endsWith("/cancel"));
    try {
      await runExpiryPass(); // would flag cancel_outcome_unknown
    } finally {
      dispose();
    }
    expect(await flagOf(orderId)).toBe(MONEY);
    expect(await inIndex(orderId)).toBe(true);

    getFake().getPayment(paymentId)!.amount = 1;
    await runExpiryPass(); // would flag amount_mismatch, and dequeues
    expect(await flagOf(orderId)).toBe(MONEY);
    expect(await inIndex(orderId)).toBe(false);
    expect(await inReconcileIndex(orderId)).toBe(true);
  });

  it("also keeps a payment that came after the order had ended", async () => {
    const { orderId, paymentId } = await createOrder();
    await updateOrderStatus(orderId, "expired");
    getFake().pay(paymentId);
    await webhook(signedEvent({ paymentId }));
    expect(await flagOf(orderId)).toBe("conflict_succeeded_over_expired");
    await flagForReconciliation(orderId, "cancel_outcome_unknown");
    expect(await flagOf(orderId)).toBe("conflict_succeeded_over_expired");
  });

  it("does replace a lesser flag when money turns up", async () => {
    const { orderId } = await createOrder();
    await flagForReconciliation(orderId, "cancel_outcome_unknown");
    getFake().seedPayment({ id: "pi_second", orderId, amount: 11000, status: "succeeded" });
    await webhook(signedEvent({ paymentId: "pi_second" }));
    expect(await flagOf(orderId)).toBe("money_without_order_payment_order_mismatch");
  });
});

describe("expiry touches no hold until the installation is confirmed", () => {
  // One hold with an open payment and one that never got one, seen by a server
  // that has just started.
  async function twoExpiredHolds(): Promise<string[]> {
    const paid = await createOrder();
    const order = makeOrder();
    expect(await reserveAndCreateOrder(order, 10)).toBe("created");
    expect(await openPaymentOrder(order)).toBe("open");
    await expireHold(paid.orderId);
    await expireHold(order.id);
    forgetInstallation();
    return [paid.orderId, order.id];
  }

  it.each<[string, () => void, () => void]>([
    ["belongs to another Stripe account", () => (getFake().accountId = "acct_other"), () => (getFake().accountId = "acct_fake")],
    ["can't be checked", () => (getFake().accountReturns500 = true), () => (getFake().accountReturns500 = false)],
  ])("does nothing when it %s, and works again afterwards", async (_, breakIt, repair) => {
    const ids = await twoExpiredHolds();
    const seats = await counter();
    const redisBefore = await snapshotRedis(r);
    const callsBefore = paymentCalls();
    breakIt();

    await expect(runExpiryPass()).resolves.toBeUndefined();

    expect(await snapshotRedis(r)).toBe(redisBefore);
    expect(paymentCalls()).toBe(callsBefore); // nothing canceled at a foreign account
    expect((await readPaymentOrder(ids[1]))?.closed).toBeNull();

    repair();
    await runExpiryPass();
    for (const id of ids) expect(await statusOf(id)).toBe("expired");
    expect(await counter()).toBe(seats + 2);
  });

  it("asks for the account once per server, not once per pass", async () => {
    await twoExpiredHolds();
    const before = accountCalls();
    await runExpiryPass();
    await expireHold((await createOrder()).orderId);
    await runExpiryPass();
    expect(accountCalls() - before).toBe(1);
  });
});

describe("[regression] webhook racing expiry", () => {
  it("expiry that finds the payment already succeeded marks paid and releases nothing", async () => {
    const { orderId, paymentId } = await createOrder();
    const afterReserve = await counter();
    getFake().pay(paymentId);
    await expireHold(orderId);

    await runExpiryPass();

    expect(cancelCalls()).toBe(0);
    expect(await statusOf(orderId)).toBe("succeeded");
    expect(await counter()).toBe(afterReserve);
  });

  it("a webhook success that lands first leaves expiry a no-op with consistent inventory", async () => {
    const { orderId, paymentId } = await createOrder();
    const afterReserve = await counter();
    getFake().pay(paymentId);
    await expireHold(orderId);

    expect((await webhook(signedEvent({ paymentId }))).status).toBe(200);
    await runExpiryPass();

    expect(await statusOf(orderId)).toBe("succeeded");
    expect(await counter()).toBe(afterReserve);
    expect(cancelCalls()).toBe(0);
    expect(await inIndex(orderId)).toBe(false);
  });

  it("a message about a canceled payment and expiry at the same moment free the seat once", async () => {
    const { orderId, paymentId } = await createOrder();
    const afterReserve = await counter();
    getFake().getPayment(paymentId)!.status = "canceled";
    await expireHold(orderId);

    await Promise.all([
      webhook(signedEvent({ paymentId, type: "payment_intent.canceled" })),
      runExpiryPass(),
      webhook(signedEvent({ paymentId, type: "payment_intent.canceled" })),
    ]);

    expect(await statusOf(orderId)).toBe("expired");
    expect(await counter()).toBe(afterReserve + 1);
  });
});

describe("[regression] lazy expiry work is bounded", () => {
  it(`processes at most ${HOLD_EXPIRY_BATCH_SIZE} expired holds per pass with a backlog`, async () => {
    const gaKey = `inventory:${EVENT_ID}:GA`;
    await r.set(gaKey, 10);
    const backlog = HOLD_EXPIRY_BATCH_SIZE + 2;
    const base = Date.now() - 60_000;
    for (let i = 0; i < backlog; i++) {
      const order = makeOrder({ tierName: "GA", holdExpiresAt: base + i });
      await r.set(`order:${order.id}`, order);
      await r.zadd("pending_holds", { score: base + i, member: order.id });
    }

    // None has a payment, so each one that is processed frees its seat.
    await runExpiryPass();
    expect(await r.zcard("pending_holds")).toBe(backlog - HOLD_EXPIRY_BATCH_SIZE);
    expect(await counter(gaKey)).toBe(10 + HOLD_EXPIRY_BATCH_SIZE);

    await runExpiryPass();
    expect(await r.zcard("pending_holds")).toBe(0);
    expect(await counter(gaKey)).toBe(10 + backlog);
  });

  it("each held order costs at most three calls to Stripe in a pass (read, cancel, re-read)", async () => {
    const { orderId } = await createOrder();
    getFake().getFailsAfterCancel = true; // forces the longest path
    await expireHold(orderId);
    const before = paymentCalls();

    await runExpiryPass();

    expect(paymentCalls() - before).toBe(3);
  });
});

describe("holds that can't be settled don't block the others", () => {
  it("a paid one the books refuse stays held, flagged and in the queue, and is settled once that is right", async () => {
    const { orderId, paymentId } = await createOrder();
    const held = await counter();
    getFake().pay(paymentId);
    const movement = getFake().allMovements()[0];
    movement.currency = "eur";
    await expireHold(orderId);
    await runExpiryPass();

    expect(cancelCalls()).toBe(0);
    expect(await statusOf(orderId)).toBe("pending");
    expect(await counter()).toBe(held);
    expect(await flagOf(orderId)).toBe("money_not_bookable");
    expect(await inIndex(orderId)).toBe(true);

    movement.currency = "usd";
    await runExpiryPass();
    expect(await statusOf(orderId)).toBe("succeeded");
    expect(await counter()).toBe(held);
    await expectBooksMatchStripe();
  });

  it(`${HOLD_EXPIRY_BATCH_SIZE} whose pass throws go behind an ordinary one that ended later`, async () => {
    const stuck: string[] = [];
    for (let i = 0; i < HOLD_EXPIRY_BATCH_SIZE; i++) {
      // Postgres refuses such an owner, so closing the order throws.
      const order = makeOrder({ ownerHash: "broken", holdExpiresAt: Date.now() - 120_000 + i });
      await r.set(`order:${order.id}`, order);
      await r.zadd("pending_holds", { score: order.holdExpiresAt, member: order.id });
      stuck.push(order.id);
    }
    const ordinary = await seedStrandedOrder();
    const before = await counter();

    await runExpiryPass(); // only the stuck ones fit in this pass
    expect(await statusOf(ordinary)).toBe("pending");
    await runExpiryPass();

    expect(await statusOf(ordinary)).toBe("expired");
    expect(await counter()).toBe(before + 1);
    for (const id of stuck) {
      expect(await statusOf(id)).toBe("pending"); // nothing guessed
      expect(await inIndex(id)).toBe(true);
    }
  });
});

describe("[regression] expiry time budget", () => {
  // Creates n orders FIRST (each creation runs its own expiry pass), then
  // pays each one at Stripe and expires every hold.
  async function expiredPaidOrders(n: number): Promise<string[]> {
    const created: { orderId: string; paymentId: string }[] = [];
    for (let i = 0; i < n; i++) created.push(await createOrder());
    for (const { orderId, paymentId } of created) {
      getFake().pay(paymentId);
      await expireHold(orderId);
    }
    return created.map((c) => c.orderId);
  }

  it("a slow Stripe exhausts the pass budget without starting the remaining work", async () => {
    const ids = await expiredPaidOrders(4);
    const before = await counter();
    getFake().delayMs = 200; // two calls per paid hold: the payment and its refunds
    process.env.HOLD_EXPIRY_PROVIDER_BUDGET_MS = "1000";
    const reads0 = paymentReads();

    const t0 = Date.now();
    await runExpiryPass();
    const elapsed = Date.now() - t0;

    // Two holds took 4 x 200 ms; 200 ms left is under the 250 ms minimum, so
    // the third read is never started.
    expect(paymentReads() - reads0).toBe(2);
    const statuses = await Promise.all(ids.map(statusOf));
    expect(statuses.filter((s) => s === "succeeded")).toHaveLength(2);
    const untouched = ids.filter((_, i) => statuses[i] === "pending");
    expect(untouched).toHaveLength(2);
    for (const id of untouched) {
      expect(await inIndex(id)).toBe(true); // left for a later pass
      expect(await getReconciliationFlag(id)).toBeNull(); // not misreported
    }
    expect(await counter()).toBe(before);
    expect(elapsed).toBeLessThan(1000 + 500);
  });

  it("caps each call's timeout at the remaining budget", async () => {
    const [orderId] = await expiredPaidOrders(1);
    getFake().delayMs = 3000; // far beyond the budget (the default limit is 10 s)
    process.env.HOLD_EXPIRY_PROVIDER_BUDGET_MS = "600";

    const t0 = Date.now();
    await runExpiryPass();
    const elapsed = Date.now() - t0;

    expect(elapsed).toBeLessThan(1500); // aborted near 600 ms
    expect(await statusOf(orderId)).toBe("pending");
    expect(await inIndex(orderId)).toBe(true); // kept for later
  });

  it("the account check of a server that has just started stays inside the budget too", async () => {
    const [orderId] = await expiredPaidOrders(1);
    forgetInstallation();
    getFake().delayMs = 3000;
    process.env.HOLD_EXPIRY_PROVIDER_BUDGET_MS = "600";

    const t0 = Date.now();
    await runExpiryPass();
    const elapsed = Date.now() - t0;

    expect(await statusOf(orderId)).toBe("pending");
    expect(await inIndex(orderId)).toBe(true);
    expect(elapsed).toBeLessThan(1500);
  });

  it("the several expiry passes of ONE request share one budget", async () => {
    const ids = await expiredPaidOrders(4);
    getFake().delayMs = 200; // two calls per paid hold
    process.env.HOLD_EXPIRY_PROVIDER_BUDGET_MS = "1000";
    const guest = await newGuest(); // no calls to Stripe
    const reads0 = paymentReads();

    // Order creation runs an expiry pass in the availability pre-check AND
    // another inside the reservation. Without a shared budget each pass would
    // spend a full budget (4 reads); shared, they make 2 in total. The booking
    // itself only creates a payment and reads none.
    const res = await createOrderRoute(orderRequest(guest));
    expect(res.status).toBe(200);
    expect(paymentReads() - reads0).toBe(2);

    // A later window (a later request) picks up the remaining holds.
    resetExpiryBudgetWindow();
    await runExpiryPass();
    expect(paymentReads() - reads0).toBe(4);
    for (const id of ids) expect(await statusOf(id)).toBe("succeeded");
  });

  it("a hold whose reads keep timing out is deferred behind others instead of starving them", async () => {
    const slow = await createOrder();
    const fast = await createOrder();
    getFake().getDelayMsFor.set(slow.paymentId, 6000); // every read of it times out
    getFake().pay(fast.paymentId);
    await expireHold(slow.orderId, 120_000); // older: selected first
    await expireHold(fast.orderId, 60_000);
    process.env.HOLD_EXPIRY_PROVIDER_BUDGET_MS = "2000";

    await runExpiryPass(); // slow read consumes the whole budget
    expect(await statusOf(fast.orderId)).toBe("pending");
    expect(await inIndex(slow.orderId)).toBe(true);

    resetExpiryBudgetWindow();
    await runExpiryPass(); // slow was re-queued behind fast, so fast goes first

    expect(await statusOf(fast.orderId)).toBe("succeeded");
    expect(await statusOf(slow.orderId)).toBe("pending");
    expect(await inIndex(slow.orderId)).toBe(true);
  });

  it("a Postgres that never answers frees nothing, and the wait does not grow with every hold", async () => {
    const ids: string[] = [];
    for (let i = 0; i < 8; i++) ids.push(await seedStrandedOrder());
    const before = await counter();

    // Passes everything on to Postgres until the installation is confirmed,
    // then drops the connections and never answers a new one.
    let answering = true;
    const sockets = new Set<Socket>();
    const proxy = createServer((client) => {
      sockets.add(client.on("error", () => {}));
      if (!answering) return;
      const target = new URL(TEST_DATABASE_URL);
      const upstream = connect(Number(target.port), target.hostname);
      sockets.add(upstream.on("error", () => {}));
      client.pipe(upstream).pipe(client);
    });
    await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
    await closeDb();
    const url = new URL(TEST_DATABASE_URL);
    url.port = String((proxy.address() as AddressInfo).port);
    process.env.DATABASE_URL = url.toString();
    let elapsed: number;
    try {
      expect(await installationMatches()).toBe(true);
      answering = false;
      sockets.forEach((socket) => socket.destroy());
      const t0 = Date.now();
      await runExpiryPass();
      elapsed = Date.now() - t0;
    } finally {
      sockets.forEach((socket) => socket.destroy());
      await new Promise((resolve) => proxy.close(resolve));
      await closeDb();
      process.env.DATABASE_URL = TEST_DATABASE_URL;
    }

    for (const id of ids) {
      expect(await statusOf(id)).toBe("pending");
      expect(await inIndex(id)).toBe(true);
    }
    expect(await counter()).toBe(before); // nothing freed on a guess
    // The time budget covers Stripe only. Here lib/db.ts is the limit: 5 s to
    // connect, twice, then the rest fail at once. One wait per hold would be 40 s
    // at the very least, so anything below that proves the point.
    expect(elapsed).toBeLessThan(38_000);
  }, 90_000);
});
