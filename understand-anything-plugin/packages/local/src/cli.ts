#!/usr/bin/env node
/**
 * `ua-local` CLI entry. Subcommands:
 *
 *   ua-local file-analyzer --manifest <path> --project-root <path> --plugin-root <path>
 *     [--base-url <url>] [--file-model <id>] [--concurrency <n>] [--max-retries <n>]
 *
 * Exit codes:
 *   0  success (warnings OK)
 *   2  aborted because failure rate exceeded threshold
 *   1  hard error (manifest unreadable, unknown subcommand, etc.)
 */

import { readFile, stat } from "node:fs/promises";
import { resolve, isAbsolute } from "node:path";
import { LMStudioClient } from "./client.js";
import { loadConfig, type LocalConfig } from "./config.js";
import { writeLocalRunReport } from "./report.js";
import {
  runFileAnalyzer,
  type RunnerBatch,
  type RunnerInput,
  type RunnerOutcome,
} from "./runner-file-analyzer.js";

interface ParsedFlags {
  positional: string[];
  flags: Record<string, string>;
}

function parseFlags(argv: string[]): ParsedFlags {
  const positional: string[] = [];
  const flags: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i] as string;
    if (token.startsWith("--")) {
      const eq = token.indexOf("=");
      if (eq !== -1) {
        flags[token.slice(2, eq)] = token.slice(eq + 1);
      } else {
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith("--")) {
          flags[token.slice(2)] = next;
          i++;
        } else {
          flags[token.slice(2)] = "true";
        }
      }
    } else {
      positional.push(token);
    }
  }
  return { positional, flags };
}

interface ManifestShape {
  batches: RunnerBatch[];
  projectName: string;
  projectDescription?: string;
  languages: string[];
  languageDirective?: string;
  /** Optional pre-computed input-chars sum for the report. */
  totalInputChars?: number;
}

function absPath(value: string, cwd: string): string {
  return isAbsolute(value) ? value : resolve(cwd, value);
}

async function readManifest(path: string): Promise<ManifestShape> {
  const raw = await readFile(path, "utf-8");
  const parsed = JSON.parse(raw) as ManifestShape;
  if (!Array.isArray(parsed.batches)) {
    throw new Error("Manifest is missing required `batches` array");
  }
  return parsed;
}

async function approxTotalChars(
  projectRoot: string,
  batches: RunnerBatch[],
): Promise<number> {
  let total = 0;
  for (const batch of batches) {
    for (const file of batch.files) {
      try {
        const s = await stat(resolve(projectRoot, file.path));
        total += s.size;
      } catch {
        // Skip files we can't stat.
      }
    }
  }
  return total;
}

function printUsage(): void {
  process.stderr.write(
    `Usage:\n` +
      `  ua-local file-analyzer --manifest <path> --project-root <path> --plugin-root <path>\n` +
      `    [--base-url <url>] [--file-model <id>] [--concurrency <n>] [--max-retries <n>]\n`,
  );
}

async function cmdFileAnalyzer(args: ParsedFlags): Promise<number> {
  const { flags } = args;
  const cwd = process.cwd();
  const manifestArg = flags["manifest"];
  const projectRootArg = flags["project-root"];
  const pluginRootArg = flags["plugin-root"];

  if (!manifestArg || !projectRootArg || !pluginRootArg) {
    process.stderr.write(
      "[ua-local] --manifest, --project-root, and --plugin-root are required\n",
    );
    printUsage();
    return 1;
  }

  const manifestPath = absPath(manifestArg, cwd);
  const projectRoot = absPath(projectRootArg, cwd);
  const pluginRoot = absPath(pluginRootArg, cwd);

  let manifest: ManifestShape;
  try {
    manifest = await readManifest(manifestPath);
  } catch (e) {
    process.stderr.write(`[ua-local] failed to read manifest: ${(e as Error).message}\n`);
    return 1;
  }

  const cliOverrides: Partial<LocalConfig> = {};
  if (flags["base-url"]) cliOverrides.baseUrl = flags["base-url"];
  if (flags["file-model"]) cliOverrides.fileAnalyzerModel = flags["file-model"];
  if (flags["concurrency"]) {
    const n = Number(flags["concurrency"]);
    if (Number.isFinite(n)) cliOverrides.concurrency = Math.trunc(n);
  }
  if (flags["max-retries"]) {
    const n = Number(flags["max-retries"]);
    if (Number.isFinite(n)) cliOverrides.maxRetriesPerBatch = Math.trunc(n);
  }

  const config = loadConfig({ projectRoot, cliOverrides });

  const client = new LMStudioClient({
    baseUrl: config.baseUrl,
    defaultTimeoutMs: config.requestTimeoutMs,
  });

  const totalInputChars =
    typeof manifest.totalInputChars === "number"
      ? manifest.totalInputChars
      : await approxTotalChars(projectRoot, manifest.batches);

  const runnerInput: RunnerInput = {
    projectRoot,
    pluginRoot,
    batches: manifest.batches,
    config,
    projectName: manifest.projectName,
    languages: manifest.languages,
    client,
    totalInputChars,
    ...(manifest.languageDirective !== undefined
      ? { languageDirective: manifest.languageDirective }
      : {}),
    ...(manifest.projectDescription !== undefined
      ? { projectDescription: manifest.projectDescription }
      : {}),
  };

  let outcome: RunnerOutcome;
  try {
    outcome = await runFileAnalyzer(runnerInput);
  } catch (e) {
    process.stderr.write(`[ua-local] runner crashed: ${(e as Error).message}\n`);
    return 1;
  }

  await writeLocalRunReport(projectRoot, {
    phase: "file-analyzer",
    model: config.fileAnalyzerModel,
    outcome,
    concurrency: config.concurrency,
    totalInputChars,
  });

  process.stdout.write(JSON.stringify(outcome) + "\n");
  return outcome.aborted ? 2 : 0;
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  if (argv.length === 0) {
    printUsage();
    return 1;
  }
  const subcommand = argv[0];
  const rest = parseFlags(argv.slice(1));

  switch (subcommand) {
    case "file-analyzer":
      return await cmdFileAnalyzer(rest);
    case "--help":
    case "-h":
      printUsage();
      return 0;
    default:
      process.stderr.write(`[ua-local] unknown subcommand: ${subcommand}\n`);
      printUsage();
      return 1;
  }
}

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    process.stderr.write(`[ua-local] fatal: ${(err as Error).stack ?? err}\n`);
    process.exit(1);
  });
