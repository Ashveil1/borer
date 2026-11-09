import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
import { resolve } from 'node:path';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { loadConfig } from './config.js';
import { ScopeGate } from './scope/gate.js';
import { EventLog, newRunId } from './log/events.js';
import { ArtifactStore } from './context/artifacts.js';
import { Store } from './store/db.js';
import { ToolRegistry, type ToolContext } from './tools/registry.js';
import { fsTools } from './tools/fs.js';
import { bashTool } from './tools/bash.js';
import { metaTools } from './tools/meta.js';
import { httpTool, netTool, transformTool, diffTool, mutateTool } from './tools/net.js';
import { verifyTool, reportTool } from './tools/evidence.js';
import { AgentSession } from './session/loop.js';
import { createRenderer } from './ui/render.js';
import type { OpenAICompatClient } from './provider/openai-chat.js';
import { OpenAICompatClient as Client } from './provider/openai-chat.js';
import type { ProviderProfile } from './config.js';

const NO_SCOPE_PHRASE = 'I ACCEPT RESPONSIBILITY';

export interface CliOptions {
  task?: string;
  scopePath?: string;
  noScope: boolean;
  confirmText?: string;
  workdir: string;
  profileId?: string;
  runDir?: string;
  quiet: boolean;
  showReasoning?: boolean;
}

export async function main(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      scope: { type: 'string' },
      'no-scope': { type: 'boolean', default: false },
      'i-confirm': { type: 'string' },
      workdir: { type: 'string', default: process.cwd() },
      profile: { type: 'string' },
      'run-dir': { type: 'string' },
      quiet: { type: 'boolean', default: false },
      'no-reasoning': { type: 'boolean', default: false },
      task: { type: 'string' },
      help: { type: 'boolean', default: false },
    },
  });

  if (values.help) {
    printHelp();
    return 0;
  }

  const command = positionals[0] ?? 'chat';
  const task = values.task ?? positionals.slice(1).join(' ');

  if (values['no-scope'] && values['i-confirm'] !== NO_SCOPE_PHRASE) {
    console.error(
      `--no-scope requires --i-confirm="${NO_SCOPE_PHRASE}" — this records that you accepted responsibility for the engagement scope.`,
    );
    return 2;
  }

  const cfg = loadConfig({
    cwd: values.workdir,
    profileIds: values.profile ? [values.profile] : undefined,
    overrides: { showReasoning: values['no-reasoning'] ? false : true },
  });
  const profile = cfg.providers[0]!;

  const gate = new ScopeGate({
    scopePath: values.scope ? resolve(values.workdir, values.scope) : undefined,
    noScopeConfirmed: values['no-scope'] === true,
    confirmedAt: values['no-scope'] ? new Date().toISOString() : undefined,
    settings: { softStopErrors: cfg.settings.softStopErrors },
  });

  const runDir = resolve(cfg.runDir, values['run-dir'] ?? newRunId());
  mkdirSync(runDir, { recursive: true });
  const log = new EventLog(runDir);
  const artifacts = new ArtifactStore({ dir: runDir });
  const store = new Store(runDir);
  log.append('run.start', {
    model: profile.model,
    baseUrl: profile.baseUrl,
    contextWindow: profile.contextWindow,
    contextSource: profile.contextSource,
    task,
    scope: values.scope ?? (values['no-scope'] ? `NO SCOPE confirmed at ${new Date().toISOString()}` : 'none'),
    workdir: values.workdir,
    runDir,
  });

  const tools = new ToolRegistry([
    ...fsTools,
    bashTool,
    httpTool,
    netTool,
    transformTool,
    diffTool,
    mutateTool,
    verifyTool,
    reportTool,
    ...metaTools,
  ]);

  const abort = new AbortController();
  const stopFile = resolve(runDir, 'STOP');
  const ctx: ToolContext = {
    runDir,
    workdir: values.workdir,
    gate,
    log,
    artifacts,
    store,
    settings: cfg.settings,
    signal: abort.signal,
    notify: (text) => log.append('notify', { text }),
  };

  const renderer = createRenderer({ quiet: values.quiet, showReasoning: cfg.settings.showReasoning });
  const session = new AgentSession({
    profile,
    client: new Client(profile, {
      onRetry: (attempt, delay, reason) => renderer.info(`retry ${attempt} in ${Math.round(delay)}ms: ${reason}`),
    }),
    tools,
    ctx,
    settings: cfg.settings,
    log,
    ui: renderer.hooks,
    shouldStop: () => existsSync(stopFile),
  });

  renderer.info(`run ${runDir}`);
  renderer.info(`${profile.model} · context ${profile.contextWindow} (${profile.contextSource})`);
  if (profile.contextSource === 'fallback') {
    renderer.info('context window unknown — assuming 32768 tokens; set CODEZ_PROVIDER_n_CONTEXT in .env');
  }

  try {
    if (command === 'run') {
      if (!task) {
        console.error('usage: codez run "task" --scope scope.yaml');
        return 2;
      }
      const result = await session.run(task);
      writeFileSync(resolve(runDir, 'summary.md'), result.summary || '(model produced no summary)');
      renderer.info(`done in ${result.turns} turns · ${fmtUsage(result.usage)} · ${runDir}/summary.md`);
      return 0;
    }

    if (command === 'chat') {
      await chatLoop(session, renderer, task);
      return 0;
    }

    console.error(`unknown command: ${command}`);
    printHelp();
    return 2;
  } finally {
    await log.close();
  }
}

async function chatLoop(
  session: AgentSession,
  renderer: ReturnType<typeof createRenderer>,
  initial?: string,
): Promise<void> {
  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: process.stdin.isTTY });
  const ask = (prompt: string) =>
    new Promise<string>((resolvePrompt) => {
      rl.question(prompt, (answer) => resolvePrompt(answer));
    });

  if (initial) {
    const result = await session.run(initial);
    renderer.info(`turn done · ${fmtUsage(result.usage)}`);
  }

  for (;;) {
    const line = (await ask('\ncodez> ')).trim();
    if (!line) continue;
    if (line === '/quit' || line === '/exit') break;
    if (line === '/usage') {
      renderer.info(`context ${session.contextTokens} tokens`);
      continue;
    }
    await session.run(line);
  }
  rl.close();
}

function fmtUsage(usage: { promptTokens: number; completionTokens: number; cachedTokens: number }): string {
  const cacheRate = usage.promptTokens > 0 ? Math.round((usage.cachedTokens / usage.promptTokens) * 100) : 0;
  return `prompt ${usage.promptTokens} (cached ${cacheRate}%) · completion ${usage.completionTokens}`;
}

function printHelp(): void {
  console.log(`codez — autonomous security testing agent

usage:
  codez run "task" --scope scope.yaml      hunt autonomously and exit
  codez chat --scope scope.yaml            interactive session
  codez run "task" --no-scope --i-confirm="${NO_SCOPE_PHRASE}"

options:
  --scope <file>      YAML scope file (default: deny all network)
  --no-scope          operator confirms there is no scope for this engagement
  --i-confirm <text>  must equal "${NO_SCOPE_PHRASE}"
  --workdir <dir>     workspace root (default: cwd)
  --profile <id>      provider profile from .env
  --run-dir <name>    reuse or name a run directory
  --quiet             suppress streaming text
  --no-reasoning      hide model reasoning
`);
}

export { Client as OpenAICompatClient };
export type { ProviderProfile };
