// Compares Stripe's balance movements with our entries, one by one. Pure: the
// daily check uses it for everything, the break-it page for one run.

export interface StripeMovement {
  id: string; // txn_...
  net: number;
  fee: number;
  created: number; // Stripe's time, in seconds
  type: string;
  sourceId: string | null; // ch_..., re_..., po_..., du_...
  paymentId: string | null;
}

export interface BookedMovement {
  id: string;
  net: number; // the entry with its corrections
  fee: number;
  created: number;
  orderId: string;
}

export type MovementFinding =
  | { kind: "missing_in_books"; movement: StripeMovement }
  | { kind: "only_in_books"; booked: BookedMovement }
  | { kind: "numbers_differ"; movement: StripeMovement; booked: BookedMovement }
  // Payouts, disputes and the like. Shown and counted, not a difference.
  | { kind: "not_booked"; movement: StripeMovement };

export interface Comparison {
  findings: MovementFinding[];
  movements: number;
  stripeCents: number;
  bookedCents: number;
  notBookedCents: number;
}

// We book payments and refunds. A failed refund can come as a plain
// "adjustment", so the source decides. Without a source, the type does.
const BOOKED_TYPES = /^(charge|payment|refund|payment_refund|refund_failure|payment_failure_refund)$/;

function weBook(m: StripeMovement): boolean {
  return m.sourceId ? /^(ch|py|re|pyr)_/.test(m.sourceId) : BOOKED_TYPES.test(m.type);
}

export function compareMovements(real: StripeMovement[], booked: BookedMovement[]): Comparison {
  const findings: MovementFinding[] = [];
  const books = new Map(booked.map((b) => [b.id, b]));
  const sum = (rows: { net: number }[]) => rows.reduce((total, r) => total + r.net, 0);

  for (const movement of real) {
    const entry = books.get(movement.id);
    books.delete(movement.id);
    if (!entry) {
      findings.push({ kind: weBook(movement) ? "missing_in_books" : "not_booked", movement });
    } else if (
      entry.net !== movement.net ||
      entry.fee !== movement.fee ||
      entry.created !== movement.created
    ) {
      findings.push({ kind: "numbers_differ", movement, booked: entry });
    }
  }
  for (const entry of books.values()) {
    // Corrected by a person to nothing: that is how a wrong entry is undone.
    if (entry.net === 0 && entry.fee === 0) continue;
    findings.push({ kind: "only_in_books", booked: entry });
  }

  return {
    findings,
    movements: real.length,
    stripeCents: sum(real),
    bookedCents: sum(booked),
    notBookedCents: sum(findings.flatMap((f) => (f.kind === "not_booked" ? [f.movement] : []))),
  };
}
