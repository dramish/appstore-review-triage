"use client";

import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

type Review = {
  id: string;
  rating: number;
  title: string;
  text: string;
  version: string;
  date: string;
};

type ReviewStats = {
  fetched: number;
  kept: number;
  dropped: number;
  droppedReasons: {
    tooShort: number;
    emojiOnly: number;
    duplicate: number;
    nearDuplicate: number;
  };
  signalRatio: number;
};

type FetchReviewsResponse = {
  reviews: Review[];
  stats: ReviewStats;
  metadata: {
    pagesFetched: number;
    totalReviews: number;
    stoppedReason: string;
  };
};

const COUNTRIES = [
  { value: "us", label: "United States (us)" },
  { value: "in", label: "India (in)" },
  { value: "gb", label: "United Kingdom (gb)" },
];

const SORT_OPTIONS = [
  { value: "mostrecent", label: "Most recent" },
  { value: "mosthelpful", label: "Most helpful" },
];

const RATING_FILTERS = [
  { value: "all", label: "All ratings" },
  { value: "low", label: "1-3 stars only" },
  { value: "high", label: "4-5 stars only" },
];

function ReviewText({ text }: { text: string }) {
  const [expanded, setExpanded] = useState(false);
  const [canExpand, setCanExpand] = useState(false);
  const textRef = useRef<HTMLParagraphElement>(null);

  useEffect(() => {
    const element = textRef.current;
    if (!element || expanded) return;

    const checkOverflow = () => {
      setCanExpand(element.scrollHeight > element.clientHeight + 1);
    };

    checkOverflow();

    const observer = new ResizeObserver(checkOverflow);
    observer.observe(element);
    return () => observer.disconnect();
  }, [expanded, text]);

  return (
    <div>
      <p ref={textRef} className={expanded ? "" : "line-clamp-2"}>
        {text}
      </p>
      {canExpand && (
        <button
          type="button"
          onClick={() => setExpanded((value) => !value)}
          className="mt-1 text-xs text-primary hover:underline"
        >
          {expanded ? "Show less" : "Show more"}
        </button>
      )}
    </div>
  );
}

export default function Home() {
  const [appId, setAppId] = useState("389801252");
  const [country, setCountry] = useState("us");
  const [sort, setSort] = useState("mostrecent");
  const [ratingFilter, setRatingFilter] = useState("all");
  const [reviews, setReviews] = useState<Review[] | null>(null);
  const [stats, setStats] = useState<ReviewStats | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function fetchReviews() {
    setLoading(true);
    setError(null);
    setReviews(null);
    setStats(null);

    try {
      const params = new URLSearchParams({
        appId: appId.trim(),
        country,
        sort,
      });
      const response = await fetch(`/api/fetch-reviews?${params.toString()}`);
      const data = (await response.json()) as
        | FetchReviewsResponse
        | { error: string };

      if (!response.ok) {
        throw new Error(
          "error" in data ? data.error : "Failed to fetch reviews.",
        );
      }

      if ("reviews" in data) {
        setReviews(data.reviews);
        setStats(data.stats);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Something went wrong.");
    } finally {
      setLoading(false);
    }
  }

  const visibleReviews = (reviews ?? []).filter((review) => {
    if (ratingFilter === "low") return review.rating >= 1 && review.rating <= 3;
    if (ratingFilter === "high") return review.rating >= 4;
    return true;
  });

  return (
    <main className="mx-auto flex w-full max-w-3xl flex-col gap-6 p-8">
      <h1 className="text-xl font-semibold">App Store review triage</h1>

      <div className="flex flex-col gap-4">
        <label className="flex flex-col gap-1.5 text-sm font-medium">
          App ID
          <input
            className="h-8 rounded-lg border border-input bg-transparent px-2.5 text-sm outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50"
            value={appId}
            onChange={(event) => setAppId(event.target.value)}
            inputMode="numeric"
          />
        </label>

        <div className="grid gap-4 sm:grid-cols-2">
          <div className="flex flex-col gap-1.5 text-sm font-medium">
            <span>Country</span>
            <Select
              items={COUNTRIES}
              value={country}
              onValueChange={(value) => setCountry(value ?? "us")}
            >
              <SelectTrigger className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {COUNTRIES.map((option) => (
                  <SelectItem key={option.value} value={option.value}>
                    {option.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          <div className="flex flex-col gap-1.5 text-sm font-medium">
            <span>Sort</span>
            <Select
              items={SORT_OPTIONS}
              value={sort}
              onValueChange={(value) => setSort(value ?? "mostrecent")}
            >
              <SelectTrigger className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {SORT_OPTIONS.map((option) => (
                  <SelectItem key={option.value} value={option.value}>
                    {option.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        </div>

        <Button onClick={fetchReviews} disabled={loading} className="w-fit">
          {loading ? "Fetching..." : "Fetch"}
        </Button>
      </div>

      {error && <p className="text-sm text-destructive">{error}</p>}

      {stats && (
        <div className="flex flex-col gap-3">
          <p className="text-sm">
            {stats.kept} of {stats.fetched} kept after cleaning (dropped:{" "}
            {stats.droppedReasons.tooShort} too short,{" "}
            {stats.droppedReasons.emojiOnly} emoji-only,{" "}
            {stats.droppedReasons.duplicate} duplicates,{" "}
            {stats.droppedReasons.nearDuplicate} near-duplicates)
          </p>

          <div className="flex w-fit flex-col gap-1.5 text-sm font-medium">
            <span>Rating</span>
            <Select
              items={RATING_FILTERS}
              value={ratingFilter}
              onValueChange={(value) => setRatingFilter(value ?? "all")}
            >
              <SelectTrigger className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {RATING_FILTERS.map((option) => (
                  <SelectItem key={option.value} value={option.value}>
                    {option.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          {visibleReviews.length > 0 ? (
            <div className="overflow-x-auto">
              <table className="w-full border-collapse text-left text-sm">
                <thead>
                  <tr className="border-b text-muted-foreground">
                    <th className="py-2 pr-4 font-medium">Rating</th>
                    <th className="py-2 pr-4 font-medium">Review</th>
                    <th className="py-2 pr-4 font-medium">Version</th>
                    <th className="py-2 font-medium">Date</th>
                  </tr>
                </thead>
                <tbody>
                  {visibleReviews.map((review, index) => (
                    <tr
                      key={`${review.id}-${index}`}
                      className="border-b align-top"
                    >
                      <td className="py-2 pr-4">{review.rating}</td>
                      <td className="py-2 pr-4">
                        <p className="font-semibold">{review.title}</p>
                        <ReviewText text={review.text} />
                      </td>
                      <td className="py-2 pr-4">{review.version}</td>
                      <td className="py-2 whitespace-nowrap">
                        {review.date.slice(0, 10)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <p className="text-sm text-muted-foreground">
              No reviews match this rating filter.
            </p>
          )}
        </div>
      )}
    </main>
  );
}
