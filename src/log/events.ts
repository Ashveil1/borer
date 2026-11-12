import { appendFileSync, mkdirSync, createWriteStream, type WriteStream } from 'node:fs';
import { join } from 'node:path';

export type EventKind =
  | 'run.start'
  | 'run.end'
  | 'turn.start'
  | 'message'
  | 'tool.call'
  | 'tool.result'
  | 'tool.denied'
  | 'http.request'
  | 'http.response'
  | 'artifact'
  | 'note.put'
  | 'note.update'
  | 'compaction'
  | 'provider.error'
  | 'provider.retry'
  | 'usage'
  | 'target.named'
  | 'refusal'
  | 'memory.write'
  | 'session.snapshot'
  | 'notify'
  | 'nudge';

export interface EventRecord {
  seq: number;
  ts: string;
  kind: EventKind;
  data: Record<string, unknown>;
}

/** Append-only, fsync-friendly event log for one run. */
export class EventLog {
  readonly dir: string;
  readonly path: string;
  readonly httpPath: string;
  private seq = 0;
  private stream: WriteStream;
  private httpStream: WriteStream;

  constructor(dir: string) {
    this.dir = dir;
    mkdirSync(dir, { recursive: true });
    this.path = join(dir, 'events.jsonl');
    this.httpPath = join(dir, 'http.jsonl');
    this.stream = createWriteStream(this.path, { flags: 'a' });
    this.httpStream = createWriteStream(this.httpPath, { flags: 'a' });
  }

  append(kind: EventKind, data: Record<string, unknown>): EventRecord {
    const record: EventRecord = { seq: ++this.seq, ts: new Date().toISOString(), kind, data };
    this.stream.write(JSON.stringify(record) + '\n');
    if (kind === 'tool.denied' && (data.tool === 'http' || data.tool === 'net')) this.http.denied++;
    return record;
  }

  /** live request counters for the TUI status bar */
  readonly http = { allowed: 0, denied: 0 };

  /** raw network traffic, kept separate so it can be reviewed or purged independently */
  appendHttp(data: Record<string, unknown>): void {
    this.httpStream.write(JSON.stringify({ ts: new Date().toISOString(), ...data }) + '\n');
    this.http.allowed++;
  }

  artifactMeta(id: string, meta: Record<string, unknown>): void {
    mkdirSync(join(this.dir, 'artifacts'), { recursive: true });
    appendFileSync(
      join(this.dir, 'artifacts', 'index.jsonl'),
      JSON.stringify({ id, ts: new Date().toISOString(), ...meta }) + '\n',
    );
  }

  close(): Promise<void> {
    return new Promise((done) => {
      let open = 2;
      const fin = () => {
        if (--open === 0) done();
      };
      this.stream.end(fin);
      this.httpStream.end(fin);
    });
  }
}

export function newRunId(): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const rand = Math.random().toString(36).slice(2, 8);
  return `${stamp}-${rand}`;
}
