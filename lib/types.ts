export type TierName = "GA" | "VIP";

export interface TicketTier {
  name: TierName;
  priceCents: number;
  totalInventory: number;
  perk: string; // short line on what this tier includes, shown on the tier card
}

export type PosterColor = "flame" | "acid" | "violet";

export interface EventRecord {
  id: string;
  name: string;
  artist: string;
  date: string; // ISO 8601 — show start time
  doorsMinutesBeforeShow: number;
  venue: string;
  venueAddress: string;
  venueTimeZone: string; // IANA zone (e.g. "America/New_York") event dates and times are shown in
  ageRestriction: string;
  genres: string[];
  supportActs: string[];
  description: string;
  posterColor: PosterColor;
  tiers: TicketTier[];
}

export interface TierAvailability extends TicketTier {
  remaining: number;
}

export type OrderStatus = "pending" | "succeeded" | "failed" | "expired" | "refunded";

export interface Order {
  id: string;
  eventId: string;
  tierName: TierName;
  quantity: number;
  unitPriceCents: number;
  feeCents: number; // server-computed service fee, already folded into amountCents
  amountCents: number; // total charged: (unitPriceCents × quantity) + feeCents
  currency: string;
  status: OrderStatus;
  // How many of these tickets were returned. Only ever goes up; their seats are
  // free again. Follows Postgres (applyPaidOrder in lib/store.ts).
  ticketsReturned?: number;
  // Copy of the Stripe payment id saved in Postgres (lib/payment-orders.ts).
  paymentId?: string;
  holdExpiresAt: number; // epoch ms
  createdAt: number; // epoch ms
  // SHA-256 (lowercase hex) of the guest credential that created the order,
  // bound atomically at reservation (Phase 1B.4). Absent on legacy orders,
  // which are therefore not accessible to any guest. Never sent to a client.
  ownerHash?: string;
  // The booking attempt this order was created for (Phase 1B.5): a
  // client-generated UUID, scoped to the owner, never an access credential.
  attemptId?: string;
  // The show date this order was sold for (ISO 8601). The catalogue's dates
  // move with today, a bought ticket's date never does.
  eventDate: string;
}

// The only order fields a guest-facing response carries. Deliberately
// excludes ownerHash and the Stripe payment id.
export interface OrderView {
  id: string;
  eventId: string;
  eventDate: string;
  tierName: TierName;
  quantity: number;
  unitPriceCents: number;
  feeCents: number;
  amountCents: number;
  currency: string;
  status: OrderStatus;
  ticketsReturned: number;
  // Only in the list of orders: tickets with a refund under way.
  ticketsRefunding?: number;
  holdExpiresAt: number;
  createdAt: number;
}
