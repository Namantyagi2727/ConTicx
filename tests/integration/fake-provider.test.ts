import { describe, expect, it } from "vitest";
import { TEST_STRIPE_API_BASE, TEST_STRIPE_SECRET_KEY } from "../setup/constants";
import { getFake } from "../setup/integration";

// Just enough to trust what the other tests rely on in the stand-in for
// Stripe. Whether the real test mode behaves the same is checked separately,
// by the live tests.

async function call(path: string, method = "GET", form?: Record<string, string>, key?: string) {
  const res = await fetch(`${TEST_STRIPE_API_BASE}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${TEST_STRIPE_SECRET_KEY}`,
      ...(key ? { "idempotency-key": key } : {}),
    },
    body: form ? new URLSearchParams(form) : undefined,
  });
  return { status: res.status, data: await res.json() };
}

const PAYMENTS = "/v1/payment_intents";
const create = (amount: number, key?: string) =>
  call(PAYMENTS, "POST", { amount: String(amount), currency: "usd", "metadata[order_id]": "o1" }, key);

describe("the stand-in for Stripe", () => {
  it("creates and retrieves a payment, and refuses a call without a key", async () => {
    const created = await create(4950);
    expect(created.status).toBe(200);
    expect(created.data.id).toMatch(/^pi_/);
    expect(created.data.client_secret).toContain("_secret_");

    const fetched = await call(`${PAYMENTS}/${created.data.id}`);
    expect(fetched.status).toBe(200);
    expect(fetched.data).toMatchObject({ amount: 4950, metadata: { order_id: "o1" } });
    expect((await call(`${PAYMENTS}/pi_unknown`)).status).toBe(404);
    expect((await fetch(`${TEST_STRIPE_API_BASE}${PAYMENTS}/${created.data.id}`)).status).toBe(401);
  });

  it("repeats its first answer for a repeat key, errors included", async () => {
    const first = await create(100, "k1");
    expect((await create(100, "k1")).data).toEqual(first.data);
    expect((await create(200, "k1")).status).toBe(400); // other parameters

    getFake().createErrors = { count: 1, when: "before" };
    expect((await create(100, "k2")).status).toBe(500);
    expect((await create(100, "k2")).status).toBe(500);
    expect((await create(100, "k3")).status).toBe(200);
    expect(getFake().allPayments()).toHaveLength(2);
  });

  it("answers 409 while the first request with a key is still running", async () => {
    let arrived!: () => void;
    let letGo!: () => void;
    const reached = new Promise<void>((resolve) => (arrived = resolve));
    const released = new Promise<void>((resolve) => (letGo = resolve));
    getFake().createGates.push({ arrived, beforeStore: released });
    const slow = create(100, "k1");
    await reached;
    try {
      expect((await create(100, "k1")).status).toBe(409);
    } finally {
      letGo();
    }
    expect((await slow).status).toBe(200);
    expect(getFake().allPayments()).toHaveLength(1);
  });

  it("cancels an open payment, and refuses a paid one or when the knob is set", async () => {
    const open = (await create(100)).data.id;
    const paid = (await create(100)).data.id;
    const kept = (await create(100)).data.id;
    getFake().pay(paid);

    expect((await call(`${PAYMENTS}/${open}/cancel`, "POST")).data.status).toBe("canceled");
    expect(() => getFake().pay(open)).toThrow(/can't be paid/);
    expect((await call(`${PAYMENTS}/${paid}/cancel`, "POST")).status).toBe(400);
    getFake().cancelRefused = true;
    expect((await call(`${PAYMENTS}/${kept}/cancel`, "POST")).status).toBe(400);
    expect(getFake().getPayment(kept)!.status).toBe("requires_payment_method");
  });

  it("lists the newest first, in pages", async () => {
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) ids.unshift((await create(100)).data.id);
    const first = await call(`${PAYMENTS}?limit=2`);
    expect(first.data).toMatchObject({ has_more: true });
    expect(first.data.data.map((p: { id: string }) => p.id)).toEqual(ids.slice(0, 2));
    const rest = await call(`${PAYMENTS}?limit=2&starting_after=${ids[1]}`);
    expect(rest.data).toMatchObject({ has_more: false });
    expect(rest.data.data.map((p: { id: string }) => p.id)).toEqual([ids[2]]);
  });
});
