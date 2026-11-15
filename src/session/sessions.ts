// Session discovery and management for /resume.
//
// A session is a run directory: runs/<id>/ with messages.json (the transcript),
// events.jsonl (structured log), summary.md (the finish summary when one exists).
// Nothing here is new state — it reads what a run already left behind, so a
// session can be listed, inspected and resumed without the agent running.

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { basename, join, resolve } from 'node:path';
import type { ChatMessage } from '../provider/types.js';

export interface SessionInfo {
  id: string;
  dir: string;
  /** first operator message, trimmed — what the session was about */
  title: string;
  turns: number;
  messages: number;
  /** ISO timestamp of the newest activity */
  updated: string;
  bytes: number;
  summary?: string;
  /** false when the run was interrupted before its transcript was written */
  hasTranscript?: boolean;
}

function readJson<T>(path: string): T | undefined {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as T;
  } catch {
    return undefined;
  }
}

function firstUserText(messages: ChatMessage[]): string {
  for (const message of messages) {
    if (message.role !== 'user') continue;
    const content: unknown = message.content;
    const text =
      typeof content === 'string'
        ? content
        : Array.isArray(content)
          ? content
              .map((part: unknown) =>
                part && typeof part === 'object' && 'text' in part && typeof (part as { text: unknown }).text === 'string'
                  ? (part as { text: string }).text
                  : '',
              )
              .join(' ')
          : '';
    const clean = text.replace(/\s+/g, ' ').trim();
    if (clean) return clean;
  }
  return '(empty session)';
}

function countAssistantTurns(messages: ChatMessage[]): number {
  return messages.filter((m) => m.role === 'assistant').length;
}

/** assistant turns recorded in the event log, for a run with no transcript */
function countLoggedTurns(eventsPath: string): number {
  if (!existsSync(eventsPath)) return 0;
  let turns = 0;
  try {
    for (const line of readFileSync(eventsPath, 'utf8').split('\n')) {
      if (!line.includes('"message"')) continue;
      try {
        const event = JSON.parse(line) as { kind?: string; data?: { role?: string } };
        if (event.kind === 'message' && event.data?.role === 'assistant') turns += 1;
      } catch {
        // a truncated final line is not worth failing the listing over
      }
    }
  } catch {
    return 0;
  }
  return turns;
}

/**
 * A title for a run with no transcript: the first asset note it wrote, which is
 * usually the thing it was asked about.
 */
function noteTitle(dir: string): string {
  const db = join(dir, 'state.db');
  if (!existsSync(db)) return '(no transcript)';
  try {
    const conn = new DatabaseSync(db, { readOnly: true });
    const row = conn.prepare("select body from notes where kind in ('asset','todo','fact') order by rowid limit 1").get() as
      | { body?: string }
      | undefined;
    conn.close();
    const text = (row?.body ?? '').replace(/\s+/g, ' ').trim();
    return text ? text.slice(0, 120) : '(no transcript)';
  } catch {
    return '(no transcript)';
  }
}

/** every session under runDir, newest first */
export function listSessions(runDir: string): SessionInfo[] {
  if (!existsSync(runDir)) return [];
  const out: SessionInfo[] = [];
  for (const entry of readdirSync(runDir)) {
    const dir = join(runDir, entry);
    let stat;
    try {
      stat = statSync(dir);
    } catch {
      continue;
    }
    if (!stat.isDirectory()) continue;
    const messagesPath = join(dir, 'messages.json');
    const hasTranscript = existsSync(messagesPath);
    const messages = hasTranscript ? (readJson<ChatMessage[]>(messagesPath) ?? []) : [];
    // A run killed mid-flight leaves events.jsonl but no transcript. It is still
    // a session worth resuming, so fall back to what the log and the notes know.
    const eventsPath = join(dir, 'events.jsonl');
    if (!hasTranscript && !existsSync(eventsPath)) continue;
    const logged = countLoggedTurns(eventsPath);
    if (!hasTranscript && logged === 0) continue;
    const summaryPath = join(dir, 'summary.md');
    const summary = existsSync(summaryPath) ? readFileSync(summaryPath, 'utf8').trim() : undefined;
    out.push({
      id: basename(dir),
      dir: resolve(dir),
      title: hasTranscript ? firstUserText(messages) : noteTitle(dir),
      turns: hasTranscript ? countAssistantTurns(messages) : logged,
      messages: messages.length,
      updated: stat.mtime.toISOString(),
      bytes: existsSync(messagesPath) ? statSync(messagesPath).size : 0,
      summary: summary && summary !== '(model produced no summary)' ? summary : undefined,
      hasTranscript,
    });
  }
  return out.sort((a, b) => b.updated.localeCompare(a.updated));
}

/** how long ago, in a compact form for a list */
export function ageOf(iso: string, now = Date.now()): string {
  const seconds = Math.max(0, Math.floor((now - Date.parse(iso)) / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

/** one-line-per-session view for the /resume picker */
export function formatSessionList(sessions: SessionInfo[], limit = 20): string[] {
  const now = Date.now();
  return sessions.slice(0, limit).map((session, index) => {
    const summary = session.summary ? ` · ${session.summary.split('\n')[0]!.slice(0, 50)}` : '';
    const where = session.hasTranscript === false ? ' · notes only' : '';
    return `${String(index + 1).padStart(2)}. ${ageOf(session.updated, now).padStart(3)} · ${session.turns} turn${
      session.turns === 1 ? '' : 's'
    }${where} · ${session.title.slice(0, 60)}${summary}`;
  });
}

/** a session's messages, ready to hand to a new AgentSession */
export function resumeMessages(session: SessionInfo): ChatMessage[] | undefined {
  return readJson<ChatMessage[]>(join(session.dir, 'messages.json'));
}

/**
 * What a resumed run knows when its transcript was never written: the notes it
 * left, as one user message. Not a conversation — a briefing — so the agent
 * starts with its own findings rather than a blank slate.
 */
export function recoveryBrief(session: SessionInfo): ChatMessage[] | undefined {
  const db = join(session.dir, 'state.db');
  if (!existsSync(db)) return undefined;
  let rows: { kind: string; key: string; body: string }[] = [];
  try {
    const conn = new DatabaseSync(db, { readOnly: true });
    rows = conn
      .prepare('select kind, key, body from notes order by rowid')
      .all() as { kind: string; key: string; body: string }[];
    conn.close();
  } catch {
    return undefined;
  }
  if (rows.length === 0) return undefined;
  const body = rows.map((r) => `[${r.kind}] ${r.key}\n${r.body}`).join('\n\n');
  return [
    {
      role: 'user',
      content:
        `This run has no transcript, only its notes. Everything you recorded before it was interrupted:\n\n${body}\n\n` +
        'Artifacts and the HTTP log are in this directory. Continue from here.',
    },
  ];
}

function copyDirContents(from: string, to: string): void {
  for (const entry of readdirSync(from)) {
    if (entry === 'state.db' || entry.startsWith('state.db-')) continue; // a live sqlite handle
    const src = join(from, entry);
    const dest = join(to, entry);
    try {
      if (statSync(src).isDirectory()) continue;
      readFileSync(src); // readable?
      // rename is atomic when the source is a file on the same filesystem
      renameSync(src, dest);
    } catch {
      // a locked file stays where it is; the transcript is what matters
    }
  }
}

/** archive a session: moved out of runs/ so it stops appearing in /resume */
export function archiveSession(session: SessionInfo, runDir: string): string {
  const archiveRoot = join(runDir, '.archived');
  const dest = join(archiveRoot, session.id);
  try {
    mkdirSync(archiveRoot, { recursive: true });
    renameSync(session.dir, dest);
    return dest;
  } catch {
    // different filesystem or locked: copy then remove the original
    mkdirSync(dest, { recursive: true });
    copyDirContents(session.dir, dest);
    rmSync(session.dir, { recursive: true, force: true });
    return dest;
  }
}

/** delete a session for good */
export function deleteSession(session: SessionInfo): void {
  rmSync(session.dir, { recursive: true, force: true });
}
