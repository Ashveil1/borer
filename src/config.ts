import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { homedir } from 'node:os';
import YAML from 'yaml';
import type { McpServerConfig } from './mcp/client.js';

export type ApiKind = 'chat' | 'responses';

export interface ProviderProfile {
  /** stable id used by --profile and config */
  id: string;
  name: string;
  baseUrl: string;
  model: string;
  apiKey: string;
  api: ApiKind;
  contextWindow: number;
  contextSource: 'env' | 'detected' | 'fallback';
  maxOutputTokens: number;
  temperature?: number;
  topP?: number;
  reasoningEffort?: string;
  parallelToolCalls: boolean;
  extraHeaders: Record<string, string>;
}

export interface Settings {
  /** tool result bytes kept inline before spilling to an artifact */
  inlineBudget: number;
  /** fraction of contextWindow that triggers compaction */
  compactAt: number;
  /** turns kept verbatim before digesting */
  verbatimTurns: number;
  /** how many assistant turns with zero progress before we nudge the model */
  noProgressNudge: number;
  /** consecutive 5xx / socket errors on one host before soft-stop */
  softStopErrors: number;
  /** evidence records captured by default; --bulk-evidence lifts it */
  evidenceRecords: number;
  bulkEvidence: boolean;
  showReasoning: boolean;
  /** stop with an error when the context window is unknown instead of falling back */
  strictContext: boolean;
  webSearch: 'off' | 'searxng' | 'brave' | 'ddg';
  webSearchEndpoint?: string;
}

export interface AppConfig {
  providers: ProviderProfile[];
  settings: Settings;
  runDir: string;
  envPath: string;
  /** MCP servers to attach; empty when none are configured */
  mcpServers: McpServerConfig[];
}

const DEFAULT_SETTINGS: Settings = {
  inlineBudget: 8 * 1024,
  compactAt: 0.8,
  verbatimTurns: 12,
  noProgressNudge: 40,
  softStopErrors: 20,
  evidenceRecords: 3,
  bulkEvidence: false,
  showReasoning: true,
  strictContext: false,
  webSearch: 'off',
};

/** model name -> context window, best effort only */
const CONTEXT_HINTS: Array<[RegExp, number]> = [
  [/gpt-5/i, 272_000],
  [/gpt-4\.1/i, 1_047_576],
  [/gpt-4o/i, 128_000],
  [/o[34](-|$)/i, 200_000],
  [/claude.*(sonnet|opus)-4/i, 200_000],
  [/claude/i, 200_000],
  [/gemini-2\.5/i, 1_048_576],
  [/gemini/i, 1_000_000],
  [/qwen3/i, 262_144],
  [/qwen/i, 131_072],
  [/deepseek/i, 131_072],
  [/llama-?4/i, 131_072],
  [/llama/i, 131_072],
  [/mistral/i, 131_072],
  [/kimi/i, 262_144],
  [/glm-?4/i, 200_000],
];

export function parseDotEnv(path: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!existsSync(path)) return out;
  for (const rawLine of readFileSync(path, 'utf8').split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    out[key] = value;
  }
  return out;
}

export function detectContextWindow(model: string): number | null {
  for (const [re, size] of CONTEXT_HINTS) if (re.test(model)) return size;
  return null;
}

function num(value: string | undefined, fallback: number): number {
  if (value === undefined || value.trim() === '') return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function bool(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined || value.trim() === '') return fallback;
  return /^(1|true|yes|on)$/i.test(value.trim());
}

export interface LoadOptions {
  cwd?: string;
  /** explicit path; otherwise the search chain below is used */
  envPath?: string;
  overrides?: Partial<Settings>;
  profileIds?: string[];
}

/**
 * Where a provider config may live, most specific first. Any of them can be
 * overridden with BORER_ENV.
 */
export function envCandidates(cwd: string): string[] {
  const out: string[] = [];
  if (process.env.BORER_ENV) out.push(resolve(process.env.BORER_ENV));
  out.push(resolve(cwd, '.env'));
  out.push(resolve(cwd, '.borer.env'));
  const home = process.env.HOME;
  if (home) {
    out.push(resolve(home, '.config/borer/.env'));
    out.push(resolve(home, '.config/borer/env'));
    out.push(resolve(home, '.borer.env'));
  }
  // the checkout this binary was built from
  out.push(packageRoot() + '/.env');
  out.push(packageRoot() + '/.env.local');
  return [...new Set(out)];
}

function packageRoot(): string {
  if (import.meta.url.startsWith('file:')) return resolve(new URL('../..', import.meta.url).pathname);
  return process.cwd();
}

export function loadConfig(opts: LoadOptions = {}): AppConfig {
  const cwd = opts.cwd ?? process.cwd();
  const envPath = opts.envPath
    ? resolve(cwd, opts.envPath)
    : (envCandidates(cwd).find((path) => existsSync(path)) ?? resolve(cwd, '.env'));
  const env = { ...process.env, ...parseDotEnv(envPath) } as Record<string, string>;

  const providers: ProviderProfile[] = [];
  for (let i = 1; i <= 8; i++) {
    const baseUrl = env[`BORER_PROVIDER_${i}_BASE_URL`];
    const model = env[`BORER_PROVIDER_${i}_MODEL`];
    const apiKey = env[`BORER_PROVIDER_${i}_API_KEY`];
    if (!baseUrl || !model || !apiKey) continue;

    const declared = num(env[`BORER_PROVIDER_${i}_CONTEXT`], 0);
    const detected = detectContextWindow(model);
    let contextWindow: number;
    let contextSource: ProviderProfile['contextSource'];
    if (declared > 0) {
      contextWindow = declared;
      contextSource = 'env';
    } else if (detected !== null) {
      contextWindow = detected;
      contextSource = 'detected';
    } else if (DEFAULT_SETTINGS.strictContext || opts.overrides?.strictContext) {
      throw new Error(
        `context window unknown for model "${model}" (provider ${i}); set BORER_PROVIDER_${i}_CONTEXT in .env`,
      );
    } else {
      contextWindow = 32_768;
      contextSource = 'fallback';
    }

    providers.push({
      id: env[`BORER_PROVIDER_${i}_NAME`] || `profile${i}`,
      name: env[`BORER_PROVIDER_${i}_NAME`] || `profile${i}`,
      baseUrl: baseUrl.replace(/\/+$/, ''),
      model,
      apiKey,
      api: (env[`BORER_PROVIDER_${i}_API`] as ApiKind) || 'chat',
      contextWindow,
      contextSource,
      maxOutputTokens: num(env[`BORER_PROVIDER_${i}_MAX_OUTPUT`], 8_192),
      temperature: env[`BORER_PROVIDER_${i}_TEMPERATURE`]
        ? num(env[`BORER_PROVIDER_${i}_TEMPERATURE`], 0)
        : undefined,
      topP: env[`BORER_PROVIDER_${i}_TOP_P`]
        ? num(env[`BORER_PROVIDER_${i}_TOP_P`], 1)
        : undefined,
      reasoningEffort: env[`BORER_PROVIDER_${i}_REASONING_EFFORT`] || undefined,
      parallelToolCalls: bool(env[`BORER_PROVIDER_${i}_PARALLEL`], true),
      extraHeaders: {},
    });
  }

  if (providers.length === 0) {
    throw new Error(
      [
        'no providers configured.',
        `Looked for BORER_PROVIDER_1_BASE_URL / _MODEL / _API_KEY in this order:`,
        ...envCandidates(cwd).map((path) => `  ${existsSync(path) ? '*' : ' '} ${path}`),
        '',
        'Create one of those files (see .env.example) or point BORER_ENV at it:',
        '  export BORER_ENV=~/borer/.env',
      ].join('\n'),
    );
  }

  const settings: Settings = { ...DEFAULT_SETTINGS, ...parseSettingsFile(cwd), ...opts.overrides };
  const selected = opts.profileIds ? providers.filter((p) => opts.profileIds!.includes(p.id)) : providers;
  if (selected.length === 0) {
    throw new Error(
      `unknown profile: ${opts.profileIds!.join(', ')}; configured: ${providers.map((p) => p.id).join(', ')}`,
    );
  }
  return {
    providers: selected,
    settings,
    runDir: resolve(cwd, 'runs'),
    envPath,
    mcpServers: parseMcpServers(cwd),
  };
}

/**
 * MCP servers from borer.config.yaml (or .borer/config.yaml):
 *
 *   mcp:
 *     servers:
 *       - name: fs
 *         command: npx
 *         args: ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"]
 */
function parseMcpServers(cwd: string): McpServerConfig[] {
  // Every config file is read and the servers are merged: a provider config in
  // ~/.config/borer must not hide a project-local one that lists MCP servers.
  // Later files win on a name clash, so the more specific file overrides.
  const candidates = [
    resolve(homedir(), '.config', 'borer', 'config.yaml'),
    resolve(cwd, '.borer', 'config.yaml'),
    resolve(cwd, 'borer.config.yaml'),
  ];
  const byName = new Map<string, McpServerConfig>();
  for (const path of candidates) {
    if (!existsSync(path)) continue;
    try {
      const parsed = YAML.parse(readFileSync(path, 'utf8')) as {
        mcp?: { servers?: McpServerConfig[] };
      };
      for (const server of parsed?.mcp?.servers ?? []) {
        if (server && typeof server.name === 'string') byName.set(server.name, server);
      }
    } catch {
      // a broken config file must not stop the session
    }
  }
  return [...byName.values()];
}

function parseSettingsFile(cwd: string): Partial<Settings> {
  const path = resolve(cwd, 'settings.json');
  if (!existsSync(path)) return {};
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as Partial<Settings>;
  } catch {
    return {};
  }
}
