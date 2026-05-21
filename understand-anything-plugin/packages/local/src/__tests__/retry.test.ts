import { describe, it, expect, vi } from "vitest";
import {
  analyzeBatchWithRetry,
  BatchAnalysisError,
} from "../retry.js";
import type { LMStudioClient, ChatResponse, ChatRequest } from "../client.js";

function makeMockClient(
  responses: Array<{ content: string; usage?: ChatResponse["usage"] }>,
): { client: LMStudioClient; calls: ChatRequest[] } {
  const calls: ChatRequest[] = [];
  const chat = vi.fn(async (req: ChatRequest): Promise<ChatResponse> => {
    calls.push(req);
    const idx = calls.length - 1;
    const r = responses[idx];
    if (r === undefined) throw new Error(`No mocked response for call ${idx}`);
    return {
      content: r.content,
      usage: r.usage ?? { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 },
      finishedCleanly: true,
      raw: {},
    };
  });
  const client = { chat } as unknown as LMStudioClient;
  return { client, calls };
}

const schema = { type: "object" };
const validNodesEdges = JSON.stringify({
  nodes: [{ id: "file:a.ts", type: "file" }],
  edges: [{ source: "file:a.ts", target: "file:b.ts", type: "imports" }],
});

describe("analyzeBatchWithRetry", () => {
  it("happy path: first call succeeds", async () => {
    const { client, calls } = makeMockClient([{ content: validNodesEdges }]);
    const result = await analyzeBatchWithRetry({
      client,
      model: "m",
      systemPrompt: "sys",
      userPrompt: "user",
      responseSchema: schema,
      maxRetries: 2,
      timeoutMs: 1000,
    });
    expect(result.attempts).toBe(1);
    expect(result.parsed.nodes).toHaveLength(1);
    expect(result.parsed.edges).toHaveLength(1);
    expect(result.usage.total_tokens).toBe(30);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.response_format).toMatchObject({ type: "json_schema" });
  });

  it("schema violation -> repair reprompt -> success", async () => {
    const { client, calls } = makeMockClient([
      { content: '{"nodes": "not-an-array"}' },
      { content: validNodesEdges },
    ]);
    const result = await analyzeBatchWithRetry({
      client,
      model: "m",
      systemPrompt: "sys",
      userPrompt: "user",
      responseSchema: schema,
      maxRetries: 2,
      timeoutMs: 1000,
    });
    expect(result.attempts).toBe(2);
    expect(result.usage.prompt_tokens).toBe(20); // accumulated across two calls
    // Second call should include the repair reprompt in the message history.
    const secondMessages = calls[1]?.messages ?? [];
    expect(secondMessages.length).toBeGreaterThanOrEqual(4);
    expect(secondMessages[secondMessages.length - 1]?.content).toContain(
      "Return ONLY a JSON object",
    );
  });

  it("two failures -> throws BatchAnalysisError", async () => {
    const { client } = makeMockClient([
      { content: "not json at all" },
      { content: '{"nodes": []}' }, // missing edges
      { content: "still nope" },
    ]);
    let caught: unknown;
    try {
      await analyzeBatchWithRetry({
        client,
        model: "m",
        systemPrompt: "sys",
        userPrompt: "user",
        responseSchema: schema,
        maxRetries: 2, // 3 attempts total
        timeoutMs: 1000,
      });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(BatchAnalysisError);
    expect((caught as BatchAnalysisError).attempts).toBe(3);
  });
});
