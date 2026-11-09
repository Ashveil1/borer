import { mkdirSync, readFileSync, writeFileSync, existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

export interface ArtifactRef {
  id: string;
  kind: string;
  label: string;
  bytes: number;
  lines: number;
  preview: string;
  path: string;
}

export interface ArtifactStoreOptions {
  dir: string;
  /** bytes of content echoed inline to the model; the rest lives on disk */
  previewBytes?: number;
}

/**
 * Every oversized tool result is written here and referenced by id.
 * Nothing is ever truncated away permanently: the model can page it back in
 * through the `recall` tool using byte ranges or grep.
 */
export class ArtifactStore {
  readonly dir: string;
  private readonly previewBytes: number;
  private readonly index = new Map<string, ArtifactRef>();

  constructor(opts: ArtifactStoreOptions) {
    this.dir = join(opts.dir, 'artifacts');
    this.previewBytes = opts.previewBytes ?? 1024;
    mkdirSync(this.dir, { recursive: true });
  }

  put(content: string | Buffer, kind: string, label: string): ArtifactRef {
    const buf = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
    const id = createHash('sha256').update(buf).digest('hex').slice(0, 16);
    const existing = this.index.get(id);
    if (existing) return existing;

    const path = join(this.dir, id);
    if (!existsSync(path)) writeFileSync(path, buf);
    const text = buf.toString('utf8');
    const ref: ArtifactRef = {
      id,
      kind,
      label,
      bytes: buf.length,
      lines: text.length === 0 ? 0 : text.split('\n').length,
      preview: text.slice(0, this.previewBytes),
      path,
    };
    this.index.set(id, ref);
    return ref;
  }

  /** register an artifact that was written by another process (e.g. ffuf style output) */
  putFile(path: string, kind: string, label: string): ArtifactRef {
    const content = readFileSync(path);
    return this.put(content, kind, label);
  }

  get(id: string): ArtifactRef | undefined {
    const direct = this.index.get(id);
    if (direct) return direct;
    // fall back to scanning the dir so artifacts survive a restart
    const path = join(this.dir, id);
    if (!existsSync(path)) return undefined;
    const size = statSync(path).size;
    const text = readFileSync(path, 'utf8');
    const ref: ArtifactRef = {
      id,
      kind: 'unknown',
      label: id,
      bytes: size,
      lines: text.split('\n').length,
      preview: text.slice(0, this.previewBytes),
      path,
    };
    this.index.set(id, ref);
    return ref;
  }

  read(id: string): string | undefined {
    const ref = this.get(id);
    return ref ? readFileSync(ref.path, 'utf8') : undefined;
  }

  slice(id: string, offsetBytes: number, lengthBytes: number): string | undefined {
    const ref = this.get(id);
    if (!ref) return undefined;
    const buf = readFileSync(ref.path);
    return buf.subarray(offsetBytes, offsetBytes + lengthBytes).toString('utf8');
  }

  grep(id: string, pattern: string, opts: { context?: number; ignoreCase?: boolean; max?: number } = {}) {
    const text = this.read(id);
    if (text === undefined) return undefined;
    const flags = opts.ignoreCase === false ? 'g' : 'gi';
    let re: RegExp;
    try {
      re = new RegExp(pattern, flags);
    } catch (err) {
      throw new Error(`invalid pattern: ${(err as Error).message}`);
    }
    const lines = text.split('\n');
    const ctx = opts.context ?? 0;
    const max = opts.max ?? 200;
    const hits: string[] = [];
    for (let i = 0; i < lines.length && hits.length < max; i++) {
      re.lastIndex = 0;
      if (!re.test(lines[i]!)) continue;
      const from = Math.max(0, i - ctx);
      const to = Math.min(lines.length - 1, i + ctx);
      hits.push(`${from + 1}-${to + 1}: ${lines.slice(from, to + 1).join('\n')}`);
    }
    return hits;
  }

  list(): ArtifactRef[] {
    return [...this.index.values()];
  }

  all(): ArtifactRef[] {
    return this.list();
  }
}

/** descriptor handed to the model instead of a huge blob */
export function describeArtifact(ref: ArtifactRef, totalOverflow: boolean): string {
  return [
    `[artifact ${ref.id}] ${ref.kind} "${ref.label}" ${ref.bytes} bytes / ${ref.lines} lines`,
    totalOverflow ? '(full content stored on disk — use `recall` to page it)' : '',
    '--- preview ---',
    ref.preview,
  ]
    .filter(Boolean)
    .join('\n');
}
