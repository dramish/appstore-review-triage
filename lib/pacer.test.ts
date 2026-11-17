import { describe, expect, it, vi } from "vitest";

describe("pacer", () => {
  it("parses Retry-After seconds", async () => {
    const { parseRetryAfterSeconds } = await import("./pacer");

    expect(parseRetryAfterSeconds("2")).toBe(2);
    expect(parseRetryAfterSeconds("0")).toBe(0);
    expect(parseRetryAfterSeconds(null)).toBeUndefined();
    expect(parseRetryAfterSeconds("not-a-date")).toBeUndefined();
  });

  it("parses Retry-After HTTP dates", async () => {
    const { parseRetryAfterSeconds } = await import("./pacer");
    const retryAfter = parseRetryAfterSeconds(
      new Date(Date.now() + 5_000).toUTCString(),
    );

    expect(retryAfter).toBeGreaterThan(3);
    expect(retryAfter).toBeLessThanOrEqual(6);
  });

  it("enforces the configured minimum gap", async () => {
    vi.resetModules();
    process.env.GEMINI_MIN_GAP_MS = "30";
    const { waitForRequestSlot } = await import("./pacer");
    const startedAt = Date.now();

    await waitForRequestSlot();
    await waitForRequestSlot();

    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(20);
  });

  it("honors a Retry-After cooldown for the next request", async () => {
    vi.resetModules();
    process.env.GEMINI_MIN_GAP_MS = "0";
    const { noteRateLimit, waitForRequestSlot } = await import("./pacer");
    noteRateLimit(0.03);
    const startedAt = Date.now();

    await waitForRequestSlot();

    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(20);
  });

  it("honors a cooldown that starts while a request is waiting", async () => {
    vi.resetModules();
    process.env.GEMINI_MIN_GAP_MS = "60";
    const { noteRateLimit, waitForRequestSlot } = await import("./pacer");
    await waitForRequestSlot();

    const waiting = waitForRequestSlot();
    await new Promise<void>((resolve) => {
      setTimeout(() => {
        noteRateLimit(0.06);
        resolve();
      }, 5);
    });
    const startedAt = Date.now();

    await waiting;

    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(40);
  });

  it("uses 2s, 4s, then 8s backoff with jitter", async () => {
    vi.resetModules();
    const { noteRateLimit } = await import("./pacer");

    const first = noteRateLimit();
    const second = noteRateLimit();
    const third = noteRateLimit();

    expect(first).toBeGreaterThanOrEqual(1_600);
    expect(first).toBeLessThanOrEqual(2_400);
    expect(second).toBeGreaterThanOrEqual(3_200);
    expect(second).toBeLessThanOrEqual(4_800);
    expect(third).toBeGreaterThanOrEqual(6_400);
    expect(third).toBeLessThanOrEqual(9_600);
  });

  it("caps exponential backoff at 60s", async () => {
    vi.resetModules();
    const { noteRateLimit } = await import("./pacer");

    for (let index = 0; index < 12; index += 1) {
      noteRateLimit();
    }

    expect(noteRateLimit()).toBeLessThanOrEqual(60_000);
  });
});
