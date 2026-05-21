/**
 * Phase 1.5 — local-run report writer.
 *
 * Writes (or appends to) `<projectRoot>/.understand-anything/local-run-report.json`
 * with a `runs: ReportEntry[]` array. Each phase invocation appends one entry so
 * file-analyzer + architecture-analyzer reports accumulate cleanly.
 */

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { RunnerOutcome } from "./runner-file-analyzer.js";

export type ReportPhase = "file-analyzer" | "architecture-analyzer";

export interface ReportInput {
  phase: ReportPhase;
  model: string;
  outcome: RunnerOutcome;
  concurrency: number;
  /** Sum of input source characters across the run; powers the rough Claude estimate. */
  totalInputChars: number;
}

export interface ReportEntry {
  phase: ReportPhase;
  model: string;
  filesProcessed: number;
  filesFailed: number;
  concurrency: number;
  wallClockMs: number;
  tokensIn: number;
  tokensOut: number;
  estimatedClaudeTokensSaved: string;
  aborted: boolean;
  ts: string;
}

export interface ReportFile {
  runs: ReportEntry[];
}

function estimateClaudeTokens(totalInputChars: number): string {
  const tokens = Math.round((totalInputChars * 0.25) / 1000);
  return `~${tokens}k tokens (rough: input chars × 0.25)`;
}

function buildEntry(input: ReportInput): ReportEntry {
  return {
    phase: input.phase,
    model: input.model,
    filesProcessed: input.outcome.filesSucceeded,
    filesFailed: input.outcome.filesFailed,
    concurrency: input.concurrency,
    wallClockMs: input.outcome.wallClockMs,
    tokensIn: input.outcome.tokensIn,
    tokensOut: input.outcome.tokensOut,
    estimatedClaudeTokensSaved: estimateClaudeTokens(input.totalInputChars),
    aborted: input.outcome.aborted,
    ts: new Date().toISOString(),
  };
}

export async function writeLocalRunReport(
  projectRoot: string,
  input: ReportInput,
): Promise<void> {
  const dir = resolve(projectRoot, ".understand-anything");
  await mkdir(dir, { recursive: true });
  const path = resolve(dir, "local-run-report.json");

  let existing: ReportFile = { runs: [] };
  try {
    const raw = await readFile(path, "utf-8");
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === "object" && Array.isArray((parsed as ReportFile).runs)) {
      existing = parsed as ReportFile;
    }
  } catch {
    // File missing or unreadable — start fresh.
  }

  existing.runs.push(buildEntry(input));
  await writeFile(path, JSON.stringify(existing, null, 2), "utf-8");
}
