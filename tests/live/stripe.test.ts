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
  createPayment,
  findPaymentForOrder,
  isTestSecretKey,
  retrievePayment,
  stripe,
  stripeAccountId,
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
  it("knows the account behind the key", async () => {
    expect(await stripeAccountId()).toMatch(/^acct_/);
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
    const full = await stripe().paymentIntents.retrieve(payment.id, {
      expand: ["latest_charge.balance_transaction"],
    });
    const charge = full.latest_charge;
    if (!charge || typeof charge === "string") throw new Error("charge missing");
    const movement = charge.balance_transaction;
    if (!movement || typeof movement === "string") throw new Error("fee record missing right after payment");
    expect(movement).toMatchObject({ amount: AMOUNT, currency: "usd" });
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
});
