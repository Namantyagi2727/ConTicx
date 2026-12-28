"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { HOLD_DURATION_MS, MAX_QUANTITY_PER_ORDER } from "@/lib/constants";
import { formatCents } from "@/lib/format";
import { posterColorClasses } from "@/lib/theme";
import type { EventRecord, TierAvailability } from "@/lib/types";
import { newBookingAttemptId } from "@/lib/guest-client";
import { Icon } from "./Icon";

// A tier reads as low-stock once fewer than a fifth of its total
// inventory remains — real enough to be worth flagging, not so
// aggressive it fires on every tier the moment one ticket sells.
const LOW_STOCK_RATIO = 0.2;

export function TierPicker({
  event,
  availability,
  bookingEnabled = true,
}: {
  event: EventRecord;
  availability: TierAvailability[];
  // False in the browse-only demo: tiers are shown without availability and
  // the buy controls are replaced by an explanation. (The server refuses
  // booking in that mode regardless of this flag.)
  bookingEnabled?: boolean;
}) {
  const router = useRouter();
  const colors = posterColorClasses[event.posterColor];

  const firstAvailable = availability.find((t) => t.remaining > 0);
  const [tierName, setTierName] = useState(
    firstAvailable?.name ?? availability[0].name
  );

  const selected = availability.find((t) => t.name === tierName)!;
  const maxSelectable = Math.min(MAX_QUANTITY_PER_ORDER, selected.remaining);
  const [quantity, setQuantity] = useState(maxSelectable > 0 ? 1 : 0);
  const [isNavigating, setIsNavigating] = useState(false);

  function handleTierChange(tier: TierAvailability) {
    setTierName(tier.name);
    setQuantity(tier.remaining > 0 ? 1 : 0);
  }

  function handleBuy() {
    // The reservation itself happens on /checkout (it needs to exist
    // before the payment form can load), so this button can't show a
    // meaningful result yet — just enough feedback that the click
    // registered instead of appearing to do nothing while the route
    // transition and the reservation call are in flight.
    setIsNavigating(true);
    // Each click is a deliberate new booking, so it gets a new attempt id —
    // even for the same tickets. Checkout keeps it in its URL, so reloading
    // or retrying that checkout resumes the same booking (Phase 1B.5).
    router.push(
      `/checkout?eventId=${event.id}&tierName=${tierName}&quantity=${quantity}&attempt=${newBookingAttemptId()}`
    );
  }

  const allSoldOut = availability.every((t) => t.remaining === 0);

  return (
    <div className="mt-5">
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-1">
        {availability.map((tier) => {
          const soldOut = tier.remaining === 0;
          const lowStock =
            !soldOut && tier.remaining <= tier.totalInventory * LOW_STOCK_RATIO;
          const isSelected = tierName === tier.name;

          return (
            <button
              key={tier.name}
              type="button"
              disabled={soldOut}
              onClick={() => handleTierChange(tier)}
              aria-pressed={isSelected}
              className={`group relative overflow-hidden border p-5 text-left transition-colors ${
                soldOut
                  ? "cursor-not-allowed border-ink-line opacity-40"
                  : isSelected
                    ? `${colors.border} bg-ink-raised`
                    : "border-ink-line bg-ink-raised hover:border-text-muted"
              }`}
            >
              {isSelected && !soldOut && (
                <span className={`absolute inset-x-0 top-0 h-1 ${colors.bg}`} />
              )}

              <div className="flex items-start justify-between">
                <span className="font-display text-3xl font-black tracking-tight">
                  {tier.name}
                </span>
                <span className="font-mono text-xl font-bold">
                  {formatCents(tier.priceCents)}
                </span>
              </div>

              <p className="mt-2 font-body text-sm text-text-muted">{tier.perk}</p>

              <div className="mt-4">
                {!bookingEnabled ? (
                  <span className="font-mono text-xs text-text-faint">
                    {tier.totalInventory} capacity
                  </span>
                ) : soldOut ? (
                  <span className="font-mono text-xs font-bold text-text-muted">
                    SOLD OUT
                  </span>
                ) : lowStock ? (
                  <span className="rounded-full bg-acid px-2 py-0.5 font-mono text-xs font-bold text-ink">
                    ONLY {tier.remaining} LEFT
                  </span>
                ) : (
                  <span className="font-mono text-xs text-text-faint">
                    {tier.remaining} available
                  </span>
                )}
              </div>
            </button>
          );
        })}
      </div>

      {!bookingEnabled ? (
        <div className="mt-6 border border-dashed border-ink-line p-4">
          <p className="font-mono text-xs font-bold tracking-wide text-acid">
            BROWSE-ONLY DEMO
          </p>
          <p className="mt-1 font-body text-sm text-text-muted">
            Booking and payments are switched off on this public demo. The full
            checkout — seat hold, payment form, ticket — runs locally against a
            simulated payment provider; see the project README.
          </p>
        </div>
      ) : maxSelectable > 0 ? (
        <div className="mt-5">
          <div className="flex items-stretch gap-3">
            <div role="group" aria-label="Quantity" className="flex items-center border border-ink-line">
              <button
                type="button"
                onClick={() => setQuantity((q) => Math.max(1, q - 1))}
                disabled={quantity <= 1}
                aria-label="Fewer tickets"
                className="flex h-12 w-11 items-center justify-center text-text-muted transition-colors hover:text-text disabled:opacity-30"
              >
                <Icon name="minus" />
              </button>
              <output aria-live="polite" className="w-8 text-center font-mono text-lg font-bold">
                {quantity}
              </output>
              <button
                type="button"
                onClick={() => setQuantity((q) => Math.min(maxSelectable, q + 1))}
                disabled={quantity >= maxSelectable}
                aria-label="More tickets"
                className="flex h-12 w-11 items-center justify-center text-text-muted transition-colors hover:text-text disabled:opacity-30"
              >
                <Icon name="plus" />
              </button>
            </div>

            <button
              onClick={handleBuy}
              disabled={isNavigating}
              className="flex min-h-12 flex-1 items-center justify-center gap-2 bg-flame px-3 text-center font-display text-lg font-bold tracking-wide text-ink transition-[transform,filter] duration-150 hover:-translate-y-0.5 hover:brightness-110 active:translate-y-0 disabled:opacity-60"
            >
              {isNavigating && <span className="spinner" aria-hidden />}
              {isNavigating
                ? "RESERVING…"
                : `GET TICKETS — ${formatCents(selected.priceCents * quantity)}`}
            </button>
          </div>
          <p className="mt-3 flex items-start gap-2 font-body text-sm text-text-faint">
            <Icon name="clock" size={16} className="mt-0.5 shrink-0" />
            <span>
              Seats are held for {Math.round(HOLD_DURATION_MS / 60_000)} minutes at checkout.
              Stripe test payment — no real charge.
            </span>
          </p>
        </div>
      ) : allSoldOut ? (
        <div className="mt-6">
          <p className="font-body text-sm text-text-muted">
            This show is completely sold out — sorry! New tickets sometimes
            open up if a hold expires, so it&apos;s worth checking back.
          </p>
          <Link
            href="/"
            className="mt-2 inline-flex min-h-11 items-center gap-1.5 font-body text-sm text-text underline underline-offset-4"
          >
            <Icon name="arrow-left" size={16} /> Browse other shows
          </Link>
        </div>
      ) : (
        <p className="mt-6 font-body text-sm text-text-muted">
          {tierName} just sold out — pick the other tier above to keep
          going.
        </p>
      )}
    </div>
  );
}
