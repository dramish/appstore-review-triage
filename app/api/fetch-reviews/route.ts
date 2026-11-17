import { NextRequest, NextResponse } from "next/server";
import { prefilterReviews } from "@/lib/prefilter";

type ITunesEntry = {
  id?: {
    label?: string;
    attributes?: { "im:id"?: string };
  };
  "im:rating"?: { label?: string };
  title?: { label?: string };
  content?: { label?: string };
  "im:version"?: { label?: string };
  "im:voteCount"?: { label?: string };
  updated?: { label?: string };
};

type ITunesFeedResponse = {
  feed?: {
    entry?: ITunesEntry | ITunesEntry[];
  };
};

type NormalizedReview = {
  id: string;
  rating: number;
  title: string;
  text: string;
  version: string;
  date: string;
  helpfulness: number;
};

type StoppedReason = "completed" | "empty_page" | "error";
type SortOption = "mostrecent" | "mosthelpful";

const MAX_PAGES = 10;
const PAGE_TIMEOUT_MS = 8000;

function normalizeReview(entry: ITunesEntry): NormalizedReview | null {
  const ratingLabel = entry["im:rating"]?.label;
  if (!ratingLabel) return null;

  const rating = Number(ratingLabel);
  const helpfulness = Number(entry["im:voteCount"]?.label ?? 0);

  return {
    id: entry.id?.attributes?.["im:id"] ?? entry.id?.label ?? "",
    rating: Number.isFinite(rating) ? rating : 0,
    title: entry.title?.label ?? "",
    text: entry.content?.label ?? "",
    version: entry["im:version"]?.label ?? "",
    date: entry.updated?.label ?? "",
    helpfulness: Number.isFinite(helpfulness) ? helpfulness : 0,
  };
}

export async function GET(request: NextRequest) {
  const { searchParams } = new URL(request.url);
  const appId = searchParams.get("appId")?.trim();
  const country = (searchParams.get("country") ?? "us").trim().toLowerCase();

  if (!appId) {
    return NextResponse.json(
      { error: "Missing required query parameter: appId." },
      { status: 400 },
    );
  }

  if (!/^\d+$/.test(appId)) {
    return NextResponse.json(
      { error: "Invalid appId: expected a numeric App Store app ID." },
      { status: 400 },
    );
  }

  if (!/^[a-z]{2}$/.test(country)) {
    return NextResponse.json(
      {
        error:
          "Invalid country: expected a two-letter code such as us, gb, or ca.",
      },
      { status: 400 },
    );
  }

  const sort = searchParams.get("sort") ?? "mostrecent";

  if (sort !== "mostrecent" && sort !== "mosthelpful") {
    return NextResponse.json(
      { error: 'Invalid sort: expected "mostrecent" or "mosthelpful".' },
      { status: 400 },
    );
  }

  const sortOption = sort as SortOption;

  const reviews: NormalizedReview[] = [];
  const seenIds = new Set<string>();
  let pagesFetched = 0;
  let stoppedReason: StoppedReason = "completed";

  for (let page = 1; page <= MAX_PAGES; page++) {
    const url = `https://itunes.apple.com/${country}/rss/customerreviews/page=${page}/id=${appId}/sortby=${sortOption}/json`;

    let upstream: Response;
    try {
      upstream = await fetch(url, {
        signal: AbortSignal.timeout(PAGE_TIMEOUT_MS),
      });
    } catch {
      if (page === 1 && reviews.length === 0) {
        return NextResponse.json(
          { error: "Could not reach the App Store reviews service." },
          { status: 502 },
        );
      }
      stoppedReason = "error";
      break;
    }

    if (!upstream.ok) {
      if (page === 1 && reviews.length === 0) {
        return NextResponse.json(
          upstream.status === 404
            ? { error: `App ${appId} was not found for country "${country}".` }
            : { error: "The App Store reviews service returned an error." },
          { status: upstream.status === 404 ? 404 : 502 },
        );
      }
      stoppedReason = "error";
      break;
    }

    let data: ITunesFeedResponse;
    try {
      data = (await upstream.json()) as ITunesFeedResponse;
    } catch {
      if (page === 1 && reviews.length === 0) {
        return NextResponse.json(
          { error: "The App Store reviews service returned an invalid response." },
          { status: 502 },
        );
      }
      stoppedReason = "error";
      break;
    }

    pagesFetched = page;

    if (!data.feed) {
      if (page === 1 && reviews.length === 0) {
        return NextResponse.json(
          { error: `App ${appId} was not found for country "${country}".` },
          { status: 404 },
        );
      }
      stoppedReason = "error";
      break;
    }

    const rawEntries = data.feed.entry;
    const entries = rawEntries
      ? Array.isArray(rawEntries)
        ? rawEntries
        : [rawEntries]
      : [];

    const pageReviews = entries
      .map(normalizeReview)
      .filter((review): review is NormalizedReview => review !== null);

    if (pageReviews.length === 0) {
      stoppedReason = "empty_page";
      break;
    }

    for (const review of pageReviews) {
      if (review.id) {
        if (seenIds.has(review.id)) continue;
        seenIds.add(review.id);
      }
      reviews.push(review);
    }
  }

  const { reviews: keptReviews, stats } = prefilterReviews(reviews);

  return NextResponse.json({
    reviews: keptReviews,
    stats,
    metadata: {
      pagesFetched,
      totalReviews: keptReviews.length,
      stoppedReason,
    },
  });
}
