import { NextRequest } from "next/server";
import { GET } from "../app/api/fetch-reviews/route";
import {
  classifyBatch,
  type ClassifyBatchUsage,
} from "./classify";
import { GEMINI_MODEL } from "./config";
import type { PrefilterStats } from "./prefilter";
import {
  validateQuote,
  type ReviewClassification,
} from "./schema";

export type PipelineSort = "mostrecent" | "mosthelpful";
export type PipelineSample = "first" | "spread";
export type PipelinePhase = "fetching" | "filtering" | "classifying";

export type PipelineParams = {
  appId: string;
  country: string;
  sort: PipelineSort;
  count: number;
  sample?: PipelineSample;
  // If provided, the pipeline classifies these (already fetched and cleaned)
  // reviews instead of fetching from Apple again.
  preFetched?: {
    reviews: FetchedReview[];
    fetched: number;
    kept: number;
  };
};

export type PipelineClassification = Pick<
  ReviewClassification,
  "category" | "severity" | "component" | "summary" | "quote"
>;

export type PipelineReview = {
  reviewId: string;
  rating: number;
  date: string;
  version: string;
  title: string;
  body: string;
  classification: PipelineClassification | null;
  failed: boolean;
};

export type PipelineMeta = {
  appId: string;
  country: string;
  sort: PipelineSort;
  sample: PipelineSample;
  model: string;
  promptVersion: string;
  fetched: number;
  kept: number;
  total: number;
  classified: number;
  failed: number;
  tokens: {
    prompt: number;
    output: number;
    total: number;
  };
  totalLatencyMs: number;
  retried429Count: number;
  repairedBatches: number;
};

export type PipelineEvent =
  | { type: "phase"; phase: PipelinePhase; message: string }
  | {
      type: "start";
      fetched: number;
      kept: number;
      total: number;
      batches: number;
    }
  | {
      type: "batch";
      index: number;
      of: number;
      reviews: PipelineReview[];
      usage: ClassifyBatchUsage;
      latencyMs: number;
      retried429Count: number;
      repaired: boolean;
      failed: boolean;
      failedReviewIds: string[];
      issues: string[];
    }
  | { type: "error"; message: string; fatal: boolean }
  | { type: "done"; meta: PipelineMeta };

export type FetchedReview = {
  id: string;
  rating: number;
  title: string;
  text: string;
  version: string;
  date: string;
  helpfulness: number;
  textForModel: string;
};

type FetchResponse = {
  reviews: FetchedReview[];
  stats: PrefilterStats;
  metadata: {
    pagesFetched: number;
    totalReviews: number;
    stoppedReason: string;
  };
  error?: string;
};

const BATCH_SIZE = 25;
const PROMPT_VERSION = "classify-v1";
const EMPTY_USAGE: ClassifyBatchUsage = {
  promptTokens: 0,
  outputTokens: 0,
  totalTokens: 0,
};

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function redactSecrets(value: string): string {
  const apiKey = process.env.GEMINI_API_KEY;
  return apiKey ? value.split(apiKey).join("[redacted]") : value;
}

function addUsage(
  left: ClassifyBatchUsage,
  right: ClassifyBatchUsage,
): ClassifyBatchUsage {
  return {
    promptTokens: left.promptTokens + right.promptTokens,
    outputTokens: left.outputTokens + right.outputTokens,
    totalTokens: left.totalTokens + right.totalTokens,
  };
}

function throwIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;

  const error = new Error("Pipeline aborted.");
  error.name = "AbortError";
  throw error;
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

function selectReviews(
  reviews: FetchedReview[],
  count: number,
  sample: PipelineSample,
): FetchedReview[] {
  const target = Math.min(count, reviews.length);
  if (target <= 0) {
    return [];
  }

  if (sample === "first") {
    return reviews.slice(0, target);
  }

  if (target === 1) {
    return [reviews[0]];
  }

  const step = (reviews.length - 1) / (target - 1);
  return Array.from({ length: target }, (_, index) => {
    return reviews[Math.round(index * step)];
  });
}

async function fetchReviews(params: PipelineParams): Promise<FetchResponse> {
  const url = new URL("http://localhost/api/fetch-reviews");
  url.searchParams.set("appId", params.appId);
  url.searchParams.set("country", params.country);
  url.searchParams.set("sort", params.sort);

  const response = await GET(new NextRequest(url.toString()));
  const data = (await response.json()) as FetchResponse;

  if (!response.ok) {
    throw new Error(
      data.error ?? `Failed to fetch reviews (${response.status}).`,
    );
  }

  return data;
}

function buildReviews(
  reviews: FetchedReview[],
  results: ReviewClassification[],
): PipelineReview[] {
  const resultsById = new Map(
    results.map((result) => [result.reviewId, result]),
  );

  return reviews.map((review) => {
    const result = resultsById.get(review.id);
    const quoteValid = result
      ? validateQuote(result, review.textForModel)
      : false;

    return {
      reviewId: review.id,
      rating: review.rating,
      date: review.date,
      version: review.version,
      title: review.title,
      body: review.text,
      classification:
        result && quoteValid
          ? {
              category: result.category,
              severity: result.severity,
              component: result.component,
              summary: result.summary,
              quote: result.quote,
            }
          : null,
      failed: !result || !quoteValid,
    };
  });
}

export async function* runPipeline(
  params: PipelineParams,
  signal?: AbortSignal,
): AsyncGenerator<PipelineEvent> {
  throwIfAborted(signal);

  const sample = params.sample ?? "spread";

  let allReviews: FetchedReview[];
  let fetchedCount: number;
  let keptCount: number;

  if (params.preFetched) {
    // The caller already fetched and cleaned these reviews: don't fetch again.
    allReviews = params.preFetched.reviews;
    fetchedCount = params.preFetched.fetched;
    keptCount = params.preFetched.kept;
  } else {
    yield {
      type: "phase",
      phase: "fetching",
      message: "Fetching App Store reviews.",
    };

    let data: FetchResponse;
    try {
      data = await fetchReviews(params);
    } catch (error) {
      if (signal?.aborted || isAbortError(error)) {
        throwIfAborted(signal);
        throw error;
      }

      yield {
        type: "error",
        message: redactSecrets(errorMessage(error)),
        fatal: true,
      };
      return;
    }

    allReviews = data.reviews;
    fetchedCount = data.stats.fetched;
    keptCount = data.stats.kept;
  }

  throwIfAborted(signal);

  yield {
    type: "phase",
    phase: "filtering",
    message: "Selecting reviews for classification.",
  };

  const selected = selectReviews(allReviews, params.count, sample);
  if (selected.length === 0) {
    yield {
      type: "error",
      message: "No kept reviews to classify.",
      fatal: true,
    };
    return;
  }

  const totalBatches = Math.ceil(selected.length / BATCH_SIZE);

  yield {
    type: "start",
    fetched: fetchedCount,
    kept: keptCount,
    total: selected.length,
    batches: totalBatches,
  };

  yield {
    type: "phase",
    phase: "classifying",
    message: "Classifying reviews with Gemini.",
  };

  let usage = { ...EMPTY_USAGE };
  let totalLatencyMs = 0;
  let retried429Count = 0;
  let repairedBatches = 0;
  let failed = 0;

  for (let batchIndex = 0; batchIndex < totalBatches; batchIndex += 1) {
    throwIfAborted(signal);

    const batch = selected.slice(
      batchIndex * BATCH_SIZE,
      (batchIndex + 1) * BATCH_SIZE,
    );
    const batchNumber = batchIndex + 1;

    try {
      const classification = await classifyBatch(
        batch.map((review) => ({
          id: review.id,
          textForModel: review.textForModel,
        })),
      );

      const reviews = buildReviews(batch, classification.results);
      failed += reviews.filter((review) => review.failed).length;

      usage = addUsage(usage, classification.usage);
      totalLatencyMs += classification.latencyMs;
      retried429Count += classification.retried429Count;
      repairedBatches += classification.repairedBatches;

      yield {
        type: "batch",
        index: batchNumber,
        of: totalBatches,
        reviews,
        usage: classification.usage,
        latencyMs: Math.round(classification.latencyMs),
        retried429Count: classification.retried429Count,
        repaired: classification.repairedBatches > 0,
        failed: classification.failed,
        failedReviewIds: classification.failedReviewIds,
        issues: classification.issues.map(redactSecrets),
      };

      if (classification.fatal) {
        yield {
          type: "error",
          message: redactSecrets(
            classification.issues[0] ??
              "Gemini classification failed with a fatal error.",
          ),
          fatal: true,
        };
        return;
      }

      if (classification.failed) {
        yield {
          type: "error",
          message: redactSecrets(
            classification.issues[0] ?? "Batch classification failed.",
          ),
          fatal: false,
        };
      }
    } catch (error) {
      if (signal?.aborted || isAbortError(error)) {
        throwIfAborted(signal);
        throw error;
      }

      yield {
        type: "error",
        message: redactSecrets(errorMessage(error)),
        fatal: true,
      };
      return;
    }
  }

  yield {
    type: "done",
    meta: {
      appId: params.appId,
      country: params.country,
      sort: params.sort,
      sample,
      model: GEMINI_MODEL,
      promptVersion: PROMPT_VERSION,
      fetched: fetchedCount,
      kept: keptCount,
      total: selected.length,
      classified: selected.length - failed,
      failed,
      tokens: {
        prompt: usage.promptTokens,
        output: usage.outputTokens,
        total: usage.totalTokens,
      },
      totalLatencyMs: Math.round(totalLatencyMs),
      retried429Count,
      repairedBatches,
    },
  };
}
