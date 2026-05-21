import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import {
  FILE_ANALYZER_INSTRUCTIONS,
  FILE_ANALYZER_JSON_SCHEMA,
  buildFileAnalyzerPrompt,
} from "../prompts/file-analyzer.js";

const here = dirname(fileURLToPath(import.meta.url));
const AGENT_MD = resolve(here, "../../../../agents/file-analyzer.md");

function extractFenced(
  md: string,
  beginMarker: string,
  endMarker: string,
): string {
  const begin = md.indexOf(beginMarker);
  const end = md.indexOf(endMarker);
  if (begin === -1 || end === -1) {
    throw new Error("Fenced markers not found in " + AGENT_MD);
  }
  const startOfContent = md.indexOf("\n", begin) + 1;
  return md.slice(startOfContent, end).trim();
}

describe("file-analyzer prompt parity", () => {
  it("FILE_ANALYZER_INSTRUCTIONS matches the fenced section in agents/file-analyzer.md", () => {
    const md = readFileSync(AGENT_MD, "utf8");
    const fenced = extractFenced(
      md,
      "<!-- BEGIN_FILE_ANALYZER_INSTRUCTIONS -->",
      "<!-- END_FILE_ANALYZER_INSTRUCTIONS -->",
    );
    expect(FILE_ANALYZER_INSTRUCTIONS.trim()).toEqual(fenced);
  });

  it("buildFileAnalyzerPrompt appends language directive when provided", () => {
    const withDirective = buildFileAnalyzerPrompt({
      structuralExtraction: {},
      fileContents: {},
      batchImportData: {},
      languageDirective: "Chinese",
    });
    expect(withDirective.system).toContain(FILE_ANALYZER_INSTRUCTIONS);
    expect(withDirective.system).toMatch(
      /Generate all textual content in \*\*Chinese\*\*\.$/,
    );

    const withoutDirective = buildFileAnalyzerPrompt({
      structuralExtraction: {},
      fileContents: {},
      batchImportData: {},
    });
    expect(withoutDirective.system).toEqual(FILE_ANALYZER_INSTRUCTIONS);
  });

  it("buildFileAnalyzerPrompt user payload is pretty-printed JSON with expected keys", () => {
    const { user } = buildFileAnalyzerPrompt({
      structuralExtraction: { results: [] },
      fileContents: { "src/a.ts": "export const x = 1;" },
      batchImportData: { "src/a.ts": [] },
      projectDescription: "demo project",
    });
    expect(user).toContain("\n  "); // pretty-printed
    const parsed = JSON.parse(user);
    expect(Object.keys(parsed).sort()).toEqual(
      ["batchImportData", "fileContents", "projectDescription", "structuralExtraction"].sort(),
    );
    expect(parsed.projectDescription).toBe("demo project");
  });

  it("FILE_ANALYZER_JSON_SCHEMA has the expected top-level shape", () => {
    expect(FILE_ANALYZER_JSON_SCHEMA.type).toBe("object");
    expect(FILE_ANALYZER_JSON_SCHEMA.required).toEqual(["nodes", "edges"]);
    expect(FILE_ANALYZER_JSON_SCHEMA.properties.nodes.type).toBe("array");
    expect(FILE_ANALYZER_JSON_SCHEMA.properties.edges.type).toBe("array");
    const nodeEnum =
      FILE_ANALYZER_JSON_SCHEMA.properties.nodes.items.properties.type.enum;
    expect(nodeEnum).toContain("file");
    expect(nodeEnum).toContain("function");
    expect(nodeEnum).toContain("class");
    const edgeEnum =
      FILE_ANALYZER_JSON_SCHEMA.properties.edges.items.properties.type.enum;
    expect(edgeEnum).toContain("imports");
    expect(edgeEnum).toContain("contains");
  });
});
