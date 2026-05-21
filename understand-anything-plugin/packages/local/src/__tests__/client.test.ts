import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { LMStudioClient, LMStudioError } from "../client.js";

const makeOkResponse = (body: unknown, ok = true, status = 200) =>
  ({
    ok,
    status,
    json: () => Promise.resolve(body),
    text: () => Promise.resolve(JSON.stringify(body)),
  }) as unknown as Response;

const makeChatResponseBody = (
  content: string,
  finish_reason = "stop",
  usage = { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 },
) => ({
  choices: [{ message: { content }, finish_reason }],
  usage,
});

describe("LMStudioClient", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllTimers();
  });

  // 1. healthCheck returns true when fetch resolves with ok: true
  it("healthCheck returns true when server responds ok", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(makeOkResponse({}, true));
    const client = new LMStudioClient();
    expect(await client.healthCheck()).toBe(true);
    expect(fetch).toHaveBeenCalledWith(
      "http://localhost:1234/v1/models",
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
  });

  // 2. healthCheck returns false when fetch throws
  it("healthCheck returns false when fetch throws", async () => {
    vi.mocked(fetch).mockRejectedValueOnce(new Error("ECONNREFUSED"));
    const client = new LMStudioClient();
    expect(await client.healthCheck()).toBe(false);
  });

  // 3. healthCheck returns false when fetch resolves with ok: false
  it("healthCheck returns false when server responds with 500", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(makeOkResponse({}, false, 500));
    const client = new LMStudioClient();
    expect(await client.healthCheck()).toBe(false);
  });

  // 4. chat posts expected body and returns parsed response
  it("chat posts correct request and returns ChatResponse", async () => {
    const body = makeChatResponseBody("Hello, world!");
    vi.mocked(fetch).mockResolvedValueOnce(makeOkResponse(body));

    const client = new LMStudioClient();
    const result = await client.chat({
      model: "lmstudio-community/qwen2.5-7b",
      messages: [{ role: "user", content: "Hi" }],
    });

    // Verify response shape
    expect(result.content).toBe("Hello, world!");
    expect(result.finishedCleanly).toBe(true);
    expect(result.usage).toEqual({
      prompt_tokens: 10,
      completion_tokens: 20,
      total_tokens: 30,
    });
    expect(result.raw).toEqual(body);

    // Verify request details
    expect(fetch).toHaveBeenCalledOnce();
    const [url, init] = vi.mocked(fetch).mock.calls[0] as [
      string,
      RequestInit,
    ];
    expect(url).toBe("http://localhost:1234/v1/chat/completions");
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>)["Content-Type"]).toBe(
      "application/json",
    );
    const sentBody = JSON.parse(init.body as string);
    expect(sentBody.model).toBe("lmstudio-community/qwen2.5-7b");
    expect(sentBody.messages).toEqual([{ role: "user", content: "Hi" }]);
    expect(sentBody.temperature).toBe(0.2);
    expect(sentBody.response_format).toBeUndefined();
  });

  // 5. chat throws LMStudioError on non-2xx
  it("chat throws LMStudioError with status when response is not ok", async () => {
    vi.mocked(fetch).mockResolvedValueOnce({
      ok: false,
      status: 422,
      text: () => Promise.resolve("Unprocessable Entity"),
    } as unknown as Response);

    const client = new LMStudioClient();
    let caught: unknown;
    try {
      await client.chat({
        model: "test-model",
        messages: [{ role: "user", content: "test" }],
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(LMStudioError);
    expect((caught as LMStudioError).status).toBe(422);
    expect((caught as LMStudioError).body).toBe("Unprocessable Entity");
  });

  // 6. chat aborts and throws when timeout elapses
  it("chat rejects when fetch is aborted via timeout", async () => {
    vi.mocked(fetch).mockImplementationOnce((_url, init) => {
      return new Promise((_resolve, reject) => {
        const signal = (init as RequestInit).signal as AbortSignal;
        signal.addEventListener("abort", () =>
          reject(new DOMException("The operation was aborted.", "AbortError")),
        );
      });
    });

    const client = new LMStudioClient({ defaultTimeoutMs: 50 });
    await expect(
      client.chat({
        model: "test-model",
        messages: [{ role: "user", content: "test" }],
        timeoutMs: 50,
      }),
    ).rejects.toThrow();
  });

  // 7. chat passes response_format through when provided
  it("chat includes response_format in request body when provided", async () => {
    const body = makeChatResponseBody('{"result": 42}');
    vi.mocked(fetch).mockResolvedValueOnce(makeOkResponse(body));

    const client = new LMStudioClient();
    const responseFormat = {
      type: "json_schema" as const,
      json_schema: {
        name: "result_schema",
        schema: { type: "object", properties: { result: { type: "number" } } },
        strict: true,
      },
    };

    await client.chat({
      model: "test-model",
      messages: [{ role: "user", content: "give me json" }],
      response_format: responseFormat,
    });

    const [, init] = vi.mocked(fetch).mock.calls[0] as [string, RequestInit];
    const sentBody = JSON.parse(init.body as string);
    expect(sentBody.response_format).toEqual(responseFormat);
  });
});
