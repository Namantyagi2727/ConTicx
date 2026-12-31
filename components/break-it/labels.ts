import type { AccountCode, EntryView, LastCheck, RunView, StepView } from "@/lib/break-it-scenarios";
import { formatCents } from "@/lib/format";

// The page's words for the server's data. Nothing here adds up or decides more
// than the data says.

export const ACCOUNTS: { code: AccountCode; label: string }[] = [
  { code: "stripe_balance", label: "Stripe balance" },
  { code: "stripe_fees", label: "Stripe fees" },
  { code: "sales", label: "Sales" },
  { code: "refunds", label: "Refunds" },
  { code: "owed_to_buyers", label: "Owed to buyers" },
];

export const ENTRY_KIND: Record<EntryView["kind"], string> = {
  sale: "Sale",
  unmatched_payment: "Payment without an order",
  refund: "Refund",
  refund_failed: "Refund that failed later",
  correction: "Correction",
};

export const OUTCOME: Record<StepView["outcome"], string> = {
  ok: "Worked",
  refused: "Turned away",
  nothing_new: "Accepted, nothing left to do",
  stopped: "The run broke off here",
};

export const ORDER_STATUS: Record<StepView["after"]["orderStatus"], string> = {
  none: "No order yet",
  pending: "Waiting for payment",
  succeeded: "Paid",
  refunded: "Refunded",
  expired: "Hold ran out",
  failed: "Payment failed",
};

export const RUN_STATUS: Record<RunView["status"], string> = {
  running: "Still running",
  done: "Finished",
  failed: "Stopped early",
};

const PROBLEM: Record<string, string> = {
  paid_without_ticket: "The payment is booked, but there is no ticket for it",
  ticket_without_sale: "There is a ticket, but no payment is booked for it",
  seats_behind_tickets: "The freed seats don't match the returned tickets",
  ticket_without_money: "A ticket is still valid although all its money went back",
  money_and_tickets_differ: "The money paid back doesn't match the returned tickets",
  refund_failed_later: "A refund failed after its ticket was returned",
  refund_open_long: "A refund has been open for too long",
  owed_to_buyer: "We hold money that belongs to the buyer",
  stores_differ: "Our two databases, Redis and Postgres, disagree about this order",
  held_too_long: "The order is still unpaid long after its hold ran out, and its seats are still taken",
};

export const problemText = (name: string) => (PROBLEM[name] ? `${PROBLEM[name]} (${name})` : name);

// Who the server talks to: Stripe, or the local stand-in for it. Until the
// server has said which, the page names neither.
export const otherSide = (standIn: boolean | undefined) =>
  standIn === undefined ? "the payment service" : standIn ? "the stand-in" : "Stripe";

export const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

// Always with a sign, so plus and minus don't depend on colour.
export function signed(cents: number): string {
  if (cents === 0) return formatCents(0);
  return `${cents > 0 ? "+" : "−"}${formatCents(Math.abs(cents))}`;
}

export function utcTime(iso: string): string {
  return `${new Date(iso).toLocaleString("en-US", {
    dateStyle: "medium",
    timeStyle: "medium",
    timeZone: "UTC",
  })} UTC`;
}

// True only when every part of the data says so.
export function runHolds(run: RunView): boolean {
  const { verdict } = run;
  return (
    run.status === "done" &&
    verdict !== null &&
    verdict.balanced &&
    run.totalCents === 0 &&
    verdict.matchesStripe &&
    verdict.problems.length === 0
  );
}

export function runSummary(run: RunView): string {
  if (run.status === "running") {
    const last = run.steps.at(-1);
    return last
      ? `Running. ${plural(run.steps.length, "step")} so far. Latest: ${last.title}. ${OUTCOME[last.outcome]}.`
      : "Running. Waiting for the first step.";
  }
  if (run.status === "failed") return "This run stopped before the end, so it shows nothing about the books.";
  if (!run.verdict) return "This run finished, but there is no result for it.";
  return runHolds(run)
    ? "Finished. Every dollar adds up."
    : "Finished, but it doesn't add up. See the result below.";
}

export function lastCheckText(check: LastCheck | null, other: string): string {
  if (!check) return "No daily check of the books has run yet.";
  const when = utcTime(check.finishedAt);
  const missing = check.stale ? " That is more than a day ago: the check since then is missing." : "";
  if (check.status === "unfinished") {
    return `The last daily check of the books (${when}) didn't finish, so it can't say whether they match ${other}.${missing}`;
  }
  const compared = `${plural(check.movements, "movement")} at ${other} compared`;
  return check.status === "clean" && check.differences === 0
    ? `Last daily check of the books (${when}): clean. ${compared}, no differences.${missing}`
    : `Last daily check of the books (${when}): ${plural(check.differences, "difference")} found. ${compared}.${missing}`;
}
