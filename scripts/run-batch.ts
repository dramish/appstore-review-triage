import { access, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  runPipeline,
  type PipelineMeta,
  type PipelineReview,
  type PipelineSample,
  type PipelineSort,
} from "../lib/pipeline";

type SortOption = PipelineSort;
type SampleOption = PipelineSample;

type Options = {
  appId: string;
  country: string;
  sort: SortOption;
  count: number;
  sample: SampleOption;
};

type OutputReview = PipelineReview;

type Output = {
  meta: {
    appId: string;
    country: string;
    sort: SortOption;
    sample: SampleOption;
    model: string;
    promptVersion: string;
    fetched: number;
    kept: number;
    classified: number;
    failed: number;
    createdAt: string;
    tokens: {
      prompt: number;
      output: number;
      total: number;
    };
    totalLatencyMs: number;
    retried429Count: number;
    repairedBatches: number;
  };
  reviews: OutputReview[];
};

const DEFAULT_APP_ID = "389801252";
const DEFAULT_COUNTRY = "in";
const DEFAULT_SORT: SortOption = "mostrecent";
const DEFAULT_COUNT = 100;
const DEFAULT_SAMPLE: SampleOption = "spread";
const SAMPLE_SEED = 42;
const ALLOWED_OPTIONS = new Set([
  "appId",
  "country",
  "sort",
  "count",
  "sample",
]);

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function parseArgs(argv: string[]): Options {
  const values = new Map<string, string>();

  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (!argument.startsWith("--")) {
      throw new Error(`Unexpected argument: ${argument}`);
    }

    const [name, inlineValue] = argument.slice(2).split("=", 2);
    if (!ALLOWED_OPTIONS.has(name)) {
      throw new Error(`Unknown option: --${name}`);
    }
    if (values.has(name)) {
      throw new Error(`Duplicate option: --${name}`);
    }

    let value = inlineValue;
    if (value === undefined) {
      const next = argv[index + 1];
      if (next === undefined || next.startsWith("--")) {
        throw new Error(`Missing value for --${name}`);
      }
      value = next;
      index += 1;
    }

    values.set(name, value);
  }

  const sort = values.get("sort") ?? DEFAULT_SORT;
  if (sort !== "mostrecent" && sort !== "mosthelpful") {
    throw new Error('Invalid --sort: expected "mostrecent" or "mosthelpful".');
  }

  const sample = values.get("sample") ?? DEFAULT_SAMPLE;
  if (sample !== "first" && sample !== "spread") {
    throw new Error('Invalid --sample: expected "first" or "spread".');
  }

  const count = Number(values.get("count") ?? DEFAULT_COUNT);
  if (!Number.isInteger(count) || count < 1) {
    throw new Error("Invalid --count: expected a positive integer.");
  }

  return {
    appId: values.get("appId") ?? DEFAULT_APP_ID,
    country: (values.get("country") ?? DEFAULT_COUNTRY).toLowerCase(),
    sort,
    count,
    sample,
  };
}

function categorySummary(reviews: OutputReview[]) {
  const byCategory = new Map<
    string,
    { count: number; severitySum: number }
  >();

  for (const review of reviews) {
    if (!review.classification) continue;

    const current = byCategory.get(review.classification.category) ?? {
      count: 0,
      severitySum: 0,
    };
    current.count += 1;
    current.severitySum += review.classification.severity;
    byCategory.set(review.classification.category, current);
  }

  return [...byCategory.entries()]
    .map(([category, { count, severitySum }]) => ({
      category,
      count,
      avgSeverity: Number((severitySum / count).toFixed(2)),
    }))
    .sort(
      (left, right) =>
        right.count - left.count || left.category.localeCompare(right.category),
    );
}

function severityDistribution(reviews: OutputReview[]) {
  const counts = [0, 0, 0, 0, 0];

  for (const review of reviews) {
    if (review.classification) {
      counts[review.classification.severity - 1] += 1;
    }
  }

  return counts.map((count, index) => ({
    severity: index + 1,
    count,
  }));
}

function componentSummary(reviews: OutputReview[]) {
  const byComponent = new Map<string, number>();

  for (const review of reviews) {
    if (!review.classification) continue;
    const component = review.classification.component;
    byComponent.set(component, (byComponent.get(component) ?? 0) + 1);
  }

  return [...byComponent.entries()]
    .map(([component, count]) => ({ component, count }))
    .sort(
      (left, right) =>
        right.count - left.count ||
        left.component.localeCompare(right.component),
    );
}

function mulberry32(seed: number): () => number {
  return () => {
    let value = (seed += 0x6d2b79f5);
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function sampleRows(reviews: OutputReview[], count: number) {
  const rows: Array<{
    rating: number;
    title: string;
    category: string;
    severity: number;
    summary: string;
  }> = [];

  for (const review of reviews) {
    if (!review.classification) continue;
    rows.push({
      rating: review.rating,
      title: review.title,
      category: review.classification.category,
      severity: review.classification.severity,
      summary: review.classification.summary,
    });
  }

  const random = mulberry32(SAMPLE_SEED);
  for (let index = rows.length - 1; index > 0; index -= 1) {
    const swapIndex = Math.floor(random() * (index + 1));
    const temporary = rows[index];
    rows[index] = rows[swapIndex];
    rows[swapIndex] = temporary;
  }

  return rows.slice(0, Math.min(count, rows.length));
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function writeOutput(options: Options, output: Output): Promise<void> {
  const outputDir = path.join(process.cwd(), "data");
  await mkdir(outputDir, { recursive: true });

  const baseName = `classified-${options.appId}-${options.country}-${options.count}`;
  let outputPath = path.join(outputDir, `${baseName}.json`);

  if (await fileExists(outputPath)) {
    const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
    outputPath = path.join(outputDir, `${baseName}-${timestamp}.json`);

    let suffix = 1;
    while (await fileExists(outputPath)) {
      outputPath = path.join(
        outputDir,
        `${baseName}-${timestamp}-${suffix}.json`,
      );
      suffix += 1;
    }
  }

  await writeFile(outputPath, `${JSON.stringify(output, null, 2)}\n`, "utf8");
  console.log(`Saved ${path.relative(process.cwd(), outputPath)}`);
}

function printSummary(output: Output): void {
  const failedIds = output.reviews
    .filter((review) => review.failed)
    .map((review) => review.reviewId);

  console.log(`\nCategories`);
  console.table(categorySummary(output.reviews));

  console.log(`\nSeverity distribution`);
  console.table(severityDistribution(output.reviews));

  console.log(`\nComponents`);
  console.table(componentSummary(output.reviews));

  console.log(`\nFailed ids (${failedIds.length}): ${failedIds.join(", ") || "none"}`);
  console.log(
    `Tokens: prompt=${output.meta.tokens.prompt}, output=${output.meta.tokens.output}, total=${output.meta.tokens.total}`,
  );
  console.log(
    `Total time: ${(output.meta.totalLatencyMs / 1000).toFixed(1)}s`,
  );
  console.log(
    `429 retries: ${output.meta.retried429Count}; repaired batches: ${output.meta.repairedBatches}`,
  );

  console.log(`\nSample rows (seed ${SAMPLE_SEED})`);
  console.table(sampleRows(output.reviews, 10));
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const reviews: OutputReview[] = [];
  let meta: PipelineMeta | undefined;
  let fatalMessage: string | undefined;

  for await (const event of runPipeline(
    {
      appId: options.appId,
      country: options.country,
      sort: options.sort,
      count: options.count,
      sample: options.sample,
    },
  )) {
    switch (event.type) {
      case "start": {
        const { fetched, kept, total } = event;
        console.log(
          `Fetched ${fetched}, kept ${kept}; selected ${total} using ${options.sample} sampling.`,
        );
        if (total < options.count) {
          console.log(
            `Requested ${options.count} reviews; kept list has ${total}; classifying ${total}.`,
          );
        }
        break;
      }
      case "batch": {
        reviews.push(...event.reviews);
        console.log(
          `Batch ${event.index}/${event.of} done (${event.reviews.length} reviews, ${(
            event.latencyMs / 1000
          ).toFixed(1)}s)`,
        );
        break;
      }
      case "error": {
        if (event.fatal) {
          fatalMessage = event.message;
        } else {
          console.error(`Batch error: ${event.message}`);
        }
        break;
      }
      case "done": {
        meta = event.meta;
        break;
      }
    }
  }

  if (fatalMessage) {
    throw new Error(fatalMessage);
  }

  if (!meta) {
    throw new Error("Classification pipeline ended without completing.");
  }

  const output: Output = {
    meta: {
      appId: options.appId,
      country: options.country,
      sort: options.sort,
      sample: options.sample,
      model: meta.model,
      promptVersion: meta.promptVersion,
      fetched: meta.fetched,
      kept: meta.kept,
      classified: meta.classified,
      failed: meta.failed,
      createdAt: new Date().toISOString(),
      tokens: meta.tokens,
      totalLatencyMs: meta.totalLatencyMs,
      retried429Count: meta.retried429Count,
      repairedBatches: meta.repairedBatches,
    },
    reviews,
  };

  await writeOutput(options, output);
  printSummary(output);
}

void main().catch((error) => {
  console.error(errorMessage(error));
  process.exitCode = 1;
});
