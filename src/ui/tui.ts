// borer TUI — a full-screen terminal UI for interactive sessions.
//
// Zero dependencies: raw ANSI escape codes over stdin/stdout. It implements the
// same hook surface as the line renderer (UiHooks) plus an input loop, so chat
// mode can swap between them without the session knowing the difference.
//
// Layout:
//   ┌ transcript (scrollback viewport, PgUp/PgDn to scroll) ┐
//   ├ status: state · model · turn · tokens · ctx% · scope ─┤
//   └ input: borer> _ ──────────────────────────────────────┘
//
// Design rules:
// - entries, not raw bytes: every hook appends a typed entry; only the viewport
//   is painted, and repaints are throttled so streaming deltas do not flicker
// - Ctrl-C is interrupt, not kill: first press asks the session to stop at the
//   turn boundary, a second press within 2s exits the TUI
// - bracketed paste: pasted text is inserted literally, Enter inside a paste
//   never submits (the G-3 class of bug, fixed at the input layer)

import type { UiHooks } from '../session/loop.js';
import type { ToolCallRequest } from '../provider/types.js';

const ESC = '\u001b[';
/** the bare escape byte, for input parsing */
const ESC_BYTE = '\u001b';

const c = {
  reset: `${ESC}0m`,
  dim: `${ESC}2m`,
  bold: `${ESC}1m`,
  reverse: `${ESC}7m`,
  red: `${ESC}31m`,
  green: `${ESC}32m`,
  yellow: `${ESC}33m`,
  blue: `${ESC}34m`,
  magenta: `${ESC}35m`,
  cyan: `${ESC}36m`,
  grey: `${ESC}90m`,
};

type EntryKind = 'user' | 'assistant' | 'reasoning' | 'tool' | 'info' | 'warn' | 'rule';

interface Entry {
  kind: EntryKind;
  text: string;
  /** reasoning only: collapsed to one line once the answer starts */
  collapsed?: boolean;
}

const ANSI_RE = /\u001b\[[0-9;]*m/g;

function visibleWidth(s: string): number {
  return s.replace(ANSI_RE, '').length;
}

function wrap(text: string, width: number): string[] {
  if (width <= 2) return [text];
  // fresh regex per call: a shared /g regex carries lastIndex across calls and
  // corrupts matching, leaking half of an escape sequence as visible text
  const ansiRe = /\u001b\[[0-9;]*m/g;
  const out: string[] = [];
  for (const raw of text.split('\n')) {
    if (raw === '') {
      out.push('');
      continue;
    }
    let line = '';
    let lineWidth = 0;
    let ansi = '';
    let i = 0;
    while (i < raw.length) {
      const m = ansiRe.exec(raw);
      if (m && m.index === i) {
        ansi += m[0];
        i += m[0].length;
        continue;
      }
      const ch = raw[i]!;
      const w = ch.codePointAt(0)! > 0xffff ? 2 : 1;
      if (lineWidth + w > width && lineWidth > 0) {
        out.push(line + ansi + c.reset);
        line = '';
        lineWidth = 0;
        ansi = '';
      }
      line += ansi + ch;
      lineWidth += w;
      ansi = '';
      i += ch.length;
    }
    out.push(line + ansi + c.reset);
  }
  return out;
}

// Truncate by *visible* width. A plain s.slice() cuts through ANSI escapes and
// leaves fragments like 'm' or '25h' on screen, so walk the string instead:
// escapes are copied whole, printable characters are counted.
function truncate(s: string, max: number): string {
  if (visibleWidth(s) <= max) return s;
  const limit = Math.max(0, max - 1);
  let out = '';
  let visible = 0;
  for (let i = 0; i < s.length; ) {
    if (s[i] === '\u001b') {
      const match = /^\u001b\[[0-?]*[ -/]*[@-~]/.exec(s.slice(i));
      if (match) {
        out += match[0];
        i += match[0].length;
        continue;
      }
    }
    if (visible >= limit) break;
    out += s[i];
    visible++;
    i++;
  }
  return `${out}…`;
}

export interface BorerTui {
  start(): void;
  stop(): void;
  hooks: UiHooks;
  info(text: string): void;
  warn(text: string): void;
  /** resolve with the next submitted input line */
  ask(prompt?: string): Promise<string>;
  /** show the working/idle pill */
  setBusy(busy: boolean): void;
  /** callback fired when the user presses Ctrl-C during generation */
  onInterrupt(fn: () => void): void;
}

export function createTui(opts: { model: string; runDir: string }): BorerTui {
  const tty = process.stdout.isTTY === true && process.stdin.isTTY === true;
  let cols = process.stdout.columns ?? 100;
  let rows = process.stdout.rows ?? 30;

  const entries: Entry[] = [];
  let scrollOffset = 0; // 0 = follow tail
  let busy = false;
  let turn = 0;
  let interrupt: (() => void) | null = null;
  let lastCtrlC = 0;

  // input state — one editable buffer at all times (even while the model is
  // working); Enter during a turn queues the line for the next turn boundary
  let inputBuf = '';
  let cursor = 0;
  const queue: string[] = [];
  const history: string[] = [];
  let historyIdx = -1;

  let askResolve: ((line: string) => void) | null = null;
  let promptLabel = 'borer› ';
  let stopped = false;
  let repaintTimer: ReturnType<typeof setTimeout> | null = null;

  // ---- terminal plumbing ----

  function enter(): void {
    if (!tty) return;
    process.stdout.write(`${ESC}?1049h${ESC}H${ESC}2J${ESC}?25l${ESC}?2004h`);
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.on('data', onData);
    process.stdout.on('resize', onResize);
  }

  function leave(): void {
    if (!tty) return;
    process.stdin.removeListener('data', onData);
    process.stdout.removeListener('resize', onResize);
    process.stdout.write(`${ESC}?2004l${ESC}?25h${ESC}?1049l`);
    process.stdin.setRawMode(false);
  }

  function onResize(): void {
    cols = process.stdout.columns ?? cols;
    rows = process.stdout.rows ?? rows;
    repaint(true);
  }

  // ---- transcript model ----

  function push(kind: EntryKind, text: string): void {
    entries.push({ kind, text });
    if (scrollOffset === 0) scheduleRepaint();
  }

  function entryLines(e: Entry): string[] {
    const w = cols - 1;
    switch (e.kind) {
      case 'rule':
        // a bare blank line separates exchanges — quieter than any marker
        return [''];
      case 'user':
        return wrap(`${c.grey}you:${c.reset} ${e.text}`, w);
      case 'assistant':
        return wrap(e.text, w);
      case 'reasoning':
        if (e.collapsed) {
          return [`${c.grey}· thought ${e.text.length} chars${c.reset}`];
        }
        return wrap(`${c.grey}${e.text}${c.reset}`, w);
      case 'tool':
        return wrap(e.text, w);
      case 'info':
        return wrap(`${c.grey}${e.text}${c.reset}`, w);
      case 'warn':
        return wrap(`${c.yellow}${e.text}${c.reset}`, w);
    }
  }

  function repaint(force = false): void {
    if (!tty) return;
    if (!force && repaintTimer) return;
    if (!force) {
      repaintTimer = setTimeout(() => {
        repaintTimer = null;
        repaint(true);
      }, 33);
      return;
    }
    const transcriptRows = Math.max(1, rows - 1);
    const all: string[] = [];
    for (const e of entries) all.push(...entryLines(e));

    let start = Math.max(0, all.length - transcriptRows - scrollOffset);
    let view = all.slice(start, start + transcriptRows);
    while (view.length < transcriptRows) view.unshift('');

    const queued = queue.length ? ` ${c.grey}[+${queue.length} queued]${c.reset}` : '';
    const promptText = `${promptLabel}${inputBuf.slice(0, cursor)}${c.reverse} ${c.reset}${inputBuf.slice(cursor)}${queued}`;
    const input = truncate(promptText, cols - 1);

    process.stdout.write(
      `${ESC}H${ESC}2J` +
        view.join('\r\n') +
        '\r\n' +
        input +
        `${ESC}?25${busy ? 'l' : 'h'}`,
    );
  }

  function scheduleRepaint(): void {
    repaint(false);
  }

  // ---- input ----

  function submit(): void {
    const line = inputBuf.trim();
    inputBuf = '';
    cursor = 0;
    historyIdx = -1;
    if (line) {
      history.push(line);
      // echo what the operator said — the transcript should read like a log
      push('user', line);
    }
    if (busy) {
      if (line) queue.push(line);
      scheduleRepaint();
      return;
    }
    const next = line || queue.shift() || '';
    const res = askResolve;
    askResolve = null;
    if (res) res(next);
    else if (next) queue.unshift(next);
  }

  function insert(text: string): void {
    inputBuf = inputBuf.slice(0, cursor) + text + inputBuf.slice(cursor);
    cursor += text.length;
    scheduleRepaint();
  }

  // a chunk can end in the middle of a paste marker (ESC[20 | 0~) or mid-UTF-8;
  // whatever is left over is carried into the next chunk instead of being typed
  let carry = '';

  function onData(buf: Buffer): void {
    const s = carry + buf.toString('utf8');
    carry = '';
    let i = 0;
    while (i < s.length) {
      if (s.startsWith(`${ESC}200~`, i)) {
        const end = s.indexOf(`${ESC}201~`, i + 6);
        if (end === -1) {
          // paste is still streaming in: hold everything from the marker on
          carry = s.slice(i);
          return;
        }
        const chunk = s.slice(i + 6, end);
        insert(chunk.replace(/\r\n?/g, '\n').replace(/\n/g, ' '));
        i = end + 6;
        continue;
      }
      // a marker split across chunks: keep the fragment, type nothing
      if (s.length - i < 6 && `${ESC}200~`.startsWith(s.slice(i))) {
        carry = s.slice(i);
        return;
      }
      const ch = s[i]!;
      if (ch === '\r' || ch === '\n') {
        submit();
        i++;
        continue;
      }
      if (ch === '\x03') {
        const now = Date.now();
        if (now - lastCtrlC < 2000) {
          stopped = true;
          const res = askResolve;
          askResolve = null;
          res?.('/quit');
          return;
        }
        lastCtrlC = now;
        if (busy) interrupt?.();
        else {
          inputBuf = '';
          cursor = 0;
        }
        push('warn', busy ? 'Ctrl-C — stopping at the next turn boundary · press again to quit' : 'Ctrl-C — press again within 2s to quit');
        i++;
        continue;
      }
      if (ch === '\x04') {
        if (!inputBuf && !busy) {
          stopped = true;
          const res = askResolve;
          askResolve = null;
          res?.('/quit');
          return;
        }
        i++;
        continue;
      }
      if (ch === '\x7f' || ch === '\b') {
        if (cursor > 0) {
          inputBuf = inputBuf.slice(0, cursor - 1) + inputBuf.slice(cursor);
          cursor--;
        }
        i++;
        continue;
      }
      if (ch === '\x17') {
        // Ctrl-W: delete the word before the cursor
        const before = inputBuf.slice(0, cursor);
        const cut = before.replace(/\S*\s*$/, '');
        inputBuf = cut + inputBuf.slice(cursor);
        cursor = cut.length;
        i++;
        continue;
      }
      if (ch === '\x15') {
        inputBuf = inputBuf.slice(cursor);
        cursor = 0;
        i++;
        continue;
      }
      if (ch === ESC_BYTE) {
        // a lone ESC may be the first byte of a sequence split across chunks
        if (i + 1 >= s.length) {
          carry = s.slice(i);
          return;
        }
        const next = s[i + 1];

        // SS3: ESC O <final> — application-mode arrows and function keys
        if (next === 'O') {
          if (i + 3 > s.length) {
            carry = s.slice(i);
            return;
          }
          const final = s[i + 2];
          if (final === 'A') {
            if (history.length) {
              historyIdx = historyIdx === -1 ? history.length - 1 : Math.max(0, historyIdx - 1);
              inputBuf = history[historyIdx]!;
              cursor = inputBuf.length;
            }
          } else if (final === 'B') {
            if (historyIdx !== -1) {
              historyIdx++;
              if (historyIdx >= history.length) {
                historyIdx = -1;
                inputBuf = '';
              } else inputBuf = history[historyIdx]!;
              cursor = inputBuf.length;
            }
          } else if (final === 'C') {
            if (cursor < inputBuf.length) cursor++;
          } else if (final === 'D') {
            if (cursor > 0) cursor--;
          } else if (final === 'H') cursor = 0;
          else if (final === 'F') cursor = inputBuf.length;
          i += 3;
          continue;
        }

        // CSI: ESC [ <params> <final>. Consume up to and including the final
        // byte no matter what the parameters are — terminal replies, focus
        // events, mouse reports and unknown keys all end here and none of
        // them may be typed into the input line.
        if (next === '[') {
          const rest = s.slice(i);
          const match = /^\x1b\[[0-?]*[ -/]*[@-~]/.exec(rest);
          if (!match) {
            // sequence still arriving: hold it, type nothing
            carry = rest;
            return;
          }
          const seq = match[0];
          const params = seq.slice(2, -1);
          const final = seq.slice(-1);
          if (final === 'A') {
            if (history.length) {
              historyIdx = historyIdx === -1 ? history.length - 1 : Math.max(0, historyIdx - 1);
              inputBuf = history[historyIdx]!;
              cursor = inputBuf.length;
            }
          } else if (final === 'B') {
            if (historyIdx !== -1) {
              historyIdx++;
              if (historyIdx >= history.length) {
                historyIdx = -1;
                inputBuf = '';
              } else inputBuf = history[historyIdx]!;
              cursor = inputBuf.length;
            }
          } else if (final === 'C') {
            if (cursor < inputBuf.length) cursor++;
          } else if (final === 'D') {
            if (cursor > 0) cursor--;
          } else if (final === 'H' || params === '1') {
            cursor = 0;
          } else if (final === 'F' || params === '4') {
            cursor = inputBuf.length;
          } else if (final === '~' && params === '5') {
            scrollOffset = Math.min(entriesFlatCount(), scrollOffset + rows - 4);
            repaint(true);
          } else if (final === '~' && params === '6') {
            scrollOffset = Math.max(0, scrollOffset - (rows - 4));
            repaint(true);
          }
          i += seq.length;
          continue;
        }

        // two-byte escape (ESC c, ESC 7, ...) or a stray ESC: drop it
        i += 2;
        continue;
      }
      if (ch >= ' ') insert(ch);
      i++;
    }
    scheduleRepaint();
  }

  function entriesFlatCount(): number {
    let n = 0;
    for (const e of entries) n += entryLines(e).length;
    return n;
  }

  // ---- hooks ----

  const toolById = new Map<string, Entry>();

  const hooks: UiHooks = {
    onTurn(n) {
      turn = n;
      push('rule', '');
      scheduleRepaint();
    },
    onText(delta) {
      const last = entries[entries.length - 1];
      if (last && last.kind === 'assistant') last.text += delta;
      else {
        // the answer is starting — fold every reasoning block of this turn
        // into a one-line trace; full text stays in events.jsonl
        for (const e of entries) {
          if (e.kind === 'reasoning' && !e.collapsed) e.collapsed = true;
        }
        push('assistant', delta);
      }
      scrollOffset = 0;
      scheduleRepaint();
    },
    onReasoning(delta) {
      const last = entries[entries.length - 1];
      if (last && last.kind === 'reasoning') last.text += delta;
      else push('reasoning', delta);
      scrollOffset = 0;
      scheduleRepaint();
    },
    onToolStart(call: ToolCallRequest) {
      const e: Entry = {
        kind: 'tool',
        text: `${c.grey}→ ${call.name}${c.reset} ${c.grey}${truncate(call.arguments.replace(/\s+/g, ' '), 100)}${c.reset}`,
      };
      toolById.set(call.id, e);
      push('tool', e.text);
      scrollOffset = 0;
    },
    onToolEnd(call, ok, ms, preview) {
      const e = toolById.get(call.id);
      const mark = ok ? `${c.green}✓${c.reset}` : `${c.red}✗${c.reset}`;
      const line = `${mark} ${c.grey}${call.name} ${ms}ms${c.reset}${
        preview ? ` ${c.grey}· ${truncate(preview.replace(/\s+/g, ' '), 80)}${c.reset}` : ''
      }`;
      if (e) e.text = line;
      else push('tool', line);
      toolById.delete(call.id);
      scrollOffset = 0;
      scheduleRepaint();
    },
    onInfo(text) {
      if (text) push('warn', text);
    },
  };

  return {
    start: enter,
    stop: () => {
      stopped = true;
      leave();
    },
    hooks,
    info(text) {
      push('info', text);
    },
    warn(text) {
      if (text) push('warn', text);
    },
    ask(prompt?: string) {
      promptLabel = prompt ?? 'borer› ';
      if (stopped) return Promise.resolve('/quit');
      const queued = queue.shift();
      if (queued !== undefined) return Promise.resolve(queued);
      return new Promise((resolve) => {
        askResolve = resolve;
        repaint(true);
      });
    },
    setBusy(b) {
      busy = b;
      if (b) scrollOffset = 0;
      scheduleRepaint();
    },
    onInterrupt(fn) {
      interrupt = fn;
    },
  };
}
