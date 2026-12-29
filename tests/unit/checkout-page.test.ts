// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The checkout page's payment states, with the server's answers and Stripe
// both simulated: fetch is a local function, and Stripe is the labelled stub
// from tests/browser/checkout-harness. It shows what the page does with an
// answer, not that the server or Stripe gives it.

vi.mock("@stripe/stripe-js/pure", () => import("../browser/checkout-harness/stripe-js"));
vi.mock("@stripe/react-stripe-js", () => import("../browser/checkout-harness/react-stripe-js"));

const nav = vi.hoisted(() => ({ params: new URLSearchParams(), pushed: [] as string[] }));
const router = vi.hoisted(() => ({ push: (href: string) => void nav.pushed.push(href), replace: () => {} }));
vi.mock("next/navigation", () => ({ useSearchParams: () => nav.params, useRouter: () => router }));

const ORDER_ID = "3f0c8f5e-7c55-4b57-9a58-0d2f6d1f2a11";
const TICKET_PAGE = `/confirmation/${ORDER_ID}`;
const HOLD_MS = 10 * 60 * 1000;

let bookingAnswer: { status: number; body: Record<string, unknown> };
let orderStatus: string;
let requests: string[];
let realFetch: typeof fetch;
let act: (cb: () => unknown) => Promise<void>;
let page: HTMLElement;
let unmount: () => Promise<void>;

const count = (request: string) => requests.filter((r) => r === request).length;
const text = () => (page.textContent ?? "").replace(/\s+/g, " ");
const payButton = () => page.querySelector<HTMLButtonElement>('button[type="submit"]')!;
const formShown = () => page.querySelector('[data-testid="stripe-stub-form"]') !== null;
const stripeAnswers = (mode: string) => window.localStorage.setItem("stripeStubMode", mode);

const settle = (ms = 0) => act(() => vi.advanceTimersByTimeAsync(ms));

async function pay() {
  await act(async () => payButton().click());
  await settle();
}

// Modules are reset per test, so the page's one-time Stripe load starts
// fresh, as on a new visit. The key is read when the page is imported.
async function openCheckout() {
  const React = await import("react");
  const { createRoot } = await import("react-dom/client");
  const { default: CheckoutPage } = await import("@/app/checkout/page");
  act = React.act as typeof act;
  page = document.createElement("div");
  document.body.appendChild(page);
  const root = createRoot(page);
  await act(async () => {
    root.render(React.createElement(React.StrictMode, null, React.createElement(CheckoutPage)));
  });
  unmount = () => act(async () => root.unmount());
  await settle();
}

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers();
  vi.stubEnv("NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY", "pk_test_unit_fake");
  vi.spyOn(console, "info").mockImplementation(() => {}); // the stub's event log
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  delete window.__STRIPE_STUB__;
  window.localStorage.clear();
  nav.pushed.length = 0;
  nav.params = new URLSearchParams({
    eventId: "midnight-parade",
    tierName: "VIP",
    quantity: "2",
    attempt: "0b0e9a0e-4a3c-4f0a-9a53-7a1a4c1d2e3f",
  });
  requests = [];
  orderStatus = "pending";
  bookingAnswer = {
    status: 200,
    body: {
      code: "ready",
      clientSecret: "pi_stub_secret_stub",
      orderId: ORDER_ID,
      holdExpiresAt: Date.now() + HOLD_MS,
      feeCents: 2000,
      amountCents: 22000,
    },
  };
  realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = `${init?.method ?? "GET"} ${String(input)}`;
    requests.push(request);
    if (request === "POST /api/guest-session") return Response.json({ ok: true });
    if (request === "POST /api/orders") {
      return Response.json(bookingAnswer.body, { status: bookingAnswer.status });
    }
    if (request === `GET /api/orders/${ORDER_ID}/status`) return Response.json({ status: orderStatus });
    throw new Error(`unexpected request: ${request}`);
  }) as typeof fetch;
});

afterEach(async () => {
  await unmount();
  document.body.innerHTML = "";
  globalThis.fetch = realFetch;
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("checkout page: paying", () => {
  it("says before paying that a declined card can be tried again, and shows the test cards", async () => {
    await openCheckout();
    expect(formShown()).toBe(true);
    expect(text()).toContain("If a card is declined, nothing is charged and your tickets stay held.");
    expect(text()).toContain("4242 4242 4242 4242");
    expect(text()).toContain("4000 0000 0000 0002");
  });

  it("confirms with Stripe and goes to the order's own confirmation page", async () => {
    await openCheckout();
    await pay();
    expect(window.__STRIPE_STUB__?.elements?.clientSecret).toBe("pi_stub_secret_stub");
    expect(window.__STRIPE_STUB__?.confirmPayment).toEqual({
      returnUrl: `${window.location.origin}${TICKET_PAGE}`,
      redirect: "if_required",
      receivedElements: true,
    });
    expect(nav.pushed).toEqual([TICKET_PAGE]);
  });

  it("keeps the same form after a decline, and the next card pays for the same booking", async () => {
    await openCheckout();
    const form = page.querySelector('[data-testid="stripe-stub-form"]');

    stripeAnswers("decline");
    await pay();
    expect(text()).toContain("Your card was declined.");
    expect(text()).toContain("You haven't been charged, and your tickets are still held for you.");
    expect(nav.pushed).toEqual([]);
    expect(payButton().disabled).toBe(false);
    expect(page.querySelector('[data-testid="stripe-stub-form"]')).toBe(form);

    stripeAnswers("success");
    await pay();
    expect(nav.pushed).toEqual([TICKET_PAGE]);
    expect(count("POST /api/orders")).toBe(1);
  });

  it("goes to the confirmation page if the booking turns out to be over after an error", async () => {
    await openCheckout();
    stripeAnswers("decline");
    orderStatus = "expired";
    await pay();
    expect(nav.pushed).toEqual([TICKET_PAGE]);
    expect(text()).not.toContain("still held");
  });

  it("shows an unfinished form's error without asking the server", async () => {
    await openCheckout();
    stripeAnswers("incomplete");
    await pay();
    expect(text()).toContain("Your card number is incomplete.");
    expect(count(`GET /api/orders/${ORDER_ID}/status`)).toBe(0);
    expect(nav.pushed).toEqual([]);
  });

  it("offers the order page when Stripe is slow, and never leaves by itself", async () => {
    await openCheckout();
    stripeAnswers("hang");
    await pay();
    await settle(44_000);
    expect(text()).not.toContain("check your order");
    await settle(1_000);
    // The buyer may still be answering their bank's check.
    expect(text()).toContain("check your order");
    expect(formShown()).toBe(true);
    await settle(120_000);
    expect(nav.pushed).toEqual([]);
  });
});

describe("checkout page: the hold", () => {
  it("ends the checkout when the hold runs out", async () => {
    await openCheckout();
    await settle(HOLD_MS);
    expect(text()).toContain("Your hold just expired");
    expect(formShown()).toBe(false);
  });

  it("doesn't take the form away while a payment is on its way", async () => {
    (bookingAnswer.body as { holdExpiresAt: number }).holdExpiresAt = Date.now() + 10_000;
    await openCheckout();
    stripeAnswers("hang");
    await pay();
    await settle(15_000);
    expect(formShown()).toBe(true);
    expect(text()).not.toContain("Your hold just expired");
  });
});

describe("checkout page: when paying isn't possible", () => {
  it("doesn't claim held tickets when the booking service never answered", async () => {
    bookingAnswer = { status: 503, body: { code: "payments_unavailable" } };
    await openCheckout();
    await settle(15_000);
    expect(text()).toContain("We can't reach the booking service");
    expect(text()).toContain("We don't know yet whether any tickets are reserved for you.");
    expect(text()).not.toContain("Your tickets stay reserved");
    expect(text()).toContain("TRY AGAIN");
  });

  it("offers a new booking when payment setup was given up, and never retries it", async () => {
    bookingAnswer = {
      status: 409,
      body: { code: "attempt_given_up", orderId: ORDER_ID, holdExpiresAt: Date.now() + 95_000 },
    };
    await openCheckout();
    expect(text()).toContain("We couldn't set up payment for this booking");
    expect(text()).toContain("Nothing was charged.");
    expect(text()).toContain("go back on sale in 1:35");
    const link = [...page.querySelectorAll("a")].find((a) => a.textContent === "START A NEW BOOKING");
    expect(link?.getAttribute("href")).toBe("/events/midnight-parade");
    expect(text()).not.toContain("TRY AGAIN");

    await settle(120_000);
    expect(count("POST /api/orders")).toBe(1);
    expect(text()).not.toContain("back on sale");
    expect(window.__STRIPE_STUB__).toBeUndefined();
  });

  it.each(["pk_live_unit_fake", ""])("never loads Stripe with the key %j", async (key) => {
    vi.stubEnv("NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY", key);
    await openCheckout();
    expect(text()).toContain("The payment form isn't set up on this deployment");
    expect(window.__STRIPE_STUB__).toBeUndefined();
  });

  it("says so when Stripe's form can't load", async () => {
    stripeAnswers("blocked");
    await openCheckout();
    expect(text()).toContain("The payment form couldn't load. Nothing was charged");
    expect(formShown()).toBe(false);
  });
});
