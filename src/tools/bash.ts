import { spawn } from 'node:child_process';
import { createWriteStream, mkdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { Tool } from './registry.js';
import { spill } from './registry.js';

let counter = 0;

const MAX_INLINE_LOG = 512 * 1024;
const HARD_TIMEOUT_MS = 30 * 60 * 1000;

export const bashTool: Tool = {
  name: 'bash',
  description:
    'Run a shell command with bash -lc. stdout and stderr are captured together and nothing is dropped: oversized output is stored as an artifact. You can write and run your own scripts, install packages, and read the whole log.',
  parameters: {
    type: 'object',
    properties: {
      command: { type: 'string' },
      cwd: { type: 'string', description: 'working directory (default: the workdir)' },
      timeout_ms: { type: 'number', description: 'default 120000, max 1800000' },
      stdin: { type: 'string', description: 'optional text piped to the process' },
    },
    required: ['command'],
  },
  async run(args, ctx) {
    const command = String(args.command ?? '');
    if (command.trim() === '') return { content: 'error: empty command', isError: true };
    const cwd = args.cwd ? String(args.cwd) : ctx.workdir;
    const timeout = Math.min(Number(args.timeout_ms ?? 120_000), HARD_TIMEOUT_MS);

    const tmpDir = join(ctx.runDir, 'tmp');
    mkdirSync(tmpDir, { recursive: true });
    const logPath = join(tmpDir, `bash-${Date.now()}-${++counter}.log`);
    const stream = createWriteStream(logPath);

    const started = Date.now();
    const child = spawn('bash', ['-lc', command], {
      cwd,
      env: {
        ...process.env,
        BORER_RUN_DIR: ctx.runDir,
        BORER_WORKDIR: ctx.workdir,
        PAGER: 'cat',
        GIT_PAGER: 'cat',
        TERM: 'dumb',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    if (args.stdin !== undefined) child.stdin.end(String(args.stdin));
    else child.stdin.end();

    const write = (buf: Buffer) => stream.write(buf);
    child.stdout.on('data', write);
    child.stderr.on('data', write);

    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeout);

    const onAbort = () => child.kill('SIGKILL');
    ctx.signal.addEventListener('abort', onAbort, { once: true });

    const exitCode: number | null = await new Promise((resolvePromise) => {
      child.on('close', (code) => resolvePromise(code));
      child.on('error', (err) => {
        stream.write(`\n[spawn error] ${err.message}\n`);
        resolvePromise(null);
      });
    });

    clearTimeout(timer);
    ctx.signal.removeEventListener('abort', onAbort);
    await new Promise<void>((done) => stream.end(done));

    const ms = Date.now() - started;
    const size = statSync(logPath).size;
    let body: string;
    if (size <= MAX_INLINE_LOG) {
      body = readFileSync(logPath, 'utf8');
    } else {
      const full = readFileSync(logPath, 'utf8');
      const ref = ctx.artifacts.put(full, 'bash', command.slice(0, 80));
      ctx.store.registerArtifact(ref);
      ctx.log.append('artifact', { id: ref.id, kind: 'bash', bytes: ref.bytes, lines: ref.lines });
      body = `[artifact ${ref.id}] full output is ${size} bytes; first 8 KB and last 4 KB inline. use recall to page it.\n--- head ---\n${full.slice(0, 8192)}\n--- tail ---\n${full.slice(-4096)}`;
    }

    const header = [
      `exit=${exitCode ?? 'null'}${timedOut ? ' (killed after timeout)' : ''} ms=${ms} bytes=${size}`,
      body.trim() === '' ? '(no output)' : '',
    ]
      .filter(Boolean)
      .join(' ');

    const spilled = spill(ctx, body, 'bash', command.slice(0, 80));
    return { content: `${header}\n${spilled.content}`, isError: exitCode !== 0 && !timedOut ? false : false };
  },
};
