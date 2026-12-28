// The comparison itself, without any store: every difference is found once,
// under the right name, and the totals still explain each other.

import { describe, expect, it } from "vitest";
import { compareMovements, type BookedMovement, type StripeMovement } from "@/lib/compare-movements";

const real = (id: string, change: Partial<StripeMovement> = {}): StripeMovement => ({
  id: `txn_${id}`, net: 1000, fee: 50, created: 1_900_000_000, type: "charge", sourceId: "ch_1", paymentId: "pi_1", ...change,
});
const booked = (id: string, change: Partial<BookedMovement> = {}): BookedMovement => ({
  id: `txn_${id}`, net: 1000, fee: 50, created: 1_900_000_000, orderId: "order-1", ...change,
});

describe("comparing Stripe's movements with our entries", () => {
  it("finds nothing when both agree, in any order, and nothing in nothing", () => {
    const result = compareMovements([real("a"), real("b", { net: -400, fee: 0 })], [booked("b", { net: -400, fee: 0 }), booked("a")]);
    expect(result).toEqual({ findings: [], movements: 2, stripeCents: 600, bookedCents: 600, notBookedCents: 0 });
    expect(compareMovements([], [])).toEqual({ findings: [], movements: 0, stripeCents: 0, bookedCents: 0, notBookedCents: 0 });
  });

  it.each<[string, Partial<BookedMovement>]>([
    ["net", { net: 999 }],
    ["fee", { fee: 51 }],
    ["time, by one second", { created: 1_900_000_001 }],
    ["everything", { net: 1, fee: 2, created: 3 }],
  ])("names another %s once, with both sides", (_, change) => {
    const m = real("a");
    const b = booked("a", change);
    expect(compareMovements([m], [b]).findings).toEqual([{ kind: "numbers_differ", movement: m, booked: b }]);
  });

  it.each(["ch_1", "py_1", "re_1", "pyr_1"])("misses a movement of %s in our books, whatever its type", (sourceId) => {
    for (const type of ["charge", "payment", "refund", "refund_failure", "adjustment"]) {
      const m = real("a", { sourceId, type });
      expect(compareMovements([m], []).findings).toEqual([{ kind: "missing_in_books", movement: m }]);
    }
  });

  it.each(["po_1", "du_1", "dp_1", "tu_1", "fee_1", "chx", "xch_1"])("only shows a movement of %j, and explains the total with it", (sourceId) => {
    const m = real("a", { sourceId, net: -700 });
    const result = compareMovements([m, real("b")], [booked("b")]);
    expect(result.findings).toEqual([{ kind: "not_booked", movement: m }]);
    expect(result.notBookedCents).toBe(-700);
    expect(result.stripeCents).toBe(result.bookedCents + result.notBookedCents);
  });

  it.each(["", null])("judges a movement whose source is %j by its type", (sourceId) => {
    const kindOf = (type: string) => compareMovements([real("a", { sourceId, type })], []).findings.map((f) => f.kind);
    for (const type of ["charge", "payment", "refund", "payment_refund", "refund_failure", "payment_failure_refund"]) {
      expect([type, kindOf(type)]).toEqual([type, ["missing_in_books"]]);
    }
    for (const type of ["payout", "payout_failure", "adjustment", "stripe_fee", "transfer", "charge_x", ""]) {
      expect([type, kindOf(type)]).toEqual([type, ["not_booked"]]);
    }
  });

  it("compares a payout that somebody booked like anything else", () => {
    const m = real("a", { sourceId: "po_1", net: -700 });
    expect(compareMovements([m], [booked("a", { net: -700 })]).findings).toEqual([]);
    expect(compareMovements([m], [booked("a", { net: -600 })]).findings).toMatchObject([{ kind: "numbers_differ" }]);
  });

  it("reports all of them together, each once, and leaves the total unexplained by exactly the differences", () => {
    const result = compareMovements(
      [real("missing"), real("same"), real("other", { net: 500 }), real("payout", { sourceId: "po_1", net: -300 })],
      [booked("ours"), booked("same"), booked("other", { net: 450 })]
    );
    expect(result.findings.map((f) => [f.kind, "movement" in f ? f.movement.id : f.booked.id])).toEqual([
      ["missing_in_books", "txn_missing"],
      ["numbers_differ", "txn_other"],
      ["not_booked", "txn_payout"],
      ["only_in_books", "txn_ours"],
    ]);
    // 1000 missing, 50 too little, 1000 too much.
    expect(result.stripeCents - result.bookedCents - result.notBookedCents).toBe(1000 + 50 - 1000);
  });

  it("lets an entry rest that was corrected to nothing, but not while Stripe has the movement", () => {
    const undone = booked("a", { net: 0, fee: 0 });
    expect(compareMovements([], [undone])).toMatchObject({ findings: [], bookedCents: 0 });
    expect(compareMovements([real("a")], [undone]).findings).toMatchObject([{ kind: "numbers_differ" }]);
    // Half undone is not undone.
    for (const half of [{ net: 0 }, { fee: 0 }]) {
      expect(compareMovements([], [booked("a", half)]).findings).toMatchObject([{ kind: "only_in_books" }]);
    }
  });

  it("changes neither list", () => {
    const lists: [StripeMovement[], BookedMovement[]] = [[real("a"), real("b")], [booked("a"), booked("c")]];
    const before = JSON.stringify(lists);
    compareMovements(...lists);
    expect(JSON.stringify(lists)).toBe(before);
  });
});
