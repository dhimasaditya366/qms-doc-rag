// Connects as the app role (from ./.env) and proves what it can and cannot do.
import pg from "pg";
import "dotenv/config";
for (const key of ["DATABASE_URL", "DATABASE_URL_SESSION"]) {
  const c = new pg.Client({ connectionString: process.env[key], ssl: { rejectUnauthorized: false } });
  await c.connect();
  const who = (await c.query("select current_user, current_setting('search_path') sp")).rows[0];
  console.log(key, "->", who.current_user, "search_path:", who.sp, "| rag.chunks rows:", (await c.query("select count(*) from rag.chunks")).rows[0].count);
  for (const sql of ["select 1 from public.\"User\" limit 1", "select count(*) from auth.users", "create table public.x(i int)", "create table rag.x(i int)"]) {
    try { await c.query(sql); console.log("  UNEXPECTED success:", sql); }
    catch (e) { console.log("  denied as expected:", sql.slice(0, 40), "->", e.message.slice(0, 60)); }
  }
  await c.end();
}
