/**
 * One-off, idempotent database setup. Run with an ADMIN connection string
 * (only this script ever sees it; the app itself never does):
 *
 *   node scripts/setup-db.mjs <path-to-admin.env>
 *
 * The admin .env must contain DATABASE_URL for a role that can CREATE SCHEMA /
 * CREATE ROLE (e.g. the Supabase `postgres` role, via the pooler).
 *
 * What it does — and nothing outside schema `rag`:
 *   1. creates schema `rag` and installs pgvector INTO `rag`
 *   2. creates the tables used by the app
 *   3. creates a login role `rag_app` that can only use schema `rag`
 *   4. writes the rag_app connection strings to ./.env (gitignored)
 *
 * Statements are sent one at a time (no interactive transaction): the Supabase
 * pooler is unfriendly to long-lived transactions and `prisma db push`.
 */
import pg from "pg";
import { config } from "dotenv";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";

const adminEnvPath = process.argv[2];
if (!adminEnvPath) {
  console.error("usage: node scripts/setup-db.mjs <path-to-admin.env>");
  process.exit(1);
}
const admin = config({ path: adminEnvPath, processEnv: {}, quiet: true }).parsed ?? {};
if (!admin.DATABASE_URL) throw new Error("DATABASE_URL missing in admin env file");

const ROLE = "rag_app";
const EMBED_DIMS = Number(process.env.EMBED_DIMS || 768);

// Reuse the password already in ./.env so re-runs don't break a working setup.
const localEnvPath = new URL("../.env", import.meta.url);
const localEnv = existsSync(localEnvPath) ? readFileSync(localEnvPath, "utf8") : "";
const existing = localEnv.match(/^DATABASE_URL="?postgres(?:ql)?:\/\/[^:]+:([^@]+)@/m)?.[1];
const password = existing ? decodeURIComponent(existing) : randomBytes(24).toString("hex");
if (!/^[0-9a-f]+$/.test(password)) throw new Error("unexpected password format in ./.env");

const adminUrl = new URL(admin.DATABASE_URL);
adminUrl.search = "";
const projectRef = decodeURIComponent(adminUrl.username).split(".")[1]; // postgres.<ref> on the Supabase pooler
const client = new pg.Client({ connectionString: adminUrl.toString(), ssl: { rejectUnauthorized: false } });

const statements = [
  `create schema if not exists rag`,
  `create extension if not exists vector schema rag`,

  `create table if not exists rag.documents (
     id          serial primary key,
     slug        text not null unique,
     doc_code    text not null,
     title       text not null,
     content     text not null,
     created_at  timestamptz not null default now()
   )`,
  `create table if not exists rag.chunks (
     id           bigserial primary key,
     document_id  int not null references rag.documents(id) on delete cascade,
     chunk_index  int not null,
     heading      text not null,
     content      text not null,
     token_count  int not null,
     embedding    rag.vector(${EMBED_DIMS}) not null,
     unique (document_id, chunk_index)
   )`,
  `create index if not exists chunks_embedding_hnsw on rag.chunks using hnsw (embedding rag.vector_cosine_ops)`,

  `create table if not exists rag.request_logs (
     id                 bigserial primary key,
     created_at         timestamptz not null default now(),
     source             text not null default 'web',       -- web | eval
     ip_hash            text,
     question           text not null,
     status             text not null,                     -- answered | not_found | rate_limited | error
     model              text,
     embed_model        text,
     prompt_tokens      int not null default 0,
     completion_tokens  int not null default 0,
     embed_tokens       int not null default 0,
     cost_usd           numeric(12,8) not null default 0,
     latency_ms         int,
     retrieval_ms       int,
     generation_ms      int,
     top_similarity     real,
     chunk_ids          bigint[] not null default '{}',
     error              text
   )`,
  `alter table rag.request_logs add column if not exists model_attempts text[] not null default '{}'`, // e.g. {gemini-3.8-flash:503, gemini-3.7-flash:ok}
  `create index if not exists request_logs_ip_time on rag.request_logs (ip_hash, created_at)`,
  `create index if not exists request_logs_time on rag.request_logs (created_at)`,

  // Dedicated, least-privilege login role.
  `do $$ begin
     if not exists (select from pg_roles where rolname = '${ROLE}') then
       create role ${ROLE} login noinherit nocreatedb nocreaterole noreplication connection limit 10;
     end if;
   end $$`,
  `alter role ${ROLE} password '${password}'`,
  `alter role ${ROLE} set search_path = rag`,
  `alter role ${ROLE} set statement_timeout = '15s'`,
  `grant usage on schema rag to ${ROLE}`,
  `grant select, insert, update, delete on all tables in schema rag to ${ROLE}`,
  `grant usage, select on all sequences in schema rag to ${ROLE}`,
];

await client.connect();
try {
  for (const sql of statements) {
    await client.query(sql);
    console.log("ok:", sql.replace(/password '[^']+'/, "password '***'").split("\n")[0].slice(0, 90));
  }

  // Verify isolation: rag_app must not be able to read/write any table outside `rag`.
  const { rows: leaks } = await client.query(
    `select n.nspname, c.relname
       from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where c.relkind in ('r','v','m','p','f')
        and n.nspname not in ('rag','pg_catalog','information_schema')
        and (has_schema_privilege($1, n.oid, 'USAGE') and (
             has_table_privilege($1, c.oid, 'SELECT') or has_table_privilege($1, c.oid, 'INSERT')
          or has_table_privilege($1, c.oid, 'UPDATE') or has_table_privilege($1, c.oid, 'DELETE')))`,
    [ROLE]
  );
  const { rows: createable } = await client.query(
    `select nspname from pg_namespace where has_schema_privilege($1, oid, 'CREATE')`,
    [ROLE]
  );
  const { rows: members } = await client.query(
    `select b.rolname from pg_auth_members m join pg_roles r on r.oid = m.member join pg_roles b on b.oid = m.roleid where r.rolname = $1`,
    [ROLE]
  );
  // SECURITY DEFINER functions run with their owner's rights, so list any rag_app could call.
  const { rows: definers } = await client.query(
    `select n.nspname || '.' || p.proname as fn
       from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where p.prosecdef and n.nspname not in ('rag','pg_catalog','information_schema')
        and has_schema_privilege($1, n.oid, 'USAGE') and has_function_privilege($1, p.oid, 'EXECUTE')`,
    [ROLE]
  );
  console.log("SECURITY DEFINER functions outside rag callable by", ROLE + ":", definers.length ? definers.map((r) => r.fn) : "none");
  console.log("tables outside rag reachable by", ROLE + ":", leaks.length ? leaks : "none");
  console.log("schemas where", ROLE, "can CREATE:", createable.length ? createable.map((r) => r.nspname) : "none");
  console.log("role memberships:", members.length ? members.map((r) => r.rolname) : "none");
  if (leaks.length || createable.length || members.length) throw new Error("isolation check FAILED");
} finally {
  await client.end();
}

// Write the app's own connection strings (rag_app only) to ./.env.
const host = adminUrl.hostname;
const user = projectRef ? `${ROLE}.${projectRef}` : ROLE;
const txUrl = `postgresql://${user}:${password}@${host}:6543/postgres`; // transaction pooler: serverless app
const sessionUrl = `postgresql://${user}:${password}@${host}:5432/postgres`; // session pooler: scripts
const setLine = (text, key, value) => {
  const line = `${key}="${value}"`;
  const re = new RegExp(`^${key}=.*$`, "m");
  return re.test(text) ? text.replace(re, line) : (text.trimEnd() + "\n" + line + "\n").replace(/^\n/, "");
};
let out = localEnv;
out = setLine(out, "DATABASE_URL", txUrl);
out = setLine(out, "DATABASE_URL_SESSION", sessionUrl);
writeFileSync(localEnvPath, out);
console.log("wrote DATABASE_URL / DATABASE_URL_SESSION for", ROLE, "to .env");
