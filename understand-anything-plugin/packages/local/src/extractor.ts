/**
 * Thin wrapper around the bundled `extract-structure.mjs` Node script.
 *
 * Factored out from the runner so unit tests can mock the spawn without
 * mocking `node:child_process` globally.
 */

import { spawn } from "node:child_process";
import { resolve } from "node:path";

export interface ExtractorResult {
  exitCode: number;
  stderr: string;
}

export interface RunExtractorOptions {
  pluginRoot: string;
  inputPath: string;
  outputPath: string;
  /** Override the node executable (default: process.execPath). */
  nodeBin?: string;
  /** Spawn timeout in ms (kill the process if it overruns). Default: 5 min. */
  timeoutMs?: number;
}

export async function runExtractor(opts: RunExtractorOptions): Promise<ExtractorResult> {
  const { pluginRoot, inputPath, outputPath, nodeBin, timeoutMs = 5 * 60_000 } = opts;
  const scriptPath = resolve(pluginRoot, "skills/understand/extract-structure.mjs");
  const bin = nodeBin ?? process.execPath;

  return await new Promise<ExtractorResult>((resolvePromise, rejectPromise) => {
    const child = spawn(bin, [scriptPath, inputPath, outputPath], {
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stderr = "";
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill("SIGKILL");
      rejectPromise(new Error(`extract-structure.mjs timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    child.stderr.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf-8");
      stderr += text;
      // Forward to our own stderr so the user sees extractor errors live.
      process.stderr.write(text);
    });

    // Drain stdout so the pipe doesn't block.
    child.stdout.on("data", () => {});

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rejectPromise(err);
    });

    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise({ exitCode: code ?? -1, stderr });
    });
  });
}
