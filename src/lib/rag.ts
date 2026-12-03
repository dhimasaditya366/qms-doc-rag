import { chatComplete, embed, embedModel, seedCooldowns, AiError, type Usage } from "./ai";
import { db, toVector } from "./db";
import { chatCostUsd, embedCostUsd } from "./pricing";

export const TOP_K = Number(process.env.RAG_TOP_K || 5);
/** Below this cosine similarity for the best chunk we don't even ask the LLM. Calibrated with `npm run eval`. */
export const SIM_THRESHOLD = Number(process.env.RAG_SIM_THRESHOLD || 0.6);
export const NOT_FOUND_TEXT = "Not found in the documents.";

export type RetrievedChunk = {
  id: number;
  code: string;
  title: string;
  heading: string;
  content: string;
  similarity: number;
};

export type Citation = RetrievedChunk & { n: number };

export type AnswerResult = {
  status: "answered" | "not_found" | "error";
  answer: string;
  citations: Citation[];
  retrieved: RetrievedChunk[];
  topSimilarity: number | null;
  model: string | null;
  /** Every model tried, with outcome, e.g. ["gemini-3.8-flash:503", "gemini-3.7-flash:ok"]. */
  modelAttempts: string[];
  usage: Usage & { embedTokens: number };
  costUsd: number;
  latencyMs: number;
  retrievalMs: number;
  generationMs: number;
  error?: string;
};

export async function retrieve(question: string, k = TOP_K): Promise<{ chunks: RetrievedChunk[]; embedTokens: number }> {
  const { vectors, tokens } = await embed([question]);
  const { rows } = await db().query(
    `select c.id, d.doc_code as code, d.title, c.heading, c.content,
            1 - (c.embedding operator(rag.<=>) $1::rag.vector) as similarity
       from rag.chunks c join rag.documents d on d.id = c.document_id
      order by c.embedding operator(rag.<=>) $1::rag.vector
      limit $2`,
    [toVector(vectors[0]), k]
  );
  return {
    embedTokens: tokens,
    chunks: rows.map((r) => ({ ...r, id: Number(r.id), similarity: Number(r.similarity) })),
  };
}

const SYSTEM_PROMPT = `You answer questions about a company's quality management system (ISO 9001 style) using ONLY the numbered sources provided.

Rules:
- Use only facts stated in the sources. Do not use outside knowledge, even about ISO standards.
- Cite every sentence that states a fact with the source number in square brackets, e.g. "NCRs are raised within 24 hours [2]." Cite several sources as [1][3].
- Be concise: 1–4 sentences, or a short list when the answer is a list. Quote numbers, periods and roles exactly.
- Answer in the same language as the question.
- If the sources do not contain the answer, reply with exactly: NOT_FOUND`;

function buildUserPrompt(question: string, chunks: RetrievedChunk[]) {
  const sources = chunks.map((c, i) => `[${i + 1}] (${c.code} — ${c.heading})\n${c.content}`).join("\n\n---\n\n");
  return `Sources:\n\n${sources}\n\n===\n\nQuestion: ${question}`;
}

/** Model outcomes from the last 15 minutes across all instances, newest first. */
async function recentModelAttempts() {
  const { rows } = await db().query(
    `select created_at, model_attempts from rag.request_logs
      where created_at > now() - interval '15 minutes' and cardinality(model_attempts) > 0
      order by created_at desc limit 50`
  );
  return rows.map((row) => ({ at: new Date(row.created_at), attempts: row.model_attempts as string[] }));
}

/** Full RAG pipeline: embed → retrieve → threshold gate → grounded generation → citations → log. */
export async function answerQuestion(
  question: string,
  meta: { source?: "web" | "eval"; ipHash?: string | null } = {}
): Promise<AnswerResult> {
  const t0 = Date.now();
  const result: AnswerResult = {
    status: "error",
    answer: "",
    citations: [],
    retrieved: [],
    topSimilarity: null,
    model: null,
    modelAttempts: [],
    usage: { promptTokens: 0, completionTokens: 0, embedTokens: 0 },
    costUsd: 0,
    latencyMs: 0,
    retrievalMs: 0,
    generationMs: 0,
  };

  // Runs in parallel with retrieval; it must never fail the request.
  const recentAttempts = recentModelAttempts().catch(() => []);

  try {
    const { chunks, embedTokens } = await retrieve(question);
    result.retrievalMs = Date.now() - t0;
    result.retrieved = chunks;
    result.usage.embedTokens = embedTokens;
    result.topSimilarity = chunks[0]?.similarity ?? null;

    if (!chunks.length || chunks[0].similarity < SIM_THRESHOLD) {
      // Weak retrieval: refuse without spending generation tokens.
      result.status = "not_found";
      result.answer = NOT_FOUND_TEXT;
    } else {
      seedCooldowns(await recentAttempts);
      const t1 = Date.now();
      const { text, model, usage, attempts } = await chatComplete(
        [
          { role: "system", content: SYSTEM_PROMPT },
          { role: "user", content: buildUserPrompt(question, chunks) },
        ],
        { maxTokens: 1024 }
      );
      result.generationMs = Date.now() - t1;
      result.model = model;
      result.modelAttempts = attempts;
      result.usage = { ...usage, embedTokens };

      if (/^\s*NOT_FOUND/.test(text)) {
        result.status = "not_found";
        result.answer = NOT_FOUND_TEXT;
      } else {
        result.status = "answered";
        result.answer = text.trim();
        const cited = new Set([...text.matchAll(/\[(\d+)\]/g)].map((m) => Number(m[1])));
        result.citations = [...cited]
          .filter((n) => n >= 1 && n <= chunks.length)
          .sort((a, b) => a - b)
          .map((n) => ({ ...chunks[n - 1], n }));
      }
    }
  } catch (err) {
    result.status = "error";
    result.error = err instanceof Error ? err.message : String(err);
    if (err instanceof AiError) result.modelAttempts = err.attempts;
    result.answer =
      err instanceof AiError && err.status === 429
        ? "The AI provider is rate-limiting this demo right now. Please try again in a minute."
        : "Something went wrong while answering. Please try again.";
  }

  result.latencyMs = Date.now() - t0;
  result.costUsd =
    (result.model ? chatCostUsd(result.model, result.usage.promptTokens, result.usage.completionTokens) : 0) +
    embedCostUsd(result.usage.embedTokens);

  await logRequest(question, result, meta).catch((e) => console.error("[rag] failed to log request", e));
  return result;
}

async function logRequest(question: string, r: AnswerResult, meta: { source?: string; ipHash?: string | null }) {
  await db().query(
    `insert into rag.request_logs
       (source, ip_hash, question, status, model, embed_model, prompt_tokens, completion_tokens, embed_tokens,
        cost_usd, latency_ms, retrieval_ms, generation_ms, top_similarity, chunk_ids, error, model_attempts)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)`,
    [
      meta.source ?? "web",
      meta.ipHash ?? null,
      question.slice(0, 1000),
      r.status,
      r.model,
      embedModel(),
      r.usage.promptTokens,
      r.usage.completionTokens,
      r.usage.embedTokens,
      r.costUsd,
      r.latencyMs,
      r.retrievalMs,
      r.generationMs,
      r.topSimilarity,
      r.retrieved.map((c) => c.id),
      r.error?.slice(0, 500) ?? null,
      r.modelAttempts,
    ]
  );
}
