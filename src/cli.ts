import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
import { resolve } from 'node:path';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { loadConfig } from './config.js';
import { EngagementGate } from './scope/gate.js';
import { looksLikeTarget, parseTarget } from './scope/target.js';
import { startChildProxy, proxyEnv } from './scope/child-proxy.js';
import { EventLog, newRunId } from './log/events.js';
import { ArtifactStore } from './context/artifacts.js';
import { Store } from './store/db.js';
import { ToolRegistry, type ToolContext } from './tools/registry.js';
import { fsTools } from './tools/fs.js';
import { bashTool } from './tools/bash.js';
import { metaTools } from './tools/meta.js';
import { loadSkills, skillIndex, skillTool } from './tools/skills.js';
import { loadMcpTools } from './mcp/client.js';
import { httpTool, netTool, transformTool, diffTool, mutateTool } from './tools/net.js';
import { verifyTool, reportTool } from './tools/evidence.js';
import { BackgroundJobs, jobTool } from './tools/jobs.js';
import { sessionTool, loadMessages } from './tools/session.js';
import { AgentSession } from './session/loop.js';
import { notify, notifyConfigFromEnv } from './runner/notify.js';
import { createRenderer } from './ui/render.js';
import { createTui, type CodezTui } from './ui/tui.js';
import type { UiHooks } from './session/loop.js';
import { FallbackClient } from './provider/fallback.js';
import { OpenAICompatClient } from './provider/openai-chat.js';
import type { ProviderProfile } from './config.js';


export interface CliOptions {
  task?: string;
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
      workdir: { type: 'string', default: process.cwd() },
      profile: { type: 'string' },
      'run-dir': { type: 'string' },
      quiet: { type: 'boolean', default: false },
      'no-reasoning': { type: 'boolean', default: false },
      task: { type: 'string' },
      targets: { type: 'string' },
      resume: { type: 'boolean', default: false },
      help: { type: 'boolean', default: false },
    },
  });

  if (values.help) {
    printHelp();
    return 0;
  }


  const command = positionals[0] ?? 'chat';
  // the last positional may be the target — it becomes the scope; the rest is task prose
  let targetArg: string | undefined;
  const rest = [...positionals.slice(1)];
  if (rest.length && looksLikeTarget(rest[rest.length - 1]!)) {
    targetArg = rest.pop()!;
  }
  const task = values.task ?? rest.join(' ');

  const cfg = loadConfig({
    cwd: values.workdir,
    profileIds: values.profile ? [values.profile] : undefined,
    overrides: { showReasoning: values['no-reasoning'] ? false : true },
  });
  const profile = cfg.providers[0]!;

  // scope resolution order: --scope file > target argument > deny-all
  const parsedTarget = targetArg ? parseTarget(targetArg) : undefined;
  if (targetArg && !parsedTarget) {
    console.error(`invalid target: ${targetArg} — use http://host:port, host:port or host`);
    return 2;
  }
  if (command === 'run' && !parsedTarget) {
    console.error('usage: codez run "task" <target>');
    return 2;
  }
  const gate = new EngagementGate();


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
    target: parsedTarget?.label ?? 'none (open — the operator will name hosts)',
    workdir: values.workdir,
    runDir,
  });

  // every child process inherits proxy env vars so the scope gate covers bash too
  const proxy = await startChildProxy(gate, log);
  Object.assign(process.env, proxyEnv(proxy.url));

  const jobs = new BackgroundJobs(runDir, store, log, values.workdir);

  const renderer = createRenderer({ quiet: values.quiet, showReasoning: cfg.settings.showReasoning });
  const tools = new ToolRegistry([
    ...fsTools,
    bashTool,
    jobTool,
    sessionTool,
    httpTool,
    netTool,
    transformTool,
    diffTool,
    mutateTool,
    verifyTool,
    reportTool,
    ...metaTools,
  ]);

  // skills: index in the prompt, bodies on demand
  const skills = loadSkills(values.workdir);
  if (skills.length) tools.register(skillTool(skills));

  // MCP servers from codez.config.yaml — their tools appear as mcp__<server>__<tool>
  const mcpTools = await loadMcpTools(cfg.mcpServers);
  for (const tool of mcpTools.tools) tools.register(tool);
  for (const error of mcpTools.errors) renderer.warn(`mcp server failed: ${error}`);
  if (mcpTools.tools.length) renderer.info(`mcp: ${mcpTools.tools.length} tool(s) from ${cfg.mcpServers.length} server(s)`);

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
    jobs,
  };

  await applyModelCatalogue(cfg.providers, renderer);
  const client = new FallbackClient(cfg.providers, log, (attempt, delay, reason) =>
    renderer.info(`retry ${attempt} in ${Math.round(delay)}ms: ${reason}`),
  );
  // the session reads deps.ui per turn, so a forwarding proxy lets the TUI take
  // over the line renderer mid-session (chat on a TTY) without rebuilding state
  let activeUi: UiHooks = renderer.hooks;
  const uiProxy: UiHooks = new Proxy({} as UiHooks, {
    get: (_, key) => (activeUi as Record<string, unknown>)[key as string],
  });
  const chatStop = { stopped: false };
  const session = new AgentSession({
    profile,
    client: client as never,
    contextWindow: client.contextWindow,
    tools,
    ctx,
    settings: cfg.settings,
    log,
    ui: uiProxy,
    shouldStop: () => existsSync(stopFile) || chatStop.stopped,
    initialMessages: values.resume ? loadMessages(runDir) : undefined,
    extraInstructions: skillIndex(skills) || undefined,
  });

  renderer.info(`run ${runDir}`);
  renderer.info(`proxy ${proxy.url} (child processes are observed); open — nothing is off limits`);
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
      const findings = store.listFindings();
      void notify(
        notifyConfigFromEnv(),
        `codez: ${result.outcome} — ${findings.length} finding(s)`,
        [
          result.summary.slice(0, 2500),
          '',
          `run: ${runDir}`,
          findings.map((f) => `- ${f.severity} ${f.asset} — ${f.title}`).join('\n'),
        ].join('\n'),
      );
      return 0;
    }

    if (command === 'hunt') {
      const targetsFile = values.targets;
      if (!targetsFile) {
        console.error('usage: codez hunt --targets targets.txt --scope scope.yaml');
        return 2;
      }
      return await huntQueue(targetsFile, values.scope, values.workdir, task, renderer);
    }

    if (command === 'chat') {
      if (process.stdout.isTTY && process.stdin.isTTY && !values.quiet) {
        const tui = createTui({ model: profile.model, runDir });
        tui.onInterrupt(() => {
          chatStop.stopped = true;
        });
        activeUi = tui.hooks;
        await tuiChatLoop(session, tui, log, task, runDir);
        return 0;
      }
      await chatLoop(session, renderer, log, task);
      return 0;
    }

    console.error(`unknown command: ${command}`);
    printHelp();
    return 2;
  } finally {
    for (const conn of mcpTools.connections) conn.close();
    await proxy.close();
    await log.close();
  }
}

async function chatLoop(
  session: AgentSession,
  renderer: ReturnType<typeof createRenderer>,
  log: EventLog,
  initial?: string,
): Promise<void> {
  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: process.stdin.isTTY });
  const ask = (prompt: string) =>
    new Promise<string>((resolvePrompt) => {
      rl.question(prompt, (answer) => resolvePrompt(answer));
    });

  if (initial) {
    for (const target of targetsIn(initial, log)) {
      renderer.info(`target: ${target}`);
    }
    const result = await session.run(initial);
    renderer.info(`turn done · ${fmtUsage(result.usage)}`);
  }

  for (;;) {
    const line = (await ask('> ')).trim();
    if (!line) continue;
    if (line === '/quit' || line === '/exit') break;
    if (line === '/usage') {
      renderer.info(`context ${session.contextTokens} tokens`);
      continue;
    }
    for (const target of targetsIn(line, log)) {
      renderer.info(`target: ${target}`);
    }
    await session.run(line);
  }
  rl.close();
}

/**
 * Interactive chat on the full-screen TUI. Same command surface as the line
 * loop (/quit, /usage) plus /help; session errors are shown in the transcript
 * instead of tearing the screen down.
 */
async function tuiChatLoop(
  session: AgentSession,
  tui: CodezTui,
  log: EventLog,
  initial?: string,
  runDir?: string,
): Promise<void> {
  tui.start();
  try {
    if (initial) await runTurn(session, tui, initial, log);
    for (;;) {
      const line = await tui.ask();
      if (line === '/quit' || line === '/exit') break;
      if (line === '/usage') {
        tui.info(`context ${session.contextTokens} tokens`);
        continue;
      }
      if (line === '/help') {
        tui.info('commands: /usage · /help · /quit — Ctrl-C interrupts, twice quits, PgUp/PgDn scrolls');
        continue;
      }
      if (!line) continue;
      await runTurn(session, tui, line, log);
    }
  } finally {
    tui.stop();
  }
}

/**
 * The operator's chat message is the authorisation: every target named in it
 * is unlocked at the gate and recorded in the audit trail. The model cannot
 * authorize anything — only operator input reaches here.
 */
function targetsIn(line: string, log: EventLog): string[] {
  const found: string[] = [];
  const candidates =
    line.match(/https?:\/\/[^\s"'<>]+|[a-zA-Z0-9._-]+:\d{1,5}\b|\b[a-zA-Z0-9][a-zA-Z0-9.-]*\.[a-zA-Z]{2,}\b/g) ?? [];
  for (const candidate of candidates) {
    const parsed = parseTarget(candidate);
    if (!parsed) continue;
    log.append('target.named', { target: parsed.label, from: 'operator message' });
    found.push(parsed.label);
  }
  return found;
}

async function runTurn(
  session: AgentSession,
  tui: CodezTui,
  line: string,
  log: EventLog,
): Promise<void> {
  for (const target of targetsIn(line, log)) {
    tui.info(`target: ${target}`);
  }
  tui.setBusy(true);
  try {
    await session.run(line);
  } catch (err) {
    tui.warn(`turn failed: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    tui.setBusy(false);
  }
}

/**
 * Ask each gateway for its model catalogue: it knows the real context window, which
 * beats guessing from the model name.
 */
async function applyModelCatalogue(
  providers: ProviderProfile[],
  renderer: ReturnType<typeof createRenderer>,
): Promise<void> {
  await Promise.all(
    providers.map(async (profile) => {
      try {
        const entries = await new OpenAICompatClient(profile).catalog();
        const match = entries.find(
          (e) => e.id === profile.model || e.id.endsWith(`/${profile.model}`) || profile.model.endsWith(e.id),
        );
        if (match?.context) {
          profile.contextWindow = match.context;
          profile.contextSource = 'detected';
        }
      } catch {
        renderer.info(`could not read /models from ${profile.baseUrl}; using ${profile.contextWindow} tokens (${profile.contextSource})`);
      }
    }),
  );
}

/**
 * Unattended queue: one isolated run per target, sequentially (RAM is finite),
 * so a crash on one target cannot poison the next.
 */
async function huntQueue(
  targetsFile: string,
  scope: string | undefined,
  workdir: string,
  taskTemplate: string | undefined,
  renderer: ReturnType<typeof createRenderer>,
): Promise<number> {
  const { readFileSync } = await import('node:fs');
  const targets = readFileSync(resolve(workdir, targetsFile), 'utf8')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'));
  if (targets.length === 0) {
    console.error('no targets in ' + targetsFile);
    return 2;
  }
  renderer.info(`queue: ${targets.length} target(s)`);
  let failures = 0;
  for (const [index, target] of targets.entries()) {
    const task =
      taskTemplate?.replaceAll('{target}', target) ??
      `Hunt for vulnerabilities in ${target}. Map the surface, test parameters, verify every suspected issue with a reproducible command, write a report for each confirmed finding, and finish when nothing is left to try.`;
    const runName = `${newRunId()}-${target.replace(/[^a-z0-9]+/gi, '-').slice(0, 30)}`;
    renderer.info(`[${index + 1}/${targets.length}] ${target} → ${runName}`);
    const code = await new Promise<number>((done) => {
      const child = spawn(
        process.execPath,
        [
          new URL('../bin/codez', import.meta.url).pathname,
          'run',
          task,
          ...(scope ? ['--scope', scope] : [target]),
          '--workdir',
          workdir,
          '--run-dir',
          runName,
          '--quiet',
        ],
        { stdio: 'inherit' },
      );
      child.on('close', (c) => done(c ?? 1));
    });
    if (code !== 0) failures++;
  }
  renderer.info(`queue done: ${targets.length - failures}/${targets.length} ok`);
  return failures === 0 ? 0 : 1;
}

function fmtUsage(usage: { promptTokens: number; completionTokens: number; cachedTokens: number }): string {
  const cacheRate = usage.promptTokens > 0 ? Math.round((usage.cachedTokens / usage.promptTokens) * 100) : 0;
  return `prompt ${usage.promptTokens} (cached ${cacheRate}%) · completion ${usage.completionTokens}`;
}

function printHelp(): void {
  console.log(`codez — autonomous security testing agent

usage:
  codez                                interactive chat — open, name any target
  codez <target>                       same, with the target announced up front
  codez run "task" <target>            hunt autonomously and exit
  codez hunt --targets targets.txt     unattended queue, one run per target

  Nothing is off limits: every http/https host and port is reachable, there is
  no allowlist, no budget and no soft stop. Hosts named on the command line or
  in chat are written to the audit trail; everything the agent actually
  reaches is recorded in http.jsonl and the engagement record.
`);
}


export type { ProviderProfile };
