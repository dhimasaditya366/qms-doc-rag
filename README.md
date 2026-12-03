# Ask your QMS documents — a small, measured RAG demo

**Live demo:** https://qms-doc-rag.vercel.app · [/stats](https://qms-doc-rag.vercel.app/stats) · [/documents](https://qms-doc-rag.vercel.app/documents) (10 questions/hour per visitor; runs on a free tier, so answers may come from a fallback model)

Ask questions about a set of ISO 9001-style quality documents (quality manual, SOPs, a work instruction) and get short answers **grounded in those documents, with citations to the exact chunks**. When retrieval is weak, the app says *"Not found in the documents"* instead of guessing.

The documents are fictional and were written for this demo: "Northwind Precision Parts" is a made-up machining company.

**Stack:** Next.js 16 (App Router, TypeScript) · Supabase Postgres + pgvector · Gemini through its OpenAI-compatible API (chat + `gemini-embedding-001`) · Vercel.

What it shows besides the RAG pipeline itself:

- **Evaluation:** 25 labelled questions, with retrieval hit-rate, MRR and LLM-as-judge correctness → [results](#evaluation)
- **Observability:** every request logs tokens, estimated cost, latency, model attempts and retrieved chunk ids; there is a `/stats` page
- **Resilience:** a model fallback chain with a quota-aware cooldown, tested against real free-tier 503 / 429 / 404 errors
- **Abuse protection:** a per-IP hourly limit plus a global daily cap
- **Least-privilege data access:** the app's database role can only touch its own schema

## Architecture

```mermaid
flowchart LR
  subgraph Offline["Offline (npm run ingest)"]
    MD["data/documents/*.md<br/>9 SOP-style docs"] --> CH["Section-aware chunker<br/>65 chunks, ~100 tokens avg"]
    CH --> EMB1["Embed<br/>gemini-embedding-001, 768-d"]
  end

  subgraph DB["Supabase Postgres, schema rag only"]
    T1[("rag.documents")]
    T2[("rag.chunks<br/>vector(768) + HNSW")]
    T3[("rag.request_logs")]
  end

  EMB1 --> T1 & T2

  U["Browser<br/>chat UI"] -->|POST /api/ask| API["Route handler"]
  API -->|"1. rate limit: 10/h per IP + daily cap"| T3
  API -->|"2. embed question"| EMB2["Embeddings API"]
  API -->|"3. top-5 cosine search"| T2
  API -->|"4. best similarity below 0.6?"| NF["'Not found'<br/>(no LLM call)"]
  API -->|"5. grounded prompt + numbered sources"| LLM["Chat model + fallbacks<br/>gemini-3.8-flash → 3.7-flash → 3.5-flash-lite → 3.1-flash-lite"]
  LLM -->|"answer with [n] citations or NOT_FOUND"| API
  API -->|"6. log tokens, cost, latency, chunk ids, attempts"| T3
  T3 --> S["/stats page"]
```

Code map:

| Path | What it does |
|---|---|
| [`src/lib/ai.ts`](src/lib/ai.ts) | Provider-agnostic client: chat with fallback and cooldown, plus embeddings. Base URL, key and models all come from env. |
| [`src/lib/chunk.ts`](src/lib/chunk.ts) | Front-matter parser and section-aware chunker |
| [`src/lib/rag.ts`](src/lib/rag.ts) | Retrieve → threshold gate → generate → extract citations → log |
| [`src/lib/ratelimit.ts`](src/lib/ratelimit.ts) | Per-IP and daily limits, counted from the request log |
| [`src/app/api/ask/route.ts`](src/app/api/ask/route.ts) | Public endpoint: input validation, rate limit, answer |
| [`src/app/stats/page.tsx`](src/app/stats/page.tsx) | Live metrics |
| [`scripts/setup-db.mjs`](scripts/setup-db.mjs) | One-off DDL: schema, pgvector, tables, least-privilege role, isolation self-check |
| [`scripts/ingest.ts`](scripts/ingest.ts) · [`scripts/eval.ts`](scripts/eval.ts) | Ingestion and evaluation |

## Evaluation

`npm run eval` runs the **same code path as the API** over [`eval/dataset.json`](eval/dataset.json):

- 20 in-scope questions, each with a reference answer and the document section that holds it;
- 5 out-of-scope questions. Two of them are deliberate near-misses: *"What torque should M8 bolts be tightened to?"* (the corpus mentions torque wrenches) and *"Which certification body audits Northwind?"* (the corpus is all about ISO 9001).

How it scores:

- **Retrieval hit-rate@k / MRR:** whether a chunk from the expected section is in the top k, and at what rank.
- **Answer correctness:** an LLM judge compares the answer with the reference. The judge is a *different* model from the answer model (`gemini-3.1-flash-lite`), to reduce self-preference bias and keep it off the answer model's quota.
- **Out-of-scope questions:** correct only if the app answers "not found".

Latest run ([full per-question table](eval/results.md)):

| Metric | Value |
|---|---|
| Questions | 25 (20 in scope, 5 out of scope) |
| Retrieval hit-rate @1 / @5 | 100% / 100% |
| Retrieval MRR | 1.00 |
| Answer correctness (in scope, LLM judge) | 100% (20/20) |
| Out-of-scope correctly refused | 100% (5/5) |
| Latency p50 / p95 (answered) | 1.0 s / 2.0 s |
| Avg tokens in → out | 777 → 31 |
| Est. cost of the whole run at paid-tier prices | $0.002 (≈ $0.00008 per answer) |
| Best-chunk similarity: in-scope min / median · out-of-scope max | 0.643 / 0.757 · 0.697 |
| Generation calls that needed a fallback model | 22 / 22 (see below) |

*Run on 2026-12-03. Embeddings: `gemini-embedding-001`; answers: `gemini-3.5-flash-lite`; top-k 5; threshold 0.6.*

**How to read these numbers.** A perfect score on 25 questions I wrote myself, over 9 short documents, shows the pipeline works end to end. It does not show the pipeline is robust. The corpus is small and each question maps cleanly to one section. Next steps for a harder set would be:

- multi-hop questions, e.g. "who approves the procedure that defines record retention?";
- paraphrases with no keyword overlap;
- conflicting revisions (`SOP-MR-009` notes it was renumbered from `SOP-MR-008`, and older documents still use the old number);
- adversarial prompts.

**Why every call needed a fallback.** On the day of this run, the free-tier *daily* quota for `gemini-3.8-flash` and `gemini-3.7-flash` was already used up (HTTP 429, `GenerateRequestsPerDayPerProjectPerModel-FreeTier`), and the `gemini-2.5-*` models returned 404 ("no longer available to new users"). So every answer came from the third model in the chain, and the eval reflects that model. Both effects shaped the design (see the fallback trade-off below), and `/stats` shows them per request.

## Design trade-offs

**Chunking: section-aware, max ~350 tokens, one-paragraph overlap.** SOPs are already divided into numbered sections that each answer one kind of question ("Calibration Intervals", "Switching Rules"), so the chunker splits on `##` headings first. It only splits a section further, on paragraph boundaries, when the section exceeds the cap. Every chunk is prefixed with `"<doc code> <title> › <section>"`, so a stray paragraph still carries its context into both the embedding and the prompt. Fixed-size windows (e.g. 512 tokens) would cut tables and numbered procedures in half. Much smaller chunks would lose the heading-to-rule link that makes retrieval precise here. With this corpus, sections average ~100 tokens, so the cap rarely triggers; it matters for longer documents.

**A similarity threshold (0.6) plus a model-level `NOT_FOUND`, because neither is enough alone.** The eval shows why:
- Clearly off-topic questions score ≤ 0.54, while the weakest real question scores 0.643. A threshold of 0.6 refuses the off-topic ones *before* any generation call, which saves cost and latency (~0.4 s instead of ~1 s).
- The near-domain traps score 0.625 and 0.697, higher than some real questions, so no threshold can separate them. For those, the system prompt makes the model answer `NOT_FOUND` when the sources don't contain the answer.

Both layers refused everything they should, and the threshold sits below the lowest in-scope score so it doesn't reject real questions. Retune `RAG_SIM_THRESHOLD` after changing the corpus or embedding model; the eval prints the similarity distribution for that purpose.

**top-k = 5.** Hit@1 is already 100%, so k = 5 is mostly a safety margin for questions that span two sections (e.g. training records are covered by both document control and training). Five ~100-token chunks keep prompts around 780 tokens.

**Model fallbacks and a cooldown.** Free tiers fail in three different ways, and all three appeared while building this:
- **503 "high demand":** temporary.
- **429:** either per-minute or per-day quota.
- **404:** a retired model.

The client tries models in order, giving each 8 seconds before moving on (a grounded answer normally takes 1–3 s). It also keeps a per-instance cooldown: a model that hit its *daily* quota is skipped for 10 minutes, a missing model for 1 hour, a timed-out one for 2 minutes, and an overloaded one (503) for 1 minute. The first live request after deploying showed why: the primary returned 503 and the first fallback hung, which took 27 s with the original 20-second budget per model.

An in-memory cooldown alone wasn't enough on serverless: a warm instance answered in 0.8 s, but every *new* instance re-discovered the outage and took ~16 s. So the cooldown is now also seeded from the last 15 minutes of `model_attempts` in the request log. That query runs in parallel with the embedding call, so it adds no latency, and it gives all instances a shared circuit breaker without Redis. The chain goes from the best model to the cheapest, so quality degrades gracefully instead of failing. Every attempt is logged (`model_attempts`), so the fallback rate shows on `/stats` instead of being hidden.

**Provider-agnostic client.** The client speaks only the OpenAI-compatible format, configured by `AI_BASE_URL` / `AI_API_KEY` / `AI_MODEL` / `AI_FALLBACK_MODELS`. Moving to OpenAI, OpenRouter, Groq or a local server is an env change. The cost of this choice: provider-specific features such as Gemini's embedding `task_type` (separate query vs. document embeddings) aren't available.

**Rate limiting from the log table, not Redis.** The limits (10 questions/hour per IP, 300/day in total) are counted from `rag.request_logs`, so there is no extra service to run. The count isn't atomic: a burst of parallel requests can overshoot by a few. That's acceptable when the goal is to cap free-tier spend; a real product would use an atomic counter. Set `DAILY_CAP` below the free tier's requests-per-day.

**Database isolation.** The demo shares a Postgres instance with other data, so:
- The app connects as a dedicated `rag_app` role with access only to schema `rag`.
- pgvector is installed *into* `rag`.
- `setup-db.mjs` is the only code that uses an admin connection.
- After applying the DDL, the script verifies that `rag_app` can't reach any table outside `rag`, can't create anything anywhere, isn't a member of any other role, and can't call `SECURITY DEFINER` functions elsewhere. `scripts/check-role.mjs` connects as the app role and confirms those attempts are denied.

**Privacy.** IPs are stored only as salted SHA-256 hashes. Questions are logged for debugging but never shown on the public `/stats` page.

**Deliberately left out:**
- **Streaming:** answers are 1–4 sentences, and one JSON response keeps logging simple.
- **Conversation memory:** each question is independent, which avoids "follow-up drift" outside the sources.
- **Re-ranking / hybrid BM25 search:** not needed at this corpus size, given hit@1 = 100%; it would be the first addition for a larger corpus.

## Run it locally

Prerequisites: Node 20+, a Postgres database with the pgvector extension available (e.g. a Supabase project), and a Gemini API key from [Google AI Studio](https://aistudio.google.com/apikey). The free tier works.

```bash
npm install
cp .env.example .env            # then set AI_API_KEY and IP_HASH_SALT

# One-off: create schema rag, pgvector, tables and the rag_app role.
# admin.env must contain DATABASE_URL for an admin role (e.g. Supabase "postgres");
# the script writes rag_app's DATABASE_URL / DATABASE_URL_SESSION into ./.env.
npm run setup-db -- path/to/admin.env
npm run check-role              # optional: proves rag_app can't reach other schemas

npm run ingest                  # chunk + embed + store the documents
npm run dev                     # http://localhost:3000
npm run eval                    # writes eval/results.json and eval/results.md
```

`.env` is gitignored. [`.env.example`](.env.example) lists every variable with comments.

### Deploying to Vercel

Import the repo and set these environment variables: `DATABASE_URL` (the `rag_app` transaction-pooler URL, port 6543), `AI_BASE_URL`, `AI_API_KEY`, `AI_MODEL`, `AI_FALLBACK_MODELS`, `EMBED_MODEL`, `EMBED_DIMS` and `IP_HASH_SALT`. Optional: `RATE_LIMIT_PER_HOUR`, `DAILY_CAP`, `RAG_SIM_THRESHOLD`. Ingest and eval run from your machine, not on Vercel.

## Repository layout

```
data/documents/   the 9 fictional source documents (Markdown + front matter)
eval/             dataset.json (25 labelled questions), results.json / results.md
scripts/          setup-db.mjs, check-role.mjs, ingest.ts, eval.ts
src/lib/          ai.ts, chunk.ts, rag.ts, ratelimit.ts, pricing.ts, db.ts
src/app/          chat UI (/), /documents, /stats, /api/ask
```

Costs on `/stats` and in the eval are **estimates** at paid-tier list prices set in [`src/lib/pricing.ts`](src/lib/pricing.ts). Check the provider's current prices; on the free tier the actual cost is $0.
