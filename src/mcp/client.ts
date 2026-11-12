// MCP (Model Context Protocol) client — JSON-RPC 2.0 over stdio.
//
// Zero dependencies: newline-delimited JSON on a child process's stdin/stdout is
// the whole protocol. Each configured server's tools are exposed to the model as
// `mcp__<server>__<tool>`, so a server can never shadow a native tool.
//
// Config lives in borer.config.yaml:
//
//   mcp:
//     servers:
//       - name: filesystem
//         command: npx
//         args: ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"]
//         env: { FOO: bar }
//       - name: remote
//         url: https://example.com/mcp        # streamable HTTP (JSON-RPC over POST)
//
// A server that fails to start is reported and skipped; it never takes the
// session down.

import { spawn, type ChildProcess } from 'node:child_process';
import type { JsonSchema, ToolDef } from '../provider/types.js';
import type { Tool, ToolContext, ToolResult } from '../tools/registry.js';

export interface McpServerConfig {
  name: string;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  /** skip startup failures instead of warning loudly */
  optional?: boolean;
  /** a companion daemon this server needs (e.g. a relay on a fixed port) */
  relay?: { command: string; args?: string[]; port?: number; timeoutMs?: number };
}

interface JsonRpcResponse {
  jsonrpc: '2.0';
  id?: number;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

const PROTOCOL_VERSION = '2025-06-18';

class McpStdioConnection {
  private child?: ChildProcess;
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private buffer = '';
  private closed = false;

  constructor(private readonly config: McpServerConfig) {}

  async connect(): Promise<void> {
    if (this.config.url) return; // HTTP transport needs no process
    const command = this.config.command;
    if (!command) throw new Error(`mcp server ${this.config.name}: no command`);
    this.child = spawn(command, this.config.args ?? [], {
      env: { ...process.env, ...(this.config.env ?? {}) },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child.on('error', (err) => this.failAll(err));
    this.child.on('exit', () => this.failAll(new Error('mcp server exited')));
    this.child.stdout?.on('data', (chunk: Buffer) => this.onData(chunk));
    await this.request('initialize', {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'borer', version: '0.1.0' },
    });
    this.notify('notifications/initialized', {});
  }

  private onData(chunk: Buffer): void {
    this.buffer += chunk.toString('utf8');
    let index: number;
    while ((index = this.buffer.indexOf('\n')) !== -1) {
      const line = this.buffer.slice(0, index).trim();
      this.buffer = this.buffer.slice(index + 1);
      if (!line) continue;
      let message: JsonRpcResponse;
      try {
        message = JSON.parse(line) as JsonRpcResponse;
      } catch {
        continue; // logs on stdout are not our problem
      }
      if (typeof message.id !== 'number') continue;
      const pending = this.pending.get(message.id);
      if (!pending) continue;
      this.pending.delete(message.id);
      if (message.error) pending.reject(new Error(message.error.message));
      else pending.resolve(message.result);
    }
  }

  private failAll(err: Error): void {
    this.closed = true;
    for (const { reject } of this.pending.values()) reject(err);
    this.pending.clear();
  }

  notify(method: string, params: unknown): void {
    if (this.child?.stdin?.writable) {
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
    }
  }

  async request(method: string, params: unknown): Promise<unknown> {
    if (this.config.url) return this.requestHttp(method, params);
    if (this.closed) throw new Error(`mcp server ${this.config.name} is not running`);
    const id = this.nextId++;
    const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params });
    return new Promise<unknown>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.child!.stdin!.write(`${payload}\n`);
      setTimeout(() => {
        if (this.pending.delete(id)) reject(new Error(`mcp ${method} timed out`));
      }, 60_000);
    });
  }

  private async requestHttp(method: string, params: unknown): Promise<unknown> {
    const response = await fetch(this.config.url!, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: this.nextId++, method, params }),
    });
    const text = await response.text();
    // a streamable-HTTP server may answer with SSE; take the last data line
    const data = text
      .split('\n')
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trim())
      .find(Boolean);
    const body = JSON.parse(data ?? text) as JsonRpcResponse;
    if (body.error) throw new Error(body.error.message);
    return body.result;
  }

  close(): void {
    this.child?.kill();
  }
}

export interface McpToolSpec {
  name: string;
  description?: string;
  inputSchema?: JsonSchema;
}

/** One tool from a connected MCP server, exposed to the model. */
function wrapTool(conn: McpStdioConnection, server: string, spec: McpToolSpec): Tool {
  return {
    name: `mcp__${server}__${spec.name}`,
    description: spec.description ?? `${spec.name} (from MCP server ${server})`,
    parameters: (spec.inputSchema as JsonSchema) ?? { type: 'object', properties: {} },
    async run(args: Record<string, unknown>, _ctx: ToolContext): Promise<ToolResult> {
      const result = (await conn.request('tools/call', {
        name: spec.name,
        arguments: args,
      })) as { content?: Array<{ type: string; text?: string }>; isError?: boolean } | undefined;
      const text = (result?.content ?? [])
        .map((part) => (part.type === 'text' ? (part.text ?? '') : `[${part.type}]`))
        .join('\n');
      return { content: text || '(empty result)', isError: result?.isError === true };
    },
  };
}

export interface McpLoadResult {
  tools: Tool[];
  errors: string[];
}

export async function loadMcpTools(
  servers: McpServerConfig[],
): Promise<{ tools: Tool[]; connections: McpStdioConnection[]; errors: string[] }> {
  const tools: Tool[] = [];
  const connections: McpStdioConnection[] = [];
  const errors: string[] = [];
  for (const config of servers) {
    const conn = new McpStdioConnection(config);
    try {
      await conn.connect();
      const listed = (await conn.request('tools/list', {})) as { tools?: McpToolSpec[] } | undefined;
      for (const spec of listed?.tools ?? []) tools.push(wrapTool(conn, config.name, spec));
      connections.push(conn);
    } catch (err) {
      errors.push(`${config.name}: ${err instanceof Error ? err.message : String(err)}`);
      conn.close();
    }
  }
  return { tools, connections, errors };
}

export type { ToolDef };
