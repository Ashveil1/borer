import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { mkdirSync } from 'node:fs';

export type NoteKind =
  | 'asset'
  | 'endpoint'
  | 'param'
  | 'hypothesis'
  | 'finding'
  | 'credential'
  | 'blocked'
  | 'fact'
  | 'todo';

export interface Note {
  id: number;
  kind: NoteKind;
  key: string;
  body: string;
  tags: string[];
  links: number[];
  created: string;
  updated: string;
}

export interface FindingRow {
  id: number;
  title: string;
  severity: string;
  cvss: number | null;
  asset: string;
  noteId: number | null;
  status: 'draft' | 'verified' | 'rejected';
  created: string;
}

/**
 * One SQLite file per run: notes the model authored, a full-text index over
 * artifacts and notes, findings, and background jobs. Everything survives
 * compaction because it never lived in the context window.
 */
export class Store {
  readonly db: DatabaseSync;
  private ftsAvailable = true;

  constructor(runDir: string) {
    mkdirSync(runDir, { recursive: true });
    this.db = new DatabaseSync(join(runDir, 'state.db'));
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      CREATE TABLE IF NOT EXISTS notes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        kind TEXT NOT NULL,
        key TEXT NOT NULL,
        body TEXT NOT NULL,
        tags TEXT NOT NULL DEFAULT '[]',
        links TEXT NOT NULL DEFAULT '[]',
        created TEXT NOT NULL,
        updated TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS notes_kind ON notes(kind);
      CREATE UNIQUE INDEX IF NOT EXISTS notes_unique ON notes(kind, key);
      CREATE TABLE IF NOT EXISTS artifacts (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        label TEXT NOT NULL,
        bytes INTEGER NOT NULL,
        lines INTEGER NOT NULL,
        path TEXT NOT NULL,
        created TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS findings (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        title TEXT NOT NULL,
        severity TEXT NOT NULL,
        cvss REAL,
        asset TEXT NOT NULL,
        note_id INTEGER,
        status TEXT NOT NULL DEFAULT 'draft',
        created TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS jobs (
        id TEXT PRIMARY KEY,
        command TEXT NOT NULL,
        pid INTEGER,
        log TEXT NOT NULL,
        started TEXT NOT NULL,
        ended TEXT,
        exit_code INTEGER,
        status TEXT NOT NULL
      );
    `);
    try {
      this.db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS notes_fts USING fts5(body, key, content='notes', content_rowid='id');
        CREATE VIRTUAL TABLE IF NOT EXISTS artifacts_fts USING fts5(content, id UNINDEXED);
      `);
    } catch {
      this.ftsAvailable = false;
    }
  }

  get hasFts(): boolean {
    return this.ftsAvailable;
  }

  // --- notes -------------------------------------------------------------

  putNote(input: {
    kind: NoteKind;
    key: string;
    body: string;
    tags?: string[];
    links?: number[];
  }): Note {
    const now = new Date().toISOString();
    const tags = JSON.stringify(input.tags ?? []);
    const links = JSON.stringify(input.links ?? []);
    const existing = this.db
      .prepare('SELECT id, created FROM notes WHERE kind = ? AND key = ?')
      .get(input.kind, input.key) as { id: number; created: string } | undefined;

    if (existing) {
      this.db
        .prepare('UPDATE notes SET body = ?, tags = ?, links = ?, updated = ? WHERE id = ?')
        .run(input.body, tags, links, now, existing.id);
      if (this.ftsAvailable) {
        this.db
          .prepare("INSERT INTO notes_fts(notes_fts, rowid, body, key) VALUES('delete', ?, ?, ?)")
          .run(existing.id, existing.created, input.key);
        this.db
          .prepare('INSERT INTO notes_fts(rowid, body, key) VALUES(?, ?, ?)')
          .run(existing.id, input.body, input.key);
      }
      return this.getNote(existing.id)!;
    }

    const res = this.db
      .prepare('INSERT INTO notes(kind, key, body, tags, links, created, updated) VALUES(?,?,?,?,?,?,?)')
      .run(input.kind, input.key, input.body, tags, links, now, now);
    const id = Number(res.lastInsertRowid);
    if (this.ftsAvailable) {
      this.db.prepare('INSERT INTO notes_fts(rowid, body, key) VALUES(?,?,?)').run(id, input.body, input.key);
    }
    return this.getNote(id)!;
  }

  getNote(id: number): Note | undefined {
    const row = this.db.prepare('SELECT * FROM notes WHERE id = ?').get(id) as Record<string, any> | undefined;
    return row ? rowToNote(row) : undefined;
  }

  queryNotes(opts: { kind?: NoteKind; text?: string; tag?: string; limit?: number } = {}): Note[] {
    const limit = opts.limit ?? 50;
    if (opts.text && this.ftsAvailable) {
      const rows = this.db
        .prepare(
          `SELECT n.* FROM notes n JOIN notes_fts f ON f.rowid = n.id
           WHERE notes_fts MATCH ? ${opts.kind ? 'AND n.kind = ?' : ''} ORDER BY rank LIMIT ?`,
        )
        .all(...(opts.kind ? [ftsQuery(opts.text), opts.kind, limit] : [ftsQuery(opts.text), limit])) as Record<
        string,
        any
      >[];
      return rows.map(rowToNote).filter((n) => !opts.tag || n.tags.includes(opts.tag));
    }
    const rows = this.db
      .prepare(
        `SELECT * FROM notes ${opts.kind ? 'WHERE kind = ?' : ''} ORDER BY updated DESC LIMIT ?`,
      )
      .all(...(opts.kind ? [opts.kind, limit] : [limit])) as Record<string, any>[];
    return rows.map(rowToNote).filter((n) => !opts.tag || n.tags.includes(opts.tag));
  }

  deleteNote(id: number): boolean {
    const note = this.getNote(id);
    if (!note) return false;
    if (this.ftsAvailable) {
      this.db.prepare("INSERT INTO notes_fts(notes_fts, rowid, body, key) VALUES('delete', ?, ?, ?)").run(
        note.id,
        note.body,
        note.key,
      );
    }
    this.db.prepare('DELETE FROM notes WHERE id = ?').run(id);
    return true;
  }

  // --- artifacts ---------------------------------------------------------

  registerArtifact(ref: {
    id: string;
    kind: string;
    label: string;
    bytes: number;
    lines: number;
    path: string;
  }): void {
    this.db
      .prepare(
        'INSERT OR REPLACE INTO artifacts(id, kind, label, bytes, lines, path, created) VALUES(?,?,?,?,?,?,?)',
      )
      .run(ref.id, ref.kind, ref.label, ref.bytes, ref.lines, ref.path, new Date().toISOString());
    if (this.ftsAvailable) {
      try {
        this.db.prepare('INSERT INTO artifacts_fts(id, content) VALUES(?,?)').run(ref.id, ref.label);
      } catch {
        /* duplicate id, ignore */
      }
    }
  }

  // --- findings ----------------------------------------------------------

  addFinding(input: { title: string; severity: string; cvss?: number; asset: string; noteId?: number }): FindingRow {
    const res = this.db
      .prepare('INSERT INTO findings(title, severity, cvss, asset, note_id, status, created) VALUES(?,?,?,?,?,?,?)')
      .run(
        input.title,
        input.severity,
        input.cvss ?? null,
        input.asset,
        input.noteId ?? null,
        'draft',
        new Date().toISOString(),
      );
    return this.db.prepare('SELECT * FROM findings WHERE id = ?').get(Number(res.lastInsertRowid)) as unknown as FindingRow;
  }

  listFindings(): FindingRow[] {
    return this.db.prepare('SELECT * FROM findings ORDER BY id').all() as unknown as FindingRow[];
  }

  /** cheap digest so the model can see what exists without re-reading it */
  digest(): string {
    const counts = this.db
      .prepare('SELECT kind, COUNT(*) AS n FROM notes GROUP BY kind ORDER BY kind')
      .all() as Array<{ kind: string; n: number }>;
    const arts = this.db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(bytes),0) AS b FROM artifacts').get() as {
      n: number;
      b: number;
    };
    const findings = this.db.prepare('SELECT COUNT(*) AS n FROM findings').get() as { n: number };
    const parts = [
      `notes: ${counts.map((c) => `${c.kind}=${c.n}`).join(' ') || 'none'}`,
      `artifacts: ${arts.n} (${arts.b} bytes)`,
      `findings: ${findings.n}`,
    ];
    return parts.join(' | ');
  }
}

function rowToNote(row: Record<string, any>): Note {
  return {
    id: Number(row.id),
    kind: row.kind as NoteKind,
    key: String(row.key),
    body: String(row.body),
    tags: JSON.parse(String(row.tags ?? '[]')) as string[],
    links: JSON.parse(String(row.links ?? '[]')) as number[],
    created: String(row.created),
    updated: String(row.updated),
  };
}

/** FTS5 treats punctuation as operators; keep the query safe and loose */
function ftsQuery(text: string): string {
  const terms = text
    .toLowerCase()
    .split(/[^\p{L}\p{N}_./:-]+/u)
    .filter((t) => t.length > 1)
    .map((t) => `"${t.replace(/"/g, '')}"`);
  return terms.length > 0 ? terms.join(' OR ') : '""';
}
