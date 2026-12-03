import { Suspense } from "react";
import { connection } from "next/server";
import { db } from "@/lib/db";
import { DAILY_CAP, PER_IP_PER_HOUR } from "@/lib/ratelimit";
import { SIM_THRESHOLD } from "@/lib/rag";

export const metadata = { title: "Stats — QMS Doc RAG" };

export default function StatsPage() {
  return (
    <div className="space-y-6">
      <section className="space-y-1">
        <h1 className="text-2xl font-semibold tracking-tight">Stats</h1>
        <p className="text-sm text-stone-600">
          Every request is logged to <code className="font-mono">rag.request_logs</code>: tokens, estimated cost, latency,
          model and retrieved chunk ids. Question text is logged but never shown here. Costs are estimates at paid-tier list
          prices; the demo itself runs on a free tier.
        </p>
      </section>
      <Suspense fallback={<p className="text-sm text-stone-500">Loading…</p>}>
        <Stats />
      </Suspense>
    </div>
  );
}

async function Stats() {
  await connection(); // always render per request
  const pool = db();
  const [summary, models, recent] = await Promise.all([
    pool.query(`
      select source,
             count(*)::int as total,
             count(*) filter (where created_at > now() - interval '24 hours')::int as last_24h,
             count(*) filter (where status = 'answered')::int as answered,
             count(*) filter (where status = 'not_found')::int as not_found,
             count(*) filter (where status = 'error')::int as errors,
             percentile_cont(0.5) within group (order by latency_ms) filter (where status = 'answered') as p50,
             percentile_cont(0.95) within group (order by latency_ms) filter (where status = 'answered') as p95,
             avg(prompt_tokens) filter (where status = 'answered') as avg_in,
             avg(completion_tokens) filter (where status = 'answered') as avg_out,
             coalesce(sum(cost_usd), 0) as cost,
             avg(cost_usd) filter (where status = 'answered') as avg_cost,
             count(*) filter (where cardinality(model_attempts) > 1)::int as fell_back,
             count(*) filter (where cardinality(model_attempts) > 0)::int as llm_calls
        from rag.request_logs group by source order by source desc`),
    pool.query(`
      select coalesce(model, '(no LLM call)') as model, count(*)::int as n, avg(generation_ms)::int as avg_gen_ms
        from rag.request_logs group by 1 order by n desc`),
    pool.query(`
      select created_at, source, status, model, latency_ms, prompt_tokens, completion_tokens, cost_usd, top_similarity, chunk_ids, model_attempts
        from rag.request_logs order by created_at desc limit 25`),
  ]);

  return (
    <div className="space-y-8">
      <p className="text-xs text-stone-500">
        Limits: {PER_IP_PER_HOUR} questions / hour / IP, {DAILY_CAP} questions / day in total. Similarity threshold: {SIM_THRESHOLD}.
      </p>

      {summary.rows.length === 0 && <p className="text-sm text-stone-500">No requests yet.</p>}
      {summary.rows.map((s) => (
        <section key={s.source} className="space-y-2">
          <h2 className="text-sm font-semibold uppercase tracking-wide text-stone-500">{s.source === "web" ? "Live traffic" : "Eval runs"}</h2>
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <Tile label="Requests" value={s.total} sub={`${s.last_24h} in last 24 h`} />
            <Tile label="Answered / not found / error" value={`${s.answered} / ${s.not_found} / ${s.errors}`} />
            <Tile label="Latency p50 / p95" value={`${ms(s.p50)} / ${ms(s.p95)}`} sub="answered requests" />
            <Tile label="Avg tokens in → out" value={`${int(s.avg_in)} → ${int(s.avg_out)}`} />
            <Tile label="Est. cost total" value={usd(s.cost)} />
            <Tile label="Est. cost / answer" value={usd(s.avg_cost)} />
            <Tile label="Needed a fallback model" value={`${s.fell_back} / ${s.llm_calls}`} sub="primary busy, rate-limited or timed out" />
          </div>
        </section>
      ))}

      <section className="space-y-2">
        <h2 className="text-sm font-semibold uppercase tracking-wide text-stone-500">Model usage (fallbacks)</h2>
        <table className="w-full text-left text-xs">
          <thead className="text-stone-500">
            <tr><th className="py-1">Model</th><th>Requests</th><th>Avg generation</th></tr>
          </thead>
          <tbody>
            {models.rows.map((m) => (
              <tr key={m.model} className="border-t border-stone-200">
                <td className="py-1 font-mono">{m.model}</td><td>{m.n}</td><td>{m.avg_gen_ms ? `${m.avg_gen_ms} ms` : "–"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>

      <section className="space-y-2">
        <h2 className="text-sm font-semibold uppercase tracking-wide text-stone-500">Recent requests</h2>
        <div className="overflow-x-auto">
          <table className="w-full whitespace-nowrap text-left font-mono text-[11px]">
            <thead className="text-stone-500">
              <tr><th className="py-1 pr-3">Time (UTC)</th><th className="pr-3">Src</th><th className="pr-3">Status</th><th className="pr-3">Model (attempts)</th><th className="pr-3">Latency</th><th className="pr-3">Tok in/out</th><th className="pr-3">Cost</th><th className="pr-3">Top sim</th><th>Chunk ids</th></tr>
            </thead>
            <tbody>
              {recent.rows.map((r, i) => (
                <tr key={i} className="border-t border-stone-200">
                  <td className="py-1 pr-3">{new Date(r.created_at).toISOString().slice(5, 19).replace("T", " ")}</td>
                  <td className="pr-3">{r.source}</td>
                  <td className="pr-3">{r.status}</td>
                  <td className="pr-3" title={(r.model_attempts as string[]).join(" → ")}>
                    {r.model ?? "–"}
                    {(r.model_attempts as string[]).length > 1 && (
                      <span className="text-amber-700"> ({(r.model_attempts as string[]).length - 1} failed: {(r.model_attempts as string[]).slice(0, -1).map((a) => a.split(":").pop()).join(",")})</span>
                    )}
                  </td>
                  <td className="pr-3">{r.latency_ms} ms</td>
                  <td className="pr-3">{r.prompt_tokens}/{r.completion_tokens}</td>
                  <td className="pr-3">{usd(r.cost_usd)}</td>
                  <td className="pr-3">{r.top_similarity === null ? "–" : Number(r.top_similarity).toFixed(2)}</td>
                  <td>{(r.chunk_ids as string[]).join(",")}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}

function Tile({ label, value, sub }: { label: string; value: string | number; sub?: string }) {
  return (
    <div className="rounded-lg border border-stone-200 bg-white p-3">
      <div className="text-[11px] text-stone-500">{label}</div>
      <div className="mt-1 text-lg font-semibold tabular-nums">{value}</div>
      {sub && <div className="text-[11px] text-stone-500">{sub}</div>}
    </div>
  );
}

const ms = (v: number | null) => (v === null ? "–" : `${(Number(v) / 1000).toFixed(1)} s`);
const int = (v: number | null) => (v === null ? "–" : Math.round(Number(v)).toLocaleString("en-US"));
const usd = (v: number | string | null) => (v === null ? "–" : `$${Number(v).toFixed(Number(v) < 0.01 ? 5 : 3)}`);
