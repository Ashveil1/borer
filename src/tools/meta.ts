import type { Tool } from './registry.js';
import { spill } from './registry.js';
import type { NoteKind } from '../store/db.js';

export const notesTool: Tool = {
  name: 'notes',
  description:
    'Your persistent structured knowledge base. Entries survive context compaction, are full-text searchable, and can link to each other. Record assets, endpoints, parameters, hypotheses, findings, credentials found, blocked paths and facts here as you go, so you never have to rediscover them.',
  parameters: {
    type: 'object',
    properties: {
      action: { type: 'string', description: 'put | get | query | delete | digest' },
      kind: {
        type: 'string',
        description: 'asset | endpoint | param | hypothesis | finding | credential | blocked | fact | todo',
      },
      key: { type: 'string', description: 'short unique identifier within the kind, e.g. "api.example.com/users?id"' },
      body: { type: 'string', description: 'markdown body; for put this replaces the previous body' },
      tags: { type: 'array', items: { type: 'string' } },
      links: { type: 'array', items: { type: 'number' }, description: 'note ids this entry relates to' },
      id: { type: 'number', description: 'note id for get/delete' },
      text: { type: 'string', description: 'full-text query for action=query' },
      limit: { type: 'number' },
    },
    required: ['action'],
  },
  async run(args, ctx) {
    const action = String(args.action ?? 'query');
    if (action === 'put') {
      const note = ctx.store.putNote({
        kind: String(args.kind ?? 'fact') as NoteKind,
        key: String(args.key ?? ''),
        body: String(args.body ?? ''),
        tags: (args.tags as string[] | undefined) ?? [],
        links: (args.links as number[] | undefined) ?? [],
      });
      ctx.log.append('note.put', { id: note.id, kind: note.kind, key: note.key });
      ctx.log.append('note.update', { id: note.id, bytes: note.body.length });
      return { content: `note #${note.id} saved (${note.kind}: ${note.key}, ${note.body.length} bytes)` };
    }
    if (action === 'get') {
      const note = ctx.store.getNote(Number(args.id));
      if (!note) return { content: `error: no note #${args.id}`, isError: true };
      return {
        content: `#${note.id} [${note.kind}] ${note.key}\nupdated ${note.updated}\ntags ${note.tags.join(',') || '-'} links ${note.links.join(',') || '-'}\n\n${note.body}`,
      };
    }
    if (action === 'delete') {
      const ok = ctx.store.deleteNote(Number(args.id));
      return { content: ok ? `deleted note #${args.id}` : `error: no note #${args.id}`, isError: !ok };
    }
    if (action === 'digest') return { content: ctx.store.digest() };

    const notes = ctx.store.queryNotes({
      kind: args.kind ? (String(args.kind) as NoteKind) : undefined,
      text: args.text ? String(args.text) : undefined,
      limit: Number(args.limit ?? 50),
    });
    if (notes.length === 0) return { content: 'no notes matched' };
    const rendered = notes
      .map((n) => `#${n.id} [${n.kind}] ${n.key} (${n.body.length}b, ${n.updated.slice(0, 19)})\n${n.body.slice(0, 400)}`)
      .join('\n\n');
    return { content: spill(ctx, rendered, 'notes', String(args.text ?? args.kind ?? 'query')).content };
  },
};

export const recallTool: Tool = {
  name: 'recall',
  description:
    'Page back any artifact (a tool result, file, http body…) that was too large for the context. Actions: list, read, head, tail, slice (byte range), grep. Nothing is ever lost.',
  parameters: {
    type: 'object',
    properties: {
      action: { type: 'string', description: 'list | read | head | tail | slice | grep' },
      id: { type: 'string', description: 'artifact id' },
      pattern: { type: 'string', description: 'regex for action=grep' },
      context: { type: 'number', description: 'lines of context for grep' },
      offset: { type: 'number', description: 'byte offset for slice' },
      length: { type: 'number', description: 'bytes for slice, lines for head/tail (default 2000 bytes / 200 lines)' },
      limit: { type: 'number', description: 'max hits or entries' },
    },
    required: ['action'],
  },
  async run(args, ctx) {
    const action = String(args.action ?? 'list');
    if (action === 'list') {
      const limit = Number(args.limit ?? 50);
      const refs = ctx.artifacts.list().slice(-limit);
      if (refs.length === 0) return { content: 'no artifacts yet' };
      return {
        content: refs
          .map((r) => `${r.id}  ${String(r.bytes).padStart(8)}b  ${r.kind.padEnd(10)} ${r.label}`)
          .join('\n'),
      };
    }
    const id = String(args.id ?? '');
    if (!id) return { content: 'error: id is required', isError: true };
    const ref = ctx.artifacts.get(id);
    if (!ref) return { content: `error: unknown artifact ${id}`, isError: true };

    if (action === 'grep') {
      const hits = ctx.artifacts.grep(id, String(args.pattern ?? ''), {
        context: Number(args.context ?? 0),
        max: Number(args.limit ?? 200),
      });
      if (!hits) return { content: `error: cannot read ${id}`, isError: true };
      if (hits.length === 0) return { content: `no matches for ${args.pattern} in ${id}` };
      return { content: spill(ctx, hits.join('\n\n'), 'recall', id).content };
    }
    if (action === 'slice') {
      const text = ctx.artifacts.slice(id, Number(args.offset ?? 0), Number(args.length ?? 2000));
      return { content: text ?? `error: cannot read ${id}`, isError: text === undefined };
    }
    const text = ctx.artifacts.read(id);
    if (text === undefined) return { content: `error: cannot read ${id}`, isError: true };
    if (action === 'read') return { content: spill(ctx, text, 'recall', id).content };
    const lines = text.split('\n');
    const n = Number(args.length ?? 200);
    const view = action === 'tail' ? lines.slice(-n) : lines.slice(0, n);
    return { content: spill(ctx, view.join('\n'), 'recall', id).content };
  },
};

export const todoTool: Tool = {
  name: 'todo',
  description: 'Manage a task list that survives compaction (add / list / toggle / clear).',
  parameters: {
    type: 'object',
    properties: {
      action: { type: 'string', description: 'add | list | toggle | clear' },
      text: { type: 'string' },
      id: { type: 'number' },
    },
    required: ['action'],
  },
  async run(args, ctx) {
    const action = String(args.action ?? 'list');
    const state = readTodoState(ctx);
    if (action === 'add') {
      state.push({ text: String(args.text ?? ''), done: false });
    } else if (action === 'toggle') {
      const item = state[Number(args.id) - 1];
      if (item) item.done = !item.done;
    } else if (action === 'clear') {
      state.length = 0;
    }
    const body = state
      .map((item, i) => `${i + 1}. [${item.done ? 'x' : ' '}] ${item.text}`)
      .join('\n');
    ctx.store.putNote({ kind: 'todo', key: 'current', body: body || '(empty)' });
    return { content: body || '(empty)' };
  },
};

function readTodoState(ctx: { store: import('../store/db.js').Store }): Array<{ text: string; done: boolean }> {
  const note = ctx.store.queryNotes({ kind: 'todo', limit: 1 })[0];
  if (!note || !note.body.trim()) return [];
  const out: Array<{ text: string; done: boolean }> = [];
  for (const line of note.body.split('\n')) {
    const m = /^\d+\.\s*\[( |x)\]\s*(.*)$/.exec(line.trim());
    if (m) out.push({ text: m[2]!, done: m[1] === 'x' });
  }
  return out;
}

export const scopeTool: Tool = {
  name: 'scope',
  description:
    'Read-only view of the authorisation you are working under: allowed scope, aggression level, requests used, hosts that were soft-stopped, and why requests were denied.',
  parameters: {
    type: 'object',
    properties: {
      action: { type: 'string', description: 'status | denied' },
    },
    required: ['action'],
  },
  async run(args, ctx) {
    const gate = ctx.gate;
    if (String(args.action) === 'denied') {
      const hosts = [...gate.deniedHosts];
      return { content: hosts.length ? `soft-stopped hosts:\n${hosts.join('\n')}` : 'no soft-stopped hosts' };
    }
    const scope = gate.scope;
    return {
      content: [
        gate.noScope
          ? 'mode: NO SCOPE (operator confirmed) — everything is reachable'
          : `mode: scoped (${gate.scope ? 'scope file loaded' : 'none'})`,
        `aggression default: ${gate.defaultAggression}`,
        `requests made: ${gate.requestsMade}`,
        scope?.include?.hosts?.length ? `include hosts: ${scope.include.hosts.join(', ')}` : '',
        scope?.include?.cidrs?.length ? `include cidrs: ${scope.include.cidrs.join(', ')}` : '',
        scope?.exclude?.hosts?.length ? `exclude hosts: ${scope.exclude.hosts.join(', ')}` : '',
        scope?.limits ? `limits: ${JSON.stringify(scope.limits)}` : '',
      ]
        .filter(Boolean)
        .join('\n'),
    };
  },
};

export const finishTool: Tool = {
  name: 'finish',
  description:
    'End this run. Call it when the objective is complete, when you have exhausted what your tools and the scope allow, or when you decide the target cannot be broken with the current approach. The summary is what the operator reads.',
  parameters: {
    type: 'object',
    properties: {
      summary: { type: 'string', description: 'markdown summary of what you did, found, and what you would do next' },
      outcome: { type: 'string', description: 'found | exhausted | blocked | give_up' },
    },
    required: ['summary'],
  },
  async run(args, ctx) {
    const summary = String(args.summary ?? '');
    ctx.log.append('run.end', { outcome: String(args.outcome ?? 'exhausted'), summary });
    ctx.finish?.(summary, String(args.outcome ?? 'exhausted'));
    return { content: `run finished (${args.outcome ?? 'exhausted'})` };
  },
};

export const metaTools = [notesTool, recallTool, todoTool, scopeTool, finishTool];
