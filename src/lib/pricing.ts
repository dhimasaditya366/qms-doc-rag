/**
 * Cost ESTIMATES in USD per 1M tokens. The live demo runs on a free tier, so the
 * real bill is $0 — these numbers show what the same traffic would cost on a
 * paid tier. They are assumptions: check the provider's current price list and
 * override with PRICE_INPUT_PER_M / PRICE_OUTPUT_PER_M / PRICE_EMBED_PER_M.
 */
const CHAT_PRICES: { prefix: string; input: number; output: number }[] = [
  { prefix: "gemini-3.5-flash-lite", input: 0.1, output: 0.4 },
  { prefix: "gemini-3.1-flash-lite", input: 0.1, output: 0.4 },
  { prefix: "gemini-flash-lite", input: 0.1, output: 0.4 },
  { prefix: "gemini-3.8-flash", input: 0.3, output: 2.5 },
  { prefix: "gemini-3.7-flash", input: 0.3, output: 2.5 },
  { prefix: "gemini-2.5-flash-lite", input: 0.1, output: 0.4 },
  { prefix: "gemini-2.5-flash", input: 0.3, output: 2.5 },
];
const DEFAULT_CHAT = { input: 0.3, output: 2.5 };
const DEFAULT_EMBED_PER_M = 0.15;

const num = (v: string | undefined) => (v && !Number.isNaN(Number(v)) ? Number(v) : undefined);

export function chatCostUsd(model: string, promptTokens: number, completionTokens: number) {
  const row = CHAT_PRICES.find((p) => model.startsWith(p.prefix)) ?? DEFAULT_CHAT;
  const input = num(process.env.PRICE_INPUT_PER_M) ?? row.input;
  const output = num(process.env.PRICE_OUTPUT_PER_M) ?? row.output;
  return (promptTokens * input + completionTokens * output) / 1_000_000;
}

export function embedCostUsd(tokens: number) {
  return (tokens * (num(process.env.PRICE_EMBED_PER_M) ?? DEFAULT_EMBED_PER_M)) / 1_000_000;
}
