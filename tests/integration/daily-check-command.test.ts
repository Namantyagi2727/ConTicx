// The daily check from outside: what it answers when Stripe or a store fails,
// its saved reports, the daily call online, and the command as a real process.

import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET as cronRoute } from "@/app/api/cron/daily-check/route";
import { POST as postRefund } from "@/app/api/orders/[id]/refund/route";
import { POST as webhook } from "@/app/api/webhooks/stripe/route";
import { lastCheck, OtherInstallation, runDailyCheck, type CheckReport } from "@/lib/daily-check";
import { closeDb, db } from "@/lib/db";
import { forgetInstallation } from "@/lib/installation";
import { bookedMovements, expectBooksMatchStripe } from "../helpers/books";
import { adminDb } from "../helpers/database";
import { failRedisCommand } from "../helpers/faults";
import { createOwnedOrder, guestRequest } from "../helpers/guest";
import { makeTestRedis } from "../helpers/redis";
import { signedEvent, signedRefundEvent } from "../helpers/webhook";
import { TEST_DATABASE_URL, TEST_REDIS_TOKEN, TEST_STRIPE_SECRET_KEY, TEST_STRIPE_WEBHOOK_SECRET } from "../setup/constants";
import { getFake } from "../setup/integration";

const r = makeTestRedis();
const VIP = "inventory:midnight-parade:VIP";
const DAY = 24 * 60 * 60;
const seconds = () => Math.floor(Date.now() / 1000);

// Far enough ahead that everything made in the test is old enough to compare.
const check = (options: { all?: boolean; now?: number } = {}) => runDailyCheck({ now: Date.now() + 16 * 60_000, ...options });

// Nothing moves in these tests, so looking again needs no pause.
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

const reports = async () => [...(await adminDb()`select id::int, status, reason from conticx.check_run order by id`)];

// ---------------------------------------------------------------------------

describe("a check that can't finish", () => {
  // Counts what leaves through fetch (Redis and Stripe) and fails the calls
  // `fails` picks, as a 500 from whoever was asked.
  async function withCalls<T>(fails: (n: number) => boolean, run: () => Promise<T>): Promise<{ result: T; calls: number }> {
    const previous = globalThis.fetch;
    let n = 0;
    globalThis.fetch = ((input: string, init?: RequestInit) => {
      n++;
      return fails(n)
        ? Promise.resolve(Response.json({ error: "injected failure" }, { status: 500 }))
        : previous(input, init);
    }) as typeof fetch;
    try {
      return { result: await run(), calls: n };
    } finally {
      globalThis.fetch = previous;
    }
  }

  it("is never clean when Stripe or Redis stop answering at any call, and says so in a saved report", async () => {
    await refund(await paidOrder(2), 1);
    await createOwnedOrder();
    const { paymentId } = await paidOrder(1);
    unseenRefund(paymentId, 100);
    const { result: whole, calls } = await withCalls(() => false, () => check({ all: true }));
    expect(whole.status).toBe("differences");
    expect(calls).toBeGreaterThan(8);

    for (let from = 1; from <= calls; from++) {
      const { result } = await withCalls((n) => n >= from, () => check({ all: true }));
      expect([from, result.status]).toEqual([from, "unfinished"]);
      expect(result.reason).toMatch(/^(stripe_unavailable|stopped_\w+)$/);
      expect((await reports()).at(-1)).toEqual({ id: result.id, status: "unfinished", reason: result.reason });
    }
    // One lost call: the whole answer, or none.
    for (let only = 1; only <= calls; only++) {
      const { result } = await withCalls((n) => n === only, () => check({ all: true }));
      if (result.status !== "unfinished") expect(brief(result)).toEqual(brief(whole));
    }
  });

  it("is unfinished when Stripe stops after the first page", async () => {
    const { paymentId } = await paidOrder(1);
    for (let i = 0; i < 120; i++) getFake().dashboardRefund(paymentId, 1);
    await refundNews("refund.created", getFake().allRefunds()[0].id, paymentId);
    const previous = globalThis.fetch;
    globalThis.fetch = ((input: string, init?: RequestInit) =>
      String(input).includes("balance_transactions") && String(input).includes("starting_after")
        ? Promise.resolve(Response.json({ error: { type: "api_error" } }, { status: 500 }))
        : previous(input, init)) as typeof fetch;
    try {
      expect(await check()).toMatchObject({ status: "unfinished", reason: "stripe_unavailable", movements: 0 });
    } finally {
      globalThis.fetch = previous;
    }
    expect((await check()).movements).toBe(121);
  });

  it("is unfinished when a movement can't be read", async () => {
    const { txn } = await paidOrder(1);
    getFake().tamper(txn, { net: 1.5 });
    expect(await check()).toMatchObject({ status: "unfinished", reason: "stripe_unavailable" });
  });

  it.each(["conticx.line", "conticx.order_statement", "conticx.payment_order"])("is unfinished and saved when Postgres can't read %s", async (name) => {
    await paidOrder(1);
    // The owner takes the app's right to read it away for a moment.
    await adminDb().unsafe(`revoke select on ${name} from conticx_app`);
    let report: CheckReport;
    try {
      report = await check();
    } finally {
      await adminDb().unsafe(`grant select on ${name} to conticx_app`);
    }
    if (name === "conticx.payment_order") {
      // Only the finishing part needs it itself; what it left behind would show.
      expect(["clean", "unfinished"]).toContain(report.status);
    } else {
      expect(report).toMatchObject({ status: "unfinished", reason: "stopped_PostgresError" });
      expect((await reports()).at(-1)).toMatchObject({ id: report.id, status: "unfinished" });
    }
    await expectClean(await check());
  });

  it("fails loudly, and answers nothing like clean, when it can't even be saved", async () => {
    await paidOrder(1);
    await closeDb();
    process.env.DATABASE_URL = "postgres://nobody:wrong@127.0.0.1:1/conticx_test";
    try {
      await expect(check()).rejects.toThrow();
    } finally {
      await closeDb();
      process.env.DATABASE_URL = TEST_DATABASE_URL;
    }
    expect(await reports()).toEqual([]);
  });

  it("keeps what it had found before it stopped", async () => {
    const { paymentId } = await paidOrder(1);
    const { txn } = unseenRefund(paymentId, 100);
    const dispose = failRedisCommand((b) => b.includes('"MGET"'));
    let report: CheckReport;
    try {
      report = await check();
    } finally {
      dispose();
    }
    expect(report.status).toBe("unfinished");
    expect(brief(report)).toEqual([["missing_in_books", txn]]);
  });
});

describe("before it starts", () => {
  it("Stripe can't say which account this is: a saved, unfinished report, and nothing else was done", async () => {
    const { orderId, paymentId } = await createOwnedOrder();
    getFake().pay(paymentId);
    await adminDb()`update conticx.payment_order set hold_expires_at = now() - interval '1 minute' where order_id = ${orderId}`;
    forgetInstallation();
    getFake().accountReturns500 = true;
    const report = await check();
    expect(report).toMatchObject({ status: "unfinished", reason: "stripe_unavailable", finishedEntries: 0, findings: [] });
    expect(await reports()).toEqual([{ id: report.id, status: "unfinished", reason: "stripe_unavailable" }]);
    expect(await bookedMovements()).toEqual([]);
    getFake().accountReturns500 = false;
    expect(await check()).toMatchObject({ status: "clean", finishedEntries: 1 });
  });

  it("Redis can't say it: unfinished as well, but Stripe isn't blamed", async () => {
    await paidOrder(1);
    forgetInstallation();
    const dispose = failRedisCommand((b) => b.includes('"INSTALLATION"'));
    let report: CheckReport;
    try {
      report = await check();
    } finally {
      dispose();
    }
    expect(report.status).toBe("unfinished");
    expect(report.reason).not.toBe("stripe_unavailable");
  });

  it("another installation: refused, nothing looked at, nothing saved", async () => {
    await paidOrder(1);
    forgetInstallation();
    getFake().accountId = "acct_other";
    const calls = getFake().calls.length;
    await expect(check()).rejects.toBeInstanceOf(OtherInstallation);
    expect(await reports()).toEqual([]);
    expect(getFake().calls.slice(calls).map((c) => c.path)).toEqual(["/v1/account"]);
  });
});

describe("a comparison that takes too long", () => {
  // Its limit of 160 seconds passes in a moment. Every other timer stays as it is.
  function limitPassesNow(): void {
    const real = globalThis.setTimeout;
    vi.spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void, ms?: number) =>
      real(run, ms === 160_000 ? 200 : ms)) as typeof setTimeout);
  }
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each<[string, (url: string, body: string) => boolean, number]>([
    ["Stripe's list of movements", (url) => url.includes("/v1/balance_transactions"), 0],
    ["the orders in Redis", (_, body) => body.includes('"MGET"'), 1],
  ])("stops when %s never come, and saves what it had found", async (_, never, found) => {
    const { paymentId } = await paidOrder(1);
    unseenRefund(paymentId, 100);
    const previous = globalThis.fetch;
    globalThis.fetch = ((input: string, init?: RequestInit) =>
      never(String(input), typeof init?.body === "string" ? init.body.toUpperCase() : "")
        ? new Promise(() => {})
        : previous(input, init)) as typeof fetch;
    limitPassesNow();
    let report: CheckReport;
    try {
      report = await check();
    } finally {
      globalThis.fetch = previous;
    }
    expect(report).toMatchObject({ status: "unfinished", reason: "took_too_long" });
    expect(report.findings).toHaveLength(found);
    expect(await reports()).toEqual([{ id: report.id, status: "unfinished", reason: "took_too_long" }]);
  });
});

describe("the last check, as the page shows it", () => {
  it("is stale after 26 hours, whatever it said", async () => {
    expect(await lastCheck()).toBeNull();
    await paidOrder(1);
    await check();
    expect(await lastCheck()).toMatchObject({ status: "clean", movements: 1, differences: 0, stale: false });
    for (const [minutes, stale] of [[26 * 60 - 1, false], [26 * 60 + 1, true]] as const) {
      await forceBooks(`update conticx.check_run set finished_at = now() - interval '${minutes} minutes'`);
      expect([minutes, (await lastCheck())!.stale]).toEqual([minutes, stale]);
    }
    await r.set("inventory:midnight-parade:VIP", 1);
    await check();
    expect(await lastCheck()).toMatchObject({ status: "differences", differences: 1, stale: false });
  });
});

describe("saved reports", () => {
  const run = {
    started_at: "2030-01-01T00:00:00Z", status: "clean", compared_from: null, compared_to: "2030-01-01T00:00:00Z", movements: 0, orders: 0,
    stripe_cents: 0, booked_cents: 0, not_booked_cents: 0, finished_entries: 0 as number | null, reason: null as string | null,
  };
  const difference = { kind: "seats_differ", is_difference: true };
  const shown = { kind: "not_booked", is_difference: false };
  const save = async (change: Partial<typeof run>, findings: unknown[]) => {
    try {
      await db()`select conticx.save_check(${JSON.stringify({ ...run, ...change })}::text::jsonb, ${JSON.stringify(findings)}::text::jsonb)`;
      return "saved";
    } catch (err) {
      return (err as { code: string }).code;
    }
  };

  it("can't say clean with a difference in it, or differences without one, or stop without a reason", async () => {
    expect(await save({}, [difference])).toBe("23514");
    expect(await save({}, [shown, difference])).toBe("23514");
    expect(await save({ status: "differences" }, [])).toBe("23514");
    expect(await save({ status: "differences" }, [shown])).toBe("23514");
    expect(await save({ status: "unfinished" }, [])).toBe("23514");
    expect(await save({ reason: "stopped" }, [])).toBe("23514");
    expect(await save({ status: "fine" }, [])).toBe("23514");
    expect(await save({ finished_entries: null }, [])).toBe("23502"); // has to be said too
    expect(await save({ finished_entries: -1 }, [])).toBe("23514");
    expect(await save({}, [{ kind: "seats_differ" }])).toBe("23502"); // difference or not has to be said
    expect(await reports()).toEqual([]);

    expect(await save({}, [shown])).toBe("saved");
    expect(await save({ status: "differences" }, [difference])).toBe("saved");
    expect(await save({ status: "unfinished", reason: "stripe_unavailable" }, [difference])).toBe("saved");
  });

  it("can't be changed, deleted or emptied, by the app or the owner", async () => {
    await paidOrder(1);
    await r.set(VIP, 3);
    await check();
    const all = async () => JSON.stringify([
      await adminDb()`select * from conticx.check_run`, await adminDb()`select * from conticx.check_finding`,
    ]);
    const before = await all();
    for (const [sql, code] of [[db(), "42501"], [adminDb(), "23001"]] as const) {
      for (const statement of [
        "update conticx.check_run set status = 'clean'",
        "delete from conticx.check_run",
        "truncate conticx.check_run cascade",
        "update conticx.check_finding set is_difference = false",
        "delete from conticx.check_finding",
        "truncate conticx.check_finding",
      ]) {
        const refused = await sql.unsafe(statement).then(() => "accepted", (err) => err.code);
        expect([statement, refused]).toEqual([statement, code]);
      }
    }
    expect(await db().unsafe("insert into conticx.check_finding (run_id, kind, is_difference) values (1, 'x', false)").then(() => "accepted", (err) => err.code)).toBe("42501");
    expect(await all()).toBe(before);
  });
});

describe("the daily call", () => {
  const SECRET = "a-long-enough-secret";
  const call = (authorization?: string) =>
    cronRoute(new Request("http://localhost/api/cron/daily-check", { headers: authorization === undefined ? {} : { authorization } }));

  afterEach(() => {
    delete process.env.CRON_SECRET;
    process.env.CONTICX_MODE = "full";
  });

  async function expectNothingRan(res: Response, status: number, callsBefore: number): Promise<void> {
    expect(res.status).toBe(status);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await reports()).toEqual([]);
    expect(getFake().calls.slice(callsBefore).filter((c) => c.path !== "/v1/account")).toEqual([]);
  }

  it.each([[undefined], [""], ["short"], ["fifteen-letters"]])("can't be started at all with the secret %j", async (secret) => {
    if (secret !== undefined) process.env.CRON_SECRET = secret;
    for (const sent of [undefined, "Bearer ", `Bearer ${secret}`, "Bearer undefined"]) await expectNothingRan(await call(sent), 503, 0);
  });

  it("refuses anything but the exact secret", async () => {
    process.env.CRON_SECRET = SECRET;
    for (const sent of [undefined, "", "Bearer", `Bearer ${SECRET}x`, `Bearer ${SECRET.slice(0, -1)}`, SECRET, `bearer ${SECRET}`, `Basic ${SECRET}`]) {
      await expectNothingRan(await call(sent), 401, 0);
    }
  });

  it("runs with it: 200 with the report, differences included, and 503 when unfinished", async () => {
    process.env.CRON_SECRET = SECRET;
    const { paymentId } = await paidOrder(1, seconds() - 1000);
    const clean = await call(`Bearer ${SECRET}`);
    expect(clean.status).toBe(200);
    expect(await clean.json()).toMatchObject({ status: "clean", movements: 1 });

    const { txn } = unseenRefund(paymentId, 100, seconds() - 1000);
    const found = await call(`Bearer ${SECRET}`);
    expect(found.status).toBe(200);
    expect(await found.json()).toMatchObject({ status: "differences", findings: [{ stripeTxnId: txn }] });

    getFake().movementListReturns500 = true;
    const stopped = await call(`Bearer ${SECRET}`);
    expect(stopped.status).toBe(503);
    expect(await stopped.json()).toMatchObject({ status: "unfinished", reason: "stripe_unavailable" });
    expect((await reports()).map((x) => x.status)).toEqual(["clean", "differences", "unfinished"]);
  });

  it("saves an unfinished report and answers 503 when Stripe can't say which account this is", async () => {
    process.env.CRON_SECRET = SECRET;
    await paidOrder(1);
    forgetInstallation();
    getFake().accountReturns500 = true;
    const res = await call(`Bearer ${SECRET}`);
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ status: "unfinished", reason: "stripe_unavailable" });
    expect(await reports()).toHaveLength(1);
  });

  it("does nothing for another installation's database, or while booking is off", async () => {
    process.env.CRON_SECRET = SECRET;
    await paidOrder(1);
    const calls = getFake().calls.length;
    forgetInstallation();
    getFake().accountId = "acct_other";
    await expectNothingRan(await call(`Bearer ${SECRET}`), 503, calls);
    getFake().accountId = "acct_fake";
    process.env.CONTICX_MODE = "browse-only";
    const res = await call(`Bearer ${SECRET}`);
    expect((await res.clone().json()).code).toBe("browse_only");
    await expectNothingRan(res, 503, calls);
  });
});

describe("the command", () => {
  const NEEDED = [
    "PATH", "HOME", "DATABASE_URL", "UPSTASH_REDIS_REST_URL", "UPSTASH_REDIS_REST_TOKEN", "STRIPE_API_BASE", "STRIPE_SECRET_KEY",
    "NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY", "STRIPE_WEBHOOK_SECRET", "APP_ORIGIN", "CONTICX_MODE", "DAILY_CHECK_PAUSE_MS",
  ];

  // A process of its own, with nothing but the settings it needs.
  async function command(args: string[] = [], change: Record<string, string> = {}): Promise<{ code: number; out: string }> {
    const env = { ...Object.fromEntries(NEEDED.map((name) => [name, process.env[name] ?? ""])), ...change };
    const result = await new Promise<{ code: number; out: string }>((resolve) => {
      execFile(
        process.execPath, ["node_modules/tsx/dist/cli.mjs", "scripts/daily-check.ts", ...args],
        { env: env as unknown as NodeJS.ProcessEnv, timeout: 15_000 },
        (err, stdout, stderr) => resolve({ code: err ? ((err.code as unknown as number) ?? -1) : 0, out: stdout + stderr })
      );
    });
    for (const secret of [TEST_STRIPE_SECRET_KEY, TEST_REDIS_TOKEN, TEST_STRIPE_WEBHOOK_SECRET, new URL(TEST_DATABASE_URL).password, "_secret_"]) {
      expect(result.out).not.toContain(secret);
    }
    return result;
  }

  it("exits with 0 when clean, 1 with differences, 2 when unfinished, and --all looks at everything", async () => {
    const old = seconds() - 10 * DAY;
    const { paymentId } = await paidOrder(1, old);
    await booksWrittenThen();
    const clean = await command();
    expect(clean.out).toContain("Report 1: clean");
    expect(clean.code).toBe(0);

    const { txn } = unseenRefund(paymentId, 12345 - 5000, old);
    expect((await command()).code).toBe(0); // too old for the ordinary span
    const all = await command(["--all"]);
    expect(all.code).toBe(1);
    expect(all.out).toContain("Compared the beginning to");
    expect(all.out).toMatch(new RegExp(`DIFFERENCE  missing_in_books  ${txn}`));
    expect(all.out).toContain("DOES NOT ADD UP");

    getFake().movementListReturns500 = true;
    const stopped = await command();
    expect(stopped.code).toBe(2);
    expect(stopped.out).toContain("unfinished (stripe_unavailable)");
  }, 60_000);

  it("--book writes down a payment that is missing, and the next check is clean", async () => {
    const { paymentId } = await createOwnedOrder();
    getFake().pay(paymentId);
    getFake().tamper(getFake().allMovements()[0].id, { created: seconds() - 1000 });
    expect((await command()).code).toBe(1);
    expect((await command()).out).not.toContain("completed first");
    const booked = await command(["--book", paymentId]);
    expect(booked.out).toContain("paid");
    expect(booked.code).toBe(0);
    await expectBooksMatchStripe();
    expect((await command()).code).toBe(0);
    expect(await reports()).toHaveLength(3); // booking is no check
  }, 60_000);

  it("says how many entries it wrote before comparing", async () => {
    const { orderId, paymentId } = await createOwnedOrder();
    getFake().pay(paymentId);
    await adminDb()`update conticx.payment_order set hold_expires_at = now() - interval '1 minute' where order_id = ${orderId}`;
    const res = await command();
    expect(res.out).toContain("completed first: 1 new entries");
    expect(res.code).toBe(0);
  }, 60_000);

  it("--book ends with 1 when Stripe gives no answer, and with 0 for money it could only book as owed", async () => {
    const { orderId, paymentId } = await paidOrder(1);
    getFake().getReturns500 = true;
    expect((await command(["--book", paymentId])).code).toBe(1);
    getFake().getReturns500 = false;
    getFake().seedPayment({ id: "pi_second", orderId, amount: 11000, status: "succeeded" });
    const owed = await command(["--book", "pi_second"]);
    expect(owed.out).toContain("unmatched_money");
    expect(owed.code).toBe(0);
    await expectBooksMatchStripe();
  }, 60_000);

  it("--book refuses nonsense, and says so when Stripe doesn't know the payment", async () => {
    for (const args of [["--book"], ["--book", "nonsense"], ["--book", "../refunds"], ["--book", "--all"]]) {
      const res = await command(args);
      expect([args, res.code]).toEqual([args, 2]);
      expect(res.out).toContain("Usage:");
    }
    expect(await reports()).toEqual([]);
    expect(getFake().calls.filter((c) => c.path !== "/v1/account")).toEqual([]);
    const unknown = await command(["--book", "pi_not_there"]);
    expect(unknown.out).toContain("pi_not_there: unknown_payment");
    expect(unknown.code).toBe(1);
    expect(await bookedMovements()).toEqual([]);
  }, 60_000);

  it("stops with 2 for missing settings, a live key and another installation", async () => {
    await paidOrder(1);
    expect((await command([], { DATABASE_URL: "" })).code).toBe(2);
    expect((await command([], { STRIPE_SECRET_KEY: "sk_live_x" })).code).toBe(2);
    const elsewhere = await command([], { CONTICX_REDIS_PREFIX: "other" });
    expect(elsewhere.code).toBe(2);
    expect(elsewhere.out).toContain("belongs to another");
    expect((await command([], { DATABASE_URL: "postgres://nobody:hidden_word@127.0.0.1:1/x" })).out).not.toContain("hidden_word");
    expect(await reports()).toEqual([]);
  }, 60_000);
});
