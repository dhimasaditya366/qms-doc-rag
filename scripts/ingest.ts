/**
 * Ingest: data/documents/*.md → chunks → embeddings → rag.documents / rag.chunks.
 * Idempotent: re-running replaces each document's chunks and removes documents
 * whose file was deleted.  Usage: npm run ingest
 */
import "dotenv/config";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { chunkDoc, parseDoc } from "../src/lib/chunk";
import { embed, embedModel, embedDims } from "../src/lib/ai";
import { db, toVector } from "../src/lib/db";
import { embedCostUsd } from "../src/lib/pricing";

const DIR = join(process.cwd(), "data", "documents");
const MAX_TOKENS = Number(process.env.CHUNK_MAX_TOKENS || 350);

async function main() {
  const files = readdirSync(DIR).filter((f) => f.endsWith(".md")).sort();
  const docs = files.map((file) => {
    const parsed = parseDoc(readFileSync(join(DIR, file), "utf8"));
    return { slug: file.replace(/\.md$/, ""), ...parsed, chunks: chunkDoc(parsed, MAX_TOKENS) };
  });

  const allChunks = docs.flatMap((d) => d.chunks);
  console.log(`${docs.length} documents → ${allChunks.length} chunks (max ${MAX_TOKENS} tokens, avg ${Math.round(allChunks.reduce((n, c) => n + c.tokens, 0) / allChunks.length)})`);
  console.log(`embedding with ${embedModel()} (${embedDims()} dims)…`);
  const t0 = Date.now();
  const { vectors, tokens } = await embed(allChunks.map((c) => c.content));
  console.log(`embedded in ${Date.now() - t0} ms, ~${tokens} tokens, est. $${embedCostUsd(tokens).toFixed(6)}`);

  const pool = db();
  let v = 0;
  for (const doc of docs) {
    const { rows } = await pool.query(
      `insert into rag.documents (slug, doc_code, title, content) values ($1,$2,$3,$4)
       on conflict (slug) do update set doc_code = excluded.doc_code, title = excluded.title, content = excluded.content
       returning id`,
      [doc.slug, doc.code, doc.title, doc.body]
    );
    const docId = rows[0].id;
    await pool.query(`delete from rag.chunks where document_id = $1`, [docId]);

    const values: unknown[] = [];
    const tuples = doc.chunks.map((c) => {
      const p = values.length;
      values.push(docId, c.index, c.heading, c.content, c.tokens, toVector(vectors[v++]));
      return `($${p + 1},$${p + 2},$${p + 3},$${p + 4},$${p + 5},$${p + 6}::rag.vector)`;
    });
    await pool.query(
      `insert into rag.chunks (document_id, chunk_index, heading, content, token_count, embedding) values ${tuples.join(",")}`,
      values
    );
    console.log(`  ${doc.code.padEnd(11)} ${String(doc.chunks.length).padStart(2)} chunks  ${doc.title}`);
  }

  const removed = await pool.query(`delete from rag.documents where slug <> all($1::text[]) returning slug`, [docs.map((d) => d.slug)]);
  if (removed.rowCount) console.log(`removed ${removed.rowCount} stale documents`);
  await pool.end();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
