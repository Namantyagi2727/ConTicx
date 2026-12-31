// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  SCENARIOS,
  type BreakItOverview,
  type EntryView,
  type LastCheck,
  type RunView,
  type StepView,
} from "@/lib/break-it-scenarios";

// The break-it page with the server's answers simulated. It shows what the page
// does with an answer, not that the server gives it.

// The address bar: pushing a new address renders the page again.
const nav = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  const state = { params: new URLSearchParams(), visited: [] as string[] };
  const go = (href: string) => {
    state.visited.push(href);
    state.params = new URLSearchParams(href.split("?")[1] ?? "");
    listeners.forEach((l) => l());
  };
  const subscribe = (l: () => void) => {
    listeners.add(l);
    return () => void listeners.delete(l);
  };
  return { state, go, subscribe, router: { push: go, replace: go } };
});
vi.mock("next/navigation", async () => {
  const { useSyncExternalStore } = await import("react");
  return {
    useRouter: () => nav.router,
    useSearchParams: () => useSyncExternalStore(nav.subscribe, () => nav.state.params),
  };
});

const RUN_ID = "0b0e9a0e-4a3c-4f0a-9a53-7a1a4c1d2e3f";
const OTHER_ID = "3f0c8f5e-7c55-4b57-9a58-0d2f6d1f2a11";
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

type Sent = { scenario: string; runId: string };
type Reply = { status: number; body: unknown } | "lost";

let overview: BreakItOverview;
let overviewReply: Reply | null; // instead of `overview`
let onPost: (sent: Sent, nth: number) => Reply | Promise<Reply>;
let onRead: (id: string, nth: number) => Reply;
let posts: Sent[];
let reads: string[];
let realFetch: typeof fetch;
let act: (cb: () => unknown) => Promise<void>;
let page: HTMLElement;
let unmount: () => Promise<void>;

const NOT_FOUND: Reply = { status: 404, body: { code: "not_found" } };
const ok = (body: unknown): Reply => ({ status: 200, body });

const accounts = (balance: number, fees: number, sales: number): StepView["after"]["accounts"] => [
  { account: "stripe_balance", cents: balance },
  { account: "stripe_fees", cents: fees },
  { account: "sales", cents: sales },
  { account: "refunds", cents: 0 },
  { account: "owed_to_buyers", cents: 0 },
];

const paid: StepView = {
  title: "The buyer pays",
  detail: "Stripe takes the payment.",
  simulated: false,
  outcome: "ok",
  at: "2026-12-28T10:00:01Z",
  newEntryIds: [],
  after: { orderStatus: "pending", validTickets: 0, seatsLeft: 8, accounts: accounts(0, 0, 0) },
};
const delivered: StepView = {
  title: "The message arrives",
  detail: "We deliver it ourselves.",
  simulated: true,
  outcome: "nothing_new",
  at: "2026-12-28T10:00:02Z",
  newEntryIds: [41],
  after: { orderStatus: "succeeded", validTickets: 2, seatsLeft: 7, accounts: accounts(9583, 317, -9900) },
};
const sale: EntryView = {
  id: 41,
  number: 1,
  kind: "sale",
  stripeId: "txn_unit_1",
  stripeTime: "2026-12-28T10:00:01Z",
  lines: [
    { account: "stripe_balance", cents: 9583 },
    { account: "stripe_fees", cents: 317 },
    { account: "sales", cents: -9900 },
  ],
};

function makeRun(id: string, change: Partial<RunView> = {}): RunView {
  return {
    id,
    scenario: "same_message_twice",
    status: "done",
    startedAt: "2026-12-28T10:00:00Z",
    finishedAt: "2026-12-28T10:00:09Z",
    steps: [paid, delivered],
    entries: [sale],
    accounts: accounts(9583, 317, -9900),
    totalCents: 0,
    statement: null,
    verdict: { balanced: true, matchesStripe: true, stripeMovements: 1, problems: [] },
    ...change,
  };
}
const running = (id: string, steps: StepView[]) =>
  makeRun(id, { status: "running", finishedAt: null, steps, entries: [], accounts: accounts(0, 0, 0), verdict: null });

const text = () => (page.textContent ?? "").replace(/\s+/g, " ");
const statusText = () =>
  page.querySelector('section[aria-labelledby="run-heading"] [role="status"]')?.textContent ?? "";
const startButtons = () =>
  [...page.querySelectorAll("button")].filter((b) => b.textContent?.startsWith("RUN IT"));
const button = (label: string) => [...page.querySelectorAll("button")].find((b) => b.textContent === label)!;
const step = (title: string) =>
  [...page.querySelectorAll("ol > li")].find((li) => li.querySelector("h4")?.textContent === title)!;
const settle = (ms = 0) => act(() => vi.advanceTimersByTimeAsync(ms));

async function press(target: HTMLElement) {
  await act(async () => target.click());
  await settle();
}

async function openPage(run?: string) {
  nav.state.params = new URLSearchParams(run ? { run } : {});
  const React = await import("react");
  const { createRoot } = await import("react-dom/client");
  const { default: BreakItPage } = await import("@/app/break-it/page");
  act = React.act as typeof act;
  page = document.createElement("div");
  document.body.appendChild(page);
  const root = createRoot(page);
  await act(async () => {
    root.render(React.createElement(React.StrictMode, null, React.createElement(BreakItPage)));
  });
  unmount = () => act(async () => root.unmount());
  await settle();
}

async function openRun(run: RunView) {
  onRead = () => ok(run);
  await openPage(run.id);
}

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  overview = { scenarios: SCENARIOS, runs: [], lastCheck: null, seatsPerRun: 10, standIn: false };
  overviewReply = null;
  onPost = (sent) => ok(makeRun(sent.runId));
  onRead = () => NOT_FOUND;
  nav.state.visited = [];
  posts = [];
  reads = [];
  realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = `${init?.method ?? "GET"} ${String(input)}`;
    let reply: Reply;
    if (request === "POST /api/guest-session") reply = ok({ ok: true });
    else if (request === "GET /api/break-it") reply = overviewReply ?? ok(overview);
    else if (request === "POST /api/break-it") {
      const sent = JSON.parse(String(init?.body)) as Sent;
      posts.push(sent);
      reply = await onPost(sent, posts.length);
    } else if (request.startsWith("GET /api/break-it/")) {
      const id = request.slice("GET /api/break-it/".length);
      reads.push(id);
      reply = onRead(id, reads.length);
    } else throw new Error(`unexpected request: ${request}`);
    if (reply === "lost") throw new TypeError("connection lost");
    return Response.json(reply.body, { status: reply.status });
  }) as typeof fetch;
});

afterEach(async () => {
  await unmount();
  document.body.innerHTML = "";
  globalThis.fetch = realFetch;
  vi.useRealTimers();
});

describe("break-it page: before starting", () => {
  it("explains every scenario, what is real and what is simulated", async () => {
    await openPage();
    for (const s of SCENARIOS) {
      const card = [...page.querySelectorAll("li")].find((li) => li.querySelector("h3")?.textContent === s.title)!;
      expect(card.textContent).toContain(s.question);
      expect(card.textContent).toContain(s.real);
      expect(card.textContent).toContain(s.simulated ?? "Nothing is simulated.");
    }
    expect(startButtons()).toHaveLength(SCENARIOS.length);
    expect(text()).toContain("no real money moves");
    expect(posts).toEqual([]);
  });

  it("only explains in the browse-only demo", async () => {
    overviewReply = { status: 503, body: { code: "browse_only" } };
    await openPage();
    expect(startButtons()).toEqual([]);
    expect(text()).toContain("browse-only");
    expect(text()).toContain(SCENARIOS[0].question);
    expect(text()).toContain("no real money moves");
  });

  it("offers no start while the server can't be reached", async () => {
    overviewReply = "lost";
    await openPage();
    expect(startButtons()).toEqual([]);
    expect(text()).toContain("can't reach our server");
    overviewReply = null;
    await press(button("TRY AGAIN"));
    expect(startButtons()).toHaveLength(SCENARIOS.length);
  });

  const check = (change: Partial<LastCheck>): LastCheck => ({
    finishedAt: "2026-12-28T03:00:00Z",
    status: "clean",
    movements: 12,
    differences: 0,
    stale: false,
    ...change,
  });
  it.each<[string, LastCheck | null, string, RegExp | null]>([
    ["clean", check({}), "clean. 12 movements at Stripe compared, no differences.", /more than a day ago/],
    ["clean, but old", check({ stale: true }), "more than a day ago: the check since then is missing.", null],
    ["differences", check({ status: "differences", differences: 2 }), "2 differences found.", /clean|no differences/],
    ["unfinished", check({ status: "unfinished" }), "didn't finish", /clean|no differences/],
    ["none yet", null, "No daily check of the books has run yet.", /clean|no differences/],
  ])("last check: %s", async (_, lastCheck, says, never) => {
    overview.lastCheck = lastCheck;
    await openPage();
    expect(text()).toContain(says);
    if (never) expect(text()).not.toMatch(never);
  });
});

describe("break-it page: a run", () => {
  it("shows the steps as they happen, then the result", async () => {
    let finish: (reply: Reply) => void = () => {};
    onPost = () => new Promise<Reply>((resolve) => (finish = resolve));
    onRead = (id, nth) => (nth === 1 ? NOT_FOUND : ok(running(id, nth === 2 ? [paid] : [paid, delivered])));
    await openPage();
    await press(startButtons()[1]);
    expect(posts).toEqual([{ scenario: "same_message_twice", runId: expect.stringMatching(UUID_V4) }]);
    expect(nav.state.params.get("run")).toBe(posts[0].runId);
    expect(document.activeElement?.id).toBe("run-heading");
    expect(startButtons().every((b) => b.disabled)).toBe(true);

    await settle(1_000);
    expect(statusText()).toContain("Waiting for the run");
    await settle(1_000);
    expect(statusText()).toContain("1 step so far. Latest: The buyer pays. Worked.");
    await settle(1_000);
    expect(statusText()).toContain("2 steps so far. Latest: The message arrives.");
    expect(text()).not.toMatch(/adds up\.|books match|books balance/);

    await act(async () => finish(ok(makeRun(posts[0].runId))));
    await settle();
    expect(statusText()).toBe("Finished. Every dollar adds up.");
    const before = reads.length;
    await settle(10_000);
    expect(reads).toHaveLength(before);
    expect(posts).toHaveLength(1);
    expect(startButtons().every((b) => !b.disabled)).toBe(true);
  });

  it("starts one run for a double click", async () => {
    onPost = () => new Promise<Reply>(() => {});
    await openPage();
    await act(async () => {
      const [first] = startButtons();
      first.click();
      first.click();
    });
    await settle();
    expect(posts).toHaveLength(1);
    expect(nav.state.visited).toEqual([`/break-it?run=${posts[0].runId}`]);
  });

  it("marks exactly the simulated steps, and shows what each step changed", async () => {
    await openRun(makeRun(RUN_ID));
    expect(step("The message arrives").textContent).toContain("SIMULATED");
    expect(step("The buyer pays").textContent).not.toContain("SIMULATED");

    const after = step("The message arrives").textContent;
    expect(after).toContain("Accepted, nothing left to do");
    expect(after).toContain("Sale #1 (Stripe balance +$95.83, Stripe fees +$3.17, Sales −$99.00)");
    expect(after).toContain("Order: Paid");
    expect(after).toContain("Valid tickets: 2");
    expect(after).toContain("Seats left: 7 of 10");
    expect(step("The buyer pays").textContent).toContain("New entries: none");
  });

  it("lists the entries in a table with a column for each account and the total", async () => {
    await openRun(makeRun(RUN_ID));
    const rows = [...page.querySelectorAll("table tr")].map((tr) =>
      [...tr.children].map((c) => c.textContent)
    );
    expect(rows[0]).toEqual(["Entry", "Stripe balance", "Stripe fees", "Sales", "Refunds", "Owed to buyers"]);
    expect(rows[1].slice(1)).toEqual(["+$95.83", "+$3.17", "−$99.00", "nothing", "nothing"]);
    expect(rows[2]).toEqual(["Each account", "+$95.83", "+$3.17", "−$99.00", "$0.00", "$0.00"]);
    expect(rows[3]).toEqual(["Total of all lines", "$0.00"]);
  });

  it("shows the server's totals, not its own, also for entries of no step", async () => {
    await openRun(
      makeRun(RUN_ID, {
        steps: [paid],
        accounts: accounts(9608, 317, -9900),
        totalCents: 25,
        verdict: { balanced: false, matchesStripe: true, stripeMovements: 1, problems: [] },
      })
    );
    expect(page.querySelectorAll("tbody tr")).toHaveLength(1);
    expect(page.querySelector("tfoot tr")?.textContent).toContain("Each account+$96.08+$3.17");
    expect(page.querySelector("tfoot tr:last-child")?.textContent).toContain("+$0.25");
    expect(text()).toContain("The books don't balance. All lines together: +$0.25.");
    expect(statusText()).toContain("doesn't add up");
    expect(text()).not.toContain("Every dollar adds up.");
  });
});

describe("break-it page: the result", () => {
  it("says when everything fits", async () => {
    await openRun(makeRun(RUN_ID));
    expect(text()).toContain("The books balance: all lines together are zero.");
    expect(text()).toContain("The books match Stripe (1 movement there).");
    expect(text()).toContain("No problems found");
  });

  it("says when the books don't match Stripe", async () => {
    await openRun(
      makeRun(RUN_ID, {
        verdict: { balanced: true, matchesStripe: false, stripeMovements: 3, problems: [] },
      })
    );
    expect(statusText()).toBe("Finished, but it doesn't add up. See the result below.");
    expect(text()).toContain("The books don't match Stripe (3 movements there).");
    expect(text()).not.toMatch(/books match Stripe|Every dollar adds up\./);
  });

  it("names the problems", async () => {
    await openRun(
      makeRun(RUN_ID, {
        verdict: {
          balanced: true,
          matchesStripe: true,
          stripeMovements: 1,
          problems: ["paid_without_ticket", "something_new"],
        },
      })
    );
    expect(statusText()).toContain("doesn't add up");
    expect(text()).toContain("there is no ticket for it (paid_without_ticket)");
    expect(text()).toContain("Problem: something_new");
    expect(text()).not.toContain("No problems found");
  });

  it.each<[string, Partial<RunView>, string]>([
    ["failed", { status: "failed", verdict: null }, "stopped before the end, so it shows nothing"],
    ["finished without a result", { verdict: null }, "no result"],
  ])("claims nothing for a run that %s", async (_, change, says) => {
    await openRun(makeRun(RUN_ID, change));
    expect(statusText()).toContain(says);
    expect(text()).not.toMatch(/Every dollar adds up\.|books match|books balance|No problems found/);
  });
});

describe("break-it page: Stripe or the stand-in", () => {
  const DEMO = "This is a local demo. It talks to a stand-in, not to Stripe.";
  const check: LastCheck = {
    finishedAt: "2026-12-28T03:00:00Z",
    status: "clean",
    movements: 12,
    differences: 0,
    stale: false,
  };
  const realLabels = () => new Set([...page.querySelectorAll("li dt:first-child")].map((dt) => dt.textContent));

  it("says at the top that it talks to a stand-in, and claims nothing about Stripe", async () => {
    overview.standIn = true;
    overview.lastCheck = check;
    await openRun(makeRun(RUN_ID));
    expect(page.querySelector("h1 + p")?.textContent).toBe(DEMO);
    expect(text()).not.toContain("Everything here is Stripe's test mode");
    expect(text()).toContain("compare our books with the stand-in's");
    expect(text()).toContain("12 movements at the stand-in compared");
    expect(text()).toContain("The books match the stand-in (1 movement there).");
    expect(text()).not.toMatch(/match Stripe|at Stripe compared/);
    expect(realLabels()).toContain("Real only when it runs against Stripe");
    expect(realLabels()).not.toContain("Real");
  });

  it("names Stripe's test mode when it really talks to Stripe", async () => {
    overview.lastCheck = check;
    await openRun(makeRun(RUN_ID));
    expect(text()).not.toMatch(/stand-in/);
    expect(text()).toContain("Everything here is Stripe's test mode: no real money moves.");
    expect(text()).toContain("compare our books with Stripe's");
    expect(text()).toContain("12 movements at Stripe compared");
    expect(text()).toContain("The books match Stripe (1 movement there).");
    expect(realLabels()).toContain("Real");
  });

  it("claims neither before the server has said which", async () => {
    overviewReply = "lost";
    await openRun(makeRun(RUN_ID));
    expect(text()).not.toMatch(/Everything here is Stripe's test mode|match Stripe|stand-in/);
    expect(text()).toContain("The books match the payment service (1 movement there).");
  });
});

describe("break-it page: a run that broke off", () => {
  it("says at the last step that the run stopped there", async () => {
    const stopped: StepView = { ...paid, title: "The run stopped", detail: "Stripe didn't answer.", outcome: "stopped" };
    await openRun(makeRun(RUN_ID, { status: "failed", steps: [paid, stopped], verdict: null }));
    expect(step("The run stopped").textContent).toContain("Outcome: The run broke off here");
    expect(step("The run stopped").textContent).not.toMatch(/Worked|Turned away|Accepted/);
    expect(statusText()).toContain("stopped before the end");
  });
});

describe("break-it page: lost answers and refusals", () => {
  it("sends the same run id again after a lost answer", async () => {
    onPost = (sent, nth) => (nth === 1 ? "lost" : ok(makeRun(sent.runId)));
    await openPage();
    await press(startButtons()[1]);
    await settle(2_000);
    expect(posts).toEqual([posts[0], posts[0]]);
    expect(statusText()).toBe("Finished. Every dollar adds up.");
  });

  it("keeps the same run id when the buyer tries again", async () => {
    onPost = () => "lost";
    await openPage();
    await press(startButtons()[1]);
    await settle(10_000);
    expect(posts).toHaveLength(3);
    expect(statusText()).toContain("didn't start");

    onPost = (sent) => ok(makeRun(sent.runId));
    await press(button("TRY AGAIN"));
    expect(posts).toHaveLength(4);
    expect(new Set(posts.map((p) => p.runId)).size).toBe(1);
    expect(statusText()).toBe("Finished. Every dollar adds up.");
  });

  it("follows a run whose answer was lost", async () => {
    onPost = () => "lost";
    onRead = (id, nth) => ok(nth < 4 ? running(id, [paid]) : makeRun(id));
    await openPage();
    await press(startButtons()[1]);
    await settle(10_000);
    expect(posts).toHaveLength(1);
    expect(statusText()).toBe("Finished. Every dollar adds up.");
  });

  it("shows the visitor's other run when that one is still going", async () => {
    onPost = () => ({ status: 409, body: { code: "run_in_progress", runId: OTHER_ID } });
    onRead = (id) => (id === OTHER_ID ? ok(running(id, [paid])) : NOT_FOUND);
    await openPage();
    await press(startButtons()[0]);
    expect(nav.state.params.get("run")).toBe(OTHER_ID);
    expect(text()).toContain("Another run of yours is still going");
    expect(statusText()).toContain("1 step so far");
    expect(posts).toHaveLength(1);
  });

  it("says when the limit is reached, and shows no run", async () => {
    onPost = () => ({ status: 429, body: { code: "rate_limited", retryAfterSeconds: 1500 } });
    await openPage();
    await press(startButtons()[0]);
    expect(page.querySelector('[role="alert"]')?.textContent).toContain("Try again in 25 minutes.");
    expect(document.activeElement?.getAttribute("role")).toBe("alert");
    expect(nav.state.params.get("run")).toBeNull();
    expect(page.querySelector("#run-heading")).toBeNull();
    expect(posts).toHaveLength(1);
  });
});

describe("break-it page: after a reload", () => {
  it("shows the run in the address and starts nothing", async () => {
    onRead = (id, nth) => ok(nth < 4 ? running(id, [paid]) : makeRun(id));
    await openPage(RUN_ID);
    expect(statusText()).toContain("1 step so far");
    expect(document.activeElement).toBe(document.body);
    await settle(5_000);
    expect(statusText()).toBe("Finished. Every dollar adds up.");
    expect(new Set(reads)).toEqual(new Set([RUN_ID]));
    expect(posts).toEqual([]);
  });

  it("says when there is no such run", async () => {
    await openPage(RUN_ID);
    expect(statusText()).toContain("There is no run with this link");
  });

  it("lists the visitor's earlier runs", async () => {
    overview.runs = [
      { id: RUN_ID, scenario: "pay_twice", status: "done", startedAt: "2026-12-28T10:00:00Z" },
      { id: OTHER_ID, scenario: "two_refunds", status: "failed", startedAt: "2026-12-28T09:00:00Z" },
    ];
    await openPage();
    const links = [...page.querySelectorAll('a[href^="/break-it?run="]')];
    expect(links.map((a) => a.getAttribute("href"))).toEqual([`/break-it?run=${RUN_ID}`, `/break-it?run=${OTHER_ID}`]);
    expect(links[1].textContent).toContain("Two refunds at once");
    expect(links[1].textContent).toContain("Stopped early");
  });
});
