// Cross-session learning memory.
//
// A run is forgotten when it ends. This module keeps what was learned across
// runs, in a single SQLite file per machine (~/.codez/memory.db), so the agent
// gets better the more it is used:
//
//   experience — what worked and what did not, keyed by a fingerprint of the
//                problem (tech stack + vuln class), with a hit count and a
//                success ratio the agent can weigh
//   techniques — short, reusable procedures ("blind SQLi on a MySQL backend:
//                compare SLEEP(3) timings across 5 requests")
//   targets    — per-host history: what was found, what was tried and failed,
//                so a second visit starts where the first ended
//
// Nothing here is authoritative. It is evidence with a score, injected into the
// system prompt as "prior experience" that the model may trust or ignore. A
// technique that keeps failing decays; one that keeps working is promoted.

import { existsSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export interface Experience {
  id: number;
  /** normalised problem key, e.g. "php+mysql|sqli" */
  fingerprint: string;
  /** what was tried */
  approach: string;
  /** what happened */
  outcome: string;
  success: number;
  attempts: number;
  /** 0..1 — success / attempts, weighted toward recent results */
  score: number;
  updated: string;
}

export interface Technique {
  id: number;
  /** when to use it */
  situation: string;
  /** what to do */
  steps: string;
  success: number;
  attempts: number;
  score: number;
  updated: string;
}

export interface TargetHistory {
  host: string;
  /** stack / server hints observed */
  profile: string;
  /** findings confirmed there, one line each */
  findings: string;
  /** approaches that did not work, so they are not repeated */
  deadEnds: string;
  visits: number;
  updated: string;
}

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS experience (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    fingerprint TEXT NOT NULL,
    approach TEXT NOT NULL,
    outcome TEXT NOT NULL DEFAULT '',
    success INTEGER NOT NULL DEFAULT 0,
    attempts INTEGER NOT NULL DEFAULT 1,
    updated TEXT NOT NULL,
    UNIQUE(fingerprint, approach)
  );
  CREATE TABLE IF NOT EXISTS techniques (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    situation TEXT NOT NULL UNIQUE,
    steps TEXT NOT NULL,
    success INTEGER NOT NULL DEFAULT 0,
    attempts INTEGER NOT NULL DEFAULT 1,
    updated TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS targets (
    host TEXT PRIMARY KEY,
    profile TEXT NOT NULL DEFAULT '',
    findings TEXT NOT NULL DEFAULT '',
    dead_ends TEXT NOT NULL DEFAULT '',
    visits INTEGER NOT NULL DEFAULT 1,
    updated TEXT NOT NULL
  );
`;

/** success ratio with a prior, so one lucky hit on one attempt is not a 100% technique */
function scoreOf(success: number, attempts: number): number {
  if (attempts <= 0) return 0;
  return (success + 1) / (attempts + 2);
}

export class LearningMemory {
  private readonly db: DatabaseSync;

  constructor(path = defaultMemoryPath()) {
    if (path !== ':memory:') {
      const dir = join(path, '..');
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    }
    this.db = new DatabaseSync(path);
    this.db.exec(SCHEMA);
  }

  close(): void {
    this.db.close();
  }

  /** record what an approach produced for one kind of problem */
  recordExperience(input: {
    fingerprint: string;
    approach: string;
    outcome: string;
    worked: boolean;
  }): void {
    const now = new Date().toISOString();
    const existing = this.db
      .prepare('SELECT id, success, attempts FROM experience WHERE fingerprint = ? AND approach = ?')
      .get(input.fingerprint, input.approach) as { id: number; success: number; attempts: number } | undefined;
    if (existing) {
      // a freshly confirmed result counts more than an old failure
      this.db
        .prepare('UPDATE experience SET outcome = ?, success = success + ?, attempts = attempts + 1, updated = ? WHERE id = ?')
        .run(input.outcome, input.worked ? 1 : 0, now, existing.id);
    } else {
      this.db
        .prepare(
          'INSERT INTO experience(fingerprint, approach, outcome, success, attempts, updated) VALUES(?,?,?,?,1,?)',
        )
        .run(input.fingerprint, input.approach, input.outcome, input.worked ? 1 : 0, now);
    }
  }

  /** the approaches that paid off for this problem, best first */
  experienceFor(fingerprint: string, limit = 6): Experience[] {
    const rows = this.db
      .prepare('SELECT * FROM experience WHERE fingerprint = ? ORDER BY (success + 1.0) / (attempts + 2) DESC LIMIT ?')
      .all(fingerprint, limit) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      id: Number(row.id),
      fingerprint: String(row.fingerprint),
      approach: String(row.approach),
      outcome: String(row.outcome ?? ''),
      success: Number(row.success),
      attempts: Number(row.attempts),
      score: scoreOf(Number(row.success), Number(row.attempts)),
      updated: String(row.updated),
    }));
  }

  /** experience for any problem whose fingerprint contains the fragment */
  experienceLike(fragment: string, limit = 8): Experience[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM experience WHERE fingerprint LIKE ?
         ORDER BY (success + 1.0) / (attempts + 2) DESC, attempts DESC LIMIT ?`,
      )
      .all(`%${fragment}%`, limit) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      id: Number(row.id),
      fingerprint: String(row.fingerprint),
      approach: String(row.approach),
      outcome: String(row.outcome ?? ''),
      success: Number(row.success),
      attempts: Number(row.attempts),
      score: scoreOf(Number(row.success), Number(row.attempts)),
      updated: String(row.updated),
    }));
  }

  recordTechnique(input: { situation: string; steps: string; worked: boolean }): void {
    const now = new Date().toISOString();
    const existing = this.db
      .prepare('SELECT id FROM techniques WHERE situation = ?')
      .get(input.situation) as { id: number } | undefined;
    if (existing) {
      this.db
        .prepare('UPDATE techniques SET steps = ?, success = success + ?, attempts = attempts + 1, updated = ? WHERE id = ?')
        .run(input.steps, input.worked ? 1 : 0, now, existing.id);
    } else {
      this.db
        .prepare('INSERT INTO techniques(situation, steps, success, attempts, updated) VALUES(?,?,?,1,?)')
        .run(input.situation, input.steps, input.worked ? 1 : 0, now);
    }
  }

  /** techniques worth showing, best first; failing ones sink out of the list */
  topTechniques(limit = 6, minScore = 0.4): Technique[] {
    const rows = this.db
      .prepare('SELECT * FROM techniques ORDER BY (success + 1.0) / (attempts + 2) DESC, updated DESC LIMIT ?')
      .all(limit * 3) as Array<Record<string, unknown>>;
    return rows
      .map((row) => ({
        id: Number(row.id),
        situation: String(row.situation),
        steps: String(row.steps),
        success: Number(row.success),
        attempts: Number(row.attempts),
        score: scoreOf(Number(row.success), Number(row.attempts)),
        updated: String(row.updated),
      }))
      .filter((t) => t.score >= minScore)
      .slice(0, limit);
  }

  noteTarget(host: string, input: { profile?: string; finding?: string; deadEnd?: string }): void {
    const now = new Date().toISOString();
    const row = this.db.prepare('SELECT * FROM targets WHERE host = ?').get(host) as
      | { profile: string; findings: string; dead_ends: string; visits: number }
      | undefined;
    if (!row) {
      this.db
        .prepare('INSERT INTO targets(host, profile, findings, dead_ends, visits, updated) VALUES(?,?,?,?,1,?)')
        .run(host, input.profile ?? '', input.finding ?? '', input.deadEnd ?? '', now);
      return;
    }
    const merge = (old: string, next?: string): string => {
      if (!next) return old;
      if (old.includes(next)) return old;
      return old ? `${old}; ${next}` : next;
    };
    this.db
      .prepare('UPDATE targets SET profile = ?, findings = ?, dead_ends = ?, visits = visits + 1, updated = ? WHERE host = ?')
      .run(
        merge(row.profile, input.profile),
        merge(row.findings, input.finding),
        merge(row.dead_ends, input.deadEnd),
        now,
        host,
      );
    }

  targetHistory(host: string): TargetHistory | undefined {
    const row = this.db.prepare('SELECT * FROM targets WHERE host = ?').get(host) as
      | Record<string, unknown>
      | undefined;
    if (!row) return undefined;
    return {
      host: String(row.host),
      profile: String(row.profile ?? ''),
      findings: String(row.findings ?? ''),
      deadEnds: String(row.dead_ends ?? ''),
      visits: Number(row.visits),
      updated: String(row.updated),
    };
  }

  /** how much has been learned — for the prompt and for the operator */
  stats(): { experience: number; techniques: number; targets: number; confirmed: number } {
    const one = (sql: string): number => Number((this.db.prepare(sql).get() as { n: number } | undefined)?.n ?? 0);
    return {
      experience: one('SELECT COUNT(*) AS n FROM experience'),
      techniques: one('SELECT COUNT(*) AS n FROM techniques'),
      targets: one('SELECT COUNT(*) AS n FROM targets'),
      confirmed: one('SELECT COALESCE(SUM(success), 0) AS n FROM experience'),
    };
  }

  /** the block injected into the system prompt: what has worked before */
  brief(fingerprintHint?: string): string {
    const lines: string[] = [];
    const techniques = this.topTechniques(5);
    if (techniques.length) {
      lines.push('Techniques that have worked before:');
      for (const t of techniques) {
        lines.push(
          `- when ${t.situation}: ${t.steps} (${t.success}/${t.attempts} confirmed, score ${(t.score * 100).toFixed(0)}%)`,
        );
      }
    }
    if (fingerprintHint) {
      const experience = this.experienceLike(fingerprintHint, 5);
      if (experience.length) {
        lines.push(`Prior results on ${fingerprintHint}:`);
        for (const e of experience) {
          lines.push(
            `- ${e.approach} → ${e.outcome || (e.success ? 'worked' : 'no result')} (${e.success}/${e.attempts})`,
          );
        }
      }
    }
    return lines.join('\n');
  }
}

export function defaultMemoryPath(): string {
  return process.env.CODEZ_MEMORY ?? join(homedir(), '.codez', 'memory.db');
}
