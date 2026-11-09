import type { UiHooks } from '../session/loop.js';

const ESC = '\u001b[';
const c = {
  reset: `${ESC}0m`,
  dim: `${ESC}2m`,
  bold: `${ESC}1m`,
  red: `${ESC}31m`,
  green: `${ESC}32m`,
  yellow: `${ESC}33m`,
  blue: `${ESC}34m`,
  magenta: `${ESC}35m`,
  cyan: `${ESC}36m`,
  grey: `${ESC}90m`,
};

export interface Renderer {
  hooks: UiHooks;
  info(text: string): void;
  warn(text: string): void;
}

export function createRenderer(opts: { quiet: boolean; showReasoning: boolean }): Renderer {
  let atLineStart = true;
  let inReasoning = false;
  const tty = process.stdout.isTTY === true;
  const paint = (code: string, text: string) => (tty ? `${code}${text}${c.reset}` : text);

  const write = (text: string) => {
    process.stdout.write(text);
    atLineStart = text.endsWith('\n');
  };

  const ensureNewline = () => {
    if (!atLineStart) write('\n');
  };

  const warn = (text: string) => {
    ensureNewline();
    write(paint(c.yellow, `! ${text}\n`));
  };

  const hooks: UiHooks = {
    onTurn(n) {
      if (opts.quiet) return;
      ensureNewline();
      write(paint(c.grey, `── turn ${n} ──\n`));
    },
    onText(delta) {
      if (opts.quiet) return;
      if (inReasoning) {
        ensureNewline();
        inReasoning = false;
      }
      write(delta);
    },
    onReasoning(delta) {
      if (!opts.showReasoning || opts.quiet) return;
      if (!inReasoning) {
        ensureNewline();
        inReasoning = true;
      }
      write(paint(c.grey, delta));
    },
    onToolStart(call) {
      ensureNewline();
      inReasoning = false;
      const args = call.arguments.length > 160 ? call.arguments.slice(0, 160) + '…' : call.arguments;
      write(paint(c.cyan, `→ ${call.name}`) + paint(c.grey, ` ${args.replace(/\s+/g, ' ')}\n`));
    },
    onToolEnd(call, ok, ms, preview) {
      const mark = ok ? paint(c.green, '✓') : paint(c.red, '✗');
      write(`${mark} ${paint(c.grey, `${call.name} ${ms}ms`)}${preview ? paint(c.grey, ` · ${preview.slice(0, 120)}`) : ''}\n`);
    },
    onUsage(usage, totals, contextTokens) {
      if (opts.quiet) return;
      const cache = usage.promptTokens > 0 ? Math.round((usage.cachedTokens / usage.promptTokens) * 100) : 0;
      ensureNewline();
      write(
        paint(
          c.grey,
          `   tokens: prompt ${usage.promptTokens} (cache ${cache}%) · completion ${usage.completionTokens} · context ${contextTokens} · total ${totals.totalTokens}\n`,
        ),
      );
    },
    onInfo(text) {
      ensureNewline();
      write(paint(c.yellow, `! ${text}\n`));
    },
  };

  return {
    hooks,
    info(text: string) {
      ensureNewline();
      write(paint(c.magenta, `${text}\n`));
    },
    warn,
  };
}
