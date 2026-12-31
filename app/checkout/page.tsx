"use client";

import { Suspense, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import Link from "next/link";
// The "pure" entry: the package's main entry fetches Stripe.js as soon as it
// is imported, on every visit to this page.
import { loadStripe } from "@stripe/stripe-js/pure";
import type {
  Stripe,
  StripeElementsOptionsClientSecret,
  StripeError,
  StripePaymentElementOptions,
} from "@stripe/stripe-js";
import { Elements, PaymentElement, useElements, useStripe } from "@stripe/react-stripe-js";
import { getEvent } from "@/lib/events";
import { formatCents, formatEventDate } from "@/lib/format";
import { BROWSE_ONLY_NOTE, ensureGuestSession, newBookingAttemptId } from "@/lib/guest-client";
import { Icon } from "@/components/Icon";

// Load Stripe lazily and once: only when a booking is ready to pay. A page
// that never gets that far — the browse-only demo, a refused or failed
// booking — therefore never contacts Stripe, and a missing publishable key
// cannot crash the page. Only a test-mode key is ever used. A failed load
// resolves to null, which the page reports.
const PUBLISHABLE_KEY = process.env.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY;
let stripePromise: Promise<Stripe | null> | null = null;
function getStripe(): Promise<Stripe | null> | null {
  if (!stripePromise && typeof window !== "undefined" && PUBLISHABLE_KEY?.startsWith("pk_test_")) {
    stripePromise = loadStripe(PUBLISHABLE_KEY, {
      // No floating test-mode helper on top of the page.
      developerTools: { assistant: { enabled: false } },
    }).catch(() => null);
  }
  return stripePromise;
}

// Matches Stripe's dark theme to the app's own palette, so the card form
// doesn't drop in as a bright rectangle on an otherwise dark page.
const STRIPE_APPEARANCE: StripeElementsOptionsClientSecret["appearance"] = {
  theme: "night",
  variables: {
    colorPrimary: "#ff5a29",
    colorBackground: "#1d1a22",
    colorText: "#f3eee1",
    colorDanger: "#ff5a29",
    borderRadius: "2px",
  },
};

// Cards only: a wallet would offer the visitor's real saved cards.
const PAYMENT_ELEMENT_OPTIONS: StripePaymentElementOptions = {
  wallets: { applePay: "never", googlePay: "never", link: "never" },
};

// When paying takes this long, offer the order page. Never leave by itself:
// the buyer may still be answering their bank's check.
const SLOW_PAYMENT_MS = 45_000;

interface PaymentProblem {
  message: string;
  detail: string;
}

// Stripe writes the messages of card and form errors for shoppers. Any other
// error is about the request itself: its text stays off the page, and it
// doesn't prove how the payment ended.
function describePaymentError(error: Pick<StripeError, "type" | "message"> | null): PaymentProblem {
  if (error?.type === "validation_error") {
    return {
      message: error.message ?? "Some card details are missing or wrong.",
      detail: "Nothing was charged. Correct the card details above and pay again.",
    };
  }
  if (error?.type === "card_error") {
    return {
      message: error.message ?? "Your card was declined.",
      detail:
        "You haven't been charged, and your tickets are still held for you. Try again above, with this card or another one, until the timer runs out.",
    };
  }
  return {
    message: "We couldn't confirm that payment.",
    detail:
      "Your tickets are still held until the timer runs out. It's safe to try again above: this booking can only be paid once.",
  };
}

// Stripe's published test cards. No real money moves.
const TEST_CARDS = [
  { label: "Payment succeeds", number: "4242 4242 4242 4242" },
  { label: "Card is declined", number: "4000 0000 0000 0002" },
];

function SandboxCardHelp() {
  const [copied, setCopied] = useState<string | null>(null);

  async function copy(number: string) {
    try {
      await navigator.clipboard.writeText(number.replace(/ /g, ""));
      setCopied(number);
      setTimeout(() => setCopied((c) => (c === number ? null : c)), 1800);
    } catch {
      // Clipboard blocked: the number is on screen to type instead.
    }
  }

  return (
    <div className="mb-5 rounded-sm border border-acid/40 bg-acid/[0.06] p-4">
      <p className="font-body text-sm font-semibold text-acid">Test payment — no real money</p>
      <p className="mt-1 font-body text-sm text-text-muted">
        Use a test card with any future expiry and any 3-digit CVC. Don&apos;t enter a real card.
      </p>
      <p className="mt-2 font-body text-sm text-text-muted">
        If a card is declined, nothing is charged and your tickets stay held. You can try
        another card right here until the timer runs out.
      </p>
      <ul className="mt-3 divide-y divide-ink-line border-y border-ink-line">
        {TEST_CARDS.map((card) => (
          <li key={card.number} className="flex items-center justify-between gap-3 py-1.5">
            <div>
              <p className="font-mono text-sm font-bold text-text">{card.number}</p>
              <p className="font-body text-xs text-text-muted">{card.label}</p>
            </div>
            <button
              type="button"
              onClick={() => copy(card.number)}
              className="inline-flex min-h-11 items-center gap-1.5 px-2 font-body text-sm text-text-muted transition-colors hover:text-text"
            >
              <Icon name={copied === card.number ? "check" : "copy"} size={16} />
              {copied === card.number ? "Copied" : "Copy"}
              <span className="sr-only"> {card.number}</span>
            </button>
          </li>
        ))}
      </ul>
      <p className="sr-only" aria-live="polite">
        {copied ? `Copied ${copied}` : ""}
      </p>
    </div>
  );
}

interface OrderCreateResponse {
  clientSecret: string;
  orderId: string;
  holdExpiresAt: number;
  feeCents: number;
  amountCents: number;
  eventDate: string;
}

// What one checkout attempt resolved to (see POST /api/orders).
type BookingResult =
  | { kind: "ready"; order: OrderCreateResponse }
  | { kind: "pending"; orderId?: string; holdExpiresAt?: number; refused?: boolean }
  | { kind: "conflict"; message: string }
  | { kind: "closed"; orderId: string; orderStatus: string }
  | { kind: "given_up"; holdExpiresAt?: number }
  | { kind: "error"; message: string }
  | { kind: "browse_only" };

const ATTEMPT_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const BOOKING_RETRY_MS = 2000;
const MAX_BOOKING_TRIES = 6;

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Establishes the guest session FIRST, so the booking request already carries
// the cookie that will own the order (see /api/guest-session), then books
// this checkout attempt. Every request — including retries after a lost or
// garbled response and while payment setup is still "processing" — sends
// the SAME attemptId, so the server returns the same order and hold rather
// than booking again. It never mints a new attempt on an uncertain outcome.
async function createBooking(
  attemptId: string,
  eventId: string,
  tierName: string,
  quantity: number
): Promise<BookingResult> {
  const session = await ensureGuestSession();
  if (session === "browse_only") return { kind: "browse_only" };
  if (session !== "ok") {
    return {
      kind: "error",
      message: "We couldn't start a secure session in this browser — check that cookies are allowed",
    };
  }

  let pending: { orderId?: string; holdExpiresAt?: number } = {};
  for (let attempt = 0; attempt < MAX_BOOKING_TRIES; attempt++) {
    let res: Response;
    let data: Record<string, unknown>;
    try {
      res = await fetch("/api/orders", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ eventId, tierName, quantity, attemptId }),
      });
      data = await res.json();
    } catch {
      // The request may or may not have reached us: retry the same attempt.
      await sleep(BOOKING_RETRY_MS);
      continue;
    }

    if (res.status === 401) {
      return {
        kind: "error",
        message: "Your browser session wasn't available — check that cookies are allowed, then try again",
      };
    }
    switch (data.code) {
      case "browse_only":
        return { kind: "browse_only" };
      case "ready":
        return { kind: "ready", order: data as unknown as OrderCreateResponse };
      case "processing":
        pending = {
          orderId: data.orderId as string | undefined,
          holdExpiresAt: data.holdExpiresAt as number | undefined,
        };
        await sleep(typeof data.retryAfterMs === "number" ? data.retryAfterMs : BOOKING_RETRY_MS);
        continue;
      case "attempt_conflict":
        return { kind: "conflict", message: String(data.error ?? "This booking can't be changed") };
      case "attempt_closed":
        return { kind: "closed", orderId: String(data.orderId), orderStatus: String(data.orderStatus) };
      case "attempt_given_up":
        // Payment could not be set up after several tries on the server. The
        // answer is final for this attempt, so it is never sent again.
        return { kind: "given_up", holdExpiresAt: data.holdExpiresAt as number | undefined };
      case "payment_setup_failed":
        // The provider refused this attempt's payment setup, but the seats
        // stay held for it (a refusal does not prove no payment exists). Do
        // not loop; let the shopper retry this same booking deliberately.
        return {
          kind: "pending",
          refused: true,
          orderId: data.orderId as string | undefined,
          holdExpiresAt: data.holdExpiresAt as number | undefined,
        };
    }
    if (res.status === 503) {
      await sleep(BOOKING_RETRY_MS);
      continue;
    }
    return { kind: "error", message: String(data.error ?? "Could not reserve tickets") };
  }
  return { kind: "pending", ...pending };
}

function checkoutHref(eventId: string, tierName: string, quantity: number, attemptId: string) {
  const params = new URLSearchParams({ eventId, tierName, quantity: String(quantity), attempt: attemptId });
  return `/checkout?${params.toString()}`;
}

// The order page shows only what the server has confirmed with Stripe.
function OrderLink({ orderId }: { orderId: string }) {
  return (
    <Link
      href={`/confirmation/${encodeURIComponent(orderId)}`}
      className="mt-4 block underline underline-offset-4"
    >
      Check your order
    </Link>
  );
}

function CheckoutContent() {
  const searchParams = useSearchParams();
  const router = useRouter();
  const eventId = searchParams.get("eventId");
  const tierName = searchParams.get("tierName");
  const quantity = Number(searchParams.get("quantity"));
  const attemptParam = searchParams.get("attempt");
  const attemptId = attemptParam && ATTEMPT_RE.test(attemptParam) ? attemptParam : null;

  const event = eventId ? getEvent(eventId) : undefined;
  const tier = event?.tiers.find((t) => t.name === tierName);

  const [result, setResult] = useState<BookingResult | null>(null);
  const [retryNonce, setRetryNonce] = useState(0);
  const [secondsLeft, setSecondsLeft] = useState<number | null>(null);
  const [paying, setPaying] = useState(false);
  const order = result?.kind === "ready" ? result.order : null;

  // A checkout URL without a booking attempt (an old link, or typed by hand)
  // gets ONE new attempt, written into the URL so a reload resumes it. The
  // ref keeps that id stable across Strict Mode's effect re-run.
  const generatedAttemptRef = useRef<string | null>(null);
  useEffect(() => {
    if (attemptId || !event || !tier || !Number.isInteger(quantity) || quantity < 1) return;
    generatedAttemptRef.current ??= newBookingAttemptId();
    router.replace(checkoutHref(event.id, tier.name, quantity, generatedAttemptRef.current));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [attemptId, eventId, tierName, quantity]);

  // One in-flight booking per checkout attempt. React Strict Mode runs the
  // effect below setup → cleanup → setup on the SAME component instance, and
  // refs survive that cycle, so the second setup finds the first setup's
  // in-flight booking here and subscribes to it instead of POSTing again.
  // The server is idempotent per attempt as well (Phase 1B.5), so even a
  // reload or a second request for this attempt resumes the same order.
  const bookingRef = useRef<{ key: string; promise: Promise<BookingResult> } | null>(null);

  // Book (or resume) this attempt as soon as we land here.
  useEffect(() => {
    if (!event || !tier || !quantity || !attemptId) return;

    const key = `${attemptId}|${event.id}|${tier.name}|${quantity}|${retryNonce}`;
    if (bookingRef.current?.key !== key) {
      bookingRef.current = { key, promise: createBooking(attemptId, event.id, tier.name, quantity) };
    }

    // Cleanup only silences THIS setup's subscription; it never discards the
    // booking itself, so the setup that survives Strict Mode's remount still
    // receives the result. After a real unmount nothing is set.
    let active = true;
    bookingRef.current.promise.then(
      (outcome) => {
        if (active) setResult(outcome);
      },
      () => {
        if (active) setResult({ kind: "error", message: "Could not reserve tickets" });
      }
    );
    return () => {
      active = false;
    };
    // event/tier are derived from the same query params on every render,
    // so keying off the primitives avoids re-firing on object identity changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [eventId, tierName, quantity, attemptId, retryNonce]);

  // A paid attempt goes straight to its ticket.
  useEffect(() => {
    if (result?.kind !== "closed") return;
    if (result.orderStatus === "succeeded" || result.orderStatus === "refunded") {
      router.replace(`/confirmation/${encodeURIComponent(result.orderId)}`);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [result]);

  // Live countdown to the hold expiring — always the ORIGINAL hold from the
  // server, so resuming a booking never resets the window.
  const holdExpiresAt =
    result?.kind === "ready"
      ? result.order.holdExpiresAt
      : result?.kind === "pending" || result?.kind === "given_up"
        ? result.holdExpiresAt
        : undefined;
  useEffect(() => {
    if (!holdExpiresAt) return;
    const tick = () => setSecondsLeft(Math.max(0, Math.round((holdExpiresAt - Date.now()) / 1000)));
    tick();
    const interval = setInterval(tick, 1000);
    return () => clearInterval(interval);
  }, [holdExpiresAt]);

  if (!event || !tier || !Number.isInteger(quantity) || quantity < 1) {
    return (
      <StatusCard title="That's not a valid order" tone="flame">
        We couldn&apos;t tell which tickets you meant. Head back and pick an
        event to start over.
        <Link href="/" className="mt-4 inline-flex min-h-11 items-center gap-1.5 underline underline-offset-4">
          <Icon name="arrow-left" size={16} /> All shows
        </Link>
      </StatusCard>
    );
  }

  const newBookingLink = (
    <Link href={`/events/${event.id}`} className="mt-4 block underline underline-offset-4">
      Start a new booking for {event.name}
    </Link>
  );

  if (result?.kind === "browse_only") {
    return (
      <StatusCard title="Booking is off in this demo" tone="muted">
        {BROWSE_ONLY_NOTE}
        <Link href={`/events/${event.id}`} className="mt-4 block underline underline-offset-4">
          Back to {event.name}
        </Link>
      </StatusCard>
    );
  }

  if (result?.kind === "error") {
    return (
      <StatusCard title="Couldn't reserve those tickets" tone="flame">
        {result.message}.
        {newBookingLink}
      </StatusCard>
    );
  }

  if (result?.kind === "conflict") {
    return (
      <StatusCard title="This booking can't be changed" tone="flame">
        {result.message}
        {newBookingLink}
      </StatusCard>
    );
  }

  if (result?.kind === "closed") {
    if (result.orderStatus === "succeeded" || result.orderStatus === "refunded") {
      return (
        <StatusCard title="You already paid for this booking" tone="muted" showSpinner>
          Opening your ticket…
        </StatusCard>
      );
    }
    if (result.orderStatus === "pending") {
      return (
        <StatusCard title="We're still checking this booking" tone="muted">
          Its hold ran out, and Stripe hasn&apos;t told us yet how the payment ended. If you paid,
          your ticket will show up on your order page. Please look there before you book again.
          <OrderLink orderId={result.orderId} />
        </StatusCard>
      );
    }
    return (
      <StatusCard title="This booking has ended" tone="flame">
        {result.orderStatus === "expired"
          ? "Its hold ran out before payment finished."
          : "Its payment didn't go through."}{" "}
        These tickets aren&apos;t reserved for you any more.
        {newBookingLink}
      </StatusCard>
    );
  }

  if (result?.kind === "given_up") {
    return (
      <StatusCard title="We couldn't set up payment for this booking" tone="flame">
        We tried several times and it didn&apos;t work, so this booking can&apos;t be paid.
        Nothing was charged.
        {secondsLeft
          ? ` Its tickets go back on sale in ${Math.floor(secondsLeft / 60)}:${String(secondsLeft % 60).padStart(2, "0")}.`
          : ""}{" "}
        You can start a new booking right away.
        <Link
          href={`/events/${event.id}`}
          className="mt-4 block w-fit bg-flame px-4 py-2 font-display text-sm font-bold tracking-wide text-ink no-underline"
        >
          START A NEW BOOKING
        </Link>
      </StatusCard>
    );
  }

  if (result?.kind === "pending") {
    return (
      <StatusCard
        title={
          !result.orderId
            ? "We can't reach the booking service"
            : result.refused
              ? "We couldn't set up payment yet"
              : "Still setting up your payment"
        }
        tone="muted"
      >
        {result.orderId
          ? `Your tickets stay reserved for this booking${
              secondsLeft !== null
                ? ` (${Math.floor(secondsLeft / 60)}:${String(secondsLeft % 60).padStart(2, "0")} left)`
                : ""
            }. If you already paid, your ticket will show up on your order page.`
          : "We don't know yet whether any tickets are reserved for you."}{" "}
        Try again to pick up this same booking — trying again never books twice.
        <button
          type="button"
          onClick={() => {
            setResult(null);
            setRetryNonce((n) => n + 1);
          }}
          className="mt-4 block bg-flame px-4 py-2 font-display text-sm font-bold tracking-wide text-ink"
        >
          TRY AGAIN
        </button>
        {result.orderId && <OrderLink orderId={result.orderId} />}
      </StatusCard>
    );
  }

  if (!order) {
    return (
      <StatusCard title="Reserving your tickets…" tone="muted" showSpinner>
        Holding your seats while we set up payment — one moment.
      </StatusCard>
    );
  }

  // A payment already on its way when the timer hits zero is left to finish:
  // taking the form away would hide how it ended.
  const expired = secondsLeft !== null && secondsLeft <= 0 && !paying;

  if (expired) {
    return (
      <StatusCard title="Your hold just expired" tone="flame">
        Ten minutes ran out, so those tickets go back to other buyers. If you
        didn&apos;t finish paying, you won&apos;t be charged. If you did, your ticket
        will show up on your order page.
        <OrderLink orderId={order.orderId} />
        <Link
          href={`/events/${event.id}`}
          className="mt-4 inline-block bg-flame px-4 py-2 font-display text-sm font-bold tracking-wide text-ink no-underline"
        >
          BACK TO {event.name.toUpperCase()}
        </Link>
      </StatusCard>
    );
  }

  const minutes = secondsLeft !== null ? Math.floor(secondsLeft / 60) : 10;
  const seconds = secondsLeft !== null ? secondsLeft % 60 : 0;
  const urgent = secondsLeft !== null && secondsLeft <= 60;
  const clock = `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
  const subtotalCents = order.amountCents - order.feeCents;
  const stripe = getStripe();

  return (
    <div>
      <div className="flex items-baseline justify-between">
        <h1 className="font-display text-2xl font-bold tracking-wide">
          CHECKOUT
        </h1>
        <div
          role="timer"
          aria-label="Time left on your seat hold"
          className={`font-mono text-2xl font-bold tabular-nums ${
            urgent ? "animate-pulse text-flame" : "text-text"
          }`}
        >
          {clock}
        </div>
      </div>
      <p className="mt-1 text-right font-body text-sm text-text-muted">
        We&apos;re holding your tickets for {clock}
        {urgent ? " — check out now, they're about to be released." : "."}
      </p>

      {/* Receipt-style order summary */}
      <div className="grain relative mt-6 border border-ink-line bg-ink-raised p-5">
        <p className="font-display text-xl font-extrabold tracking-tight">
          {event.name}
        </p>
        <p className="font-mono text-xs text-text-faint">
          {event.artist} · {event.venue}
        </p>
        <p className="mt-1 font-mono text-xs text-text-muted">{formatEventDate(order.eventDate, event.venueTimeZone)}</p>

        <div className="mt-4 space-y-2 border-t border-dashed border-ink-line pt-4 font-mono text-sm">
          <div className="flex items-center justify-between">
            <span className="text-text-muted">
              {quantity} × {tier.name} @ {formatCents(tier.priceCents)}
            </span>
            <span>{formatCents(subtotalCents)}</span>
          </div>
          <div className="flex items-center justify-between">
            <span className="text-text-muted">Service fee</span>
            <span>{formatCents(order.feeCents)}</span>
          </div>
        </div>

        <div className="mt-3 flex items-center justify-between border-t border-ink-line pt-3">
          <span className="font-display text-sm font-bold tracking-wide text-text-faint">
            TOTAL
          </span>
          <span className="font-mono text-xl font-bold text-flame">
            {formatCents(order.amountCents)}
          </span>
        </div>
      </div>

      <div className="mt-6 border border-ink-line bg-ink-raised p-5">
        {stripe ? (
          <StripePayment
            stripe={stripe}
            clientSecret={order.clientSecret}
            total={formatCents(order.amountCents)}
            orderId={order.orderId}
            eventId={event.id}
            eventName={event.name}
            onPayingChange={setPaying}
          />
        ) : (
          <p className="font-body text-sm text-text-muted">
            The payment form isn&apos;t set up on this deployment (it needs a
            Stripe test-mode publishable key), so this booking can&apos;t be
            paid here. Your seats stay held until the hold runs out.
          </p>
        )}
      </div>

      {/* Reloading this page resumes this same booking; a separate booking
          is a deliberate, different action. */}
      <p className="mt-4 text-center font-body text-sm text-text-faint">
        Reloading keeps this booking and its hold.{" "}
        <Link href={`/events/${event.id}`} className="text-text underline underline-offset-2">
          Start a separate booking
        </Link>
      </p>
    </div>
  );
}

function StatusCard({
  title,
  tone,
  showSpinner,
  children,
}: {
  title: string;
  tone: "flame" | "muted";
  showSpinner?: boolean;
  children?: React.ReactNode;
}) {
  return (
    <div className="border border-ink-line bg-ink-raised p-6">
      <h1
        className={`flex items-center gap-2 font-display text-xl font-bold ${
          tone === "flame" ? "text-flame" : "text-text"
        }`}
      >
        {showSpinner && <span className="spinner" aria-hidden />}
        {title}
      </h1>
      {children && (
        <div className="mt-2 font-body text-sm text-text-muted">{children}</div>
      )}
    </div>
  );
}

interface PaymentProps {
  total: string;
  orderId: string;
  eventId: string;
  eventName: string;
  // True from pressing Pay until the payment is known to have not gone through.
  onPayingChange: (paying: boolean) => void;
}

function StripePayment({
  stripe,
  clientSecret,
  ...form
}: PaymentProps & { stripe: Promise<Stripe | null>; clientSecret: string }) {
  const [loadFailed, setLoadFailed] = useState(false);
  // Memoized: the countdown re-renders this every second, and Elements reacts
  // to a new options object.
  const options = useMemo<StripeElementsOptionsClientSecret>(
    () => ({ clientSecret, appearance: STRIPE_APPEARANCE, loader: "never" }),
    [clientSecret]
  );

  useEffect(() => {
    let active = true;
    stripe.then((loaded) => {
      if (active && !loaded) setLoadFailed(true);
    });
    return () => {
      active = false;
    };
  }, [stripe]);

  if (loadFailed) {
    return (
      <p role="alert" className="font-body text-sm text-text-muted">
        The payment form couldn&apos;t load. Nothing was charged, and your tickets stay held
        until the timer runs out. Reload this page to try again.
      </p>
    );
  }

  return (
    <Elements stripe={stripe} options={options}>
      <PaymentForm {...form} onLoadError={() => setLoadFailed(true)} />
    </Elements>
  );
}

function PaymentForm({
  total,
  orderId,
  eventId,
  eventName,
  onPayingChange,
  onLoadError,
}: PaymentProps & { onLoadError: () => void }) {
  const stripe = useStripe();
  const elements = useElements();
  const router = useRouter();
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [problem, setProblem] = useState<PaymentProblem | null>(null);
  const [isSlow, setIsSlow] = useState(false);
  // Stripe's form takes a moment to appear. Pay stays disabled, with a
  // visible loading line, until it reports it is ready, so a shopper cannot
  // submit an empty form.
  const [formReady, setFormReady] = useState(false);

  // Every return lands on the order's own confirmation page, keyed by our
  // order id in the PATH (never a Stripe id, and never a query parameter that
  // Stripe's own appended return parameters could disturb). Access there is
  // checked against this browser's guest session.
  const confirmationHref = `/confirmation/${encodeURIComponent(orderId)}`;

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!stripe || !elements) return;

    setIsSubmitting(true);
    onPayingChange(true);
    setProblem(null);

    // redirect: "if_required" keeps the shopper on this page unless the
    // payment needs to go through another site.
    const slowTimer = setTimeout(() => setIsSlow(true), SLOW_PAYMENT_MS);
    let error: StripeError | null = null;
    try {
      const outcome = await stripe.confirmPayment({
        elements,
        confirmParams: { return_url: `${window.location.origin}${confirmationHref}` },
        redirect: "if_required",
      });
      if (!outcome.error) {
        router.push(confirmationHref);
        return;
      }
      error = outcome.error;
    } catch {
      // Threw instead of answering: treated like an error of unknown outcome.
    } finally {
      clearTimeout(slowTimer);
      setIsSlow(false);
    }

    // An error can mean "try again" or "this booking is over" (already paid,
    // or its hold ended). Form errors never reached Stripe. For the rest, ask
    // the server for the verified order state: if the booking is no longer
    // payable, the confirmation page explains what happened.
    if (error?.type !== "validation_error") {
      const paymentStatus = error?.payment_intent?.status;
      const order = await fetch(`/api/orders/${encodeURIComponent(orderId)}/status`, { cache: "no-store" })
        .then((res) => (res.ok ? (res.json() as Promise<{ status?: string }>) : null))
        .catch(() => null);
      if (
        paymentStatus === "succeeded" ||
        paymentStatus === "processing" ||
        (order?.status && order.status !== "pending")
      ) {
        router.push(confirmationHref);
        return;
      }
    }
    // The same form stays usable: Stripe accepts another card for this payment.
    setProblem(describePaymentError(error));
    setIsSubmitting(false);
    onPayingChange(false);
  };

  return (
    <form onSubmit={handleSubmit}>
      <SandboxCardHelp />
      {!formReady && (
        <div role="status" className="mb-4">
          <div aria-hidden className="space-y-3 motion-safe:animate-pulse">
            <div className="h-12 rounded-sm bg-ink-line/70" />
            <div className="h-11 rounded-sm bg-ink-line/50" />
            <div className="grid grid-cols-2 gap-3">
              <div className="h-11 rounded-sm bg-ink-line/50" />
              <div className="h-11 rounded-sm bg-ink-line/50" />
            </div>
          </div>
          <p className="mt-3 flex items-center gap-2 font-body text-sm text-text-muted">
            <span className="spinner" aria-hidden /> Loading the secure payment form from
            Stripe — this can take a few seconds.
          </p>
        </div>
      )}
      <PaymentElement
        id="payment-element"
        options={PAYMENT_ELEMENT_OPTIONS}
        onReady={() => setFormReady(true)}
        onLoadError={onLoadError}
      />
      <button
        type="submit"
        disabled={isSubmitting || !formReady}
        className="mt-4 flex min-h-12 w-full items-center justify-center gap-2 bg-flame py-3 text-center font-display text-lg font-bold tracking-wide text-ink transition-[transform,filter] duration-150 hover:-translate-y-0.5 hover:brightness-110 active:translate-y-0 disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:translate-y-0 disabled:hover:brightness-100"
      >
        {isSubmitting && <span className="spinner" aria-hidden />}
        {isSubmitting ? "PROCESSING…" : `PAY ${total}`}
      </button>

      {isSubmitting && isSlow && (
        <p role="status" className="mt-3 font-body text-sm text-text-muted">
          This is taking longer than usual. If your bank is asking you to confirm, finish that first.
          Otherwise,{" "}
          <Link href={confirmationHref} className="text-text underline underline-offset-2">
            check your order
          </Link>
          . It shows only what Stripe has confirmed.
        </p>
      )}

      {problem && (
        <div role="alert" className="mt-3 border border-flame-dim/50 bg-flame/10 p-3">
          <p className="font-mono text-xs font-bold text-flame">{problem.message}</p>
          <p className="mt-1 font-body text-xs text-text-muted">
            {problem.detail} Or{" "}
            <Link
              href={`/events/${eventId}`}
              className="text-text underline underline-offset-2"
            >
              head back to {eventName}
            </Link>
            .
          </p>
        </div>
      )}

      <p className="mt-3 text-center font-mono text-xs tracking-wide text-text-faint">
        PAYMENTS BY STRIPE · TEST MODE
      </p>
    </form>
  );
}

export default function CheckoutPage() {
  return (
    <main className="mx-auto w-full max-w-md flex-1 px-6 py-10 sm:py-16">
      <Suspense fallback={<StatusCard title="Loading…" tone="muted" showSpinner />}>
        <CheckoutContent />
      </Suspense>
    </main>
  );
}
