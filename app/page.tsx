"use client";

import { useEffect, useRef, useState } from "react";
import { useClassify, type ClassifySnapshot } from "@/hooks/use-classify";
import { PRICING } from "@/lib/pricing";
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
  helpfulness: number;
  textForModel: string;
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

type FetchMeta = FetchReviewsResponse["metadata"];

type ClassifiedReview = {
  reviewId: string;
  rating: number;
  date: string;
  version: string;
  title: string;
  body: string;
  classification: {
    category: string;
    severity: number | string;
    component: string;
    summary: string;
    quote: string;
  } | null;
  failed: boolean;
};

type SummaryItem = {
  title: string;
  description: string;
  reviewIds: string[];
  evidenceCount: number;
};

type ExecSummary = {
  topBugs: SummaryItem[];
  topRequests: SummaryItem[];
  reviewsAnalyzed: number;
  tokens: number;
};

// Everything produced for ONE app + storefront + sort combination.
// Each combination is stored separately, so results never mix across countries.
type SavedRun = {
  fetched?: { reviews: Review[]; stats: ReviewStats; meta: FetchMeta };
  classified?: ClassifySnapshot;
  summary?: ExecSummary | null;
};

type ClassifyView = {
  status: "idle" | "running" | "done" | "error" | "cancelled";
  phase: string;
  batchIndex: number;
  totalBatches: number;
  classifiedCount: number;
  totalCount: number;
  tokens: number;
  promptTokens: number;
  batchLatencies: number[];
  elapsedMs: number;
  warnings: string[];
  fatalError: string | null;
  results: ClassifiedReview[];
};

const TABS = [
  { id: "reviews", label: "Reviews" },
  { id: "classify", label: "Classification" },
  { id: "insights", label: "Insights" },
] as const;

type TabId = (typeof TABS)[number]["id"];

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

const SEVERITY_FILTERS = [
  { value: "all", label: "All severities" },
  { value: "5", label: "Severity 5" },
  { value: "4", label: "Severity 4" },
  { value: "3", label: "Severity 3" },
  { value: "2", label: "Severity 2" },
  { value: "1", label: "Severity 1" },
];

// Keyword heuristic for the "crash mentions" KPI (no crash field in the schema).
const CRASH_RE = /crash|freez|force[- ]?clos|keeps? (closing|quitting)/i;

function percentile(values: number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1);
  return sorted[Math.max(0, index)];
}

function severityClass(severity: number | string): string {
  const value = Number(severity);
  if (value >= 5) return "bg-red-100 text-red-800";
  if (value === 4) return "bg-orange-100 text-orange-800";
  if (value === 3) return "bg-yellow-100 text-yellow-800";
  return "bg-slate-100 text-slate-700";
}

function buildPrd(
  title: string,
  description: string,
  items: ClassifiedReview[],
): string {
  const withClass = items.filter((item) => item.classification);
  const avgRating = withClass.length
    ? (
        withClass.reduce((sum, item) => sum + item.rating, 0) /
        withClass.length
      ).toFixed(1)
    : "n/a";
  const severities = withClass
    .map((item) => Number(item.classification!.severity))
    .filter((value) => Number.isFinite(value));
  const maxSeverity = severities.length ? Math.max(...severities) : null;
  const versions = Array.from(
    new Set(items.map((item) => item.version).filter(Boolean)),
  ).sort();

  const componentCounts = new Map<string, number>();
  for (const item of withClass) {
    const component = item.classification!.component;
    componentCounts.set(component, (componentCounts.get(component) ?? 0) + 1);
  }
  const topComponents = Array.from(componentCounts.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([name, n]) => `${name} (${n})`);

  const quotes = withClass
    .slice(0, 5)
    .map(
      (item) =>
        `- “${item.classification!.quote}” (★${item.rating}, v${item.version || "?"}, ${item.date.slice(0, 10)})`,
    );

  return [
    `## ${title}`,
    "",
    "### Problem",
    description || "_No description._",
    "",
    "### Evidence",
    `- Reviews: ${items.length}`,
    `- Average rating: ${avgRating}`,
    `- Max severity (1-5): ${maxSeverity ?? "n/a"}`,
    `- Affected versions: ${versions.length ? versions.join(", ") : "n/a"}`,
    `- Main components: ${topComponents.length ? topComponents.join(", ") : "n/a"}`,
    "",
    "### Representative quotes",
    ...(quotes.length ? quotes : ["- n/a"]),
    "",
    "### Proposed next steps",
    "- [ ] Reproduce / validate the issue",
    "- [ ] Define scope of the fix",
    "",
    "### Acceptance criteria",
    "- [ ] TODO (PM to define)",
    "",
    "_Source: App Store review triage (AI-classified; verify before acting)._",
  ].join("\n");
}

function fetchNote(meta: FetchMeta): string {
  const pages = `${meta.pagesFetched} page${meta.pagesFetched === 1 ? "" : "s"}`;
  if (meta.stoppedReason === "completed") {
    return "Fetched all 10 pages, which is Apple's limit of 500 reviews.";
  }
  if (meta.stoppedReason === "empty_page") {
    return `Apple's feed ended after ${pages}. It only serves what it has, and never more than 500. Click Fetch again if you expect more.`;
  }
  return "Apple's feed failed partway through. Click Fetch again for a fuller result.";
}

function snapshotToView(snapshot: ClassifySnapshot): ClassifyView {
  return {
    status: snapshot.status,
    phase: "",
    batchIndex: snapshot.batchLatencies.length,
    totalBatches: snapshot.totalBatches,
    classifiedCount: snapshot.classifiedCount,
    totalCount: snapshot.totalCount,
    tokens: snapshot.tokens,
    promptTokens: snapshot.promptTokens,
    batchLatencies: snapshot.batchLatencies,
    elapsedMs: snapshot.elapsedMs,
    warnings: snapshot.warnings,
    fatalError: snapshot.fatalError,
    results: snapshot.results as ClassifiedReview[],
  };
}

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

function Highlighted({ text, quote }: { text: string; quote: string }) {
  const index = quote ? text.indexOf(quote) : -1;
  if (index === -1) return <>{text}</>;
  return (
    <>
      {text.slice(0, index)}
      <mark className="rounded bg-yellow-200 px-0.5 text-black">{quote}</mark>
      {text.slice(index + quote.length)}
    </>
  );
}

function SeverityBadge({ severity }: { severity: number | string }) {
  return (
    <span
      className={`inline-block rounded-full px-2 py-0.5 text-xs font-medium ${severityClass(severity)}`}
    >
      {String(severity)}
    </span>
  );
}

function CategoryChip({ category }: { category: string }) {
  return (
    <span className="inline-block rounded-full bg-muted px-2 py-0.5 text-xs">
      {category}
    </span>
  );
}

function CopyButton({
  getText,
  label,
}: {
  getText: () => string;
  label: string;
}) {
  const [copied, setCopied] = useState(false);

  async function copy() {
    try {
      await navigator.clipboard.writeText(getText());
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      window.alert("Copy failed: clipboard is not available here.");
    }
  }

  return (
    <Button variant="outline" size="sm" onClick={copy} className="w-fit">
      {copied ? "Copied!" : label}
    </Button>
  );
}

function Kpi({
  label,
  value,
  hint,
}: {
  label: string;
  value: string;
  hint?: string;
}) {
  return (
    <div className="flex flex-col gap-1 rounded-lg border p-3">
      <span className="text-xs text-muted-foreground">{label}</span>
      <span className="text-xl font-semibold">{value}</span>
      {hint && <span className="text-xs text-muted-foreground">{hint}</span>}
    </div>
  );
}

function EmptyState({
  title,
  body,
  action,
}: {
  title: string;
  body: string;
  action?: React.ReactNode;
}) {
  return (
    <div className="flex flex-col items-start gap-2 rounded-lg border border-dashed p-6">
      <p className="font-medium">{title}</p>
      <p className="text-sm text-muted-foreground">{body}</p>
      {action}
    </div>
  );
}

function SummaryGroup({
  heading,
  items,
  byId,
  onOpen,
}: {
  heading: string;
  items: SummaryItem[];
  byId: Map<string, ClassifiedReview>;
  onOpen: (id: string) => void;
}) {
  return (
    <div className="flex flex-col gap-3">
      <h3 className="text-sm font-semibold">{heading}</h3>
      {items.length === 0 && (
        <p className="text-sm text-muted-foreground">Nothing found.</p>
      )}
      {items.map((item, index) => {
        const evidence = item.reviewIds
          .map((id) => byId.get(id))
          .filter((review): review is ClassifiedReview => Boolean(review));

        return (
          <div key={`${item.title}-${index}`} className="rounded-lg border p-3">
            <p className="font-medium">
              {index + 1}. {item.title}
            </p>
            <p className="mt-1 text-sm">{item.description}</p>
            <p className="mt-1 text-xs text-muted-foreground">
              {item.evidenceCount} supporting review
              {item.evidenceCount === 1 ? "" : "s"}
            </p>
            <div className="mt-2 flex flex-wrap items-center gap-1.5">
              {evidence.slice(0, 6).map((review) => (
                <button
                  key={review.reviewId}
                  type="button"
                  onClick={() => onOpen(review.reviewId)}
                  className="rounded-full border px-2 py-0.5 text-xs hover:bg-muted"
                >
                  ★{review.rating} · {review.date.slice(0, 10)}
                </button>
              ))}
              {evidence.length > 6 && (
                <span className="text-xs text-muted-foreground">
                  +{evidence.length - 6} more
                </span>
              )}
            </div>
            <div className="mt-3">
              <CopyButton
                label="Copy as Linear/Jira PRD"
                getText={() =>
                  buildPrd(item.title, item.description, evidence)
                }
              />
            </div>
          </div>
        );
      })}
    </div>
  );
}

export default function Home() {
  const [appId, setAppId] = useState("389801252");
  const [country, setCountry] = useState("us");
  const [sort, setSort] = useState("mostrecent");
  const [limit, setLimit] = useState("50");

  const [tab, setTab] = useState<TabId>("reviews");
  const [saved, setSaved] = useState<Record<string, SavedRun>>({});
  const [hookKey, setHookKey] = useState<string | null>(null);

  const [ratingFilter, setRatingFilter] = useState("all");
  const [categoryFilter, setCategoryFilter] = useState("all");
  const [severityFilter, setSeverityFilter] = useState("all");
  const [selectedId, setSelectedId] = useState<string | null>(null);

  const [loading, setLoading] = useState(false);
  const [fetchError, setFetchError] = useState<{
    key: string;
    message: string;
  } | null>(null);
  const [summaryLoading, setSummaryLoading] = useState(false);
  const [summaryError, setSummaryError] = useState<{
    key: string;
    message: string;
  } | null>(null);

  const {
    status,
    phase,
    batchIndex,
    totalBatches,
    classifiedCount,
    totalCount,
    tokens,
    promptTokens,
    batchLatencies,
    elapsedMs,
    warnings,
    fatalError,
    results,
    fetch: fetchClassify,
    cancel: cancelClassify,
  } = useClassify();

  const isClassifying = status === "running";
  const busy = loading || isClassifying || summaryLoading;

  // The "run" currently selected by the inputs. Changing app, country or sort
  // switches to a different run, so data from another storefront never shows.
  const key = `${appId.trim()}|${country}|${sort}`;
  const run = saved[key];
  const fetched = run?.fetched;

  const LIMIT_OPTIONS = [
    {
      value: "all",
      label: fetched
        ? `All kept reviews (${fetched.stats.kept})`
        : "All kept reviews",
    },
    { value: "250", label: "250 reviews" },
    { value: "100", label: "100 reviews" },
    { value: "50", label: "50 reviews (quick test)" },
  ];
  // "All" sends 500 (the max); the pipeline then takes min(500, reviews kept).
  const classifyCount = limit === "all" ? 500 : Number(limit);
  const summary = run?.summary ?? null;

  const view: ClassifyView | null =
    hookKey === key
      ? {
          status,
          phase,
          batchIndex,
          totalBatches,
          classifiedCount,
          totalCount,
          tokens,
          promptTokens,
          batchLatencies,
          elapsedMs,
          warnings,
          fatalError,
          results: results as ClassifiedReview[],
        }
      : run?.classified
        ? snapshotToView(run.classified)
        : null;

  const classified = view?.results ?? [];
  const okReviews = classified.filter((review) => review.classification);
  const byId = new Map(classified.map((review) => [review.reviewId, review]));
  const selected = selectedId ? (byId.get(selectedId) ?? null) : null;

  const countryLabel =
    COUNTRIES.find((option) => option.value === country)?.label ?? country;
  const sortLabel =
    SORT_OPTIONS.find((option) => option.value === sort)?.label ?? sort;

  // KPIs
  const crashCount = okReviews.filter((review) =>
    CRASH_RE.test(
      `${review.classification!.category} ${review.classification!.summary} ${review.body}`,
    ),
  ).length;
  const avgRating = okReviews.length
    ? okReviews.reduce((sum, review) => sum + review.rating, 0) /
      okReviews.length
    : null;
  const viewTokens = view?.tokens ?? 0;
  const viewPromptTokens = view?.promptTokens ?? 0;
  const outputTokens = Math.max(0, viewTokens - viewPromptTokens);
  const equivalentCost =
    (viewPromptTokens * PRICING.inputPerMillion +
      outputTokens * PRICING.outputPerMillion) /
    1_000_000;
  const p95Latency = percentile(view?.batchLatencies ?? [], 0.95);
  const progressPct =
    view && view.totalCount > 0
      ? Math.round((classified.length / view.totalCount) * 100)
      : 0;

  // Filters (a filter value that doesn't exist in this run falls back to "all")
  const categoryOptions = [
    { value: "all", label: "All categories" },
    ...Array.from(
      new Set(okReviews.map((review) => review.classification!.category)),
    )
      .sort()
      .map((category) => ({ value: category, label: category })),
  ];
  const activeCategory = categoryOptions.some(
    (option) => option.value === categoryFilter,
  )
    ? categoryFilter
    : "all";
  const filteredResults = classified.filter((review) => {
    if (
      activeCategory !== "all" &&
      review.classification?.category !== activeCategory
    ) {
      return false;
    }
    if (
      severityFilter !== "all" &&
      String(review.classification?.severity) !== severityFilter
    ) {
      return false;
    }
    return true;
  });

  const visibleReviews = (fetched?.reviews ?? []).filter((review) => {
    if (ratingFilter === "low") return review.rating >= 1 && review.rating <= 3;
    if (ratingFilter === "high") return review.rating >= 4;
    return true;
  });

  useEffect(() => {
    if (!selectedId) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setSelectedId(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [selectedId]);

  async function fetchReviews(
    options: { switchTab?: boolean } = {},
  ): Promise<NonNullable<SavedRun["fetched"]> | null> {
    const runKey = key;
    setLoading(true);
    setFetchError(null);
    if (options.switchTab !== false) setTab("reviews");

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

      if (!("reviews" in data)) return null;

      const result = {
        reviews: data.reviews,
        stats: data.stats,
        meta: data.metadata,
      };
      setSaved((prev) => ({
        ...prev,
        [runKey]: { ...prev[runKey], fetched: result },
      }));
      return result;
    } catch (err) {
      setFetchError({
        key: runKey,
        message: err instanceof Error ? err.message : "Something went wrong.",
      });
      return null;
    } finally {
      setLoading(false);
    }
  }

  async function startClassify() {
    const runKey = key;
    setTab("classify");

    // Classify the reviews already on the Reviews tab. If none are fetched
    // yet, fetch them first so both tabs always agree.
    const source = fetched ?? (await fetchReviews({ switchTab: false }));
    if (!source) {
      setTab("reviews"); // show the fetch error
      return;
    }

    setHookKey(runKey);
    setSelectedId(null);
    setCategoryFilter("all");
    setSeverityFilter("all");
    setSaved((prev) => ({
      ...prev,
      [runKey]: { ...prev[runKey], summary: null },
    }));

    const snapshot = await fetchClassify(
      appId.trim(),
      country,
      sort,
      classifyCount,
      { reviews: source.reviews, fetchedCount: source.stats.fetched },
    );

    setSaved((prev) => ({
      ...prev,
      [runKey]: { ...prev[runKey], classified: snapshot },
    }));
  }

  async function generateSummary() {
    const runKey = key;
    setSummaryLoading(true);
    setSummaryError(null);
    setSaved((prev) => ({
      ...prev,
      [runKey]: { ...prev[runKey], summary: null },
    }));

    try {
      const items = okReviews.map((review) => ({
        reviewId: review.reviewId,
        rating: review.rating,
        category: review.classification!.category,
        severity: Number(review.classification!.severity),
        component: review.classification!.component,
        summary: review.classification!.summary,
      }));

      const response = await fetch("/api/summary", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ items }),
      });
      const data = await response.json();

      if (!response.ok) {
        throw new Error(data?.error ?? "Failed to generate summary.");
      }
      setSaved((prev) => ({
        ...prev,
        [runKey]: { ...prev[runKey], summary: data as ExecSummary },
      }));
    } catch (err) {
      setSummaryError({
        key: runKey,
        message:
          err instanceof Error ? err.message : "Failed to generate summary.",
      });
    } finally {
      setSummaryLoading(false);
    }
  }

  function tabBadge(id: TabId): string | null {
    if (id === "reviews") {
      return fetched ? `${fetched.stats.kept} kept` : null;
    }
    if (id === "classify") {
      return okReviews.length > 0 ? `${okReviews.length} classified` : null;
    }
    return summary ? "summary ready" : null;
  }

  return (
    <main className="mx-auto flex w-full max-w-5xl flex-col gap-6 p-8">
      <h1 className="text-xl font-semibold">App Store review triage</h1>

      {/* Inputs and actions: always visible, locked while a job is running */}
      <section className="flex flex-col gap-4">
        <label className="flex flex-col gap-1.5 text-sm font-medium">
          App ID
          <input
            className="h-8 rounded-lg border border-input bg-transparent px-2.5 text-sm outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 disabled:opacity-60"
            value={appId}
            onChange={(event) => setAppId(event.target.value)}
            inputMode="numeric"
            disabled={busy}
          />
        </label>

        <div className="grid gap-4 sm:grid-cols-2">
          <div className="flex flex-col gap-1.5 text-sm font-medium">
            <span>Country</span>
            <Select
              items={COUNTRIES}
              value={country}
              disabled={busy}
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
              disabled={busy}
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

        <div className="flex flex-wrap items-center gap-3">
          <Button
            onClick={() => fetchReviews()}
            disabled={busy}
            className="w-fit"
          >
            {loading ? "Fetching..." : "Fetch reviews"}
          </Button>
          <span className="text-xs text-muted-foreground">
            Loads everything Apple provides for this app (max 500). Free: no AI
            tokens used.
          </span>
        </div>
      </section>

      {/* Tab bar: one view at a time, with a shared context line */}
      <section className="flex flex-col gap-4">
        <div className="flex flex-col gap-2 border-b">
          <p className="text-xs text-muted-foreground">
            Viewing: <span className="font-medium">{countryLabel}</span> ·{" "}
            {sortLabel} · app {appId.trim() || "?"}
          </p>
          <div role="tablist" className="flex gap-1">
            {TABS.map((item, index) => {
              const badge = tabBadge(item.id);
              const active = tab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => setTab(item.id)}
                  className={`-mb-px flex items-center gap-2 border-b-2 px-3 py-2 text-sm ${
                    active
                      ? "border-primary font-semibold"
                      : "border-transparent text-muted-foreground hover:text-foreground"
                  }`}
                >
                  <span>
                    {index + 1}. {item.label}
                  </span>
                  {badge && (
                    <span className="rounded-full bg-muted px-1.5 py-0.5 text-xs">
                      {badge}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        </div>

        {/* TAB 1: Reviews */}
        {tab === "reviews" && (
          <div className="flex flex-col gap-3">
            {fetchError && fetchError.key === key && (
              <p className="text-sm text-destructive">{fetchError.message}</p>
            )}

            {!fetched ? (
              <EmptyState
                title="No reviews fetched yet"
                body={`Click "Fetch reviews" above to load ${countryLabel} reviews. Results for each country are kept separately.`}
              />
            ) : (
              <>
                <div className="flex flex-col gap-1 rounded-lg border p-3 text-sm">
                  <p>
                    <span className="font-medium">
                      Apple returned {fetched.stats.fetched} reviews
                    </span>{" "}
                    ({fetched.meta.pagesFetched} page
                    {fetched.meta.pagesFetched === 1 ? "" : "s"}), and{" "}
                    <span className="font-medium">
                      {fetched.stats.kept} are kept
                    </span>{" "}
                    after cleaning.
                  </p>
                  <p className="text-xs text-muted-foreground">
                    Removed: {fetched.stats.droppedReasons.tooShort} too short,{" "}
                    {fetched.stats.droppedReasons.emojiOnly} emoji-only,{" "}
                    {fetched.stats.droppedReasons.duplicate} duplicate,{" "}
                    {fetched.stats.droppedReasons.nearDuplicate} near-duplicate.
                  </p>
                  <p
                    className={`text-xs ${
                      fetched.meta.stoppedReason === "error"
                        ? "text-yellow-600"
                        : "text-muted-foreground"
                    }`}
                  >
                    {fetchNote(fetched.meta)}
                  </p>
                  <Button
                    onClick={() => setTab("classify")}
                    className="mt-1 w-fit"
                  >
                    Next: classify these reviews →
                  </Button>
                </div>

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
              </>
            )}
          </div>
        )}

        {/* TAB 2: Classification */}
        {tab === "classify" && (
          <div className="flex flex-col gap-4">
            <div className="flex flex-col gap-2 rounded-lg border p-3">
              <div className="flex flex-wrap items-end gap-3">
                <div className="flex flex-col gap-1.5 text-sm font-medium">
                  <span>How many reviews to classify</span>
                  <Select
                    items={LIMIT_OPTIONS}
                    value={limit}
                    disabled={busy}
                    onValueChange={(value) => setLimit(value ?? "50")}
                  >
                    <SelectTrigger className="w-60">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {LIMIT_OPTIONS.map((option) => (
                        <SelectItem key={option.value} value={option.value}>
                          {option.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>

                <Button
                  onClick={startClassify}
                  disabled={busy}
                  className="w-fit"
                >
                  {isClassifying ? "Classifying…" : "Classify"}
                </Button>

                {isClassifying && (
                  <Button
                    variant="outline"
                    onClick={cancelClassify}
                    className="w-fit"
                  >
                    Cancel
                  </Button>
                )}
              </div>
              <p className="text-xs text-muted-foreground">
                {fetched
                  ? `Uses the ${fetched.stats.kept} reviews already fetched. A smaller number takes an even sample across them. Each review costs AI tokens, so 50 is the cheapest way to try it.`
                  : "No reviews fetched yet. Classify will fetch them first."}
              </p>
            </div>

            {!view ? (
              <EmptyState
                title={loading ? "Fetching reviews…" : "Nothing classified yet"}
                body={
                  loading
                    ? "Classification starts as soon as the reviews are loaded."
                    : `Choose how many reviews to classify and click Classify for ${countryLabel}.`
                }
              />
            ) : (
              <>
                <div className="flex flex-col gap-1.5">
                  <div className="flex flex-wrap justify-between gap-2 text-sm">
                    <span>
                      {view.status === "running" && (view.phase || "Starting…")}
                      {view.status === "done" && "Done"}
                      {view.status === "cancelled" && "Cancelled"}
                      {view.status === "error" && "Failed"}
                    </span>
                    <span className="text-muted-foreground">
                      {classified.length}/{view.totalCount || "?"} reviews ·
                      batch {view.batchIndex}/{view.totalBatches || "?"} ·{" "}
                      {view.tokens.toLocaleString()} tokens ·{" "}
                      {(view.elapsedMs / 1000).toFixed(1)}s
                    </span>
                  </div>
                  <div className="h-2 w-full overflow-hidden rounded bg-muted">
                    <div
                      className="h-full bg-primary transition-all"
                      style={{ width: `${progressPct}%` }}
                    />
                  </div>
                </div>

                {view.status !== "running" && okReviews.length > 0 && (
                  <div className="flex flex-col gap-1 rounded-lg border p-3 text-sm">
                    <p>
                      <span className="font-medium">
                        {okReviews.length} reviews classified
                      </span>
                      {classified.length - okReviews.length > 0 &&
                        `, ${classified.length - okReviews.length} failed`}
                      . Next: see the KPIs and the executive summary.
                    </p>
                    <Button
                      onClick={() => setTab("insights")}
                      className="mt-1 w-fit"
                    >
                      Next: view insights →
                    </Button>
                  </div>
                )}

                {view.fatalError && (
                  <div className="rounded border-l-4 border-red-500 bg-red-100 p-3">
                    <p className="font-medium text-red-800">
                      {view.fatalError}
                    </p>
                    <button
                      onClick={startClassify}
                      disabled={busy}
                      className="mt-2 text-sm text-red-800 underline"
                    >
                      Retry
                    </button>
                  </div>
                )}

                {view.warnings.length > 0 && (
                  <ul className="list-disc pl-5 text-sm text-yellow-600">
                    {view.warnings.map((w, i) => (
                      <li key={i}>{w}</li>
                    ))}
                  </ul>
                )}

                {classified.length > 0 && (
                  <>
                    <div className="flex flex-wrap items-end gap-4">
                      <div className="flex flex-col gap-1.5 text-sm font-medium">
                        <span>Category</span>
                        <Select
                          items={categoryOptions}
                          value={activeCategory}
                          onValueChange={(value) =>
                            setCategoryFilter(value ?? "all")
                          }
                        >
                          <SelectTrigger className="w-52">
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            {categoryOptions.map((option) => (
                              <SelectItem
                                key={option.value}
                                value={option.value}
                              >
                                {option.label}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      </div>

                      <div className="flex flex-col gap-1.5 text-sm font-medium">
                        <span>Severity</span>
                        <Select
                          items={SEVERITY_FILTERS}
                          value={severityFilter}
                          onValueChange={(value) =>
                            setSeverityFilter(value ?? "all")
                          }
                        >
                          <SelectTrigger className="w-44">
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            {SEVERITY_FILTERS.map((option) => (
                              <SelectItem
                                key={option.value}
                                value={option.value}
                              >
                                {option.label}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      </div>

                      <p className="pb-2 text-sm text-muted-foreground">
                        Showing {filteredResults.length} of {classified.length}{" "}
                        · {view.classifiedCount} classified,{" "}
                        {classified.filter((review) => review.failed).length}{" "}
                        failed
                      </p>
                    </div>

                    {filteredResults.length > 0 ? (
                      <div className="overflow-x-auto">
                        <table className="w-full border-collapse text-left text-sm">
                          <thead>
                            <tr className="border-b text-muted-foreground">
                              <th className="py-2 pr-4 font-medium">Rating</th>
                              <th className="py-2 pr-4 font-medium">
                                Category
                              </th>
                              <th className="py-2 pr-4 font-medium">
                                Severity
                              </th>
                              <th className="py-2 pr-4 font-medium">
                                Component
                              </th>
                              <th className="py-2 font-medium">Summary</th>
                            </tr>
                          </thead>
                          <tbody>
                            {filteredResults.map((review, index) => (
                              <tr
                                key={`${review.reviewId}-${index}`}
                                tabIndex={0}
                                onClick={() => setSelectedId(review.reviewId)}
                                onKeyDown={(event) => {
                                  if (event.key === "Enter") {
                                    setSelectedId(review.reviewId);
                                  }
                                }}
                                className="cursor-pointer border-b align-top hover:bg-muted/50"
                              >
                                <td className="py-2 pr-4">{review.rating}</td>
                                {review.classification ? (
                                  <>
                                    <td className="py-2 pr-4">
                                      <CategoryChip
                                        category={
                                          review.classification.category
                                        }
                                      />
                                    </td>
                                    <td className="py-2 pr-4">
                                      <SeverityBadge
                                        severity={
                                          review.classification.severity
                                        }
                                      />
                                    </td>
                                    <td className="py-2 pr-4">
                                      {review.classification.component}
                                    </td>
                                    <td className="py-2">
                                      <p>{review.classification.summary}</p>
                                      <p className="mt-1 text-xs italic text-muted-foreground">
                                        “{review.classification.quote}”
                                      </p>
                                    </td>
                                  </>
                                ) : (
                                  <td
                                    colSpan={4}
                                    className="py-2 text-red-600"
                                  >
                                    Classification failed for this review
                                  </td>
                                )}
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    ) : (
                      <p className="text-sm text-muted-foreground">
                        No classified reviews match these filters.
                      </p>
                    )}
                  </>
                )}

              </>
            )}
          </div>
        )}

        {/* TAB 3: Insights */}
        {tab === "insights" && (
          <div className="flex flex-col gap-6">
            {okReviews.length === 0 ? (
              <EmptyState
                title="No insights yet"
                body={`Classify some ${countryLabel} reviews first. KPIs and the executive summary are built from them.`}
                action={
                  <Button
                    variant="outline"
                    onClick={() => setTab("classify")}
                    className="w-fit"
                  >
                    Go to Classification
                  </Button>
                }
              />
            ) : (
              <>
                <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                  <Kpi
                    label="Crash mentions"
                    value={String(crashCount)}
                    hint="keyword match: crash, freeze, force close"
                  />
                  <Kpi
                    label="Avg rating"
                    value={avgRating !== null ? avgRating.toFixed(2) : "n/a"}
                    hint="stars; stand-in for sentiment"
                  />
                  <Kpi
                    label="Equivalent token cost"
                    value={`$${equivalentCost.toFixed(4)}`}
                    hint={`paid-tier rate (${PRICING.model}); real cost $0 on free tier`}
                  />
                  <Kpi
                    label="p95 batch latency"
                    value={
                      p95Latency !== null
                        ? `${(p95Latency / 1000).toFixed(1)}s`
                        : "n/a"
                    }
                    hint={`over ${view?.batchLatencies.length ?? 0} batch${view?.batchLatencies.length === 1 ? "" : "es"}`}
                  />
                </div>

                <section className="flex flex-col gap-4 rounded-lg border p-4">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div>
                      <h2 className="font-semibold">Executive summary</h2>
                      <p className="text-xs text-muted-foreground">
                        Top bugs and requests across {okReviews.length}{" "}
                        classified reviews. Evidence counts are verified
                        against real review IDs.
                      </p>
                    </div>
                    <Button
                      onClick={generateSummary}
                      disabled={busy}
                      className="w-fit"
                    >
                      {summaryLoading
                        ? "Generating…"
                        : summary
                          ? "Regenerate"
                          : "Generate summary"}
                    </Button>
                  </div>

                  {summaryError && summaryError.key === key && (
                    <p className="text-sm text-destructive">
                      {summaryError.message}
                    </p>
                  )}

                  {summary && (
                    <div className="grid gap-6 md:grid-cols-2">
                      <SummaryGroup
                        heading="Top bugs"
                        items={summary.topBugs}
                        byId={byId}
                        onOpen={setSelectedId}
                      />
                      <SummaryGroup
                        heading="Top requests"
                        items={summary.topRequests}
                        byId={byId}
                        onOpen={setSelectedId}
                      />
                    </div>
                  )}
                </section>
              </>
            )}
          </div>
        )}
      </section>

      {/* Evidence drawer (overlay, works from any tab) */}
      {selected && (
        <div className="fixed inset-0 z-50 flex justify-end">
          <button
            type="button"
            aria-label="Close evidence drawer"
            className="absolute inset-0 bg-black/40"
            onClick={() => setSelectedId(null)}
          />
          <aside
            role="dialog"
            aria-modal="true"
            aria-label="Review evidence"
            className="relative flex h-full w-full max-w-md flex-col gap-4 overflow-y-auto bg-background p-6 shadow-xl"
          >
            <div className="flex items-start justify-between gap-3">
              <div>
                <h2 className="font-semibold">Evidence</h2>
                <p className="text-xs text-muted-foreground">
                  ★{selected.rating} · v{selected.version || "?"} ·{" "}
                  {selected.date.slice(0, 10)}
                </p>
              </div>
              <Button
                variant="outline"
                size="sm"
                onClick={() => setSelectedId(null)}
              >
                Close
              </Button>
            </div>

            {selected.classification ? (
              <>
                <div className="flex flex-wrap items-center gap-2">
                  <CategoryChip category={selected.classification.category} />
                  <SeverityBadge severity={selected.classification.severity} />
                  <span className="text-xs text-muted-foreground">
                    component: {selected.classification.component}
                  </span>
                </div>

                <div>
                  <h3 className="text-xs font-medium text-muted-foreground">
                    AI summary
                  </h3>
                  <p className="text-sm">{selected.classification.summary}</p>
                </div>

                <div>
                  <h3 className="text-xs font-medium text-muted-foreground">
                    Quote the AI cited
                  </h3>
                  <p className="text-sm italic">
                    “{selected.classification.quote}”
                  </p>
                </div>
              </>
            ) : (
              <p className="text-sm text-red-600">
                Classification failed for this review.
              </p>
            )}

            <div>
              <h3 className="text-xs font-medium text-muted-foreground">
                Raw review
              </h3>
              {selected.title && (
                <p className="mt-1 text-sm font-semibold">
                  <Highlighted
                    text={selected.title}
                    quote={selected.classification?.quote ?? ""}
                  />
                </p>
              )}
              <p className="mt-1 whitespace-pre-wrap text-sm">
                <Highlighted
                  text={selected.body}
                  quote={selected.classification?.quote ?? ""}
                />
              </p>
            </div>

            {selected.classification && (
              <CopyButton
                label="Copy as Linear/Jira PRD"
                getText={() =>
                  buildPrd(
                    selected.classification!.summary,
                    selected.classification!.summary,
                    [selected],
                  )
                }
              />
            )}
          </aside>
        </div>
      )}
    </main>
  );
}
