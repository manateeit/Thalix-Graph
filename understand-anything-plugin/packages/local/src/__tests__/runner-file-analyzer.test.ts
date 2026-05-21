import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  rmSync,
  readFileSync,
  existsSync,
  readdirSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { DEFAULT_LOCAL_CONFIG } from "../config.js";
import { runFileAnalyzer, type RunnerBatch } from "../runner-file-analyzer.js";
import type {
  LMStudioClient,
  ChatRequest,
  ChatResponse,
} from "../client.js";

function makeMockClient(
  responseFor: (callIndex: number) => { content: string; usage?: ChatResponse["usage"] },
): LMStudioClient {
  let idx = 0;
  const chat = vi.fn(async (_req: ChatRequest): Promise<ChatResponse> => {
    const r = responseFor(idx++);
    return {
      content: r.content,
      usage: r.usage ?? { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
      finishedCleanly: true,
      raw: {},
    };
  });
  return { chat } as unknown as LMStudioClient;
}

const validBatchOutput = (paths: string[]): string => {
  return JSON.stringify({
    nodes: paths.map((p) => ({ id: `file:${p}`, type: "file" })),
    edges: [],
  });
};

function makeMockExtractor(batchFileMap: Record<number, string[]>) {
  return vi.fn(async (opts: {
    pluginRoot: string;
    inputPath: string;
    outputPath: string;
  }) => {
    // The runner names its temp files local-batch-<N>-input.json. Parse N out.
    const match = /local-batch-(\d+)-input\.json$/.exec(opts.inputPath);
    const n = match ? Number(match[1]) : 0;
    const paths = batchFileMap[n] ?? [];
    writeFileSync(
      opts.outputPath,
      JSON.stringify({
        scriptCompleted: true,
        filesAnalyzed: paths.length,
        filesSkipped: [],
        results: paths.map((p) => ({
          path: p,
          language: "typescript",
          fileCategory: "code",
          totalLines: 10,
          nonEmptyLines: 8,
          functions: [],
          classes: [],
          exports: [],
          callGraph: [],
          metrics: {
            importCount: 0,
            exportCount: 0,
            functionCount: 0,
            classCount: 0,
          },
        })),
      }),
    );
    return { exitCode: 0, stderr: "" };
  });
}

function makeBatch(index: number, paths: string[]): RunnerBatch {
  return {
    batchIndex: index,
    files: paths.map((p) => ({
      path: p,
      language: "typescript",
      sizeLines: 10,
      fileCategory: "code",
    })),
    batchImportData: Object.fromEntries(paths.map((p) => [p, []])),
  };
}

describe("runFileAnalyzer", () => {
  let projectRoot: string;
  const pluginRoot = "/fake/plugin/root";

  beforeEach(() => {
    projectRoot = mkdtempSync(join(tmpdir(), "ua-local-runner-"));
    // Create at least one source file so readFile doesn't surface errors.
    mkdirSync(resolve(projectRoot, "src"), { recursive: true });
    writeFileSync(resolve(projectRoot, "src/a.ts"), "export const a = 1;");
    writeFileSync(resolve(projectRoot, "src/b.ts"), "export const b = 2;");
    writeFileSync(resolve(projectRoot, "src/c.ts"), "export const c = 3;");
    writeFileSync(resolve(projectRoot, "src/d.ts"), "export const d = 4;");
  });

  afterEach(() => {
    rmSync(projectRoot, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it("happy path: one batch writes batch-0.json", async () => {
    const batches = [makeBatch(0, ["src/a.ts", "src/b.ts"])];
    const extractor = makeMockExtractor({ 0: ["src/a.ts", "src/b.ts"] });
    const client = makeMockClient(() => ({
      content: validBatchOutput(["src/a.ts", "src/b.ts"]),
    }));

    const outcome = await runFileAnalyzer({
      projectRoot,
      pluginRoot,
      batches,
      config: { ...DEFAULT_LOCAL_CONFIG, concurrency: 1 },
      projectName: "test",
      languages: ["typescript"],
      client,
      runExtractor: extractor,
    });

    expect(outcome.batchesProcessed).toBe(1);
    expect(outcome.batchesFailed).toBe(0);
    expect(outcome.filesSucceeded).toBe(2);
    expect(outcome.filesFailed).toBe(0);
    expect(outcome.aborted).toBe(false);
    expect(extractor).toHaveBeenCalledTimes(1);

    const out = readFileSync(
      resolve(projectRoot, ".understand-anything/intermediate/batch-0.json"),
      "utf-8",
    );
    const parsed = JSON.parse(out);
    expect(parsed.nodes).toHaveLength(2);
    expect(Array.isArray(parsed.edges)).toBe(true);
  });

  it("processes two batches with concurrency=2", async () => {
    const batches = [
      makeBatch(0, ["src/a.ts"]),
      makeBatch(1, ["src/b.ts"]),
    ];
    const extractor = makeMockExtractor({ 0: ["src/a.ts"], 1: ["src/b.ts"] });
    const client = makeMockClient((i) => ({
      content: validBatchOutput([i === 0 ? "src/a.ts" : "src/b.ts"]),
    }));

    const outcome = await runFileAnalyzer({
      projectRoot,
      pluginRoot,
      batches,
      config: { ...DEFAULT_LOCAL_CONFIG, concurrency: 2 },
      projectName: "test",
      languages: ["typescript"],
      client,
      runExtractor: extractor,
    });

    expect(outcome.batchesProcessed).toBe(2);
    expect(outcome.aborted).toBe(false);
    const dir = resolve(projectRoot, ".understand-anything/intermediate");
    const files = readdirSync(dir).filter((f) => f.startsWith("batch-"));
    expect(files.sort()).toEqual(["batch-0.json", "batch-1.json"]);
  });

  it("failed batch logs to local-progress.jsonl and continues", async () => {
    const batches = [
      makeBatch(0, ["src/a.ts"]),
      makeBatch(1, ["src/b.ts"]),
    ];
    const extractor = makeMockExtractor({ 0: ["src/a.ts"], 1: ["src/b.ts"] });
    // First call returns garbage every time; second call returns valid.
    let firstBatchAttempts = 0;
    const client = makeMockClient((i) => {
      // The runner doesn't guarantee call ordering across concurrent batches,
      // but with concurrency=1 batch 0 runs first.
      if (firstBatchAttempts < 3) {
        firstBatchAttempts++;
        return { content: "not json" };
      }
      return { content: validBatchOutput(["src/b.ts"]) };
    });

    const outcome = await runFileAnalyzer({
      projectRoot,
      pluginRoot,
      batches,
      config: {
        ...DEFAULT_LOCAL_CONFIG,
        concurrency: 1,
        maxRetriesPerBatch: 2,
        failureAbortThreshold: 0.9, // don't abort
      },
      projectName: "test",
      languages: ["typescript"],
      client,
      runExtractor: extractor,
    });

    expect(outcome.batchesFailed).toBe(1);
    expect(outcome.batchesProcessed).toBe(1);
    expect(outcome.filesFailed).toBe(1);
    expect(outcome.filesSucceeded).toBe(1);

    const progressPath = resolve(
      projectRoot,
      ".understand-anything/intermediate/local-progress.jsonl",
    );
    expect(existsSync(progressPath)).toBe(true);
    const lines = readFileSync(progressPath, "utf-8").trim().split("\n");
    const events = lines.map((l) => JSON.parse(l));
    const failed = events.find((e: { status: string }) => e.status === "failed");
    expect(failed).toBeDefined();
    expect(failed.batchIndex).toBe(0);
    // batch-0.json must NOT exist (partial writes forbidden on failure).
    expect(
      existsSync(resolve(projectRoot, ".understand-anything/intermediate/batch-0.json")),
    ).toBe(false);
    expect(
      existsSync(resolve(projectRoot, ".understand-anything/intermediate/batch-1.json")),
    ).toBe(true);
  });

  it("abort threshold halts after in-flight batches", async () => {
    const batches = [
      makeBatch(0, ["src/a.ts"]),
      makeBatch(1, ["src/b.ts"]),
      makeBatch(2, ["src/c.ts"]),
      makeBatch(3, ["src/d.ts"]),
    ];
    const extractor = makeMockExtractor({
      0: ["src/a.ts"],
      1: ["src/b.ts"],
      2: ["src/c.ts"],
      3: ["src/d.ts"],
    });
    // Every call fails — so files will pile up failures fast.
    const client = makeMockClient(() => ({ content: "not json" }));

    const outcome = await runFileAnalyzer({
      projectRoot,
      pluginRoot,
      batches,
      config: {
        ...DEFAULT_LOCAL_CONFIG,
        concurrency: 1,
        maxRetriesPerBatch: 0, // fail-fast per batch
        failureAbortThreshold: 0.2, // 1/4 = 25% > 20% trips abort after batch 0
      },
      projectName: "test",
      languages: ["typescript"],
      client,
      runExtractor: extractor,
    });

    expect(outcome.aborted).toBe(true);
    // We should have stopped before processing all 4 batches.
    expect(outcome.batchesFailed + outcome.batchesProcessed).toBeLessThan(4);
  });
});
