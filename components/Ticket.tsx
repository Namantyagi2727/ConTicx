"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import QRCode from "qrcode";
import { getEvent } from "@/lib/events";
import { buildEventIcs, icsFileName } from "@/lib/calendar";
import { Icon } from "./Icon";
import { RefundPanel } from "./RefundPanel";
import { useRefund } from "./useRefund";
import { formatCents, formatDateStamp, formatDoorsTime, formatTime } from "@/lib/format";
import { SAME_BROWSER_NOTE } from "@/lib/guest-client";
import { posterColorClasses } from "@/lib/theme";
import type { EventRecord, OrderView } from "@/lib/types";

// Builds the .ics in the browser from the event catalog and this already
// authorized ticket (date, tier and quantity only) and hands it to the browser as
// a download. Nothing is sent anywhere.
function downloadCalendarFile(event: EventRecord, order: OrderView) {
  const blob = new Blob([buildEventIcs(event, order)], { type: "text/calendar;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = icsFileName(event);
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

// The printed e-ticket for one of the guest's own orders, with the part where
// its tickets can be returned.
export function Ticket({ order }: { order: OrderView }) {
  const [qrDataUrl, setQrDataUrl] = useState<string | null>(null);
  const refund = useRefund(order.id);
  const { view, current } = refund;
  // The refund answer is newer than the order this page was opened with. An
  // answer without any bought tickets says nothing about this one.
  const tickets = view && view.tickets.bought > 0 ? view.tickets : null;
  const valid = tickets?.valid ?? order.quantity - order.ticketsReturned;
  const returned = tickets?.returned ?? order.ticketsReturned;
  const refunded = order.status === "refunded" || valid === 0;
  // Tickets on their way back aren't usable, also before the server lists them.
  const listed = view?.requests.some((r) => r.id === current?.id);
  const refunding = Math.min(
    valid,
    (tickets?.refunding ?? 0) + (current && !listed ? current.tickets : 0)
  );
  const usable = valid - refunding;
  // Until we know whether a refund is running, don't call any ticket valid.
  const unknown = !view && (refund.load === "loading" || refund.unfinishedUnknown);
  const event = getEvent(order.eventId);
  const colors = event ? posterColorClasses[event.posterColor] : null;
  // The date this ticket was sold for. The catalog's own date moves on.
  const stamp = event ? formatDateStamp(order.eventDate, event.venueTimeZone) : null;

  useEffect(() => {
    QRCode.toDataURL(order.id, {
      width: 220,
      margin: 0,
      color: { dark: "#1a1712", light: "#00000000" },
    }).then(setQrDataUrl);
  }, [order.id]);

  return (
    <div className="mx-auto min-w-0 max-w-sm">
      <div
        className={`ticket-print-in grain relative overflow-hidden border border-black/10 bg-paper text-paper-ink shadow-[0_20px_50px_-15px_rgba(0,0,0,0.6)] ${
          refunded ? "grayscale" : ""
        }`}
      >
        {/* edge notches */}
        <span className="absolute top-[168px] -left-3 h-6 w-6 rounded-full bg-ink" />
        <span className="absolute top-[168px] -right-3 h-6 w-6 rounded-full bg-ink" />

        <div className="p-6 pb-5">
          <div className="flex items-center justify-between">
            <span className="font-mono text-xs font-bold tracking-widest text-paper-ink/70">
              CONTICX · E-TICKET
            </span>
            {colors && (
              <span className={`h-2.5 w-2.5 rounded-full ${colors.bg}`} />
            )}
          </div>

          {event ? (
            <>
              <h1 className="mt-3 font-display text-4xl leading-[0.95] font-black tracking-tight">
                {event.name}
              </h1>
              <p className="mt-1 font-body text-sm text-paper-ink/70">
                {event.artist}
              </p>
              {stamp && (
                <p className="mt-3 font-mono text-xs font-bold tracking-wide text-paper-ink/80">
                  {stamp.weekday} {stamp.month} {stamp.day} · DOORS{" "}
                  {formatDoorsTime(order.eventDate, event.doorsMinutesBeforeShow, event.venueTimeZone)} · SHOW{" "}
                  {formatTime(order.eventDate, event.venueTimeZone)} · {event.venue.toUpperCase()}
                </p>
              )}
            </>
          ) : (
            <h1 className="mt-3 font-display text-3xl font-black">
              Your ticket
            </h1>
          )}

          <p className="mt-3 font-mono text-xs font-bold text-paper-ink/70">
            {order.quantity} × {order.tierName} —{" "}
            {refunded ? "REFUNDED" : formatCents(order.amountCents)}
          </p>
        </div>

        {/* perforation */}
        <div
          className="relative h-4 w-full"
          style={{
            backgroundImage:
              "radial-gradient(circle at center, var(--color-ink) 0 5px, transparent 5.5px)",
            backgroundSize: "18px 100%",
            backgroundRepeat: "repeat-x",
            backgroundPosition: "center",
          }}
        />

        <div className="flex items-center gap-5 p-6 pt-5">
          <div className="shrink-0">
            {qrDataUrl ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img
                src={qrDataUrl}
                alt="Ticket QR code"
                width={96}
                height={96}
                className="bg-paper"
              />
            ) : (
              <div className="h-24 w-24 animate-pulse bg-paper-dim" />
            )}
          </div>
          <div className="min-w-0">
            <p className="font-mono text-xs tracking-widest text-paper-ink/70">
              ORDER
            </p>
            <p className="truncate font-mono text-sm font-bold">{order.id}</p>
            <p className="mt-3 font-mono text-xs tracking-widest text-paper-ink/70">
              STATUS
            </p>
            <p className="font-mono text-sm font-bold">
              {refunded ? "VOID — REFUNDED" : unknown ? "CHECKING…" : `${usable} VALID FOR ENTRY`}
            </p>
            {!refunded && !unknown && refunding > 0 && (
              <p className="font-mono text-sm font-bold">{refunding} BEING RETURNED</p>
            )}
            {!refunded && returned > 0 && (
              <p className="font-mono text-sm font-bold">{returned} RETURNED</p>
            )}
          </div>
        </div>

        {refunded && (
          <div
            aria-hidden
            className="pointer-events-none absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 -rotate-12 border-4 border-flame-dim px-4 py-1 mix-blend-multiply"
          >
            <span className="font-display text-3xl font-black tracking-widest text-flame-dim">
              REFUNDED
            </span>
          </div>
        )}
      </div>

      <RefundPanel refund={refund} />

      <div className="mt-6 text-center">
        {event && !refunded && !unknown && usable > 0 && (
          <button
            type="button"
            onClick={() => downloadCalendarFile(event, { ...order, quantity: usable })}
            className="mb-4 inline-flex min-h-11 items-center gap-2 border border-ink-line px-4 font-mono text-sm font-bold tracking-wide text-text transition-colors hover:border-flame hover:text-flame"
          >
            <Icon name="calendar" size={16} />
            ADD TO CALENDAR (.ics)
          </button>
        )}
        <p className="font-body text-sm text-text-faint">{SAME_BROWSER_NOTE}</p>
        <div className="mt-3 flex flex-wrap justify-center gap-x-6">
          <Link
            href="/my-tickets"
            className="inline-flex min-h-11 items-center gap-1.5 font-body text-sm text-text underline underline-offset-4"
          >
            <Icon name="ticket" size={16} /> My tickets
          </Link>
          <Link
            href="/"
            className="inline-flex min-h-11 items-center gap-1.5 font-body text-sm text-text underline underline-offset-4"
          >
            <Icon name="arrow-left" size={16} /> Browse other shows
          </Link>
        </div>
      </div>
    </div>
  );
}
