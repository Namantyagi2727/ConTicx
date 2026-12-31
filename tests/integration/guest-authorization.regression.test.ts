import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { randomBytes, randomUUID } from "node:crypto";
import { POST as guestSession } from "@/app/api/guest-session/route";
import { GET as listOrders, POST as createOrder } from "@/app/api/orders/route";
import { GET as readOrder } from "@/app/api/orders/[id]/route";
import { GET as orderStatus } from "@/app/api/orders/[id]/status/route";
import { GET as refundOptions, POST as refund } from "@/app/api/orders/[id]/refund/route";
import { POST as webhook } from "@/app/api/webhooks/stripe/route";
import AdminPage from "@/app/admin/page";
import { GUEST_SESSION_TTL_SECONDS } from "@/lib/constants";
import { hashGuestCredential } from "@/lib/guest-session";
import { reserveAndCreateOrder } from "@/lib/store";
import type { Order } from "@/lib/types";
import { getFake } from "../setup/integration";
import { TEST_APP_ORIGIN } from "../setup/constants";
import { adminDb } from "../helpers/database";
import { makeTestRedis, snapshotRedis } from "../helpers/redis";
import { makeOrder } from "../helpers/orders";
import { signedEvent } from "../helpers/webhook";
import {
  cookieFromSetCookie,
  createOwnedOrder,
  guestRequest,
  newGuest,
  orderRequest,
} from "../helpers/guest";

// Orders belong to the guest who booked them. Anyone else, whatever they know
// about an order, gets the same "not found" and causes nothing: no provider
// call, no expiry, no write. Everything goes through the real routes.

const r = makeTestRedis();
const EVENT_ID = "midnight-parade";
const TIER = "VIP";
const INV_KEY = `inventory:${EVENT_ID}:${TIER}`;

const snapshot = () => snapshotRedis(r);

function providerCalls(): number {
  return getFake().calls.length;
}

function read(id: string, cookie?: string | null) {
  return readOrder(guestRequest(`/api/orders/${id}`, { cookie }), {
    params: Promise.resolve({ id }),
  });
}

function status(id: string, cookie?: string | null) {
  return orderStatus(guestRequest(`/api/orders/${id}/status`, { cookie }), {
    params: Promise.resolve({ id }),
  });
}

function list(cookie?: string | null) {
  return listOrders(guestRequest("/api/orders", { cookie }));
}

// An expired hold sitting in the pending index: any code path that runs lazy
// expiry would read its payment from the provider and change the store.
async function seedExpiredHold(): Promise<{ orderId: string; paymentId: string }> {
  const created = await createOwnedOrder();
  const order = (await r.get<Order>(`order:${created.orderId}`))!;
  order.holdExpiresAt = Date.now() - 60_000;
  await r.set(`order:${created.orderId}`, order);
  await r.zadd("pending_holds", { score: order.holdExpiresAt, member: created.orderId });
  getFake().pay(created.paymentId);
  return created;
}

// A well-formed credential the server never issued.
function forgedCookie(): string {
  return `conticx_guest=${randomBytes(32).toString("base64url")}`;
}

describe("guest session issuance", () => {
  it("issues an HttpOnly, SameSite=Lax, host-only cookie and stores only its hash", async () => {
    const res = await guestSession(guestRequest("/api/guest-session", { method: "POST" }));
    const setCookie = res.headers.get("set-cookie")!;
    const credential = cookieFromSetCookie(setCookie).split("=")[1];

    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(credential).toMatch(/^[A-Za-z0-9_-]{43}$/); // 32 random bytes
    const attrs = setCookie.split(";").map((a) => a.trim().toLowerCase());
    expect(attrs).toContain("httponly");
    expect(attrs).toContain("samesite=lax");
    expect(attrs).toContain("path=/");
    expect(attrs).toContain(`max-age=${GUEST_SESSION_TTL_SECONDS}`);
    expect(attrs.some((a) => a.startsWith("domain"))).toBe(false);
    expect(attrs).not.toContain("secure"); // the test origin is plain http

    // The body never carries the credential, and neither does Redis.
    expect(JSON.stringify(await res.json())).not.toContain(credential);
    const store = await snapshot();
    expect(store).not.toContain(credential);
    expect(store).toContain(`guest_session:${hashGuestCredential(credential)}`);
  });

  it("reuses a valid session instead of replacing it, renewing its lifetime", async () => {
    const cookie = await newGuest();
    const key = `guest_session:${hashGuestCredential(cookie.split("=")[1])}`;
    await r.expire(key, 60);

    const again = await Promise.all([newGuest(cookie), newGuest(cookie), newGuest(cookie)]);

    expect(again).toEqual([cookie, cookie, cookie]);
    expect(await r.ttl(key)).toBeGreaterThan(GUEST_SESSION_TTL_SECONDS - 60);
  });

  it("replaces a credential the server never issued, and that credential owns nothing", async () => {
    const forged = forgedCookie();
    const issued = await newGuest(forged);
    expect(issued).not.toBe(forged);

    const res = await createOrder(orderRequest(forged));
    expect(res.status).toBe(401);
    expect(await r.keys("order:*")).toEqual([]);
  });

  it("keeps one guest identity across multiple bookings", async () => {
    const cookie = await newGuest();
    const first = await createOwnedOrder(cookie);
    const second = await createOwnedOrder(await newGuest(cookie)); // re-established before booking

    const a = (await r.get<Order>(`order:${first.orderId}`))!;
    const b = (await r.get<Order>(`order:${second.orderId}`))!;
    expect(second.cookie).toBe(cookie);
    expect(a.ownerHash).toBe(hashGuestCredential(cookie.split("=")[1]));
    expect(b.ownerHash).toBe(a.ownerHash);
  });

  it("refuses a booking without an established session, before any work", async () => {
    const before = await snapshot();
    const calls = providerCalls();

    const res = await createOrder(orderRequest(null));

    expect(res.status).toBe(401);
    expect(res.headers.get("set-cookie")).toBeNull(); // booking never issues ownership
    expect(providerCalls()).toBe(calls);
    expect(await snapshot()).toBe(before);
  });
});

describe("order access is limited to the owning guest", () => {
  it("lets guest A read A's order with allow-listed fields and no-store", async () => {
    const { orderId, cookie } = await createOwnedOrder();

    const res = await read(orderId, cookie);
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(body.id).toBe(orderId);
    expect(body.ownerHash).toBeUndefined();
    expect(body.paymentId).toBeUndefined();
    expect(JSON.stringify(body)).not.toMatch(/pi_|_secret_/);
  });

  it("gives guest B the same generic 404 as a missing order, for reads and status", async () => {
    const { orderId } = await createOwnedOrder();
    await seedExpiredHold(); // any expiry pass would touch the provider
    const guestB = await newGuest();
    getFake().calls.length = 0;
    const before = await snapshot();

    const otherRead = await read(orderId, guestB);
    const otherStatus = await status(orderId, guestB);
    const missing = await read(randomUUID(), guestB);

    for (const res of [otherRead, otherStatus, missing]) {
      expect(res.status).toBe(404);
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(await res.json()).toEqual({ error: "Order not found" });
    }
    expect(providerCalls()).toBe(0);
    expect(await snapshot()).toBe(before);
  });

  it("does not let another guest's status poll reach the provider or reconcile", async () => {
    const { orderId, paymentId } = await createOwnedOrder();
    getFake().pay(paymentId);
    const guestB = await newGuest();
    const calls = providerCalls();

    await status(orderId, guestB);

    expect(providerCalls()).toBe(calls);
    expect((await r.get<Order>(`order:${orderId}`))!.status).toBe("pending");
  });

  it("refuses missing, malformed, and unknown credentials with no side effects at all", async () => {
    const { orderId } = await seedExpiredHold();
    const inventory = await r.get(INV_KEY);
    const before = await snapshot();
    const calls = providerCalls();

    for (const cookie of [null, "conticx_guest=not-a-credential", "conticx_guest=", forgedCookie()]) {
      expect((await read(orderId, cookie)).status).toBe(401);
      expect((await status(orderId, cookie)).status).toBe(401);
      expect((await list(cookie)).status).toBe(401);
    }

    // No provider call, no expiry pass, no reconciliation, no write.
    expect(providerCalls()).toBe(calls);
    expect(await r.get(INV_KEY)).toEqual(inventory);
    expect(await snapshot()).toBe(before);
  });

  it("keeps legacy orders without an owner inaccessible to every guest", async () => {
    const legacy = makeOrder({ paymentId: "pi_legacy" });
    delete legacy.ownerHash;
    await r.set(`order:${legacy.id}`, legacy);
    const guest = await newGuest();
    const before = await snapshot();
    const calls = providerCalls();

    expect((await read(legacy.id, guest)).status).toBe(404);
    expect((await status(legacy.id, guest)).status).toBe(404);
    expect((await (await list(guest)).json()).orders).toEqual([]);
    expect(providerCalls()).toBe(calls);
    expect(await snapshot()).toBe(before);
  });

  it("answers a malformed order id with the generic 404", async () => {
    const guest = await newGuest();
    for (const id of ["../../payments", "order:1", "x".repeat(300), randomUUID().toUpperCase()]) {
      const res = await read(id, guest);
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: "Order not found" });
    }
  });

  it("lists only the current guest's orders", async () => {
    const guestA = await newGuest();
    const guestB = await newGuest();
    const a1 = await createOwnedOrder(guestA);
    const a2 = await createOwnedOrder(guestA);
    const b1 = await createOwnedOrder(guestB);

    const resA = await list(guestA);
    const resB = await list(guestB);
    const idsA = (await resA.json()).orders.map((o: { id: string }) => o.id);
    const bodyB = await resB.json();

    expect(resA.headers.get("cache-control")).toBe("no-store");
    expect(idsA.sort()).toEqual([a1.orderId, a2.orderId].sort());
    expect(bodyB.orders.map((o: { id: string }) => o.id)).toEqual([b1.orderId]);
    expect(JSON.stringify(bodyB)).not.toMatch(/ownerHash|paymentId|pi_|_secret_/);
  });
});

describe("ownership is bound inside the atomic reservation", () => {
  async function storeState(order: Order) {
    return {
      order: await r.get(`order:${order.id}`),
      inventory: await r.get(INV_KEY),
      holds: await r.zrange("pending_holds", 0, -1),
      snapshot: await snapshot(),
    };
  }

  it("rejects a different-owner replay of an existing order without mutation", async () => {
    const order = makeOrder();
    expect(await reserveAndCreateOrder(order, 10)).toBe("created");
    const before = await storeState(order);

    const replay = { ...order, ownerHash: randomBytes(32).toString("hex") };
    expect(await reserveAndCreateOrder(replay, 10)).toBe("conflict");

    expect(await storeState(order)).toEqual(before);
    expect(await r.exists(`guest_orders:${replay.ownerHash}`)).toBe(0);
  });

  it("does not let a guest claim a legacy ownerless order by replaying it", async () => {
    const legacy = makeOrder({ status: "succeeded", paymentId: "pi_legacy" });
    delete legacy.ownerHash;
    await r.set(`order:${legacy.id}`, legacy);
    await r.set(INV_KEY, 5);
    const before = await storeState(legacy);

    const claim = { ...legacy, status: "pending" as const, ownerHash: randomBytes(32).toString("hex") };
    expect(await reserveAndCreateOrder(claim, 10)).toBe("conflict");

    expect(await storeState(legacy)).toEqual(before);
  });

  it("refuses to create an order without a well-formed owner", async () => {
    for (const ownerHash of [undefined, "", "ABC", "g".repeat(64)]) {
      const order = makeOrder({ ownerHash });
      expect(await reserveAndCreateOrder(order, 10)).toBe("error");
    }
    expect(await r.keys("order:*")).toEqual([]);
    expect(await r.exists(INV_KEY)).toBe(0);
  });

  // Lua does not roll back writes that ran before a failing command. If the
  // owner index were not type-checked up front, the final ZADD on a
  // wrong-type key would fail AFTER the counter seed, decrement, order write,
  // and hold write had landed — a reserved seat with no indexed owner.
  it("refuses a wrong-type owner index before any write, on a new tier", async () => {
    const order = makeOrder();
    const indexKey = `guest_orders:${order.ownerHash}`;
    await r.set(indexKey, "not-a-zset");
    const before = await snapshot();

    expect(await reserveAndCreateOrder(order, 10)).toBe("error");

    expect(await snapshot()).toBe(before);
    expect(await r.exists(INV_KEY, `inventory_init:${EVENT_ID}:${TIER}`, `order:${order.id}`)).toBe(0);
    expect(await r.zscore("pending_holds", order.id)).toBeNull();
    expect(await r.type(indexKey)).toBe("string");
    expect(await r.get(indexKey)).toBe("not-a-zset");
  });

  it("refuses a wrong-type owner index before any write, on an initialized tier", async () => {
    // Seed the tier through a valid booking by someone else first.
    expect(await reserveAndCreateOrder(makeOrder(), 10)).toBe("created");
    const order = makeOrder();
    await r.hset(`guest_orders:${order.ownerHash}`, { unexpected: "hash" });
    const before = await snapshot();
    const inventory = await r.get(INV_KEY);

    expect(await reserveAndCreateOrder(order, 10)).toBe("error");

    expect(await snapshot()).toBe(before);
    expect(await r.get(INV_KEY)).toEqual(inventory);
    expect(await r.exists(`order:${order.id}`)).toBe(0);
    expect(await r.zscore("pending_holds", order.id)).toBeNull();
    expect(await r.hgetall(`guest_orders:${order.ownerHash}`)).toEqual({ unexpected: "hash" });
  });

  it("indexes the order under its owner in the same step", async () => {
    const order = makeOrder();
    await reserveAndCreateOrder(order, 10);
    expect(await r.zscore(`guest_orders:${order.ownerHash}`, order.id)).toBe(order.createdAt);
  });
});

describe("browser mutations require the trusted origin", () => {
  const badOrigins: (string | null)[] = [
    null, // no Origin header
    "null",
    "not a url",
    "http://localhost/path",
    "http://localhost:3000",
    "https://localhost",
    "http://evil.example",
  ];

  it("rejects guest-session creation from any other origin without issuing anything", async () => {
    for (const origin of badOrigins) {
      const res = await guestSession(guestRequest("/api/guest-session", { method: "POST", origin }));
      expect(res.status).toBe(403);
      expect(res.headers.get("set-cookie")).toBeNull();
    }
    expect(await r.keys("*")).toEqual([]);
  });

  it("rejects order creation from any other origin with no reservation or provider call", async () => {
    const guest = await newGuest();
    const before = await snapshot();
    const calls = providerCalls();

    for (const origin of badOrigins) {
      expect((await createOrder(orderRequest(guest, undefined, origin))).status).toBe(403);
    }

    expect(providerCalls()).toBe(calls);
    expect(await snapshot()).toBe(before);
  });

  it("does not trust a forwarded or Host header in place of the configured origin", async () => {
    const req = new Request("http://evil.example/api/guest-session", {
      method: "POST",
      headers: { origin: "http://evil.example", host: "evil.example", "x-forwarded-host": "evil.example" },
    });
    expect((await guestSession(req)).status).toBe(403);
  });

  describe("with APP_ORIGIN unset", () => {
    let saved: string | undefined;
    beforeEach(() => {
      saved = process.env.APP_ORIGIN;
      delete process.env.APP_ORIGIN;
    });
    afterEach(() => {
      process.env.APP_ORIGIN = saved;
    });

    it("fails closed for both mutations", async () => {
      const session = await guestSession(
        guestRequest("/api/guest-session", { method: "POST", origin: TEST_APP_ORIGIN })
      );
      const order = await createOrder(orderRequest(forgedCookie()));
      expect(session.status).toBe(503);
      expect(order.status).toBe(503);
      expect(await r.keys("*")).toEqual([]);
    });
  });
});

describe("returning tickets is limited to the owning guest", () => {
  const params = (id: string) => ({ params: Promise.resolve({ id }) });
  const readRefund = (id: string, cookie?: string | null) =>
    refundOptions(guestRequest(`/api/orders/${id}/refund`, { cookie }), params(id));
  const askRefund = (id: string, cookie?: string | null, origin?: string | null) =>
    refund(
      guestRequest(`/api/orders/${id}/refund`, { method: "POST", cookie, origin, body: { requestId: randomUUID(), tickets: 1 } }),
      params(id)
    );
  // Everything a refused call could have touched.
  const everything = async () => [
    await snapshot(),
    providerCalls(),
    JSON.stringify([
      await adminDb()`select * from conticx.refund_request`,
      await adminDb()`select * from conticx.payment_order order by order_id`,
      await adminDb()`select * from conticx.entry order by id`,
    ]),
  ];

  async function paidOrder(quantity = 1) {
    const created = await createOwnedOrder(undefined, quantity);
    getFake().pay(created.paymentId);
    expect((await webhook(signedEvent({ paymentId: created.paymentId }))).status).toBe(200);
    return created;
  }

  it("lets the owner see what can be returned, and return it, without provider detail", async () => {
    const { orderId, cookie } = await paidOrder();
    const seen = await readRefund(orderId, cookie);
    const done = await askRefund(orderId, cookie);
    for (const res of [seen, done]) {
      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(await res.text()).not.toMatch(/pi_|re_\d|txn_|_secret_|ownerHash/);
    }
    expect((await r.get<Order>(`order:${orderId}`))!.status).toBe("refunded");
  });

  it("gives another guest the same generic 404 as a missing order, and nothing happens", async () => {
    const { orderId } = await paidOrder();
    const guestB = await newGuest();
    const before = await everything();
    for (const id of [orderId, randomUUID(), "../../refunds", "x".repeat(300)]) {
      for (const res of [await readRefund(id, guestB), await askRefund(id, guestB)]) {
        expect(res.status).toBe(404);
        expect(res.headers.get("cache-control")).toBe("no-store");
        expect(await res.json()).toEqual({ error: "Order not found" });
      }
    }
    expect(await everything()).toEqual(before);
  });

  it("refuses a missing, malformed or unknown session with 401, and nothing happens", async () => {
    const { orderId } = await paidOrder();
    const before = await everything();
    for (const cookie of [null, "conticx_guest=not-a-credential", "conticx_guest=", forgedCookie()]) {
      expect((await readRefund(orderId, cookie)).status).toBe(401);
      expect((await askRefund(orderId, cookie)).status).toBe(401);
    }
    expect(await everything()).toEqual(before);
  });

  it("refuses the owner's own request from any other origin", async () => {
    const { orderId, cookie } = await paidOrder();
    const before = await everything();
    for (const origin of [null, "null", "not a url", "http://localhost:3000", "https://localhost", "http://evil.example"]) {
      expect((await askRefund(orderId, cookie, origin)).status).toBe(403);
    }
    expect(await everything()).toEqual(before);
  });

  it("keeps the limit: 20 requests per guest, then 429 before Stripe or the books are asked", async () => {
    const { orderId, cookie } = await paidOrder();
    const other = await paidOrder();
    const third = await paidOrder();
    delete process.env.CONTICX_RATE_LIMITS;
    try {
      for (let i = 0; i < 20; i++) expect((await askRefund(orderId, cookie)).status).not.toBe(429);
      const before = await everything();
      const res = await askRefund(orderId, cookie);
      expect(res.status).toBe(429);
      expect(Number(res.headers.get("retry-after"))).toBeGreaterThan(0);
      expect(await everything()).toEqual(before);

      // Another guest at the same address still can, until the address has had 40.
      for (let i = 0; i < 20; i++) expect((await askRefund(other.orderId, other.cookie)).status).not.toBe(429);
      expect((await askRefund(third.orderId, third.cookie)).status).toBe(429);
      // A stranger learns nothing about limits.
      expect((await askRefund(orderId, third.cookie)).status).toBe(404);
    } finally {
      process.env.CONTICX_RATE_LIMITS = "off";
    }
  });

  it("bounds how often what can be returned is read", async () => {
    const { orderId, cookie } = await paidOrder();
    delete process.env.CONTICX_RATE_LIMITS;
    try {
      for (let i = 0; i < 40; i++) expect((await readRefund(orderId, cookie)).status).toBe(200);
      expect((await readRefund(orderId, cookie)).status).toBe(429);
    } finally {
      process.env.CONTICX_RATE_LIMITS = "off";
    }
  });
});

describe("the organizer view is disabled", () => {
  it("renders the organizer view as not-found without reading anything", async () => {
    await seedExpiredHold();
    const before = await snapshot();
    const calls = providerCalls();

    expect(() => AdminPage()).toThrow(/NEXT_HTTP_ERROR_FALLBACK;404|NEXT_NOT_FOUND/);

    expect(providerCalls()).toBe(calls);
    expect(await snapshot()).toBe(before);
  });
});

describe("provider webhooks stay independent of guest cookies", () => {
  it("applies an authenticated webhook to a guest's order with no cookie present", async () => {
    const { orderId, paymentId } = await createOwnedOrder();
    getFake().pay(paymentId);

    const res = await webhook(signedEvent({ paymentId }));

    expect(res.status).toBe(200);
    expect((await r.get<Order>(`order:${orderId}`))!.status).toBe("succeeded");
  });
});
