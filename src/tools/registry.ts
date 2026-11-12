import type { JsonSchema, ToolDef } from '../provider/types.js';
import type { Settings } from '../config.js';
import type { EngagementGate } from '../scope/gate.js';
import type { EventLog } from '../log/events.js';
import type { ArtifactStore } from '../context/artifacts.js';
import type { Store } from '../store/db.js';

export interface ToolContext {
  runDir: string;
  workdir: string;
  gate: EngagementGate;
  log: EventLog;
  artifacts: ArtifactStore;
  store: Store;
  settings: Settings;
  signal: AbortSignal;
  notify: (text: string) => void;
  /** set by the `finish` tool */
  finish?: (summary: string, outcome?: string) => void;
  jobs?: JobRegistry;
}

export interface ToolResult {
  content: string;
  isError?: boolean;
  /** artifact id when the full payload was spilled to disk */
  artifact?: string;
}

export interface Tool {
  name: string;
  description: string;
  parameters: JsonSchema;
  run(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult>;
}

export interface JobRegistry {
  start(name: string, command: string): Promise<{ id: string; pid: number; log: string }>;
  tail(id: string, lines: number): string;
  poll(id: string): { status: string; exitCode: number | null };
  kill(id: string): void;
  list(): Array<{ id: string; command: string; status: string; started: string }>;
}

export class ToolRegistry {
  private readonly tools = new Map<string, Tool>();

  constructor(tools: Tool[] = []) {
    for (const tool of tools) this.register(tool);
  }

  register(tool: Tool): void {
    if (this.tools.has(tool.name)) throw new Error(`duplicate tool: ${tool.name}`);
    this.tools.set(tool.name, tool);
  }

  has(name: string): boolean {
    return this.tools.has(name);
  }

  defs(): ToolDef[] {
    return [...this.tools.values()].map((t) => ({
      name: t.name,
      description: t.description,
      parameters: t.parameters,
    }));
  }

  names(): string[] {
    return [...this.tools.keys()];
  }

  async execute(
    name: string,
    rawArguments: string,
    ctx: ToolContext,
  ): Promise<{ content: string; isError: boolean; ms: number }> {
    const tool = this.tools.get(name);
    const started = Date.now();
    if (!tool) {
      return {
        content: `error: unknown tool "${name}". available: ${this.names().join(', ')}`,
        isError: true,
        ms: 0,
      };
    }

    let args: Record<string, unknown> = {};
    if (rawArguments && rawArguments.trim() !== '') {
      try {
        args = JSON.parse(rawArguments) as Record<string, unknown>;
      } catch (err) {
        return {
          content: `error: arguments for "${name}" are not valid JSON (${(err as Error).message}). raw: ${rawArguments.slice(0, 500)}`,
          isError: true,
          ms: Date.now() - started,
        };
      }
    }

    try {
      const result = await tool.run(args, ctx);
      return { content: result.content, isError: result.isError === true, ms: Date.now() - started };
    } catch (err) {
      const e = err as Error;
      return {
        content: `error: ${tool.name} threw: ${e.name}: ${e.message}${e.stack ? `\n${e.stack.split('\n').slice(0, 6).join('\n')}` : ''}`,
        isError: true,
        ms: Date.now() - started,
      };
    }
  }
}

/** spill text to an artifact when it exceeds the inline budget */
export function spill(
  ctx: ToolContext,
  text: string,
  kind: string,
  label: string,
): { content: string; artifactId?: string } {
  const budget = ctx.settings.inlineBudget;
  if (Buffer.byteLength(text, 'utf8') <= budget) return { content: text };
  const ref = ctx.artifacts.put(text, kind, label);
  ctx.store.registerArtifact(ref);
  ctx.log.append('artifact', { id: ref.id, kind, label, bytes: ref.bytes, lines: ref.lines });
  ctx.log.artifactMeta(ref.id, { kind, label, bytes: ref.bytes, lines: ref.lines });
  const head = text.slice(0, 1200);
  const tail = text.slice(-600);
  return {
    content: [
      `[artifact ${ref.id}] ${ref.bytes} bytes / ${ref.lines} lines stored on disk (over ${budget} byte inline budget).`,
      `Use recall({ id: "${ref.id}", ... }) to page, grep, or slice it.`,
      '--- first bytes ---',
      head,
      text.length > 1800 ? '--- last bytes ---' : '',
      text.length > 1800 ? tail : '',
    ]
      .filter(Boolean)
      .join('\n'),
    artifactId: ref.id,
  };
}
