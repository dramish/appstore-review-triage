"use client";

import { useState } from "react";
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

const COUNTRIES = [
  { value: "us", label: "United States (us)" },
  { value: "in", label: "India (in)" },
  { value: "gb", label: "United Kingdom (gb)" },
];

export default function Home() {
  const [appId, setAppId] = useState("389801252");
  const [country, setCountry] = useState("us");
  const [reviews, setReviews] = useState<Review[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function fetchReviews() {
    setLoading(true);
    setError(null);
    setReviews(null);

    try {
      const params = new URLSearchParams({ appId: appId.trim(), country });
      const response = await fetch(`/api/fetch-reviews?${params.toString()}`);
      const data = (await response.json()) as Review[] | { error: string };

      if (!response.ok) {
        throw new Error(
          "error" in data ? data.error : "Failed to fetch reviews.",
        );
      }

      setReviews(Array.isArray(data) ? data : []);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Something went wrong.");
    } finally {
      setLoading(false);
    }
  }

  return (
    <main className="mx-auto flex w-full max-w-xl flex-col gap-6 p-8">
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

        <Button onClick={fetchReviews} disabled={loading} className="w-fit">
          {loading ? "Fetching..." : "Fetch"}
        </Button>
      </div>

      {error && <p className="text-sm text-destructive">{error}</p>}

      {reviews && (
        <div className="flex flex-col gap-2">
          <p className="text-sm">{reviews.length} reviews loaded</p>
          {reviews.length > 0 && (
            <ul className="list-inside list-disc text-sm">
              {reviews.map((review) => (
                <li key={review.id}>{review.title}</li>
              ))}
            </ul>
          )}
        </div>
      )}
    </main>
  );
}
