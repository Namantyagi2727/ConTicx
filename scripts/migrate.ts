// Applies the SQL files in db/ in order, each once, each in one transaction.
//
//   DATABASE_ADMIN_URL=postgres://... npx tsx scripts/migrate.ts
//
// Runs as the database owner, not as the app: the app's own login
// (DATABASE_URL) may not change tables. Reads no .env file.

import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import postgres from "postgres";

const DB_DIR = join(__dirname, "..", "db");

export async function migrate(adminUrl: string): Promise<string[]> {
  const sql = postgres(adminUrl, { max: 1, prepare: false, onnotice: () => {} });
  const applied: string[] = [];
  try {
    await sql`create table if not exists public.conticx_migration (
      name text primary key, applied_at timestamptz not null default now())`;
    const files = (await readdir(DB_DIR)).filter((f) => /^\d{3}_.+\.sql$/.test(f)).sort();
    for (const name of files) {
      const text = await readFile(join(DB_DIR, name), "utf8");
      await sql.begin(async (tx) => {
        // One migration run at a time; the lock ends with the transaction.
        await tx`lock table public.conticx_migration in exclusive mode`;
        const done = await tx`select 1 from public.conticx_migration where name = ${name}`;
        if (done.length > 0) return;
        await tx.unsafe(text);
        await tx`insert into public.conticx_migration (name) values (${name})`;
        applied.push(name);
      });
    }
  } finally {
    await sql.end({ timeout: 5 });
  }
  return applied;
}

if (process.argv[1]?.endsWith("migrate.ts")) {
  const url = process.env.DATABASE_ADMIN_URL;
  if (!url) {
    console.error("Set DATABASE_ADMIN_URL to the database owner's connection string.");
    process.exit(1);
  }
  migrate(url).then(
    (names) => console.log(names.length ? `Applied: ${names.join(", ")}` : "Nothing to apply."),
    (err) => {
      // Never print the connection string.
      console.error(`Migration failed: ${err instanceof Error ? err.message : "error"}`);
      process.exit(1);
    }
  );
}
