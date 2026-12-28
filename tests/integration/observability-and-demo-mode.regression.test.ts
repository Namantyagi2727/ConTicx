import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { POST as createOrderRoute, GET as listOrdersRoute } from "@/app/api/orders/route";
import { GET as readOrderRoute } from "@/app/api/orders/[id]/route";
import { GET as orderStatusRoute } from "@/app/api/orders/[id]/status/route";
import { POST as guestSessionRoute } from "@/app/api/guest-session/route";
import { POST as webhookRoute } from "@/app/api/webhooks/stripe/route";
import EventPage from "@/app/events/[id]/page";
import { closeDb } from "@/lib/db";
import type { Order } from "@/lib/types";
import { getFake } from "../setup/integration";
import { TEST_STRIPE_SECRET_KEY, TEST_STRIPE_WEBHOOK_SECRET } from "../setup/constants";
import { failRedisCommand } from "../helpers/faults";
import { makeTestRedis, snapshotRedis } from "../helpers/redis";
import { createOwnedOrder, guestRequest, newGuest, orderRequest } from "../helpers/guest";
import { eventBody, makeWebhookRequest, signedEvent, signWebhookBody } from "../helpers/webhook";

// Two things: what the booking, status and webhook routes write to the log
// (enough to follow a request, never an id or secret that opens something),
// and browse-only mode, where every booking route refuses before any work.

const r = makeTestRedis();

type Line = Record<string, unknown>;
let lines: Line[] = [];
let raw: string[] = [];

beforeEach(() => {
  lines = [];
  raw = [];
  const capture = (...args: unknown[]) => {
    const text = args.map(String).join(" ");
    raw.push(text);
    try {
      lines.push(JSON.parse(text));
    } catch {
      /* not a structured line */
    }
  };
  vi.spyOn(console, "log").mockImplementation(capture);
  vi.spyOn(console, "warn").mockImplementation(capture);
  vi.spyOn(console, "error").mockImplementation(capture);
});

afterEach(() => vi.restoreAllMocks());

function requestLines(op: string): Line[] {
  return lines.filter((l) => l.event === "request" && l.op === op);
}

// Everything secret that the flow handles must be absent from every log line.
function expectNoSecrets(secrets: (string | undefined)[]) {
  const all = raw.join("\n");
  for (const s of [...secrets, TEST_STRIPE_SECRET_KEY, TEST_STRIPE_WEBHOOK_SECRET]) {
    if (s) expect(all).not.toContain(s);
  }
  expect(all).not.toMatch(/conticx_guest=|_secret_|"ownerHash"|"clientSecret"|"attemptId"/);
}

describe("structured request logs", () => {
  it("logs a booking with request id, outcome, and duration — and no secrets", async () => {
    const guest = await newGuest();
    const attemptId = randomUUID();
    const res = await createOrderRoute(
      orderRequest(guest, { eventId: "midnight-parade", tierName: "VIP", quantity: 1, attemptId })
    );
    const body = await res.json();
    const order = (await r.get<Order>(`order:${body.orderId}`))!;

    const [line] = requestLines("booking.create");
    expect(line).toMatchObject({
      level: "info",
      outcome: "ready",
      status: 200,
      orderId: order.id,
      eventId: "midnight-parade",
      replayed: false,
    });
    expect(line.requestId).toMatch(/^req_/);
    expect(res.headers.get("x-request-id")).toBe(line.requestId);
    expect(typeof line.durationMs).toBe("number");
    expect(line.requestId).not.toBe(attemptId);
    expectNoSecrets([guest.split("=")[1], order.ownerHash, body.clientSecret, attemptId, order.paymentId]);
  });

  it("logs failures with a safe outcome and no order details for unauthorized callers", async () => {
    const owned = await createOwnedOrder();
    lines = [];
    raw = [];
    const stranger = await newGuest();

    const noSession = await createOrderRoute(orderRequest(null));
    const foreign = await orderStatusRoute(
      guestRequest(`/api/orders/${owned.orderId}/status`, { cookie: stranger }),
      { params: Promise.resolve({ id: owned.orderId }) }
    );

    expect(noSession.status).toBe(401);
    expect(requestLines("booking.create")[0]).toMatchObject({ outcome: "unauthorized", status: 401 });
    expect(foreign.status).toBe(404);
    const statusLine = requestLines("order.status")[0];
    expect(statusLine).toMatchObject({ outcome: "not_found", status: 404 });
    expect(statusLine).not.toHaveProperty("orderId");
    expect(foreign.headers.get("x-request-id")).toBe(statusLine.requestId);
    expectNoSecrets([stranger.split("=")[1], owned.cookie.split("=")[1]]);
  });

  it("logs an owned status refresh with the order's outcome", async () => {
    const { orderId, paymentId, cookie } = await createOwnedOrder();
    getFake().pay(paymentId);
    lines = [];
    await orderStatusRoute(guestRequest(`/api/orders/${orderId}/status`, { cookie }), {
      params: Promise.resolve({ id: orderId }),
    });
    expect(requestLines("order.status")[0]).toMatchObject({ orderId, outcome: "succeeded", status: 200 });
  });

  it("logs a Redis error by class only, never its message", async () => {
    const guest = await newGuest();
    const restore = failRedisCommand((b) => b.includes("ORDER['PAYMENTID'] = PAYMENTID"));
    const res = await createOrderRoute(orderRequest(guest));
    restore();
    expect(res.status).toBe(202);
    const [line] = requestLines("booking.create");
    expect(line).toMatchObject({ outcome: "processing", reason: "payment_setup_error", errorKind: "UpstashError" });
    expect(raw.join("\n")).not.toContain("injected redis failure");
    expectNoSecrets([getFake().allPayments()[0].id]);
  });

  it("logs a Postgres error without its message, address or password", async () => {
    const guest = await newGuest();
    const url = process.env.DATABASE_URL;
    await closeDb();
    process.env.DATABASE_URL = "postgres://someuser:hidden-password@127.0.0.1:1/conticx_test";
    try {
      const res = await createOrderRoute(orderRequest(guest));
      expect(res.status).toBe(503);
      expect(await res.text()).not.toMatch(/someuser|hidden-password|127\.0\.0\.1/);
    } finally {
      await closeDb();
      process.env.DATABASE_URL = url;
    }
    expect(requestLines("booking.create")[0]).toMatchObject({ status: 503, reason: "installation_check_failed" });
    expect(raw.join("\n")).not.toMatch(/someuser|hidden-password|127\.0\.0\.1|ECONNREFUSED/);
  });

  it("logs webhooks without bodies or signatures, and the event id only once authenticated", async () => {
    const { paymentId } = await createOwnedOrder();
    getFake().pay(paymentId);
    lines = [];
    raw = [];
    const eventId = `evt_${randomUUID()}`;
    const body = eventBody({ paymentId, id: eventId });
    const signature = signWebhookBody(body);
    const forgedSignature = signature.replace(/v1=.*/, `v1=${"0".repeat(64)}`);

    await webhookRoute(makeWebhookRequest(body, forgedSignature));
    await webhookRoute(makeWebhookRequest(body, signature));

    const [forged, valid] = requestLines("webhook.receive");
    expect(forged).toMatchObject({ outcome: "unauthorized", status: 401, reason: "signature_invalid" });
    expect(forged).not.toHaveProperty("webhookEventId");
    expect(valid).toMatchObject({ status: 200, webhookEventId: eventId });
    const all = raw.join("\n");
    expect(all).not.toContain(signature.split("v1=")[1]);
    expect(all).not.toContain("payment_intent");
    expect(all).not.toContain(TEST_STRIPE_WEBHOOK_SECRET);
    expect(all).not.toContain(paymentId);
  });

  it("keeps booking behaviour unchanged when the log sink throws", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {
      throw new Error("sink down");
    });
    const guest = await newGuest();
    const res = await createOrderRoute(orderRequest(guest));
    expect(res.status).toBe(200);
    expect(await r.keys("order:*")).toHaveLength(1);
    expect(getFake().allPayments()).toHaveLength(1);
  });
});

describe("browse-only demo mode", () => {
  beforeEach(() => {
    process.env.CONTICX_MODE = "browse-only";
  });
  afterEach(() => {
    process.env.CONTICX_MODE = "full";
  });

  it("refuses every booking, order, ticket, and webhook entry point before any work", async () => {
    // An expired hold any expiry pass would act on, created in full mode.
    process.env.CONTICX_MODE = "full";
    const { orderId, paymentId, cookie } = await createOwnedOrder();
    const order = (await r.get<Order>(`order:${orderId}`))!;
    order.holdExpiresAt = Date.now() - 60_000;
    await r.set(`order:${orderId}`, order);
    await r.zadd("pending_holds", { score: order.holdExpiresAt, member: orderId });
    process.env.CONTICX_MODE = "browse-only";
    const before = await snapshotRedis(r);
    const calls = getFake().calls.length;
    const params = { params: Promise.resolve({ id: orderId }) };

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
      expect((await res.json()).code).toBe("browse_only");
    }
    expect(await snapshotRedis(r)).toBe(before);
    expect(getFake().calls.length).toBe(calls);
  });

  it("treats an unset or unknown mode as browse-only", async () => {
    for (const value of [undefined, "", "FULL", "true"]) {
      if (value === undefined) delete process.env.CONTICX_MODE;
      else process.env.CONTICX_MODE = value;
      const res = await guestSessionRoute(guestRequest("/api/guest-session", { method: "POST" }));
      expect(res.status).toBe(503);
    }
    expect(await r.keys("*")).toEqual([]);
  });

  it("renders event pages without reading inventory or calling the provider", async () => {
    process.env.CONTICX_MODE = "full";
    const { orderId } = await createOwnedOrder();
    const order = (await r.get<Order>(`order:${orderId}`))!;
    order.holdExpiresAt = Date.now() - 60_000;
    await r.set(`order:${orderId}`, order);
    await r.zadd("pending_holds", { score: order.holdExpiresAt, member: orderId });
    await r.del("inventory:neon-nights:GA", "inventory_init:neon-nights:GA");
    process.env.CONTICX_MODE = "browse-only";
    const before = await snapshotRedis(r);
    const calls = getFake().calls.length;

    await EventPage({ params: Promise.resolve({ id: "neon-nights" }) });

    expect(await snapshotRedis(r)).toBe(before); // no expiry, no counter seeded
    expect(getFake().calls.length).toBe(calls);

    // Control: the same page in full mode does read (and seed) inventory.
    process.env.CONTICX_MODE = "full";
    await EventPage({ params: Promise.resolve({ id: "neon-nights" }) });
    expect(await r.exists("inventory:neon-nights:GA")).toBe(1);
  });
});
