import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const { generateContent } = vi.hoisted(() => ({
  generateContent: vi.fn(),
}));

vi.mock("@google/genai", () => ({
  GoogleGenAI: class {
    models = { generateContent };
  },
  ThinkingLevel: { MINIMAL: "MINIMAL" },
}));

vi.mock("node:fs/promises", () => ({
  readFile: vi.fn().mockResolvedValue("system prompt"),
}));

const reviews = [
  { id: "1", textForModel: "the app crashes when I open it" },
  { id: "2", textForModel: "battery drains very fast" },
];

function geminiResponse(text: string) {
  return {
    text,
    usageMetadata: {
      promptTokenCount: 10,
      candidatesTokenCount: 5,
      totalTokenCount: 15,
    },
  };
}

function classification(reviewId: string, quote: string) {
  return {
    reviewId,
    category: "bug",
    severity: 3,
    component: "other",
    summary: "A short summary.",
    quote,
  };
}

function batch(...results: ReturnType<typeof classification>[]) {
  return JSON.stringify({ results });
}

let classifyBatch: (typeof import("./classify"))["classifyBatch"];

beforeAll(async () => {
  process.env.GEMINI_API_KEY = "test-key";
  process.env.GEMINI_MODEL = "test-model";
  process.env.GEMINI_MIN_GAP_MS = "0";
  ({ classifyBatch } = await import("./classify"));
});

beforeEach(() => {
  generateContent.mockReset();
});

describe("classifyBatch", () => {
  it("fails fast on 400 without retrying", async () => {
    generateContent.mockRejectedValueOnce(
      Object.assign(new Error("invalid API key"), { status: 400 }),
    );

    const result = await classifyBatch(reviews);

    expect(generateContent).toHaveBeenCalledTimes(1);
    expect(result.failed).toBe(true);
    expect(result.failedReviewIds).toEqual(["1", "2"]);
    expect(result.issues.join(" ")).toContain("HTTP 400");
    expect(result.issues.join(" ")).toContain("GEMINI_API_KEY");
  });

  it("fails fast on 403 without retrying", async () => {
    generateContent.mockRejectedValueOnce(
      Object.assign(new Error("forbidden"), { status: 403 }),
    );

    const result = await classifyBatch(reviews);

    expect(generateContent).toHaveBeenCalledTimes(1);
    expect(result.failed).toBe(true);
    expect(result.issues.join(" ")).toContain("HTTP 403");
  });

  it("retries a 500 response", async () => {
    generateContent
      .mockRejectedValueOnce(
        Object.assign(new Error("server error"), { status: 500 }),
      )
      .mockResolvedValueOnce(
        geminiResponse(
          batch(
            classification("1", "crashes when I open it"),
            classification("2", "battery drains very fast"),
          ),
        ),
      );

    const result = await classifyBatch(reviews);

    expect(generateContent).toHaveBeenCalledTimes(2);
    expect(result.failed).toBe(false);
    expect(result.results).toHaveLength(2);
  });

  it("extracts JSON from markdown fences without a repair call", async () => {
    generateContent.mockResolvedValueOnce(
      geminiResponse(
        `Here is the JSON:\n\`\`\`json\n${batch(
          classification("1", "crashes when I open it"),
          classification("2", "battery drains very fast"),
        )}\n\`\`\`\nDone.`,
      ),
    );

    const result = await classifyBatch(reviews);

    expect(generateContent).toHaveBeenCalledTimes(1);
    expect(result.failed).toBe(false);
    expect(result.results).toHaveLength(2);
  });

  it("repairs invalid JSON with one extra call", async () => {
    generateContent
      .mockResolvedValueOnce(geminiResponse("not json at all"))
      .mockResolvedValueOnce(
        geminiResponse(
          batch(
            classification("1", "crashes when I open it"),
            classification("2", "battery drains very fast"),
          ),
        ),
      );

    const result = await classifyBatch(reviews);

    expect(generateContent).toHaveBeenCalledTimes(2);
    expect(result.failed).toBe(false);
    expect(result.results).toHaveLength(2);
    expect(result.issues.join(" ")).toContain("not valid JSON");
  });

  it("marks the batch failed when repair is still invalid", async () => {
    generateContent
      .mockResolvedValueOnce(
        geminiResponse(JSON.stringify({ results: [{ reviewId: "1" }] })),
      )
      .mockResolvedValueOnce(
        geminiResponse(JSON.stringify({ results: [{ reviewId: "1" }] })),
      );

    const result = await classifyBatch(reviews);

    expect(generateContent).toHaveBeenCalledTimes(2);
    expect(result.failed).toBe(true);
    expect(result.results).toEqual([]);
    expect(result.failedReviewIds).toEqual(["1", "2"]);
    expect(result.issues.join(" ")).toContain("Batch marked as failed");
  });

  it("reclassifies only missing or quote-invalid reviews", async () => {
    generateContent
      .mockResolvedValueOnce(
        geminiResponse(
          batch(classification("1", "not present in the review text")),
        ),
      )
      .mockResolvedValueOnce(
        geminiResponse(
          batch(
            classification("1", "crashes when I open it"),
            classification("2", "battery drains very fast"),
          ),
        ),
      );

    const result = await classifyBatch(reviews);

    expect(generateContent).toHaveBeenCalledTimes(2);
    expect(result.failed).toBe(false);
    expect(result.results).toHaveLength(2);
    expect(result.recoveredReviewIds.sort()).toEqual(["1", "2"]);
    expect(result.failedReviewIds).toEqual([]);
    expect(result.usage.totalTokens).toBe(30);
  });

  it("reports recovery ids that are still invalid", async () => {
    generateContent
      .mockResolvedValueOnce(
        geminiResponse(
          batch(classification("1", "crashes when I open it")),
        ),
      )
      .mockResolvedValueOnce(
        geminiResponse(batch(classification("2", "not valid either"))),
      );

    const result = await classifyBatch(reviews);

    expect(generateContent).toHaveBeenCalledTimes(2);
    expect(result.failed).toBe(false);
    expect(result.recoveredReviewIds).toEqual([]);
    expect(result.failedReviewIds).toEqual(["2"]);
    expect(result.issues.join(" ")).toContain(
      "Missing reviewId from results: 2",
    );
  });
});
