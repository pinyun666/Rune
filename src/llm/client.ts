// ============================================================
// LLM Client — OpenAI-compatible API client with tool calling
// Features: retry with exponential backoff, request timeout,
//           structured error handling, usage tracking.
// ============================================================

import { ILLMClient, LLMRequest, LLMResponse } from "../models/types";

export interface LLMClientConfig {
  apiKey: string;
  baseUrl?: string;       // defaults to https://api.openai.com/v1
  model?: string;         // defaults to gpt-4o
  temperature?: number;
  maxTokens?: number;
  // Retry & timeout settings
  maxRetries?: number;    // max retry attempts for transient errors (default: 3)
  requestTimeoutMs?: number; // timeout per request (default: 120_000)
}

export class LLMClient implements ILLMClient {
  private apiKey: string;
  private baseUrl: string;
  private model: string;
  private temperature: number;
  private maxTokens: number;
  private maxRetries: number;
  private requestTimeoutMs: number;

  constructor(config: LLMClientConfig) {
    this.apiKey = config.apiKey;
    this.baseUrl = config.baseUrl || "https://api.openai.com/v1";
    this.model = config.model || "gpt-4o";
    this.temperature = config.temperature ?? 0.2;
    this.maxTokens = config.maxTokens ?? 4096;
    this.maxRetries = config.maxRetries ?? 3;
    this.requestTimeoutMs = config.requestTimeoutMs ?? 120_000;
  }

  async chat(request: LLMRequest): Promise<LLMResponse> {
    let lastError: Error | null = null;
    let attempt = 0;
    let totalTokens = 0;

    while (attempt <= this.maxRetries) {
      try {
        const result = await this.sendRequest(request);
        // Add accumulated token usage from any previous failed attempts
        if (totalTokens > 0) {
          if (result.usage) {
            result.usage.total_tokens += totalTokens;
          }
          result._accumulatedTokens = totalTokens;
        }
        return result;
      } catch (err: any) {
        lastError = err;

        const status = err.status as number | undefined;
        const isRetryable =
          !status || status === 429 || status >= 500;

        if (!isRetryable || attempt >= this.maxRetries) {
          throw err;
        }

        const delay = Math.min(
          1000 * Math.pow(2, attempt) + Math.random() * 1000,
          60_000
        );
        console.warn(
          `LLM API attempt ${attempt + 1}/${this.maxRetries + 1} failed` +
            ` (status=${status || "network"}). Retrying in ${Math.round(delay)}ms...`
        );
        await sleep(delay);
        attempt++;
      }
    }

    throw lastError || new Error("LLM request failed after retries");
  }

  private async sendRequest(request: LLMRequest): Promise<LLMResponse> {
    const url = `${this.baseUrl}/chat/completions`;

    // Normalize tools to OpenAI format: { type: "function", function: {...} }
    const normalizedTools = request.tools?.map((t) => ({
      type: "function" as const,
      function: {
        name: t.name,
        description: t.description,
        parameters: t.parameters,
      },
    }));

    const body = {
      model: request.model || this.model,
      messages: request.messages,
      tools: normalizedTools,
      tool_choice: request.tool_choice,
      temperature: request.temperature ?? this.temperature,
      max_tokens: request.max_tokens ?? this.maxTokens,
      stream: false,
    };

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), this.requestTimeoutMs);

    try {
      const response = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });

      if (!response.ok) {
        const errorText = await response.text();
        const error = new Error(
          `LLM API error (${response.status}): ${errorText.slice(0, 800)}`
        ) as any;
        error.status = response.status;
        // Include Retry-After header if present
        const retryAfter = response.headers.get("Retry-After");
        if (retryAfter) error.retryAfter = retryAfter;
        throw error;
      }

      const data = (await response.json()) as LLMResponse;
      return data;
    } finally {
      clearTimeout(timeoutId);
    }
  }
}

// ----- Mock LLM Client for testing -----
export class MockLLMClient implements ILLMClient {
  private responses: LLMResponse[];
  private callCount = 0;

  constructor(responses: LLMResponse[]) {
    this.responses = responses;
  }

  reset(): void {
    this.callCount = 0;
  }

  async chat(_request: LLMRequest): Promise<LLMResponse> {
    if (this.callCount >= this.responses.length) {
      // Signal exhaustion as an error so tests can detect premature completion
      throw new Error(
        "MockLLMClient exhausted: no more predefined responses. " +
          `Request had model=${_request.model}, ${_request.messages.length} messages, ` +
          `${(_request.tools?.length || 0)} tools.`
      );
    }
    const response = this.responses[this.callCount];
    this.callCount++;
    return response;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
