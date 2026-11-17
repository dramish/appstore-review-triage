import { describe, expect, it } from "vitest";
import { prefilterReviews } from "./prefilter";

function review(
  text: string,
  title = "Some review title",
  extra: { helpfulness?: number; date?: string } = {},
) {
  return { id: text, title, text, ...extra };
}

describe("prefilterReviews", () => {
  it("drops reviews that are too short", () => {
    const result = prefilterReviews([review("Too short")]);

    expect(result.reviews).toHaveLength(0);
    expect(result.stats.droppedReasons.tooShort).toBe(1);
  });

  it("drops emoji-only reviews", () => {
    const result = prefilterReviews([review("😀😀😀😀😀😀😀😀")]);

    expect(result.reviews).toHaveLength(0);
    expect(result.stats.droppedReasons.emojiOnly).toBe(1);
  });

  it("drops punctuation-only reviews", () => {
    const result = prefilterReviews([review("!!!!!!!!!!!!!!!!!!!!")]);

    expect(result.reviews).toHaveLength(0);
    expect(result.stats.droppedReasons.emojiOnly).toBe(1);
  });

  it("drops duplicates after normalizing whitespace and case", () => {
    const result = prefilterReviews([
      review("This app is genuinely useful and stable", "Great app"),
      review("  this APP is genuinely   useful and stable  ", "Great app"),
    ]);

    expect(result.reviews).toHaveLength(1);
    expect(result.stats.fetched).toBe(2);
    expect(result.stats.kept).toBe(1);
    expect(result.stats.droppedReasons.duplicate).toBe(1);
  });

  it("keeps a normal review", () => {
    const result = prefilterReviews([
      review("This app is genuinely useful and stable", "Great app"),
    ]);

    expect(result.reviews).toHaveLength(1);
    expect(result.stats.dropped).toBe(0);
    expect(result.stats.signalRatio).toBe(1);
  });

  it("drops near-duplicates and keeps the higher-helpfulness review", () => {
    const result = prefilterReviews([
      review(
        "the app crashes every time i open the feed and lose my place",
        "Crash",
        { helpfulness: 1, date: "2026-01-01" },
      ),
      review(
        "the app crashes every time i open the feed and lose my data",
        "Crash",
        { helpfulness: 10, date: "2026-01-02" },
      ),
    ]);

    expect(result.reviews).toHaveLength(1);
    expect(result.stats.droppedReasons.nearDuplicate).toBe(1);
    expect(result.reviews[0].textForModel).toContain("data");
  });

  it("keeps distinct reviews", () => {
    const result = prefilterReviews([
      review("the app crashes every time i open the feed and lose my place"),
      review("billing charged my card twice and support has not replied yet"),
    ]);

    expect(result.reviews).toHaveLength(2);
    expect(result.stats.droppedReasons.nearDuplicate).toBe(0);
  });

  it("caps textForModel at 600 characters", () => {
    const longText = Array.from(
      { length: 200 },
      (_, index) => `word${index}`,
    ).join(" ");
    const result = prefilterReviews([review(longText)]);

    expect(result.reviews).toHaveLength(1);
    expect(result.reviews[0].textForModel).toHaveLength(600);
  });

  it("redacts handles in textForModel", () => {
    const result = prefilterReviews([
      review("contact @some_user or (the_aman_jadon_) about this crash immediately"),
    ]);
    const textForModel = result.reviews[0].textForModel;

    expect(textForModel).not.toContain("@some_user");
    expect(textForModel).not.toContain("the_aman_jadon_");
    expect(textForModel).toContain("[handle]");
  });
});
