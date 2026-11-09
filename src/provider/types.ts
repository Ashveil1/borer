export type Role = 'system' | 'user' | 'assistant' | 'tool';

export interface ToolCallRequest {
  id: string;
  name: string;
  /** raw JSON string exactly as the model produced it */
  arguments: string;
}

export interface ChatMessage {
  role: Role;
  content: string | null;
  tool_calls?: ToolCallRequest[];
  tool_call_id?: string;
  reasoning?: string;
  /** opaque provider token used to echo reasoning back, when required */
  reasoningToken?: string;
}

export interface JsonSchema {
  type: 'object';
  properties: Record<string, unknown>;
  required?: string[];
  additionalProperties?: boolean;
}

export interface ToolDef {
  name: string;
  description: string;
  parameters: JsonSchema;
}

export interface ToolCallSpec {
  type: 'function';
  function: { name: string; description: string; parameters: JsonSchema };
}

export interface Usage {
  promptTokens: number;
  completionTokens: number;
  cachedTokens: number;
  totalTokens: number;
}

export type ProviderEvent =
  | { type: 'text'; delta: string }
  | { type: 'reasoning'; delta: string }
  | { type: 'tool_call'; index: number; id: string; name: string; arguments: string }
  | { type: 'usage'; usage: Usage }
  | { type: 'done'; finishReason: string | null };

export interface CompletionRequest {
  messages: ChatMessage[];
  tools: ToolDef[];
  temperature?: number;
  topP?: number;
  maxOutputTokens: number;
  parallelToolCalls: boolean;
  reasoningEffort?: string;
  signal?: AbortSignal;
}

export class ProviderError extends Error {
  constructor(
    message: string,
    readonly status: number | null,
    readonly retryable: boolean,
    readonly body?: string,
  ) {
    super(message);
    this.name = 'ProviderError';
  }
}

export function toToolSpecs(tools: ToolDef[]): ToolCallSpec[] {
  return tools.map((t) => ({
    type: 'function',
    function: { name: t.name, description: t.description, parameters: t.parameters },
  }));
}
