// Compares the books with everything that ever changed the balance at the
// stand-in for Stripe: every movement booked once, nothing else booked, every
// entry adding up, and the same total.

import { expect } from "vitest";
import { getFake } from "../setup/integration";
import { adminDb } from "./database";

export interface BookedMovement {
  txn: string;
  kind: string;
  net: number;
}

export async function bookedMovements(): Promise<BookedMovement[]> {
  const rows = await adminDb()`
    select e.stripe_txn_id as txn, e.kind, sum(l.amount_cents) filter (where l.account = 'stripe_balance')::text as net
      from conticx.entry e join conticx.line l on l.entry_id = e.id group by e.id order by e.id`;
  return rows.map((r) => ({ txn: r.txn, kind: r.kind, net: Number(r.net) }));
}

// Every account's total, in cents. They must add up to zero.
export async function accountTotals(): Promise<Record<string, number>> {
  const rows = await adminDb()`
    select a.code, coalesce(sum(l.amount_cents), 0)::text as total
      from conticx.account a left join conticx.line l on l.account = a.code group by a.code`;
  return Object.fromEntries(rows.map((r) => [r.code, Number(r.total)]));
}

export async function expectBooksMatchStripe(): Promise<void> {
  const booked = await bookedMovements();
  const real = getFake().allMovements();
  expect(new Map(booked.map((b) => [b.txn, b.net]))).toEqual(new Map(real.map((m) => [m.id, m.net])));
  expect(booked).toHaveLength(real.length);
  const totals = await accountTotals();
  expect(Object.values(totals).reduce((a, b) => a + b, 0)).toBe(0);
  expect(totals.stripe_balance).toBe(getFake().balance());
}
