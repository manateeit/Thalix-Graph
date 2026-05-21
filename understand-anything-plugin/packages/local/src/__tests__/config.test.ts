import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { DEFAULT_LOCAL_CONFIG, loadConfig } from "../config.js";

describe("loadConfig precedence", () => {
  let projectRoot: string;

  beforeEach(() => {
    projectRoot = mkdtempSync(join(tmpdir(), "ua-local-config-"));
    mkdirSync(resolve(projectRoot, ".understand-anything"), { recursive: true });
  });

  afterEach(() => {
    rmSync(projectRoot, { recursive: true, force: true });
  });

  it("returns defaults when nothing else is set", () => {
    const cfg = loadConfig({ projectRoot, env: {} });
    expect(cfg).toEqual(DEFAULT_LOCAL_CONFIG);
  });

  it("config.json overrides defaults", () => {
    writeFileSync(
      resolve(projectRoot, ".understand-anything/config.json"),
      JSON.stringify({
        local: {
          baseUrl: "http://example.com/v1",
          models: { fileAnalyzer: "file-model-A", architecture: "arch-model-A" },
          concurrency: 8,
        },
      }),
    );
    const cfg = loadConfig({ projectRoot, env: {} });
    expect(cfg.baseUrl).toBe("http://example.com/v1");
    expect(cfg.fileAnalyzerModel).toBe("file-model-A");
    expect(cfg.architectureModel).toBe("arch-model-A");
    expect(cfg.concurrency).toBe(8);
    // Defaults preserved for unspecified keys.
    expect(cfg.maxRetriesPerBatch).toBe(DEFAULT_LOCAL_CONFIG.maxRetriesPerBatch);
  });

  it("env overrides config.json", () => {
    writeFileSync(
      resolve(projectRoot, ".understand-anything/config.json"),
      JSON.stringify({
        local: {
          baseUrl: "http://from-file/v1",
          models: { fileAnalyzer: "file-from-file" },
          concurrency: 8,
        },
      }),
    );
    const cfg = loadConfig({
      projectRoot,
      env: {
        UA_LOCAL_MODEL_BASE_URL: "http://from-env/v1",
        UA_LOCAL_MODEL_FILE_ANALYZER: "file-from-env",
        UA_LOCAL_CONCURRENCY: "16",
      },
    });
    expect(cfg.baseUrl).toBe("http://from-env/v1");
    expect(cfg.fileAnalyzerModel).toBe("file-from-env");
    expect(cfg.concurrency).toBe(16);
  });

  it("CLI overrides env", () => {
    const cfg = loadConfig({
      projectRoot,
      env: {
        UA_LOCAL_MODEL_BASE_URL: "http://env/v1",
        UA_LOCAL_CONCURRENCY: "4",
      },
      cliOverrides: {
        baseUrl: "http://cli/v1",
        concurrency: 1,
        fileAnalyzerModel: "cli-file-model",
      },
    });
    expect(cfg.baseUrl).toBe("http://cli/v1");
    expect(cfg.concurrency).toBe(1);
    expect(cfg.fileAnalyzerModel).toBe("cli-file-model");
  });

  it("missing config.json falls through to defaults cleanly", () => {
    const cfg = loadConfig({ projectRoot, env: {} });
    expect(cfg.fileAnalyzerModel).toBe(DEFAULT_LOCAL_CONFIG.fileAnalyzerModel);
    expect(cfg.architectureModel).toBe(DEFAULT_LOCAL_CONFIG.architectureModel);
  });

  it("ignores non-numeric env concurrency", () => {
    const cfg = loadConfig({
      projectRoot,
      env: { UA_LOCAL_CONCURRENCY: "not-a-number" },
    });
    expect(cfg.concurrency).toBe(DEFAULT_LOCAL_CONFIG.concurrency);
  });
});
