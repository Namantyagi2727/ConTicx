// Settings. Booking runs in Stripe's test mode only: live or missing keys, a
// Stripe address that isn't this machine, a missing database or a bad
// namespace refuse every booking route before Redis, Postgres or Stripe is
// asked anything. The namespace keeps this app's Redis data apart from
// whatever else is in the same database.

import { randomUUID } from "node:crypto";
import net from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST as guestSessionRoute } from "@/app/api/guest-session/route";
import { GET as listOrdersRoute, POST as createOrderRoute } from "@/app/api/orders/route";
import { GET as readOrderRoute } from "@/app/api/orders/[id]/route";
import { GET as orderStatusRoute } from "@/app/api/orders/[id]/status/route";
import { POST as webhookRoute } from "@/app/api/webhooks/stripe/route";
import EventPage from "@/app/events/[id]/page";
import { register } from "@/instrumentation";
import { testPaymentsConfigured } from "@/lib/app-mode";
import { closeDb } from "@/lib/db";
import { forgetInstallation } from "@/lib/installation";
import type { Order } from "@/lib/types";
import { adminDb } from "../helpers/database";
import { rejectRequests } from "../helpers/faults";
import { createOwnedOrder, guestRequest, newGuest, orderRequest } from "../helpers/guest";
import { makeTestRedis, snapshotRedis } from "../helpers/redis";
import { signedEvent } from "../helpers/webhook";
import { getFake } from "../setup/integration";

const r = makeTestRedis();
const SETTINGS = [
  "CONTICX_REDIS_PREFIX",
  "DATABASE_URL",
  "NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY",
  "SOME_OTHER_NAME",
  "STRIPE_API_BASE",
  "STRIPE_SECRET_KEY",
];
const good = Object.fromEntries(SETTINGS.map((name) => [name, process.env[name]]));

function set(settings: Record<string, string | undefined>): void {
  for (const [name, value] of Object.entries(settings)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
}

afterEach(() => {
  vi.restoreAllMocks();
  set(good);
});

// Counts everything that leaves the app while `run` runs. Redis and Stripe go
// through fetch. Postgres opens a socket, and with no connection left open
// from before, it can't be asked anything without a new one.
async function countingCalls(run: () => Promise<void>): Promise<{ fetches: number; sockets: number }> {
  await closeDb();
  const previous = globalThis.fetch;
  let fetches = 0;
  globalThis.fetch = (input, init) => {
    fetches++;
    return previous(input, init);
  };
  const connect = vi.spyOn(net.Socket.prototype, "connect");
  try {
    await run();
    return { fetches, sockets: connect.mock.calls.length };
  } finally {
    connect.mockRestore();
    globalThis.fetch = previous;
  }
}

describe("refused settings", () => {
  const cases: [string, Record<string, string | undefined>][] = [
    ["a live secret key", { STRIPE_SECRET_KEY: "sk_live_x" }],
    ["a live restricted key", { STRIPE_SECRET_KEY: "rk_live_x" }],
    ["a live publishable key", { NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY: "pk_live_x" }],
    ["no secret key", { STRIPE_SECRET_KEY: undefined }],
    ["no publishable key", { NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY: undefined }],
    ["a Stripe address on another machine", { STRIPE_API_BASE: "http://stripe.example" }],
    ["no database", { DATABASE_URL: undefined }],
    ["a bad namespace", { CONTICX_REDIS_PREFIX: "Bad Prefix!" }],
  ];

  it.each(cases)("with %s, no route asks Redis, Postgres or Stripe anything", async (_name, settings) => {
    const { orderId, paymentId, cookie } = await createOwnedOrder();
    getFake().pay(paymentId);
    const before = await snapshotRedis(r);
    const params = { params: Promise.resolve({ id: orderId }) };
    set(settings);

    const calls = await countingCalls(async () => {
      const responses = [
        await guestSessionRoute(guestRequest("/api/guest-session", { method: "POST" })),
        await createOrderRoute(orderRequest(cookie)),
        await listOrdersRoute(guestRequest("/api/orders", { cookie })),
        await readOrderRoute(guestRequest(`/api/orders/${orderId}`, { cookie }), params),
        await orderStatusRoute(guestRequest(`/api/orders/${orderId}/status`, { cookie }), params),
        await webhookRoute(signedEvent({ paymentId })),
      ];
      for (const res of responses) {
        expect(res.status).toBe(503);
        expect((await res.json()).code).toBe("payments_unavailable");
        expect(res.headers.get("set-cookie")).toBeNull();
      }
      await EventPage({ params: Promise.resolve({ id: "neon-nights" }) });
    });

    expect(calls).toEqual({ fetches: 0, sockets: 0 });
    set(good);
    expect(await snapshotRedis(r)).toBe(before);
  });

  it("counts both kinds of call when the settings are fine", async () => {
    const guest = await newGuest();
    const calls = await countingCalls(async () => {
      expect((await createOrderRoute(orderRequest(guest))).status).toBe(200);
    });
    expect(calls.fetches).toBeGreaterThan(0);
    expect(calls.sockets).toBeGreaterThan(0);
  });

  it("accepts test keys only, and a stand-in for Stripe only on this machine", () => {
    const table: [string | undefined, string | undefined, string | undefined, boolean][] = [
      [undefined, "sk_test_x", "pk_test_x", true],
      ["", "rk_test_x", "pk_test_x", true],
      ["http://127.0.0.1:38171", "sk_test_x", "pk_test_x", true],
      ["http://localhost:38171/", "sk_test_x", "pk_test_x", true],
      ["https://127.0.0.1:38171", "sk_test_x", "pk_test_x", false],
      ["http://127.0.0.1:38171/v1", "sk_test_x", "pk_test_x", false],
      ["http://127.0.0.1.evil.example", "sk_test_x", "pk_test_x", false],
      ["https://api.stripe.com", "sk_test_x", "pk_test_x", false],
      ["not a url", "sk_test_x", "pk_test_x", false],
      [undefined, "sk_live_x", "pk_test_x", false],
      [undefined, "rk_live_x", "pk_test_x", false],
      [undefined, "pk_test_x", "pk_test_x", false],
      [undefined, "", "pk_test_x", false],
      [undefined, "sk_test_x", "pk_live_x", false],
      [undefined, "sk_test_x", "sk_test_x", false],
      [undefined, "sk_test_x", "", false],
    ];
    for (const [base, secret, publishable, expected] of table) {
      set({ STRIPE_API_BASE: base, STRIPE_SECRET_KEY: secret, NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY: publishable });
      expect([base, secret, publishable, testPaymentsConfigured()]).toEqual([base, secret, publishable, expected]);
    }
  });

  it("does not start with a live key under any name, and names only the setting", () => {
    expect(() => register()).not.toThrow();
    for (const key of ["sk_live_x", "rk_live_x", "pk_live_x", " sk_live_x"]) {
      set({ SOME_OTHER_NAME: key });
      let message = "";
      try {
        register();
      } catch (err) {
        message = (err as Error).message;
      }
      expect(message).toContain("SOME_OTHER_NAME");
      expect(message).not.toContain("_live_");
    }
  });
});

describe("a server restarted with another Stripe account", () => {
  it("makes no payment for a booking that was started before", async () => {
    const guest = await newGuest();
    const booking = { eventId: "midnight-parade", tierName: "VIP", quantity: 1, attemptId: randomUUID() };
    const restore = rejectRequests((url) => url.endsWith("/v1/payment_intents"));
    const first = await createOrderRoute(orderRequest(guest, booking));
    restore();
    expect(first.status).toBe(202); // the seat is held, no payment exists yet

    forgetInstallation(); // as after a restart
    getFake().accountId = "acct_other";
    const retry = await createOrderRoute(orderRequest(guest, booking));

    expect(getFake().createCalls()).toHaveLength(0);
    expect(await retry.text()).not.toContain("_secret_");
  });
});

describe("a Stripe account that settles in another currency", () => {
  it("takes no booking: no order, no seat, no payment", async () => {
    const guest = await newGuest();
    getFake().accountCurrency = "eur";
    const before = await snapshotRedis(r);

    const res = await createOrderRoute(orderRequest(guest));

    expect(res.status).toBe(503);
    expect((await res.json()).code).toBe("payments_unavailable");
    expect(getFake().createCalls()).toHaveLength(0);
    expect(await adminDb()`select 1 from conticx.payment_order`).toHaveLength(0);
    expect((await r.keys("*")).filter((k) => /^(order|installation|guest_orders|booking_attempt):?/.test(k))).toEqual([]);
    expect(await snapshotRedis(r)).toBe(before);

    getFake().accountCurrency = "usd";
    expect((await createOrderRoute(orderRequest(guest))).status).toBe(200);
  });
});

describe("Redis namespace", () => {
  async function outside(prefix: string): Promise<string> {
    const keys = (await r.keys("*")).filter((k) => !k.startsWith(`${prefix}:`)).sort();
    const values = await Promise.all(keys.map((k) => r.get(k)));
    return JSON.stringify(keys.map((k, i) => [k, values[i]]));
  }

  beforeEach(async () => {
    // Older data in the same database: one seat left, and an order.
    await r.set("inventory:midnight-parade:VIP", 1);
    await r.set("order:legacy-1", JSON.stringify({ id: "legacy-1", status: "pending" }));
  });

  it("keeps a whole booking inside the namespace and touches no other key", async () => {
    const before = await outside("demo1");
    process.env.CONTICX_REDIS_PREFIX = "demo1";

    const guest = await newGuest();
    const res = await createOrderRoute(
      orderRequest(guest, { eventId: "midnight-parade", tierName: "VIP", quantity: 2 })
    );
    expect(res.status).toBe(200); // the counter outside, with one seat, doesn't count here
    const { orderId } = await res.json();
    getFake().pay((await r.get<Order>(`demo1:order:${orderId}`))!.paymentId!);
    const status = await orderStatusRoute(guestRequest(`/api/orders/${orderId}/status`, { cookie: guest }), {
      params: Promise.resolve({ id: orderId }),
    });
    expect((await status.json()).status).toBe("succeeded");
    const listed = await (await listOrdersRoute(guestRequest("/api/orders", { cookie: guest }))).json();
    expect(listed.orders.map((o: { id: string }) => o.id)).toEqual([orderId]);

    expect(await outside("demo1")).toBe(before);
    expect(await r.get("demo1:inventory:midnight-parade:VIP")).toBe(8);
    const created = (await r.keys("demo1:*")).map((k) => k.split(":")[1]);
    expect(new Set(created)).toEqual(
      new Set(["guest_session", "order", "inventory", "inventory_init", "guest_orders", "booking_attempt", "demand", "installation"])
    );
  });

  it("does not see sessions from outside the namespace", async () => {
    const guest = await newGuest();
    process.env.CONTICX_REDIS_PREFIX = "demo1";
    expect((await listOrdersRoute(guestRequest("/api/orders", { cookie: guest }))).status).toBe(401);
  });

  it("takes no booking when the database belongs to another namespace", async () => {
    await r.set("inventory:midnight-parade:VIP", 5);
    await createOwnedOrder(); // claims the database for "no prefix"
    process.env.CONTICX_REDIS_PREFIX = "demo1";
    const guest = await newGuest();
    const before = await snapshotRedis(r);

    const res = await createOrderRoute(orderRequest(guest));

    expect(res.status).toBe(503);
    expect((await res.json()).code).toBe("payments_unavailable");
    expect(await snapshotRedis(r)).toBe(before);
    expect(getFake().createCalls()).toHaveLength(1);
  });
});
