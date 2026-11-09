import { spawn } from 'node:child_process';
import { createWriteStream, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { JobRegistry, Tool } from './registry.js';
import type { Store } from '../store/db.js';
import type { EventLog } from '../log/events.js';

interface LiveJob {
  id: string;
  pid: number;
  logPath: string;
  exitCode: number | null;
  child: ReturnType<typeof spawn>;
}

/** long-running work (a fuzzing loop, a slow script) must not block the agent turn */
export class BackgroundJobs implements JobRegistry {
  private readonly live = new Map<string, LiveJob>();

  constructor(
    private readonly runDir: string,
    private readonly store: Store,
    private readonly log: EventLog,
    private readonly workdir: string,
  ) {
    mkdirSync(join(runDir, 'jobs'), { recursive: true });
  }

  async start(name: string, command: string): Promise<{ id: string; pid: number; log: string }> {
    const id = `${name.replace(/[^a-z0-9]+/gi, '-').slice(0, 24)}-${randomUUID().slice(0, 6)}`;
    const logPath = join(this.runDir, 'jobs', `${id}.log`);
    const stream = createWriteStream(logPath, { flags: 'a' });
    const child = spawn('bash', ['-lc', command], {
      cwd: this.workdir,
      detached: true,
      env: { ...process.env, TERM: 'dumb' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout?.pipe(stream);
    child.stderr?.pipe(stream);
    child.unref();

    const job: LiveJob = { id, pid: child.pid ?? -1, logPath, exitCode: null, child };
    this.live.set(id, job);
    child.on('close', (code) => {
      job.exitCode = code;
      this.store.db
        .prepare('UPDATE jobs SET ended = ?, exit_code = ?, status = ? WHERE id = ?')
        .run(new Date().toISOString(), code ?? -1, code === 0 ? 'done' : 'failed', id);
      this.log.append('tool.result', { job: id, exitCode: code });
    });

    this.store.db
      .prepare('INSERT INTO jobs(id, command, pid, log, started, status) VALUES(?,?,?,?,?,?)')
      .run(id, command, job.pid, logPath, new Date().toISOString(), 'running');
    this.log.append('tool.call', { job: id, command: command.slice(0, 400) });
    return { id, pid: job.pid, log: logPath };
  }

  tail(id: string, lines: number): string {
    const path = this.logPath(id);
    if (!path || !existsSync(path)) return `error: no log for job ${id}`;
    const content = readFileSync(path, 'utf8');
    const all = content.split('\n');
    return all.slice(-Math.max(1, lines)).join('\n') || '(no output yet)';
  }

  poll(id: string): { status: string; exitCode: number | null } {
    const live = this.live.get(id);
    if (live) {
      return { status: live.exitCode === null ? 'running' : live.exitCode === 0 ? 'done' : 'failed', exitCode: live.exitCode };
    }
    const row = this.store.db.prepare('SELECT status, exit_code FROM jobs WHERE id = ?').get(id) as
      | { status: string; exit_code: number | null }
      | undefined;
    return row ? { status: row.status, exitCode: row.exit_code } : { status: 'unknown', exitCode: null };
  }

  kill(id: string): void {
    const live = this.live.get(id);
    if (!live) return;
    try {
      process.kill(-live.pid, 'SIGKILL');
    } catch {
      live.child.kill('SIGKILL');
    }
    this.store.db.prepare('UPDATE jobs SET status = ?, ended = ? WHERE id = ?').run('killed', new Date().toISOString(), id);
  }

  list(): Array<{ id: string; command: string; status: string; started: string }> {
    return this.store.db
      .prepare('SELECT id, command, status, started FROM jobs ORDER BY started DESC LIMIT 50')
      .all() as unknown as Array<{ id: string; command: string; status: string; started: string }>;
  }

  private logPath(id: string): string | undefined {
    const live = this.live.get(id);
    if (live) return live.logPath;
    const row = this.store.db.prepare('SELECT log FROM jobs WHERE id = ?').get(id) as { log: string } | undefined;
    return row?.log;
  }
}

export const jobTool: Tool = {
  name: 'job',
  description:
    'Run something in the background and keep the turn moving. start a long script or loop, then tail its log, poll it, or kill it. Output goes to a log file you can also read with read/recall.',
  parameters: {
    type: 'object',
    properties: {
      action: { type: 'string', description: 'start | tail | poll | kill | list' },
      command: { type: 'string' },
      name: { type: 'string', description: 'short label for the job' },
      id: { type: 'string' },
      lines: { type: 'number', description: 'lines for tail (default 80)' },
    },
    required: ['action'],
  },
  async run(args, ctx) {
    const jobs = ctx.jobs;
    if (!jobs) return { content: 'error: background jobs are not enabled in this session', isError: true };
    const action = String(args.action);
    if (action === 'start') {
      const command = String(args.command ?? '');
      if (!command) return { content: 'error: command is required', isError: true };
      const job = await jobs.start(String(args.name ?? 'job'), command);
      return { content: `started ${job.id} pid=${job.pid} log=${job.log}` };
    }
    if (action === 'list') {
      const rows = jobs.list();
      return { content: rows.length ? rows.map((j) => `${j.id}  ${j.status.padEnd(8)} ${j.command.slice(0, 120)}`).join('\n') : 'no jobs' };
    }
    const id = String(args.id ?? '');
    if (!id) return { content: 'error: id is required', isError: true };
    if (action === 'tail') return { content: jobs.tail(id, Number(args.lines ?? 80)) };
    if (action === 'poll') {
      const state = jobs.poll(id);
      return { content: `${id}: ${state.status}${state.exitCode !== null ? ` exit=${state.exitCode}` : ''}` };
    }
    if (action === 'kill') {
      jobs.kill(id);
      return { content: `killed ${id}` };
    }
    return { content: `unknown action: ${action}`, isError: true };
  },
};
