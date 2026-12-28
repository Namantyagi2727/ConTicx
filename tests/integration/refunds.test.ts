// Returning tickets through the real routes: money, tickets and seats after
// each case, compared with what happened at the stand-in for Stripe.

import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { GET as listOrders } from "@/app/api/orders/route";
import { GET as readRefund, POST as postRefund } from "@/app/api/orders/[id]/refund/route";
import { GET as orderStatus } from "@/app/api/orders/[id]/status/route";
import { POST as webhook } from "@/app/api/webhooks/stripe/route";
import { closeDb } from "@/lib/db";
import { hashGuestCredential } from "@/lib/guest-session";
import { forgetInstallation } from "@/lib/installation";
import { closePaymentOrder, openPaymentOrder, savePaymentId } from "@/lib/payment-orders";
import { readOrderStatement, type StatementProblem } from "@/lib/order-statement";
import { finishOpenRefunds } from "@/lib/refunds";
import { attachPaymentId, getReconciliationFlag, peekOrder, reserveAndCreateOrder } from "@/lib/store";
import type { Order } from "@/lib/types";
import { accountTotals, bookedMovements, expectBooksMatchStripe } from "../helpers/books";
import { adminDb } from "../helpers/database";
import { beforeRedisCommandOnce, failRedisCommand, rejectRequests } from "../helpers/faults";
import { createOwnedOrder, guestRequest, newGuest } from "../helpers/guest";
import { makeOrder } from "../helpers/orders";
import { makeTestRedis, snapshotRedis } from "../helpers/redis";
import { signedEvent, signedRefundEvent } from "../helpers/webhook";
import { TEST_DATABASE_URL } from "../setup/constants";
import { getFake } from "../setup/integration";

const seatsLeft = async () => Number(await makeTestRedis().get("inventory:midnight-parade:VIP"));
const params = (id: string) => ({ params: Promise.resolve({ id }) });
const HOUR = 60 * 60 * 1000;

interface Paid {
  orderId: string;
  paymentId: string;
  cookie: string;
}

async function paidOrder(quantity: number): Promise<Paid> {
  const made = await createOwnedOrder(undefined, quantity);
  getFake().pay(made.paymentId);
  expect((await webhook(signedEvent({ paymentId: made.paymentId }))).status).toBe(200);
  return made;
}

// A paid order over any amount: the shop's own prices all divide evenly.
async function paidOrderOver(amountCents: number, quantity: number, cookie: string): Promise<Paid> {
  const order = makeOrder({ quantity, amountCents, ownerHash: hashGuestCredential(cookie.split("=")[1]) });
  const paymentId = `pi_${randomUUID().replace(/-/g, "")}`;
  expect(await reserveAndCreateOrder(order, 10)).toBe("created");
  expect(await openPaymentOrder(order)).toBe("open");
  expect(await savePaymentId(order.id, paymentId)).toBe("saved");
  expect(await attachPaymentId(order.id, paymentId)).toBe("ok");
  getFake().seedPayment({ id: paymentId, orderId: order.id, amount: amountCents, status: "succeeded" });
  expect((await webhook(signedEvent({ paymentId }))).status).toBe(200);
  return { orderId: order.id, paymentId, cookie };
}

async function refund(
  orderId: string,
  cookie: string,
  tickets: unknown,
  requestId: string = randomUUID(),
  amountCents?: unknown
) {
  const res = await postRefund(
    guestRequest(`/api/orders/${orderId}/refund`, {
      method: "POST",
      cookie,
      body: { requestId, tickets, ...(amountCents === undefined ? {} : { amountCents }) },
    }),
    params(orderId)
  );
  return { status: res.status, body: await res.json() };
}

async function view(orderId: string, cookie: string) {
  const res = await readRefund(guestRequest(`/api/orders/${orderId}/refund`, { cookie }), params(orderId));
  return res.json();
}

const poll = async (orderId: string, cookie: string) =>
  (await orderStatus(guestRequest(`/api/orders/${orderId}/status`, { cookie }), params(orderId))).json();

const refundNews = (type: string, refundId: string, paymentId: string) =>
  webhook(signedRefundEvent(type, refundId, paymentId));

const problemsOf = async (orderId: string) => (await readOrderStatement(orderId))?.problems;

async function requestRows(orderId: string) {
  const rows = await adminDb()`
    select id, tickets, amount_cents::int as cents, status from conticx.refund_request
     where order_id = ${orderId} order by created_at, id`;
  return [...rows];
}

async function reserved(orderId: string) {
  const [row] = await adminDb()`
    select refund_tickets as tickets, refund_cents::int as cents from conticx.payment_order where order_id = ${orderId}`;
  return { ...row };
}

async function makeOlder(requestId: string, ms: number): Promise<void> {
  const rows = await adminDb()`
    update conticx.refund_request set created_at = now() - ${`${ms} milliseconds`}::interval where id = ${requestId} returning id`;
  expect(rows).toHaveLength(1);
}

// Runs `then` right after the app asked Stripe for a refund, answered or not.
function onceRefundIsAsked(then: () => void): () => void {
  const previous = globalThis.fetch;
  globalThis.fetch = (async (input: string, init?: RequestInit) => {
    const asked = String(input).endsWith("/v1/refunds") && init?.method === "POST";
    try {
      return await previous(input, init);
    } finally {
      if (asked) then();
    }
  }) as typeof fetch;
  return () => {
    globalThis.fetch = previous;
  };
}

// The list fails from the moment a refund was asked for, so nobody can see it.
const listFailsAfterRefund = () => onceRefundIsAsked(() => (getFake().refundListReturns500 = true));

async function changeOrder(orderId: string, change: Partial<Order>): Promise<void> {
  await makeTestRedis().set(`order:${orderId}`, { ...(await peekOrder(orderId))!, ...change });
}

// Everything at rest: seats, returned tickets, books, and nothing that doesn't fit.
async function expectSettled(
  orderId: string,
  expected: { seats: number; returned: number; problems?: StatementProblem[] }
): Promise<void> {
  expect(await seatsLeft()).toBe(expected.seats);
  expect((await peekOrder(orderId))?.ticketsReturned).toBe(expected.returned);
  await expectBooksMatchStripe();
  expect(await problemsOf(orderId)).toEqual(expected.problems ?? []);
}

describe("returning tickets", () => {
  it("books the sale with Stripe's fee, then a part and the rest", async () => {
    const { orderId, cookie } = await paidOrder(3);
    await expectBooksMatchStripe();
    expect(await accountTotals()).toMatchObject({ sales: -33000, stripe_fees: 987, stripe_balance: 32013 });
    expect((await view(orderId, cookie)).options).toEqual([
      { tickets: 1, amountCents: 11000 },
      { tickets: 2, amountCents: 22000 },
      { tickets: 3, amountCents: 33000 },
    ]);

    const part = await refund(orderId, cookie, 1);
    expect(part).toMatchObject({
      status: 200,
      body: { code: "refunded", refundedCents: 11000, tickets: { bought: 3, valid: 2, returned: 1, refunding: 0 } },
    });
    expect(await seatsLeft()).toBe(8);
    expect(await peekOrder(orderId)).toMatchObject({ status: "succeeded", ticketsReturned: 1 });

    expect((await refund(orderId, cookie, 2)).body.code).toBe("refunded");
    expect(await seatsLeft()).toBe(10);
    expect((await peekOrder(orderId))?.status).toBe("refunded");
    await expectBooksMatchStripe();
    // Everything went back, and Stripe's fee is ours to carry.
    expect(await accountTotals()).toMatchObject({ sales: -33000, refunds: 33000, stripe_fees: 987, stripe_balance: -987 });
    expect((await readOrderStatement(orderId))?.problems).toEqual([]);
    expect((await refund(orderId, cookie, 1)).body.code).toBe("too_many");
  });

  it("never gives back more than was paid when two requests arrive at once", async () => {
    const { orderId, cookie } = await paidOrder(2);
    const answers = await Promise.all([refund(orderId, cookie, 2), refund(orderId, cookie, 2), refund(orderId, cookie, 1)]);
    expect(answers.filter((a) => a.body.code === "too_many").length).toBeGreaterThanOrEqual(1);
    const returned = (await peekOrder(orderId))!.ticketsReturned!;
    expect(await seatsLeft()).toBe(8 + returned);
    await expectBooksMatchStripe();
    expect((await readOrderStatement(orderId))?.problems).toEqual([]);
  });

  it("refunds once when Stripe's answer is lost and the buyer asks again", async () => {
    const { orderId, cookie } = await paidOrder(1);
    const fake = getFake();
    fake.refundAnswersLost = 1;
    const id = randomUUID();
    const dispose = listFailsAfterRefund();
    const first = await refund(orderId, cookie, 1, id);
    dispose();
    expect(fake.allRefunds()).toHaveLength(1); // made, but nobody could see it
    expect(first).toMatchObject({ status: 202, body: { code: "processing", tickets: { refunding: 1 } } });
    expect(await seatsLeft()).toBe(9);

    fake.refundListReturns500 = false;
    expect((await refund(orderId, cookie, 1, id)).body.code).toBe("refunded");
    expect(fake.allRefunds()).toHaveLength(1);
    expect(await seatsLeft()).toBe(10);
    await expectBooksMatchStripe();
  });

  it("frees seats once when a refund fails later, however often it is tried again", async () => {
    const { orderId, paymentId, cookie } = await paidOrder(2);
    await refund(orderId, cookie, 2);
    expect(await seatsLeft()).toBe(10);
    const made = getFake().allRefunds()[0];
    getFake().failRefund(made.id);
    expect((await webhook(signedRefundEvent("refund.failed", made.id, paymentId))).status).toBe(200);

    expect((await refund(orderId, cookie, 2)).body.code).toBe("too_many");
    expect(await seatsLeft()).toBe(10);
    await expectBooksMatchStripe();
    expect((await readOrderStatement(orderId))?.problems).toEqual(["refund_failed_later"]);
    expect((await view(orderId, cookie)).requests[0].status).toBe("needs_person");
  });
});

describe("prices that don't divide evenly", () => {
  // Every way to return n tickets in steps: 3 gives [3], [1,2], [2,1], [1,1,1].
  const ways = (n: number): number[][] =>
    n === 0 ? [[]] : Array.from({ length: n }, (_, i) => i + 1).flatMap((first) => ways(n - first).map((rest) => [first, ...rest]));

  // Each number of tickets, with every remainder the price can leave.
  const prices = [[1, 0], [2, 1], [3, 1], [3, 2], [4, 1], [4, 2], [4, 3]];

  it.each(prices)("%i tickets, %i cents over: whatever the steps, the parts add up to exactly what was paid", async (quantity, over) => {
    const cookie = await newGuest();
    const paid = 10_000 * quantity + over;
    for (const steps of ways(quantity)) {
      const { orderId } = await paidOrderOver(paid, quantity, cookie);
      const parts: number[] = [];
      for (const tickets of steps) {
        const options: { tickets: number; amountCents: number }[] = (await view(orderId, cookie)).options;
        const shown = options.find((o) => o.tickets === tickets)!.amountCents;
        const before = getFake().balance();
        expect((await refund(orderId, cookie, tickets, randomUUID(), shown)).body.code).toBe("refunded");
        const given = before - getFake().balance();
        expect(given).toBe(shown); // what the buyer saw is what went back
        expect(Math.abs(given - (paid * tickets) / quantity)).toBeLessThanOrEqual(1); // their fair share
        parts.push(given);
      }
      expect([steps, parts.reduce((x, y) => x + y, 0)]).toEqual([steps, paid]);
      await expectSettled(orderId, { seats: 10, returned: quantity });
    }
    expect((await accountTotals()).refunds).toBe(-(await accountTotals()).sales);
  });

  it("gives the last ticket all that is left after one in between was refused", async () => {
    const { orderId, cookie } = await paidOrderOver(10_001, 3, await newGuest());
    expect((await refund(orderId, cookie, 1)).body).toMatchObject({ code: "refunded", refundedCents: 3333 });

    getFake().refundRefusal = "charge_disputed";
    expect((await refund(orderId, cookie, 2)).body.code).toBe("refund_refused");
    getFake().refundRefusal = null;

    expect((await refund(orderId, cookie, 1)).body).toMatchObject({ code: "refunded", refundedCents: 6667 });
    expect((await view(orderId, cookie)).options).toEqual([{ tickets: 1, amountCents: 3334 }]);
    expect((await refund(orderId, cookie, 1)).body).toMatchObject({ code: "refunded", refundedCents: 10_001 });
    await expectSettled(orderId, { seats: 10, returned: 3 });
  });

  it("hands the money of a refused request to the next one, while another is still waiting", async () => {
    const fake = getFake();
    const { orderId, paymentId, cookie } = await paidOrderOver(10_001, 3, await newGuest());
    fake.refundMode = "waiting";
    await refund(orderId, cookie, 1);
    await refund(orderId, cookie, 2);
    expect((await requestRows(orderId)).map((r) => r.cents)).toEqual([3333, 6668]);
    fake.failRefund(fake.allRefunds()[0].id);
    expect((await refundNews("refund.failed", fake.allRefunds()[0].id, paymentId)).status).toBe(200);
    expect((await refund(orderId, cookie, 1)).body.code).toBe("processing");

    for (const made of fake.allRefunds()) if (made.status === "pending") fake.settleRefund(made.id);
    await refundNews("refund.updated", fake.allRefunds()[1].id, paymentId);
    expect((await requestRows(orderId)).map((r) => [r.cents, r.status])).toEqual([
      [3333, "refused"], [6668, "done"], [3333, "done"],
    ]);
    await expectSettled(orderId, { seats: 10, returned: 3 });
  });
});

describe("a refund Stripe refuses", () => {
  it("frees its tickets and money once, however often the same request is repeated", async () => {
    const { orderId, cookie } = await paidOrder(2);
    getFake().refundRefusal = "charge_disputed";
    const id = randomUUID();
    expect(await refund(orderId, cookie, 2, id)).toMatchObject({ status: 409, body: { code: "refund_refused" } });
    expect(await reserved(orderId)).toEqual({ tickets: 0, cents: 0 });
    getFake().refundRefusal = null;

    const again = await Promise.all([refund(orderId, cookie, 2, id), refund(orderId, cookie, 2, id)]);
    expect(again.map((a) => a.body.code)).toEqual(["refund_refused", "refund_refused"]);
    expect(await reserved(orderId)).toEqual({ tickets: 0, cents: 0 });
    expect(getFake().refundCalls()).toHaveLength(1);
    await expectSettled(orderId, { seats: 8, returned: 0 });

    // A new decision works.
    expect((await refund(orderId, cookie, 2)).body.code).toBe("refunded");
    await expectSettled(orderId, { seats: 10, returned: 2 });
  });

  it("stays reserved while Stripe can't show its refunds, and is freed once it can", async () => {
    const { orderId, cookie } = await paidOrder(1);
    const id = randomUUID();
    getFake().refundRefusal = "charge_disputed";
    const dispose = listFailsAfterRefund();
    expect((await refund(orderId, cookie, 1, id)).body.code).toBe("processing");
    dispose();
    expect(await reserved(orderId)).toEqual({ tickets: 1, cents: 11000 });
    getFake().refundListReturns500 = false;
    expect((await refund(orderId, cookie, 1, id)).body.code).toBe("refund_refused");
    expect(await reserved(orderId)).toEqual({ tickets: 0, cents: 0 });
    await expectSettled(orderId, { seats: 9, returned: 0 });
  });
});

describe("requests at the same moment", () => {
  it("two for all tickets: one is refunded, the other finds nothing left", async () => {
    const { orderId, cookie } = await paidOrder(2);
    const answers = await Promise.all([refund(orderId, cookie, 2), refund(orderId, cookie, 2)]);
    expect(answers.map((a) => a.body.code).sort()).toEqual(["refunded", "too_many"]);
    expect(getFake().allRefunds()).toHaveLength(1);
    await expectSettled(orderId, { seats: 10, returned: 2 });
  });

  it("five for one ticket each of four: four are refunded", async () => {
    const { orderId, cookie } = await paidOrder(4);
    const answers = await Promise.all(Array.from({ length: 5 }, () => refund(orderId, cookie, 1)));
    expect(answers.map((a) => a.body.code).sort()).toEqual([...Array(4).fill("refunded"), "too_many"]);
    expect(getFake().allRefunds().map((r) => r.amount)).toEqual(Array(4).fill(11000));
    await expectSettled(orderId, { seats: 10, returned: 4 });
  });

  it("the same request twice, or five times: one refund", async () => {
    for (const times of [2, 5]) {
      const { orderId, cookie } = await paidOrder(2);
      const id = randomUUID();
      const made = getFake().allRefunds().length;
      const answers = await Promise.all(Array.from({ length: times }, () => refund(orderId, cookie, 1, id, 11000)));
      for (const a of answers) expect(["refunded", "processing"]).toContain(a.body.code);
      expect((await refund(orderId, cookie, 1, id)).body.code).toBe("refunded");
      expect(getFake().allRefunds()).toHaveLength(made + 1);
      expect(await requestRows(orderId)).toHaveLength(1);
      expect((await peekOrder(orderId))?.ticketsReturned).toBe(1);
      expect(await problemsOf(orderId)).toEqual([]);
    }
    expect(await seatsLeft()).toBe(8); // two orders of two, one ticket back each
    await expectBooksMatchStripe();
  });
});

describe("one request id, one decision", () => {
  it("answers 'refunded' again after success, whatever amount comes with it", async () => {
    const { orderId, cookie } = await paidOrder(2);
    const id = randomUUID();
    expect((await refund(orderId, cookie, 1, id, 11000)).body.code).toBe("refunded");
    const calls = getFake().refundCalls().length;
    for (const amount of [undefined, null, 11000, 1, 22000]) {
      expect(await refund(orderId, cookie, 1, id, amount)).toMatchObject({ status: 200, body: { code: "refunded" } });
    }
    expect(getFake().refundCalls()).toHaveLength(calls);
    await expectSettled(orderId, { seats: 9, returned: 1 });
  });

  it("refuses the id with another number of tickets, and from another guest", async () => {
    const mine = await paidOrder(2);
    const id = randomUUID();
    await refund(mine.orderId, mine.cookie, 1, id);
    expect(await refund(mine.orderId, mine.cookie, 2, id)).toMatchObject({ status: 409, body: { code: "request_conflict" } });

    const theirs = await paidOrder(1);
    expect((await refund(theirs.orderId, theirs.cookie, 1, id)).body.code).toBe("request_conflict");
    expect((await refund(mine.orderId, theirs.cookie, 1, id)).status).toBe(404);

    expect(getFake().allRefunds()).toHaveLength(1);
    expect(await reserved(theirs.orderId)).toEqual({ tickets: 0, cents: 0 });
    expect(await problemsOf(theirs.orderId)).toEqual([]);
    await expectSettled(mine.orderId, { seats: 8, returned: 1 });
  });
});

describe("the amount the buyer confirmed", () => {
  it.each([10_999, 11_001, 22_000, 0, -11_000])("%i instead of 11000: nothing is written or sent", async (amount) => {
    const { orderId, cookie } = await paidOrder(2);
    const calls = getFake().calls.length;
    const redisBefore = await snapshotRedis(makeTestRedis());
    const res = await refund(orderId, cookie, 1, randomUUID(), amount);
    // The answer carries what it would be now.
    expect(res).toMatchObject({
      status: 409,
      body: { code: "amount_changed", tickets: { refunding: 0 }, requests: [], options: [{ tickets: 1, amountCents: 11000 }, {}] },
    });
    expect(await requestRows(orderId)).toEqual([]);
    expect(await reserved(orderId)).toEqual({ tickets: 0, cents: 0 });
    // Stripe was only read.
    expect(getFake().calls.slice(calls).filter((c) => c.method !== "GET")).toEqual([]);
    expect(await snapshotRedis(makeTestRedis())).toBe(redisBefore);
    await expectSettled(orderId, { seats: 8, returned: 0 });
  });

  it("notices that another refund changed it by a cent, and the same id works with the new amount", async () => {
    const { orderId, cookie } = await paidOrderOver(10_001, 3, await newGuest());
    const shown = (await view(orderId, cookie)).options[0].amountCents;
    expect(shown).toBe(3333);
    await refund(orderId, cookie, 1);
    await refund(orderId, cookie, 1);
    const id = randomUUID();
    const res = await refund(orderId, cookie, 1, id, shown);
    expect(res.body).toMatchObject({ code: "amount_changed", options: [{ tickets: 1, amountCents: 3334 }] });
    expect((await refund(orderId, cookie, 1, id, 3334)).body.code).toBe("refunded");
    await expectSettled(orderId, { seats: 10, returned: 3 });
  });

  it.each([["11000"], [110.5], [true], [{}]])("%j is no amount: 400", async (amount) => {
    const { orderId, cookie } = await paidOrder(1);
    expect((await refund(orderId, cookie, 1, randomUUID(), amount)).status).toBe(400);
    expect(await requestRows(orderId)).toEqual([]);
  });
});

describe("what is refused before anything is written", () => {
  it("an order Redis doesn't show as paid yet, even if the money is booked", async () => {
    const { orderId, paymentId, cookie } = await createOwnedOrder(undefined, 2);
    getFake().pay(paymentId);
    expect(await refund(orderId, cookie, 1)).toMatchObject({ status: 409, body: { code: "not_paid", options: [] } });

    // Booked, but the ticket step fails.
    const dispose = failRedisCommand((b) => b.includes("BAD_RETURNED"));
    try {
      expect((await webhook(signedEvent({ paymentId }))).status).toBe(503);
    } finally {
      dispose();
    }
    expect(await bookedMovements()).toHaveLength(1);
    expect((await refund(orderId, cookie, 1)).body.code).toBe("not_paid");
    expect(await requestRows(orderId)).toEqual([]);
    expect(getFake().refundCalls()).toEqual([]);

    await webhook(signedEvent({ paymentId }));
    expect((await refund(orderId, cookie, 1)).body.code).toBe("refunded");
    await expectSettled(orderId, { seats: 9, returned: 1 });
  });

  it.each<[unknown, number]>([[0, 409], [-1, 409], [3, 409], [1.5, 400], ["1", 400], [null, 400]])(
    "%j tickets of two: %i",
    async (tickets, status) => {
      const { orderId, cookie } = await paidOrder(2);
      expect((await refund(orderId, cookie, tickets)).status).toBe(status);
      expect((await refund(orderId, cookie, 1, "not-an-id")).status).toBe(400);
      expect(await requestRows(orderId)).toEqual([]);
      expect(getFake().refundCalls()).toEqual([]);
    }
  );

  it("a server with another Stripe account's key", async () => {
    const { orderId, cookie } = await paidOrder(1);
    forgetInstallation();
    getFake().accountId = "acct_other";
    expect((await refund(orderId, cookie, 1)).status).toBe(503);
    expect(await requestRows(orderId)).toEqual([]);
    expect(getFake().refundCalls()).toEqual([]);
  });
});

describe("Stripe unsure", () => {
  it("a 500 after the refund was made: found in the list and booked", async () => {
    const { orderId, cookie } = await paidOrder(2);
    getFake().refundErrors = { count: 1, when: "after" };
    expect((await refund(orderId, cookie, 1)).body.code).toBe("refunded");
    expect(getFake().refundCalls()).toHaveLength(1);
    await expectSettled(orderId, { seats: 9, returned: 1 });
  });

  it("a 500 before it was made: stays reserved, and only ever repeats the same key", async () => {
    const { orderId, cookie } = await paidOrder(2);
    getFake().refundErrors = { count: 1, when: "before" };
    const id = randomUUID();
    for (let i = 0; i < 3; i++) {
      expect(await refund(orderId, cookie, 1, id)).toMatchObject({ status: 202, body: { code: "processing" } });
    }
    expect(new Set(getFake().refundCalls().map((c) => c.idempotencyKey)).size).toBe(1);
    expect(getFake().allRefunds()).toEqual([]);
    expect(await reserved(orderId)).toEqual({ tickets: 1, cents: 11000 });
    await expectSettled(orderId, { seats: 8, returned: 0 });
    // The other ticket isn't blocked by it.
    expect((await refund(orderId, cookie, 1)).body.code).toBe("refunded");
    expect((await refund(orderId, cookie, 1)).body.code).toBe("too_many");
    await expectSettled(orderId, { seats: 9, returned: 1 });
  });

  it("no list of refunds: nothing is sent a second time until there is one", async () => {
    const { orderId, cookie } = await paidOrder(1);
    const id = randomUUID();
    const dispose = rejectRequests((url) => url.endsWith("/v1/refunds"));
    try {
      expect((await refund(orderId, cookie, 1, id)).body.code).toBe("processing");
    } finally {
      dispose();
    }
    getFake().refundListReturns500 = true;
    expect((await refund(orderId, cookie, 1, id)).body.code).toBe("processing");
    expect(getFake().refundCalls()).toEqual([]);
    getFake().refundListReturns500 = false;
    expect((await refund(orderId, cookie, 1, id)).body.code).toBe("refunded");
    await expectSettled(orderId, { seats: 10, returned: 1 });
  });

  it.each<[string, (orderId: string, cookie: string) => Promise<unknown>]>([
    ["the daily run", async () => expect(await finishOpenRefunds()).toEqual({ looked: 1, failed: 0 })],
    ["the status page", async (orderId, cookie) => expect(await poll(orderId, cookie)).toMatchObject({ status: "refunded", ticketsReturned: 1 })],
  ])("%s finishes a request that never reached Stripe, once it is a minute old", async (_, finish) => {
    const { orderId, cookie } = await paidOrder(1);
    const id = randomUUID();
    const dispose = rejectRequests((url) => url.endsWith("/v1/refunds"));
    try {
      await refund(orderId, cookie, 1, id);
    } finally {
      dispose();
    }
    expect(await finishOpenRefunds()).toEqual({ looked: 0, failed: 0 });
    await makeOlder(id, 2 * 60 * 1000);
    await finish(orderId, cookie);
    expect(getFake().allRefunds()).toHaveLength(1);
    await expectSettled(orderId, { seats: 10, returned: 1 });
  });
});

describe("a new request first looks at Stripe", () => {
  it.each<[string, (broken: boolean) => void]>([
    ["the payment", (broken) => (getFake().getReturns500 = broken)],
    ["the list of refunds", (broken) => (getFake().refundListReturns500 = broken)],
  ])("no answer about %s: 202, nothing is written, and the same id works later", async (_, set) => {
    const { orderId, cookie } = await paidOrder(2);
    const id = randomUUID();
    set(true);
    expect(await refund(orderId, cookie, 1, id, 11000)).toMatchObject({
      status: 202, body: { code: "processing", requests: [], tickets: { refunding: 0 } },
    });
    expect(await requestRows(orderId)).toEqual([]);
    expect(await reserved(orderId)).toEqual({ tickets: 0, cents: 0 });
    expect(getFake().refundCalls()).toEqual([]);
    set(false);
    expect((await refund(orderId, cookie, 1, id, 11000)).body.code).toBe("refunded");
    await expectSettled(orderId, { seats: 9, returned: 1 });
  });
});

describe("once the show has started", () => {
  const started = (orderId: string) => changeOrder(orderId, { eventDate: new Date(Date.now() - 1000).toISOString() });

  it("no new refund and no options; until then, both", async () => {
    const { orderId, cookie } = await paidOrder(2);
    await changeOrder(orderId, { eventDate: new Date(Date.now() + 60_000).toISOString() });
    expect((await view(orderId, cookie)).options).toHaveLength(2);
    expect((await refund(orderId, cookie, 1)).body.code).toBe("refunded");

    await started(orderId);
    expect((await view(orderId, cookie)).options).toEqual([]);
    const calls = getFake().calls.length;
    expect(await refund(orderId, cookie, 1)).toMatchObject({ status: 409, body: { code: "too_late", options: [] } });
    expect(await requestRows(orderId)).toHaveLength(1);
    expect(getFake().calls).toHaveLength(calls);
    await expectSettled(orderId, { seats: 9, returned: 1 });
  });

  it.each<[string, (orderId: string, cookie: string, id: string) => Promise<unknown>]>([
    ["the buyer", async (orderId, cookie, id) => expect((await refund(orderId, cookie, 1, id)).body.code).toBe("refunded")],
    ["the daily run", async (_orderId, _cookie, id) => {
      await makeOlder(id, 2 * 60 * 1000);
      expect(await finishOpenRefunds()).toEqual({ looked: 1, failed: 0 });
    }],
  ])("a request made before then is still finished by %s", async (_, finish) => {
    const { orderId, cookie } = await paidOrder(1);
    const id = randomUUID();
    const dispose = rejectRequests((url) => url.endsWith("/v1/refunds"));
    try {
      expect((await refund(orderId, cookie, 1, id)).body.code).toBe("processing");
    } finally {
      dispose();
    }
    await started(orderId);
    await finish(orderId, cookie, id);
    await expectSettled(orderId, { seats: 10, returned: 1 });
    expect((await refund(orderId, cookie, 1, id)).body.code).toBe("refunded"); // and its answer stays
  });
});

describe("a refund that is done, but whose seat Redis missed", () => {
  async function missed(): Promise<Paid & { id: string }> {
    const made = await paidOrder(2);
    const id = randomUUID();
    const dispose = onceRefundIsAsked(() => failRedisCommand((b) => b.includes("BAD_RETURNED")));
    try {
      expect((await refund(made.orderId, made.cookie, 1, id)).status).toBe(503);
    } finally {
      dispose();
    }
    expect((await requestRows(made.orderId))[0].status).toBe("done");
    expect(await problemsOf(made.orderId)).toEqual(["seats_behind_tickets"]);
    expect(await seatsLeft()).toBe(8);
    return { ...made, id };
  }

  it("is freed when the buyer repeats the request", async () => {
    const { orderId, cookie, id } = await missed();
    for (let i = 0; i < 2; i++) expect((await refund(orderId, cookie, 1, id)).body.code).toBe("refunded");
    expect(getFake().allRefunds()).toHaveLength(1);
    await expectSettled(orderId, { seats: 9, returned: 1 });
  });

  it("is freed by the daily run, once", async () => {
    const { orderId } = await missed();
    expect(await finishOpenRefunds()).toEqual({ looked: 1, failed: 0 });
    await expectSettled(orderId, { seats: 9, returned: 1 });
    expect(await finishOpenRefunds()).toEqual({ looked: 0, failed: 0 });
  });

  it("is looked for among the returns of the last three days", async () => {
    const { orderId } = await missed();
    await adminDb()`update conticx.refund_request set settled_at = now() - interval '73 hours'`;
    expect((await finishOpenRefunds()).looked).toBe(0);
    await adminDb()`update conticx.refund_request set settled_at = now() - interval '71 hours'`;
    expect((await finishOpenRefunds()).looked).toBe(1);
    await expectSettled(orderId, { seats: 9, returned: 1 });
  });
});

describe("the size of a refund request", () => {
  it("is read up to 4 KB; one byte more is refused, and nothing happens", async () => {
    const { orderId, cookie } = await paidOrder(1);
    const sized = (bytes: number) => {
      const body = { requestId: randomUUID(), tickets: 1, more: "" };
      body.more = "x".repeat(bytes - JSON.stringify(body).length);
      return postRefund(guestRequest(`/api/orders/${orderId}/refund`, { method: "POST", cookie, body }), params(orderId));
    };
    expect((await sized(4097)).status).toBe(400);
    expect(await requestRows(orderId)).toEqual([]);
    expect(getFake().refundCalls()).toEqual([]);
    expect((await sized(4096)).status).toBe(200);
  });
});

describe("a request older than 20 hours", () => {
  async function unsent(): Promise<Paid & { id: string }> {
    const made = await paidOrder(1);
    const id = randomUUID();
    const dispose = rejectRequests((url) => url.endsWith("/v1/refunds"));
    try {
      await refund(made.orderId, made.cookie, 1, id);
    } finally {
      dispose();
    }
    return { ...made, id };
  }

  it("is never sent again, by anyone", async () => {
    const { orderId, cookie, id } = await unsent();
    await makeOlder(id, 20 * HOUR + 1000);
    expect(await refund(orderId, cookie, 1, id)).toMatchObject({ status: 409, body: { code: "needs_person" } });
    await finishOpenRefunds();
    await poll(orderId, cookie);
    expect(getFake().refundCalls()).toEqual([]);
    expect((await view(orderId, cookie)).requests[0].status).toBe("needs_person");
    expect(await reserved(orderId)).toEqual({ tickets: 1, cents: 11000 });
    await expectSettled(orderId, { seats: 9, returned: 0, problems: ["refund_open_long"] });
  });

  it("doesn't keep the daily run from newer ones, even fifty of them", async () => {
    const old = await paidOrder(1);
    await adminDb()`insert into conticx.refund_request (id, order_id, tickets, amount_cents, created_at)
      select gen_random_uuid(), ${old.orderId}::uuid, 1, 1, now() - interval '21 hours' from generate_series(1, 50)`;
    const { orderId, id } = await unsent();
    await makeOlder(id, 2 * 60 * 1000);
    expect(await finishOpenRefunds(50)).toEqual({ looked: 1, failed: 0 });
    expect((await requestRows(orderId))[0].status).toBe("done");
    expect(getFake().refundCalls()).toHaveLength(1);
    await expectBooksMatchStripe();
  });

  it("is still sent just before that", async () => {
    const { orderId, cookie, id } = await unsent();
    await makeOlder(id, 20 * HOUR - 60_000);
    expect((await refund(orderId, cookie, 1, id)).body.code).toBe("refunded");
    await expectSettled(orderId, { seats: 10, returned: 1 });
  });

  it("is still booked if it turns out that Stripe had made it", async () => {
    const { orderId, cookie } = await paidOrder(1);
    const id = randomUUID();
    getFake().refundAnswersLost = 1;
    const dispose = listFailsAfterRefund();
    await refund(orderId, cookie, 1, id);
    dispose();
    getFake().refundListReturns500 = false;
    await makeOlder(id, 30 * HOUR);
    // The daily run leaves it to a person; any look at the payment finds it.
    expect(await finishOpenRefunds()).toEqual({ looked: 0, failed: 0 });
    expect(await poll(orderId, cookie)).toMatchObject({ status: "refunded", ticketsReturned: 1 });
    expect(getFake().refundCalls()).toHaveLength(1);
    await expectSettled(orderId, { seats: 10, returned: 1 });
  });
});

describe("a refund that waits at Stripe", () => {
  const ticketsInList = async (cookie: string) =>
    Object.fromEntries(
      (await (await listOrders(guestRequest("/api/orders", { cookie }))).json()).orders.map(
        (o: { id: string; ticketsRefunding: number; ticketsReturned: number }) => [o.id, [o.ticketsRefunding, o.ticketsReturned]]
      )
    );

  it("holds its seats while waiting, frees them when settled, and once only when it fails after that", async () => {
    const fake = getFake();
    const { orderId, paymentId, cookie } = await paidOrder(2);
    fake.refundMode = "waiting";
    const id = randomUUID();
    expect(await refund(orderId, cookie, 2, id)).toMatchObject({
      status: 202, body: { code: "processing", tickets: { valid: 2, returned: 0, refunding: 2 } },
    });
    const { id: refundId } = fake.allRefunds()[0];
    await refundNews("refund.created", refundId, paymentId);
    expect((await refund(orderId, cookie, 2, id)).body.code).toBe("processing");
    expect(fake.refundCalls()).toHaveLength(1);
    await expectSettled(orderId, { seats: 8, returned: 0 });

    fake.settleRefund(refundId);
    await refundNews("refund.updated", refundId, paymentId);
    await expectSettled(orderId, { seats: 10, returned: 2 });

    fake.failRefund(refundId);
    for (let i = 0; i < 2; i++) expect((await refundNews("refund.failed", refundId, paymentId)).status).toBe(200);
    await expectSettled(orderId, { seats: 10, returned: 2, problems: ["refund_failed_later"] });
    expect(await accountTotals()).toMatchObject({ refunds: 0, sales: -22000 });
    expect((await refund(orderId, cookie, 2, id)).body.code).toBe("needs_person");
  });

  it("gives tickets and money free again when it fails before any money moved", async () => {
    const fake = getFake();
    const { orderId, paymentId, cookie } = await paidOrder(2);
    fake.refundMode = "waiting";
    const id = randomUUID();
    await refund(orderId, cookie, 2, id);
    fake.failRefund(fake.allRefunds()[0].id);
    for (let i = 0; i < 2; i++) await refundNews("refund.failed", fake.allRefunds()[0].id, paymentId);
    expect((await refund(orderId, cookie, 2, id)).body.code).toBe("refund_refused");
    expect(await reserved(orderId)).toEqual({ tickets: 0, cents: 0 });
    await expectSettled(orderId, { seats: 8, returned: 0 });

    fake.refundMode = "instant";
    expect((await refund(orderId, cookie, 2)).body.code).toBe("refunded");
    await expectSettled(orderId, { seats: 10, returned: 2 });
  });

  it("shows in the buyer's list of orders how many tickets are under way, and only there", async () => {
    const fake = getFake();
    const cookie = await newGuest();
    const first = await paidOrderOver(33_000, 3, cookie);
    const second = await paidOrderOver(11_000, 1, cookie);
    const stranger = await paidOrder(1);
    fake.refundMode = "waiting";
    await refund(first.orderId, cookie, 1);
    await refund(first.orderId, cookie, 1);
    await refund(stranger.orderId, stranger.cookie, 1);
    expect(await ticketsInList(cookie)).toEqual({ [first.orderId]: [2, 0], [second.orderId]: [0, 0] });

    const [one, two] = fake.allRefunds();
    fake.settleRefund(one.id);
    await refundNews("refund.updated", one.id, first.paymentId);
    expect(await ticketsInList(cookie)).toEqual({ [first.orderId]: [1, 1], [second.orderId]: [0, 0] });
    fake.failRefund(two.id);
    await refundNews("refund.failed", two.id, first.paymentId);
    expect(await ticketsInList(cookie)).toEqual({ [first.orderId]: [0, 1], [second.orderId]: [0, 0] });
    await expectBooksMatchStripe();
  });
});

describe("the buyer's list of orders", () => {
  it("still opens while Postgres is down", async () => {
    const { orderId, cookie } = await paidOrder(1);
    await closeDb();
    process.env.DATABASE_URL = "postgres://nobody:wrong@127.0.0.1:1/conticx_test";
    try {
      const res = await listOrders(guestRequest("/api/orders", { cookie }));
      expect(res.status).toBe(200);
      expect((await res.json()).orders).toMatchObject([{ id: orderId, status: "succeeded" }]);
    } finally {
      await closeDb();
      process.env.DATABASE_URL = TEST_DATABASE_URL;
    }
  });
});

describe("a refund made in Stripe's dashboard", () => {
  const dashboard = async (paymentId: string, amount: number) => {
    const made = getFake().dashboardRefund(paymentId, amount);
    expect((await refundNews("refund.created", made.id, paymentId)).status).toBe(200);
    return made;
  };

  it("in full: the tickets are returned, and there is nothing left to ask for", async () => {
    const { orderId, paymentId, cookie } = await paidOrder(2);
    await dashboard(paymentId, 22000);
    await expectSettled(orderId, { seats: 10, returned: 2 });
    expect((await peekOrder(orderId))?.status).toBe("refunded");
    expect((await refund(orderId, cookie, 1)).body).toMatchObject({ code: "too_many", options: [] });
    expect(getFake().refundCalls()).toEqual([]);
  });

  it("the rest of it, after one of ours: all tickets are returned", async () => {
    const { orderId, paymentId, cookie } = await paidOrder(2);
    await refund(orderId, cookie, 1);
    await dashboard(paymentId, 11000);
    await expectSettled(orderId, { seats: 10, returned: 2 });
  });

  it("in part, after one of ours: booked, no ticket is taken, a person decides", async () => {
    const { orderId, paymentId, cookie } = await paidOrder(3);
    await refund(orderId, cookie, 1);
    await dashboard(paymentId, 5000);
    await expectSettled(orderId, { seats: 8, returned: 1, problems: ["money_and_tickets_differ"] });
  });

  it("in part, before ours: the buyer is offered a share of what is really left, never more than was paid", async () => {
    const { orderId, paymentId, cookie } = await paidOrder(3);
    await dashboard(paymentId, 5000);
    await expectSettled(orderId, { seats: 7, returned: 0, problems: ["money_and_tickets_differ"] });
    const offer = [{ tickets: 1, amountCents: 9333 }, { tickets: 2, amountCents: 18666 }, { tickets: 3, amountCents: 28000 }];
    expect((await view(orderId, cookie)).options).toEqual(offer);

    // The old full price is refused, with the new offer in the answer.
    const old = await refund(orderId, cookie, 1, randomUUID(), 11000);
    expect(old).toMatchObject({ status: 409, body: { code: "amount_changed", options: offer, requests: [] } });
    expect(getFake().refundCalls()).toEqual([]);

    const given: number[] = [];
    for (const [i, cents] of [9333, 9333, 9334].entries()) {
      const before = getFake().balance();
      expect((await refund(orderId, cookie, 1, randomUUID(), cents)).body.code).toBe("refunded");
      given.push(before - getFake().balance());
      await expectBooksMatchStripe();
      expect(await seatsLeft()).toBe(8 + i);
    }
    expect(given).toEqual([9333, 9333, 9334]);
    expect(5000 + given.reduce((x, y) => x + y, 0)).toBe(33000); // exactly what was paid
    await expectSettled(orderId, { seats: 10, returned: 3 });
    expect((await refund(orderId, cookie, 1)).body).toMatchObject({ code: "too_many", options: [] });
    expect(() => getFake().dashboardRefund(paymentId, 1)).toThrow("charge_already_refunded");
  });

  it("in part, while one of ours still waits: both count, and the parts add up to what was paid", async () => {
    const fake = getFake();
    const { orderId, paymentId, cookie } = await paidOrder(2);
    fake.refundMode = "waiting";
    await refund(orderId, cookie, 1);
    fake.refundMode = "instant";
    await dashboard(paymentId, 5000);
    expect((await view(orderId, cookie)).options).toEqual([{ tickets: 1, amountCents: 6000 }]);
    expect((await refund(orderId, cookie, 1, randomUUID(), 6000)).body.code).toBe("refunded");
    const ours = fake.allRefunds()[0];
    fake.settleRefund(ours.id);
    await refundNews("refund.updated", ours.id, paymentId);
    expect((await accountTotals()).refunds).toBe(22000);
    await expectSettled(orderId, { seats: 10, returned: 2 });
  });

  it("in part, and it fails later: the full price is offered again", async () => {
    const { orderId, paymentId, cookie } = await paidOrder(2);
    const made = await dashboard(paymentId, 5000);
    expect((await view(orderId, cookie)).options[1].amountCents).toBe(17000);
    getFake().failRefund(made.id);
    await refundNews("refund.failed", made.id, paymentId);
    expect((await view(orderId, cookie)).options).toEqual([
      { tickets: 1, amountCents: 11000 }, { tickets: 2, amountCents: 22000 },
    ]);
    // Nothing was returned and we hold the full price again, so all of it fits.
    await expectSettled(orderId, { seats: 8, returned: 0 });
    expect((await refund(orderId, cookie, 2, randomUUID(), 22000)).body.code).toBe("refunded");
    expect((await accountTotals()).refunds).toBe(22000);
    await expectSettled(orderId, { seats: 10, returned: 2 }); // the buyer has it all now
  });

  it("is flagged for a person when it is a part, and only then", async () => {
    const flag = async (orderId: string) => (await getReconciliationFlag(orderId))?.reason;
    const part = await paidOrder(2);
    await refund(part.orderId, part.cookie, 1);
    expect(await flag(part.orderId)).toBeUndefined(); // our own refund is none of this
    await dashboard(part.paymentId, 5000);
    expect(await flag(part.orderId)).toBe("refund_outside_app");
    expect(await makeTestRedis().zscore("reconcile_needed", part.orderId)).not.toBeNull();

    const full = await paidOrder(2);
    await dashboard(full.paymentId, 22000);
    expect(await flag(full.orderId)).toBeUndefined();
  });

  it("in part, and we haven't heard of it: counted before the amount is compared", async () => {
    const { orderId, paymentId, cookie } = await paidOrder(2);
    getFake().dashboardRefund(paymentId, 5000); // no message
    const id = randomUUID();
    const res = await refund(orderId, cookie, 2, id, 22000);
    expect(res).toMatchObject({
      status: 409,
      body: { code: "amount_changed", requests: [], options: [{ tickets: 1, amountCents: 8500 }, { tickets: 2, amountCents: 17000 }] },
    });
    expect(getFake().refundCalls()).toEqual([]);
    expect(await reserved(orderId)).toEqual({ tickets: 0, cents: 0 });
    await expectSettled(orderId, { seats: 8, returned: 0, problems: ["money_and_tickets_differ"] });

    expect((await refund(orderId, cookie, 2, id, 17000)).body.code).toBe("refunded");
    expect((await accountTotals()).refunds).toBe(22000);
    await expectSettled(orderId, { seats: 10, returned: 2 });
  });

  it("in full, and we haven't heard of it: nothing left, and no second refund", async () => {
    const { orderId, paymentId, cookie } = await paidOrder(2);
    getFake().dashboardRefund(paymentId, 22000);
    expect((await refund(orderId, cookie, 2, randomUUID(), 22000)).body).toMatchObject({ code: "too_many", options: [] });
    expect(getFake().refundCalls()).toEqual([]);
    await expectSettled(orderId, { seats: 10, returned: 2 });
  });

  it("still waiting for its money: flagged already, and no more leaves than was paid", async () => {
    const { orderId, paymentId, cookie } = await paidOrder(2);
    getFake().refundMode = "waiting";
    const made = await dashboard(paymentId, 5000);
    expect((await getReconciliationFlag(orderId))?.reason).toBe("refund_outside_app");
    await expectSettled(orderId, { seats: 8, returned: 0 });

    getFake().refundMode = "instant";
    expect((await refund(orderId, cookie, 2)).body.code).not.toBe("refunded");
    getFake().settleRefund(made.id);
    await refundNews("refund.updated", made.id, paymentId);
    expect((await accountTotals()).refunds).toBe(5000);
    await expectBooksMatchStripe();
    expect(await seatsLeft()).toBe(8);
  });

  it("of all but a cent: the cent is offered only for both tickets, never nothing for one", async () => {
    const { orderId, paymentId, cookie } = await paidOrder(2);
    await dashboard(paymentId, 21999);
    expect((await view(orderId, cookie)).options).toEqual([{ tickets: 2, amountCents: 1 }]);
    for (const amount of [undefined, 0]) {
      expect((await refund(orderId, cookie, 1, randomUUID(), amount)).body.code).toBe("too_many");
    }
    expect(await requestRows(orderId)).toEqual([]);
    expect((await refund(orderId, cookie, 2, randomUUID(), 1)).body.code).toBe("refunded");
    await expectSettled(orderId, { seats: 10, returned: 2 });
  });

  it("in full, while a request of ours never reached Stripe: ours ends, nothing is given back twice", async () => {
    const { orderId, paymentId, cookie } = await paidOrder(2);
    const id = randomUUID();
    const dispose = rejectRequests((url) => url.endsWith("/v1/refunds"));
    try {
      await refund(orderId, cookie, 1, id);
    } finally {
      dispose();
    }
    await dashboard(paymentId, 22000);
    expect((await refund(orderId, cookie, 1, id)).body.code).toBe("refund_refused");
    expect(getFake().allRefunds()).toHaveLength(1);
    await expectSettled(orderId, { seats: 10, returned: 2 });
  });

  it("in 120 small parts, more than one page of Stripe's list: every one is booked", async () => {
    const { orderId, paymentId } = await paidOrder(1);
    for (let i = 0; i < 119; i++) getFake().dashboardRefund(paymentId, 1);
    await dashboard(paymentId, 1);
    expect(await bookedMovements()).toHaveLength(121);
    await expectSettled(orderId, { seats: 9, returned: 0, problems: ["money_and_tickets_differ"] });
  });

  it("that fails later is booked back like one of ours", async () => {
    const { orderId, paymentId } = await paidOrder(2);
    const made = await dashboard(paymentId, 22000);
    getFake().failRefund(made.id);
    expect((await refundNews("refund.failed", made.id, paymentId)).status).toBe(200);
    await expectSettled(orderId, { seats: 10, returned: 2, problems: ["refund_failed_later"] });
    expect(await accountTotals()).toMatchObject({ sales: -22000, refunds: 0 });
    // Repeated news change nothing.
    await refundNews("refund.failed", made.id, paymentId);
    await webhook(signedEvent({ paymentId }));
    await expectSettled(orderId, { seats: 10, returned: 2, problems: ["refund_failed_later"] });
  });

  it.each([5000, 22000])("of %i that had already failed when the first message arrives: both movements are booked, no ticket is lost", async (amount) => {
    const { orderId, paymentId, cookie } = await paidOrder(2);
    const made = getFake().dashboardRefund(paymentId, amount);
    getFake().failRefund(made.id);
    await refundNews("refund.created", made.id, paymentId);
    await refundNews("refund.failed", made.id, paymentId);
    expect(await bookedMovements()).toHaveLength(3);
    await expectSettled(orderId, { seats: 8, returned: 0 });
    // The buyer still has both tickets, and can return them.
    expect((await refund(orderId, cookie, 2, randomUUID(), 22000)).body.code).toBe("refunded");
    await expectSettled(orderId, { seats: 10, returned: 2 });
  });

  it("that had failed, but whose returning money Stripe doesn't show yet: no ticket is lost, and it is asked for again", async () => {
    const { orderId, paymentId } = await paidOrder(2);
    const made = getFake().dashboardRefund(paymentId, 22000);
    getFake().failRefund(made.id);
    const back = made.failure_balance_transaction;
    made.failure_balance_transaction = null;
    expect((await refundNews("refund.failed", made.id, paymentId)).status).toBe(503);
    expect((await peekOrder(orderId))?.ticketsReturned).toBe(0);
    expect((await readOrderStatement(orderId))?.tickets).toMatchObject({ valid: 2, returned: 0 });

    made.failure_balance_transaction = back;
    expect((await refundNews("refund.failed", made.id, paymentId)).status).toBe(200);
    await expectSettled(orderId, { seats: 8, returned: 0 });
  });
});

describe("Stripe's messages", () => {
  it("about a refund, before the one about the payment: the returned ticket never shows as valid", async () => {
    const { orderId, paymentId } = await createOwnedOrder(undefined, 2);
    getFake().pay(paymentId);
    const made = getFake().dashboardRefund(paymentId, 22000);
    expect((await refundNews("refund.created", made.id, paymentId)).status).toBe(200);
    expect((await peekOrder(orderId))?.status).toBe("refunded");
    await expectSettled(orderId, { seats: 10, returned: 2 });

    expect((await webhook(signedEvent({ paymentId }))).status).toBe(200);
    expect((await peekOrder(orderId))?.status).toBe("refunded");
    await expectSettled(orderId, { seats: 10, returned: 2 });
  });

  it("in any order and all repeated: the same books, tickets and seats", async () => {
    const news: ((refundId: string, paymentId: string, id: string) => Request)[] = [
      (_, paymentId, id) => signedEvent({ paymentId, id }),
      (refundId, paymentId) => signedRefundEvent("refund.created", refundId, paymentId),
      (refundId, paymentId) => signedRefundEvent("charge.refunded", refundId, paymentId),
      (refundId, paymentId) => signedRefundEvent("charge.updated", refundId, paymentId),
    ];
    for (let start = 0; start < news.length; start++) {
      for (const list of [news, [...news].reverse()]) {
        const turned = [...list.slice(start), ...list.slice(0, start)];
        const { orderId, paymentId } = await createOwnedOrder(undefined, 2);
        getFake().pay(paymentId);
        const made = getFake().dashboardRefund(paymentId, 22000);
        const id = `evt_${randomUUID()}`;
        for (const message of [...turned, ...turned]) {
          expect((await webhook(message(made.id, paymentId, id))).status).toBe(200);
        }
        await Promise.all(turned.map(async (message) => webhook(message(made.id, paymentId, id))));
        await expectSettled(orderId, { seats: 10, returned: 2 });
      }
    }
  });

  it("no ticket while Stripe is late with the fee; charge.updated brings it", async () => {
    const { orderId, paymentId, cookie } = await createOwnedOrder();
    getFake().pay(paymentId);
    getFake().movementsLate = true;
    expect((await webhook(signedEvent({ paymentId }))).status).toBe(503); // send it again
    expect((await poll(orderId, cookie)).status).toBe("pending");
    expect(await bookedMovements()).toEqual([]);

    getFake().movementsLate = false;
    expect((await webhook(signedRefundEvent("charge.updated", "ch_1", paymentId))).status).toBe(200);
    expect((await peekOrder(orderId))?.status).toBe("succeeded");
    await expectSettled(orderId, { seats: 9, returned: 0 });
  });

  it("the money is in the books before Redis hears of the ticket", async () => {
    const { orderId, paymentId } = await createOwnedOrder();
    getFake().pay(paymentId);
    let atThatMoment: unknown;
    const dispose = beforeRedisCommandOnce(
      (b) => b.includes("BAD_RETURNED"),
      async () => {
        atThatMoment = (await bookedMovements()).map((m) => m.kind);
      }
    );
    try {
      await webhook(signedEvent({ paymentId }));
    } finally {
      dispose();
    }
    expect(atThatMoment).toEqual(["sale"]);
    await expectSettled(orderId, { seats: 9, returned: 0 });
  });

  it("no ticket while Postgres is down; the repeated message brings it", async () => {
    const { orderId, paymentId } = await createOwnedOrder();
    getFake().pay(paymentId);
    await closeDb();
    process.env.DATABASE_URL = "postgres://nobody:wrong@127.0.0.1:1/conticx_test";
    try {
      expect((await webhook(signedEvent({ paymentId }))).status).toBe(503);
    } finally {
      await closeDb();
      process.env.DATABASE_URL = TEST_DATABASE_URL;
    }
    expect((await peekOrder(orderId))?.status).toBe("pending");
    expect((await webhook(signedEvent({ paymentId }))).status).toBe(200);
    await expectSettled(orderId, { seats: 9, returned: 0 });
  });

  it("are still accepted for an order whose entry was corrected to Stripe's numbers", async () => {
    const { orderId, paymentId, cookie } = await createOwnedOrder();
    getFake().pay(paymentId);
    const real = getFake().allMovements()[0];
    // Booked with a wrong fee, then put right by the owner.
    await adminDb()`select conticx.book_payment(${orderId}::uuid, ${paymentId}, ${real.id}, now(),
      11000, ${real.fee + 10}::bigint, ${real.net - 10}::bigint, 'usd')`;
    await adminDb()`select conticx.correct_entry(id, '{"stripe_fees": -10, "stripe_balance": 10}'::jsonb, 'wrong fee')
      from conticx.entry`;
    expect(await accountTotals()).toMatchObject({ stripe_balance: real.net, stripe_fees: real.fee });

    expect((await webhook(signedEvent({ paymentId }))).status).toBe(200);
    expect((await refund(orderId, cookie, 1)).body.code).toBe("refunded");
    expect((await accountTotals()).stripe_balance).toBe(getFake().balance());
    expect(await seatsLeft()).toBe(10);
    expect(await problemsOf(orderId)).toEqual([]);
  });
});

describe("money for a closed order", () => {
  it("is booked as owed to the buyer, flagged, and gives no ticket", async () => {
    const order = makeOrder();
    await makeTestRedis().set(`order:${order.id}`, JSON.stringify({ ...order, status: "expired" }));
    await closePaymentOrder(order);
    getFake().seedPayment({ id: "pi_late", orderId: order.id, amount: 11000, status: "succeeded" });
    expect(await (await webhook(signedEvent({ paymentId: "pi_late" }))).json()).toMatchObject({ reason: "unmatched_money" });

    await expectBooksMatchStripe();
    expect(await accountTotals()).toMatchObject({ sales: 0, owed_to_buyers: -11000 });
    expect((await getReconciliationFlag(order.id))?.reason).toMatch(/^money_without_order_/);
    expect((await readOrderStatement(order.id))?.problems).toEqual(["owed_to_buyer"]);
    expect((await peekOrder(order.id))?.status).toBe("expired");
  });

  it("is off our books again once it is given back, and back on them if that fails", async () => {
    const order = makeOrder();
    await makeTestRedis().set(`order:${order.id}`, JSON.stringify({ ...order, status: "expired" }));
    await closePaymentOrder(order);
    getFake().seedPayment({ id: "pi_late", orderId: order.id, amount: 11000, status: "succeeded" });
    await webhook(signedEvent({ paymentId: "pi_late" }));

    const made = getFake().dashboardRefund("pi_late", 11000);
    expect((await refundNews("refund.created", made.id, "pi_late")).status).toBe(200);
    await expectBooksMatchStripe();
    expect(await accountTotals()).toMatchObject({ sales: 0, refunds: 0, owed_to_buyers: 0 });
    expect(await problemsOf(order.id)).toEqual([]);

    getFake().failRefund(made.id);
    expect((await refundNews("refund.failed", made.id, "pi_late")).status).toBe(200);
    await expectBooksMatchStripe();
    expect(await problemsOf(order.id)).toEqual(["owed_to_buyer"]);
  });
});
