"use client";

// TEST STUB for "@stripe/react-stripe-js", aliased in by
// next.config.harness.ts. It implements just the surface app/checkout uses —
// Elements, PaymentElement, useStripe, useElements — and records what the
// page passes across that boundary (client secret, confirmPayment
// parameters). confirmPayment simulates one outcome, chosen by
// localStorage.stripeStubMode:
//   success    (default) resolves with a succeeded payment, leaving
//              navigation to the page;
//   decline    resolves with a card error; the payment stays payable;
//   incomplete resolves with a form error, as an unfinished form does;
//   redirect   navigates to the page's return_url with Stripe-style query
//              parameters appended;
//   hang       never settles.
// It proves nothing about Stripe's real form or Stripe itself.

import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { stubEvent, stubMode, stubRecord } from "./stub-recorder";

interface StubContext {
  clientSecret: string;
}

const Ctx = createContext<StubContext | null>(null);

export function Elements({
  options,
  stripe,
  children,
}: {
  options: { clientSecret?: string; appearance?: unknown };
  stripe: Promise<unknown> | null;
  children: ReactNode;
}) {
  const [loaded, setLoaded] = useState<unknown>(null);

  useEffect(() => {
    stubRecord().elements = {
      clientSecret: options.clientSecret,
      hasAppearance: options.appearance !== undefined,
      stripeIsPromise: typeof stripe?.then === "function",
    };
    stubEvent("Elements", { clientSecret: options.clientSecret });
    let cancelled = false;
    Promise.resolve(stripe).then((s) => {
      if (!cancelled) setLoaded(s);
    });
    return () => {
      cancelled = true;
    };
  }, [options, stripe]);

  return (
    <Ctx.Provider value={loaded ? { clientSecret: options.clientSecret ?? "" } : null}>
      {children}
    </Ctx.Provider>
  );
}

export function PaymentElement({
  id,
  options,
  onReady,
}: {
  id?: string;
  options?: { wallets?: unknown };
  onReady?: () => void;
  onLoadError?: () => void;
}) {
  const loaded = useContext(Ctx) !== null;

  useEffect(() => {
    stubRecord().paymentElement = { id, wallets: options?.wallets };
    stubEvent("PaymentElement");
  }, [id, options]);

  // The real form reports readiness once Stripe has loaded and drawn it.
  useEffect(() => {
    if (loaded) onReady?.();
  }, [loaded, onReady]);

  return (
    <div
      id={id}
      data-testid="stripe-stub-form"
      className="border border-dashed border-ink-line p-4 font-mono text-xs text-text-muted"
    >
      TEST PAYMENT FORM (STUB) — no card fields, no network.
    </div>
  );
}

export function useElements(): { __stubElements: true } | null {
  return useContext(Ctx) ? { __stubElements: true } : null;
}

export function useStripe() {
  const ctx = useContext(Ctx);
  if (!ctx) return null;
  return {
    async confirmPayment(params: {
      elements?: unknown;
      confirmParams?: { return_url?: string };
      redirect?: string;
    }) {
      const returnUrl = params.confirmParams?.return_url;
      stubRecord().confirmPayment = {
        returnUrl,
        redirect: params.redirect,
        receivedElements: Boolean((params.elements as { __stubElements?: boolean })?.__stubElements),
      };
      const mode = stubMode();
      stubEvent(`confirmPayment:${mode}`, { returnUrl });

      if (mode === "decline") {
        return {
          error: {
            type: "card_error",
            code: "card_declined",
            message: "Your card was declined. (stub)",
            payment_intent: { status: "requires_payment_method" },
          },
        };
      }
      if (mode === "incomplete") {
        return { error: { type: "validation_error", message: "Your card number is incomplete. (stub)" } };
      }
      if (mode === "redirect" && returnUrl) {
        const url = new URL(returnUrl);
        url.searchParams.set("payment_intent", "pi_stub");
        url.searchParams.set("payment_intent_client_secret", ctx.clientSecret);
        url.searchParams.set("redirect_status", "succeeded");
        window.location.assign(url.toString());
      }
      if (mode === "redirect" || mode === "hang") return new Promise<never>(() => {});
      return { paymentIntent: { status: "succeeded" } };
    },
  };
}
