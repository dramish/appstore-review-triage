export type PrefilterInput = {
  title: string;
  text: string;
  helpfulness?: number;
  date?: string;
};

export type DroppedReasons = {
  tooShort: number;
  emojiOnly: number;
  duplicate: number;
  nearDuplicate: number;
};

export type PrefilterStats = {
  fetched: number;
  kept: number;
  dropped: number;
  droppedReasons: DroppedReasons;
  signalRatio: number;
};

export type PrefilteredReview<T extends PrefilterInput> = T & {
  textForModel: string;
};

type Candidate<T extends PrefilterInput> = {
  review: PrefilteredReview<T>;
  shingles: Set<string>;
};

const MIN_CHARS = 15;
const MIN_WORDS = 3;
const SHINGLE_SIZE = 5;
const NEAR_DUPLICATE_THRESHOLD = 0.8;
const MAX_TEXT_FOR_MODEL = 600;
const NON_CONTENT =
  /[\p{P}\p{S}\p{Extended_Pictographic}\p{Emoji_Modifier}\s\u200d\ufe0f]/gu;

function normalizeText(value: string): string {
  return value.toLowerCase().trim().replace(/\s+/g, " ");
}

function redactHandles(value: string): string {
  return value
    .replace(/(?<![A-Za-z0-9_.])@[A-Za-z0-9_.]+/g, "[handle]")
    .replace(/\(\s*[A-Za-z0-9_.]*[_.][A-Za-z0-9_.]*\s*\)/g, "[handle]");
}

function buildTextForModel(title: string, body: string): string {
  const combined = `${title} ${body}`.replace(/\s+/g, " ").trim();
  return redactHandles(combined).slice(0, MAX_TEXT_FOR_MODEL);
}

function wordShingles(normalizedText: string): Set<string> {
  const words = normalizedText.split(" ").filter(Boolean);
  const shingles = new Set<string>();

  for (let index = 0; index <= words.length - SHINGLE_SIZE; index += 1) {
    shingles.add(words.slice(index, index + SHINGLE_SIZE).join(" "));
  }

  return shingles;
}

function jaccardSimilarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;

  let intersection = 0;
  for (const shingle of a) {
    if (b.has(shingle)) intersection += 1;
  }

  return intersection / (a.size + b.size - intersection);
}

function isMoreHelpfulOrNewer(
  candidate: PrefilterInput,
  current: PrefilterInput,
): boolean {
  const candidateHelpfulness = candidate.helpfulness ?? 0;
  const currentHelpfulness = current.helpfulness ?? 0;

  if (candidateHelpfulness !== currentHelpfulness) {
    return candidateHelpfulness > currentHelpfulness;
  }

  const candidateDate = Date.parse(candidate.date ?? "");
  const currentDate = Date.parse(current.date ?? "");

  if (Number.isNaN(candidateDate) || Number.isNaN(currentDate)) {
    return false;
  }

  return candidateDate > currentDate;
}

export function prefilterReviews<T extends PrefilterInput>(
  reviews: readonly T[],
): { reviews: PrefilteredReview<T>[]; stats: PrefilterStats } {
  const kept: Candidate<T>[] = [];
  const seen = new Set<string>();
  const droppedReasons: DroppedReasons = {
    tooShort: 0,
    emojiOnly: 0,
    duplicate: 0,
    nearDuplicate: 0,
  };

  for (const review of reviews) {
    const body = (review.text ?? "").trim();
    const title = (review.title ?? "").trim();
    const text = body || title;

    if (text.replace(NON_CONTENT, "").length === 0) {
      droppedReasons.emojiOnly += 1;
      continue;
    }

    const wordCount = text.split(/\s+/).filter(Boolean).length;
    if (text.length < MIN_CHARS || wordCount < MIN_WORDS) {
      droppedReasons.tooShort += 1;
      continue;
    }

    const normalized = normalizeText(text);
    if (seen.has(normalized)) {
      droppedReasons.duplicate += 1;
      continue;
    }
    seen.add(normalized);

    const candidate: Candidate<T> = {
      review: { ...review, textForModel: buildTextForModel(title, body) },
      shingles: wordShingles(normalized),
    };

    const nearDuplicateIndex = kept.findIndex(
      (existing) =>
        jaccardSimilarity(candidate.shingles, existing.shingles) >=
        NEAR_DUPLICATE_THRESHOLD,
    );

    if (nearDuplicateIndex !== -1) {
      droppedReasons.nearDuplicate += 1;

      if (isMoreHelpfulOrNewer(review, kept[nearDuplicateIndex].review)) {
        kept[nearDuplicateIndex] = candidate;
      }

      continue;
    }

    kept.push(candidate);
  }

  const dropped =
    droppedReasons.tooShort +
    droppedReasons.emojiOnly +
    droppedReasons.duplicate +
    droppedReasons.nearDuplicate;

  return {
    reviews: kept.map((entry) => entry.review),
    stats: {
      fetched: reviews.length,
      kept: kept.length,
      dropped,
      droppedReasons,
      signalRatio: reviews.length > 0 ? kept.length / reviews.length : 0,
    },
  };
}
