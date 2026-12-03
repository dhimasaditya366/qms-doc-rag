import { Suspense } from "react";
import { connection } from "next/server";
import { db } from "@/lib/db";

export const metadata = { title: "Documents — QMS Doc RAG" };

export default function DocumentsPage() {
  return (
    <div className="space-y-6">
      <section className="space-y-1">
        <h1 className="text-2xl font-semibold tracking-tight">Documents</h1>
        <p className="text-sm text-stone-600">
          The knowledge base: fictional documents of a made-up company, written for this demo. Each is split into
          section-sized chunks and embedded into pgvector.
        </p>
      </section>
      <Suspense fallback={<p className="text-sm text-stone-500">Loading…</p>}>
        <DocumentList />
      </Suspense>
    </div>
  );
}

async function DocumentList() {
  await connection();
  const { rows } = await db().query(`
    select d.doc_code, d.title, d.content, count(c.id)::int as chunks
      from rag.documents d left join rag.chunks c on c.document_id = d.id
     group by d.id order by d.doc_code`);
  if (!rows.length) return <p className="text-sm text-stone-500">No documents ingested yet — run <code>npm run ingest</code>.</p>;
  return (
    <ul className="space-y-2">
      {rows.map((d) => (
        <li key={d.doc_code}>
          <details className="rounded-lg border border-stone-200 bg-white text-sm">
            <summary className="flex cursor-pointer items-center gap-3 px-3 py-2">
              <span className="font-mono text-xs font-medium">{d.doc_code}</span>
              <span>{d.title}</span>
              <span className="ml-auto text-xs text-stone-500">{d.chunks} chunks</span>
            </summary>
            <pre className="whitespace-pre-wrap border-t border-stone-100 px-3 py-2 font-sans text-xs leading-5 text-stone-700">{d.content}</pre>
          </details>
        </li>
      ))}
    </ul>
  );
}
