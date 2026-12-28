"use client";

import { useEffect, useRef, useState } from "react";
import { formatCents } from "@/lib/format";
import type { RefundNotice, RefundState } from "./useRefund";

const ticketCount = (n: number) => `${n} ${n === 1 ? "ticket" : "tickets"}`;

const PRIMARY =
  "inline-flex min-h-11 items-center justify-center bg-flame px-4 font-display text-sm font-bold tracking-wide text-ink transition-[filter] hover:brightness-110";
const SECONDARY =
  "inline-flex min-h-11 items-center justify-center border border-ink-line px-4 font-display text-sm font-bold tracking-wide text-text transition-colors hover:border-text-muted";

function noticeText(notice: RefundNotice): string {
  switch (notice.kind) {
    case "refunded":
      return notice.amountCents === undefined
        ? `Your refund for ${ticketCount(notice.tickets)} is done.`
        : `Your refund of ${formatCents(notice.amountCents)} for ${ticketCount(notice.tickets)} is done.`;
    case "refused":
      return "This refund was refused and no money was sent back for it. Its tickets were not returned.";
    case "too_many":
      return "That many tickets can't be returned any more. Nothing was paid back for this request.";
    case "amount_changed":
      return "The amount changed before your request reached us, so nothing was paid back. Check the new amount before you confirm again.";
    case "too_late":
      return "The show has started, so these tickets can't be returned any more.";
    case "not_paid":
      return "This order isn't paid, so there is nothing to pay back.";
    case "conflict":
      return "We already had an earlier request from you for a different number of tickets, so this one was not started. Check the numbers on your ticket before you ask again.";
    case "needs_person":
      return "This refund needs a person to look at it. Asking again won't pay twice.";
    case "no_record":
      return "We have no record of your last refund request. You can ask again: it won't pay twice.";
  }
}

// The "return tickets" part of the ticket page: choose how many, see the exact
// amount and the rule, then confirm in a second step.
export function RefundPanel({ refund }: { refund: RefundState }) {
  const { load, view, current, notice, unfinishedUnknown } = refund;
  const [chosen, setChosen] = useState<number | null>(null);
  const [confirming, setConfirming] = useState(false);

  // The button that was just pressed disappears, so focus moves to what
  // replaced it. Only after a press, never when the page loads.
  const headingRef = useRef<HTMLHeadingElement>(null);
  const confirmRef = useRef<HTMLDivElement>(null);
  const selectRef = useRef<HTMLSelectElement>(null);
  const focusNext = useRef<"heading" | "confirm" | "select" | null>(null);
  useEffect(() => {
    const target = { heading: headingRef, confirm: confirmRef, select: selectRef };
    if (focusNext.current) target[focusNext.current].current?.focus();
    focusNext.current = null;
  });

  const options = view?.options ?? [];
  // After a changed amount, ask again about the same number of tickets.
  const wanted = chosen ?? (notice?.kind === "amount_changed" ? notice.tickets : null);
  const option = options.find((o) => o.tickets === wanted) ?? options[0];
  const canChoose = load === "ready" && !current && option !== undefined;
  const open = view?.requests.find((r) => r.status === "open");
  const forPerson = view?.requests.filter((r) => r.status === "needs_person") ?? [];
  const isProblem = notice !== null && notice.kind !== "refunded" && notice.kind !== "no_record";
  const showNotice = load === "ready" && !(notice?.kind === "needs_person" && forPerson.length > 0);
  const rule = `You get back everything you paid for these tickets, the service fee included${
    view && view.tickets.bought > 1 ? ", in proportion" : ""
  }.`;

  const checkAgain = () => {
    focusNext.current = "heading";
    if (current) void refund.send(current);
    else if (open) void refund.send(open);
    else refund.reload();
  };

  return (
    <section
      aria-labelledby="refund-heading"
      className="mt-6 border border-ink-line bg-ink-raised p-5 text-left font-body text-sm text-text-muted"
    >
      <h2
        id="refund-heading"
        ref={headingRef}
        tabIndex={-1}
        className="font-display text-xl font-bold text-text"
      >
        Return tickets
      </h2>

      {/* Always on the page, so a screen reader announces every change. */}
      <div role="status">
        {load === "loading" && !current && <p className="mt-2">Loading refund options…</p>}
        {current?.checking && (
          <p className="mt-2">
            <span className="spinner mr-2 inline-block" aria-hidden />
            Your refund for {ticketCount(current.tickets)} is being checked. This can take a few
            seconds.
          </p>
        )}
        {current && !current.checking && (
          <p className="mt-2">
            We don&apos;t have a final answer about your refund for {ticketCount(current.tickets)}{" "}
            yet. It may still be on its way. Checking again is safe: it can&apos;t be paid twice.
            {current.waitSeconds !== undefined &&
              ` There were too many requests, so please wait ${current.waitSeconds} seconds first.`}
          </p>
        )}
        {!current && open && (
          <p className="mt-2">
            A refund of {formatCents(open.amountCents)} for {ticketCount(open.tickets)} is on its
            way.
          </p>
        )}
        {showNotice && notice && !isProblem && <p className="mt-2 text-text">{noticeText(notice)}</p>}
        {load === "ready" &&
          forPerson.map((r) => (
            <p key={r.id} className="mt-2 text-text">
              The refund of {formatCents(r.amountCents)} for {ticketCount(r.tickets)} needs a person
              to look at it. Asking again won&apos;t pay twice.
            </p>
          ))}
      </div>

      {showNotice && notice && isProblem && (
        <p role="alert" className="mt-2 text-flame">
          {noticeText(notice)}
        </p>
      )}

      {load === "failed" && (
        <p role="alert" className="mt-2 text-flame">
          {unfinishedUnknown
            ? "We can't check your refund right now. Asking again won't pay twice."
            : "Refund information can't be loaded right now."}
        </p>
      )}

      {canChoose && !confirming && (
        <div className="mt-3">
          <label htmlFor="refund-tickets" className="block text-text">
            How many tickets do you want to return?
          </label>
          <select
            id="refund-tickets"
            ref={selectRef}
            value={option.tickets}
            onChange={(e) => setChosen(Number(e.target.value))}
            className="mt-2 min-h-11 w-full border border-ink-line bg-ink px-3 text-base text-text"
          >
            {options.map((o) => (
              <option key={o.tickets} value={o.tickets}>
                {ticketCount(o.tickets)}
              </option>
            ))}
          </select>
          <p aria-live="polite" className="mt-3 text-text">
            You get back <strong>{formatCents(option.amountCents)}</strong>
          </p>
          <p className="mt-1">{rule}</p>
          <button
            type="button"
            onClick={() => {
              focusNext.current = "confirm";
              setConfirming(true);
            }}
            className={`${SECONDARY} mt-4`}
          >
            CONTINUE
          </button>
        </div>
      )}

      {canChoose && confirming && (
        <div
          ref={confirmRef}
          tabIndex={-1}
          role="group"
          aria-labelledby="refund-question"
          aria-describedby="refund-rule"
          className="mt-3"
        >
          <p id="refund-question" className="text-base font-semibold text-text">
            Return {ticketCount(option.tickets)} and get {formatCents(option.amountCents)} back?
          </p>
          <p id="refund-rule" className="mt-1">
            {rule} Returned tickets can&apos;t be used, and you can&apos;t undo this.
          </p>
          <div className="mt-4 flex flex-wrap gap-3">
            <button
              type="button"
              onClick={() => {
                focusNext.current = "heading";
                setConfirming(false);
                setChosen(null);
                refund.refund(option);
              }}
              className={PRIMARY}
            >
              RETURN {ticketCount(option.tickets).toUpperCase()}
            </button>
            <button
              type="button"
              onClick={() => {
                focusNext.current = "select";
                setConfirming(false);
              }}
              className={SECONDARY}
            >
              GO BACK
            </button>
          </div>
        </div>
      )}

      {load === "ready" && !current && !option && !open && !(view?.tickets.bought && view.tickets.valid === 0) && (
        <p className="mt-2">No tickets on this order can be returned right now.</p>
      )}

      {(load === "failed" ||
        (current && !current.checking) ||
        (!current && load === "ready" && (open || forPerson.length > 0 || notice?.kind === "needs_person"))) && (
        <button type="button" onClick={checkAgain} className={`${SECONDARY} mt-4`}>
          CHECK AGAIN
        </button>
      )}
    </section>
  );
}
