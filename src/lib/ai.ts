/**
 * The only door to the AI provider. Everything speaks the OpenAI-compatible
 * Chat Completions / Embeddings format, so switching provider (Gemini, OpenAI,
 * OpenRouter, Groq, a local server…) is an env change, not a code change:
 *
 *   AI_BASE_URL         e.g. https://generativelanguage.googleapis.com/v1beta/openai/
 *   AI_API_KEY          provider key (server-side only)
 *   AI_MODEL            chat model, e.g. gemini-3.8-flash
 *   AI_FALLBACK_MODELS  optional, comma-separated, tried in order on 429/5xx/timeout
 *   EMBED_MODEL         e.g. gemini-embedding-001
 *   EMBED_DIMS          vector size stored in the DB (default 768)
 */

export type ChatMessage = { role: "system" | "user" | "assistant"; content: string };

export type Usage = { promptTokens: number; completionTokens: number };

export class AiError extends Error {
  attempts: string[] = [];
  constructor(message: string, public status?: number) {
    super(message);
  }
}

// Strip whitespace / BOM that sometimes sneaks in when pasting env values.
const env = (name: string) => process.env[name]?.replace(/^﻿/, "").trim();

function getConfig() {
  const baseUrl = env("AI_BASE_URL");
  const apiKey = env("AI_API_KEY");
  const model = env("AI_MODEL");
  if (!baseUrl || !apiKey || !model) {
    throw new AiError("AI is not configured. Set AI_BASE_URL, AI_API_KEY and AI_MODEL.");
  }
  const fallbacks = (env("AI_FALLBACK_MODELS") || "").split(",").map((m) => m.trim()).filter(Boolean);
  return { baseUrl: baseUrl.replace(/\/+$/, ""), apiKey, models: [...new Set([model, ...fallbacks])] };
}

export const embedModel = () => env("EMBED_MODEL") || "gemini-embedding-001";
export const embedDims = () => Number(env("EMBED_DIMS") || 768);

/** Rough token estimate (~4 chars/token for English) when the provider omits usage. */
export const estimateTokens = (text: string) => Math.ceil(text.length / 4);

/**
 * Cooldown: a model that is out of quota, missing, overloaded or hanging is
 * skipped for a while instead of costing a round trip (or a timeout) on every
 * request. Kept in memory and seeded from the request log (seedCooldowns), so
 * a cold serverless instance also knows what other instances just saw.
 */
const cooldownUntil = new Map<string, number>();
const DAILY_QUOTA_COOLDOWN_MS = 10 * 60_000;
const NOT_FOUND_COOLDOWN_MS = 60 * 60_000;
// Overloaded or hanging models usually stay that way for a while: skip them briefly too.
const TIMEOUT_COOLDOWN_MS = 2 * 60_000;
const OVERLOADED_COOLDOWN_MS = 60_000;

/** Cooldown for a failed attempt as logged in model_attempts ("model:503", "model:timeout", ...). */
function cooldownFor(outcome: string): number {
  if (outcome === "429") return DAILY_QUOTA_COOLDOWN_MS / 2; // the log doesn't say per-day vs per-minute
  if (outcome === "404") return NOT_FOUND_COOLDOWN_MS;
  if (outcome === "timeout") return TIMEOUT_COOLDOWN_MS;
  if (/^5\d\d$/.test(outcome)) return OVERLOADED_COOLDOWN_MS;
  return 0; // ok, empty, 400…
}

/**
 * Seed the cooldown from attempts made recently by any instance, newest first.
 * Only the latest real outcome per model counts: a model that has since
 * answered "ok" is usable again.
 */
export function seedCooldowns(recent: { at: Date; attempts: string[] }[]) {
  const seen = new Set<string>();
  for (const { at, attempts } of recent) {
    for (const attempt of [...attempts].reverse()) {
      const i = attempt.lastIndexOf(":");
      const model = attempt.slice(0, i);
      const outcome = attempt.slice(i + 1);
      if (outcome === "cooldown" || seen.has(model)) continue; // a skip says nothing new about the model
      seen.add(model);
      const until = at.getTime() + cooldownFor(outcome);
      if (until > Date.now() && until > (cooldownUntil.get(model) ?? 0)) cooldownUntil.set(model, until);
    }
  }
}

/**
 * One Chat Completions call with model fallback. A busy (503), rate-limited
 * (429) or hanging model must not take the request down while a cheaper or
 * less loaded model could answer — common on free tiers.
 */
export async function chatComplete(
  messages: ChatMessage[],
  opts: {
    maxTokens?: number;
    temperature?: number;
    json?: boolean;
    deadlineMs?: number;
    attemptMs?: number;
    /** Override the model list (e.g. a separate judge model for evals). */
    models?: string[];
  } = {}
): Promise<{ text: string; model: string; usage: Usage; attempts: string[] }> {
  const config = getConfig();
  const deadline = Date.now() + (opts.deadlineMs ?? 45_000);
  // A grounded answer from a flash model takes 1–3 s; a model still silent after 8 s is better skipped.
  const attemptMs = opts.attemptMs ?? 8_000;
  const attempts: string[] = [];
  let lastStatus: number | undefined;
  let dropReasoning = false;
  const wanted = opts.models?.length ? opts.models : config.models;
  const available = wanted.filter((m) => (cooldownUntil.get(m) ?? 0) < Date.now());
  for (const m of wanted) if (!available.includes(m)) attempts.push(`${m}:cooldown`);
  const models = available.length ? available : wanted; // everything cooling down: try anyway

  for (let i = 0; i < models.length; i++) {
    const model = models[i];
    const remaining = deadline - Date.now();
    if (remaining < 3_000) break;
    const timeout = i === models.length - 1 ? remaining : Math.min(remaining, attemptMs);
    const body: Record<string, unknown> = {
      model,
      messages,
      temperature: opts.temperature ?? 0.1,
      max_tokens: opts.maxTokens ?? 1024,
      ...(opts.json ? { response_format: { type: "json_object" } } : {}),
      // Keep "thinking" short on reasoning models: grounded QA does not need it, and it costs latency + tokens.
      ...(dropReasoning ? {} : { reasoning_effort: "low" }),
    };

    let res: Response;
    try {
      res = await fetch(`${config.baseUrl}/chat/completions`, {
        method: "POST",
        headers: { Authorization: `Bearer ${config.apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeout),
      });
    } catch {
      attempts.push(`${model}:timeout`);
      cooldownUntil.set(model, Date.now() + TIMEOUT_COOLDOWN_MS);
      continue;
    }

    if (res.ok) {
      const data = await res.json();
      const text: string = data?.choices?.[0]?.message?.content ?? "";
      if (!text.trim()) {
        attempts.push(`${model}:empty`);
        continue;
      }
      const promptText = messages.map((m) => m.content).join("\n");
      attempts.push(`${model}:ok`);
      return {
        text,
        model,
        attempts,
        usage: {
          promptTokens: data?.usage?.prompt_tokens ?? estimateTokens(promptText),
          completionTokens: data?.usage?.completion_tokens ?? estimateTokens(text),
        },
      };
    }

    lastStatus = res.status;
    const fullDetail = await res.text();
    const detail = fullDetail.slice(0, 300);
    attempts.push(`${model}:${res.status}`);
    if (res.status === 429 && /PerDay/i.test(fullDetail)) cooldownUntil.set(model, Date.now() + DAILY_QUOTA_COOLDOWN_MS);
    if (res.status === 404) cooldownUntil.set(model, Date.now() + NOT_FOUND_COOLDOWN_MS);
    if (res.status === 503) cooldownUntil.set(model, Date.now() + OVERLOADED_COOLDOWN_MS);
    // Some providers/models reject reasoning_effort: retry the same model once without it.
    if (res.status === 400 && !dropReasoning && /reasoning/i.test(detail)) {
      dropReasoning = true;
      i--;
      continue;
    }
    // 404: model name unknown to this provider (e.g. a retired fallback) — skip it rather than fail.
    if (res.status === 429 || res.status === 404 || res.status >= 500) continue;
    throw new AiError(`AI request failed (${res.status}): ${detail}`, res.status);
  }

  const err =
    lastStatus === 429
      ? new AiError("The AI provider's rate limit was hit. Please try again shortly.", 429)
      : new AiError(`All models are busy or timed out (${attempts.join(", ")}).`, lastStatus ?? 503);
  err.attempts = attempts;
  throw err;
}

/** Embed a batch of texts. Returns one vector per input, in order. */
export async function embed(texts: string[]): Promise<{ vectors: number[][]; tokens: number }> {
  const config = getConfig();
  const vectors: number[][] = [];
  let tokens = 0;
  const BATCH = 50;
  for (let start = 0; start < texts.length; start += BATCH) {
    const input = texts.slice(start, start + BATCH);
    let lastError = "";
    for (let attempt = 0; attempt < 4; attempt++) {
      const res = await fetch(`${config.baseUrl}/embeddings`, {
        method: "POST",
        headers: { Authorization: `Bearer ${config.apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: embedModel(), input, dimensions: embedDims() }),
        signal: AbortSignal.timeout(20_000),
      }).catch((e: Error) => {
        lastError = e.message;
        return null;
      });
      if (res?.ok) {
        const data = await res.json();
        const rows = [...data.data].sort((a: { index: number }, b: { index: number }) => a.index - b.index);
        for (const row of rows) {
          if (row.embedding.length !== embedDims()) {
            throw new AiError(`Embedding has ${row.embedding.length} dims, expected ${embedDims()}.`);
          }
          vectors.push(row.embedding);
        }
        tokens += data?.usage?.prompt_tokens ?? input.reduce((n, t) => n + estimateTokens(t), 0);
        lastError = "";
        break;
      }
      if (res) {
        lastError = `${res.status}: ${(await res.text()).slice(0, 200)}`;
        if (res.status !== 429 && res.status < 500) break;
      }
      await new Promise((r) => setTimeout(r, 1_000 * 2 ** attempt)); // back off on 429/5xx
    }
    if (lastError) throw new AiError(`Embedding failed (${lastError})`);
  }
  return { vectors, tokens };
}
