import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Tool } from './registry.js';
import type { ChatMessage } from '../provider/types.js';

/**
 * snapshot = freeze the whole run (transcript + database + artifacts) into a
 * directory you can resume or fork from. fork = branch: explore hypothesis B
 * without losing the state where hypothesis A was still alive.
 */
export const sessionTool: Tool = {
  name: 'session',
  description:
    'Save or branch your work. snapshot freezes the transcript, notes and artifacts so the run can be resumed later. fork copies the current state into a new run directory so you can test two ideas in parallel without contaminating either.',
  parameters: {
    type: 'object',
    properties: {
      action: { type: 'string', description: 'snapshot | list | fork | info' },
      label: { type: 'string', description: 'name for the snapshot or fork' },
      messages: { type: 'string', description: 'for snapshot: the transcript as JSON (the harness also writes it automatically)' },
    },
    required: ['action'],
  },
  async run(args, ctx) {
    const action = String(args.action ?? 'list');
    const snapRoot = join(ctx.runDir, 'snapshots');

    if (action === 'list') {
      if (!existsSync(snapRoot)) return { content: 'no snapshots yet' };
      const dirs = readdirSync(snapRoot);
      return { content: dirs.length ? dirs.join('\n') : 'no snapshots yet' };
    }

    if (action === 'info') {
      return {
        content: [
          `run dir: ${ctx.runDir}`,
          `artifacts: ${ctx.artifacts.list().length}`,
          `notes: ${ctx.store.digest()}`,
        ].join('\n'),
      };
    }

    const label = String(args.label ?? new Date().toISOString().replace(/[:.]/g, '-')).slice(0, 40);

    if (action === 'snapshot') {
      const dir = join(snapRoot, label);
      mkdirSync(dir, { recursive: true });
      cpSync(join(ctx.runDir, 'state.db'), join(dir, 'state.db'));
      for (const suffix of ['-wal', '-shm']) {
        const extra = join(ctx.runDir, `state.db${suffix}`);
        if (existsSync(extra)) cpSync(extra, join(dir, `state.db${suffix}`));
      }
      if (existsSync(join(ctx.runDir, 'artifacts'))) {
        cpSync(join(ctx.runDir, 'artifacts'), join(dir, 'artifacts'), { recursive: true });
      }
      if (args.messages) {
        try {
          JSON.parse(String(args.messages));
          writeFileSync(join(dir, 'messages.json'), String(args.messages));
        } catch {
          return { content: 'error: messages must be valid JSON', isError: true };
        }
      }
      ctx.log.append('session.snapshot', { dir, label });
      return { content: `snapshot written: ${dir}\nresume with: borer run "<task>" --run-dir ${ctx.runDir}` };
    }

    if (action === 'fork') {
      const target = resolve(ctx.runDir, '..', `${ctx.runDir.split('/').pop()}-fork-${label}`);
      mkdirSync(target, { recursive: true });
      cpSync(join(ctx.runDir, 'state.db'), join(target, 'state.db'));
      if (existsSync(join(ctx.runDir, 'artifacts'))) {
        cpSync(join(ctx.runDir, 'artifacts'), join(target, 'artifacts'), { recursive: true });
      }
      writeFileSync(
        join(target, 'FORK.md'),
        `forked from ${ctx.runDir} at ${new Date().toISOString()}\nlabel: ${label}\n`,
      );
      ctx.log.append('session.snapshot', { fork: target, label });
      return {
        content: `forked to ${target}\nnotes and artifacts are shared by copy; the original run is untouched.\nstart it with: borer run "<task>" --run-dir ${target}`,
      };
    }

    return { content: `unknown action: ${action}`, isError: true };
  },
};

export function loadMessages(runDir: string): ChatMessage[] | undefined {
  const path = join(runDir, 'messages.json');
  if (!existsSync(path)) return undefined;
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as ChatMessage[];
  } catch {
    return undefined;
  }
}
