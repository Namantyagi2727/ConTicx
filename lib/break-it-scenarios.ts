// What the break-it page offers, and the shape of its answers. Safe to use in
// the browser: no server code in here.

import type { OrderStatement } from "./order-statement";

export type ScenarioId =
  | "pay_twice"
  | "same_message_twice"
  | "wrong_order"
  | "cut_after_paying"
  | "two_refunds";

export interface Scenario {
  id: ScenarioId;
  title: string;
  question: string; // what could go wrong
  real: string; // what really happens in Stripe's test mode
  simulated: string | null; // what we act out, null if nothing
}

export const SCENARIOS: Scenario[] = [
  {
    id: "pay_twice",
    title: "Pay twice",
    question: "The buyer clicks twice, and both clicks arrive at the same moment. Are they charged twice?",
    real: "Both bookings and both payment attempts are sent at the same moment, in Stripe's test mode.",
    simulated: null,
  },
  {
    id: "same_message_twice",
    title: "The same message twice",
    question: "Stripe tells us about one payment three times. Is it booked three times?",
    real: "The payment and Stripe's message about it.",
    simulated: "We read Stripe's message ourselves and deliver it three times, two of them at the same moment.",
  },
  {
    id: "wrong_order",
    title: "Messages in the wrong order",
    question: "The message about a refund arrives before the one about its payment. Do the books get confused?",
    real: "The payment, the refund, and both of Stripe's messages.",
    simulated: "We deliver the two messages ourselves, the later one first.",
  },
  {
    id: "cut_after_paying",
    title: "The connection breaks after paying",
    question: "The money left the buyer, and our server stops before it can write anything down. Is the money lost?",
    real: "The payment.",
    simulated: "Our server isn't really stopped. We leave out everything that comes after paying, and then run the normal recovery.",
  },
  {
    id: "two_refunds",
    title: "Two refunds at once",
    question: "Two requests to return the same two tickets arrive at the same moment. Is the money paid back twice?",
    real: "The payment, both requests and the refund.",
    simulated: null,
  },
];

export function isScenarioId(value: unknown): value is ScenarioId {
  return SCENARIOS.some((s) => s.id === value);
}

// Each run sells tickets for a practice show of its own.
const PRACTICE_PREFIX = "break-it-";
export const PRACTICE_SEATS = 10;

export function practiceEventId(runId: string): string {
  return PRACTICE_PREFIX + runId;
}

export function isPracticeEvent(eventId: string): boolean {
  return eventId.startsWith(PRACTICE_PREFIX);
}

export type AccountCode = "stripe_balance" | "stripe_fees" | "sales" | "refunds" | "owed_to_buyers";

export interface EntryView {
  id: number; // the database's own number, only to match newEntryIds
  number: number; // 1, 2, 3 within this run: show this one
  kind: "sale" | "unmatched_payment" | "refund" | "refund_failed" | "correction";
  stripeId: string; // txn_...
  stripeTime: string; // ISO 8601, Stripe's own
  lines: { account: AccountCode; cents: number }[];
}

export interface StepView {
  title: string;
  detail: string;
  // Acted out by us, not done by Stripe or a buyer.
  simulated: boolean;
  // ok: it worked. refused: something was turned away, as it should be.
  // nothing_new: accepted, but there was nothing left to do.
  // stopped: the run could not go on. Always the last step.
  outcome: "ok" | "refused" | "nothing_new" | "stopped";
  at: string; // ISO 8601
  newEntryIds: number[]; // entries this step added
  after: {
    orderStatus: "none" | "pending" | "succeeded" | "refunded" | "expired" | "failed";
    validTickets: number;
    seatsLeft: number; // of ten
    accounts: { account: AccountCode; cents: number }[]; // all five, in a fixed order
  };
}

export interface RunView {
  id: string;
  scenario: ScenarioId;
  status: "running" | "done" | "failed";
  startedAt: string;
  finishedAt: string | null;
  steps: StepView[]; // grows while the run is going
  entries: EntryView[];
  accounts: { account: AccountCode; cents: number }[]; // all five, over all entries
  totalCents: number; // all lines together: 0 when the books balance
  statement: OrderStatement | null;
  // Null until the run is done.
  verdict: {
    balanced: boolean; // totalCents is 0
    matchesStripe: boolean; // every movement at Stripe booked once, nothing else
    stripeMovements: number;
    problems: string[]; // from the statement
  } | null;
}

export interface LastCheck {
  finishedAt: string;
  status: "clean" | "differences" | "unfinished";
  movements: number;
  differences: number;
  stale: boolean; // more than a day old: today's check is missing
}

export interface BreakItOverview {
  scenarios: Scenario[];
  runs: { id: string; scenario: ScenarioId; status: RunView["status"]; startedAt: string }[]; // own, newest first
  lastCheck: LastCheck | null;
  seatsPerRun: number;
  // This server talks to a local stand-in, not to Stripe (tests and the local
  // demo). The page must say so.
  standIn: boolean;
}
