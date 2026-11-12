import { readFileSync, writeFileSync, statSync, readdirSync, existsSync, mkdirSync, renameSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import type { Tool } from './registry.js';
import { spill } from './registry.js';

function resolvePath(ctx: { workdir: string }, p: string): string {
  if (isAbsolute(p)) return p;
  return resolve(ctx.workdir, p);
}

function insideWorkdir(ctx: { workdir: string }, p: string): boolean {
  const rel = relative(ctx.workdir, p);
  return !rel.startsWith('..') && !isAbsolute(rel);
}

const MAX_READ_BYTES = 2 * 1024 * 1024;

export const readTool: Tool = {
  name: 'read',
  description:
    'Read a file with line numbers. Use offset/limit for big files; huge outputs are stored as an artifact you can page with recall.',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'file path (absolute, or relative to the workdir)' },
      offset: { type: 'number', description: '1-based first line (default 1)' },
      limit: { type: 'number', description: 'max lines to return (default 2000)' },
    },
    required: ['path'],
  },
  async run(args, ctx) {
    const path = resolvePath(ctx, String(args.path));
    if (!existsSync(path)) return { content: `error: no such file: ${path}`, isError: true };
    const st = statSync(path);
    if (st.isDirectory()) return { content: `error: ${path} is a directory; use ls`, isError: true };
    if (st.size > MAX_READ_BYTES) {
      return { content: `error: ${path} is ${st.size} bytes; use recall or a smaller slice`, isError: true };
    }
    const text = readFileSync(path, 'utf8');
    const lines = text.split('\n');
    const offset = Math.max(1, Number(args.offset ?? 1));
    const limit = Math.max(1, Number(args.limit ?? 2000));
    const slice = lines.slice(offset - 1, offset - 1 + limit);
    const body = slice.map((line, i) => `${offset + i}\t${line}`).join('\n');
    const note =
      offset + limit - 1 < lines.length
        ? `\n\n[truncated view: ${lines.length} lines total, showing ${offset}-${offset + slice.length - 1}]`
        : '';
    return { content: spill(ctx, body + note, 'file', path).content };
  },
};

export const writeTool: Tool = {
  name: 'write',
  description: 'Create or overwrite a file with the given content. Creates parent directories.',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string' },
      content: { type: 'string' },
    },
    required: ['path', 'content'],
  },
  async run(args, ctx) {
    const path = resolvePath(ctx, String(args.path));
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, String(args.content ?? ''), 'utf8');
    const st = statSync(path);
    return { content: `wrote ${path} (${st.size} bytes)` };
  },
};

export const editTool: Tool = {
  name: 'edit',
  description:
    'Replace exact text in a file. old_text must appear exactly once unless all=true. Returns a short diff.',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string' },
      old_text: { type: 'string' },
      new_text: { type: 'string' },
      all: { type: 'boolean', description: 'replace every occurrence (default false)' },
    },
    required: ['path', 'old_text', 'new_text'],
  },
  async run(args, ctx) {
    const path = resolvePath(ctx, String(args.path));
    if (!existsSync(path)) return { content: `error: no such file: ${path}`, isError: true };
    const before = readFileSync(path, 'utf8');
    const oldText = String(args.old_text);
    const newText = String(args.new_text);
    const occurrences = countOccurrences(before, oldText);
    if (occurrences === 0) return { content: 'error: old_text not found', isError: true };
    if (occurrences > 1 && args.all !== true) {
      return {
        content: `error: old_text appears ${occurrences} times; add more context or pass all=true`,
        isError: true,
      };
    }
    const after = args.all === true ? before.split(oldText).join(newText) : before.replace(oldText, newText);
    const tmp = `${path}.borer.tmp`;
    writeFileSync(tmp, after, 'utf8');
    renameSync(tmp, path);
    return { content: `edited ${path}\n${miniDiff(before, after)}` };
  },
};

export const lsTool: Tool = {
  name: 'ls',
  description: 'List a directory. Set deep=true for a recursive tree (depth 2).',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'default: the workdir' },
      all: { type: 'boolean', description: 'include dotfiles' },
      deep: { type: 'boolean' },
    },
  },
  async run(args, ctx) {
    const path = resolvePath(ctx, String(args.path ?? '.'));
    if (!existsSync(path)) return { content: `error: no such directory: ${path}`, isError: true };
    const out: string[] = [];
    walk(path, out, '', args.all === true, args.deep === true ? 2 : 0, 400);
    const rel = relative(ctx.workdir, path) || '.';
    const listed = out.length > 0 ? out.join('\n') : '(empty)';
    return { content: spill(ctx, `${rel}/\n${listed}`, 'listing', rel).content };
  },
};

export const globTool: Tool = {
  name: 'glob',
  description: 'Find files by glob pattern (e.g. "**/*.ts"), newest first.',
  parameters: {
    type: 'object',
    properties: {
      pattern: { type: 'string' },
      path: { type: 'string', description: 'root to search from (default: workdir)' },
      limit: { type: 'number', description: 'default 200' },
    },
    required: ['pattern'],
  },
  async run(args, ctx) {
    const root = resolvePath(ctx, String(args.path ?? '.'));
    const re = globToRegExp(String(args.pattern));
    const limit = Number(args.limit ?? 200);
    const files: Array<{ path: string; mtime: number }> = [];
    const stack = [root];
    while (stack.length > 0 && files.length < limit * 20) {
      const dir = stack.pop()!;
      let entries;
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === 'runs') continue;
        const full = join(dir, entry.name);
        if (entry.isDirectory()) stack.push(full);
        else if (entry.isFile()) {
          const rel = relative(root, full);
          if (re.test(rel)) {
            try {
              files.push({ path: full, mtime: statSync(full).mtimeMs });
            } catch {
              /* ignore */
            }
          }
        }
      }
    }
    files.sort((a, b) => b.mtime - a.mtime);
    const list = files.slice(0, limit).map((f) => f.path);
    return { content: list.length ? list.join('\n') : `no files matched ${args.pattern}` };
  },
};

export const grepTool: Tool = {
  name: 'grep',
  description: 'Search file contents with a regular expression. Returns file:line matches.',
  parameters: {
    type: 'object',
    properties: {
      pattern: { type: 'string', description: 'javascript regular expression' },
      path: { type: 'string', description: 'file or directory (default: workdir)' },
      glob: { type: 'string', description: 'only search files matching this glob, e.g. "*.ts"' },
      ignore_case: { type: 'boolean' },
      context: { type: 'number', description: 'lines of context (default 0)' },
      limit: { type: 'number', description: 'default 200' },
    },
    required: ['pattern'],
  },
  async run(args, ctx) {
    const target = resolvePath(ctx, String(args.path ?? '.'));
    const flags = args.ignore_case ? 'gi' : 'g';
    let re: RegExp;
    try {
      re = new RegExp(String(args.pattern), flags);
    } catch (err) {
      return { content: `error: invalid regex: ${(err as Error).message}`, isError: true };
    }
    const fileGlob = args.glob ? globToRegExp(String(args.glob)) : null;
    const limit = Number(args.limit ?? 200);
    const contextLines = Number(args.context ?? 0);
    const hits: string[] = [];

    const scan = (file: string) => {
      if (hits.length >= limit) return;
      let text: string;
      try {
        if (statSync(file).size > 2 * 1024 * 1024) return;
        text = readFileSync(file, 'utf8');
      } catch {
        return;
      }
      if (text.includes('\u0000')) return;
      const lines = text.split('\n');
      for (let i = 0; i < lines.length && hits.length < limit; i++) {
        re.lastIndex = 0;
        if (!re.test(lines[i]!)) continue;
        const from = Math.max(0, i - contextLines);
        const to = Math.min(lines.length - 1, i + contextLines);
        for (let j = from; j <= to; j++) {
          hits.push(`${file}:${j + 1}:${j === i ? '*' : ' '} ${lines[j]!.slice(0, 500)}`);
        }
      }
    };

    const st = statSync(target);
    if (st.isFile()) scan(target);
    else {
      const stack = [target];
      while (stack.length > 0 && hits.length < limit) {
        const dir = stack.pop()!;
        let entries;
        try {
          entries = readdirSync(dir, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const entry of entries) {
          if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === 'runs') continue;
          const full = join(dir, entry.name);
          if (entry.isDirectory()) stack.push(full);
          else if (entry.isFile() && (!fileGlob || fileGlob.test(entry.name))) scan(full);
        }
      }
    }
    if (hits.length === 0) return { content: `no matches for /${args.pattern}/ in ${target}` };
    return { content: spill(ctx, hits.join('\n'), 'grep', String(args.pattern)).content };
  },
};

function countOccurrences(haystack: string, needle: string): number {
  if (needle.length === 0) return 0;
  let count = 0;
  let idx = haystack.indexOf(needle);
  while (idx !== -1) {
    count++;
    idx = haystack.indexOf(needle, idx + needle.length);
  }
  return count;
}

function miniDiff(before: string, after: string): string {
  const a = before.split('\n');
  const b = after.split('\n');
  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (
    suffix < a.length - prefix &&
    suffix < b.length - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix++;
  }
  const removed = a.slice(prefix, a.length - suffix);
  const added = b.slice(prefix, b.length - suffix);
  return [
    `@@ line ${prefix + 1}`,
    ...removed.slice(0, 40).map((l) => `- ${l.slice(0, 300)}`),
    ...added.slice(0, 40).map((l) => `+ ${l.slice(0, 300)}`),
    removed.length > 40 || added.length > 40 ? `(${removed.length} removed / ${added.length} added lines)` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

function walk(dir: string, out: string[], prefix: string, all: boolean, depth: number, cap: number): void {
  if (out.length >= cap) return;
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!all && entry.name.startsWith('.')) continue;
    if (entry.name === 'node_modules') continue;
    const label = `${prefix}${entry.name}${entry.isDirectory() ? '/' : ''}`;
    out.push(label);
    if (entry.isDirectory() && depth > 0) {
      walk(join(dir, entry.name), out, `${prefix}${entry.name}/`, all, depth - 1, cap);
    }
    if (out.length >= cap) return;
  }
}

export function globToRegExp(pattern: string): RegExp {
  let out = '^';
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i]!;
    if (c === '*') {
      if (pattern[i + 1] === '*') {
        out += '.*';
        i++;
        if (pattern[i + 1] === '/') i++;
      } else out += '[^/]*';
    } else if (c === '?') out += '[^/]';
    else if ('.+^$()[]{}|\\'.includes(c)) out += '\\' + c;
    else out += c;
  }
  return new RegExp(out + '$');
}

export const fsTools = [readTool, writeTool, editTool, lsTool, globTool, grepTool];
export { insideWorkdir, resolvePath };
