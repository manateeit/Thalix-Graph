/**
 * File-analyzer runner — local-model replacement for the Claude `file-analyzer`
 * subagent path. Produces byte-identical-shape `batch-<N>.json` outputs so the
 * existing `merge-batch-graphs.py` and downstream phases work unchanged.
 */

import { mkdir, readFile, writeFile, appendFile } from "node:fs/promises";
import { resolve, dirname } from "node:path";
import {
  buildFileAnalyzerPrompt,
  FILE_ANALYZER_JSON_SCHEMA,
} from "@understand-anything/core/prompts";
import { LMStudioClient } from "./client.js";
import type { LocalConfig } from "./config.js";
import { pLimit } from "./concurrency.js";
import { runExtractor as defaultRunExtractor } from "./extractor.js";
import {
  analyzeBatchWithRetry,
  BatchAnalysisError,
} from "./retry.js";

export interface RunnerBatchFile {
  path: string;
  language: string;
  sizeLines: number;
  fileCategory: string;
}

export interface RunnerBatch {
  batchIndex: number;
  files: RunnerBatchFile[];
  batchImportData: Record<string, string[]>;
}

export interface RunnerInput {
  /** Absolute path to the analyzed project root. */
  projectRoot: string;
  /** Absolute path to the plugin root (for locating extract-structure.mjs). */
  pluginRoot: string;
  batches: RunnerBatch[];
  config: LocalConfig;
  languageDirective?: string;
  projectDescription?: string;
  projectName: string;
  languages: string[];
  /** Optional injection point for testing. */
  client?: LMStudioClient;
  /** Optional injection point for testing. */
  runExtractor?: typeof defaultRunExtractor;
  /** Total source bytes/chars across all batches — used by the report. */
  totalInputChars?: number;
}

export interface RunnerOutcome {
  batchesProcessed: number;
  batchesFailed: number;
  filesAttempted: number;
  filesSucceeded: number;
  filesFailed: number;
  wallClockMs: number;
  tokensIn: number;
  tokensOut: number;
  /** True if the run was halted because the abort threshold was tripped. */
  aborted: boolean;
}

interface ProgressEvent {
  ts: string;
  batchIndex: number;
  status: "ok" | "failed";
  attempts: number;
  tokensIn: number;
  tokensOut: number;
  durationMs: number;
  error?: string;
}

async function appendProgress(
  progressPath: string,
  event: ProgressEvent,
): Promise<void> {
  try {
    await appendFile(progressPath, JSON.stringify(event) + "\n", "utf-8");
  } catch {
    // Progress logging is best-effort.
  }
}

async function ensureDir(path: string): Promise<void> {
  await mkdir(path, { recursive: true });
}

async function readFileContents(
  projectRoot: string,
  files: RunnerBatchFile[],
): Promise<Record<string, string>> {
  const contents: Record<string, string> = {};
  await Promise.all(
    files.map(async (f) => {
      try {
        contents[f.path] = await readFile(resolve(projectRoot, f.path), "utf-8");
      } catch {
        // Omit unreadable files; structuralExtraction still references them.
      }
    }),
  );
  return contents;
}

export async function runFileAnalyzer(input: RunnerInput): Promise<RunnerOutcome> {
  const {
    projectRoot,
    pluginRoot,
    batches,
    config,
    languageDirective,
    projectDescription,
    client: clientOverride,
    runExtractor: runExtractorOverride,
  } = input;

  const client =
    clientOverride ??
    new LMStudioClient({
      baseUrl: config.baseUrl,
      defaultTimeoutMs: config.requestTimeoutMs,
    });
  const runExtractor = runExtractorOverride ?? defaultRunExtractor;

  const tmpDir = resolve(projectRoot, ".understand-anything/tmp");
  const intermediateDir = resolve(projectRoot, ".understand-anything/intermediate");
  await ensureDir(tmpDir);
  await ensureDir(intermediateDir);

  const progressPath = resolve(intermediateDir, "local-progress.jsonl");

  const startedAt = Date.now();
  const totalFilesAttempted = batches.reduce((acc, b) => acc + b.files.length, 0);

  const state = {
    batchesProcessed: 0,
    batchesFailed: 0,
    filesSucceeded: 0,
    filesFailed: 0,
    tokensIn: 0,
    tokensOut: 0,
    aborted: false,
    contextLengthHintShown: false,
  };

  const limit = pLimit(Math.max(1, config.concurrency));

  const aboveAbortThreshold = (): boolean => {
    if (totalFilesAttempted === 0) return false;
    return state.filesFailed / totalFilesAttempted > config.failureAbortThreshold;
  };

  const processBatch = async (batch: RunnerBatch): Promise<void> => {
    if (state.aborted) return; // skip remaining queued batches once aborted

    const batchStart = Date.now();
    let attempts = 0;
    let usageIn = 0;
    let usageOut = 0;

    try {
      // 1. Write extractor input.
      const extractorInputPath = resolve(
        tmpDir,
        `local-batch-${batch.batchIndex}-input.json`,
      );
      const extractorOutputPath = resolve(
        tmpDir,
        `local-batch-${batch.batchIndex}-extract.json`,
      );
      const extractorInput = {
        projectRoot,
        batchFiles: batch.files.map((f) => ({
          path: f.path,
          language: f.language,
          sizeLines: f.sizeLines,
          fileCategory: f.fileCategory,
        })),
        batchImportData: batch.batchImportData,
      };
      await writeFile(extractorInputPath, JSON.stringify(extractorInput), "utf-8");

      // 2. Spawn extract-structure.mjs.
      const extractResult = await runExtractor({
        pluginRoot,
        inputPath: extractorInputPath,
        outputPath: extractorOutputPath,
      });
      if (extractResult.exitCode !== 0) {
        throw new Error(
          `extract-structure.mjs exited with code ${extractResult.exitCode}`,
        );
      }

      // 3. Read extraction output.
      const extractionRaw = await readFile(extractorOutputPath, "utf-8");
      const structuralExtraction = JSON.parse(extractionRaw) as unknown;

      // 4. Read file contents.
      const fileContents = await readFileContents(projectRoot, batch.files);

      // 5. Build prompt + call model.
      const { system, user } = buildFileAnalyzerPrompt({
        structuralExtraction,
        fileContents,
        batchImportData: batch.batchImportData,
        ...(languageDirective !== undefined ? { languageDirective } : {}),
        ...(projectDescription !== undefined ? { projectDescription } : {}),
      });

      const result = await analyzeBatchWithRetry({
        client,
        model: config.fileAnalyzerModel,
        systemPrompt: system,
        userPrompt: user,
        responseSchema: FILE_ANALYZER_JSON_SCHEMA,
        maxRetries: config.maxRetriesPerBatch,
        timeoutMs: config.requestTimeoutMs,
      });
      attempts = result.attempts;
      usageIn = result.usage.prompt_tokens;
      usageOut = result.usage.completion_tokens;

      // 6. Write batch-<N>.json verbatim (merge script normalizes).
      const batchOutputPath = resolve(
        intermediateDir,
        `batch-${batch.batchIndex}.json`,
      );
      await writeFile(
        batchOutputPath,
        JSON.stringify({ nodes: result.parsed.nodes, edges: result.parsed.edges }, null, 2),
        "utf-8",
      );

      state.batchesProcessed++;
      state.filesSucceeded += batch.files.length;
      state.tokensIn += usageIn;
      state.tokensOut += usageOut;

      await appendProgress(progressPath, {
        ts: new Date().toISOString(),
        batchIndex: batch.batchIndex,
        status: "ok",
        attempts,
        tokensIn: usageIn,
        tokensOut: usageOut,
        durationMs: Date.now() - batchStart,
      });
    } catch (err) {
      const error = err as Error;
      state.batchesFailed++;
      state.filesFailed += batch.files.length;
      if (err instanceof BatchAnalysisError) {
        attempts = err.attempts;
      }
      // Still count token usage for failed attempts if known.
      state.tokensIn += usageIn;
      state.tokensOut += usageOut;

      process.stderr.write(
        `[file-analyzer] batch ${batch.batchIndex} failed: ${error.message}\n`,
      );
      if (!state.contextLengthHintShown && /context.length|context_length/i.test(error.message)) {
        state.contextLengthHintShown = true;
        process.stderr.write(
          `[hint] The loaded LM Studio model's context window is too small for these batches. ` +
            `In LM Studio's model loading settings, set the context length to at least 32768 ` +
            `(64k+ recommended for repos with large files) and reload the model. ` +
            `Alternatively, pick a model loaded with a longer context (e.g. openai/gpt-oss-120b).\n`,
        );
      }
      await appendProgress(progressPath, {
        ts: new Date().toISOString(),
        batchIndex: batch.batchIndex,
        status: "failed",
        attempts,
        tokensIn: usageIn,
        tokensOut: usageOut,
        durationMs: Date.now() - batchStart,
        error: error.message,
      });

      if (!state.aborted && aboveAbortThreshold()) {
        state.aborted = true;
        const ratio = ((state.filesFailed / totalFilesAttempted) * 100).toFixed(1);
        const threshold = (config.failureAbortThreshold * 100).toFixed(1);
        process.stderr.write(
          `[FATAL] Failure rate ${ratio}% exceeded abort threshold ${threshold}%, ` +
            `halting after in-flight batches.\n`,
        );
      }
    }
  };

  await Promise.all(batches.map((batch) => limit(() => processBatch(batch))));

  const wallClockMs = Date.now() - startedAt;

  // Final warn line (informational; abort already logged inline).
  if (!state.aborted && totalFilesAttempted > 0) {
    const ratio = state.filesFailed / totalFilesAttempted;
    if (ratio > config.failureWarnThreshold) {
      process.stderr.write(
        `[WARN] ${state.filesFailed}/${totalFilesAttempted} files failed local analysis ` +
          `(${(ratio * 100).toFixed(1)}%) — above warn threshold ` +
          `${(config.failureWarnThreshold * 100).toFixed(1)}%.\n`,
      );
    }
  }

  return {
    batchesProcessed: state.batchesProcessed,
    batchesFailed: state.batchesFailed,
    filesAttempted: totalFilesAttempted,
    filesSucceeded: state.filesSucceeded,
    filesFailed: state.filesFailed,
    wallClockMs,
    tokensIn: state.tokensIn,
    tokensOut: state.tokensOut,
    aborted: state.aborted,
  };
}

// Re-export for test convenience.
export { dirname };
