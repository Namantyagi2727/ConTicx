// One booking attempt gives one order, one hold and one payment, whatever is
// retried, lost, delayed or sent twice. Every case goes through the real order
// route (or the real store) and checks what is stored in Redis and Postgres and
// what Stripe's stand-in was asked, not only the answer.

import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { POST as createOrderRoute } from "@/app/api/orders/route";
import { GET as readOrderRoute } from "@/app/api/orders/[id]/route";
import { closeDb } from "@/lib/db";
import { getEvent } from "@/lib/events";
import { hashGuestCredential } from "@/lib/guest-session";
import { openPaymentOrder, readPaymentOrder } from "@/lib/payment-orders";
import {
  attachPaymentId,
  getReconciliationFlag,
  reserveBookingAttempt,
  transitionOrder,
  updateOrderStatus,
} from "@/lib/store";
import type { Order } from "@/lib/types";
import { adminDb } from "../helpers/database";
import { beforeRedisCommandOnce, failRedisCommand, rejectRequests } from "../helpers/faults";
import { guestRequest, newGuest, orderRequest } from "../helpers/guest";
import { makeOrder } from "../helpers/orders";
import { makeTestRedis, snapshotRedis } from "../helpers/redis";
import { getFake } from "../setup/integration";

const r = makeTestRedis();
const INV_KEY = "inventory:midnight-parade:VIP";
const VIP = { eventId: "midnight-parade", tierName: "VIP" };
// Part of the script that copies the payment id to the order in Redis.
const ATTACH_SCRIPT = "ORDER['PAYMENTID'] = PAYMENTID";

afterEach(() => {
  delete process.env.STRIPE_TIMEOUT_MS;
  vi.useRealTimers();
});

function book(cookie: string, attemptId: string, quantity = 1, extra: Record<string, unknown> = {}) {
  return createOrderRoute(orderRequest(cookie, { ...VIP, quantity, attemptId, ...extra }));
}

async function bodyOf(res: Response) {
  return (await res.json()) as Record<string, unknown>;
}

async function orders(): Promise<Order[]> {
  const keys = await r.keys("order:*");
  return Promise.all(keys.map(async (k) => (await r.get<Order>(k))!));
}

async function storedOrder(id: string): Promise<Order> {
  return (await r.get<Order>(`order:${id}`))!;
}

async function seatsLeft(): Promise<number> {
  return Number(await r.get(INV_KEY));
}

async function paymentRows(): Promise<unknown[]> {
  return [...(await adminDb()`select * from conticx.payment_order order by order_id`)];
}

function ownerOf(cookie: string): string {
  return hashGuestCredential(cookie.split("=")[1]);
}

function createKeys(): (string | null)[] {
  return getFake().createCalls().map((c) => c.idempotencyKey);
}

// A promise and its resolver, to stop a request at an exact point.
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => (resolve = done));
  return { promise, resolve };
}

// Answers the next create request with a refusal of our choice. `forward`
// first lets Stripe make the payment, `until` holds the refusal back.
function refuseNextCreate(options: { forward: boolean; arrived?: () => void; until?: Promise<void> }): () => void {
  const previous = globalThis.fetch;
  let used = false;
  globalThis.fetch = async (input, init) => {
    const isCreate = String(input).endsWith("/v1/payment_intents") && init?.method === "POST";
    if (used || !isCreate) return previous(input, init);
    used = true;
    if (options.forward) await previous(input, init);
    options.arrived?.();
    await options.until;
    return Response.json(
      { error: { type: "invalid_request_error", message: "Invalid API Key provided" } },
      { status: 401 }
    );
  };
  return () => {
    globalThis.fetch = previous;
  };
}

describe("the size of a booking request", () => {
  it("is read up to 4 KB; one byte more is refused before anything happens", async () => {
    const guest = await newGuest();
    const sized = (bytes: number) => {
      const body = { ...VIP, quantity: 1, attemptId: randomUUID(), more: "" };
      body.more = "x".repeat(bytes - JSON.stringify(body).length);
      return createOrderRoute(orderRequest(guest, body));
    };
    const before = await snapshotRedis(r);
    expect((await sized(4097)).status).toBe(400);
    expect((await sized(1_000_000)).status).toBe(400);
    expect(await snapshotRedis(r)).toBe(before);
    expect(getFake().createCalls()).toHaveLength(0);
    expect(await paymentRows()).toEqual([]);
    expect((await sized(4096)).status).toBe(200);
  });
});

describe("one booking attempt, one order", () => {
  it("turns six identical requests at once into one order, one hold and one payment", async () => {
    const guest = await newGuest();
    const attemptId = randomUUID();

    const responses = await Promise.all(Array.from({ length: 6 }, () => book(guest, attemptId, 2)));
    const bodies = await Promise.all(responses.map(bodyOf));

    expect(new Set(bodies.map((b) => b.orderId)).size).toBe(1);
    for (const res of responses) expect([200, 202]).toContain(res.status);
    const all = await orders();
    expect(all).toHaveLength(1);
    expect(await r.zcard(`guest_orders:${all[0].ownerHash}`)).toBe(1);
    expect(await seatsLeft()).toBe(8);
    expect(await r.zcard("pending_holds")).toBe(1);
    expect(getFake().allPayments()).toHaveLength(1);
    expect(new Set(createKeys()).size).toBe(1);
    expect(await paymentRows()).toHaveLength(1);

    // One more retry is ready, and there is still one of everything.
    const again = await book(guest, attemptId, 2);
    expect(again.status).toBe(200);
    expect((await bodyOf(again)).orderId).toBe(all[0].id);
    expect(await orders()).toHaveLength(1);
    const [payment] = getFake().allPayments();
    expect(getFake().allPayments()).toHaveLength(1);
    expect((await storedOrder(all[0].id)).paymentId).toBe(payment.id);
    expect((await readPaymentOrder(all[0].id))?.paymentId).toBe(payment.id);
  });

  it("gives a retry after a lost answer the same order, hold, price and payment", async () => {
    const guest = await newGuest();
    const attemptId = randomUUID();
    const first = await bodyOf(await book(guest, attemptId, 2));
    const original = (await orders())[0];
    const creates = getFake().createCalls().length;
    // The retry comes a minute later, so a new hold would be visible.
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 60_000 });

    const res = await book(guest, attemptId, 2);

    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await bodyOf(res)).toMatchObject({
      code: "ready",
      replayed: true,
      orderId: original.id,
      holdExpiresAt: original.holdExpiresAt,
      amountCents: original.amountCents,
      feeCents: original.feeCents,
      clientSecret: first.clientSecret,
    });
    expect(await orders()).toEqual([original]);
    expect(getFake().createCalls()).toHaveLength(creates);
    expect(await seatsLeft()).toBe(8);
  });

  it("charges the server's price, whatever the browser sends", async () => {
    const res = await book(await newGuest(), randomUUID(), 2, {
      amountCents: 1,
      unitPriceCents: 1,
      feeCents: 0,
      currency: "JPY",
    });
    const body = await bodyOf(res);
    const price = getEvent("midnight-parade")!.tiers.find((t) => t.name === "VIP")!.priceCents;
    const total = price * 2 + Math.round(price * 2 * 0.1);

    expect(res.status).toBe(200);
    expect(body.amountCents).toBe(total);
    expect(getFake().allPayments()[0]).toMatchObject({ amount: total, currency: "usd" });
    expect((await readPaymentOrder(String(body.orderId)))?.amountCents).toBe(total);
  });

  it("refuses the same attempt with other tickets and changes nothing", async () => {
    const guest = await newGuest();
    const attemptId = randomUUID();
    await book(guest, attemptId, 2);
    const before = await snapshotRedis(r);
    const rows = await paymentRows();
    const calls = getFake().calls.length;

    for (const extra of [{ quantity: 3 }, { tierName: "GA" }, { eventId: "neon-nights", tierName: "GA" }]) {
      const res = await book(guest, attemptId, 2, extra);
      expect(res.status).toBe(409);
      expect((await bodyOf(res)).code).toBe("attempt_conflict");
    }

    expect(await snapshotRedis(r)).toBe(before);
    expect(await paymentRows()).toEqual(rows);
    expect(getFake().calls.length).toBe(calls);
  });

  it("keeps attempts apart per guest: the same id from someone else finds nothing", async () => {
    const guestA = await newGuest();
    const guestB = await newGuest();
    const attemptId = randomUUID();
    const attemptOfA = `booking_attempt:${ownerOf(guestA)}:${attemptId}`;
    const a = await bodyOf(await book(guestA, attemptId));
    const recordOfA = await r.get(attemptOfA);

    const resB = await book(guestB, attemptId);
    const b = await bodyOf(resB);

    // B gets a booking of its own, never A's order, secret or hold.
    expect(resB.status).toBe(200);
    expect(b.orderId).not.toBe(a.orderId);
    expect(b.clientSecret).not.toBe(a.clientSecret);
    expect(await r.get(attemptOfA)).toEqual(recordOfA);
    const readA = await readOrderRoute(guestRequest(`/api/orders/${a.orderId}`, { cookie: guestB }), {
      params: Promise.resolve({ id: String(a.orderId) }),
    });
    expect(readA.status).toBe(404);
    expect(new Set((await orders()).map((o) => o.ownerHash)).size).toBe(2);
  });

  it("books two separate attempts separately", async () => {
    const guest = await newGuest();
    const first = await bodyOf(await book(guest, randomUUID()));
    const second = await bodyOf(await book(guest, randomUUID()));

    expect(first.orderId).not.toBe(second.orderId);
    expect(await orders()).toHaveLength(2);
    expect(getFake().allPayments()).toHaveLength(2);
    expect(new Set(createKeys()).size).toBe(2);
    expect(await seatsLeft()).toBe(8);
  });
});

describe("a booking that stopped halfway", () => {
  it.each(["before", "after"])("carries on when it stopped %s the order was written to Postgres", async (when) => {
    const guest = await newGuest();
    const attemptId = randomUUID();
    const reserved = makeOrder({ ownerHash: ownerOf(guest), attemptId });
    expect((await reserveBookingAttempt(reserved, 10)).result).toBe("created");
    if (when === "after") expect(await openPaymentOrder(reserved)).toBe("open");
    expect(getFake().createCalls()).toHaveLength(0);

    const res = await book(guest, attemptId);
    const body = await bodyOf(res);

    expect(res.status).toBe(200);
    expect(body.orderId).toBe(reserved.id);
    expect(body.holdExpiresAt).toBe(reserved.holdExpiresAt);
    expect(getFake().createCalls()).toHaveLength(1);
    const [payment] = getFake().allPayments();
    expect(payment.metadata.order_id).toBe(reserved.id);
    expect((await storedOrder(reserved.id)).paymentId).toBe(payment.id);
    expect(await paymentRows()).toHaveLength(1);
    expect(await seatsLeft()).toBe(9);
  });

  it("finds its payment again when Stripe's answer got lost", async () => {
    process.env.STRIPE_TIMEOUT_MS = "300";
    const answer = deferred();
    getFake().createGates.push({ response: answer.promise });
    const guest = await newGuest();
    const attemptId = randomUUID();

    const res = await book(guest, attemptId);
    const body = await bodyOf(res);
    const order = (await orders())[0];

    expect(res.status).toBe(202);
    expect(body.code).toBe("processing");
    expect(body).not.toHaveProperty("clientSecret");
    expect(getFake().allPayments()).toHaveLength(1); // Stripe did make it
    expect(order).toMatchObject({ status: "pending" });
    expect(order.paymentId).toBeUndefined();
    // The seat stays held, and the hold stays listed so expiry can settle it.
    expect(await seatsLeft()).toBe(9);
    expect(await r.zscore("pending_holds", order.id)).toBe(order.holdExpiresAt);

    const retry = await book(guest, attemptId);
    answer.resolve();

    expect(retry.status).toBe(200);
    expect((await bodyOf(retry)).orderId).toBe(order.id);
    expect(getFake().allPayments()).toHaveLength(1);
    const keys = createKeys();
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBeTruthy();
    expect(keys[1]).toBe(keys[0]);
    expect((await storedOrder(order.id)).paymentId).toBe(getFake().allPayments()[0].id);
    expect(await seatsLeft()).toBe(9);
  });

  it("makes the payment on a retry when the first request never reached Stripe", async () => {
    const guest = await newGuest();
    const attemptId = randomUUID();
    const restore = rejectRequests((url) => url.endsWith("/v1/payment_intents"));
    const res = await book(guest, attemptId);
    restore();
    const order = (await orders())[0];

    expect(res.status).toBe(202);
    expect(getFake().allPayments()).toHaveLength(0);
    expect(await seatsLeft()).toBe(9);
    // No answer proves nothing, so the repeat key must not change.
    expect((await readPaymentOrder(order.id))?.createTry).toBe(1);

    const retry = await book(guest, attemptId);
    expect(retry.status).toBe(200);
    expect((await bodyOf(retry)).orderId).toBe(order.id);
    expect(getFake().createCalls()).toHaveLength(1);
    expect(getFake().allPayments()).toHaveLength(1);
    expect(await seatsLeft()).toBe(9);
  });

  it("hands out no secret when Postgres can't save the payment id, and the same payment later", async () => {
    const arrived = deferred();
    const answer = deferred();
    getFake().createGates.push({ arrived: arrived.resolve, response: answer.promise });
    const guest = await newGuest();
    const attemptId = randomUUID();
    const url = process.env.DATABASE_URL;

    const running = book(guest, attemptId);
    await arrived.promise;
    await closeDb();
    process.env.DATABASE_URL = "postgres://conticx_app_test:wrong@127.0.0.1:1/conticx_test";
    try {
      answer.resolve();
      const res = await running;
      expect(res.status).toBe(202);
      expect(await res.text()).not.toContain("_secret_");
    } finally {
      await closeDb();
      process.env.DATABASE_URL = url;
    }
    const order = (await orders())[0];
    expect(order.paymentId).toBeUndefined();
    expect(await seatsLeft()).toBe(9);

    const retry = await book(guest, attemptId);
    expect(retry.status).toBe(200);
    expect(getFake().allPayments()).toHaveLength(1);
    expect((await readPaymentOrder(order.id))?.paymentId).toBe(getFake().allPayments()[0].id);
  });

  it("uses the saved payment when it stopped between Postgres and Redis", async () => {
    const guest = await newGuest();
    const attemptId = randomUUID();
    const restore = failRedisCommand((body) => body.includes(ATTACH_SCRIPT));
    const res = await book(guest, attemptId);
    restore();
    const order = (await orders())[0];
    const [payment] = getFake().allPayments();

    expect(res.status).toBe(202);
    expect(await res.text()).not.toContain("_secret_");
    expect(order.paymentId).toBeUndefined();
    expect((await readPaymentOrder(order.id))?.paymentId).toBe(payment.id);
    expect(await seatsLeft()).toBe(9);

    const retry = await book(guest, attemptId);
    expect(retry.status).toBe(200);
    expect(getFake().allPayments()).toHaveLength(1);
    expect(getFake().createCalls()).toHaveLength(1); // read again, not made again
    expect((await storedOrder(order.id)).paymentId).toBe(payment.id);
    expect(await seatsLeft()).toBe(9);
  });

  it("keeps the seats when Stripe refuses the request, flags it, and lets a retry through", async () => {
    getFake().createRefusal = { status: 400, code: "parameter_invalid_integer" };
    const guest = await newGuest();
    const attemptId = randomUUID();

    const res = await book(guest, attemptId, 2);
    expect(res.status).toBe(502);
    const body = await bodyOf(res);
    expect(body).toMatchObject({ code: "payment_setup_failed", held: true });
    // Stripe's own words stay on the server.
    expect(JSON.stringify(body)).not.toMatch(/parameter_invalid_integer|fake stripe/);
    const order = (await orders())[0];
    expect(order.status).toBe("pending");
    expect(await seatsLeft()).toBe(8);
    expect(await r.zscore("pending_holds", order.id)).toBe(order.holdExpiresAt);
    expect((await getReconciliationFlag(order.id))?.reason).toBe(
      "payment_create_refused_400_parameter_invalid_integer"
    );

    getFake().createRefusal = null;
    const retry = await book(guest, attemptId, 2);
    expect(retry.status).toBe(200);
    expect((await bodyOf(retry)).orderId).toBe(order.id);
    expect(await orders()).toHaveLength(1);
    expect(getFake().allPayments()).toHaveLength(1);
    expect(new Set(createKeys()).size).toBe(1);
    expect(await seatsLeft()).toBe(8);
  });
});

describe("two requests for one attempt that overlap", () => {
  it("answers processing while the repeat key is still in use, and makes no second payment", async () => {
    const arrived = deferred();
    const store = deferred();
    getFake().createGates.push({ arrived: arrived.resolve, beforeStore: store.promise });
    const guest = await newGuest();
    const attemptId = randomUUID();

    const first = book(guest, attemptId);
    await arrived.promise;
    const during = await book(guest, attemptId); // Stripe answers 409

    expect(during.status).toBe(202);
    expect((await bodyOf(during)).code).toBe("processing");
    expect(getFake().allPayments()).toHaveLength(0);
    const order = (await orders())[0];
    // A key in use is not an error of the order: no new key, no flag.
    expect((await readPaymentOrder(order.id))?.createTry).toBe(1);
    expect(await getReconciliationFlag(order.id)).toBeNull();

    store.resolve();
    expect((await first).status).toBe(200);
    expect(getFake().allPayments()).toHaveLength(1);
    expect(await seatsLeft()).toBe(9);
  });

  it("changes nothing when a slow request wakes up after a faster one finished", async () => {
    const arrived = deferred();
    const answer = deferred();
    getFake().createGates.push({ arrived: arrived.resolve, response: answer.promise });
    const guest = await newGuest();
    const attemptId = randomUUID();

    const slow = book(guest, attemptId);
    await arrived.promise;
    const fast = await book(guest, attemptId);
    expect(fast.status).toBe(200);
    const afterFast = await orders();
    const rows = await paymentRows();
    expect(afterFast[0].paymentId).toBe(getFake().allPayments()[0].id);

    answer.resolve();
    const late = await slow;
    expect(late.status).toBe(200);
    expect((await bodyOf(late)).clientSecret).toBe((await bodyOf(fast)).clientSecret);
    expect(await orders()).toEqual(afterFast);
    expect(await paymentRows()).toEqual(rows);
    expect(getFake().allPayments()).toHaveLength(1);
    expect(await seatsLeft()).toBe(9);
  });

  it("does not let a late refusal fail an order whose payment is saved", async () => {
    const order = makeOrder({ quantity: 2 });
    await reserveBookingAttempt(order, 10);
    expect(await attachPaymentId(order.id, "pi_saved")).toBe("ok");
    const before = await snapshotRedis(r);

    expect(await transitionOrder(order.id, "pending", "failed", true, { requireNoPaymentId: true })).toBe(
      "has_payment"
    );
    expect(await snapshotRedis(r)).toBe(before);
  });

  it("keeps the seats when one request is refused just before another saves the payment", async () => {
    const guest = await newGuest();
    const attemptId = randomUUID();
    const refusedArrived = deferred();
    const letRefusalGo = deferred();
    const restoreCreate = refuseNextCreate({
      forward: true,
      arrived: refusedArrived.resolve,
      until: letRefusalGo.promise,
    });
    const refused = book(guest, attemptId, 2);
    await refusedArrived.promise;
    const order = (await orders())[0];

    // The second request stops right before it copies the payment id to Redis.
    const atAttach = deferred();
    const letAttachGo = deferred();
    const restoreAttach = beforeRedisCommandOnce((body) => body.includes(ATTACH_SCRIPT), async () => {
      atAttach.resolve();
      await letAttachGo.promise;
    });
    const other = book(guest, attemptId, 2);
    await atAttach.promise;

    letRefusalGo.resolve();
    expect((await refused).status).toBe(502);
    const between = await storedOrder(order.id);
    expect(between.status).toBe("pending");
    expect(between.paymentId).toBeUndefined();
    expect(await seatsLeft()).toBe(8);
    expect((await getReconciliationFlag(order.id))?.reason).toMatch(/^payment_create_refused_401/);

    letAttachGo.resolve();
    const res = await other;
    restoreAttach();
    restoreCreate();
    expect(res.status).toBe(200);
    expect(await storedOrder(order.id)).toMatchObject({
      status: "pending",
      paymentId: getFake().allPayments()[0].id,
    });
    expect(await seatsLeft()).toBe(8);
    expect(await orders()).toHaveLength(1);
    expect(getFake().allPayments()).toHaveLength(1);
  });

  it("keeps the seats when a retry is refused while the first request may still succeed", async () => {
    const guest = await newGuest();
    const attemptId = randomUUID();
    const arrived = deferred();
    const store = deferred();
    getFake().createGates.push({ arrived: arrived.resolve, beforeStore: store.promise });
    const first = book(guest, attemptId);
    await arrived.promise;
    const order = (await orders())[0];

    const restore = refuseNextCreate({ forward: false });
    const retry = await book(guest, attemptId);
    restore();
    expect(retry.status).toBe(502);
    expect((await storedOrder(order.id)).status).toBe("pending");
    expect(await seatsLeft()).toBe(9);
    expect((await getReconciliationFlag(order.id))?.reason).toMatch(/^payment_create_refused_401/);

    store.resolve();
    expect((await first).status).toBe(200);
    expect(await storedOrder(order.id)).toMatchObject({
      status: "pending",
      paymentId: getFake().allPayments()[0].id,
    });
    expect(await seatsLeft()).toBe(9);
    expect(getFake().allPayments()).toHaveLength(1);
    expect(await orders()).toHaveLength(1);
  });
});

describe("coming back to checkout after something happened at Stripe", () => {
  it("offers the same payment again after a declined card, seats still held", async () => {
    const guest = await newGuest();
    const attemptId = randomUUID();
    const first = await bodyOf(await book(guest, attemptId, 2));
    const [payment] = getFake().allPayments();
    getFake().pay(payment.id, "declined");

    const res = await book(guest, attemptId, 2);

    expect(res.status).toBe(200);
    expect(await bodyOf(res)).toMatchObject({ code: "ready", clientSecret: first.clientSecret });
    expect((await storedOrder(String(first.orderId))).status).toBe("pending");
    expect(await seatsLeft()).toBe(8);
    expect(getFake().createCalls()).toHaveLength(1);
  });

  it("closes the attempt and frees the seats once when the payment was canceled", async () => {
    const guest = await newGuest();
    const attemptId = randomUUID();
    await book(guest, attemptId, 2);
    getFake().allPayments()[0].status = "canceled";

    for (let i = 0; i < 2; i++) {
      const res = await book(guest, attemptId, 2);
      expect(res.status).toBe(409);
      const body = await bodyOf(res);
      expect(body).toMatchObject({ code: "attempt_closed", orderStatus: "expired" });
      expect(body).not.toHaveProperty("clientSecret");
      expect(await seatsLeft()).toBe(10);
    }
    expect(getFake().createCalls()).toHaveLength(1);
  });

  it("shows no card form when the payment already went through", async () => {
    const guest = await newGuest();
    const attemptId = randomUUID();
    const { orderId } = await bodyOf(await book(guest, attemptId));
    getFake().pay(getFake().allPayments()[0].id);

    const res = await book(guest, attemptId);

    expect(res.status).toBe(409);
    const body = await bodyOf(res);
    expect(body).toMatchObject({ code: "attempt_closed", orderStatus: "succeeded" });
    expect(body).not.toHaveProperty("clientSecret");
    expect((await storedOrder(String(orderId))).status).toBe("succeeded");
    expect(await seatsLeft()).toBe(9);
  });
});

describe("closed attempts and bad input", () => {
  it("does nothing when a paid attempt is sent again", async () => {
    const guest = await newGuest();
    const attemptId = randomUUID();
    const first = await bodyOf(await book(guest, attemptId));
    await updateOrderStatus(String(first.orderId), "succeeded");
    const before = await snapshotRedis(r);
    const calls = getFake().calls.length;

    const replay = await book(guest, attemptId);

    expect(replay.status).toBe(409);
    expect(await bodyOf(replay)).toMatchObject({ code: "attempt_closed", orderStatus: "succeeded" });
    expect(await snapshotRedis(r)).toBe(before);
    expect(getFake().calls.length).toBe(calls);
  });

  it("makes no payment and no new booking when the hold already ran out", async () => {
    const guest = await newGuest();
    const attemptId = randomUUID();
    const reserved = makeOrder({ ownerHash: ownerOf(guest), attemptId, holdExpiresAt: Date.now() - 1000 });
    expect((await reserveBookingAttempt(reserved, 10)).result).toBe("created");

    const replay = await book(guest, attemptId);

    expect(replay.status).toBe(409);
    expect(await bodyOf(replay)).toMatchObject({ code: "attempt_closed", orderStatus: "expired" });
    expect(getFake().createCalls()).toHaveLength(0);
    expect(await orders()).toHaveLength(1);
    expect(await seatsLeft()).toBe(10);
  });

  it("reserves nothing when the attempt record has the wrong type", async () => {
    const order = makeOrder();
    await r.hset(`booking_attempt:${order.ownerHash}:${order.attemptId}`, { not: "a string" });
    const before = await snapshotRedis(r);

    expect((await reserveBookingAttempt(order, 10)).result).toBe("error");

    expect(await snapshotRedis(r)).toBe(before);
    expect(await r.exists(INV_KEY, `order:${order.id}`, `guest_orders:${order.ownerHash}`)).toBe(0);
    expect(await r.zscore("pending_holds", order.id)).toBeNull();
  });

  it("refuses an order without a proper attempt id or show date", async () => {
    for (const overrides of [
      { attemptId: undefined },
      { attemptId: "not-a-uuid" },
      { eventDate: undefined },
      { eventDate: "" },
    ]) {
      expect((await reserveBookingAttempt(makeOrder(overrides), 10)).result).toBe("error");
    }
    expect(await r.keys("*")).toEqual([]);
  });

  it("refuses a request without a valid attempt id before any work", async () => {
    const guest = await newGuest();
    const before = await snapshotRedis(r);
    for (const attemptId of [undefined, "", "abc", randomUUID().toUpperCase()]) {
      const res = await createOrderRoute(
        guestRequest("/api/orders", { method: "POST", cookie: guest, body: { ...VIP, quantity: 1, attemptId } })
      );
      expect(res.status).toBe(400);
    }
    expect(await snapshotRedis(r)).toBe(before);
    expect(await paymentRows()).toEqual([]);
    expect(getFake().calls).toHaveLength(0);
  });
});
