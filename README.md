<p align="center"><img src="docs/banner.svg" alt="Review Triage" width="100%"></p>

# appstore-review-triage

Turns raw App Store reviews into something a product team can act on: each review is classified by **category**, **severity (1-5)** and **component**, then rolled up into the **top 3 bugs** and **top 3 feature requests**.

## Screenshots

| 1. Fetch and clean | 2. Classify |
|---|---|
| <img src="screenshots/1-reviews.png" alt="Fetched reviews after prefilter"> | <img src="screenshots/2-classification.png" alt="Classified reviews with category, severity, component, summary and verbatim quote"> |
| Pulls reviews from Apple's feed, shows what the prefilter removed, filters by rating. | Category, severity, component, one-line summary and a verbatim quote for every review. |

| 3. KPIs | 4. Executive summary |
|---|---|
| <img src="screenshots/3-insights-kpis.png" alt="KPI cards: crash mentions, average rating, token cost, p95 latency"> | <img src="screenshots/4-executive-summary.png" alt="Top 3 bugs and top 3 requests with supporting reviews"> |
| Crash mentions, average rating, equivalent token cost and p95 batch latency. | Top bugs and requests, each linked to the real reviews behind it, with a "Copy as Linear/Jira PRD" button. |

## How it works

```mermaid
flowchart LR
  A[Apple RSS reviews<br/>up to 10 pages] --> B[Prefilter]
  B --> C[Batch classify<br/>Gemini + JSON schema]
  C --> D{Quote is verbatim<br/>in the review?}
  D -->|yes| E[Classified reviews]
  D -->|no| F[Flagged as failed]
  E --> G[Summary<br/>top 3 bugs / top 3 requests]
  E --> H[Review table in the UI]
```

- **Prefilter** drops reviews that are too short, emoji-only, exact duplicates or near-duplicates (5-word shingles, Jaccard similarity), redacts `@handles` and caps text at 600 characters before it reaches the model.
- **Classification** uses a versioned prompt (`prompts/classify-v1.txt`) and a Zod schema converted to JSON schema, so the model must return valid structured output. 12 categories, 12 components, severity as an integer from 1 to 5.
- **Prompt-injection guard:** review text is treated as data, never as instructions.
- **Grounding check:** every classification includes a verbatim quote, and `validateQuote` rejects any quote that is not actually in the review.
- **Evidence-backed summary:** each top bug or request lists the review IDs behind it, and the counts are checked against real review IDs.
- **Rate-limit handling:** a request pacer enforces a minimum gap between calls and backs off on HTTP 429; batches are retried and malformed output is repaired. The run reports retries, repairs, token usage and latency.

## Stack
Next.js 15, React 19, TypeScript, Tailwind + shadcn/ui, `@google/genai`, Zod, Vitest.

## Run it

```bash
npm install
cp .env.example .env.local      # then add GEMINI_API_KEY
npm run dev                     # http://localhost:3000
npm test                        # prefilter, pacer and classify tests
```

| Variable | Purpose |
|---|---|
| `GEMINI_API_KEY` | Gemini API key |
| `GEMINI_MODEL` | Model name (see `.env.example`) |
| `GEMINI_MIN_GAP_MS` | Minimum gap between model calls (default 4000) |

Batch mode without the UI: `scripts/run-batch.ts` (args: `appId`, `country`, `sort`, `count`, `sample`).

