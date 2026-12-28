"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { newBookingAttemptId } from "@/lib/guest-client";

// Talks to /api/orders/[id]/refund for the ticket page. All amounts and ticket
// numbers come from the server. Each decision to refund has one request id, and
// every repeat of it sends that same id, so it can't pay twice.

export interface RefundRequest {
  id: string;
  tickets: number;
  amountCents: number;
  status: "open" | "done" | "refused" | "needs_person";
}

export interface RefundView {
  orderId: string;
  // `valid` still includes the tickets in `refunding`.
  tickets: { bought: number; valid: number; returned: number; refunding: number };
  paidCents: number;
  refundedCents: number;
  options: { tickets: number; amountCents: number }[];
  requests: RefundRequest[];
}

// What the buyer confirmed. Every repeat sends exactly this.
export interface ConfirmedRefund {
  id: string;
  tickets: number;
  amountCents: number;
}

// A request without a final answer yet. `checking` is false once the page has
// stopped repeating it by itself.
export interface CurrentRefund extends ConfirmedRefund {
  checking: boolean;
  waitSeconds?: number;
}

export type RefundNotice =
  | { kind: "refunded"; tickets: number; amountCents?: number }
  | { kind: "amount_changed"; tickets: number }
  | { kind: "refused" | "too_many" | "too_late" | "not_paid" | "conflict" | "needs_person" | "no_record" };

export const MAX_REFUND_TRIES = 6;
const RETRY_MS = 2_000;
const LONGEST_WAIT_MS = 10_000;
// No answer after this long counts as a lost answer.
const ANSWER_TIMEOUT_MS = 20_000;

const REQUEST_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

// The unfinished request id and the amount confirmed for it, kept for this tab
// so a reload can't start a second refund. Storage can be blocked. The server's
// own list still covers that case.
const storageKey = (orderId: string) => `conticx:refund:${orderId}`;

function readStored(orderId: string): { id: string; amountCents: number } | null {
  try {
    const stored = JSON.parse(window.sessionStorage.getItem(storageKey(orderId)) ?? "null");
    return REQUEST_ID_RE.test(stored?.id) && Number.isSafeInteger(stored.amountCents) ? stored : null;
  } catch {
    return null;
  }
}

function store(orderId: string, { id, amountCents }: ConfirmedRefund) {
  try {
    window.sessionStorage.setItem(storageKey(orderId), JSON.stringify({ id, amountCents }));
  } catch {}
}

function dropStored(orderId: string) {
  try {
    window.sessionStorage.removeItem(storageKey(orderId));
  } catch {}
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function isRefundView(body: unknown): body is RefundView {
  const view = body as Partial<RefundView> | null;
  const tickets = view?.tickets;
  return (
    !!tickets &&
    [tickets.bought, tickets.valid, tickets.returned, tickets.refunding].every(Number.isInteger) &&
    Array.isArray(view.options) &&
    Array.isArray(view.requests)
  );
}

interface Answer {
  status: number; // 0: no answer arrived
  body: Record<string, unknown> | null;
}

async function ask(orderId: string, request?: ConfirmedRefund): Promise<Answer> {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), ANSWER_TIMEOUT_MS);
  try {
    const res = await fetch(`/api/orders/${encodeURIComponent(orderId)}/refund`, {
      cache: "no-store",
      signal: abort.signal,
      ...(request && {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          requestId: request.id,
          tickets: request.tickets,
          amountCents: request.amountCents,
        }),
      }),
    });
    return { status: res.status, body: await res.json() };
  } catch {
    return { status: 0, body: null };
  } finally {
    clearTimeout(timer);
  }
}

// What a final answer says, or null when it isn't final.
function finalNotice(
  answer: Answer,
  request: ConfirmedRefund,
  view: RefundView
): RefundNotice | null {
  const code = answer.body?.code;
  if (answer.status === 200 && code === "refunded") {
    const amountCents = view.requests.find((r) => r.id === request.id)?.amountCents;
    return { kind: "refunded", tickets: request.tickets, amountCents };
  }
  if (answer.status !== 409) return null;
  if (code === "refund_refused") return { kind: "refused" };
  if (code === "amount_changed") return { kind: "amount_changed", tickets: request.tickets };
  if (code === "request_conflict") return { kind: "conflict" };
  if (code === "too_many" || code === "too_late" || code === "not_paid" || code === "needs_person") return { kind: code };
  return null;
}

export function useRefund(orderId: string) {
  const [load, setLoad] = useState<"loading" | "ready" | "failed">("loading");
  const [view, setView] = useState<RefundView | null>(null);
  const [current, setCurrent] = useState<CurrentRefund | null>(null);
  const [notice, setNotice] = useState<RefundNotice | null>(null);
  // True when loading failed while an earlier request may still be unfinished.
  const [unfinishedUnknown, setUnfinishedUnknown] = useState(false);

  // Refs, not state: a second click must see them before the next render.
  const sending = useRef(false);
  const run = useRef<object | null>(null);

  const send = useCallback(
    async ({ id, tickets, amountCents }: ConfirmedRefund) => {
      const request = { id, tickets, amountCents };
      if (sending.current) return;
      sending.current = true;
      const thisRun = {};
      run.current = thisRun;
      store(orderId, request);
      setNotice(null);
      setCurrent({ ...request, checking: true });

      let waitSeconds: number | undefined;
      for (let tries = 1; tries <= MAX_REFUND_TRIES; tries++) {
        const answer = await ask(orderId, request);
        if (thisRun !== run.current) return;
        const { status, body } = answer;

        if (isRefundView(body)) {
          setView(body);
          const final = finalNotice(answer, request, body);
          if (final) {
            // A person may still finish this one, so its id is kept.
            if (final.kind !== "needs_person") dropStored(orderId);
            setNotice(final);
            setCurrent(null);
            sending.current = false;
            return;
          }
        }

        // Everything else proves nothing about the refund.
        if (status === 401 || status === 404) break;
        let waitMs = typeof body?.retryAfterMs === "number" ? body.retryAfterMs : RETRY_MS;
        if (status === 429) {
          const seconds = typeof body?.retryAfterSeconds === "number" ? body.retryAfterSeconds : 60;
          waitMs = seconds * 1000;
          if (waitMs > LONGEST_WAIT_MS) {
            waitSeconds = seconds;
            break;
          }
        }
        if (tries === MAX_REFUND_TRIES) break;
        await sleep(Math.min(waitMs, LONGEST_WAIT_MS));
        if (thisRun !== run.current) return;
      }
      setCurrent({ ...request, checking: false, waitSeconds });
      sending.current = false;
    },
    [orderId]
  );

  // Bumped to load the refund part again.
  const [round, setRound] = useState(0);
  useEffect(() => {
    const thisRun = {};
    run.current = thisRun;
    (async () => {
      const { status, body } = await ask(orderId);
      if (thisRun !== run.current) return;
      const stored = readStored(orderId);
      if (status !== 200 || !isRefundView(body)) {
        setUnfinishedUnknown(stored !== null);
        setLoad("failed");
        return;
      }
      setView(body);
      setLoad("ready");
      setUnfinishedUnknown(false);

      const mine = body.requests.find((r) => r.id === stored?.id);
      if (mine?.status === "done") {
        dropStored(orderId);
        setNotice({ kind: "refunded", tickets: mine.tickets, amountCents: mine.amountCents });
      } else if (mine?.status === "refused") {
        dropStored(orderId);
        setNotice({ kind: "refused" });
      } else {
        setNotice(stored && !mine ? { kind: "no_record" } : null);
      }
      // Carry on with a request the buyer already confirmed.
      if (stored && mine?.status === "open") {
        void send({ ...mine, amountCents: stored.amountCents });
      } else {
        const open = body.requests.find((r) => r.status === "open");
        if (open) void send(open);
      }
    })();
    return () => {
      // Silences the running work. The stored id lets the next visit carry on.
      run.current = null;
      sending.current = false;
    };
  }, [orderId, round, send]);

  const reload = useCallback(() => {
    if (sending.current) return;
    setLoad("loading");
    setRound((n) => n + 1);
  }, []);

  // A stored id the server doesn't know may still be on its way there. Using it
  // again means only one of the two can ever count.
  const refund = useCallback(
    ({ tickets, amountCents }: { tickets: number; amountCents: number }) => {
      const stored = readStored(orderId);
      const known = view?.requests.some((r) => r.id === stored?.id);
      const id = stored && !known ? stored.id : newBookingAttemptId();
      void send({ id, tickets, amountCents });
    },
    [orderId, send, view]
  );

  return { load, view, current, notice, unfinishedUnknown, reload, refund, send };
}

export type RefundState = ReturnType<typeof useRefund>;
