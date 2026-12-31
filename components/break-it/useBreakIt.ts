"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import type { BreakItOverview, RunView, ScenarioId } from "@/lib/break-it-scenarios";
import { ensureGuestSession, newBookingAttemptId } from "@/lib/guest-client";

// Data for the break-it page. The run on show is the one in the address, so a
// reload shows it again. Starting a run sends one id, and every repeat sends
// that same id, so it can't start a second one.

export type OverviewState =
  | { kind: "loading" | "browse_only" | "unavailable" | "no_session" | "failed" }
  | { kind: "ready"; data: BreakItOverview };

export interface LiveRun {
  id: string;
  run: RunView | null;
  // working: starting or running. over: the server's last word.
  // not_started: our request never arrived. unsure: we stopped watching.
  phase: "working" | "over" | "not_found" | "not_started" | "unsure";
}

export type Refusal =
  | { kind: "rate_limited"; seconds: number | null }
  | { kind: "other_running" | "unavailable" | "no_session" | "invalid" };

const POLL_MS = 1_000;
const MAX_POLLS = 90;
const MAX_START_TRIES = 3;
const RETRY_MS = 2_000;
const READ_TIMEOUT_MS = 10_000;
// A start answers only when the run is over.
const START_TIMEOUT_MS = 45_000;

const RUN_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export const runHref = (id: string) => `/break-it?run=${id}`;

interface Answer {
  status: number; // 0: no answer arrived
  body: Record<string, unknown> | null;
}

async function ask(path: string, send?: unknown): Promise<Answer> {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), send ? START_TIMEOUT_MS : READ_TIMEOUT_MS);
  try {
    const res = await fetch(path, {
      cache: "no-store",
      signal: abort.signal,
      ...(send !== undefined && {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(send),
      }),
    });
    return { status: res.status, body: await res.json() };
  } catch {
    return { status: 0, body: null };
  } finally {
    clearTimeout(timer);
  }
}

function runIn({ status, body }: Answer, id: string): RunView | null {
  const run = body as unknown as RunView | null;
  return status === 200 && run?.id === id && [run.steps, run.entries, run.accounts].every(Array.isArray)
    ? run
    : null;
}

// Answers that say the run was not started. Anything else proves nothing.
function refusalIn({ status, body }: Answer): Refusal | null {
  if (status === 400) return { kind: "invalid" };
  if (status === 401) return { kind: "no_session" };
  if (status === 429) {
    const seconds = body?.retryAfterSeconds;
    return { kind: "rate_limited", seconds: typeof seconds === "number" ? seconds : null };
  }
  if (status === 503 && (body?.code === "payments_unavailable" || body?.code === "browse_only")) {
    return { kind: "unavailable" };
  }
  return null;
}

async function readOverview(): Promise<OverviewState> {
  const session = await ensureGuestSession();
  if (session === "browse_only") return { kind: "browse_only" };
  if (session !== "ok") return { kind: "no_session" };
  const { status, body } = await ask("/api/break-it");
  if (status === 200 && Array.isArray(body?.runs) && Array.isArray(body.scenarios)) {
    return { kind: "ready", data: body as unknown as BreakItOverview };
  }
  if (status === 401) return { kind: "no_session" };
  if (status === 503 && body?.code === "browse_only") return { kind: "browse_only" };
  if (status === 503 && body?.code === "payments_unavailable") return { kind: "unavailable" };
  return { kind: "failed" };
}

export function useBreakIt() {
  const router = useRouter();
  const param = useSearchParams().get("run");
  const runId = param && RUN_ID_RE.test(param) ? param : null;

  const [overview, setOverview] = useState<OverviewState>({ kind: "loading" });
  const [overviewRound, setOverviewRound] = useState(0);
  const [watched, setWatched] = useState<LiveRun | null>(null);
  const [watchRound, setWatchRound] = useState(0);
  const [refusal, setRefusal] = useState<Refusal | null>(null);

  // The run this page is starting. Refs, so a second click sees them at once.
  const job = useRef<{ id: string; scenario: ScenarioId } | null>(null);
  const busyRef = useRef(false);

  useEffect(() => {
    let active = true;
    readOverview().then((next) => {
      // A failed refresh doesn't take away what is already on the page.
      if (active) setOverview((prev) => (next.kind === "failed" && prev.kind === "ready" ? prev : next));
    });
    return () => {
      active = false;
    };
  }, [overviewRound]);

  useEffect(() => {
    if (!runId) return;
    const id = runId;
    const task = job.current?.id === id ? job.current : null;
    let active = true;
    let starting = task !== null;
    let seen: RunView | null = null;
    busyRef.current = true;

    function stop(phase: LiveRun["phase"]) {
      if (!active) return;
      active = false;
      busyRef.current = false;
      if (phase === "over") job.current = null;
      setWatched({ id, run: seen, phase });
      setOverviewRound((n) => n + 1);
    }

    function show(run: RunView) {
      seen = run;
      if (run.status === "running") setWatched({ id, run, phase: "working" });
      else stop("over");
    }

    // Leaves this run id: the server didn't start it.
    function leave(why: Refusal, to: string) {
      stop("not_started");
      job.current = null;
      setRefusal(why);
      router.replace(to, { scroll: false });
    }

    async function start(scenario: ScenarioId) {
      for (let tries = 1; tries <= MAX_START_TRIES; tries++) {
        const answer = await ask("/api/break-it", { scenario, runId: id });
        if (!active) return;
        const run = runIn(answer, id);
        if (run) return show(run);
        const other = answer.body?.runId;
        if (answer.status === 409 && answer.body?.code === "run_in_progress" && typeof other === "string") {
          if (other !== id && RUN_ID_RE.test(other)) leave({ kind: "other_running" }, runHref(other));
          return;
        }
        const no = refusalIn(answer);
        if (no) {
          // After a lost answer the run may exist all the same. Reading it decides.
          if (tries === 1) leave(no, "/break-it");
          return;
        }
        if (seen || tries === MAX_START_TRIES) return;
        await sleep(RETRY_MS);
        // Once it has been seen, watching it is enough.
        if (!active || seen) return;
      }
    }

    async function watch() {
      for (let polls = 0; polls < MAX_POLLS || starting; polls++) {
        if (polls > 0 || task) await sleep(POLL_MS);
        if (!active) return;
        const wasStarting = starting;
        const answer = await ask(`/api/break-it/${id}`);
        if (!active) return;
        const run = runIn(answer, id);
        if (run) show(run);
        else if (answer.status === 404 && !wasStarting) return stop(task ? "not_started" : "not_found");
        if (!active) return;
      }
      stop("unsure");
    }

    (async () => {
      if ((await ensureGuestSession()) !== "ok") return stop("unsure");
      if (!active) return;
      if (task) void start(task.scenario).finally(() => (starting = false));
      await watch();
    })();

    return () => {
      active = false;
      busyRef.current = false;
    };
  }, [runId, watchRound, router]);

  const start = useCallback(
    (scenario: ScenarioId) => {
      if (busyRef.current) return;
      busyRef.current = true;
      const id = newBookingAttemptId();
      job.current = { id, scenario };
      setRefusal(null);
      router.push(runHref(id), { scroll: false });
    },
    [router]
  );

  // Looks at the same run again. If it never started, sends the same id again.
  const checkAgain = useCallback(() => {
    if (busyRef.current) return;
    setWatched((prev) => prev && { ...prev, phase: "working" });
    setWatchRound((n) => n + 1);
  }, []);

  const reloadOverview = useCallback(() => {
    setOverview({ kind: "loading" });
    setOverviewRound((n) => n + 1);
  }, []);

  const live: LiveRun | null = !runId
    ? null
    : watched?.id === runId
      ? watched
      : { id: runId, run: null, phase: "working" };

  return { overview, live, refusal, busy: live?.phase === "working", start, checkAgain, reloadOverview };
}
