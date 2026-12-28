"use client";

import { useEffect, useRef, type ReactNode } from "react";
import Link from "next/link";
import { SCENARIOS } from "@/lib/break-it-scenarios";
import { RUN_STATUS, lastCheckText, otherSide, plural, runSummary, utcTime } from "./labels";
import { RunReport } from "./RunReport";
import { ScenarioList } from "./ScenarioList";
import { runHref, useBreakIt, type LiveRun, type OverviewState, type Refusal } from "./useBreakIt";

const SECONDARY =
  "mt-3 inline-flex min-h-11 items-center border border-ink-line px-4 font-display text-sm font-bold tracking-wide text-text transition-colors hover:border-text-muted";

const OVERVIEW_NOTE: Record<Exclude<OverviewState["kind"], "ready" | "loading">, string> = {
  browse_only:
    "This public demo is browse-only, so you can read the scenarios here but not run them. They run in a local copy of the project.",
  unavailable: "Test payments aren't set up on this server, so nothing can be run right now.",
  no_session: "We couldn't start a session in this browser. Check that cookies are allowed for this site, then reload.",
  failed: "This page can't reach our server right now, so nothing can be run.",
};

function refusalText(refusal: Refusal): string {
  switch (refusal.kind) {
    case "rate_limited":
      return `That's the limit for now, so nothing was started.${
        refusal.seconds === null ? "" : ` Try again in ${plural(Math.ceil(refusal.seconds / 60), "minute")}.`
      }`;
    case "other_running":
      return "Another run of yours is still going, so no new one was started. This is that run.";
    case "unavailable":
      return "Nothing was started: test payments aren't available on this server right now.";
    case "no_session":
      return "Nothing was started: this browser has no session. Check that cookies are allowed, then reload.";
    case "invalid":
      return "Nothing was started: the server didn't accept the request.";
  }
}

function liveText({ run, phase }: LiveRun): string {
  switch (phase) {
    case "working":
      return run ? runSummary(run) : "Waiting for the run. This takes 5 to 20 seconds.";
    case "over":
      return run ? runSummary(run) : "";
    case "not_found":
      return "There is no run with this link in this browser. Runs can be read for 24 hours, only in the browser that started them.";
    case "not_started":
      return "This run didn't start. Trying again can't start it twice.";
    case "unsure":
      return "We don't know how this run ended. Checking again doesn't start a new one.";
  }
}

// `standIn` is unknown until the server answers. The browse-only demo talks to
// nobody, so there it describes how the real thing works.
export function Intro({ standIn }: { standIn?: boolean }) {
  return (
    <>
      {standIn && (
        <p className="mt-4 border border-acid p-4 font-body text-base font-semibold text-acid">
          This is a local demo. It talks to a stand-in, not to Stripe.
        </p>
      )}
      <p className="mt-4 max-w-[65ch] font-body text-base text-text-muted">
        Pick a problem, and we run it on a small order of its own, step by step, then compare our
        books with {otherSide(standIn)}&apos;s.{" "}
        {standIn === false ? "Everything here is Stripe's test mode: no real money moves." : "No real money moves."}
      </p>
    </>
  );
}

export function BreakIt() {
  const { overview, live, refusal, busy, start, checkAgain, reloadOverview } = useBreakIt();
  const data = overview.kind === "ready" ? overview.data : null;
  const standIn = overview.kind === "browse_only" ? false : data?.standIn;
  const other = otherSide(standIn);
  const scenarios = data?.scenarios ?? SCENARIOS;
  const scenarioTitle = (id: string) => scenarios.find((s) => s.id === id)?.title ?? id;

  // After a press, focus goes to the run. Never when the page just loads.
  const runHeading = useRef<HTMLHeadingElement>(null);
  const pressed = useRef(false);
  const liveId = live?.id;
  useEffect(() => {
    if (pressed.current && liveId) runHeading.current?.focus();
    pressed.current = false;
  }, [liveId]);
  // A refused start takes the run away again, so focus goes to the reason.
  const refusalRef = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (refusal && refusal.kind !== "other_running") refusalRef.current?.focus();
  }, [refusal]);

  const note = overview.kind !== "ready" && overview.kind !== "loading" ? OVERVIEW_NOTE[overview.kind] : null;
  const showRun = live && overview.kind !== "browse_only" && overview.kind !== "no_session";
  const canCheckAgain = live && ["not_started", "unsure"].includes(live.phase);

  return (
    <>
      <Intro standIn={standIn} />
      {data && (
        <p className="mt-4 font-body text-sm text-text-muted">{lastCheckText(data.lastCheck, other)}</p>
      )}
      {note && (
        <div role={overview.kind === "browse_only" ? "status" : "alert"} className="mt-4 border border-ink-line p-4">
          <p className="font-body text-sm text-text">{note}</p>
          {overview.kind === "failed" && (
            <button type="button" onClick={reloadOverview} className={SECONDARY}>
              TRY AGAIN
            </button>
          )}
        </div>
      )}

      <Section title="Pick a problem">
        <ScenarioList
          scenarios={scenarios}
          busy={busy}
          standIn={standIn}
          onStart={
            data
              ? (id) => {
                  pressed.current = true;
                  start(id);
                }
              : undefined
          }
        />
        {refusal && (
          <p ref={refusalRef} tabIndex={-1} role="alert" className="mt-4 font-body text-sm text-flame">
            {refusalText(refusal)}
          </p>
        )}
      </Section>

      {showRun && (
        <section aria-labelledby="run-heading" aria-busy={busy} className="mt-12">
          <h2 id="run-heading" ref={runHeading} tabIndex={-1} className="font-display text-3xl font-extrabold">
            {live.run ? `Run: ${scenarioTitle(live.run.scenario)}` : "Your run"}
          </h2>
          {/* The one line that changes, so new steps are announced politely. */}
          <p role="status" className="mt-2 font-body text-base text-text">
            {live.phase === "working" && <span className="spinner mr-2" aria-hidden />}
            {liveText(live)}
          </p>
          {canCheckAgain && (
            <button
              type="button"
              onClick={() => {
                runHeading.current?.focus();
                checkAgain();
              }}
              className={SECONDARY}
            >
              {live.phase === "not_started" ? "TRY AGAIN" : "CHECK AGAIN"}
            </button>
          )}
          {live.run && <RunReport run={live.run} seats={data?.seatsPerRun} other={other} />}
        </section>
      )}

      {data && data.runs.length > 0 && (
        <Section title="Your runs">
          <p className="font-body text-sm text-text-muted">
            Kept for 24 hours, and only readable in this browser.
          </p>
          <ul className="mt-2">
            {data.runs.map((r) => (
              <li key={r.id}>
                <Link
                  href={runHref(r.id)}
                  aria-current={r.id === liveId ? "true" : undefined}
                  onClick={() => {
                    pressed.current = true;
                  }}
                  className="inline-flex min-h-11 items-center font-body text-sm text-text underline underline-offset-4"
                >
                  {scenarioTitle(r.scenario)}, {utcTime(r.startedAt)}: {RUN_STATUS[r.status]}
                </Link>
              </li>
            ))}
          </ul>
        </Section>
      )}
    </>
  );
}

export function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="mt-12">
      <h2 className="mb-4 font-display text-3xl font-extrabold">{title}</h2>
      {children}
    </section>
  );
}
