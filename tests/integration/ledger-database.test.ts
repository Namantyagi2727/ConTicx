// What the database refuses by itself, whatever the app does: tried with the
// app's own login and as the owner. After every refusal the books are the same.

import { randomBytes, randomUUID } from "node:crypto";
import postgres from "postgres";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { openPaymentOrder, savePaymentId } from "@/lib/payment-orders";
import { accountTotals } from "../helpers/books";
import { adminDb } from "../helpers/database";
import { makeOrder } from "../helpers/orders";
import { TEST_DATABASE_URL } from "../setup/constants";

const app = postgres(TEST_DATABASE_URL, { max: 5, prepare: false, onnotice: () => {} });
afterAll(() => app.end({ timeout: 5 }));

type Sql = postgres.Sql | postgres.TransactionSql;
const LOGINS: [string, () => postgres.Sql][] = [
  ["the app's login", () => app],
  ["the owner", () => adminDb()],
];

// Postgres' own error codes.
const NO_RIGHT = "42501";
const CLOSED = "23001"; // restrict_violation, raised by our triggers
const RULE = "23514"; // check_violation
const TWICE = "23505"; // unique_violation

const newId = (kind: "pi" | "txn" | "re") => `${kind}_${randomUUID().replace(/-/g, "")}`;

async function refusal(work: Promise<unknown>): Promise<string> {
  try {
    await work;
    return "accepted";
  } catch (err) {
    return (err as { code?: string }).code ?? String(err);
  }
}

async function books(): Promise<unknown> {
  const sql = adminDb();
  const [entries, lines] = await Promise.all([
    sql`select id::text, kind, stripe_txn_id, order_id, stripe_payment_id, written_in::text, note from conticx.entry order by id`,
    sql`select entry_id::text, account, amount_cents::text from conticx.line order by entry_id, account`,
  ]);
  return { entries: [...entries], lines: [...lines] };
}

interface Movement {
  order: string;
  payment: string;
  txn: string;
  amount: number;
  fee: number;
  net: number;
  currency: string;
}

const AT = "2030-01-01T12:00:00Z";

async function bookPayment(sql: Sql, m: Movement): Promise<string> {
  const [row] = await sql`select kind from conticx.book_payment(${m.order}::uuid, ${m.payment}::text, ${m.txn}::text,
    ${AT}::timestamptz, ${m.amount}::bigint, ${m.fee}::bigint, ${m.net}::bigint, ${m.currency}::text)`;
  return row.kind;
}

async function bookRefund(sql: Sql, m: Movement, refund: string, failed = false): Promise<number> {
  const [row] = await sql`select conticx.book_refund(${m.order}::uuid, ${m.payment}::text, ${refund}::text,
    null::uuid, ${m.txn}::text, ${AT}::timestamptz, ${m.amount}::bigint, ${m.fee}::bigint, ${m.net}::bigint,
    ${m.currency}::text, ${failed}::boolean) as returned`;
  return row.returned;
}

async function askRefund(sql: Sql, order: string, owner: string, tickets: number, cents: number | null = null) {
  const [row] = await sql`select result, amount_cents::text as cents from conticx.request_refund(
    ${randomUUID()}::uuid, ${order}::uuid, ${owner}::text, ${tickets}::integer, ${cents}::bigint)`;
  return { result: row.result as string, cents: Number(row.cents) };
}

// Two tickets for $220.00 with a payment, booked as a sale.
let sale: Movement;
let owner: string;
let saleEntry: string;

beforeEach(async () => {
  const order = makeOrder({ quantity: 2, amountCents: 22000 });
  owner = order.ownerHash!;
  sale = { order: order.id, payment: newId("pi"), txn: newId("txn"), amount: 22000, fee: 668, net: 21332, currency: "usd" };
  expect(await openPaymentOrder(order)).toBe("open");
  expect(await savePaymentId(order.id, sale.payment)).toBe("saved");
  expect(await bookPayment(app, sale)).toBe("sale");
  [{ id: saleEntry }] = await adminDb()`select id::text from conticx.entry`;
});

async function addEntry(tx: Sql, lines: [string, number][]): Promise<void> {
  const [{ id }] = await tx`
    insert into conticx.entry (kind, stripe_txn_id, stripe_created_at, order_id, stripe_payment_id)
    values ('sale', ${newId("txn")}, ${AT}, ${randomUUID()}, ${newId("pi")}) returning id::text`;
  for (const [account, cents] of lines) await addLine(tx, id, account, cents);
}

const addLine = (tx: Sql, entry: string, account: string, cents: number) =>
  tx`insert into conticx.line (entry_id, account, amount_cents) values (${entry}::bigint, ${account}, ${cents}::bigint)`;

const ATTACKS: [string, string, (tx: Sql) => Promise<unknown>][] = [
  ["an entry with no lines", RULE, (tx) => addEntry(tx, [])],
  ["an entry with one line", RULE, (tx) => addEntry(tx, [["sales", -500]])],
  ["an entry that isn't zero", RULE, (tx) => addEntry(tx, [["stripe_balance", 500], ["sales", -499]])],
  ["one line added to an older entry", CLOSED, (tx) => addLine(tx, saleEntry, "refunds", 500)],
  ["a balanced pair added to an older entry", CLOSED, (tx) =>
    tx`insert into conticx.line (entry_id, account, amount_cents)
       values (${saleEntry}::bigint, 'refunds', 500), (${saleEntry}::bigint, 'owed_to_buyers', -500)`],
  ["another amount in a line", CLOSED, (tx) => tx`update conticx.line set amount_cents = amount_cents + 1`],
  ["another order in an entry", CLOSED, (tx) => tx`update conticx.entry set order_id = gen_random_uuid()`],
  ["an older entry made to look new", CLOSED, (tx) => tx`update conticx.entry set written_in = pg_current_xact_id()`],
  ["a deleted line", CLOSED, (tx) => tx`delete from conticx.line`],
  ["a deleted entry", CLOSED, (tx) => tx`delete from conticx.entry`],
  ["emptied lines", CLOSED, (tx) => tx`truncate conticx.line`],
  ["emptied entries", CLOSED, (tx) => tx`truncate conticx.entry cascade`],
  ["emptied accounts, and the lines with them", CLOSED, (tx) => tx`truncate conticx.account cascade`],
];

describe.each(LOGINS)("the books refuse %s", (login, sql) => {
  describe.each([
    ["checked at the end", false],
    ["with every check made at once", true],
  ])("%s", (_, immediate) => {
    it.each(ATTACKS)("%s", async (_name, ownerCode, attack) => {
      const before = await books();
      const work = sql().begin(async (tx) => {
        if (immediate) await tx`set constraints all immediate`;
        await attack(tx);
      });
      expect(await refusal(work)).toBe(login === "the owner" ? ownerCode : NO_RIGHT);
      expect(await books()).toEqual(before);
    });
  });
});

describe("the owner writing by hand", () => {
  it("can add an entry that adds up, so the refusals above have the right reason", async () => {
    await adminDb().begin((tx) => addEntry(tx, [["stripe_balance", 500], ["sales", -500]]));
    expect(await accountTotals()).toMatchObject({ sales: -22500, stripe_balance: 21832 });
  });

  it("can't slip a line in after an early check passed", async () => {
    const before = await books();
    const work = adminDb().begin(async (tx) => {
      await addEntry(tx, [["stripe_balance", 500], ["sales", -500]]);
      await tx`set constraints all immediate`;
      await tx`insert into conticx.line (entry_id, account, amount_cents) select max(id), 'refunds', 7 from conticx.entry`;
    });
    expect(await refusal(work)).toBe(RULE);
    expect(await books()).toEqual(before);
  });

  it("can't book one movement twice, not even as an entry that adds up", async () => {
    const work = adminDb().begin(async (tx) => {
      const [{ id }] = await tx`
        insert into conticx.entry (kind, stripe_txn_id, stripe_created_at, order_id, stripe_payment_id)
        values ('sale', ${sale.txn}, ${AT}, ${sale.order}, ${newId("pi")}) returning id::text`;
      await addLine(tx, id, "stripe_balance", 5);
      await addLine(tx, id, "sales", -5);
    });
    expect(await refusal(work)).toBe(TWICE);
  });
});

describe("the app's login", () => {
  it("may only read: no table of ours takes a direct write from it", async () => {
    const tables = await adminDb()`
      select c.relname as name, c.relkind = 'r' as is_table from pg_class c join pg_namespace n on n.oid = c.relnamespace
       where n.nspname = 'conticx' and c.relkind in ('r', 'p', 'v', 'm') order by 1`;
    expect(tables.map((t) => t.name)).toEqual(
      expect.arrayContaining(["account", "entry", "line", "payment_order", "refund_request", "order_statement"])
    );
    for (const { name, is_table } of tables) {
      // Reading works, so the name is right.
      expect(await refusal(app.unsafe(`select 1 from conticx.${name} limit 1`))).toBe("accepted");
      const [rights] = await adminDb()`
        select has_table_privilege(${"conticx_app_test"}, ${`conticx.${name}`}, 'insert, update, delete, truncate') as any`;
      expect([name, rights.any]).toEqual([name, false]);
      if (!is_table) continue;
      // The second column: the first may be an identity, refused for that alone.
      const [{ column }] = await adminDb()`
        select attname as column from pg_attribute where attrelid = ${`conticx.${name}`}::regclass and attnum = 2`;
      // No row is touched, so only the missing right can refuse these.
      for (const statement of [
        `delete from conticx.${name} where false`,
        `insert into conticx.${name} overriding system value select * from conticx.${name} where false`,
        `update conticx.${name} set ${column} = null where false`,
        `truncate conticx.${name} cascade`,
      ]) {
        expect([statement, await refusal(app.unsafe(statement))]).toEqual([statement, NO_RIGHT]);
      }
    }
  });

  it("can't switch the checks off, take another role or add its own code", async () => {
    for (const statement of [
      "set session_replication_role = replica",
      "set role conticx_owner",
      "alter table conticx.line disable trigger all",
      "drop trigger line_no_change on conticx.line",
      "create table conticx.mine (id int)",
      "create function conticx.mine() returns int language sql as 'select 1'",
    ]) {
      expect([statement, await refusal(app.unsafe(statement))]).toEqual([statement, NO_RIGHT]);
    }
  });

  it("can call only the functions meant for it", async () => {
    const callable = await app`
      select p.proname as name from pg_proc p join pg_namespace n on n.oid = p.pronamespace
       where n.nspname = 'conticx' and has_function_privilege(p.oid, 'execute') order by 1`;
    expect(callable.map((f) => f.name)).toEqual([
      "book_payment",
      "book_refund",
      "book_refund_failure",
      "claim_installation",
      "close_payment_order",
      "next_payment_try",
      "note_refund_id",
      "open_payment_order",
      "refund_amount",
      "refund_left",
      "refuse_refund",
      "request_refund",
      "save_check",
      "save_payment_id",
    ]);
  });

  it("can't write an entry or a correction itself", async () => {
    const before = await books();
    const write = app`select conticx.write_entry('sale', ${newId("txn")}, ${AT}::timestamptz, ${sale.order}::uuid,
      ${newId("pi")}, null, 'sales', 100::bigint, 0::bigint, 100::bigint, 'usd')`;
    expect(await refusal(write)).toBe(NO_RIGHT);
    const correct = app`select conticx.correct_entry(${saleEntry}::bigint, '{"sales": 5, "stripe_balance": -5}'::jsonb, 'x')`;
    expect(await refusal(correct)).toBe(NO_RIGHT);
    expect(await books()).toEqual(before);
  });
});

describe.each(LOGINS)("one Stripe number means one thing, for %s", (_, sql) => {
  it("takes the same movement again without a second entry, five times at once as well", async () => {
    const before = await books();
    expect(await bookPayment(sql(), sale)).toBe("sale");
    await Promise.all(Array.from({ length: 5 }, () => bookPayment(sql(), sale)));
    expect(await books()).toEqual(before);
  });

  it("books a new movement once when five calls bring it together", async () => {
    const order = makeOrder();
    await openPaymentOrder(order);
    const m = { ...sale, order: order.id, payment: newId("pi"), txn: newId("txn"), amount: 11000, fee: 349, net: 10651 };
    await savePaymentId(order.id, m.payment);
    expect(await Promise.all(Array.from({ length: 5 }, () => bookPayment(sql(), m)))).toEqual(Array(5).fill("sale"));
    expect(await adminDb()`select 1 from conticx.entry where stripe_txn_id = ${m.txn}`).toHaveLength(1);
  });

  it.each<[string, string, (m: Movement) => Movement]>([
    ["another amount", TWICE, (m) => ({ ...m, amount: 22100, net: 21432 })],
    ["another fee", TWICE, (m) => ({ ...m, fee: 700, net: 21300 })],
    ["another order", TWICE, (m) => ({ ...m, order: randomUUID() })],
    ["another payment", TWICE, (m) => ({ ...m, payment: newId("pi") })],
    ["the same payment under a second number", TWICE, (m) => ({ ...m, txn: newId("txn") })],
    ["another currency", RULE, (m) => ({ ...m, currency: "eur" })],
    ["a new movement that isn't in dollars", RULE, (m) => ({ ...m, txn: newId("txn"), payment: newId("pi"), currency: "eur" })],
    ["a net that isn't amount minus fee", RULE, (m) => ({ ...m, txn: newId("txn"), payment: newId("pi"), net: m.net + 1 })],
    ["no money at all", RULE, (m) => ({ ...m, txn: newId("txn"), payment: newId("pi"), amount: 0, fee: 0, net: 0 })],
  ])("refuses %s", async (_name, code, change) => {
    const before = await books();
    expect(await refusal(bookPayment(sql(), change(sale)))).toBe(code);
    expect(await books()).toEqual(before);
  });

  it("refuses a sale's number for a refund, and a refund's number for another refund", async () => {
    const gone = { ...sale, amount: -11000, fee: 0, net: -11000 };
    expect(await refusal(bookRefund(sql(), gone, newId("re")))).toBe(TWICE);

    const refund = { ...gone, txn: newId("txn") };
    const refundId = newId("re");
    await bookRefund(sql(), refund, refundId);
    const before = await books();
    await bookRefund(sql(), refund, refundId);
    expect(await refusal(bookRefund(sql(), refund, newId("re")))).toBe(TWICE);
    expect(await refusal(bookRefund(sql(), { ...refund, amount: -5000, net: -5000 }, refundId))).toBe(TWICE);
    expect(await books()).toEqual(before);
  });

  it("refuses a refund before its payment, and one that brings money in", async () => {
    const early = { ...sale, payment: newId("pi"), txn: newId("txn"), amount: -11000, fee: 0, net: -11000 };
    expect(await refusal(bookRefund(sql(), early, newId("re")))).toBe(CLOSED);
    // The payment is booked, but for another order.
    const elsewhere = { ...sale, order: randomUUID(), txn: newId("txn"), amount: -11000, fee: 0, net: -11000 };
    expect(await refusal(bookRefund(sql(), elsewhere, newId("re")))).toBe(CLOSED);
    const wrongWay = { ...sale, txn: newId("txn"), amount: 11000, fee: 0, net: 11000 };
    expect(await refusal(bookRefund(sql(), wrongWay, newId("re")))).toBe(RULE);
  });
});

describe("one field at a time, straight at the function that writes", () => {
  const write = (change: Record<string, unknown>) => {
    const a = { kind: "sale", txn: sale.txn, order: sale.order, payment: sale.payment, refund: null, account: "sales",
      amount: 22000, fee: 668, net: 21332, ...change } as Record<string, string | number | null>;
    return adminDb()`select conticx.write_entry(${a.kind}::text, ${a.txn}::text, ${AT}::timestamptz, ${a.order}::uuid,
      ${a.payment}::text, ${a.refund}::text, ${a.account}::text, ${a.amount}::bigint, ${a.fee}::bigint, ${a.net}::bigint,
      'usd') as written`;
  };

  it("finds the same entry again, and refuses each other detail", async () => {
    expect((await write({}))[0].written).toBe(false);
    const changes: Record<string, unknown>[] = [
      { kind: "unmatched_payment" },
      { order: randomUUID() },
      { payment: newId("pi") },
      { refund: newId("re") },
      { account: "owed_to_buyers" },
      { amount: 22001, net: 21333 },
      { fee: 669, net: 21331 },
    ];
    for (const change of changes) expect([change, await refusal(write(change))]).toEqual([change, TWICE]);
  });
});

describe("tickets and money of an order", () => {
  it("never takes a returned ticket back, not even for the owner", async () => {
    const back = (n: number) => (sql: Sql) =>
      sql`update conticx.payment_order set returned_tickets = ${n} where order_id = ${sale.order}`;
    await back(1)(adminDb());
    expect(await refusal(back(0)(adminDb()))).toBe(CLOSED);
    expect(await refusal(back(0)(app))).toBe(NO_RIGHT);
    expect(await adminDb()`select returned_tickets from conticx.payment_order`).toEqual([{ returned_tickets: 1 }]);
  });

  it.each([
    ["more money than was paid", "refund_cents = 22001"],
    ["more tickets than were bought", "refund_tickets = 3"],
    ["more returned tickets than were bought", "returned_tickets = 3"],
    ["less than nothing", "refund_cents = -1"],
  ])("can't have %s set aside for refunds", async (_, set) => {
    expect(await refusal(adminDb().unsafe(`update conticx.payment_order set ${set}`))).toBe(RULE);
    expect(await refusal(app.unsafe(`update conticx.payment_order set ${set}`))).toBe(NO_RIGHT);
  });

  it("gives out no more than was paid when ten requests come at once", async () => {
    const asked = await Promise.all(Array.from({ length: 10 }, () => askRefund(app, sale.order, owner, 1)));
    expect(asked.filter((a) => a.result === "ok").map((a) => a.cents)).toEqual([11000, 11000]);
    expect(asked.filter((a) => a.result === "too_many")).toHaveLength(8);
    expect(await adminDb()`select refund_tickets, refund_cents::int as cents from conticx.payment_order`).toEqual([
      { refund_tickets: 2, cents: 22000 },
    ]);
  });

  it("lowers what is left by money that went back without a request, and keeps open requests out of it", async () => {
    const left = async (sql: Sql) => [...(await sql`select cents::int, tickets from conticx.refund_left(${sale.order}::uuid)`)];
    expect(await left(app)).toEqual([{ cents: 22000, tickets: 2 }]);
    await bookRefund(app, { ...sale, txn: newId("txn"), amount: -5000, fee: 0, net: -5000 }, newId("re"));
    expect(await left(app)).toEqual([{ cents: 17000, tickets: 2 }]);
    expect(await askRefund(app, sale.order, owner, 1, 11000)).toEqual({ result: "amount_changed", cents: 8500 });
    expect(await askRefund(app, sale.order, owner, 1, 8500)).toEqual({ result: "ok", cents: 8500 });
    expect(await left(app)).toEqual([{ cents: 8500, tickets: 1 }]);
    // More goes back from outside than was left for the open request's neighbour.
    await bookRefund(app, { ...sale, txn: newId("txn"), amount: -10000, fee: 0, net: -10000 }, newId("re"));
    expect(await left(app)).toEqual([{ cents: 0, tickets: 1 }]);
    expect((await askRefund(app, sale.order, owner, 1)).result).toBe("too_many");
  });

  it("voids all tickets for the whole price, but none for a refund that had already failed", async () => {
    const all = () => ({ ...sale, txn: newId("txn"), amount: -22000, fee: 0, net: -22000 });
    const failed = newId("re");
    expect(await bookRefund(app, all(), failed, true)).toBe(0);
    await app`select conticx.book_refund_failure(${sale.order}::uuid, ${sale.payment}, ${failed}, ${newId("txn")},
      ${AT}::timestamptz, 22000, 0, 22000, 'usd')`;
    expect(await accountTotals()).toMatchObject({ refunds: 0 });
    expect(await bookRefund(app, all(), newId("re"), false)).toBe(2);
  });

  it("neither offers nor takes a refund of no cents", async () => {
    await bookRefund(app, { ...sale, txn: newId("txn"), amount: -21999, fee: 0, net: -21999 }, newId("re"));
    expect((await askRefund(app, sale.order, owner, 1)).result).toBe("too_many");
    expect((await askRefund(app, sale.order, owner, 1, 0)).result).toBe("too_many");
    expect(await askRefund(app, sale.order, owner, 2, 1)).toEqual({ result: "ok", cents: 1 });
  });

  it("answers a stranger as if the order weren't there", async () => {
    const stranger = randomBytes(32).toString("hex");
    expect((await askRefund(app, sale.order, stranger, 1)).result).toBe("not_found");
    expect((await askRefund(app, randomUUID(), owner, 1)).result).toBe("not_found");
  });

  it.each([0, -1, 3])("refuses %i tickets", async (tickets) => {
    expect((await askRefund(app, sale.order, owner, tickets)).result).toBe("too_many");
    expect(await adminDb()`select 1 from conticx.refund_request`).toHaveLength(0);
  });

  it("writes nothing when the confirmed amount is another one; no amount means no check", async () => {
    for (const cents of [10999, 11001, 0, 22000]) {
      expect(await askRefund(app, sale.order, owner, 1, cents)).toEqual({ result: "amount_changed", cents: 11000 });
    }
    expect(await adminDb()`select 1 from conticx.refund_request`).toHaveLength(0);
    expect(await adminDb()`select refund_tickets, refund_cents::int as cents from conticx.payment_order`).toEqual([
      { refund_tickets: 0, cents: 0 },
    ]);
    expect((await askRefund(app, sale.order, owner, 1, 11000)).result).toBe("ok");
    expect((await askRefund(app, sale.order, owner, 1, null)).result).toBe("ok");
  });

  it("frees a refused request once, and never a finished one", async () => {
    const id = randomUUID();
    await app`select conticx.request_refund(${id}::uuid, ${sale.order}::uuid, ${owner}, 1, null)`;
    const refuse = async () => (await app`select conticx.refuse_refund(${id}::uuid, 'no') as yes`)[0].yes;
    expect((await Promise.all([refuse(), refuse(), refuse()])).filter(Boolean)).toHaveLength(1);
    expect(await adminDb()`select refund_tickets, refund_cents::int as cents from conticx.payment_order`).toEqual([
      { refund_tickets: 0, cents: 0 },
    ]);
  });
});

describe("a correction", () => {
  const correct = (sql: Sql, id: string, difference: Record<string, number>) =>
    sql`select conticx.correct_entry(${id}::bigint, ${JSON.stringify(difference)}::text::jsonb, 'fee was read wrongly')::text as id`;

  it("adds the difference once, keeps both entries, and the totals are right", async () => {
    // The fee was really $6.58, ten cents less.
    const fix = { stripe_fees: -10, stripe_balance: 10 };
    const [{ id }] = await correct(adminDb(), saleEntry, fix);
    expect(await accountTotals()).toEqual({
      stripe_balance: 21342, stripe_fees: 658, sales: -22000, refunds: 0, owed_to_buyers: 0,
    });
    expect(await refusal(correct(adminDb(), saleEntry, fix))).toBe(TWICE);
    const rows = await adminDb()`select id::text, kind, corrects::text, stripe_txn_id as txn, note from conticx.entry order by id`;
    expect([...rows]).toEqual([
      { id: saleEntry, kind: "sale", corrects: null, txn: sale.txn, note: null },
      { id, kind: "correction", corrects: saleEntry, txn: sale.txn, note: "fee was read wrongly" },
    ]);
    const [statement] = await adminDb()`
      select paid_cents::int as paid, fee_cents::int as fee, balance_cents::int as balance, valid_tickets as valid
        from conticx.order_statement where order_id = ${sale.order}`;
    expect(statement).toEqual({ paid: 22000, fee: 658, balance: 21342, valid: 2 });
  });

  it.each<[string, Record<string, number>]>([
    ["doesn't add up", { stripe_fees: -10, stripe_balance: 11 }],
    ["has one side only", { stripe_fees: -10 }],
    ["is empty", {}],
  ])("is refused when it %s, and can still be made afterwards", async (_, difference) => {
    const before = await books();
    expect(await refusal(correct(adminDb(), saleEntry, difference))).toBe(RULE);
    expect(await books()).toEqual(before);
    expect(await refusal(correct(adminDb(), saleEntry, { stripe_fees: -10, stripe_balance: 10 }))).toBe("accepted");
  });

  it("counts together with its entry: Stripe's numbers are accepted again, any others still refused", async () => {
    await correct(adminDb(), saleEntry, { stripe_fees: -10, stripe_balance: 10 });
    const before = await books();
    const right = { ...sale, fee: 658, net: 21342 };
    expect(await bookPayment(app, right)).toBe("sale");
    // What the entry said before, a third fee, another amount.
    for (const other of [sale, { ...sale, fee: 648, net: 21352 }, { ...right, amount: 22010, net: 21352 }]) {
      expect(await refusal(bookPayment(app, other))).toBe(TWICE);
    }
    for (const change of [{ order: randomUUID() }, { payment: newId("pi") }]) {
      expect(await refusal(bookPayment(app, { ...right, ...change }))).toBe(TWICE);
    }
    expect(await books()).toEqual(before);
  });

  it("that was wrong itself is still an error, until it is corrected too", async () => {
    const [{ id }] = await correct(adminDb(), saleEntry, { stripe_fees: -100, stripe_balance: 100 });
    const right = { ...sale, fee: 658, net: 21342 };
    expect(await refusal(bookPayment(app, right))).toBe(TWICE);
    await correct(adminDb(), id, { stripe_fees: 90, stripe_balance: -90 });
    expect(await bookPayment(app, right)).toBe("sale");
    expect(await accountTotals()).toMatchObject({ stripe_fees: 658, stripe_balance: 21342 });
  });

  it("of one entry doesn't excuse another one's numbers", async () => {
    const refund = { ...sale, txn: newId("txn"), amount: -11000, fee: 0, net: -11000 };
    const refundId = newId("re");
    await bookRefund(app, refund, refundId);
    await correct(adminDb(), saleEntry, { stripe_fees: -10, stripe_balance: 10 });
    await bookRefund(app, refund, refundId);
    expect(await refusal(bookRefund(app, { ...refund, amount: -10990, net: -10990 }, refundId))).toBe(TWICE);
  });

  it("needs an entry to correct", async () => {
    expect(await refusal(correct(adminDb(), "999999", { sales: 5, stripe_balance: -5 }))).toBe("P0002");
  });
});
