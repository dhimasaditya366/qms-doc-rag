import pg from "pg";

// One pool per server instance. On Vercel, DATABASE_URL points at the Supabase
// transaction pooler (port 6543), so a small pool per lambda is enough.
const globalForPg = globalThis as unknown as { ragPool?: pg.Pool };

export function db(): pg.Pool {
  if (!globalForPg.ragPool) {
    const connectionString = process.env.DATABASE_URL;
    if (!connectionString) throw new Error("DATABASE_URL is not set");
    globalForPg.ragPool = new pg.Pool({
      connectionString,
      ssl: { rejectUnauthorized: false },
      max: 3,
      idleTimeoutMillis: 10_000,
    });
  }
  return globalForPg.ragPool;
}

/** pgvector literal: '[0.1,0.2,...]' */
export const toVector = (v: number[]) => `[${v.join(",")}]`;
