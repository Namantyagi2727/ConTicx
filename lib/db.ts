// The Postgres connection. Created on first use, so pages that need no
// database (and the build) never open one.
//
// Safe behind a connection pooler that hands out a connection per
// transaction: prepared statements are off, and no code may rely on anything
// that outlives a transaction (session locks, SET, LISTEN, temporary tables).

import postgres from "postgres";

let client: postgres.Sql | null = null;

export function db(): postgres.Sql {
  if (client) return client;
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is not set");
  client = postgres(url, {
    max: 5,
    prepare: false,
    idle_timeout: 20,
    connect_timeout: 5,
    query_timeout: 10,
    onnotice: () => {},
  });
  return client;
}

// Closes the connections. For scripts and tests.
export async function closeDb(): Promise<void> {
  const open = client;
  client = null;
  await open?.end({ timeout: 5 });
}
