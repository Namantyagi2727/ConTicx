// The daily check: do our books, tickets and seats agree with Stripe and with
// each other? It finishes normal work that stopped halfway, compares, and
// saves a report. It never repairs a difference: that is a person's decision.

import { compareMovements, type Comparison, type MovementFinding } from "./compare-movements";
import { db } from "./db";
import { getEvents } from "./events";
import { installationMatches } from "./installation";
import { bookedMovements, booksOutOfBalance, countEntries, unsettledPayments } from "./ledger";
import { errorKind, logEvent } from "./log";
import { tierHasOrders } from "./payment-orders";
import { allOrderStatements, readOrderStatement } from "./order-statement";
import { finishOpenRefunds } from "./refunds";
import {
  peekOrder,
  peekOrders,
  pendingHoldIds,
  readSeatCounter,
  reconcilePaymentById,
  settleExpiredHolds,
} from "./store";
import { isStripeError, listMovements } from "./stripe";
import { isPracticeEvent, type LastCheck } from "./break-it-scenarios";
import type { Order } from "./types";

// Young movements may still be on their way into the books.
const SETTLE_SECONDS = 15 * 60;
const OVERLAP_SECONDS = 24 * 60 * 60;

// The scheduled call may take 300 seconds in all.
const FINISHING_MS = 100_000;
const CHECKING_MS = 160_000;

// Between two looks at something that doesn't fit. Longer than one call to
// Stripe may take, because an order can wait for that between its two stores.
const PAUSE_MS = 12_000;

function pauseMs(): number {
  const raw = Number(process.env.DAILY_CHECK_PAUSE_MS);
  return Number.isFinite(raw) && raw >= 0 && process.env.DAILY_CHECK_PAUSE_MS ? raw : PAUSE_MS;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export interface Finding {
  // missing_in_books | only_in_books | numbers_differ | not_booked |
  // order_problem | seats_differ | books_out_of_balance
  kind: string;
  isDifference: boolean;
  stripeTxnId?: string;
  stripeTime?: string;
  orderId?: string;
  detail: Record<string, string | number | null>;
}

export interface CheckReport {
  id: number;
  // Entries the finishing work wrote just before the comparison.
  finishedEntries: number;
  status: "clean" | "differences" | "unfinished";
  comparedFrom: string | null;
  comparedTo: string;
  movements: number;
  orders: number;
  stripeCents: number;
  bookedCents: number;
  notBookedCents: number;
  reason: string | null;
  findings: Finding[];
}

const iso = (seconds: number) => new Date(seconds * 1000).toISOString();

// These settings belong to another installation. Nothing was looked at, and
// nothing saved in what may be somebody else's database.
export class OtherInstallation extends Error {}

export async function runDailyCheck(options: { all?: boolean; now?: number } = {}): Promise<CheckReport> {
  const now = options.now ?? Date.now();
  const startedAt = new Date(now).toISOString();
  const to = Math.floor(now / 1000) - SETTLE_SECONDS;
  let from: number | null = null;
  let comparison: Comparison = { findings: [], movements: 0, stripeCents: 0, bookedCents: 0, notBookedCents: 0 };
  let orders = 0;
  const findings: Finding[] = [];
  let reason: string | null = null;
  let finishedEntries = 0;

  // Entries are only ever added, so the comparison can stop at any point.
  const compare = async () => {
    from = options.all ? null : await compareFrom();

    const real = await listMovements(from, to);
    if (!real) throw new Unfinished("stripe_unavailable");
    comparison = compareMovements(real, await bookedMovements(from, to, real.map((m) => m.id)));
    findings.push(...comparison.findings.map(movementFinding));

    const books = await booksOutOfBalance();
    if (books.totalCents !== 0 || books.badEntries !== 0) {
      findings.push({ kind: "books_out_of_balance", isDifference: true, detail: { ...books } });
    }

    const looked = await checkOrdersAndSeats();
    orders = looked.orders;
    findings.push(...looked.findings);
  };

  try {
    let ours: boolean;
    try {
      ours = await installationMatches();
    } catch (err) {
      throw isStripeError(err) ? new Unfinished("stripe_unavailable") : err;
    }
    if (!ours) throw new OtherInstallation();
    const before = await countEntries();
    await finishNormalWork();
    finishedEntries = (await countEntries()) - before;
    await withinTime(compare(), CHECKING_MS);
  } catch (err) {
    if (err instanceof OtherInstallation) throw err;
    reason = err instanceof Unfinished ? err.reason : `stopped_${errorKind(err)}`;
    logEvent("error", "daily_check.unfinished", { reason, errorKind: errorKind(err) });
  }

  const differences = findings.filter((f) => f.isDifference).length;
  const status: CheckReport["status"] = reason ? "unfinished" : differences > 0 ? "differences" : "clean";
  const report = {
    finishedEntries,
    status,
    comparedFrom: from === null ? null : iso(from),
    comparedTo: iso(to),
    movements: comparison.movements,
    orders,
    stripeCents: comparison.stripeCents,
    bookedCents: comparison.bookedCents,
    notBookedCents: comparison.notBookedCents,
    reason,
    findings: [...findings],
  } satisfies Omit<CheckReport, "id">;
  const id = await save(startedAt, report);
  logEvent(status === "clean" ? "info" : "warn", "daily_check.finished", { outcome: status });
  return { id, ...report };
}

// A check that is cut off by the platform would leave no report at all.
async function withinTime(work: Promise<void>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const tooLong = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Unfinished("took_too_long")), ms);
  });
  try {
    await Promise.race([work, tooLong]);
  } finally {
    clearTimeout(timer);
    work.catch(() => {});
  }
}

class Unfinished extends Error {
  constructor(readonly reason: string) {
    super(reason);
  }
}

// The same steps a buyer's request would run. Each part on its own: if one
// can't be finished, the comparison shows what is left.
async function finishNormalWork(): Promise<void> {
  // Whatever is left when the time is up shows in the comparison.
  const deadline = Date.now() + FINISHING_MS;
  const parts: [string, () => Promise<unknown>][] = [
    ["holds", () => settleExpiredHolds(deadline)],
    ["payments", () => settleKnownPayments(deadline)],
    ["refunds", () => finishOpenRefunds(500, deadline)],
  ];
  for (const [name, run] of parts) {
    try {
      await run();
    } catch (err) {
      logEvent("warn", "daily_check.work_left", { reason: name, errorKind: errorKind(err) });
    }
  }
}

// Paid orders nobody looked at again, also when Redis has lost them.
async function settleKnownPayments(deadline: number): Promise<void> {
  for (const { orderId, paymentId, eventId } of await unsettledPayments(1000)) {
    if (Date.now() > deadline) return;
    try {
      const order = await peekOrder(orderId);
      // Money is booked before the ticket is valid. So an order that is already
      // paid here but not in the books isn't unfinished work: its entry is
      // gone, and that must be reported, not quietly written again. The same
      // goes for a practice order Redis has forgotten.
      if (order ? order.status !== "pending" : isPracticeEvent(eventId)) continue;
      await reconcilePaymentById(paymentId);
    } catch (err) {
      // One that can't be read must not keep the others waiting.
      logEvent("warn", "daily_check.work_left", { orderId, reason: "payment", errorKind: errorKind(err) });
    }
  }
}

// From the last finished check, with a day of overlap. Further back if that
// check still had an older difference, or if anything older was written into
// the books since: a correction today to last month's sale is news too.
async function compareFrom(): Promise<number | null> {
  const [last] = await db()`
    select r.compared_from is null as from_start,
           extract(epoch from r.compared_to)::bigint::text as compared_to,
           (select extract(epoch from min(f.stripe_time))::bigint::text from conticx.check_finding f
             where f.run_id = r.id and f.is_difference) as oldest,
           (select extract(epoch from min(e.stripe_created_at))::bigint::text from conticx.entry e
             where e.created_at > r.started_at - interval '10 minutes') as written_since
      from conticx.check_run r where r.status <> 'unfinished' order by r.id desc limit 1`;
  if (!last) return null;
  const since = [last.compared_to, last.oldest, last.written_since].filter((s) => s !== null);
  return Math.min(...since.map(Number)) - OVERLAP_SECONDS;
}

function movementFinding(f: MovementFinding): Finding {
  if (f.kind === "only_in_books") {
    return {
      kind: f.kind,
      isDifference: true,
      stripeTxnId: f.booked.id,
      stripeTime: iso(f.booked.created),
      orderId: f.booked.orderId,
      detail: { bookedNet: f.booked.net, bookedFee: f.booked.fee },
    };
  }
  const m = f.movement;
  return {
    kind: f.kind,
    isDifference: f.kind !== "not_booked",
    stripeTxnId: m.id,
    stripeTime: iso(m.created),
    ...(f.kind === "numbers_differ" ? { orderId: f.booked.orderId } : {}),
    detail: {
      stripeType: m.type,
      source: m.sourceId,
      payment: m.paymentId,
      stripeNet: m.net,
      stripeFee: m.fee,
      ...(f.kind === "numbers_differ"
        ? { bookedNet: f.booked.net, bookedFee: f.booked.fee, bookedTime: iso(f.booked.created) }
        : {}),
    },
  };
}

function seatsHeld(order: Order): number {
  if (order.status === "pending") return order.quantity;
  if (order.status === "succeeded" || order.status === "refunded") {
    return order.quantity - (order.ticketsReturned ?? 0);
  }
  return 0;
}

const tierKey = (eventId: string, tierName: string) => `${eventId}|${tierName}`;

async function checkOrdersAndSeats(): Promise<{ orders: number; findings: Finding[] }> {
  const suspects = new Map<string, string[]>();
  const seen = new Set<string>();
  for await (const { statement } of allOrderStatements()) {
    seen.add(statement.orderId);
    if (statement.problems.length > 0) suspects.set(statement.orderId, statement.problems);
  }
  // Orders that hold seats and that Postgres has never heard of.
  for (const id of await pendingHoldIds()) {
    if (seen.has(id)) continue;
    seen.add(id);
    const statement = await readOrderStatement(id);
    if (statement && statement.problems.length > 0) suspects.set(id, statement.problems);
  }

  const findings: Finding[] = [];
  // They may be moving just now. Look again, at growing intervals, until the
  // pause is over. Only what was wrong every single time counts.
  const end = Date.now() + pauseMs();
  for (let wait = 100; suspects.size > 0 && Date.now() < end; wait *= 2) {
    await sleep(Math.min(wait, end - Date.now()));
    for (const [orderId, before] of suspects) {
      const now = (await readOrderStatement(orderId))?.problems ?? [];
      const still = before.filter((problem) => (now as string[]).includes(problem));
      if (still.length > 0) suspects.set(orderId, still);
      else suspects.delete(orderId);
    }
  }
  for (const [orderId, problems] of suspects) {
    const event = (await readOrderStatement(orderId))?.eventId ?? null;
    for (const problem of problems) {
      findings.push({ kind: "order_problem", isDifference: true, orderId, detail: { problem, event } });
    }
  }
  findings.push(...(await seatFindings()));
  return { orders: seen.size, findings };
}

// Seats move with every booking, and the counter and the orders can't be read
// in one moment. So a tier only counts as wrong if it is wrong every time.
const SEAT_COUNTS = 8;

async function seatFindings(): Promise<Finding[]> {
  let wrong = await tiersThatDontFit();
  for (let count = 1; count < SEAT_COUNTS && wrong.length > 0; count++) {
    await sleep(pauseMs() / SEAT_COUNTS);
    const tier = (f: Finding) => tierKey(String(f.detail.event), String(f.detail.tier));
    const before = new Set(wrong.map(tier));
    wrong = (await tiersThatDontFit()).filter((f) => before.has(tier(f)));
  }
  return wrong;
}

async function tiersThatDontFit(): Promise<Finding[]> {
  const held = new Map<string, number>();
  const counted = new Set<string>();
  const count = (order: Order) => {
    if (counted.has(order.id) || isPracticeEvent(order.eventId)) return;
    counted.add(order.id);
    const key = tierKey(order.eventId, order.tierName);
    held.set(key, (held.get(key) ?? 0) + seatsHeld(order));
  };
  for await (const { order } of allOrderStatements()) if (order) count(order);
  // Orders so new that Postgres doesn't know them yet.
  const pending = (await pendingHoldIds()).filter((id) => !counted.has(id));
  for (const order of (await peekOrders(pending)).values()) count(order);

  const findings: Finding[] = [];
  for (const event of getEvents()) {
    for (const tier of event.tiers) {
      const seats = held.get(tierKey(event.id, tier.name)) ?? 0;
      const counter = await readSeatCounter(event.id, tier.name);
      // No counter: fine as long as nobody ever booked here. Otherwise it is
      // lost, and the shop takes no bookings for this tier.
      if (counter === null && seats === 0 && !(await tierHasOrders(event.id, tier.name))) continue;
      if (counter !== tier.totalInventory - seats) {
        findings.push({
          kind: "seats_differ",
          isDifference: true,
          detail: { event: event.id, tier: tier.name, capacity: tier.totalInventory, held: seats, counter },
        });
      }
    }
  }
  return findings;
}

async function save(startedAt: string, report: Omit<CheckReport, "id">): Promise<number> {
  const run = {
    started_at: startedAt,
    finished_entries: report.finishedEntries,
    status: report.status,
    compared_from: report.comparedFrom,
    compared_to: report.comparedTo,
    movements: report.movements,
    orders: report.orders,
    stripe_cents: report.stripeCents,
    booked_cents: report.bookedCents,
    not_booked_cents: report.notBookedCents,
    reason: report.reason?.slice(0, 64) ?? null,
  };
  const findings = report.findings.map((f) => ({
    kind: f.kind,
    is_difference: f.isDifference,
    stripe_txn_id: f.stripeTxnId ?? null,
    stripe_time: f.stripeTime ?? null,
    order_id: f.orderId ?? null,
    detail: f.detail,
  }));
  const [row] = await db()`
    select conticx.save_check(${JSON.stringify(run)}::text::jsonb, ${JSON.stringify(findings)}::text::jsonb)::text as id`;
  return Number(row.id);
}

// For the break-it page: how the last check went, without details.
export async function lastCheck(): Promise<LastCheck | null> {
  const [row] = await db()`
    select r.finished_at, r.status, r.movements,
           (select count(*)::integer from conticx.check_finding f where f.run_id = r.id and f.is_difference) as differences
      from conticx.check_run r order by r.id desc limit 1`;
  if (!row) return null;
  return {
    finishedAt: new Date(row.finished_at).toISOString(),
    status: row.status,
    movements: row.movements,
    differences: row.differences,
    // The daily call comes once a day, within an hour of its time.
    stale: Date.now() - new Date(row.finished_at).getTime() > 26 * 60 * 60 * 1000,
  };
}
