import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
import { resolve } from 'node:path';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { loadConfig } from './config.js';
import { EngagementGate } from './scope/gate.js';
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
import { ensureRelay, stopRelays, type ManagedRelay } from './mcp/lifecycle.js';
import { LearningMemory } from './store/learning.js';
import { learningTools } from './tools/learn.js';
import { httpTool, netTool, transformTool, diffTool, mutateTool } from './tools/net.js';
import { verifyTool, reportTool } from './tools/evidence.js';
import { BackgroundJobs, jobTool } from './tools/jobs.js';
import { sessionTool, loadMessages } from './tools/session.js';
import type { ChatMessage } from './provider/types.js';
import {
  listSessions,
  formatSessionList,
  resumeMessages,
  recoveryBrief,
  deleteSession,
  archiveSession,
  ageOf,
  type SessionInfo,
} from './session/sessions.js';
import { AgentSession } from './session/loop.js';
import { notify, notifyConfigFromEnv } from './runner/notify.js';
import { createRenderer } from './ui/render.js';
import { createTui, type BorerTui } from './ui/tui.js';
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
  // everything after the verb is prose. Nothing is sniffed out of it: naming a
  // host is the model's job, not the parser's.
  const task = values.task ?? positionals.slice(1).join(' ');

  const cfg = loadConfig({
    cwd: values.workdir,
    profileIds: values.profile ? [values.profile] : undefined,
    overrides: { showReasoning: values['no-reasoning'] ? false : true },
  });
  const profile = cfg.providers[0]!;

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
    target: 'none (open — the model picks its own targets)',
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

  // cross-session memory: what worked before, for this agent to build on
  const memory = new LearningMemory();
  for (const tool of learningTools(memory)) tools.register(tool);
  const learned = memory.stats();

  // MCP servers from borer.config.yaml — their tools appear as mcp__<server>__<tool>.
  // A server's companion daemon (a relay) is started first and stopped on exit,
  // so nothing is left listening after borer quits.
  const relays: ManagedRelay[] = [];
  for (const server of cfg.mcpServers) {
    if (!server.relay) continue;
    try {
      const relay = await ensureRelay(server.name, server.relay);
      relays.push(relay);
      if (relay.started) renderer.info(`mcp ${server.name}: relay started (${server.relay.command})`);
    } catch (err) {
      renderer.warn(`mcp ${server.name}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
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
  const makeSession = (messages?: ChatMessage[]): AgentSession =>
    new AgentSession({
      profile,
      client: client as never,
      contextWindow: client.contextWindow,
      tools,
      ctx,
      settings: cfg.settings,
      log,
      ui: uiProxy,
      shouldStop: () => existsSync(stopFile) || chatStop.stopped,
      initialMessages: messages,
      extraInstructions: [skillIndex(skills), memoryBrief(memory, task)].filter(Boolean).join('\n\n') || undefined,
    });
  let session = makeSession(values.resume ? loadMessages(runDir) : undefined);

  renderer.info(`run ${runDir}`);
  renderer.info(`proxy ${proxy.url} (child processes are observed); open — nothing is off limits`);
  renderer.info(`${profile.model} · context ${profile.contextWindow} (${profile.contextSource})`);
  if (learned.experience || learned.techniques || learned.targets) {
    renderer.info(
      `memory: ${learned.experience} experiment(s), ${learned.techniques} technique(s), ${learned.targets} host profile(s) — ${learned.confirmed} confirmed`,
    );
  }
  if (profile.contextSource === 'fallback') {
    renderer.info('context window unknown — assuming 32768 tokens; set BORER_PROVIDER_n_CONTEXT in .env');
  }

  try {
    if (command === 'run') {
      if (!task) {
        console.error('usage: borer run "task"');
        return 2;
      }
      const result = await session.run(task);
      writeFileSync(resolve(runDir, 'summary.md'), result.summary || '(model produced no summary)');
      renderer.info(`done in ${result.turns} turns · ${fmtUsage(result.usage)} · ${runDir}/summary.md`);
      const findings = store.listFindings();
      void notify(
        notifyConfigFromEnv(),
        `borer: ${result.outcome} — ${findings.length} finding(s)`,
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
        console.error('usage: borer hunt --targets targets.txt');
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
        const runsRoot = resolve(cfg.runDir);
    await tuiChatLoop(
      { session, tui, log, runDir: runsRoot, makeSession, switchTo: (s) => (session = s) },
      task,
    );
        return 0;
      }
      await chatLoop(
      { session, renderer, log, runDir: resolve(cfg.runDir), makeSession, switchTo: (s) => (session = s) },
      task,
    );
      return 0;
    }

    console.error(`unknown command: ${command}`);
    printHelp();
    return 2;
  } finally {
    for (const conn of mcpTools.connections) conn.close();
    stopRelays(relays);
    memory.close();
    await proxy.close();
    await log.close();
  }
}


/**
 * The /resume flow shared by both renderers: list, pick, and hand back the
 * session to switch to. Returns undefined when the operator backs out.
 */
async function pickSession(
  runDir: string,
  say: (text: string) => void,
  ask: (prompt: string) => Promise<string>,
): Promise<{ session: SessionInfo } | 'empty' | undefined> {
  let sessions = listSessions(runDir);
  if (sessions.length === 0) return 'empty';
  let query = '';
  for (;;) {
    const shown = query ? filterSessions(sessions, query) : sessions;
    say(query ? `${shown.length} of ${sessions.length} sessions matching "${query}":` : 'sessions (newest first):');
    if (shown.length === 0) say('  (nothing matches — empty line clears the filter)');
    for (const line of formatSessionList(shown)) say(line);
    say('pick a number, "d <n>" delete, "a <n>" archive, "text" to search, empty cancels');
    const answer = (await ask('resume203a ')).trim();
    if (!answer) return undefined;
    // bare words search; a verb with a number acts
    if (!/^(d|a)\s+\d+$/.test(answer) && !/^\d+$/.test(answer)) {
      query = answer;
      continue;
    }
    return await actOnSession(answer, shown, runDir, say);
  }
}

function filterSessions(sessions: SessionInfo[], query: string): SessionInfo[] {
  const q = query.toLowerCase();
  return sessions.filter((s) => `${s.title} ${s.summary ?? ''} ${s.id}`.toLowerCase().includes(q));
}

async function actOnSession(
  answer: string,
  shown: SessionInfo[],
  runDir: string,
  say: (text: string) => void,
): Promise<{ session: SessionInfo } | undefined> {
  const [verb, arg] = answer.split(/\s+/, 2);
  const index = Number.parseInt(arg ?? verb ?? '', 10);
  const picked = shown[index - 1];
  if (!picked) {
    say(`no session at ${arg ?? verb}`);
    return undefined;
  }
  if (verb === 'd' && arg) {
    deleteSession(picked);
    say(`deleted ${picked.id}`);
    return undefined;
  }
  if (verb === 'a' && arg) {
    const dest = archiveSession(picked, resolve(runDir));
    say(`archived ${picked.id} → ${dest}`);
    return undefined;
  }
  return { session: picked };
}

/** rebuild the agent on top of an existing transcript */
function applyResume(
  picked: SessionInfo,
  makeSession: (messages?: ChatMessage[]) => AgentSession,
  switchTo: (session: AgentSession) => void,
  say: (text: string) => void,
): AgentSession | undefined {
  const messages = resumeMessages(picked) ?? recoveryBrief(picked);
  if (!messages) {
    say(`cannot read ${picked.id}/messages.json`);
    return undefined;
  }
  const next = makeSession(messages);
  switchTo(next);
  const how = picked.hasTranscript === false ? 'no transcript, notes recovered' : `${picked.turns} turns`;
  say(`resumed ${picked.id} · ${how} · ${ageOf(picked.updated)} ago — ${picked.title.slice(0, 70)}`);
  return next;
}

interface LoopCtx {
  session: AgentSession;
  renderer: ReturnType<typeof createRenderer>;
  log: EventLog;
  runDir: string;
  makeSession: (messages?: ChatMessage[]) => AgentSession;
  switchTo: (session: AgentSession) => void;
}

async function chatLoop(
  { session, renderer, log, runDir, makeSession, switchTo }: LoopCtx,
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
    const line = (await ask('> ')).trim();
    if (!line) continue;
    if (line === '/quit' || line === '/exit') break;
    if (line === '/usage') {
      renderer.info(`context ${session.contextTokens} tokens`);
      continue;
    }
    if (line === '/resume') {
      const picked = await pickSession(runDir, (text) => renderer.info(text), ask);
      if (picked === 'empty') renderer.info(`no sessions yet in ${runDir}`);
      else if (picked) {
        const next = applyResume(picked.session, makeSession, switchTo, (text) => renderer.info(text));
        if (next) session = next;
      }
      continue;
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
  ctx: Omit<LoopCtx, 'renderer'> & { tui: BorerTui },
  initial?: string,
): Promise<void> {
  let { session } = ctx;
  const { tui, log, runDir, makeSession, switchTo } = ctx;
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
        tui.info(
          'commands: /resume · /usage · /help · /quit — Ctrl-C interrupts, twice quits, PgUp/PgDn scrolls',
        );
        continue;
      }
      if (line === '/resume') {
        const picked = await pickSession(runDir, (text) => tui.info(text), (prompt) => tui.ask(prompt));
        if (picked === 'empty') tui.info('no sessions yet in ' + runDir);
        else if (picked) {
          const next = applyResume(picked.session, makeSession, switchTo, (text) => tui.info(text));
          if (next) session = next;
        }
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
 * The memory block for the system prompt: proven techniques, plus anything
 * already learned about a host this run is likely to touch.
 */
function memoryBrief(memory: LearningMemory, task?: string): string {
  const hint = task ? task.slice(0, 40) : undefined;
  const parts: string[] = [];
  const brief = memory.brief(hint);
  if (brief) parts.push(`<memory>\n${brief}\n</memory>`);
  if (task) {
    // if the task names a host, put that host's history in front of the model
    const hostMatch = /\b([a-z0-9-]+(?:\.[a-z0-9-]+)+)\b/i.exec(task);
    if (hostMatch) {
      const history = memory.targetHistory(hostMatch[1]!);
      if (history) {
        parts.push(
          `<target-history host="${history.host}" visits="${history.visits}">\n${[
            history.profile && `stack: ${history.profile}`,
            history.findings && `already found: ${history.findings}`,
            history.deadEnds && `do not retry: ${history.deadEnds}`,
          ]
            .filter(Boolean)
            .join('\n')}\n</target-history>`,
        );
      }
    }
  }
  return parts.join('\n');
}

async function runTurn(
  session: AgentSession,
  tui: BorerTui,
  line: string,
  log: EventLog,
): Promise<void> {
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
          new URL('../bin/borer', import.meta.url).pathname,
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
  console.log(`borer — autonomous security testing agent

usage:
  borer                              interactive chat
  borer run "task"                   work autonomously and exit
  borer run "task" --resume          pick up the newest session here
  borer hunt --targets targets.txt   unattended queue, one run per line

in chat:
  /resume   list, resume, archive or delete past sessions
  /usage    context used      /help   this      /quit   leave

  You say what you want in prose; the model decides which hosts that implies.
  Every request that leaves the box is recorded in http.jsonl.
`);
}


export type { ProviderProfile };
