import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { runPipeline, type PipelineEvent } from "@/lib/pipeline";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

// Optional: reviews the client already fetched and cleaned (payload-capped).
const ReviewSchema = z.object({
  id: z.string().max(64),
  rating: z.number().int().min(0).max(5),
  title: z.string().max(500),
  text: z.string().max(10_000),
  version: z.string().max(64),
  date: z.string().max(64),
  helpfulness: z.number().default(0),
  textForModel: z.string().max(10_000),
});

const RequestSchema = z.object({
  appId: z
    .string()
    .trim()
    .regex(/^\d+$/, "appId must be a numeric App Store app ID."),
  country: z.enum(["us", "in", "gb"]),
  sort: z.enum(["mostrecent", "mosthelpful"]).default("mostrecent"),
  count: z.number().int().min(1).max(500).default(50),
  reviews: z.array(ReviewSchema).max(500).optional(),
  fetchedCount: z.number().int().min(0).max(100000).optional(),
});

function safeErrorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const apiKey = process.env.GEMINI_API_KEY;
  const redacted = apiKey ? message.split(apiKey).join("[redacted]") : message;
  return redacted.slice(0, 500);
}

export async function POST(request: NextRequest) {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json(
      { error: "Request body must be valid JSON." },
      { status: 400 },
    );
  }

  const parsed = RequestSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      {
        error:
          parsed.error.issues[0]?.message ?? "Invalid classification request.",
      },
      { status: 400 },
    );
  }

  const encoder = new TextEncoder();
  const abortController = new AbortController();
  const abort = () => abortController.abort(request.signal.reason);
  let cancelled = false;

  if (request.signal.aborted) {
    abort();
  } else {
    request.signal.addEventListener("abort", abort, { once: true });
  }

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      let closed = false;

      const send = (event: PipelineEvent) => {
        if (closed || cancelled || abortController.signal.aborted) return;

        try {
          controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`));
        } catch {
          closed = true;
        }
      };

      try {
        for await (const event of runPipeline(
          {
            appId: parsed.data.appId,
            country: parsed.data.country,
            sort: parsed.data.sort,
            count: parsed.data.count,
            preFetched: parsed.data.reviews
              ? {
                  reviews: parsed.data.reviews,
                  fetched:
                    parsed.data.fetchedCount ?? parsed.data.reviews.length,
                  kept: parsed.data.reviews.length,
                }
              : undefined,
          },
          abortController.signal,
        )) {
          if (cancelled || abortController.signal.aborted) break;
          send(event);
        }
      } catch (error) {
        if (!abortController.signal.aborted) {
          send({
            type: "error",
            message: safeErrorMessage(error),
            fatal: true,
          });
        }
      } finally {
        request.signal.removeEventListener("abort", abort);

        if (!closed) {
          try {
            controller.close();
          } catch {
            closed = true;
          }
        }
      }
    },
    cancel() {
      cancelled = true;
      abortController.abort();
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "application/x-ndjson; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      "X-Accel-Buffering": "no",
    },
  });
}
