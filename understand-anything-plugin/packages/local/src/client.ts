export interface LMStudioClientOptions {
  baseUrl?: string;
  defaultTimeoutMs?: number;
}

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface ChatRequest {
  model: string;
  messages: ChatMessage[];
  /** OpenAI-style response_format. LM Studio supports { type: "json_schema", json_schema: {...} }. */
  response_format?:
    | {
        type: "json_schema";
        json_schema: { name: string; schema: object; strict?: boolean };
      }
    | { type: "json_object" };
  temperature?: number;
  timeoutMs?: number;
}

export interface ChatResponse {
  content: string;
  usage: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
  };
  /** True if the model returned finish_reason "stop"; false otherwise. */
  finishedCleanly: boolean;
  raw: unknown;
}

export class LMStudioError extends Error {
  readonly status: number;
  readonly body: string;

  constructor(status: number, body: string, message?: string) {
    super(message ?? `LM Studio error ${status}: ${body}`);
    this.name = "LMStudioError";
    this.status = status;
    this.body = body;
  }
}

const DEFAULT_BASE_URL = "http://localhost:1234/v1";
const DEFAULT_TIMEOUT_MS = 60_000;
const HEALTH_CHECK_TIMEOUT_MS = 1_500;

export class LMStudioClient {
  private readonly baseUrl: string;
  private readonly defaultTimeoutMs: number;

  constructor(opts?: LMStudioClientOptions) {
    this.baseUrl = opts?.baseUrl ?? DEFAULT_BASE_URL;
    this.defaultTimeoutMs = opts?.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  async healthCheck(timeoutMs?: number): Promise<boolean> {
    const timeout = timeoutMs ?? HEALTH_CHECK_TIMEOUT_MS;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout);
    try {
      const response = await fetch(`${this.baseUrl}/models`, {
        signal: controller.signal,
      });
      return response.ok;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  async chat(req: ChatRequest): Promise<ChatResponse> {
    const timeout = req.timeoutMs ?? this.defaultTimeoutMs;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout);

    const body: Record<string, unknown> = {
      model: req.model,
      messages: req.messages,
      temperature: req.temperature ?? 0.2,
    };
    if (req.response_format !== undefined) {
      body["response_format"] = req.response_format;
    }

    let response: Response;
    try {
      response = await fetch(`${this.baseUrl}/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }

    if (!response.ok) {
      const text = await response.text();
      throw new LMStudioError(response.status, text);
    }

    const data = (await response.json()) as {
      choices: Array<{
        message: { content: string };
        finish_reason: string;
      }>;
      usage: {
        prompt_tokens: number;
        completion_tokens: number;
        total_tokens: number;
      };
    };

    return {
      content: data.choices[0].message.content,
      usage: data.usage,
      finishedCleanly: data.choices[0].finish_reason === "stop",
      raw: data,
    };
  }
}
