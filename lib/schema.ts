import { z } from "zod";
import { zodToJsonSchema } from "zod-to-json-schema";

export const REVIEW_CATEGORIES = [
  "bug",
  "crash",
  "performance",
  "account_moderation",
  "login_access",
  "feature_request",
  "ads",
  "ui_ux",
  "privacy_safety",
  "billing",
  "praise",
  "other",
] as const;

export const REVIEW_COMPONENTS = [
  "auth_account",
  "feed",
  "messaging",
  "media_upload",
  "playback_audio",
  "notifications",
  "search",
  "payments",
  "ads",
  "performance",
  "ui",
  "other",
] as const;

export type ReviewCategory = (typeof REVIEW_CATEGORIES)[number];
export type ReviewComponent = (typeof REVIEW_COMPONENTS)[number];

export const ReviewClassification = z.object({
  reviewId: z
    .string()
    .describe(
      "The exact id of the review being classified, copied verbatim from the input review.",
    ),
  category: z
    .enum(REVIEW_CATEGORIES)
    .describe(
      "The single best-fitting category for the review. Use 'other' only when no listed category fits.",
    ),
  severity: z
    .number()
    .int()
    .min(1)
    .max(5)
    .describe(
      "Integer from 1 to 5. 1 = trivial issue or pure praise; 2 = minor annoyance; 3 = real annoyance; 4 = serious issue affecting a core task; 5 = blocks use or loses account/data.",
    ),
  component: z
    .enum(REVIEW_COMPONENTS)
    .describe(
      "The product area the review is about. Use 'other' when the review does not clearly map to a listed component.",
    ),
  summary: z
    .string()
    .max(140)
    .describe(
      "A single-sentence summary of the review, at most 140 characters.",
    ),
  quote: z
    .string()
    .max(200)
    .describe(
      "A verbatim snippet copied exactly from the review text, at most 200 characters.",
    ),
});

export const ClassificationBatch = z.object({
  results: z
    .array(ReviewClassification)
    .describe("One classification per input review."),
});

export type ReviewClassification = z.infer<typeof ReviewClassification>;
export type ClassificationBatch = z.infer<typeof ClassificationBatch>;

export type GeminiSchema = Record<string, unknown>;

const UNSUPPORTED_KEYS = new Set([
  "$schema",
  "additionalProperties",
  "$ref",
  "definitions",
  "$defs",
]);

function stripUnsupported(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(stripUnsupported);
  }

  if (value && typeof value === "object") {
    const result: Record<string, unknown> = {};

    for (const [key, child] of Object.entries(value)) {
      if (UNSUPPORTED_KEYS.has(key)) continue;
      result[key] = stripUnsupported(child);
    }

    return result;
  }

  return value;
}

export function toGeminiSchema(schema: z.ZodTypeAny): GeminiSchema {
  const jsonSchema = zodToJsonSchema(schema, {
    $refStrategy: "none",
    target: "jsonSchema7",
  });

  return stripUnsupported(jsonSchema) as GeminiSchema;
}

function collapseWhitespace(value: string): string {
  return value.toLowerCase().replace(/\s+/g, " ").trim();
}

export function validateQuote(
  classification: Pick<ReviewClassification, "quote">,
  sourceText: string,
): boolean {
  if (
    typeof classification?.quote !== "string" ||
    typeof sourceText !== "string"
  ) {
    return false;
  }

  const quote = collapseWhitespace(classification.quote);
  if (quote.length === 0) return false;

  return collapseWhitespace(sourceText).includes(quote);
}
