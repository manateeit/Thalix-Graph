/**
 * Config resolution for the local-model runner.
 *
 * Precedence (highest wins):
 *   1. CLI overrides (passed in by the caller)
 *   2. Environment variables (UA_LOCAL_MODEL_*)
 *   3. `<projectRoot>/.understand-anything/config.json` (`local.*` keys)
 *   4. Built-in defaults
 */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";

export interface LocalConfig {
  baseUrl: string;
  fileAnalyzerModel: string;
  architectureModel: string;
  concurrency: number;
  maxRetriesPerBatch: number;
  /** Abort the run if (filesFailed / filesAttempted) exceeds this fraction. */
  failureAbortThreshold: number;
  /** Print a warning at the end if (filesFailed / filesAttempted) exceeds this fraction. */
  failureWarnThreshold: number;
  /** Per-request timeout in milliseconds for chat calls. */
  requestTimeoutMs: number;
}

export const DEFAULT_LOCAL_CONFIG: LocalConfig = {
  baseUrl: "http://localhost:1234/v1",
  fileAnalyzerModel: "qwen/qwen3-coder-next",
  architectureModel: "openai/gpt-oss-120b",
  concurrency: 2,
  maxRetriesPerBatch: 2,
  failureAbortThreshold: 0.2,
  failureWarnThreshold: 0.05,
  requestTimeoutMs: 120_000,
};

export interface LoadConfigArgs {
  projectRoot: string;
  cliOverrides?: Partial<LocalConfig>;
  /** Override `process.env` for testing. */
  env?: NodeJS.ProcessEnv;
}

interface RawFileConfig {
  local?: {
    baseUrl?: string;
    models?: {
      fileAnalyzer?: string;
      architecture?: string;
    };
    concurrency?: number;
    maxRetriesPerBatch?: number;
    failureAbortThreshold?: number;
    failureWarnThreshold?: number;
    requestTimeoutMs?: number;
  };
}

function readConfigFile(projectRoot: string): RawFileConfig {
  const path = resolve(projectRoot, ".understand-anything/config.json");
  try {
    const raw = readFileSync(path, "utf-8");
    return JSON.parse(raw) as RawFileConfig;
  } catch {
    return {};
  }
}

function parseIntStrict(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0) return undefined;
  const n = Number(trimmed);
  if (!Number.isFinite(n)) return undefined;
  return Math.trunc(n);
}

export function loadConfig(args: LoadConfigArgs): LocalConfig {
  const { projectRoot, cliOverrides = {}, env = process.env } = args;

  const file = readConfigFile(projectRoot);
  const fileLocal = file.local ?? {};

  // Layer 1: defaults
  const merged: LocalConfig = { ...DEFAULT_LOCAL_CONFIG };

  // Layer 2: config.json
  if (typeof fileLocal.baseUrl === "string") merged.baseUrl = fileLocal.baseUrl;
  if (typeof fileLocal.models?.fileAnalyzer === "string") {
    merged.fileAnalyzerModel = fileLocal.models.fileAnalyzer;
  }
  if (typeof fileLocal.models?.architecture === "string") {
    merged.architectureModel = fileLocal.models.architecture;
  }
  if (typeof fileLocal.concurrency === "number") {
    merged.concurrency = fileLocal.concurrency;
  }
  if (typeof fileLocal.maxRetriesPerBatch === "number") {
    merged.maxRetriesPerBatch = fileLocal.maxRetriesPerBatch;
  }
  if (typeof fileLocal.failureAbortThreshold === "number") {
    merged.failureAbortThreshold = fileLocal.failureAbortThreshold;
  }
  if (typeof fileLocal.failureWarnThreshold === "number") {
    merged.failureWarnThreshold = fileLocal.failureWarnThreshold;
  }
  if (typeof fileLocal.requestTimeoutMs === "number") {
    merged.requestTimeoutMs = fileLocal.requestTimeoutMs;
  }

  // Layer 3: env vars
  if (typeof env.UA_LOCAL_MODEL_BASE_URL === "string" && env.UA_LOCAL_MODEL_BASE_URL.length > 0) {
    merged.baseUrl = env.UA_LOCAL_MODEL_BASE_URL;
  }
  if (
    typeof env.UA_LOCAL_MODEL_FILE_ANALYZER === "string" &&
    env.UA_LOCAL_MODEL_FILE_ANALYZER.length > 0
  ) {
    merged.fileAnalyzerModel = env.UA_LOCAL_MODEL_FILE_ANALYZER;
  }
  if (
    typeof env.UA_LOCAL_MODEL_ARCHITECTURE === "string" &&
    env.UA_LOCAL_MODEL_ARCHITECTURE.length > 0
  ) {
    merged.architectureModel = env.UA_LOCAL_MODEL_ARCHITECTURE;
  }
  const envConcurrency = parseIntStrict(env.UA_LOCAL_CONCURRENCY);
  if (envConcurrency !== undefined) merged.concurrency = envConcurrency;

  // Layer 4: CLI overrides
  if (cliOverrides.baseUrl !== undefined) merged.baseUrl = cliOverrides.baseUrl;
  if (cliOverrides.fileAnalyzerModel !== undefined) {
    merged.fileAnalyzerModel = cliOverrides.fileAnalyzerModel;
  }
  if (cliOverrides.architectureModel !== undefined) {
    merged.architectureModel = cliOverrides.architectureModel;
  }
  if (cliOverrides.concurrency !== undefined) merged.concurrency = cliOverrides.concurrency;
  if (cliOverrides.maxRetriesPerBatch !== undefined) {
    merged.maxRetriesPerBatch = cliOverrides.maxRetriesPerBatch;
  }
  if (cliOverrides.failureAbortThreshold !== undefined) {
    merged.failureAbortThreshold = cliOverrides.failureAbortThreshold;
  }
  if (cliOverrides.failureWarnThreshold !== undefined) {
    merged.failureWarnThreshold = cliOverrides.failureWarnThreshold;
  }
  if (cliOverrides.requestTimeoutMs !== undefined) {
    merged.requestTimeoutMs = cliOverrides.requestTimeoutMs;
  }

  return merged;
}
