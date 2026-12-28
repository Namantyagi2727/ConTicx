// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RefundRequest, RefundView } from "@/components/useRefund";
import type { OrderView } from "@/lib/types";

// The ticket page's refund part, with the server's answers simulated. It shows
// what the page does with an answer, not that the server gives it.

vi.mock("qrcode", () => ({ default: { toDataURL: async () => "data:image/png;base64," } }));
vi.mock("next/navigation", () => ({ useParams: () => ({ orderId: ORDER_ID }) }));

const ORDER_ID = "3f0c8f5e-7c55-4b57-9a58-0d2f6d1f2a11";
const OLD_ID = "0b0e9a0e-4a3c-4f0a-9a53-7a1a4c1d2e3f";
const REFUND = `/api/orders/${ORDER_ID}/refund`;
const STORED = `conticx:refund:${ORDER_ID}`;
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

type Sent = { requestId: string; tickets: number; amountCents: number };
type Reply = { status: number; body: unknown } | "lost" | "hang";

let order: OrderView;
let current: RefundView; // what GET answers
let getReply: Reply | null; // instead of `current`
let onPost: (sent: Sent, nth: number) => Reply;
let posts: Sent[];
let gets: number;
let realFetch: typeof fetch;
let act: (cb: () => unknown) => Promise<void>;
let page: HTMLElement;
let unmount: () => Promise<void>;

// Three tickets for $100.00. The amounts don't divide evenly, so a page that
// worked them out itself would show something else.
function makeView(change: Partial<RefundView> = {}): RefundView {
  return {
    orderId: ORDER_ID,
    tickets: { bought: 3, valid: 3, returned: 0, refunding: 0 },
    paidCents: 10000,
    refundedCents: 0,
    options: [
      { tickets: 1, amountCents: 3333 },
      { tickets: 2, amountCents: 6667 },
      { tickets: 3, amountCents: 10000 },
    ],
    requests: [],
    ...change,
  };
}

const requestOf = (sent: Sent, status: RefundRequest["status"]): RefundRequest => ({
  id: sent.requestId,
  tickets: sent.tickets,
  amountCents: { 1: 3333, 2: 6667, 3: 10000 }[sent.tickets]!,
  status,
});

function viewWith(sent: Sent, status: RefundRequest["status"]): RefundView {
  const done = status === "done" ? sent.tickets : 0;
  const held = status === "open" || status === "needs_person" ? sent.tickets : 0;
  return makeView({
    tickets: { bought: 3, valid: 3 - done, returned: done, refunding: held },
    refundedCents: done ? requestOf(sent, status).amountCents : 0,
    options: makeView().options.filter((o) => o.tickets <= 3 - done - held),
    requests: [requestOf(sent, status)],
  });
}

const refunded = (sent: Sent): Reply => ({
  status: 200,
  body: { code: "refunded", ...viewWith(sent, "done") },
});
const processing = (sent: Sent): Reply => ({
  status: 202,
  body: { code: "processing", retryAfterMs: 2000, ...viewWith(sent, "open") },
});
const refusal = (code: string, view = makeView()): Reply => ({ status: 409, body: { code, ...view } });

const text = () => (page.textContent ?? "").replace(/\s+/g, " ");
const alertText = () => page.querySelector('[role="alert"]')?.textContent ?? "";
const button = (label: string) =>
  [...page.querySelectorAll("button")].find((b) => b.textContent?.trim() === label);
const select = () => page.querySelector<HTMLSelectElement>("#refund-tickets");
const stored = () => JSON.parse(window.sessionStorage.getItem(STORED) ?? "null");
const store = (id: string, amountCents: number) =>
  window.sessionStorage.setItem(STORED, JSON.stringify({ id, amountCents }));
const settle = (ms = 0) => act(() => vi.advanceTimersByTimeAsync(ms));

async function press(label: string) {
  const target = button(label);
  if (!target) throw new Error(`no button "${label}" in: ${text()}`);
  await act(async () => target.click());
  await settle();
}

async function choose(tickets: number) {
  await act(async () => {
    select()!.value = String(tickets);
    select()!.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

async function askFor(tickets: number) {
  await choose(tickets);
  await press("CONTINUE");
  await press(tickets === 1 ? "RETURN 1 TICKET" : `RETURN ${tickets} TICKETS`);
}

// The words that would claim an outcome nobody knows yet.
function expectNoOutcomeClaimed() {
  expect(text()).not.toMatch(/refunded|is done|paid back|sent back|failed|refused/i);
}

async function show(load: () => Promise<{ default: React.ComponentType }>) {
  const React = await import("react");
  const { createRoot } = await import("react-dom/client");
  const { default: Component } = await load();
  act = React.act as typeof act;
  page = document.createElement("div");
  document.body.appendChild(page);
  const root = createRoot(page);
  await act(async () => {
    root.render(React.createElement(React.StrictMode, null, React.createElement(Component)));
  });
  unmount = () => act(async () => root.unmount());
  await settle();
}

const openTicket = () => show(() => import("@/app/confirmation/[orderId]/page"));

async function reload() {
  await unmount();
  page.remove();
  await openTicket();
}

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  window.sessionStorage.clear();
  order = {
    id: ORDER_ID,
    eventId: "midnight-parade",
    eventDate: "2027-03-06T19:30:00-05:00",
    tierName: "GA",
    quantity: 3,
    unitPriceCents: 3030,
    feeCents: 910,
    amountCents: 10000,
    currency: "USD",
    status: "succeeded",
    ticketsReturned: 0,
    holdExpiresAt: 0,
    createdAt: 0,
  };
  current = makeView();
  getReply = null;
  onPost = refunded;
  posts = [];
  gets = 0;
  realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = `${init?.method ?? "GET"} ${String(input)}`;
    if (request === "POST /api/guest-session") return Response.json({ ok: true });
    if (request === "GET /api/orders") return Response.json({ orders: [order] });
    if (request === `GET /api/orders/${ORDER_ID}/status`) return Response.json(order);
    let reply: Reply;
    if (request === `GET ${REFUND}`) {
      gets++;
      reply = getReply ?? { status: 200, body: current };
    } else if (request === `POST ${REFUND}`) {
      const sent = JSON.parse(String(init?.body)) as Sent;
      posts.push(sent);
      reply = onPost(sent, posts.length);
    } else {
      throw new Error(`unexpected request: ${request}`);
    }
    if (reply === "lost") throw new TypeError("connection lost");
    if (reply === "hang") {
      return new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      });
    }
    return Response.json(reply.body, { status: reply.status });
  }) as typeof fetch;
});

afterEach(async () => {
  await unmount();
  document.body.innerHTML = "";
  globalThis.fetch = realFetch;
  vi.useRealTimers();
});

describe("returning tickets: choosing", () => {
  it("shows the server's amount and the rule before anything is sent", async () => {
    await openTicket();
    expect([...select()!.options].map((o) => o.value)).toEqual(["1", "2", "3"]);
    await choose(2);
    expect(text()).toContain("You get back $66.67");
    expect(text()).toContain(
      "You get back everything you paid for these tickets, the service fee included, in proportion."
    );
    expect(button("RETURN 2 TICKETS")).toBeUndefined();

    await press("CONTINUE");
    expect(text()).toContain("Return 2 tickets and get $66.67 back?");
    expect(text()).toContain("the service fee included, in proportion.");
    expect(posts).toEqual([]);

    await press("RETURN 2 TICKETS");
    expect(posts).toEqual([
      { requestId: expect.stringMatching(UUID_V4), tickets: 2, amountCents: 6667 },
    ]);
  });

  it("offers only what the server offers", async () => {
    current = makeView({ options: [{ tickets: 2, amountCents: 6666 }] });
    await openTicket();
    expect([...select()!.options].map((o) => o.value)).toEqual(["2"]);
    expect(text()).toContain("You get back $66.66");
  });

  it("sends nothing when the buyer goes back", async () => {
    await openTicket();
    await press("CONTINUE");
    await press("GO BACK");
    expect(document.activeElement).toBe(select());
    expect(posts).toEqual([]);
  });

  it("sends one request for a double click", async () => {
    onPost = () => "hang";
    await openTicket();
    await press("CONTINUE");
    await act(async () => {
      const confirm = button("RETURN 1 TICKET")!;
      confirm.click();
      confirm.click();
    });
    await settle();
    expect(posts).toHaveLength(1);
    expect(button("RETURN 1 TICKET")).toBeUndefined();
  });

  it("labels the choice and moves focus along with the steps", async () => {
    await openTicket();
    expect(document.activeElement).toBe(document.body);
    expect(select()!.labels[0].textContent).toBe("How many tickets do you want to return?");
    await press("CONTINUE");
    expect(document.activeElement?.getAttribute("role")).toBe("group");
    await press("RETURN 1 TICKET");
    expect(document.activeElement?.textContent).toBe("Return tickets");
    expect(page.querySelector('[role="status"]')?.textContent).toContain("is done");
  });
});

describe("returning tickets: the answer", () => {
  it("shows what is left after a part refund, and a new decision gets a new id", async () => {
    await openTicket();
    expect(text()).toContain("3 VALID FOR ENTRY");
    await askFor(1);
    expect(text()).toContain("Your refund of $33.33 for 1 ticket is done.");
    expect(text()).toContain("2 VALID FOR ENTRY");
    expect(text()).toContain("1 RETURNED");
    expect(text()).not.toContain("VOID");
    expect(stored()).toBeNull();

    await askFor(1);
    expect(posts[1].requestId).not.toBe(posts[0].requestId);
  });

  it("voids the ticket once every ticket is returned", async () => {
    await openTicket();
    await askFor(3);
    expect(text()).toContain("VOID — REFUNDED");
    expect(text()).not.toContain("VALID FOR ENTRY");
    expect(text()).toContain("Your refund of $100.00 for 3 tickets is done.");
    expect(select()).toBeNull();
  });

  it.each([
    ["refund_refused", "refused and no money was sent back"],
    ["too_many", "can't be returned any more"],
    ["not_paid", "isn't paid"],
    ["request_conflict", "already had an earlier request"],
  ])("treats %s as final", async (code, message) => {
    onPost = () => refusal(code);
    await openTicket();
    await askFor(1);
    expect(alertText()).toContain(message);
    expect(text()).not.toContain("is done");
    expect(text()).toContain("3 VALID FOR ENTRY");
    expect(stored()).toBeNull();
    await settle(60_000);
    expect(posts).toHaveLength(1);
  });

  it("shows a changed amount and asks again, with a new request", async () => {
    // Another tab returned a ticket after this page was opened.
    const changed = makeView({
      tickets: { bought: 3, valid: 2, returned: 1, refunding: 0 },
      options: [
        { tickets: 1, amountCents: 3333 },
        { tickets: 2, amountCents: 6668 },
      ],
    });
    onPost = () => refusal("amount_changed", changed);
    await openTicket();
    await askFor(2);
    expect(alertText()).toContain("nothing was paid back");
    expect(text()).not.toContain("is done");
    expect(stored()).toBeNull();
    expect(text()).toContain("You get back $66.68");
    await settle(60_000);
    expect(posts).toHaveLength(1);

    onPost = refunded;
    await press("CONTINUE");
    expect(text()).toContain("Return 2 tickets and get $66.68 back?");
    expect(posts).toHaveLength(1);
    await press("RETURN 2 TICKETS");
    expect(posts[1]).toMatchObject({ tickets: 2, amountCents: 6668 });
    expect(posts[1].requestId).not.toBe(posts[0].requestId);
  });

  it("says when a person has to look, and keeps those tickets unusable", async () => {
    onPost = (sent) => refusal("needs_person", viewWith(sent, "needs_person"));
    await openTicket();
    await askFor(1);
    expect(text()).toContain("needs a person to look at it. Asking again won't pay twice.");
    expect(text()).toContain("2 VALID FOR ENTRY");
    expect(text()).toContain("1 BEING RETURNED");
    expect(stored().id).toBe(posts[0].requestId);
    await settle(60_000);
    expect(posts).toHaveLength(1);
  });
});

describe("returning tickets: not sure yet", () => {
  it("repeats the same request after a lost answer", async () => {
    onPost = (sent, nth) => (nth < 3 ? "lost" : refunded(sent));
    await openTicket();
    await askFor(1);
    expect(posts).toHaveLength(1);
    expect(stored()).toEqual({ id: posts[0].requestId, amountCents: 3333 });
    expectNoOutcomeClaimed();
    expect(text()).toContain("2 VALID FOR ENTRY");
    expect(text()).toContain("1 BEING RETURNED");

    await settle(2_000);
    expectNoOutcomeClaimed();
    await settle(2_000);
    expect(posts).toEqual([posts[0], posts[0], posts[0]]);
    expect(posts[0].amountCents).toBe(3333);
    expect(text()).toContain("Your refund of $33.33 for 1 ticket is done.");
  });

  it.each<[string, (sent: Sent) => Reply]>([
    ["processing", processing],
    ["a server error", () => ({ status: 503, body: { code: "unavailable" } })],
    ["a success without the details", () => ({ status: 200, body: { code: "refunded" } })],
    ["a lost connection", () => "lost"],
  ])("stops after a few tries on %s, claims nothing, and offers to check again", async (_, reply) => {
    onPost = reply;
    await openTicket();
    await askFor(1);
    expectNoOutcomeClaimed();
    await settle(60_000);
    expect(posts).toHaveLength(6);
    expect(new Set(posts.map((p) => JSON.stringify(p))).size).toBe(1);
    expect(text()).toContain("We don't have a final answer");
    expect(text()).toContain("2 VALID FOR ENTRY");
    expectNoOutcomeClaimed();
    expect(select()).toBeNull();

    onPost = refunded;
    await press("CHECK AGAIN");
    expect(posts[6]).toEqual(posts[0]);
    expect(text()).toContain("is done");
    expect(stored()).toBeNull();
  });

  it("counts no answer at all as a lost one", async () => {
    onPost = (sent, nth) => (nth === 1 ? "hang" : refunded(sent));
    await openTicket();
    await askFor(1);
    expectNoOutcomeClaimed();
    await settle(22_000);
    expect(posts).toEqual([posts[0], posts[0]]);
    expect(text()).toContain("is done");
  });

  it("stops at the request limit and says how long to wait", async () => {
    onPost = () => ({ status: 429, body: { code: "rate_limited", retryAfterSeconds: 300 } });
    await openTicket();
    await askFor(1);
    await settle(60_000);
    expect(posts).toHaveLength(1);
    expect(text()).toContain("wait 300 seconds");
    expectNoOutcomeClaimed();
  });
});

describe("returning tickets: after a reload", () => {
  it("carries on with the same request", async () => {
    onPost = () => "lost";
    await openTicket();
    await askFor(2);
    // The amount the buyer confirmed is repeated, not one read later.
    current = viewWith(posts[0], "open");
    current.requests[0].amountCents = 6000;
    onPost = refunded;
    await reload();
    expect(posts).toEqual([posts[0], posts[0]]);
    expect(text()).toContain("Your refund of $66.67 for 2 tickets is done.");
    expect(stored()).toBeNull();
  });

  it("uses the same id again when the server has no record of it", async () => {
    onPost = () => "lost";
    await openTicket();
    await askFor(1);
    onPost = refunded;
    await reload();
    expect(text()).toContain("no record of your last refund request");
    expect(posts).toHaveLength(1);
    await askFor(2);
    expect(posts[1]).toEqual({ requestId: posts[0].requestId, tickets: 2, amountCents: 6667 });
  });

  it("shows an answer that was lost, without asking again", async () => {
    store(OLD_ID, 3333);
    current = viewWith({ requestId: OLD_ID, tickets: 1, amountCents: 3333 }, "done");
    await openTicket();
    expect(text()).toContain("Your refund of $33.33 for 1 ticket is done.");
    expect(stored()).toBeNull();
    expect(posts).toEqual([]);
  });

  it("keeps only the id and the amount in the browser", async () => {
    onPost = () => "lost";
    await openTicket();
    await askFor(1);
    expect(window.sessionStorage).toHaveLength(1);
    expect(stored()).toEqual({ id: expect.stringMatching(UUID_V4), amountCents: 3333 });
  });
});

describe("the ticket around it", () => {
  it("still shows when the refund part can't load", async () => {
    getReply = { status: 503, body: { code: "unavailable" } };
    await openTicket();
    expect(text()).toContain("3 VALID FOR ENTRY");
    expect(alertText()).toBe("Refund information can't be loaded right now.");
    expect(select()).toBeNull();

    getReply = null;
    await press("CHECK AGAIN");
    expect(select()).not.toBeNull();
    expect(alertText()).toBe("");
  });

  it("calls no ticket valid while it doesn't know about a refund", async () => {
    getReply = "hang";
    store(OLD_ID, 3333);
    await openTicket();
    expect(text()).toContain("CHECKING…");
    await settle(20_000);
    expect(text()).not.toContain("VALID FOR ENTRY");
    expect(alertText()).toContain("We can't check your refund right now.");
  });

  it("isn't voided by an answer that knows no tickets", async () => {
    current = makeView({ tickets: { bought: 0, valid: 0, returned: 0, refunding: 0 }, options: [] });
    await openTicket();
    expect(text()).toContain("3 VALID FOR ENTRY");
    expect(text()).not.toContain("VOID");
    expect(text()).toContain("No tickets on this order can be returned right now.");
  });

  it("no longer says refunds aren't available", async () => {
    await openTicket();
    expect(text()).not.toContain("available yet");
    expect(gets).toBeGreaterThan(0);
  });

  it("My Tickets shows how many are valid and returned", async () => {
    order.ticketsReturned = 1;
    await show(() => import("@/app/my-tickets/page"));
    expect(text()).toContain("2 VALID FOR ENTRY · 1 RETURNED");
  });

  it("My Tickets doesn't count tickets being refunded as valid", async () => {
    order.ticketsReturned = 1;
    order.ticketsRefunding = 1;
    await show(() => import("@/app/my-tickets/page"));
    expect(text()).toContain("1 VALID FOR ENTRY · 1 BEING RETURNED · 1 RETURNED");
  });
});
