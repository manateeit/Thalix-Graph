/**
 * JSON-parse + schema-validate with a single repair-reprompt retry loop.
 *
 * Validation is structural and intentionally lenient: we require `nodes` and
 * `edges` arrays with the bare-minimum shape. Stricter validation lives in
 * `merge-batch-graphs.py`, which already tolerates noisy edge types and
 * normalizes downstream.
 */

import type { ChatMessage, LMStudioClient } from "./client.js";

export interface AnalyzeBatchInput {
  client: LMStudioClient;
  model: string;
  systemPrompt: string;
  userPrompt: string;
  /** JSON Schema handed to LM Studio's response_format. */
  responseSchema: object;
  /** Maximum retries AFTER the initial attempt (so 2 = up to 3 total tries). */
  maxRetries: number;
  /** Per-request timeout in milliseconds. */
  timeoutMs: number;
  /** Optional temperature override. Default in client is 0.2. */
  temperature?: number;
}

export interface AnalyzeBatchUsage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
}

export interface AnalyzeBatchResult {
  parsed: { nodes: unknown[]; edges: unknown[] };
  /** Cumulative usage across the initial call and any repair attempts. */
  usage: AnalyzeBatchUsage;
  /** Number of LLM calls made (1 = first attempt succeeded). */
  attempts: number;
}

export class BatchAnalysisError extends Error {
  readonly attempts: number;
  readonly lastError: Error;

  constructor(message: string, attempts: number, lastError: Error) {
    super(message);
    this.name = "BatchAnalysisError";
    this.attempts = attempts;
    this.lastError = lastError;
  }
}

function validateShape(value: unknown): { nodes: unknown[]; edges: unknown[] } {
  if (typeof value !== "object" || value === null) {
    throw new Error("Top-level value is not an object");
  }
  const obj = value as Record<string, unknown>;
  if (!Array.isArray(obj["nodes"])) {
    throw new Error('Missing required "nodes" array');
  }
  if (!Array.isArray(obj["edges"])) {
    throw new Error('Missing required "edges" array');
  }
  const nodes = obj["nodes"] as unknown[];
  const edges = obj["edges"] as unknown[];
  // Structural minimum: each node has id+type strings; each edge has source+target+type strings.
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i];
    if (typeof n !== "object" || n === null) {
      throw new Error(`Node at index ${i} is not an object`);
    }
    const nodeObj = n as Record<string, unknown>;
    if (typeof nodeObj["id"] !== "string" || nodeObj["id"].length === 0) {
      throw new Error(`Node at index ${i} is missing required "id" string`);
    }
    if (typeof nodeObj["type"] !== "string" || nodeObj["type"].length === 0) {
      throw new Error(`Node at index ${i} is missing required "type" string`);
    }
  }
  for (let i = 0; i < edges.length; i++) {
    const e = edges[i];
    if (typeof e !== "object" || e === null) {
      throw new Error(`Edge at index ${i} is not an object`);
    }
    const edgeObj = e as Record<string, unknown>;
    if (typeof edgeObj["source"] !== "string") {
      throw new Error(`Edge at index ${i} is missing required "source" string`);
    }
    if (typeof edgeObj["target"] !== "string") {
      throw new Error(`Edge at index ${i} is missing required "target" string`);
    }
    if (typeof edgeObj["type"] !== "string") {
      throw new Error(`Edge at index ${i} is missing required "type" string`);
    }
  }
  return { nodes, edges };
}

function parseAndValidate(content: string): { nodes: unknown[]; edges: unknown[] } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch (e) {
    throw new Error(`Response was not valid JSON: ${(e as Error).message}`);
  }
  return validateShape(parsed);
}

export async function analyzeBatchWithRetry(
  input: AnalyzeBatchInput,
): Promise<AnalyzeBatchResult> {
  const {
    client,
    model,
    systemPrompt,
    userPrompt,
    responseSchema,
    maxRetries,
    timeoutMs,
    temperature,
  } = input;

  const responseFormat = {
    type: "json_schema" as const,
    json_schema: {
      name: "file_analysis",
      schema: responseSchema,
      strict: true,
    },
  };

  const messages: ChatMessage[] = [
    { role: "system", content: systemPrompt },
    { role: "user", content: userPrompt },
  ];

  const cumulativeUsage: AnalyzeBatchUsage = {
    prompt_tokens: 0,
    completion_tokens: 0,
    total_tokens: 0,
  };

  let lastError: Error | undefined;
  let attempt = 0;
  const maxAttempts = maxRetries + 1;

  while (attempt < maxAttempts) {
    attempt++;
    try {
      const response = await client.chat({
        model,
        messages,
        response_format: responseFormat,
        timeoutMs,
        ...(temperature !== undefined ? { temperature } : {}),
      });
      cumulativeUsage.prompt_tokens += response.usage.prompt_tokens;
      cumulativeUsage.completion_tokens += response.usage.completion_tokens;
      cumulativeUsage.total_tokens += response.usage.total_tokens;

      const parsed = parseAndValidate(response.content);
      return { parsed, usage: cumulativeUsage, attempts: attempt };
    } catch (err) {
      lastError = err as Error;
      // Don't burn retries on errors that won't change on retry (input too large for the model).
      if (/context.length|context_length/i.test(lastError.message)) break;
      if (attempt >= maxAttempts) break;
      // Append repair-reprompt to message history for the next try.
      messages.push({
        role: "assistant",
        content: "[previous response was invalid]",
      });
      messages.push({
        role: "user",
        content:
          `Your previous response was not valid against the schema. ` +
          `Error: ${lastError.message}. ` +
          `Return ONLY a JSON object matching the schema. No prose.`,
      });
    }
  }

  throw new BatchAnalysisError(
    `Batch analysis failed after ${attempt} attempt(s): ${lastError?.message ?? "unknown error"}`,
    attempt,
    lastError ?? new Error("unknown error"),
  );
}
