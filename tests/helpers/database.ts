// The test database. adminDb() logs in as the owner: for setup, for emptying
// tables between tests, and for checks behind the app's back.

import postgres from "postgres";
import { migrate } from "../../scripts/migrate";
import { TEST_DATABASE_ADMIN_URL, TEST_DATABASE_URL } from "../setup/constants";

let admin: postgres.Sql | null = null;

export function adminDb(): postgres.Sql {
  admin ??= postgres(TEST_DATABASE_ADMIN_URL, { max: 4, prepare: false, onnotice: () => {} });
  return admin;
}

export async function closeAdminDb(): Promise<void> {
  await admin?.end({ timeout: 5 });
  admin = null;
}

// Applies the migrations and creates the app's login, once per database.
export async function prepareTestDatabase(): Promise<void> {
  await migrate(TEST_DATABASE_ADMIN_URL);
  const { username, password } = new URL(TEST_DATABASE_URL);
  const sql = adminDb();
  const known = await sql`select 1 from pg_roles where rolname = ${username}`;
  if (known.length === 0) {
    await sql.unsafe(`create role ${username} login password '${password}' in role conticx_app`);
  }
}

// The books refuse to be emptied. Only here, and only as superuser of a
// throwaway database, the refusing triggers are off for one transaction.
export async function emptyTestDatabase(): Promise<void> {
  await adminDb().begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    await tx`truncate conticx.check_finding, conticx.check_run, conticx.line, conticx.entry, conticx.refund_request, conticx.payment_order,
                      conticx.installation restart identity`;
  });
}
