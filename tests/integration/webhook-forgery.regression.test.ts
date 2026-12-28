import { describe, expect, it } from "vitest";
import { POST as webhook } from "@/app/api/webhooks/stripe/route";
import { getFake } from "../setup/integration";
import { createOwnedOrder } from "../helpers/guest";
import { makeTestRedis, snapshotRedis } from "../helpers/redis";
import { eventBody, makeWebhookRequest, signWebhookBody } from "../helpers/webhook";

// An early version accepted unsigned messages, so anyone could mark an order
// as paid. Without a valid signature a message now has no effect at all, even
// when everything else in it is right. The full matrix of signatures, bindings
// and repeats is in webhook-security.regression.test.ts.

const r = makeTestRedis();

async function expectNoEffect(paymentId: string, signature?: string): Promise<void> {
  const before = await snapshotRedis(r);
  const calls = getFake().calls.length;
  const res = await webhook(makeWebhookRequest(eventBody({ paymentId }), signature));
  expect(res.status).toBe(401);
  expect(await snapshotRedis(r)).toBe(before);
  expect(getFake().calls.length).toBe(calls);
}

describe("[regression] an unsigned message cannot forge a payment", () => {
  it("rejects an unsigned message and leaves the order unchanged", async () => {
    const { orderId, paymentId } = await createOwnedOrder();
    await expectNoEffect(paymentId);
    expect(await r.get(`order:${orderId}`)).toMatchObject({ status: "pending" });
  });

  it("rejects a made-up signature and leaves the order unchanged", async () => {
    const { orderId, paymentId } = await createOwnedOrder();
    // The right format, but the sender doesn't have the secret.
    const now = Math.floor(Date.now() / 1000);
    await expectNoEffect(paymentId, `t=${now},v1=${"a".repeat(64)}`);
    await expectNoEffect(paymentId, signWebhookBody(eventBody({ paymentId }), "whsec_a_guess"));
    expect(await r.get(`order:${orderId}`)).toMatchObject({ status: "pending" });
  });
});
