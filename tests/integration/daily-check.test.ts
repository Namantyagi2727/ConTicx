// The daily check: it finishes normal work, then names every difference between
// Stripe, the books, tickets and seats, and repairs none. Differences are
// planted here on purpose, at Stripe's stand-in or straight in a store.

import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST as postRefund } from "@/app/api/orders/[id]/refund/route";
import { POST as webhook } from "@/app/api/webhooks/stripe/route";
import { runDailyCheck, type CheckReport } from "@/lib/daily-check";
import { closePaymentOrder, openPaymentOrder, savePaymentId } from "@/lib/payment-orders";
import { attachPaymentId, reserveAndCreateOrder } from "@/lib/store";
import type { Order } from "@/lib/types";
import { bookedMovements, expectBooksMatchStripe } from "../helpers/books";
import { adminDb } from "../helpers/database";
import { beforeRedisCommandOnce, waitFor } from "../helpers/faults";
import { createOwnedOrder, guestRequest } from "../helpers/guest";
import { makeOrder } from "../helpers/orders";
import { makeTestRedis, snapshotRedis } from "../helpers/redis";
import { signedEvent, signedRefundEvent } from "../helpers/webhook";
import { getFake } from "../setup/integration";

const r = makeTestRedis();
const VIP = "inventory:midnight-parade:VIP";
const DAY = 24 * 60 * 60;
const seconds = () => Math.floor(Date.now() / 1000);

// Far enough ahead that everything made in the test is old enough to compare.
const check = (options: { all?: boolean; now?: number } = {}) => runDailyCheck({ now: Date.now() + 16 * 60_000, ...options });

// Nothing moves in these tests, with one exception below, so looking again needs no pause.
const PAUSE = process.env.DAILY_CHECK_PAUSE_MS;
beforeEach(() => {
  process.env.DAILY_CHECK_PAUSE_MS = "0";
});
afterAll(() => {
  process.env.DAILY_CHECK_PAUSE_MS = PAUSE;
});

// A finding as [kind, what it is about].
const brief = (report: CheckReport) =>
  report.findings.map((f) => [f.kind, f.stripeTxnId ?? f.detail.problem ?? f.detail.tier ?? "books"]).sort();

async function expectClean(report: CheckReport): Promise<void> {
  expect(report.findings).toEqual([]);
  expect(report).toMatchObject({ status: "clean", reason: null });
}

interface Made {
  orderId: string;
  paymentId: string;
  cookie: string;
  txn: string;
}

// `at`: when Stripe says it was paid, in seconds.
async function paidOrder(quantity = 1, at?: number): Promise<Made> {
  const made = await createOwnedOrder(undefined, quantity);
  getFake().pay(made.paymentId);
  const txn = getFake().allMovements().at(-1)!.id;
  if (at !== undefined) getFake().tamper(txn, { created: at });
  expect((await webhook(signedEvent({ paymentId: made.paymentId }))).status).toBe(200);
  return { ...made, txn };
}

async function refund(order: Made, tickets: number): Promise<string> {
  const res = await postRefund(
    guestRequest(`/api/orders/${order.orderId}/refund`, {
      method: "POST", cookie: order.cookie, body: { requestId: randomUUID(), tickets },
    }),
    { params: Promise.resolve({ id: order.orderId }) }
  );
  return (await res.json()).code;
}

const refundNews = (type: string, refundId: string, paymentId: string) =>
  webhook(signedRefundEvent(type, refundId, paymentId));

// A refund in the dashboard that nobody told us about. Returns its movement.
function unseenRefund(paymentId: string, amount: number, at?: number): { refundId: string; txn: string } {
  const made = getFake().dashboardRefund(paymentId, amount);
  if (at !== undefined) getFake().tamper(made.balance_transaction!, { created: at });
  return { refundId: made.id, txn: made.balance_transaction! };
}

async function changeOrder(orderId: string, change: Partial<Order>): Promise<void> {
  await r.set(`order:${orderId}`, { ...(await r.get<Order>(`order:${orderId}`))!, ...change });
}

async function endHold(orderId: string, minutesAgo = 1): Promise<void> {
  const end = Date.now() - minutesAgo * 60_000;
  await changeOrder(orderId, { holdExpiresAt: end });
  await r.zadd("pending_holds", { xx: true }, { score: end, member: orderId });
  await adminDb()`update conticx.payment_order set hold_expires_at = ${new Date(end).toISOString()} where order_id = ${orderId}`;
}

// Only as superuser of this throwaway database, with the refusing triggers off.
async function forceBooks(statement: string): Promise<void> {
  await adminDb().begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    await tx.unsafe(statement);
  });
}

// Entries made just now, but with an old Stripe time, look as if they had been
// written then.
const booksWrittenThen = () => forceBooks("update conticx.entry set created_at = stripe_created_at");

async function books(): Promise<string> {
  const rows = [];
  for (const table of ["entry", "line", "payment_order", "refund_request", "installation"]) {
    rows.push(await adminDb().unsafe(`select t::text from conticx.${table} t order by 1`));
  }
  return JSON.stringify(rows);
}

const reports = async () => [...(await adminDb()`select id::int, status, reason from conticx.check_run order by id`)];

// ---------------------------------------------------------------------------

describe("a normal day", () => {
  it("is clean, whatever happened in it, and the totals are equal", async () => {
    const fake = getFake();
    await paidOrder(2);
    expect(await refund(await paidOrder(2), 1)).toBe("refunded");
    expect(await refund(await paidOrder(1), 1)).toBe("refunded");

    // Failed later, and given back another way.
    const failed = await paidOrder(1);
    await refund(failed, 1);
    const late = fake.allRefunds().at(-1)!;
    fake.failRefund(late.id);
    await refundNews("refund.failed", late.id, failed.paymentId);
    await refundNews("refund.created", unseenRefund(failed.paymentId, 11000).refundId, failed.paymentId);

    // Money for a closed order, given back.
    const closed = makeOrder();
    await r.set(`order:${closed.id}`, { ...closed, status: "expired" });
    await closePaymentOrder(closed);
    fake.seedPayment({ id: "pi_late", orderId: closed.id, amount: 11000, status: "succeeded" });
    await webhook(signedEvent({ paymentId: "pi_late" }));
    await refundNews("refund.created", unseenRefund("pi_late", 11000).refundId, "pi_late");

    // One canceled at Stripe, one whose hold just ran out, one still held.
    const canceled = await createOwnedOrder();
    fake.getPayment(canceled.paymentId)!.status = "canceled";
    await webhook(signedEvent({ paymentId: canceled.paymentId, type: "payment_intent.canceled" }));
    const over = await createOwnedOrder();
    await createOwnedOrder();
    await endHold(over.orderId);

    const report = await check();
    await expectClean(report);
    expect(report).toMatchObject({
      movements: 11, orders: 8, stripeCents: fake.balance(), bookedCents: fake.balance(), notBookedCents: 0, comparedFrom: null,
    });
    expect(fake.allMovements()).toHaveLength(11);
    expect(await r.get(VIP)).toBe(10 - 2 - 1 - 1);
    await expectBooksMatchStripe();
    expect(await reports()).toEqual([{ id: report.id, status: "clean", reason: null }]);
  });

  it("is clean when nothing ever happened", async () => {
    expect(await check()).toMatchObject({ status: "clean", movements: 0, orders: 0, stripeCents: 0, bookedCents: 0 });
  });
});

describe("a movement that differs", () => {
  it("missing in our books: a refund nobody told us about, and a payment without an order", async () => {
    const order = await paidOrder(2);
    const { txn, refundId } = unseenRefund(order.paymentId, 5000);
    getFake().seedPayment({ id: "pi_by_hand", amount: 700, status: "succeeded" });
    const other = getFake().allMovements().at(-1)!;
    const report = await check();
    expect(report.status).toBe("differences");
    expect(report.findings).toEqual([
      {
        kind: "missing_in_books", isDifference: true, stripeTxnId: txn, stripeTime: expect.stringMatching(/Z$/),
        detail: { stripeType: "refund", source: refundId, payment: order.paymentId, stripeNet: -5000, stripeFee: 0 },
      },
      {
        kind: "missing_in_books", isDifference: true, stripeTxnId: other.id, stripeTime: new Date(other.created * 1000).toISOString(),
        detail: { stripeType: "charge", source: "ch_by_hand", payment: "pi_by_hand", stripeNet: other.net, stripeFee: other.fee },
      },
    ]);
    expect(report.stripeCents - report.bookedCents).toBe(-5000 + other.net);
  });

  it("only in our books: Stripe doesn't have it", async () => {
    const order = await paidOrder(1);
    await paidOrder(1);
    const [gone] = getFake().allMovements();
    getFake().tamper(order.txn, null);
    const report = await check();
    expect(report.findings).toEqual([
      {
        kind: "only_in_books", isDifference: true, stripeTxnId: order.txn, orderId: order.orderId,
        stripeTime: new Date(gone.created * 1000).toISOString(), detail: { bookedNet: gone.net, bookedFee: gone.fee },
      },
    ]);
    expect(report).toMatchObject({ status: "differences", movements: 1, orders: 2 });
  });

  it.each([
    ["net", { net: 10_000 }],
    ["fee", { fee: 1 }],
    ["time", { created: seconds() - 100 }],
  ])("another %s", async (_, change) => {
    const order = await paidOrder(1);
    await paidOrder(1);
    const was = { ...getFake().allMovements()[0] };
    getFake().tamper(order.txn, change);
    const now = { ...was, ...change };
    const report = await check();
    expect(report.findings).toEqual([
      {
        kind: "numbers_differ", isDifference: true, stripeTxnId: order.txn, orderId: order.orderId,
        stripeTime: new Date(now.created * 1000).toISOString(),
        detail: {
          stripeType: "charge", source: was.source, payment: order.paymentId, stripeNet: now.net, stripeFee: now.fee,
          bookedNet: was.net, bookedFee: was.fee, bookedTime: new Date(was.created * 1000).toISOString(),
        },
      },
    ]);
  });

  it("payouts and disputes are shown, are no difference, and explain the total", async () => {
    const order = await paidOrder(1);
    await paidOrder(1);
    const payout = getFake().payout(8000);
    const dispute = getFake().dispute(order.paymentId);
    const report = await check();
    expect(report.status).toBe("clean");
    expect(report.findings.map((f) => [f.kind, f.isDifference, f.stripeTxnId, f.detail.stripeNet])).toEqual([
      ["not_booked", false, payout, -8000],
      ["not_booked", false, dispute, -11000 - 1500],
    ]);
    expect(report.notBookedCents).toBe(-8000 - 12500);
    expect(report.stripeCents).toBe(getFake().balance());
    expect(report.stripeCents).toBe(report.bookedCents + report.notBookedCents);
  });

  it("an entry put right by a correction is none, and one made wrong by it is", async () => {
    const order = await paidOrder(1);
    const correct = (kind: string, cents: number) => adminDb()`
      select conticx.correct_entry(max(id), ${JSON.stringify({ stripe_fees: cents, stripe_balance: -cents })}::text::jsonb, 'x')
        from conticx.entry where kind = ${kind}`;
    await correct("sale", 10);
    expect(brief(await check())).toEqual([["numbers_differ", order.txn]]);
    await correct("correction", -10);
    await expectClean(await check());
  });

  it("an entry Stripe doesn't have is solved by correcting it to zero", async () => {
    await adminDb()`select conticx.book_payment(gen_random_uuid(), 'pi_invented', 'txn_invented', now(), 5000, 100, 4900, 'usd')`;
    expect(brief(await check())).toEqual([["only_in_books", "txn_invented"], ["order_problem", "owed_to_buyer"]]);
    await adminDb()`select conticx.correct_entry(id, '{"stripe_balance": -4900, "stripe_fees": -100, "owed_to_buyers": 5000}'::jsonb, 'never happened')
      from conticx.entry`;
    await expectClean(await check());
  });

  it("booked with a time far from Stripe's is still called what it is, not missing", async () => {
    const order = await paidOrder(1);
    await expectClean(await check());
    // Entry and movement on different sides of the span's start, then of its end.
    for (const wrong of ["- interval '3 days'", "+ interval '9 days'"]) {
      await forceBooks(`update conticx.entry set stripe_created_at = stripe_created_at ${wrong}, created_at = now() - interval '3 days'`);
      expect(brief(await check())).toEqual([["numbers_differ", order.txn]]);
    }
  });
});

describe("an order that doesn't fit", () => {
  const PLANTS: [string, string[][], () => Promise<unknown>][] = [
    ["paid_without_ticket", [], async () => {
      const { orderId } = await paidOrder(1);
      await changeOrder(orderId, { status: "expired" });
      await r.incr(VIP);
    }],
    ["paid_without_ticket, and the seat of an order Redis lost", [["order_problem", "paid_without_ticket"], ["seats_differ", "VIP"]], async () => {
      await r.del(`order:${(await paidOrder(1)).orderId}`);
    }],
    ["ticket_without_sale", [], async () => changeOrder((await createOwnedOrder()).orderId, { status: "succeeded" })],
    ["seats_behind_tickets", [], async () => {
      const order = await paidOrder(2);
      await refund(order, 1);
      await changeOrder(order.orderId, { ticketsReturned: 0 });
      await r.decr(VIP);
      // Too long ago for the finishing part.
      await adminDb()`update conticx.refund_request set settled_at = now() - interval '4 days'`;
    }],
    ["ticket_without_money", [["order_problem", "money_and_tickets_differ"], ["order_problem", "ticket_without_money"]], async () => {
      await refund(await paidOrder(2), 1);
      await adminDb()`select conticx.correct_entry(id, '{"refunds": 11000, "stripe_balance": -11000}'::jsonb, 'both')
        from conticx.entry where kind = 'refund'`;
      getFake().tamper(getFake().allMovements().at(-1)!.id, { net: -22000 });
    }],
    ["money_and_tickets_differ", [], async () => {
      const { paymentId } = await paidOrder(2);
      await refundNews("refund.created", unseenRefund(paymentId, 5000).refundId, paymentId);
    }],
    ["refund_failed_later", [], async () => {
      const order = await paidOrder(2);
      await refund(order, 1);
      const { id } = getFake().allRefunds()[0];
      getFake().failRefund(id);
      await refundNews("refund.failed", id, order.paymentId);
    }],
    ["refund_open_long", [], async () => {
      const order = await paidOrder(2);
      getFake().refundMode = "waiting";
      await refund(order, 1);
      await adminDb()`update conticx.refund_request set created_at = now() - interval '61 minutes'`;
    }],
    ["owed_to_buyer", [], async () => {
      const { orderId } = await paidOrder(1);
      getFake().seedPayment({ id: "pi_second", orderId, amount: 11000, status: "succeeded" });
      await webhook(signedEvent({ paymentId: "pi_second" }));
    }],
    ["held_too_long", [], async () => {
      const { orderId, paymentId } = await createOwnedOrder();
      getFake().getPayment(paymentId)!.amount = 1; // so expiry can't decide it
      await endHold(orderId, 61);
    }],
  ];

  it.each(PLANTS)("%s", async (name, more, plant) => {
    await paidOrder(1); // a good one beside it
    await plant();
    const report = await check();
    expect(brief(report)).toEqual(more.length > 0 ? more : [["order_problem", name]]);
    expect(report.status).toBe("differences");
    for (const f of report.findings.filter((x) => x.kind === "order_problem")) {
      expect(f).toMatchObject({ isDifference: true, orderId: expect.stringMatching(/^[0-9a-f-]{36}$/), detail: { event: "midnight-parade" } });
    }
  });
});

describe("a seat counter that doesn't fit", () => {
  const seats = (counter: number | null, held: number) => ({
    kind: "seats_differ", isDifference: true,
    detail: { event: "midnight-parade", tier: "VIP", capacity: 10, held, counter },
  });

  it.each([[9], [7], [0]])("%i seats free, but it should be 8", async (counter) => {
    await paidOrder(2);
    await expectClean(await check());
    await r.set(VIP, counter);
    expect((await check()).findings).toEqual([seats(counter, 2)]);
  });

  it("counts what is held, paid and partly returned, in every tier", async () => {
    await refund(await paidOrder(3), 1);
    await createOwnedOrder(undefined, 2);
    await reserveAndCreateOrder(makeOrder(), 10); // so new that Postgres doesn't know it
    await expectClean(await check());
    await r.incr(VIP);
    await r.set("inventory:neon-nights:GA", 49);
    expect((await check()).findings).toEqual([
      { ...seats(49, 0), detail: { event: "neon-nights", tier: "GA", capacity: 50, held: 0, counter: 49 } },
      seats(6, 5),
    ]);
  });

  it("is gone while seats are held", async () => {
    await paidOrder(2);
    await r.del(VIP);
    expect((await check()).findings).toEqual([seats(null, 2)]);
  });

  it("is gone when all seats are free again: the tier was in use, and now nobody can book it", async () => {
    await refund(await paidOrder(1), 1);
    await r.del(VIP);
    await expect(createOwnedOrder()).rejects.toThrow("order setup failed: 503");
    expect((await check()).findings).toEqual([seats(null, 0)]);
  });
});

describe("books out of balance", () => {
  it("names the sum and the number of bad entries, even when they cancel out", async () => {
    await paidOrder(1);
    await paidOrder(1);
    await forceBooks(`update conticx.line set amount_cents = -10995 where account = 'sales' and entry_id = (select min(entry_id) from conticx.line)`);
    expect((await check()).findings).toEqual([{ kind: "books_out_of_balance", isDifference: true, detail: { totalCents: 5, badEntries: 1 } }]);
    await forceBooks(`update conticx.line set amount_cents = -11005 where account = 'sales' and entry_id = (select max(entry_id) from conticx.line)`);
    expect((await check()).findings).toEqual([{ kind: "books_out_of_balance", isDifference: true, detail: { totalCents: 0, badEntries: 2 } }]);
  });

  it("sees an entry that has no lines at all", async () => {
    const { orderId } = await paidOrder(1);
    await forceBooks(`insert into conticx.entry (kind, stripe_txn_id, stripe_created_at, order_id, stripe_payment_id)
      values ('sale', 'txn_empty', now(), '${orderId}', 'pi_empty')`);
    const report = await check();
    expect(report.findings).toContainEqual({ kind: "books_out_of_balance", isDifference: true, detail: { totalCents: 0, badEntries: 1 } });
  });
});

describe("everything at once", () => {
  async function plantAll(): Promise<string[][]> {
    const fake = getFake();
    const good = await paidOrder(1);
    const net = await paidOrder(1);
    const gone = await paidOrder(1);
    const part = await paidOrder(1);
    const missing = unseenRefund(part.paymentId, 100).txn;
    fake.tamper(net.txn, { net: 1 });
    fake.tamper(gone.txn, null);
    const payout = fake.payout(10);
    fake.seedPayment({ id: "pi_second", orderId: good.orderId, amount: 11000, status: "succeeded" });
    await webhook(signedEvent({ paymentId: "pi_second" }));
    await r.incr(VIP);
    await forceBooks(`update conticx.line set amount_cents = -10995 where account = 'sales' and entry_id = (select min(entry_id) from conticx.line)`);
    return [
      ["books_out_of_balance", "books"],
      ["missing_in_books", missing],
      ["not_booked", payout],
      ["numbers_differ", net.txn],
      ["only_in_books", gone.txn],
      ["order_problem", "owed_to_buyer"],
      ["seats_differ", "VIP"],
    ];
  }

  it("each is found once, saved as found, and nothing else is reported", async () => {
    const planted = await plantAll();
    const report = await check();
    expect(brief(report)).toEqual(planted);
    expect(report.status).toBe("differences");

    const saved = await adminDb()`
      select kind, is_difference, stripe_txn_id, stripe_time, order_id, detail from conticx.check_finding where run_id = ${report.id} order by id`;
    expect(saved.map((f) => ({ ...f, stripe_time: f.stripe_time?.toISOString() ?? null }))).toEqual(
      report.findings.map((f) => ({
        kind: f.kind, is_difference: f.isDifference, stripe_txn_id: f.stripeTxnId ?? null,
        stripe_time: f.stripeTime ?? null, order_id: f.orderId ?? null, detail: f.detail,
      }))
    );
  });

  it("nothing is repaired: books, seats, orders, flags and Stripe stay as they are, and the second check says the same", async () => {
    await plantAll();
    const before = [await books(), await snapshotRedis(r)];
    const stripeBefore = JSON.stringify([getFake().allMovements(), getFake().allRefunds(), getFake().allPayments()]);
    const calls = getFake().calls.length;

    const first = await check();
    const second = await check();

    expect(first.findings.length).toBe(7);
    expect({ ...second, id: 0, comparedFrom: null, comparedTo: "" }).toEqual({ ...first, id: 0, comparedFrom: null, comparedTo: "" });
    expect([await books(), await snapshotRedis(r)]).toEqual(before);
    expect(JSON.stringify([getFake().allMovements(), getFake().allRefunds(), getFake().allPayments()])).toBe(stripeBefore);
    // Stripe was asked for its movements, and for nothing else.
    expect(new Set(getFake().calls.slice(calls).map((c) => `${c.method} ${c.path}`))).toEqual(new Set(["GET /v1/balance_transactions"]));
  });
});

describe("normal work is finished first", () => {
  it("a paid order nobody settled, an expired hold, a stalled refund and a seat not freed are no differences", async () => {
    const fake = getFake();
    const paid = await createOwnedOrder();
    fake.pay(paid.paymentId);
    const expired = await createOwnedOrder();

    const stalled = await paidOrder(1);
    fake.refundErrors = { count: 1, when: "before" };
    // The request never reaches Stripe, so its key isn't used up.
    const previous = globalThis.fetch;
    globalThis.fetch = ((input: string, init?: RequestInit) =>
      String(input).endsWith("/v1/refunds") ? Promise.reject(new TypeError("fetch failed (injected)")) : previous(input, init)) as typeof fetch;
    expect(await refund(stalled, 1)).toBe("processing");
    globalThis.fetch = previous;
    fake.refundErrors = { count: 0, when: "before" };
    await adminDb()`update conticx.refund_request set created_at = now() - interval '2 minutes'`;

    const behind = await paidOrder(2);
    await refund(behind, 1);
    await changeOrder(behind.orderId, { ticketsReturned: 0 });
    await r.decr(VIP);

    // Last, because any booking would settle holds that are over.
    await endHold(paid.orderId);
    await endHold(expired.orderId);
    expect((await r.get<Order>(`order:${paid.orderId}`))!.status).toBe("pending");
    const report = await check();
    await expectClean(report);
    expect(report.finishedEntries).toBe(2); // one sale, one refund
    expect([...(await adminDb()`select finished_entries from conticx.check_run`)]).toEqual([{ finished_entries: 2 }]);
    expect((await check()).finishedEntries).toBe(0);
    expect((await r.get<Order>(`order:${paid.orderId}`))!.status).toBe("succeeded");
    expect((await r.get<Order>(`order:${expired.orderId}`))!.status).toBe("expired");
    expect((await r.get<Order>(`order:${stalled.orderId}`))!.status).toBe("refunded");
    expect((await r.get<Order>(`order:${behind.orderId}`))!.ticketsReturned).toBe(1);
    expect(await r.get(VIP)).toBe(8);
    await expectBooksMatchStripe();
  });

  it("a paid order Redis lost is booked, and shows up as paid without a ticket", async () => {
    const { orderId, paymentId } = await createOwnedOrder();
    getFake().pay(paymentId);
    await endHold(orderId);
    await r.del(`order:${orderId}`);
    const report = await check();
    expect(brief(report)).toEqual([["order_problem", "paid_without_ticket"], ["seats_differ", "VIP"]]);
    expect(report.finishedEntries).toBe(1);
    await expectBooksMatchStripe();
  });

  it("a payment the books refuse can't be finished, and shows up", async () => {
    const { orderId, paymentId } = await createOwnedOrder();
    getFake().pay(paymentId);
    const { id } = getFake().allMovements()[0];
    getFake().tamper(id, { currency: "eur" });
    await endHold(orderId, 61);
    expect(brief(await check())).toEqual([["missing_in_books", id], ["order_problem", "held_too_long"]]);
  });

  it("a hold Postgres refuses to close can't be finished, and shows up", async () => {
    const order = makeOrder({ ownerHash: "broken", holdExpiresAt: Date.now() - 3 * 60 * 60_000 });
    await r.set(`order:${order.id}`, order);
    await r.zadd("pending_holds", { score: order.holdExpiresAt, member: order.id });
    await r.set(VIP, 9);
    const report = await check();
    expect((await r.get<Order>(`order:${order.id}`))!.status).toBe("pending");
    expect(report.status).toBe("differences");
  });

  it("one payment that can't be finished doesn't keep the others from it", async () => {
    const both = [await createOwnedOrder(), await createOwnedOrder()];
    for (const { orderId, paymentId } of both) {
      getFake().pay(paymentId);
      await endHold(orderId);
      await r.zrem("pending_holds", orderId);
    }
    // The first can't even be read.
    await r.del(`order:${both[0].orderId}`);
    await r.hset(`order:${both[0].orderId}`, { broken: 1 });
    await check();
    expect((await r.get<Order>(`order:${both[1].orderId}`))!.status).toBe("succeeded");
  });
});

describe("a sale that is gone from the books", () => {
  const loseEntries = (orderId: string) =>
    forceBooks(`delete from conticx.line where entry_id in (select id from conticx.entry where order_id = '${orderId}');
      delete from conticx.entry where order_id = '${orderId}'`);

  it("is reported with its valid ticket, every time, and never written again", async () => {
    await paidOrder(1);
    const lost = await paidOrder(1);
    await endHold(lost.orderId);
    await loseEntries(lost.orderId);
    for (let i = 0; i < 2; i++) {
      const report = await check();
      expect(brief(report)).toEqual([["missing_in_books", lost.txn], ["order_problem", "ticket_without_sale"]]);
      expect(report.finishedEntries).toBe(0);
      expect(await bookedMovements()).toHaveLength(1);
    }
  });

  it("isn't written again by finishing an open refund of that order either", async () => {
    const lost = await paidOrder(2);
    const previous = globalThis.fetch;
    globalThis.fetch = ((input: string, init?: RequestInit) =>
      String(input).endsWith("/v1/refunds") ? Promise.reject(new TypeError("fetch failed (injected)")) : previous(input, init)) as typeof fetch;
    expect(await refund(lost, 1)).toBe("processing");
    globalThis.fetch = previous;
    await adminDb()`update conticx.refund_request set created_at = now() - interval '2 minutes'`;
    await endHold(lost.orderId);
    await loseEntries(lost.orderId);
    const report = await check();
    expect(brief(report)).toContainEqual(["missing_in_books", lost.txn]);
    expect((await bookedMovements()).map((b) => b.kind)).not.toContain("sale");
  });

  it("of a practice order Redis has forgotten: reported, not written", async () => {
    const order = makeOrder({ eventId: `break-it-${randomUUID()}`, tierName: "GA", holdExpiresAt: Date.now() - 60_000 });
    await openPaymentOrder(order);
    await savePaymentId(order.id, "pi_practice");
    getFake().seedPayment({ id: "pi_practice", orderId: order.id, amount: 11000, status: "succeeded" });
    const report = await check();
    expect(brief(report)).toEqual([["missing_in_books", getFake().allMovements()[0].id]]);
    expect(await bookedMovements()).toEqual([]);
  });
});

describe("finishing work has a time limit", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  // The clock jumps ahead once the first matching call was made.
  function clockJumps(ms: number, match: (url: string, body: string) => boolean): () => void {
    const previous = globalThis.fetch;
    const realNow = Date.now;
    let ahead = 0;
    vi.spyOn(Date, "now").mockImplementation(() => realNow() + ahead);
    globalThis.fetch = (async (input: string, init?: RequestInit) => {
      const res = await previous(input, init);
      if (match(String(input), typeof init?.body === "string" ? init.body.toUpperCase() : "")) ahead = ms;
      return res;
    }) as typeof fetch;
    return () => {
      globalThis.fetch = previous;
    };
  }

  async function twoUnsettled(): Promise<string[]> {
    const ids: string[] = [];
    for (let i = 0; i < 2; i++) {
      const { orderId, paymentId } = await createOwnedOrder();
      getFake().pay(paymentId);
      await endHold(orderId);
      await r.zrem("pending_holds", orderId); // so only the list in Postgres has it
      ids.push(orderId);
    }
    return ids;
  }

  it.each([[90_000, 2], [101_000, 1]])("payments: after %i ms, %i of two are settled, and the rest shows", async (ms, settled) => {
    const ids = await twoUnsettled();
    const dispose = clockJumps(ms, (url) => url.includes("/v1/payment_intents/"));
    const now = Date.now() + 16 * 60_000;
    let report: CheckReport;
    try {
      report = await check({ now });
    } finally {
      dispose();
    }
    const states = await Promise.all(ids.map(async (id) => (await r.get<Order>(`order:${id}`))!.status));
    expect(states.filter((s) => s === "succeeded")).toHaveLength(settled);
    expect(report.finishedEntries).toBe(settled);
    expect(report.reason).toBeNull();
    expect(report.findings.map((f) => f.kind)).toEqual(Array(2 - settled).fill("missing_in_books"));
  });

  it("refunds: the second waits for the next check", async () => {
    const orders = [await paidOrder(1), await paidOrder(1)];
    const previous = globalThis.fetch;
    globalThis.fetch = ((input: string, init?: RequestInit) =>
      String(input).endsWith("/v1/refunds") ? Promise.reject(new TypeError("fetch failed (injected)")) : previous(input, init)) as typeof fetch;
    for (const order of orders) expect(await refund(order, 1)).toBe("processing");
    globalThis.fetch = previous;
    await adminDb()`update conticx.refund_request set created_at = now() - interval '2 minutes'`;
    const dispose = clockJumps(101_000, (url) => url.includes("/v1/refunds"));
    try {
      expect((await check()).reason).toBeNull();
    } finally {
      dispose();
    }
    expect(getFake().allRefunds()).toHaveLength(1);
  });

  it("expired holds: no further pass is started", async () => {
    await r.set("inventory:midnight-parade:GA", 25);
    for (let i = 0; i < 25; i++) {
      const order = makeOrder({ tierName: "GA", holdExpiresAt: Date.now() - 60_000 + i });
      await r.set(`order:${order.id}`, order);
      await r.zadd("pending_holds", { score: order.holdExpiresAt, member: order.id });
    }
    const dispose = clockJumps(101_000, (_, body) => body.includes('"EVAL"') && body.includes('"EXPIRED"'));
    try {
      expect((await check()).reason).toBeNull();
    } finally {
      dispose();
    }
    expect(await r.zcard("pending_holds")).toBe(5);
  });
});

describe("the span that is compared", () => {
  it("ends 15 minutes ago, to the second", async () => {
    const now = Date.now();
    const end = Math.floor(now / 1000) - 15 * 60;
    const { paymentId } = await paidOrder(2, end - 100);
    const inside = unseenRefund(paymentId, 100, end).txn;
    const outside = unseenRefund(paymentId, 200, end + 1).txn;
    const report = await check({ now });
    expect(brief(report)).toEqual([["missing_in_books", inside]]);
    expect(report.comparedTo).toBe(new Date(end * 1000).toISOString());
    expect(brief(await check({ now: now + 1000 }))).toEqual([["missing_in_books", inside], ["missing_in_books", outside]].sort());
  });

  it("our entries end at the same second as Stripe's movements", async () => {
    const now = Date.now();
    const end = Math.floor(now / 1000) - 15 * 60;
    await paidOrder(1, end);
    await paidOrder(1, end + 1);
    const report = await check({ now });
    await expectClean(report);
    expect(report.movements).toBe(1);
    expect(await check({ now: now + 1000 })).toMatchObject({ status: "clean", movements: 2 });
  });

  it("starts a day before the end of the last finished check, to the second; --all at the beginning", async () => {
    const now = Date.now();
    const end = Math.floor(now / 1000) - 15 * 60;
    const { paymentId } = await paidOrder(2, end - 3 * DAY);
    await booksWrittenThen();
    await expectClean(await check({ now }));
    const first = unseenRefund(paymentId, 100, end - DAY).txn;
    const report = await check({ now: now + 60_000 });
    expect(report.comparedFrom).toBe(new Date((end - DAY) * 1000).toISOString());
    expect(brief(report)).toEqual([["missing_in_books", first]]);
    expect((await check({ now: now + 60_000, all: true })).comparedFrom).toBeNull();
  });

  it("goes back to the last finished check when some in between were not", async () => {
    const now = Date.now();
    const end = Math.floor(now / 1000) - 15 * 60;
    const { paymentId } = await paidOrder(2, end - 100);
    await booksWrittenThen();
    await expectClean(await check({ now }));
    getFake().movementListReturns500 = true;
    for (const day of [1, 2, 3]) expect((await check({ now: now + day * DAY * 1000 })).status).toBe("unfinished");
    getFake().movementListReturns500 = false;
    const { txn } = unseenRefund(paymentId, 100, end + 60);
    const report = await check({ now: now + 4 * DAY * 1000 });
    expect(report.comparedFrom).toBe(new Date((end - DAY) * 1000).toISOString());
    expect(brief(report)).toEqual([["missing_in_books", txn]]);
  });

  it("starts at the beginning until a first check finished", async () => {
    const { paymentId } = await paidOrder(2, seconds() - 90 * DAY);
    const { txn } = unseenRefund(paymentId, 100, seconds() - 80 * DAY);
    getFake().movementListReturns500 = true;
    await check();
    getFake().movementListReturns500 = false;
    expect(await check()).toMatchObject({ comparedFrom: null, findings: [{ stripeTxnId: txn }] });
  });

  it("keeps a difference in sight for 30 days of checks, beside newer ones, until it is solved", async () => {
    const start = Date.now();
    const old = await paidOrder(2, seconds() - 2 * DAY);
    const missing = unseenRefund(old.paymentId, 100, seconds() - 2 * DAY);
    const gone = await paidOrder(1, seconds() - DAY);
    getFake().tamper(gone.txn, null);
    const wrong = await paidOrder(1, seconds() - DAY);
    getFake().tamper(wrong.txn, { fee: 1 });
    const open = [["missing_in_books", missing.txn], ["numbers_differ", wrong.txn], ["only_in_books", gone.txn]];
    for (let day = 0; day <= 30; day++) {
      const now = start + day * DAY * 1000;
      if (day % 7 === 3) {
        getFake().movementListReturns500 = true;
        expect((await check({ now })).status).toBe("unfinished");
        getFake().movementListReturns500 = false;
      }
      expect([day, brief(await check({ now }))]).toEqual([day, open]);
    }

    await refundNews("refund.created", missing.refundId, old.paymentId);
    getFake().tamper(wrong.txn, { fee: 349 });
    expect(brief(await check({ now: start + 31 * DAY * 1000 }))).toEqual([
      ["only_in_books", gone.txn],
      ["order_problem", "money_and_tickets_differ"],
    ]);
  });

  const wrongCorrection = () => adminDb()`
    select conticx.correct_entry(id, '{"stripe_fees": 10, "stripe_balance": -10}'::jsonb, 'meant well') from conticx.entry`;

  it("--all notices a wrong correction of an entry that is older than the span", async () => {
    const order = await paidOrder(1, seconds() - 40 * DAY);
    await expectClean(await check());
    await wrongCorrection();
    expect(brief(await check({ all: true }))).toEqual([["numbers_differ", order.txn]]);
    // And from then on the ordinary one keeps it in sight.
    expect(brief(await check())).toEqual([["numbers_differ", order.txn]]);
  });

  it("reaches back a day before the oldest entry written since the last finished check, and only once", async () => {
    const now = Date.now();
    const end = Math.floor(now / 1000) - 15 * 60;
    await paidOrder(1, end - 40 * DAY);
    await booksWrittenThen();
    await expectClean(await check({ now }));
    await paidOrder(1, end - 30 * DAY); // booked today
    const wide = await check({ now: now + 60_000 });
    await expectClean(wide);
    expect(wide).toMatchObject({ comparedFrom: new Date((end - 31 * DAY) * 1000).toISOString(), movements: 1 });
    // Compared once, it no longer counts as new.
    await booksWrittenThen();
    expect((await check({ now: now + 120_000 })).comparedFrom).toBe(new Date((end + 60 - DAY) * 1000).toISOString());
  });

  it.each([[9, 31], [11, 1]])("an entry written %i minutes before the last check began: %i days back", async (minutes, days) => {
    const now = Date.now();
    const end = Math.floor(now / 1000) - 15 * 60;
    await paidOrder(1, end - 30 * DAY);
    await expectClean(await check({ now }));
    await forceBooks(`update conticx.entry set created_at = '${new Date(now - minutes * 60_000).toISOString()}'`);
    expect((await check({ now })).comparedFrom).toBe(new Date((end - days * DAY) * 1000).toISOString());
  });

  it("the ordinary check notices that wrong correction too, also after one that didn't finish", async () => {
    const order = await paidOrder(1, seconds() - 40 * DAY);
    await booksWrittenThen();
    await expectClean(await check({ now: Date.now() }));
    await wrongCorrection();
    getFake().movementListReturns500 = true;
    expect((await check({ now: Date.now() })).status).toBe("unfinished");
    getFake().movementListReturns500 = false;
    expect(brief(await check({ now: Date.now() }))).toEqual([["numbers_differ", order.txn]]);
  });

  it("notices an entry written today for a time long ago that Stripe never had", async () => {
    await paidOrder(1, seconds() - 40 * DAY);
    await booksWrittenThen();
    await expectClean(await check({ now: Date.now() }));
    await adminDb()`select conticx.book_payment(gen_random_uuid(), 'pi_invented', 'txn_invented',
      now() - interval '30 days', 5000, 100, 4900, 'usd')`;
    expect(brief(await check({ now: Date.now() }))).toEqual([["only_in_books", "txn_invented"], ["order_problem", "owed_to_buyer"]]);
  });
});

describe("more than one page", () => {
  it("260 movements and 230 orders: clean, and three differences on three pages are all found", async () => {
    const fake = getFake();
    for (let batch = 0; batch < 13; batch++) {
      await Promise.all(
        Array.from({ length: 10 }, async () => {
          const order = makeOrder();
          const paymentId = `pi_${randomUUID().replace(/-/g, "")}`;
          expect(await reserveAndCreateOrder(order, 10)).toBe("created");
          await openPaymentOrder(order);
          await savePaymentId(order.id, paymentId);
          await attachPaymentId(order.id, paymentId);
          fake.seedPayment({ id: paymentId, orderId: order.id, amount: 11000, status: "succeeded" });
          fake.dashboardRefund(paymentId, 11000);
          expect((await webhook(signedEvent({ paymentId }))).status).toBe(200);
          const unpaid = makeOrder();
          if (batch >= 10) return;
          await r.set(`order:${unpaid.id}`, { ...unpaid, status: "expired" });
          await closePaymentOrder(unpaid);
        })
      );
    }
    const report = await check();
    await expectClean(report);
    expect(report).toMatchObject({ movements: 260, orders: 230, stripeCents: fake.balance(), bookedCents: fake.balance() });

    const all = fake.allMovements();
    const planted = [all[3], all[130], all[256]];
    for (const m of planted) fake.tamper(m.id, { fee: m.fee + 1 });
    const ids = (await adminDb()`select order_id from conticx.payment_order order by order_id`).map((row) => row.order_id as string);
    const last = [...ids].reverse().find((id) => ids.indexOf(id) >= 200)!;
    const status = (await r.get<Order>(`order:${last}`))!.status;
    await changeOrder(last, { status: status === "expired" ? "refunded" : "expired", ticketsReturned: 1 });
    expect(brief(await check())).toEqual(
      [...planted.map((m) => ["numbers_differ", m.id]), ["order_problem", status === "expired" ? "ticket_without_sale" : "paid_without_ticket"]].sort()
    );
  }, 60_000);
});

describe("orders that move while the check runs", () => {
  // Here the pause between two looks matters.
  beforeEach(() => {
    process.env.DAILY_CHECK_PAUSE_MS = "600";
  });

  it("give no false alarm: twelve booked, paid and returned during six checks", async () => {
    // The app's own pause. It ends as soon as an order has settled, so this
    // waits for the orders and not for a time, however busy the machine is.
    vi.stubEnv("DAILY_CHECK_PAUSE_MS", "");
    let moving = true;
    const work = Promise.all(
      Array.from({ length: 3 }, async () => {
        for (let i = 0; i < 4; i++) {
          const order = await paidOrder(2);
          expect(await refund(order, 1)).toBe("refunded");
          if (i > 0) expect(await refund(order, 1)).toBe("refunded");
        }
      })
    ).finally(() => (moving = false));
    let checks = 0;
    while (moving || checks < 6) {
      const report = await runDailyCheck({ all: true });
      expect(report.reason).toBeNull();
      expect(report.findings).toEqual([]);
      checks++;
    }
    await work;
    await expectClean(await check());
    vi.unstubAllEnvs();
  }, 90_000);

  it("a seat booked between counting the orders and reading the counter", async () => {
    await paidOrder(1);
    let booked = false;
    const dispose = beforeRedisCommandOnce(
      (b) => b.includes('"GET"') && b.includes("INVENTORY:MIDNIGHT-PARADE:VIP"),
      async () => {
        // Let the client send its batch first, or this would wait for itself.
        await new Promise((resolve) => setImmediate(resolve));
        await reserveAndCreateOrder(makeOrder({ quantity: 3 }), 10);
        booked = true;
      }
    );
    try {
      await expectClean(await check());
    } finally {
      dispose();
    }
    expect(booked).toBe(true);
  });

  it("a seat booked during each of seven counts: the eighth fits, so nothing is wrong", async () => {
    await paidOrder(1);
    const previous = globalThis.fetch;
    let booked = 0;
    globalThis.fetch = (async (input: string, init?: RequestInit) => {
      const body = typeof init?.body === "string" ? init.body.toUpperCase() : "";
      if (booked < 7 && body.includes('"GET"') && body.includes("INVENTORY:MIDNIGHT-PARADE:VIP")) {
        booked++;
        await new Promise((resolve) => setImmediate(resolve));
        await reserveAndCreateOrder(makeOrder(), 10);
      }
      return previous(input, init);
    }) as typeof fetch;
    try {
      const report = await check();
      expect(booked).toBe(7);
      await expectClean(report);
    } finally {
      globalThis.fetch = previous;
    }
  });

  it("a counter that is really wrong is still found while others book", async () => {
    await paidOrder(1);
    await r.incr(VIP);
    let moving = true;
    const work = (async () => {
      for (let i = 0; i < 40; i++) await reserveAndCreateOrder(makeOrder({ tierName: "GA" }), 50);
    })().finally(() => (moving = false));
    const report = await check();
    await work;
    expect(moving).toBe(false);
    expect(report.findings).toEqual([
      { kind: "seats_differ", isDifference: true, detail: { event: "midnight-parade", tier: "VIP", capacity: 10, held: 1, counter: 10 } },
    ]);
  });

  it("a payment being settled just then, while Stripe takes 400 ms to list its refunds", async () => {
    const { paymentId } = await createOwnedOrder();
    getFake().pay(paymentId);
    const previous = globalThis.fetch;
    globalThis.fetch = (async (input: string, init?: RequestInit) => {
      if (String(input).includes("/v1/refunds?")) await new Promise((resolve) => setTimeout(resolve, 400));
      return previous(input, init);
    }) as typeof fetch;
    try {
      const settling = webhook(signedEvent({ paymentId }));
      await waitFor(async () => (await bookedMovements()).length === 1); // money booked, ticket on its way
      const report = await check();
      expect((await settling).status).toBe(200);
      await expectClean(report);
    } finally {
      globalThis.fetch = previous;
    }
  });
});
