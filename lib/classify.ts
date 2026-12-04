import { readFile } from "node:fs/promises";
import path from "node:path";
import { GoogleGenAI, ThinkingLevel } from "@google/genai";
import pRetry from "p-retry";
import { GEMINI_MODEL } from "./config";
import {
  noteRateLimit,
  noteRequestSuccess,
  parseRetryAfterSeconds,
  waitForRequestSlot,
} from "./pacer";
import {
  ClassificationBatch,
  toGeminiSchema,
  validateQuote,
  type ReviewClassification,
} from "./schema";

export type ClassificationInput = {
  id: string;
  textForModel: string;
};

export type ClassifyBatchUsage = {
  promptTokens: number;
  outputTokens: number;
  totalTokens: number;
};

export type ClassifyBatchResult = {
  results: ReviewClassification[];
  issues: string[];
  usage: ClassifyBatchUsage;
  latencyMs: number;
  failed: boolean;
  fatal: boolean;
  recoveredReviewIds: string[];
  failedReviewIds: string[];
  retried429Count: number;
  repairedBatches: number;
};

type SingleBatchResult = {
  results: ReviewClassification[];
  pipelineIssues: string[];
  usage: ClassifyBatchUsage;
  failed: boolean;
  fatal: boolean;
  retried429Count: number;
  repaired: boolean;
};

type BatchMetrics = {
  retried429Count: number;
  repaired: boolean;
  fatal: boolean;
};

type RetryAfterTracker = {
  retryAfterSeconds?: number;
};

type GeneratedContent = {
  text: string;
  usage: ClassifyBatchUsage;
};

const PROMPT_PATH = path.join(process.cwd(), "prompts", "classify-v1.txt");
const REQUEST_TIMEOUT_MS = 30_000;
const MAX_RETRIES = 4;
const RETRYABLE_STATUSES = new Set([429, 500, 503]);
const FATAL_STATUSES = new Set([400, 401, 403, 404]);
const NETWORK_ERROR_CODES = new Set([
  "ECONNABORTED",
  "ECONNREFUSED",
  "ECONNRESET",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ETIMEDOUT",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_SOCKET",
]);
const EMPTY_USAGE: ClassifyBatchUsage = {
  promptTokens: 0,
  outputTokens: 0,
  totalTokens: 0,
};

class FatalGeminiError extends Error {
  readonly status?: number;

  constructor(message: string, status?: number) {
    super(message);
    this.name = "FatalGeminiError";
    this.status = status;
  }
}

function isFatalGeminiError(error: unknown): boolean {
  return error instanceof FatalGeminiError;
}

function escapeReviewTags(text: string): string {
  return text.replace(/<\/?review/gi, "[tag]");
}

function formatReview(review: ClassificationInput): string {
  return `<review id="${review.id}">${escapeReviewTags(review.textForModel)}</review>`;
}

function toUsage(
  usageMetadata:
    | {
        promptTokenCount?: number;
        candidatesTokenCount?: number;
        totalTokenCount?: number;
      }
    | undefined,
): ClassifyBatchUsage {
  return {
    promptTokens: usageMetadata?.promptTokenCount ?? 0,
    outputTokens: usageMetadata?.candidatesTokenCount ?? 0,
    totalTokens: usageMetadata?.totalTokenCount ?? 0,
  };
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

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function getHttpStatus(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null || !("status" in error)) {
    return undefined;
  }

  const status = (error as { status?: unknown }).status;
  return typeof status === "number" ? status : undefined;
}

function getErrorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) {
    return undefined;
  }

  const code = (error as { code?: unknown }).code;
  if (typeof code === "string") {
    return code;
  }

  return getErrorCode((error as { cause?: unknown }).cause);
}

function isNetworkOrTimeoutError(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }

  const code = getErrorCode(error);
  if (code && NETWORK_ERROR_CODES.has(code)) {
    return true;
  }

  if (error.name === "TimeoutError" || error.name === "AbortError") {
    return true;
  }

  return /fetch failed|failed to fetch|load failed|network|socket hang up|other side closed|terminated|timed? ?out|timeout|aborted|ECONN|ENOTFOUND|EAI_AGAIN|UND_ERR/i.test(
    `${error.name} ${error.message}`,
  );
}

function isRetryableError(error: unknown): boolean {
  const status = getHttpStatus(error);
  if (status !== undefined && status >= 400) {
    return RETRYABLE_STATUSES.has(status);
  }

  return isNetworkOrTimeoutError(error);
}

function failFastMessage(error: unknown): string {
  const status = getHttpStatus(error);
  return `Gemini request failed with HTTP ${status}. Check GEMINI_API_KEY and GEMINI_MODEL (${GEMINI_MODEL}); the API key or model name may be invalid. Original error: ${errorMessage(error)}`;
}

function extractFirstJsonObject(text: string): string | undefined {
  const start = text.indexOf("{");
  if (start === -1) {
    return undefined;
  }

  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let index = start; index < text.length; index += 1) {
    const character = text[index];

    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (character === "\\") {
        escaped = true;
      } else if (character === '"') {
        inString = false;
      }
      continue;
    }

    if (character === '"') {
      inString = true;
    } else if (character === "{") {
      depth += 1;
    } else if (character === "}") {
      depth -= 1;
      if (depth === 0) {
        return text.slice(start, index + 1);
      }
    }
  }

  return undefined;
}

function parseJsonLoose(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    // Fall through to markdown/extra-text cleanup.
  }

  const unfenced = text.replace(/```(?:json)?/gi, "").replace(/```/g, "");
  const candidate = extractFirstJsonObject(unfenced);
  if (!candidate) {
    throw new Error("No JSON object found in the response text.");
  }

  return JSON.parse(candidate);
}

function collectIssues(
  results: ReviewClassification[],
  reviews: ClassificationInput[],
): string[] {
  const issues: string[] = [];

  if (results.length !== reviews.length) {
    issues.push(
      `Result count mismatch: expected ${reviews.length}, got ${results.length}.`,
    );
  }

  const inputIds = new Set(reviews.map((review) => review.id));
  const resultIds = new Set(results.map((result) => result.reviewId));

  for (const result of results) {
    if (!inputIds.has(result.reviewId)) {
      issues.push(`Unknown reviewId in results: ${result.reviewId}.`);
    }
  }

  for (const review of reviews) {
    if (!resultIds.has(review.id)) {
      issues.push(`Missing reviewId from results: ${review.id}.`);
    }
  }

  const outOfOrder = results.some((result, index) => {
    const input = reviews[index];
    return input ? result.reviewId !== input.id : false;
  });
  if (outOfOrder) {
    issues.push("Results are out of order relative to the input reviews.");
  }

  const reviewsById = new Map(reviews.map((review) => [review.id, review]));
  for (const result of results) {
    const review = reviewsById.get(result.reviewId);
    if (review && !validateQuote(result, review.textForModel)) {
      issues.push(
        `Quote for review ${result.reviewId} is not a verbatim substring of the review text.`,
      );
    }
  }

  return issues;
}

function createTrackingFetch(tracker: RetryAfterTracker): typeof fetch {
  return async (input, init) => {
    const response = await fetch(input, init);

    if (response.status === 429) {
      const retryAfterSeconds = parseRetryAfterSeconds(
        response.headers.get("retry-after"),
      );
      if (retryAfterSeconds !== undefined) {
        tracker.retryAfterSeconds = retryAfterSeconds;
      }
    }

    return response;
  };
}

function contentTypeConfig(systemInstruction: string) {
  return {
    systemInstruction,
    temperature: 0,
    responseMimeType: "application/json",
    responseSchema: toGeminiSchema(ClassificationBatch),
    thinkingConfig: { thinkingLevel: ThinkingLevel.MINIMAL },
  };
}

async function generateWithRetry(
  ai: GoogleGenAI,
  contents: string,
  systemInstruction: string,
  tracker: RetryAfterTracker,
  metrics: BatchMetrics,
): Promise<GeneratedContent> {
  return pRetry(
    async () => {
      tracker.retryAfterSeconds = undefined;
      await waitForRequestSlot();

      try {
        const response = await ai.models.generateContent({
          model: GEMINI_MODEL,
          contents,
          config: contentTypeConfig(systemInstruction),
        });

        noteRequestSuccess();
        return {
          text: response.text ?? "",
          usage: toUsage(response.usageMetadata),
        };
      } catch (error) {
        const status = getHttpStatus(error);
        if (status !== undefined && FATAL_STATUSES.has(status)) {
          throw new FatalGeminiError(failFastMessage(error), status);
        }
        throw error;
      }
    },
    {
      retries: MAX_RETRIES,
      minTimeout: 1_000,
      factor: 2,
      maxTimeout: 60_000,
      randomize: true,
      onFailedAttempt: ({ error, retriesLeft }) => {
        if (getHttpStatus(error) === 429) {
          noteRateLimit(tracker.retryAfterSeconds);
          if (retriesLeft > 0) {
            metrics.retried429Count += 1;
          }
        }
      },
      shouldRetry: ({ error }) => isRetryableError(error),
    },
  );
}

async function generateOnce(
  ai: GoogleGenAI,
  contents: string,
  systemInstruction: string,
  tracker: RetryAfterTracker,
): Promise<GeneratedContent> {
  tracker.retryAfterSeconds = undefined;
  await waitForRequestSlot();

  try {
    const response = await ai.models.generateContent({
      model: GEMINI_MODEL,
      contents,
      config: contentTypeConfig(systemInstruction),
    });

    noteRequestSuccess();
    return {
      text: response.text ?? "",
      usage: toUsage(response.usageMetadata),
    };
  } catch (error) {
    const status = getHttpStatus(error);
    if (status === 429) {
      noteRateLimit(tracker.retryAfterSeconds);
    }
    if (status !== undefined && FATAL_STATUSES.has(status)) {
      throw new FatalGeminiError(failFastMessage(error), status);
    }
    throw error;
  }
}

async function repairJson(
  ai: GoogleGenAI,
  reviews: ClassificationInput[],
  invalidOutput: string,
  validationErrors: string,
  systemInstruction: string,
  tracker: RetryAfterTracker,
): Promise<{ content?: GeneratedContent; error?: string; fatal?: boolean }> {
  const contents = [
    "Your previous response could not be validated. Return corrected JSON only, with no markdown, code fences, or commentary.",
    "Original reviews:",
    reviews.map(formatReview).join("\n"),
    "Previous invalid response:",
    invalidOutput || "(empty response)",
    "Validation errors:",
    validationErrors,
  ].join("\n\n");

  try {
    const content = await generateOnce(
      ai,
      contents,
      systemInstruction,
      tracker,
    );
    return { content };
  } catch (error) {
    return {
      error: errorMessage(error),
      fatal: isFatalGeminiError(error),
    };
  }
}

async function classifyReviews(
  reviews: ClassificationInput[],
  ai: GoogleGenAI,
  systemInstruction: string,
  tracker: RetryAfterTracker,
): Promise<SingleBatchResult> {
  const pipelineIssues: string[] = [];
  const metrics: BatchMetrics = {
    retried429Count: 0,
    repaired: false,
    fatal: false,
  };
  let usage = { ...EMPTY_USAGE };

  let generated: GeneratedContent;
  try {
    generated = await generateWithRetry(
      ai,
      reviews.map(formatReview).join("\n"),
      systemInstruction,
      tracker,
      metrics,
    );
  } catch (error) {
    return {
      results: [],
      pipelineIssues: [`Gemini request failed: ${errorMessage(error)}`],
      usage,
      failed: true,
      ...metrics,
      fatal: isFatalGeminiError(error),
    };
  }

  usage = addUsage(usage, generated.usage);

  if (!generated.text.trim()) {
    pipelineIssues.push("Gemini returned an empty response.");
  }

  let parsed: ReturnType<typeof ClassificationBatch.safeParse> | undefined;
  let validationErrors: string | undefined;

  try {
    parsed = ClassificationBatch.safeParse(parseJsonLoose(generated.text));
  } catch (error) {
    validationErrors = `Response was not valid JSON: ${errorMessage(error)}`;
  }

  if (parsed && !parsed.success) {
    validationErrors = `Response failed schema validation: ${parsed.error.message}`;
  }

  if (!parsed || !parsed.success) {
    metrics.repaired = true;
    pipelineIssues.push(validationErrors ?? "Response was invalid.");

    const repair = await repairJson(
      ai,
      reviews,
      generated.text,
      validationErrors ?? "Unknown validation error.",
      systemInstruction,
      tracker,
    );

    if (repair.content) {
      usage = addUsage(usage, repair.content.usage);
    }
    if (repair.error) {
      pipelineIssues.push(`Repair call failed: ${repair.error}`);
    }
    if (repair.fatal) {
      metrics.fatal = true;
    }

    if (repair.content) {
      try {
        const repairedParsed = ClassificationBatch.safeParse(
          parseJsonLoose(repair.content.text),
        );
        if (repairedParsed.success) {
          parsed = repairedParsed;
        } else {
          pipelineIssues.push(
            `Repair response failed schema validation: ${repairedParsed.error.message}`,
          );
        }
      } catch (error) {
        pipelineIssues.push(
          `Repair response was not valid JSON: ${errorMessage(error)}`,
        );
      }
    }
  }

  if (!parsed || !parsed.success) {
    pipelineIssues.push("Batch marked as failed after one repair attempt.");
    return {
      results: [],
      pipelineIssues,
      usage,
      failed: true,
      ...metrics,
    };
  }

  return {
    results: parsed.data.results,
    pipelineIssues,
    usage,
    failed: false,
    ...metrics,
  };
}

function mergeResults(
  mainResults: ReviewClassification[],
  recoveredResults: Map<string, ReviewClassification>,
  reviews: ClassificationInput[],
): ReviewClassification[] {
  const resultsById = new Map(
    mainResults.map((result) => [result.reviewId, result]),
  );

  for (const [reviewId, result] of recoveredResults) {
    resultsById.set(reviewId, result);
  }

  const ordered: ReviewClassification[] = [];
  for (const review of reviews) {
    const result = resultsById.get(review.id);
    if (result) {
      ordered.push(result);
      resultsById.delete(review.id);
    }
  }

  for (const result of resultsById.values()) {
    ordered.push(result);
  }

  return ordered;
}

export async function classifyBatch(
  reviews: ClassificationInput[],
): Promise<ClassifyBatchResult> {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error("GEMINI_API_KEY is not set in the environment.");
  }

  const systemInstruction = await readFile(PROMPT_PATH, "utf8");
  const tracker: RetryAfterTracker = {};
  const ai = new GoogleGenAI({
    apiKey,
    httpOptions: {
      timeout: REQUEST_TIMEOUT_MS,
      fetch: createTrackingFetch(tracker),
    },
  });
  const startedAt = performance.now();

  const main = await classifyReviews(reviews, ai, systemInstruction, tracker);

  if (main.failed) {
    return {
      results: [],
      issues: main.pipelineIssues,
      usage: main.usage,
      latencyMs: performance.now() - startedAt,
      failed: true,
      fatal: main.fatal,
      recoveredReviewIds: [],
      failedReviewIds: reviews.map((review) => review.id),
      retried429Count: main.retried429Count,
      repairedBatches: main.repaired ? 1 : 0,
    };
  }

  const reviewsById = new Map(reviews.map((review) => [review.id, review]));
  const resultById = new Map(
    main.results.map((result) => [result.reviewId, result]),
  );

  const affectedIds = new Set<string>();
  for (const review of reviews) {
    if (!resultById.has(review.id)) {
      affectedIds.add(review.id);
    }
  }
  for (const result of main.results) {
    const review = reviewsById.get(result.reviewId);
    if (review && !validateQuote(result, review.textForModel)) {
      affectedIds.add(result.reviewId);
    }
  }

  const affectedReviews = reviews.filter((review) =>
    affectedIds.has(review.id),
  );

  if (affectedReviews.length === 0) {
    return {
      results: main.results,
      issues: [
        ...main.pipelineIssues,
        ...collectIssues(main.results, reviews),
      ],
      usage: main.usage,
      latencyMs: performance.now() - startedAt,
      failed: false,
      fatal: false,
      recoveredReviewIds: [],
      failedReviewIds: [],
      retried429Count: main.retried429Count,
      repairedBatches: main.repaired ? 1 : 0,
    };
  }

  const recovery = await classifyReviews(
    affectedReviews,
    ai,
    systemInstruction,
    tracker,
  );

  const recoveredResults = new Map<string, ReviewClassification>();
  for (const result of recovery.results) {
    const review = reviewsById.get(result.reviewId);
    if (
      review &&
      affectedIds.has(result.reviewId) &&
      validateQuote(result, review.textForModel)
    ) {
      recoveredResults.set(result.reviewId, result);
    }
  }

  const recoveredReviewIds = reviews
    .filter((review) => recoveredResults.has(review.id))
    .map((review) => review.id);
  const failedReviewIds = reviews
    .filter(
      (review) =>
        affectedIds.has(review.id) && !recoveredResults.has(review.id),
    )
    .map((review) => review.id);
  const results = mergeResults(main.results, recoveredResults, reviews);

  const issues = [
    ...main.pipelineIssues,
    ...recovery.pipelineIssues.map((issue) => `Recovery batch: ${issue}`),
    ...collectIssues(results, reviews),
  ];

  return {
    results,
    issues,
    usage: addUsage(main.usage, recovery.usage),
    latencyMs: performance.now() - startedAt,
    failed: false,
    fatal: false,
    recoveredReviewIds,
    failedReviewIds,
    retried429Count: main.retried429Count + recovery.retried429Count,
    repairedBatches: main.repaired || recovery.repaired ? 1 : 0,
  };
}
