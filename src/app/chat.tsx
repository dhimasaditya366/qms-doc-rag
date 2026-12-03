"use client";

import { useRef, useState, type FormEvent, type ReactNode } from "react";

type Citation = { n: number; id: number; code: string; title: string; heading: string; content: string; similarity: number };
type Retrieved = { id: number; code: string; heading: string; similarity: number };
type Reply = {
  status: "answered" | "not_found" | "error";
  answer: string;
  citations: Citation[];
  retrieved: Retrieved[];
  topSimilarity: number | null;
  model: string | null;
  usage: { promptTokens: number; completionTokens: number; embedTokens: number };
  costUsd: number;
  latencyMs: number;
  remaining?: number;
};
type Turn = { id: number; question: string; reply?: Reply; error?: string };

const EXAMPLES = [
  "How long do we have to close a CAPA?",
  "What does a red calibration label mean?",
  "What AQL is used for major characteristics at incoming inspection?",
  "Who chairs the management review?",
];

export function Chat() {
  const [turns, setTurns] = useState<Turn[]>([]);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const nextId = useRef(1);

  async function ask(question: string) {
    const q = question.trim();
    if (!q || busy) return;
    const id = nextId.current++;
    setTurns((t) => [{ id, question: q }, ...t]);
    setInput("");
    setBusy(true);
    try {
      const res = await fetch("/api/ask", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ question: q }),
      });
      const data = await res.json();
      const update: Partial<Turn> = res.ok || data.status ? { reply: data as Reply } : { error: data.error ?? `Request failed (${res.status})` };
      setTurns((t) => t.map((turn) => (turn.id === id ? { ...turn, ...update } : turn)));
    } catch {
      setTurns((t) => t.map((turn) => (turn.id === id ? { ...turn, error: "Network error. Please try again." } : turn)));
    } finally {
      setBusy(false);
    }
  }

  function onSubmit(e: FormEvent) {
    e.preventDefault();
    ask(input);
  }

  return (
    <div className="space-y-6">
      <form onSubmit={onSubmit} className="flex gap-2">
        <input
          value={input}
          onChange={(e) => setInput(e.target.value)}
          maxLength={500}
          placeholder="e.g. How often are internal audits done?"
          className="flex-1 rounded-lg border border-stone-300 bg-white px-3 py-2 text-sm outline-none focus:border-stone-500 focus:ring-2 focus:ring-stone-200"
          aria-label="Your question"
        />
        <button
          type="submit"
          disabled={busy || input.trim().length < 3}
          className="rounded-lg bg-stone-900 px-4 py-2 text-sm font-medium text-white disabled:opacity-40"
        >
          {busy ? "Thinking…" : "Ask"}
        </button>
      </form>

      {turns.length === 0 && (
        <div className="flex flex-wrap gap-2">
          {EXAMPLES.map((q) => (
            <button
              key={q}
              onClick={() => ask(q)}
              className="rounded-full border border-stone-300 bg-white px-3 py-1 text-xs text-stone-700 hover:border-stone-500"
            >
              {q}
            </button>
          ))}
        </div>
      )}

      <ol className="space-y-6">
        {turns.map((turn) => (
          <li key={turn.id} className="space-y-3">
            <p className="text-sm font-medium">{turn.question}</p>
            {!turn.reply && !turn.error && <p className="animate-pulse text-sm text-stone-500">Searching the documents…</p>}
            {turn.error && <p className="rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900">{turn.error}</p>}
            {turn.reply && <Answer reply={turn.reply} turnId={turn.id} />}
          </li>
        ))}
      </ol>
    </div>
  );
}

function Answer({ reply, turnId }: { reply: Reply; turnId: number }) {
  const notFound = reply.status === "not_found";
  const isError = reply.status === "error";
  return (
    <div className="space-y-3">
      <div
        className={`rounded-lg border p-4 text-sm leading-6 ${
          isError ? "border-amber-300 bg-amber-50 text-amber-900" : notFound ? "border-stone-300 bg-stone-100 text-stone-700" : "border-stone-200 bg-white"
        }`}
      >
        {notFound ? (
          <>
            <p className="font-medium">Not found in the documents.</p>
            <p className="mt-1 text-xs text-stone-500">
              {reply.model ? "The model found no supporting passage in the retrieved chunks." : `No chunk was similar enough to the question (best match ${fmtSim(reply.topSimilarity)}).`}
            </p>
          </>
        ) : (
          <div className="whitespace-pre-wrap">{withCitationLinks(reply.answer, turnId)}</div>
        )}
      </div>

      {reply.citations.length > 0 && (
        <div className="space-y-2">
          {reply.citations.map((c) => (
            <details key={c.n} id={`t${turnId}-s${c.n}`} className="group rounded-lg border border-stone-200 bg-white text-xs">
              <summary className="flex cursor-pointer items-center gap-2 px-3 py-2">
                <span className="rounded bg-stone-900 px-1.5 font-mono text-white">{c.n}</span>
                <span className="font-medium">{c.code}</span>
                <span className="truncate text-stone-600">{c.heading}</span>
                <span className="ml-auto font-mono text-stone-500">sim {fmtSim(c.similarity)}</span>
              </summary>
              <p className="whitespace-pre-wrap border-t border-stone-100 px-3 py-2 leading-5 text-stone-700">{c.content}</p>
            </details>
          ))}
        </div>
      )}

      <p className="font-mono text-[11px] text-stone-500">
        {[
          reply.model ?? "no LLM call",
          `${reply.latencyMs} ms`,
          `${reply.usage.promptTokens}→${reply.usage.completionTokens} tok`,
          `~$${reply.costUsd.toFixed(5)}`,
          `top sim ${fmtSim(reply.topSimilarity)}`,
          reply.remaining !== undefined ? `${reply.remaining} questions left this hour` : null,
        ]
          .filter(Boolean)
          .join(" · ")}
      </p>
    </div>
  );
}

/** Turn "[2]" markers into links that open the matching source card. */
function withCitationLinks(text: string, turnId: number): ReactNode[] {
  return text.split(/(\[\d+\])/g).map((part, i) => {
    const m = part.match(/^\[(\d+)\]$/);
    if (!m) return part;
    return (
      <a
        key={i}
        href={`#t${turnId}-s${m[1]}`}
        onClick={() => {
          const el = document.getElementById(`t${turnId}-s${m[1]}`) as HTMLDetailsElement | null;
          if (el) el.open = true;
        }}
        className="mx-0.5 inline-block rounded bg-stone-200 px-1 align-baseline font-mono text-[11px] text-stone-800 no-underline hover:bg-stone-300"
      >
        {m[1]}
      </a>
    );
  });
}

const fmtSim = (s: number | null) => (s === null ? "–" : s.toFixed(2));
