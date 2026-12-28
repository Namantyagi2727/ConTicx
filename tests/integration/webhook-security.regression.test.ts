import { afterEach, describe, expect, it, vi } from "vitest";
import { createHmac, randomUUID } from "node:crypto";
import { POST as webhook } from "@/app/api/webhooks/stripe/route";
import { closeDb } from "@/lib/db";
import { forgetInstallation, installationMatches } from "@/lib/installation";
import { openPaymentOrder, savePaymentId } from "@/lib/payment-orders";
import { attachPaymentId, getReconciliationFlag, reserveAndCreateOrder, updateOrderStatus } from "@/lib/store";
import type { Order } from "@/lib/types";
import { readBoundedBody } from "@/lib/webhook-security";
import { getFake } from "../setup/integration";
import { accountTotals, bookedMovements } from "../helpers/books";
import { failRedisCommand } from "../helpers/faults";
import { createOwnedOrder } from "../helpers/guest";
import { makeOrder } from "../helpers/orders";
import { makeTestRedis, snapshotRedis } from "../helpers/redis";
import { eventBody, makeWebhookRequest, signedEvent, signWebhookBody } from "../helpers/webhook";
import {
  TEST_DATABASE_URL,
  TEST_REDIS_URL,
  TEST_STRIPE_API_BASE,
  TEST_STRIPE_WEBHOOK_SECRET,
} from "../setup/constants";

// Stripe's messages: refused unless signed, and even then only a hint to read
// the payment again. Signatures come from our own signer (tests/helpers/webhook),
// never from the package that checks them.

const SECRET = TEST_STRIPE_WEBHOOK_SECRET;
const INV_KEY = "inventory:midnight-parade:VIP";
const MAX_BODY = 256 * 1024;
const r = makeTestRedis();

afterEach(() => {
  process.env.STRIPE_WEBHOOK_SECRET = SECRET;
  delete process.env.STRIPE_TIMEOUT_MS;
  vi.restoreAllMocks();
});

const nowSeconds = () => Math.floor(Date.now() / 1000);

// The hex digest alone, to build headers by hand.
function digest(body: string, secret = SECRET, timestamp = nowSeconds()): string {
  return signWebhookBody(body, secret, timestamp).split("v1=")[1];
}

function signedRaw(rawBody: string): Request {
  return makeWebhookRequest(rawBody, signWebhookBody(rawBody));
}

async function statusOf(orderId: string): Promise<string> {
  return (await r.get<Order>(`order:${orderId}`))!.status;
}

async function counter(): Promise<number> {
  return (await r.get<number>(INV_KEY))!;
}

async function marked(eventId: string): Promise<boolean> {
  return (await r.exists(`webhook_event:${eventId}`)) === 1;
}

function paymentReads(): number {
  return getFake().calls.filter((c) => c.method === "GET" && c.path.startsWith("/v1/payment_intents/")).length;
}

// Counts requests to Redis and to the stand-in for Stripe.
function countRequests(): { redis: number; stripe: number; dispose: () => void } {
  const previous = globalThis.fetch;
  const counts = { redis: 0, stripe: 0, dispose: () => void (globalThis.fetch = previous) };
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.startsWith(TEST_REDIS_URL)) counts.redis++;
    if (url.startsWith(TEST_STRIPE_API_BASE)) counts.stripe++;
    return previous(input, init);
  }) as typeof fetch;
  return counts;
}

// An order that is paid at Stripe, and a message about it under the given
// signature: refused before Redis or Stripe is asked, and nothing changes.
async function expectRefused(sign: (body: string) => string | undefined): Promise<void> {
  const { orderId, paymentId } = await createOwnedOrder();
  getFake().pay(paymentId);
  const body = eventBody({ paymentId });
  const before = await snapshotRedis(r);
  const requests = countRequests();
  let res: Response;
  try {
    res = await webhook(makeWebhookRequest(body, sign(body)));
  } finally {
    requests.dispose();
  }
  expect(res.status).toBe(401);
  expect(requests).toMatchObject({ redis: 0, stripe: 0 });
  expect(await snapshotRedis(r)).toBe(before);
  expect(await statusOf(orderId)).toBe("pending");
}

// ---------------------------------------------------------------------------

describe("[regression] webhook signature verification (fail-closed)", () => {
  it("accepts a valid signature over the exact raw bytes and marks succeeded once", async () => {
    const { orderId, paymentId } = await createOwnedOrder();
    getFake().pay(paymentId);
    const before = await counter();

    const res = await webhook(signedEvent({ paymentId }));

    expect(res.status).toBe(200);
    expect((await res.json()).status).toBe("succeeded");
    expect(await statusOf(orderId)).toBe("succeeded");
    expect(await counter()).toBe(before); // succeeded keeps the seat
  });

  it("rejects a missing signature before any Redis or Stripe call", async () => {
    await expectRefused(() => undefined);
  });

  it.each<[string, (body: string) => string]>([
    ["a header that is not a signature", () => "z".repeat(128)],
    ["a digest that is too short", () => `t=${nowSeconds()},v1=${"ab".repeat(20)}`],
    ["a digest that is not hex", () => `t=${nowSeconds()},v1=${"g".repeat(64)}`],
    ["an empty digest", () => `t=${nowSeconds()},v1=`],
    ["a well-formed digest made with another secret", (b) => signWebhookBody(b, "whsec_not_the_secret")],
    ["a digest without its timestamp", (b) => `v1=${digest(b)}`],
    ["a digest over the body alone, without the timestamp in it", (b) =>
      `t=${nowSeconds()},v1=${createHmac("sha256", SECRET).update(b).digest("hex")}`],
  ])("rejects %s", async (_, sign) => {
    await expectRefused(sign);
  });

  it("returns 503 when the signing secret is not configured, with no change", async () => {
    const { orderId, paymentId } = await createOwnedOrder();
    getFake().pay(paymentId);
    delete process.env.STRIPE_WEBHOOK_SECRET;

    const res = await webhook(signedEvent({ paymentId }));

    expect(res.status).toBe(503);
    expect(await statusOf(orderId)).toBe("pending");
  });

  it("rejects body tampering: a signature for the original body fails on an altered body", async () => {
    const { paymentId: other } = await createOwnedOrder();
    // Signed for one payment, sent for another.
    await expectRefused(() => signWebhookBody(eventBody({ paymentId: other })));
  });

  it("rejects a whitespace change: the signature covers the exact bytes", async () => {
    const { orderId, paymentId } = await createOwnedOrder();
    getFake().pay(paymentId);
    const compact = eventBody({ paymentId });
    const pretty = JSON.stringify(JSON.parse(compact), null, 2);

    const res = await webhook(makeWebhookRequest(pretty, signWebhookBody(compact)));

    expect(res.status).toBe(401);
    expect(await statusOf(orderId)).toBe("pending");
  });
});

describe("what Stripe's signature adds", () => {
  it("refuses a genuine message that is replayed later", async () => {
    await expectRefused((b) => signWebhookBody(b, SECRET, nowSeconds() - 6 * 60));
  });

  it("refuses an old message with a fresh timestamp put on it", async () => {
    await expectRefused((b) => `t=${nowSeconds()},v1=${digest(b, SECRET, nowSeconds() - 6 * 60)}`);
  });

  it("accepts a message that was a few minutes on its way", async () => {
    const { orderId, paymentId } = await createOwnedOrder();
    getFake().pay(paymentId);
    const body = eventBody({ paymentId });
    const res = await webhook(makeWebhookRequest(body, signWebhookBody(body, SECRET, nowSeconds() - 4 * 60)));
    expect(res.status).toBe(200);
    expect(await statusOf(orderId)).toBe("succeeded");
  });

  it("accepts several v1 values when one is right, as while a secret is being replaced", async () => {
    const { orderId, paymentId } = await createOwnedOrder();
    getFake().pay(paymentId);
    const body = eventBody({ paymentId });
    const t = nowSeconds();
    const header = `t=${t},v1=${digest(body, "whsec_other", t)},v1=${digest(body, SECRET, t)}`;
    const res = await webhook(makeWebhookRequest(body, header));
    expect(res.status).toBe(200);
    expect(await statusOf(orderId)).toBe("succeeded");
  });

  it("refuses several v1 values when none is right", async () => {
    await expectRefused((b) => `t=${nowSeconds()},v1=${digest(b, "whsec_one")},v1=${digest(b, "whsec_two")}`);
  });

  it("refuses a v0 value, alone or beside a wrong v1", async () => {
    await expectRefused((b) => `t=${nowSeconds()},v0=${digest(b)}`);
    await expectRefused((b) => `t=${nowSeconds()},v0=${digest(b)},v1=${digest(b, "whsec_other")}`);
  });

  it("refuses a live message, even a signed one, before asking Redis or Stripe", async () => {
    const { orderId, paymentId } = await createOwnedOrder();
    getFake().pay(paymentId);
    const unlabelled = eventBody({ paymentId }).replace('"livemode":false,', "");
    expect(unlabelled).not.toContain("livemode");
    const requests = countRequests();
    try {
      for (const request of [signedEvent({ paymentId, livemode: true }), signedRaw(unlabelled)]) {
        expect((await webhook(request)).status).toBe(400);
      }
      expect(requests).toMatchObject({ redis: 0, stripe: 0 });
    } finally {
      requests.dispose();
    }
    expect(await statusOf(orderId)).toBe("pending");
  });
});

describe("the body is bounded", () => {
  // Hands out 16 KB pieces for ever and counts them.
  function endlessBody() {
    const seen = { pieces: 0, cancelled: false };
    const stream = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          seen.pieces++;
          controller.enqueue(new Uint8Array(16 * 1024));
        },
        cancel() {
          seen.cancelled = true;
        },
      },
      { highWaterMark: 0 }
    );
    return { seen, stream };
  }

  it("answers 413 to a body that says it is too large, without reading it", async () => {
    const { seen, stream } = endlessBody();
    const res = await webhook(
      new Request("http://localhost/api/webhooks/stripe", {
        method: "POST",
        headers: { "content-length": String(MAX_BODY + 1), "stripe-signature": "t=1,v1=00" },
        body: stream,
        duplex: "half",
      } as RequestInit)
    );
    expect(res.status).toBe(413);
    expect(seen.pieces).toBe(0);
  });

  it("stops reading a body without a declared length once it passes the limit", async () => {
    const { seen, stream } = endlessBody();
    const requests = countRequests();
    try {
      const res = await webhook(
        new Request("http://localhost/api/webhooks/stripe", {
          method: "POST",
          body: stream,
          duplex: "half",
        } as RequestInit)
      );
      expect(res.status).toBe(413);
      expect(requests).toMatchObject({ redis: 0, stripe: 0 });
    } finally {
      requests.dispose();
    }
    expect(seen.pieces).toBe(MAX_BODY / (16 * 1024) + 1);
    expect(seen.cancelled).toBe(true);
  });

  it("returns the exact bytes up to the limit, and nothing one byte over it", async () => {
    const post = (body: string) => new Request("http://localhost/", { method: "POST", body });
    expect((await readBoundedBody(post("x".repeat(100)), 100))?.toString()).toBe("x".repeat(100));
    expect(await readBoundedBody(post("x".repeat(101)), 100)).toBeNull();
    expect((await readBoundedBody(new Request("http://localhost/", { method: "POST" }), 100))?.length).toBe(0);
  });
});

describe("[regression] webhook payload validation (after authentication)", () => {
  it.each([
    ["broken JSON", "{not valid json"],
    ["JSON that is no message", "null"],
    ["a list", "[]"],
    ["no event id", JSON.stringify({ type: "payment_intent.succeeded", livemode: false, data: { object: { id: "pi_x" } } })],
    ["no type", JSON.stringify({ id: "evt_1", livemode: false, data: { object: { id: "pi_x" } } })],
    ["no payment", JSON.stringify({ id: "evt_1", type: "payment_intent.succeeded", livemode: false })],
  ])("rejects a signed body with %s with 400", async (_, raw) => {
    const res = await webhook(signedRaw(raw));
    expect(res.status).toBe(400);
    expect(getFake().calls).toHaveLength(0);
  });

  it.each(["../../etc/passwd", "pi_x/../../refunds", "pi_x?expand=1", "ch_1", "", `pi_${"x".repeat(200)}`])(
    "never puts a payment id like %j into a Stripe URL",
    async (paymentId) => {
      const res = await webhook(signedEvent({ paymentId }));
      expect(res.status).toBe(400);
      expect(getFake().calls).toHaveLength(0);
    }
  );

  it("acknowledges a signed message of another kind with 200 and no mutation", async () => {
    const { orderId, paymentId } = await createOwnedOrder();
    getFake().pay(paymentId);
    const calls = getFake().calls.length;
    for (const type of ["charge.dispute.created", "payout.paid", "payment_intent.created"]) {
      const res = await webhook(signedEvent({ paymentId, type }));
      expect(res.status).toBe(200);
      expect((await res.json()).reason).toBe("unsupported_event");
    }
    expect(getFake().calls).toHaveLength(calls);
    expect(await statusOf(orderId)).toBe("pending");
    expect(await bookedMovements()).toEqual([]);
  });

  it.each(["charge.updated", "charge.refunded", "refund.created", "refund.updated", "refund.failed"])(
    "takes %s as a reason to look at its payment, and refuses one that names none",
    async (type) => {
      const { orderId, paymentId } = await createOwnedOrder();
      getFake().pay(paymentId);
      const about = (object: unknown) => signedRaw(JSON.stringify({ id: `evt_${randomUUID()}`, type, livemode: false, data: { object } }));
      expect((await webhook(about({ id: "x_1", object: type.split(".")[0], payment_intent: null }))).status).toBe(400);
      expect(await statusOf(orderId)).toBe("pending");
      expect((await webhook(about({ id: "x_1", object: type.split(".")[0], payment_intent: paymentId }))).status).toBe(200);
      expect(await statusOf(orderId)).toBe("succeeded");
    }
  );
});

describe("[regression] payment-to-order binding", () => {
  type Change = (paymentId: string) => void;
  const payment = (id: string) => getFake().getPayment(id)!;
  const wrong: [string, string, Change][] = [
    ["another payment id than asked for", "returned_payment_id_mismatch", (id) => (payment(id).id = "pi_someone_else")],
    ["another amount", "amount_mismatch", (id) => (payment(id).amount = 9999)],
    ["another currency", "currency_mismatch", (id) => (payment(id).currency = "eur")],
    ["a live payment", "live_payment", (id) => (payment(id).livemode = true)],
  ];

  it.each(wrong)("%s, paid: no ticket, and the money is flagged for a person", async (_, reason, change) => {
    const { orderId, paymentId } = await createOwnedOrder();
    const before = await counter();
    getFake().pay(paymentId);
    change(paymentId);

    const res = await webhook(signedEvent({ paymentId }));

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ handled: false, reason: "unmatched_money" });
    expect((await getReconciliationFlag(orderId))?.reason).toBe(`money_without_order_${reason}`);
    expect(await statusOf(orderId)).toBe("pending");
    expect(await counter()).toBe(before);
  });

  it.each(wrong)("%s, canceled: 422, and the seat is not freed", async (_, __, change) => {
    const { orderId, paymentId } = await createOwnedOrder();
    const before = await counter();
    payment(paymentId).status = "canceled";
    change(paymentId);
    const id = `evt_${randomUUID()}`;

    const res = await webhook(signedEvent({ id, paymentId, type: "payment_intent.canceled" }));

    expect(res.status).toBe(422);
    expect(await statusOf(orderId)).toBe("pending");
    expect(await counter()).toBe(before);
    expect(await getReconciliationFlag(orderId)).toBeNull();
    expect(await marked(id)).toBe(false);
  });

  it("rejects an unpaid payment that names an order which points at a different one with 422", async () => {
    const { orderId } = await createOwnedOrder();
    const before = await counter();
    getFake().seedPayment({ id: "pi_rogue", orderId, amount: 11000, status: "canceled" });

    const res = await webhook(signedEvent({ paymentId: "pi_rogue" }));

    expect(res.status).toBe(422);
    expect(await statusOf(orderId)).toBe("pending");
    expect(await counter()).toBe(before);
  });

  it("flags money that names an order we don't have, and creates nothing", async () => {
    const orderId = randomUUID();
    getFake().seedPayment({ id: "pi_orphan", orderId, amount: 11000, status: "succeeded" });
    const res = await webhook(signedEvent({ paymentId: "pi_orphan" }));
    expect((await res.json()).reason).toBe("unmatched_money");
    expect((await getReconciliationFlag(orderId))?.reason).toBe("money_without_order_unknown_order");
    expect(await r.zscore("reconcile_needed", orderId)).not.toBeNull();
    expect(await r.exists(`order:${orderId}`)).toBe(0);
  });

  it("answers 422 to a payment that names no order, or nothing like one, and to one Stripe doesn't know", async () => {
    getFake().seedPayment({ id: "pi_none", amount: 11000, status: "succeeded" });
    getFake().seedPayment({ id: "pi_odd", orderId: "*", amount: 11000, status: "succeeded" });
    expect(await installationMatches()).toBe(true); // the first message would claim the database
    const before = await snapshotRedis(r);
    for (const paymentId of ["pi_none", "pi_odd", "pi_not_there"]) {
      expect((await webhook(signedEvent({ paymentId }))).status).toBe(422);
    }
    expect(await snapshotRedis(r)).toBe(before);
  });

  it("returns a retryable 503 for an early message before the payment id is attached", async () => {
    const order = makeOrder();
    expect(await reserveAndCreateOrder(order, 10)).toBe("created");
    expect(await openPaymentOrder(order)).toBe("open");
    getFake().seedPayment({ id: "pi_early", orderId: order.id, amount: 11000, status: "succeeded" });
    const early = { id: "evt_early", paymentId: "pi_early" };

    const res = await webhook(signedEvent(early));

    expect(res.status).toBe(503);
    expect(await statusOf(order.id)).toBe("pending"); // no mutation
    expect(await marked("evt_early")).toBe(false);
    expect(await getReconciliationFlag(order.id)).toBeNull();
    expect(await bookedMovements()).toEqual([]);

    // The same message works once the id is there.
    expect(await savePaymentId(order.id, "pi_early")).toBe("saved");
    expect(await attachPaymentId(order.id, "pi_early")).toBe("ok");
    expect((await webhook(signedEvent(early))).status).toBe(200);
    expect(await statusOf(order.id)).toBe("succeeded");
    expect(await accountTotals()).toMatchObject({ sales: -11000, owed_to_buyers: 0 });
  });

  it("gives no ticket for a payment that only Redis knows: booked as owed to the buyer, and flagged", async () => {
    const order = makeOrder();
    await reserveAndCreateOrder(order, 10);
    await openPaymentOrder(order);
    getFake().seedPayment({ id: "pi_only_redis", orderId: order.id, amount: 11000, status: "succeeded" });
    expect(await attachPaymentId(order.id, "pi_only_redis")).toBe("ok");
    const before = await counter();

    const res = await webhook(signedEvent({ paymentId: "pi_only_redis" }));

    expect(await res.json()).toMatchObject({ handled: false, reason: "unmatched_money" });
    expect(await statusOf(order.id)).toBe("pending");
    expect(await counter()).toBe(before);
    expect(await accountTotals()).toMatchObject({ sales: 0, owed_to_buyers: -11000 });
    expect((await getReconciliationFlag(order.id))?.reason).toBe("money_without_order_not_this_orders_payment");
  });
});

describe("money the books refuse", () => {
  it("in another currency: no ticket, seats kept, flagged, and Stripe keeps sending it", async () => {
    const { orderId, paymentId } = await createOwnedOrder(undefined, 2);
    const before = await counter();
    getFake().pay(paymentId);
    const movement = getFake().allMovements()[0];
    movement.currency = "eur";
    for (let i = 0; i < 2; i++) {
      expect((await webhook(signedEvent({ id: "evt_eur", paymentId }))).status).toBe(503);
    }
    expect(await marked("evt_eur")).toBe(false);
    expect(await statusOf(orderId)).toBe("pending");
    expect(await counter()).toBe(before);
    expect(await bookedMovements()).toEqual([]);
    expect((await getReconciliationFlag(orderId))?.reason).toBe("money_not_bookable");
    expect(await r.zscore("reconcile_needed", orderId)).not.toBeNull();

    movement.currency = "usd";
    expect((await webhook(signedEvent({ id: "evt_eur", paymentId }))).status).toBe(200);
    expect(await statusOf(orderId)).toBe("succeeded");
  });

  it("for an order we don't have: flagged too, and not acknowledged", async () => {
    const orderId = randomUUID();
    getFake().seedPayment({ id: "pi_orphan", orderId, amount: 11000, status: "succeeded" });
    getFake().allMovements()[0].currency = "eur";
    expect((await webhook(signedEvent({ paymentId: "pi_orphan" }))).status).toBe(503);
    expect((await getReconciliationFlag(orderId))?.reason).toMatch(/^money_/);
    expect(await bookedMovements()).toEqual([]);
  });
});

describe("a database that belongs to another installation", () => {
  it.each<[string, () => void, () => void]>([
    ["another Stripe account's key", () => (getFake().accountId = "acct_other"), () => (getFake().accountId = "acct_fake")],
    ["an account Stripe can't show", () => (getFake().accountReturns500 = true), () => (getFake().accountReturns500 = false)],
  ])("with %s, a message is neither booked nor marked, and works once that is right", async (_, breakIt, repair) => {
    const { orderId, paymentId } = await createOwnedOrder();
    getFake().pay(paymentId);
    forgetInstallation();
    breakIt();
    const before = await snapshotRedis(r);
    const reads = paymentReads();
    expect((await webhook(signedEvent({ id: "evt_other", paymentId }))).status).toBe(503);
    expect(await snapshotRedis(r)).toBe(before);
    expect(await bookedMovements()).toEqual([]);
    expect(paymentReads()).toBe(reads);

    repair();
    expect((await webhook(signedEvent({ id: "evt_other", paymentId }))).status).toBe(200);
    expect(await statusOf(orderId)).toBe("succeeded");
  });
});

describe("[regression] justified transitions from authoritative status", () => {
  it.each([
    ["payment_intent.succeeded", "processing"],
    ["payment_intent.succeeded", "requires_action"],
    ["payment_intent.canceled", "requires_payment_method"],
  ])("does not believe a %s message while Stripe says %s", async (type, status) => {
    const { orderId, paymentId } = await createOwnedOrder();
    const before = await counter();
    getFake().getPayment(paymentId)!.status = status;

    const res = await webhook(signedEvent({ id: "evt_name_vs_state", paymentId, type }));

    expect(res.status).toBe(503); // retryable
    expect(await statusOf(orderId)).toBe("pending");
    expect(await counter()).toBe(before);
    expect(await marked("evt_name_vs_state")).toBe(false);
  });

  it("marks a verified success exactly once and treats a sequential redelivery as a duplicate", async () => {
    const { orderId, paymentId } = await createOwnedOrder();
    getFake().pay(paymentId);
    const message = { id: "evt_once", paymentId };
    const before = await counter();

    const first = await webhook(signedEvent(message));
    expect(first.status).toBe(200);
    expect(await statusOf(orderId)).toBe("succeeded");
    const readsAfterFirst = paymentReads();

    const second = await webhook(signedEvent(message));
    expect(second.status).toBe(200);
    expect((await second.json()).reason).toBe("duplicate");
    expect(paymentReads()).toBe(readsAfterFirst); // no second read
    expect(await statusOf(orderId)).toBe("succeeded");
    expect(await counter()).toBe(before);
  });

  it("keeps the seat after a declined card, and the buyer can pay with another one", async () => {
    const { orderId, paymentId } = await createOwnedOrder();
    const before = await counter();
    getFake().pay(paymentId, "declined");

    const declined = { id: "evt_declined", paymentId, type: "payment_intent.payment_failed" };
    const res = await webhook(signedEvent(declined));

    expect(res.status).toBe(200); // Stripe need not send it again
    expect((await res.json()).reason).toBe("still_open");
    expect(await statusOf(orderId)).toBe("pending");
    expect(await counter()).toBe(before);
    expect(await marked("evt_declined")).toBe(false);

    getFake().pay(paymentId);
    expect((await webhook(signedEvent({ paymentId }))).status).toBe(200);
    expect(await statusOf(orderId)).toBe("succeeded");
    expect(await counter()).toBe(before);
  });

  it("releases the seat of a canceled payment exactly once, however many messages say so", async () => {
    const { orderId, paymentId } = await createOwnedOrder(undefined, 2);
    const afterReserve = await counter();
    getFake().getPayment(paymentId)!.status = "canceled";

    const res = await webhook(signedEvent({ paymentId, type: "payment_intent.canceled" }));
    expect(res.status).toBe(200);
    expect((await res.json()).reason).toBe("released");
    expect(await statusOf(orderId)).toBe("expired");
    expect(await counter()).toBe(afterReserve + 2);

    // A new message id, so not caught as a duplicate.
    const again = await webhook(signedEvent({ paymentId, type: "payment_intent.canceled" }));
    expect(again.status).toBe(200);
    expect(await counter()).toBe(afterReserve + 2);
  });

  it("settles messages in the wrong order the same way", async () => {
    const { orderId, paymentId } = await createOwnedOrder();
    const before = await counter();
    getFake().pay(paymentId, "declined");
    getFake().pay(paymentId);

    // Declined, then paid. The messages arrive the other way round.
    await webhook(signedEvent({ paymentId }));
    const late = await webhook(signedEvent({ paymentId, type: "payment_intent.payment_failed" }));

    expect(late.status).toBe(200);
    expect(await statusOf(orderId)).toBe("succeeded");
    expect(await counter()).toBe(before);
    expect(await getReconciliationFlag(orderId)).toBeNull();
  });

  it("does not overwrite a resolved terminal order when a late success conflicts", async () => {
    const { orderId, paymentId } = await createOwnedOrder();
    // The order was already closed here before the success arrives.
    await updateOrderStatus(orderId, "expired");
    const afterExpire = await counter();
    getFake().pay(paymentId);

    const res = await webhook(signedEvent({ paymentId }));

    expect(res.status).toBe(200);
    expect((await res.json()).reason).toBe("conflict");
    expect(await statusOf(orderId)).toBe("expired"); // NOT overwritten to succeeded
    expect(await counter()).toBe(afterExpire);
    expect((await getReconciliationFlag(orderId))?.reason).toBe("conflict_succeeded_over_expired");
  });
});

describe("[regression] duplicate delivery and provider/infra failures", () => {
  it("applies the inventory effect exactly once for concurrent duplicate deliveries", async () => {
    const { orderId, paymentId } = await createOwnedOrder();
    getFake().getPayment(paymentId)!.status = "canceled";
    const afterReserve = await counter();
    const message = { id: "evt_concurrent", paymentId, type: "payment_intent.canceled" };

    const all = await Promise.all(Array.from({ length: 5 }, () => webhook(signedEvent(message))));

    expect(all.map((res) => res.status)).toEqual([200, 200, 200, 200, 200]);
    expect(await statusOf(orderId)).toBe("expired");
    expect(await counter()).toBe(afterReserve + 1); // released once
  });

  it("does not repeat the inventory effect when reprocessing after a lost completion marker", async () => {
    const { orderId, paymentId } = await createOwnedOrder();
    getFake().getPayment(paymentId)!.status = "canceled";
    const afterReserve = await counter();
    const message = { id: "evt_lost_response", paymentId, type: "payment_intent.canceled" };

    // As after a crash between the transition and the marker: the marker's SET
    // fails, not the earlier EXISTS.
    const dispose = failRedisCommand((b) => b.includes('"SET"') && b.includes("WEBHOOK_EVENT:"));
    let first: Response;
    try {
      first = await webhook(signedEvent(message));
    } finally {
      dispose();
    }
    expect(first.status).toBe(503); // retryable
    expect(await statusOf(orderId)).toBe("expired"); // transition DID apply
    expect(await counter()).toBe(afterReserve + 1); // released once
    expect(await marked("evt_lost_response")).toBe(false);

    const second = await webhook(signedEvent(message)); // redelivery
    expect(second.status).toBe(200);
    expect(await statusOf(orderId)).toBe("expired");
    expect(await counter()).toBe(afterReserve + 1); // STILL released only once
  });

  it.each<[string, () => void]>([
    ["a timeout", () => {
      getFake().delayMs = 300;
      process.env.STRIPE_TIMEOUT_MS = "50";
    }],
    ["an answer that is not JSON", () => (getFake().getReturnsNonJson = true)],
    ["a 500", () => (getFake().getReturns500 = true)],
  ])("returns a retryable 503 and no marker on %s from Stripe", async (_, breakStripe) => {
    // Canceled at Stripe, so a guess either way would show.
    const { orderId, paymentId } = await createOwnedOrder();
    const before = await counter();
    getFake().getPayment(paymentId)!.status = "canceled";
    breakStripe();

    const res = await webhook(signedEvent({ id: "evt_unsure", paymentId, type: "payment_intent.canceled" }));

    expect(res.status).toBe(503);
    expect(await statusOf(orderId)).toBe("pending");
    expect(await counter()).toBe(before);
    expect(await marked("evt_unsure")).toBe(false);
  });

  it("returns a retryable 503 and no marker when the atomic transition hits a Redis failure", async () => {
    const { orderId, paymentId } = await createOwnedOrder();
    getFake().pay(paymentId);
    const before = await counter();
    // Everything before the transition's EVAL succeeds.
    const dispose = failRedisCommand((b) => b.includes('"EVAL"'));
    let res: Response;
    try {
      res = await webhook(signedEvent({ id: "evt_redis_down", paymentId }));
    } finally {
      dispose();
    }

    expect(res.status).toBe(503);
    expect(await statusOf(orderId)).toBe("pending");
    expect(await counter()).toBe(before);
    expect(await marked("evt_redis_down")).toBe(false);
  });

  it("returns a retryable 503 and no marker when money can't be flagged", async () => {
    const { orderId, paymentId } = await createOwnedOrder();
    getFake().pay(paymentId).amount = 1;
    const message = { id: "evt_flag_lost", paymentId };
    const dispose = failRedisCommand((b) => b.includes('"EVAL"') && b.includes("RECONCILE:"));
    let res: Response;
    try {
      res = await webhook(signedEvent(message));
    } finally {
      dispose();
    }
    expect(res.status).toBe(503);
    expect(await marked("evt_flag_lost")).toBe(false);

    // Sent again, the money is not lost.
    expect((await webhook(signedEvent(message))).status).toBe(200);
    expect((await getReconciliationFlag(orderId))?.reason).toBe("money_without_order_amount_mismatch");
  });

  it("returns a retryable 503 and no marker when Postgres is needed and down", async () => {
    const order = makeOrder();
    await reserveAndCreateOrder(order, 10);
    getFake().seedPayment({ id: "pi_early", orderId: order.id, amount: 11000, status: "succeeded" });
    await closeDb();
    process.env.DATABASE_URL = "postgres://nobody:wrong@127.0.0.1:1/conticx_test";
    let res: Response;
    try {
      res = await webhook(signedEvent({ id: "evt_pg_down", paymentId: "pi_early" }));
    } finally {
      await closeDb();
      process.env.DATABASE_URL = TEST_DATABASE_URL;
    }
    expect(res.status).toBe(503);
    expect(await statusOf(order.id)).toBe("pending");
    expect(await marked("evt_pg_down")).toBe(false);
  });
});

describe("nothing leaks", () => {
  it("keeps secrets, signatures and Stripe's answers out of the logs and the response", async () => {
    const lines: string[] = [];
    for (const method of ["log", "info", "warn", "error"] as const) {
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => void lines.push(args.map(String).join(" ")));
    }
    const { paymentId } = await createOwnedOrder();
    const clientSecret = getFake().pay(paymentId).client_secret;
    getFake().getPayment(paymentId)!.amount = 1; // the path that logs most
    const body = eventBody({ paymentId });
    const good = signWebhookBody(body);
    const bad = signWebhookBody(body, "whsec_other");

    lines.length = 0;
    const answers = [
      await webhook(makeWebhookRequest(body, bad)),
      await webhook(makeWebhookRequest(body, good)),
    ];
    expect(answers.map((res) => res.status)).toEqual([401, 200]);

    expect(lines.length).toBeGreaterThan(0);
    const out = [...lines, ...(await Promise.all(answers.map((res) => res.text())))].join("\n");
    for (const secret of [clientSecret, SECRET, good.split("v1=")[1], bad.split("v1=")[1], paymentId]) {
      expect(out).not.toContain(secret);
    }
  });
});
