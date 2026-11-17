const DEFAULT_MIN_GAP_MS = 4_000;
const BASE_COOLDOWN_MS = 2_000;
const MAX_COOLDOWN_MS = 60_000;

let nextRequestAt = 0;
let rateLimitStreak = 0;
let gate: Promise<void> = Promise.resolve();

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function getMinGapMs(): number {
  const raw = process.env.GEMINI_MIN_GAP_MS;
  if (raw === undefined || raw.trim() === "") {
    return DEFAULT_MIN_GAP_MS;
  }

  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_MIN_GAP_MS;
}

function addJitter(ms: number): number {
  const spread = ms * 0.2;
  return Math.round(ms - spread + Math.random() * spread * 2);
}

export function parseRetryAfterSeconds(
  value: string | null | undefined,
): number | undefined {
  if (!value) {
    return undefined;
  }

  const seconds = Number(value.trim());
  if (Number.isFinite(seconds) && seconds >= 0) {
    return seconds;
  }

  const dateMs = Date.parse(value);
  if (!Number.isNaN(dateMs)) {
    return Math.max(0, (dateMs - Date.now()) / 1000);
  }

  return undefined;
}

export function waitForRequestSlot(): Promise<void> {
  const run = gate.then(async () => {
    while (true) {
      const waitMs = nextRequestAt - Date.now();
      if (waitMs > 0) {
        await sleep(waitMs);
      }

      if (nextRequestAt > Date.now()) {
        continue;
      }

      nextRequestAt = Date.now() + getMinGapMs();
      return;
    }
  });

  gate = run.catch(() => {});
  return run;
}

export function noteRateLimit(retryAfterSeconds?: number): number {
  const baseCooldownMs = Math.min(
    BASE_COOLDOWN_MS * 2 ** rateLimitStreak,
    MAX_COOLDOWN_MS,
  );
  const cooldownMs =
    retryAfterSeconds !== undefined
      ? Math.round(retryAfterSeconds * 1000)
      : Math.min(addJitter(baseCooldownMs), MAX_COOLDOWN_MS);

  rateLimitStreak += 1;

  const cooldownUntil = Date.now() + cooldownMs;
  if (cooldownUntil > nextRequestAt) {
    nextRequestAt = cooldownUntil;
  }

  return cooldownMs;
}

export function noteRequestSuccess(): void {
  rateLimitStreak = 0;
}
