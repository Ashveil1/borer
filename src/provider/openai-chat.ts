import type { ProviderProfile } from '../config.js';
import {
  ProviderError,
  toToolSpecs,
  type ChatMessage,
  type CompletionRequest,
  type ProviderEvent,
  type Usage,
} from './types.js';

interface StreamChunk {
  id?: string;
  model?: string;
  choices?: Array<{
    index?: number;
    delta?: {
      role?: string;
      content?: string | null;
      reasoning_content?: string | null;
      reasoning?: string | null;
      tool_calls?: Array<{
        index?: number;
        id?: string;
        type?: string;
        function?: { name?: string; arguments?: string };
      }>;
    };
    finish_reason?: string | null;
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
    prompt_tokens_details?: { cached_tokens?: number };
  };
  error?: { message?: string; type?: string };
}

export interface ClientOptions {
  /** number of attempts for retryable failures (429, 5xx, socket) */
  maxAttempts?: number;
  timeoutMs?: number;
  onRetry?: (attempt: number, delayMs: number, reason: string) => void;
}

const RETRYABLE_STATUS = new Set([408, 409, 425, 429, 500, 502, 503, 504, 529]);

export class OpenAICompatClient {
  constructor(
    readonly profile: ProviderProfile,
    private readonly opts: ClientOptions = {},
  ) {}

  get model(): string {
    return this.profile.model;
  }

  /** model catalogue with context lengths, when the gateway exposes them */
  async catalog(signal?: AbortSignal): Promise<Array<{ id: string; context: number | null }>> {
    const res = await fetch(`${this.profile.baseUrl}/models`, {
      headers: this.headers(),
      signal: signal ?? AbortSignal.timeout(8_000),
    });
    if (!res.ok) throw new ProviderError(`/models failed (${res.status})`, res.status, false);
    const json = (await res.json()) as {
      data?: Array<{ id?: string; context_length?: number; max_model_len?: number; max_context_length?: number }>;
    };
    return (json.data ?? []).map((m) => ({
      id: m.id ?? '',
      context: m.context_length ?? m.max_model_len ?? m.max_context_length ?? null,
    }));
  }

  async listModels(signal?: AbortSignal): Promise<string[]> {
    const res = await fetch(`${this.profile.baseUrl}/models`, {
      headers: this.headers(),
      signal: signal ?? AbortSignal.timeout(15_000),
    });
    const text = await res.text();
    if (!res.ok) throw new ProviderError(`/models failed (${res.status})`, res.status, false, text.slice(0, 2000));
    try {
      const json = JSON.parse(text) as { data?: Array<{ id?: string }> };
      return (json.data ?? []).map((m) => m.id ?? '').filter(Boolean);
    } catch {
      throw new ProviderError('/models returned non-JSON', res.status, false, text.slice(0, 2000));
    }
  }

  /** streams a completion, yielding text/reasoning/tool_call deltas as they arrive */
  async *stream(req: CompletionRequest): AsyncGenerator<ProviderEvent> {
    let attempt = 0;
    const maxAttempts = this.opts.maxAttempts ?? 4;
    let lastError: unknown;

    while (attempt < maxAttempts) {
      attempt++;
      try {
        yield* this.streamOnce(req);
        return;
      } catch (err) {
        lastError = err;
        const retryable = err instanceof ProviderError ? err.retryable : isNetworkError(err);
        if (!retryable || attempt >= maxAttempts) throw err;
        const delay = Math.min(30_000, 750 * 2 ** (attempt - 1)) + Math.random() * 400;
        this.opts.onRetry?.(attempt, delay, err instanceof Error ? err.message : String(err));
        await sleep(delay);
      }
    }
    throw lastError;
  }

  private async *streamOnce(req: CompletionRequest): AsyncGenerator<ProviderEvent> {
    const body: Record<string, unknown> = {
      model: this.profile.model,
      messages: toApiMessages(req.messages, this.profile),
      stream: true,
      stream_options: { include_usage: true },
      max_tokens: req.maxOutputTokens,
    };
    if (req.tools.length > 0) {
      body.tools = toToolSpecs(req.tools);
      body.tool_choice = 'auto';
      if (this.profile.parallelToolCalls && req.parallelToolCalls) body.parallel_tool_calls = true;
    }
    if (req.temperature !== undefined) body.temperature = req.temperature;
    if (req.topP !== undefined) body.top_p = req.topP;
    if (req.reasoningEffort) body.reasoning_effort = req.reasoningEffort;

    const res = await fetch(`${this.profile.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { ...this.headers(), 'content-type': 'application/json', accept: 'text/event-stream' },
      body: JSON.stringify(body),
      signal: req.signal ?? AbortSignal.timeout(this.opts.timeoutMs ?? 600_000),
    });

    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new ProviderError(
        `chat/completions failed (${res.status}) ${text.slice(0, 400)}`,
        res.status,
        RETRYABLE_STATUS.has(res.status),
        text.slice(0, 4000),
      );
    }
    if (!res.body) throw new ProviderError('empty response body', res.status, true);

    const decoder = new TextDecoder();
    let buffer = '';
    const toolCalls = new Map<number, { id: string; name: string; arguments: string }>();
    let emittedToolCalls = false;

    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      buffer += decoder.decode(chunk, { stream: true });
      let nl: number;
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line || line.startsWith(':')) continue;
        if (!line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (payload === '[DONE]') {
          for (const [index, call] of toolCalls) {
            emittedToolCalls = true;
            yield { type: 'tool_call', index, id: call.id, name: call.name, arguments: call.arguments };
          }
          yield { type: 'done', finishReason: 'stop' };
          return;
        }
        let chunk: StreamChunk;
        try {
          chunk = JSON.parse(payload) as StreamChunk;
        } catch {
          continue;
        }
        if (chunk.error) {
          throw new ProviderError(
            `provider error: ${chunk.error.message ?? 'unknown'}`,
            null,
            false,
            JSON.stringify(chunk.error),
          );
        }
        if (chunk.usage) yield { type: 'usage', usage: normalizeUsage(chunk.usage) };

        const choice = chunk.choices?.[0];
        if (!choice) continue;
        const delta = choice.delta ?? {};
        if (typeof delta.content === 'string' && delta.content.length > 0) {
          yield { type: 'text', delta: delta.content };
        }
        const reasoning = delta.reasoning_content ?? delta.reasoning;
        if (typeof reasoning === 'string' && reasoning.length > 0) {
          yield { type: 'reasoning', delta: reasoning };
        }
        for (const call of delta.tool_calls ?? []) {
          const index = call.index ?? 0;
          const prev = toolCalls.get(index) ?? { id: '', name: '', arguments: '' };
          toolCalls.set(index, {
            id: call.id ?? prev.id,
            name: call.function?.name ?? prev.name,
            arguments: prev.arguments + (call.function?.arguments ?? ''),
          });
          if (call.id) {
            yield {
              type: 'tool_call',
              index,
              id: call.id,
              name: call.function?.name ?? prev.name,
              arguments: '',
            };
          }
        }
        if (choice.finish_reason) {
          // some providers finish without sending [DONE]
          for (const [index, call] of toolCalls) {
            if (!emittedToolCalls) {
              yield { type: 'tool_call', index, id: call.id, name: call.name, arguments: call.arguments };
            }
          }
          yield { type: 'done', finishReason: choice.finish_reason };
          return;
        }
      }
    }
    yield { type: 'done', finishReason: null };
  }

  private headers(): Record<string, string> {
    return {
      authorization: `Bearer ${this.profile.apiKey}`,
      ...this.profile.extraHeaders,
    };
  }
}

function normalizeUsage(usage: NonNullable<StreamChunk['usage']>): Usage {
  const prompt = usage.prompt_tokens ?? 0;
  const completion = usage.completion_tokens ?? 0;
  return {
    promptTokens: prompt,
    completionTokens: completion,
    cachedTokens: usage.prompt_tokens_details?.cached_tokens ?? 0,
    totalTokens: usage.total_tokens ?? prompt + completion,
  };
}

function toApiMessages(messages: ChatMessage[], profile: ProviderProfile): unknown[] {
  return messages.map((m) => {
    if (m.role === 'assistant') {
      const out: Record<string, unknown> = { role: 'assistant', content: m.content ?? '' };
      if (m.tool_calls && m.tool_calls.length > 0) {
        out.tool_calls = m.tool_calls.map((c) => ({
          id: c.id,
          type: 'function',
          function: { name: c.name, arguments: c.arguments },
        }));
      }
      if (m.reasoning && profile.model.startsWith('deepseek')) out.reasoning_content = m.reasoning;
      return out;
    }
    if (m.role === 'tool') {
      return { role: 'tool', tool_call_id: m.tool_call_id, content: m.content ?? '' };
    }
    return { role: m.role, content: m.content ?? '' };
  });
}

function isNetworkError(err: unknown): boolean {
  const code = (err as { cause?: { code?: string }; name?: string })?.cause?.code ?? (err as Error)?.name;
  return (
    code === 'ECONNRESET' ||
    code === 'ECONNREFUSED' ||
    code === 'ETIMEDOUT' ||
    code === 'EAI_AGAIN' ||
    code === 'UND_ERR_CONNECT_TIMEOUT' ||
    code === 'AbortError' ||
    code === 'TimeoutError'
  );
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
