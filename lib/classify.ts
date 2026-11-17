import { readFile } from "node:fs/promises";
import path from "node:path";
import { GoogleGenAI, ThinkingLevel } from "@google/genai";
import { GEMINI_MODEL } from "./config";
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
};

const PROMPT_PATH = path.join(process.cwd(), "prompts", "classify-v1.txt");
const EMPTY_USAGE: ClassifyBatchUsage = {
  promptTokens: 0,
  outputTokens: 0,
  totalTokens: 0,
};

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

export async function classifyBatch(
  reviews: ClassificationInput[],
): Promise<ClassifyBatchResult> {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error("GEMINI_API_KEY is not set in the environment.");
  }

  const systemInstruction = await readFile(PROMPT_PATH, "utf8");
  const ai = new GoogleGenAI({ apiKey });
  const startedAt = performance.now();

  let responseText: string | undefined;
  let usage = EMPTY_USAGE;

  try {
    const response = await ai.models.generateContent({
      model: GEMINI_MODEL,
      contents: reviews.map(formatReview).join("\n"),
      config: {
        systemInstruction,
        temperature: 0,
        responseMimeType: "application/json",
        responseSchema: toGeminiSchema(ClassificationBatch),
        thinkingConfig: { thinkingLevel: ThinkingLevel.MINIMAL },
      },
    });

    responseText = response.text;
    usage = toUsage(response.usageMetadata);
  } catch (error) {
    return {
      results: [],
      issues: [
        `Gemini request failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      ],
      usage,
      latencyMs: performance.now() - startedAt,
    };
  }

  const latencyMs = performance.now() - startedAt;

  if (!responseText) {
    return {
      results: [],
      issues: ["Gemini returned an empty response."],
      usage,
      latencyMs,
    };
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(responseText);
  } catch (error) {
    return {
      results: [],
      issues: [
        `Gemini response was not valid JSON: ${
          error instanceof Error ? error.message : String(error)
        }`,
      ],
      usage,
      latencyMs,
    };
  }

  const parsed = ClassificationBatch.safeParse(parsedJson);
  if (!parsed.success) {
    return {
      results: [],
      issues: [
        `Gemini response failed schema validation: ${parsed.error.message}`,
      ],
      usage,
      latencyMs,
    };
  }

  return {
    results: parsed.data.results,
    issues: collectIssues(parsed.data.results, reviews),
    usage,
    latencyMs,
  };
}
