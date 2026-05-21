import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { writeLocalRunReport } from "../report.js";
import type { RunnerOutcome } from "../runner-file-analyzer.js";

const baseOutcome = (over: Partial<RunnerOutcome> = {}): RunnerOutcome => ({
  batchesProcessed: 5,
  batchesFailed: 0,
  filesAttempted: 50,
  filesSucceeded: 50,
  filesFailed: 0,
  wallClockMs: 12345,
  tokensIn: 1000,
  tokensOut: 500,
  aborted: false,
  ...over,
});

describe("writeLocalRunReport", () => {
  let projectRoot: string;

  beforeEach(() => {
    projectRoot = mkdtempSync(join(tmpdir(), "ua-local-report-"));
  });

  afterEach(() => {
    rmSync(projectRoot, { recursive: true, force: true });
  });

  it("writes a fresh report with one run entry", async () => {
    await writeLocalRunReport(projectRoot, {
      phase: "file-analyzer",
      model: "qwen/qwen3-coder-next",
      outcome: baseOutcome(),
      concurrency: 2,
      totalInputChars: 4_000_000,
    });
    const path = resolve(projectRoot, ".understand-anything/local-run-report.json");
    const parsed = JSON.parse(readFileSync(path, "utf-8"));
    expect(parsed.runs).toHaveLength(1);
    const entry = parsed.runs[0];
    expect(entry.phase).toBe("file-analyzer");
    expect(entry.model).toBe("qwen/qwen3-coder-next");
    expect(entry.filesProcessed).toBe(50);
    expect(entry.tokensIn).toBe(1000);
    expect(entry.estimatedClaudeTokensSaved).toMatch(/^~1000k tokens/);
  });

  it("appends to an existing runs array", async () => {
    mkdirSync(resolve(projectRoot, ".understand-anything"), { recursive: true });
    const existing = {
      runs: [
        {
          phase: "file-analyzer",
          model: "old-model",
          filesProcessed: 1,
          filesFailed: 0,
          concurrency: 1,
          wallClockMs: 1,
          tokensIn: 1,
          tokensOut: 1,
          estimatedClaudeTokensSaved: "~0k tokens",
          aborted: false,
          ts: "2025-01-01T00:00:00.000Z",
        },
      ],
    };
    writeFileSync(
      resolve(projectRoot, ".understand-anything/local-run-report.json"),
      JSON.stringify(existing),
    );

    await writeLocalRunReport(projectRoot, {
      phase: "architecture-analyzer",
      model: "openai/gpt-oss-120b",
      outcome: baseOutcome({ filesSucceeded: 1, filesAttempted: 1 }),
      concurrency: 1,
      totalInputChars: 8000,
    });

    const parsed = JSON.parse(
      readFileSync(resolve(projectRoot, ".understand-anything/local-run-report.json"), "utf-8"),
    );
    expect(parsed.runs).toHaveLength(2);
    expect(parsed.runs[0].model).toBe("old-model");
    expect(parsed.runs[1].phase).toBe("architecture-analyzer");
    expect(parsed.runs[1].model).toBe("openai/gpt-oss-120b");
  });

  it("recovers when existing file is malformed", async () => {
    mkdirSync(resolve(projectRoot, ".understand-anything"), { recursive: true });
    writeFileSync(
      resolve(projectRoot, ".understand-anything/local-run-report.json"),
      "not valid json",
    );
    await writeLocalRunReport(projectRoot, {
      phase: "file-analyzer",
      model: "m",
      outcome: baseOutcome(),
      concurrency: 1,
      totalInputChars: 0,
    });
    const parsed = JSON.parse(
      readFileSync(resolve(projectRoot, ".understand-anything/local-run-report.json"), "utf-8"),
    );
    expect(parsed.runs).toHaveLength(1);
  });
});
