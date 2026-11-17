import { NextRequest, NextResponse } from "next/server";

type ITunesEntry = {
  id?: {
    label?: string;
    attributes?: { "im:id"?: string };
  };
  "im:rating"?: { label?: string };
  title?: { label?: string };
  content?: { label?: string };
  "im:version"?: { label?: string };
  updated?: { label?: string };
};

type ITunesFeedResponse = {
  feed?: {
    entry?: ITunesEntry | ITunesEntry[];
  };
};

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

  const url = `https://itunes.apple.com/${country}/rss/customerreviews/page=1/id=${appId}/sortby=mostrecent/json`;

  let upstream: Response;
  try {
    upstream = await fetch(url);
  } catch {
    return NextResponse.json(
      { error: "Could not reach the App Store reviews service." },
      { status: 502 },
    );
  }

  if (!upstream.ok) {
    if (upstream.status === 404) {
      return NextResponse.json(
        { error: `App ${appId} was not found for country "${country}".` },
        { status: 404 },
      );
    }

    return NextResponse.json(
      { error: "The App Store reviews service returned an error." },
      { status: 502 },
    );
  }

  let data: ITunesFeedResponse;
  try {
    data = (await upstream.json()) as ITunesFeedResponse;
  } catch {
    return NextResponse.json(
      { error: "The App Store reviews service returned an invalid response." },
      { status: 502 },
    );
  }

  if (!data.feed) {
    return NextResponse.json(
      { error: `App ${appId} was not found for country "${country}".` },
      { status: 404 },
    );
  }

  const entries = data.feed.entry
    ? Array.isArray(data.feed.entry)
      ? data.feed.entry
      : [data.feed.entry]
    : [];

  const reviews = entries
    .filter((entry) => entry["im:rating"]?.label)
    .map((entry) => ({
      id: entry.id?.attributes?.["im:id"] ?? entry.id?.label ?? "",
      rating: Number(entry["im:rating"]?.label),
      title: entry.title?.label ?? "",
      text: entry.content?.label ?? "",
      version: entry["im:version"]?.label ?? "",
      date: entry.updated?.label ?? "",
    }));

  return NextResponse.json(reviews);
}
