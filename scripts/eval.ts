/**
 * Offline evaluation of the full pipeline (same code path as /api/ask).
 *
 *  - Retrieval hit-rate@k: did any of the top-k chunks come from the expected
 *    document section? Also MRR (how high the first correct chunk ranks).
 *  - Answer correctness: in-scope questions are graded by an LLM judge against
 *    a reference answer; out-of-scope questions are correct only if the app
 *    answers "not found".
 *  - Threshold calibration: best-chunk similarity for in-scope vs out-of-scope.
 *
 * Usage: npm run eval            (writes eval/results.json and eval/results.md)
 */
import "dotenv/config";
import { readFileSync, writeFileSync } from "node:fs";
import { answerQuestion, SIM_THRESHOLD, TOP_K, type AnswerResult } from "../src/lib/rag";
import { chatComplete } from "../src/lib/ai";
import { db } from "../src/lib/db";

type Item = { id: string; question: string; expected: string; sources: { code: string; heading: string }[] };
type Row = {
  id: string;
  inScope: boolean;
  status: AnswerResult["status"];
  hitRank: number | null; // 1-based rank of first relevant chunk, null if none in top-k
  topSim: number | null;
  correct: boolean;
  judgeReason: string;
  answer: string;
  model: string | null;
  modelAttempts: string[];
  latencyMs: number;
  tokensIn: number;
  tokensOut: number;
  costUsd: number;
};

// Free tiers allow ~15 requests/min per model and each item costs up to 2 calls (answer + judge).
const DELAY_MS = Number(process.env.EVAL_DELAY_MS || 4000);
// A different model grades the answers: it does not use the answer model's quota and is less likely to favour its own wording.
const JUDGE_MODELS = (process.env.JUDGE_MODELS || "gemini-3.1-flash-lite,gemini-flash-lite-latest").split(",").map((m) => m.trim()).filter(Boolean);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function judge(question: string, expected: string, answer: string): Promise<{ correct: boolean; reason: string }> {
  const { text } = await chatComplete(
    [
      {
        role: "system",
        content:
          'You grade answers from a document Q&A system. Compare the ANSWER with the REFERENCE. The answer is correct if it contains the key facts of the reference (numbers, periods, roles) and does not contradict it; extra correct detail and citation markers like [1] are fine; wording may differ. Missing a secondary detail that the reference puts in parentheses or after a semicolon is still correct. Reply with JSON only: {"correct": true|false, "reason": "<one short sentence>"}',
      },
      { role: "user", content: `QUESTION: ${question}\nREFERENCE: ${expected}\nANSWER: ${answer}` },
    ],
    { json: true, temperature: 0, maxTokens: 300, models: JUDGE_MODELS }
  );
  const cleaned = text.trim().replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/, "");
  const parsed = JSON.parse(cleaned.slice(cleaned.indexOf("{"), cleaned.lastIndexOf("}") + 1));
  return { correct: Boolean(parsed.correct), reason: String(parsed.reason ?? "") };
}

async function main() {
  const items: Item[] = JSON.parse(readFileSync("eval/dataset.json", "utf8"));
  const only = process.argv[2]; // optional: run a single id
  const rows: Row[] = [];

  for (const item of items.filter((i) => !only || i.id === only)) {
    const inScope = item.sources.length > 0;
    let r = await answerQuestion(item.question, { source: "eval" });
    // Provider rate limit (not a wrong answer): wait for the per-minute window and retry, up to 3 times.
    for (let retry = 1; r.status === "error" && /rate limit|busy/i.test(r.error ?? "") && retry <= 3; retry++) {
      console.log(`  ${item.id}: provider rate-limited, waiting 60 s (retry ${retry}/3)`);
      await sleep(60_000);
      r = await answerQuestion(item.question, { source: "eval" });
    }
    const rank = r.retrieved.findIndex((c) =>
      item.sources.some((s) => c.code === s.code && c.heading.toLowerCase().includes(s.heading.toLowerCase()))
    );

    let correct = false;
    let reason = "";
    if (r.status === "error") {
      reason = `pipeline error: ${r.error}`;
    } else if (!inScope) {
      correct = r.status === "not_found";
      reason = correct ? "correctly refused" : "answered an out-of-scope question";
    } else if (r.status === "not_found") {
      reason = `said not found (top sim ${r.topSimilarity?.toFixed(3)})`;
    } else {
      await sleep(DELAY_MS);
      ({ correct, reason } = await judge(item.question, item.expected, r.answer));
    }

    const row: Row = {
      id: item.id,
      inScope,
      status: r.status,
      hitRank: inScope && rank >= 0 ? rank + 1 : null,
      topSim: r.topSimilarity,
      correct,
      judgeReason: reason,
      answer: r.answer,
      model: r.model,
      modelAttempts: r.modelAttempts,
      latencyMs: r.latencyMs,
      tokensIn: r.usage.promptTokens,
      tokensOut: r.usage.completionTokens,
      costUsd: r.costUsd,
    };
    rows.push(row);
    console.log(
      `${item.id} ${correct ? "PASS" : "FAIL"} status=${r.status.padEnd(9)} hit=${row.hitRank ?? "-"} sim=${r.topSimilarity?.toFixed(3)} ${r.latencyMs}ms ${r.modelAttempts.join(">")}  ${reason}`
    );
    await sleep(DELAY_MS);
  }

  const inScope = rows.filter((r) => r.inScope);
  const outScope = rows.filter((r) => !r.inScope);
  const pct = (n: number, d: number) => (d ? `${((100 * n) / d).toFixed(0)}%` : "n/a");
  const hits = (k: number) => inScope.filter((r) => r.hitRank !== null && r.hitRank <= k).length;
  const mrr = inScope.reduce((s, r) => s + (r.hitRank ? 1 / r.hitRank : 0), 0) / (inScope.length || 1);
  const answered = rows.filter((r) => r.status === "answered");
  const lat = answered.map((r) => r.latencyMs).sort((a, b) => a - b);
  const q = (p: number) => (lat.length ? lat[Math.min(lat.length - 1, Math.floor(p * lat.length))] : 0);
  const inSims = inScope.map((r) => r.topSim ?? 0);
  const outSims = outScope.map((r) => r.topSim ?? 0);
  const models = [...new Set(rows.map((r) => r.model).filter(Boolean))].join(", ");

  const summary = {
    date: new Date().toISOString().slice(0, 10),
    models,
    embedModel: process.env.EMBED_MODEL || "gemini-embedding-001",
    topK: TOP_K,
    threshold: SIM_THRESHOLD,
    questions: rows.length,
    inScope: inScope.length,
    outOfScope: outScope.length,
    hitAt1: pct(hits(1), inScope.length),
    hitAtK: pct(hits(TOP_K), inScope.length),
    mrr: mrr.toFixed(2),
    inScopeCorrect: pct(inScope.filter((r) => r.correct).length, inScope.length),
    outOfScopeRefused: pct(outScope.filter((r) => r.correct).length, outScope.length),
    overallCorrect: pct(rows.filter((r) => r.correct).length, rows.length),
    latencyP50Ms: q(0.5),
    latencyP95Ms: q(0.95),
    avgTokensIn: Math.round(answered.reduce((s, r) => s + r.tokensIn, 0) / (answered.length || 1)),
    avgTokensOut: Math.round(answered.reduce((s, r) => s + r.tokensOut, 0) / (answered.length || 1)),
    llmCallsNeedingFallback: `${rows.filter((r) => r.modelAttempts.length > 1).length} / ${rows.filter((r) => r.modelAttempts.length).length}`,
    totalCostUsd: Number(rows.reduce((s, r) => s + r.costUsd, 0).toFixed(6)),
    simInScopeMin: Math.min(...inSims).toFixed(3),
    simInScopeMedian: [...inSims].sort((a, b) => a - b)[Math.floor(inSims.length / 2)]?.toFixed(3),
    simOutScopeMax: outSims.length ? Math.max(...outSims).toFixed(3) : "n/a",
  };

  console.log("\n" + JSON.stringify(summary, null, 2));
  if (only) return db().end();

  writeFileSync("eval/results.json", JSON.stringify({ summary, rows }, null, 2) + "\n");
  const md = [
    `| Metric | Value |`,
    `|---|---|`,
    `| Questions | ${summary.questions} (${summary.inScope} in scope, ${summary.outOfScope} out of scope) |`,
    `| Retrieval hit-rate @1 / @${summary.topK} | ${summary.hitAt1} / ${summary.hitAtK} |`,
    `| Retrieval MRR | ${summary.mrr} |`,
    `| Answer correctness (in scope, LLM judge) | ${summary.inScopeCorrect} |`,
    `| Out-of-scope correctly refused | ${summary.outOfScopeRefused} |`,
    `| Overall correct | ${summary.overallCorrect} |`,
    `| Latency p50 / p95 (answered) | ${(summary.latencyP50Ms / 1000).toFixed(1)} s / ${(summary.latencyP95Ms / 1000).toFixed(1)} s |`,
    `| Generation calls that needed a fallback model | ${summary.llmCallsNeedingFallback} |`,
    `| Avg tokens in → out | ${summary.avgTokensIn} → ${summary.avgTokensOut} |`,
    `| Est. cost for the whole run (paid-tier prices) | $${summary.totalCostUsd.toFixed(4)} |`,
    `| Best-chunk similarity: in-scope min / median, out-of-scope max | ${summary.simInScopeMin} / ${summary.simInScopeMedian}, ${summary.simOutScopeMax} |`,
    ``,
    `Run on ${summary.date} · chat model(s): ${summary.models} · judge: ${JUDGE_MODELS[0]} · embeddings: ${summary.embedModel} · top-k ${summary.topK} · threshold ${summary.threshold}`,
    ``,
    `| id | result | status | hit rank | top sim | judge / reason |`,
    `|---|---|---|---|---|---|`,
    ...rows.map((r) => `| ${r.id} | ${r.correct ? "✅" : "❌"} | ${r.status} | ${r.hitRank ?? "–"} | ${r.topSim?.toFixed(3) ?? "–"} | ${r.judgeReason.replace(/\|/g, "/")} |`),
  ].join("\n");
  writeFileSync("eval/results.md", md + "\n");
  console.log("\nwrote eval/results.json and eval/results.md");
  await db().end();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
