import { answerQuestion } from "@/lib/rag";
import { checkRateLimit, clientIp, hashIp } from "@/lib/ratelimit";

export const maxDuration = 60;

const MIN_LEN = 3;
const MAX_LEN = 500;

export async function POST(request: Request) {
  let question: unknown;
  try {
    ({ question } = await request.json());
  } catch {
    return Response.json({ error: "Body must be JSON: { \"question\": \"...\" }" }, { status: 400 });
  }
  if (typeof question !== "string" || question.trim().length < MIN_LEN || question.length > MAX_LEN) {
    return Response.json({ error: `Question must be ${MIN_LEN}–${MAX_LEN} characters.` }, { status: 400 });
  }

  const ipHash = hashIp(clientIp(request.headers));
  const limit = await checkRateLimit(ipHash);
  if (!limit.ok) {
    const message =
      limit.reason === "daily"
        ? "This public demo has reached its daily question limit. Please come back tomorrow."
        : "You've reached the limit of questions per hour for this demo. Please try again later.";
    return Response.json(
      { error: message, retryAfterSec: limit.retryAfterSec },
      { status: 429, headers: { "Retry-After": String(limit.retryAfterSec) } }
    );
  }

  const result = await answerQuestion(question.trim(), { source: "web", ipHash });
  return Response.json(
    {
      status: result.status,
      answer: result.answer,
      citations: result.citations,
      retrieved: result.retrieved.map(({ id, code, title, heading, similarity }) => ({ id, code, title, heading, similarity })),
      topSimilarity: result.topSimilarity,
      model: result.model,
      usage: result.usage,
      costUsd: result.costUsd,
      latencyMs: result.latencyMs,
      remaining: limit.remaining,
    },
    { status: result.status === "error" ? 502 : 200 }
  );
}
