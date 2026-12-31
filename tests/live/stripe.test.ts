// Checks what the app relies on against Stripe's real test mode. The normal
// tests use a stand-in, so if Stripe behaves differently, this is where it
// shows. Makes a handful of test payments; no real money exists there.
//
//   npm run test:stripe
//
// Needs STRIPE_SECRET_KEY (a test key), from the shell or .env.local.

import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import {
  cancelPayment,
  confirmWithTestCard,
  createPayment,
  findMessage,
  findPaymentForOrder,
  isTestSecretKey,
  listMovements,
  listRefunds,
  refundOutsideApp,
  retrievePayment,
  sendRefund,
  stripe,
  stripeAccount,
} from "@/lib/stripe";

const AMOUNT = 4950;

function request(orderId: string, createTry = 1) {
  return { orderId, createTry, amount: AMOUNT, currency: "USD", description: "1 x GA, live check" };
}

async function newPayment(orderId: string = randomUUID()) {
  const created = await createPayment(request(orderId));
  if (created.kind !== "created") throw new Error(`expected a payment, got ${created.kind}`);
  return { orderId, payment: created.payment };
}

// Pays as Stripe's form would, with one of Stripe's test cards.
function pay(paymentId: string, card: string) {
  return stripe().paymentIntents.confirm(paymentId, {
    payment_method: card,
    return_url: "https://example.com/return",
  });
}

beforeAll(() => {
  if (!isTestSecretKey(process.env.STRIPE_SECRET_KEY)) {
    throw new Error("Set STRIPE_SECRET_KEY to a Stripe TEST key (sk_test_ or rk_test_) first.");
  }
  if (process.env.STRIPE_API_BASE) throw new Error("Unset STRIPE_API_BASE: this must reach the real test mode.");
});

describe("Stripe's test mode behaves as the app expects", () => {
  it("knows the account behind the key, and it settles in dollars", async () => {
    const account = await stripeAccount();
    expect(account.id).toMatch(/^acct_/);
    expect(account.currency).toBe("USD");
  });

  it("returns the same payment for the same repeat key", async () => {
    const orderId = randomUUID();
    const [a, b] = [await createPayment(request(orderId)), await createPayment(request(orderId))];
    expect(a.kind).toBe("created");
    expect(b).toEqual(a);
    if (a.kind !== "created") return;
    expect(a.payment).toMatchObject({
      status: "requires_payment_method",
      amount: AMOUNT,
      currency: "USD",
      orderId,
      livemode: false,
    });
    expect(a.payment.clientSecret).toBeTruthy();
  });

  it("allows cards only", async () => {
    const { payment } = await newPayment();
    expect((await stripe().paymentIntents.retrieve(payment.id)).payment_method_types).toEqual(["card"]);
  });

  it("shows a new payment in the list at once", async () => {
    const before = Date.now();
    const { orderId, payment } = await newPayment();
    expect(await findPaymentForOrder(orderId, before)).toMatchObject({
      kind: "found",
      payment: { id: payment.id },
    });
    expect(await findPaymentForOrder(randomUUID(), before)).toEqual({ kind: "none" });
  });

  it("has the fee record as soon as the payment succeeded", async () => {
    const { payment } = await newPayment();
    expect((await pay(payment.id, "pm_card_visa")).status).toBe("succeeded");
    const read = await retrievePayment(payment.id);
    const movement = read.ok ? read.payment.movement : null;
    if (!movement) throw new Error("fee record missing right after payment");
    expect(movement).toMatchObject({ amount: AMOUNT, currency: "USD" });
    expect(movement.fee).toBeGreaterThan(0);
    expect(movement.net).toBe(AMOUNT - movement.fee);
  });

  it("lets a declined payment be paid with another card", async () => {
    const { payment } = await newPayment();
    await expect(pay(payment.id, "pm_card_chargeDeclined")).rejects.toMatchObject({ code: "card_declined" });
    expect(await retrievePayment(payment.id)).toMatchObject({
      ok: true,
      payment: { status: "requires_payment_method" },
    });
    expect((await pay(payment.id, "pm_card_visa")).status).toBe("succeeded");
  });

  it("can't be paid after a cancel, and can't be canceled after it was paid", async () => {
    const { payment: canceled } = await newPayment();
    expect(await cancelPayment(canceled.id)).toBe("responded");
    expect(await retrievePayment(canceled.id)).toMatchObject({ ok: true, payment: { status: "canceled" } });
    await expect(pay(canceled.id, "pm_card_visa")).rejects.toMatchObject({
      code: "payment_intent_unexpected_state",
    });

    const { payment: paid } = await newPayment();
    await pay(paid.id, "pm_card_visa");
    expect(await cancelPayment(paid.id)).toBe("responded");
    expect(await retrievePayment(paid.id)).toMatchObject({ ok: true, payment: { status: "succeeded" } });
  });

  it("answers not_found for a payment that doesn't exist", async () => {
    expect(await retrievePayment("pi_doesnotexist000000000000")).toEqual({ ok: false, category: "not_found" });
  });

  it("refunds once for the same repeat key, and shows the money leaving at once", async () => {
    const { orderId, payment } = await newPayment();
    await pay(payment.id, "pm_card_visa");
    const request = { id: randomUUID(), orderId, paymentId: payment.id, amountCents: 2000 };
    expect(await sendRefund(request)).toEqual({ kind: "sent" });
    expect(await sendRefund(request)).toEqual({ kind: "sent" });

    const refunds = await listRefunds(payment.id);
    expect(refunds).toHaveLength(1);
    // Fails if refunds wait for available balance in this account. Then pay
    // with pm_card_bypassPending first, and tell the maintainers.
    expect(refunds![0]).toMatchObject({
      requestId: request.id,
      amount: 2000,
      status: "succeeded",
      movement: { amount: -2000, currency: "USD" },
    });
    expect(refunds![0].movement!.net).toBe(-2000 - refunds![0].movement!.fee);
    const read = await retrievePayment(payment.id);
    expect(read.ok && read.payment.refundedCents).toBe(2000);
  });

  it("refuses to give back more than was paid, and says so clearly when nothing is left", async () => {
    const { orderId, payment } = await newPayment();
    await pay(payment.id, "pm_card_visa");
    const all = { id: randomUUID(), orderId, paymentId: payment.id, amountCents: AMOUNT };
    expect(await sendRefund(all)).toEqual({ kind: "sent" });
    expect(await sendRefund({ ...all, id: randomUUID() })).toEqual({
      kind: "no",
      code: "charge_already_refunded",
    });
    expect(await listRefunds(payment.id)).toHaveLength(1);
  });

  it("takes one of two payment attempts, and shows messages and movements for the break-it page", async () => {
    const since = Math.floor(Date.now() / 1000);
    const { payment } = await newPayment();
    const attempt = () => confirmWithTestCard(payment.id, randomUUID(), "https://example.com/return");
    const kinds = (await Promise.all([attempt(), attempt()])).map((a) => a.kind);
    expect(kinds).toContain("paid");
    const refundId = await refundOutsideApp(payment.id, randomUUID());

    // Stripe writes its messages a moment later.
    const waitFor = async (type: string, id: string) => {
      for (let i = 0; i < 20; i++) {
        const message = await findMessage(type, id, since);
        if (message) return message;
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
      throw new Error(`no ${type} message after ten seconds`);
    };
    expect((await waitFor("payment_intent.succeeded", payment.id)).livemode).toBe(false);
    await waitFor("refund.created", refundId);

    const movements = await listMovements(since - 5, Math.floor(Date.now() / 1000) + 5);
    const ours = movements!.filter((m) => m.paymentId === payment.id);
    expect(ours.map((m) => m.sourceId?.slice(0, 3))).toEqual(["ch_", "re_"]);
    expect(ours[1].sourceId).toBe(refundId);
  });
});
