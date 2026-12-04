"use client";

import { useState, useRef } from "react";

type Status = "idle" | "running" | "done" | "error" | "cancelled";

export interface ClassifySnapshot {
  status: "done" | "error" | "cancelled";
  results: unknown[];
  tokens: number;
  promptTokens: number;
  batchLatencies: number[];
  elapsedMs: number;
  totalCount: number;
  classifiedCount: number;
  totalBatches: number;
  warnings: string[];
  fatalError: string | null;
}

export interface UseClassifyReturn {
  status: Status;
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
  results: unknown[];
  fetchInProgress: boolean;
  fetch: (
    appId: string,
    country: string,
    sort: string,
    count: number,
    preFetched?: { reviews: unknown[]; fetchedCount: number },
  ) => Promise<ClassifySnapshot>;
  cancel: () => void;
}

export function useClassify(): UseClassifyReturn {
  const [status, setStatus] = useState<Status>("idle");
  const [phase, setPhase] = useState("");
  const [batchIndex, setBatchIndex] = useState(0);
  const [totalBatches, setTotalBatches] = useState(0);
  const [classifiedCount, setClassifiedCount] = useState(0);
  const [totalCount, setTotalCount] = useState(0);
  const [tokens, setTokens] = useState(0);
  const [promptTokens, setPromptTokens] = useState(0);
  const [batchLatencies, setBatchLatencies] = useState<number[]>([]);
  const [elapsedMs, setElapsedMs] = useState(0);
  const [warnings, setWarnings] = useState<string[]>([]);
  const [fatalError, setFatalError] = useState<string | null>(null);
  const [results, setResults] = useState<unknown[]>([]);
  const [fetchInProgress, setFetchInProgress] = useState(false);
  const abortRef = useRef<AbortController | null>(null);

  // NOTE: named "classify", NOT "fetch", so it doesn't shadow the global fetch.
  const classify = async (
    appId: string,
    country: string,
    sort: string,
    count: number,
    preFetched?: { reviews: unknown[]; fetchedCount: number },
  ): Promise<ClassifySnapshot> => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    setStatus("running");
    setFetchInProgress(true);
    setPhase("");
    setBatchIndex(0);
    setTotalBatches(0);
    setClassifiedCount(0);
    setTotalCount(0);
    setTokens(0);
    setPromptTokens(0);
    setBatchLatencies([]);
    setElapsedMs(0);
    setWarnings([]);
    setFatalError(null);
    setResults([]);

    const start = Date.now();
    let sawFatal = false;
    let finalStatus: ClassifySnapshot["status"] = "done";

    // Local accumulators so the caller gets a complete snapshot when the run ends.
    const acc = {
      results: [] as unknown[],
      tokens: 0,
      promptTokens: 0,
      batchLatencies: [] as number[],
      classifiedCount: 0,
      totalCount: 0,
      totalBatches: 0,
      warnings: [] as string[],
      fatalError: null as string | null,
    };

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const handleEvent = (event: any) => {
      switch (event.type) {
        case "phase":
          setPhase(event.message);
          break;
        case "start":
          acc.totalCount = event.total;
          acc.totalBatches = event.batches;
          setTotalCount(event.total);
          setTotalBatches(event.batches);
          break;
        case "batch":
          acc.results.push(...event.reviews);
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          acc.classifiedCount += event.reviews.filter((r: any) => !r.failed).length;
          acc.tokens += event.usage?.totalTokens ?? 0;
          acc.promptTokens += event.usage?.promptTokens ?? 0;
          acc.batchLatencies.push(event.latencyMs ?? 0);
          setBatchIndex(event.index);
          setResults((prev) => [...prev, ...event.reviews]);
          setClassifiedCount(
            (c) =>
              // eslint-disable-next-line @typescript-eslint/no-explicit-any
              c + event.reviews.filter((r: any) => !r.failed).length,
          );
          setTokens((t) => t + (event.usage?.totalTokens ?? 0));
          setPromptTokens((t) => t + (event.usage?.promptTokens ?? 0));
          setBatchLatencies((l) => [...l, event.latencyMs ?? 0]);
          setElapsedMs(Date.now() - start);
          break;
        case "error":
          if (event.fatal) {
            sawFatal = true;
            acc.fatalError = event.message;
            setFatalError(event.message);
            setStatus("error");
          } else {
            acc.warnings.push(event.message);
            setWarnings((w) => [...w, event.message]);
          }
          break;
        case "done":
          setElapsedMs(Date.now() - start);
          break;
      }
    };

    try {
      const response = await fetch("/api/classify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          appId,
          country,
          sort,
          count,
          reviews: preFetched?.reviews,
          fetchedCount: preFetched?.fetchedCount,
        }),
        signal: controller.signal,
      });

      if (!response.ok || !response.body) {
        const data = await response.json().catch(() => null);
        throw new Error(data?.error ?? `Classify failed (${response.status})`);
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          if (line.trim()) handleEvent(JSON.parse(line));
        }
      }
      if (buffer.trim()) handleEvent(JSON.parse(buffer));

      if (sawFatal) {
        finalStatus = "error";
      } else {
        setStatus("done");
      }
    } catch (err) {
      if (controller.signal.aborted) {
        finalStatus = "cancelled";
        setStatus("cancelled");
      } else {
        const message = err instanceof Error ? err.message : String(err);
        finalStatus = "error";
        acc.fatalError = message;
        setFatalError(message);
        setStatus("error");
      }
    } finally {
      setFetchInProgress(false);
    }

    return {
      status: finalStatus,
      results: acc.results,
      tokens: acc.tokens,
      promptTokens: acc.promptTokens,
      batchLatencies: acc.batchLatencies,
      elapsedMs: Date.now() - start,
      totalCount: acc.totalCount,
      classifiedCount: acc.classifiedCount,
      totalBatches: acc.totalBatches,
      warnings: acc.warnings,
      fatalError: acc.fatalError,
    };
  };

  const cancel = () => {
    abortRef.current?.abort();
  };

  return {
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
    fetchInProgress,
    fetch: classify,
    cancel,
  };
}
