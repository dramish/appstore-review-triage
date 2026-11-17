import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { NextRequest } from "next/server";
import { GET } from "../app/api/fetch-reviews/route";
import { classifyBatch } from "../lib/classify";
import { validateQuote } from "../lib/schema";

const DEFAULT_APP_ID = "389801252";
const DEFAULT_COUNTRY = "in";
const DEFAULT_SORT = "mostrecent";
const BATCH_SIZE = 25;

type FetchResponse = {
  reviews: Array<{ id: string; textForModel: string; rating: number }>;
  stats: unknown;
  error?: string;
};

async function main() {
  const [
    appId = DEFAULT_APP_ID,
    country = DEFAULT_COUNTRY,
    sort = DEFAULT_SORT,
  ] = process.argv.slice(2);

  const url = new URL("http://localhost/api/fetch-reviews");
  url.searchParams.set("appId", appId);
  url.searchParams.set("country", country);
  url.searchParams.set("sort", sort);

  const response = await GET(new NextRequest(url.toString()));
  const data = (await response.json()) as FetchResponse;

  if (!response.ok) {
    throw new Error(
      data.error ?? `Failed to fetch reviews (${response.status}).`,
    );
  }

  const selected = data.reviews.slice(0, BATCH_SIZE);
  if (selected.length === 0) {
    throw new Error("No kept reviews to classify.");
  }

  const classification = await classifyBatch(selected);
  const reviewsById = new Map(selected.map((review) => [review.id, review]));

  const rows = classification.results.map((result) => {
    const review = reviewsById.get(result.reviewId);
    return {
      id: result.reviewId,
      category: result.category,
      severity: result.severity,
      component: result.component,
      summary: result.summary,
      quoteValid: review ? validateQuote(result, review.textForModel) : false,
    };
  });

  console.table(rows);
  console.log(
    `Tokens: prompt=${classification.usage.promptTokens}, output=${classification.usage.outputTokens}, total=${classification.usage.totalTokens}`,
  );
  console.log(`Latency: ${Math.round(classification.latencyMs)} ms`);
  console.log(`Batch failed: ${classification.failed}`);
  console.log(
    `Recovered reviewIds (${classification.recoveredReviewIds.length}): ${
      classification.recoveredReviewIds.join(", ") || "none"
    }`,
  );
  console.log(
    `Failed reviewIds (${classification.failedReviewIds.length}): ${
      classification.failedReviewIds.join(", ") || "none"
    }`,
  );
  console.log(`Issues (${classification.issues.length}):`);
  for (const issue of classification.issues) {
    console.log(`  - ${issue}`);
  }

  const output = {
    appId,
    country,
    sort,
    fetchStats: data.stats,
    input: selected,
    results: rows,
    issues: classification.issues,
    usage: classification.usage,
    latencyMs: classification.latencyMs,
    failed: classification.failed,
    recoveredReviewIds: classification.recoveredReviewIds,
    failedReviewIds: classification.failedReviewIds,
  };

  const outputDir = path.join(process.cwd(), "data");
  await mkdir(outputDir, { recursive: true });
  const outputPath = path.join(outputDir, "batch-25.json");
  await writeFile(outputPath, `${JSON.stringify(output, null, 2)}\n`, "utf8");
  console.log(`Saved ${path.relative(process.cwd(), outputPath)}`);
}

void main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
