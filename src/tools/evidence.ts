import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Tool } from './registry.js';
import { spill } from './registry.js';

// ---------------------------------------------------------------- verify

export const verifyTool: Tool = {
  name: 'verify',
  description:
    'Re-run a recorded proof-of-concept and measure whether it is reproducible. Give it the exact command that demonstrates the issue; it runs it several times, hashes each output, checks your expected pattern, and reports a pass/fail verdict with variance. Use this before reporting anything.',
  parameters: {
    type: 'object',
    properties: {
      command: { type: 'string', description: 'shell command that demonstrates the issue' },
      runs: { type: 'number', description: 'default 3' },
      expect: { type: 'string', description: 'regex that must match in a successful run' },
      must_pass: { type: 'number', description: 'minimum successful runs (default 2)' },
      timeout_ms: { type: 'number', description: 'per-run timeout, default 60000' },
      compare: { type: 'string', description: 'stable | any — must all runs produce identical output? (default any)' },
    },
    required: ['command'],
  },
  async run(args, ctx) {
    const command = String(args.command);
    const runs = Math.max(1, Math.min(Number(args.runs ?? 3), 10));
    const mustPass = Math.min(Number(args.must_pass ?? 2), runs);
    const timeout = Math.min(Number(args.timeout_ms ?? 60_000), 600_000);
    const expect = args.expect ? new RegExp(String(args.expect)) : null;
    const stableRequired = String(args.compare ?? 'any') === 'stable';

    const results: Array<{ run: number; exit: number | null; ms: number; output: string; hash: string; matched: boolean }> = [];
    for (let i = 1; i <= runs; i++) {
      if (ctx.signal.aborted) break;
      const started = Date.now();
      const output = await runShell(command, ctx.workdir, timeout);
      const text = output.stdout + output.stderr;
      results.push({
        run: i,
        exit: output.code,
        ms: Date.now() - started,
        output: text,
        hash: createHash('sha256').update(text).digest('hex').slice(0, 12),
        matched: expect ? expect.test(text) : output.code === 0,
      });
    }

    const passed = results.filter((r) => r.matched).length;
    const uniqueHashes = new Set(results.map((r) => r.hash)).size;
    const verdict = passed >= mustPass && (!stableRequired || uniqueHashes === 1) ? 'PASS' : 'FAIL';

    ctx.log.append('tool.result', {
      name: 'verify',
      verdict,
      passed,
      runs: results.length,
      uniqueHashes,
      command: command.slice(0, 400),
    });
    if (verdict === 'PASS') ctx.store.putNote({
      kind: 'fact',
      key: `verified:${createHash('sha256').update(command).digest('hex').slice(0, 12)}`,
      body: `verified PoC (${passed}/${results.length} runs)\n\n\`\`\`\n${command}\n\`\`\`\n\nexpect: ${args.expect ?? '(exit 0)'}`,
      tags: ['verified'],
    });

    const body = results
      .map((r) => `run ${r.run}: exit=${r.exit} ${r.ms}ms hash=${r.hash} matched=${r.matched}\n${r.output.slice(0, 800)}`)
      .join('\n---\n');

    return {
      content: [
        `verdict: ${verdict} · ${passed}/${results.length} matched · distinct outputs: ${uniqueHashes}`,
        verdict === 'PASS'
          ? 'reproducible: safe to report'
          : 'not reproducible: do not report this as a finding yet — tighten the PoC or treat it as a false positive',
        '--- runs ---',
        spill(ctx, body, 'verify', command.slice(0, 60)).content,
      ].join('\n'),
      isError: verdict !== 'PASS',
    };
  },
};

function runShell(command: string, cwd: string, timeout: number): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((done) => {
    const child = spawn('bash', ['-lc', command], { cwd, env: { ...process.env, TERM: 'dumb' } });
    let stdout = '';
    let stderr = '';
    let size = 0;
    const cap = 512 * 1024;
    const onData = (buf: Buffer, sink: 'out' | 'err') => {
      if (size > cap) return;
      size += buf.length;
      if (sink === 'out') stdout += buf.toString('utf8');
      else stderr += buf.toString('utf8');
    };
    child.stdout.on('data', (b: Buffer) => onData(b, 'out'));
    child.stderr.on('data', (b: Buffer) => onData(b, 'err'));
    const timer = setTimeout(() => child.kill('SIGKILL'), timeout);
    child.on('close', (code) => {
      clearTimeout(timer);
      done({ code, stdout, stderr });
    });
  });
}

// ---------------------------------------------------------------- report

export const reportTool: Tool = {
  name: 'report',
  description:
    'Write a structured finding. Validates the fields, computes the CVSS 3.1 base score when you pass a v3.1 vector, and writes reports/<slug>.md with your evidence references so a human can submit it as-is.',
  parameters: {
    type: 'object',
    properties: {
      action: { type: 'string', description: 'write | list (default write)' },
      title: { type: 'string' },
      asset: { type: 'string', description: 'affected host / endpoint' },
      severity: { type: 'string', description: 'critical | high | medium | low | informational' },
      cvss_vector: { type: 'string', description: 'CVSS 3.1 vector, e.g. CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:N' },
      summary: { type: 'string' },
      steps: { type: 'array', items: { type: 'string' }, description: 'reproduction steps' },
      impact: { type: 'string' },
      remediation: { type: 'string' },
      evidence: { type: 'array', items: { type: 'string' }, description: 'artifact ids, note ids, file paths' },
      cwe: { type: 'string' },
      references: { type: 'array', items: { type: 'string' } },
    },
    required: ['title'],
  },
  async run(args, ctx) {
    if (String(args.action ?? 'write') === 'list') {
      const rows = ctx.store.listFindings();
      if (rows.length === 0) return { content: 'no findings recorded yet' };
      return {
        content: rows
          .map((f) => `#${f.id} [${f.status}] ${f.severity} ${f.cvss ?? '-'} ${f.asset} — ${f.title}`)
          .join('\n'),
      };
    }

    const title = String(args.title ?? '').trim();
    if (!title) return { content: 'error: title is required', isError: true };
    const cvss = args.cvss_vector ? scoreCvss31(String(args.cvss_vector)) : null;
    const severity = String(args.severity ?? cvss?.severity ?? 'medium').toLowerCase();
    const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60);

    const dir = join(ctx.runDir, 'reports');
    mkdirSync(dir, { recursive: true });
    const note = ctx.store.putNote({
      kind: 'finding',
      key: `${slug}-${Date.now()}`,
      body: [String(args.summary ?? ''), '', 'impact: ' + String(args.impact ?? '')].join('\n'),
      tags: [severity, String(args.asset ?? '')].filter(Boolean),
    });
    const finding = ctx.store.addFinding({
      title,
      severity,
      cvss: cvss?.base ?? undefined,
      asset: String(args.asset ?? ''),
      noteId: note.id,
    });

    const md = [
      `# ${title}`,
      '',
      `**Severity:** ${severity}${cvss ? ` · CVSS 3.1 ${cvss.base.toFixed(1)} (${cvss.vector})` : ''}`,
      `**Asset:** ${String(args.asset ?? 'n/a')}`,
      args.cwe ? `**CWE:** ${String(args.cwe)}` : '',
      `**Date:** ${new Date().toISOString().slice(0, 10)}`,
      '',
      '## Summary',
      '',
      String(args.summary ?? ''),
      '',
      '## Steps to reproduce',
      '',
      ...((args.steps as string[] | undefined) ?? ['(not provided)']).map((s, i) => `${i + 1}. ${s}`),
      '',
      '## Impact',
      '',
      String(args.impact ?? ''),
      '',
      '## Evidence',
      '',
      ...((args.evidence as string[] | undefined) ?? ['(none)']).map((e) => `- \`${e}\``),
      '',
      args.remediation ? '## Remediation\n' : '',
      args.remediation ? String(args.remediation) : '',
      args.remediation ? '' : '',
      ...(((args.references as string[] | undefined) ?? []).length
        ? ['## References', '', ...((args.references as string[]).map((r) => `- ${r}`)), '']
        : []),
      `<sub>finding #${finding.id} · note #${note.id} · generated by borer</sub>`,
    ]
      .filter((line) => line !== undefined)
      .join('\n');

    const path = join(dir, `${finding.id}-${slug}.md`);
    writeFileSync(path, md);
    ctx.log.append('note.put', { finding: finding.id, path, severity, cvss: cvss?.base ?? null });
    return { content: `finding #${finding.id} written: ${path}\n\n${md.slice(0, 1500)}` };
  },
};

/** CVSS v3.1 base score, the exact spec formula */
export function scoreCvss31(vector: string): { base: number; severity: string; vector: string } | null {
  if (!vector.startsWith('CVSS:3.1/')) return null;
  const m = new Map(
    vector
      .slice('CVSS:3.1/'.length)
      .split('/')
      .map((metric) => metric.split(':') as [string, string]),
  );

  const AV = { N: 0.85, A: 0.62, L: 0.55, P: 0.2 }[m.get('AV') ?? ''];
  const AC = { L: 0.77, H: 0.44 }[m.get('AC') ?? ''];
  const scopeChanged = m.get('S') === 'C';
  const PR = (scopeChanged ? { N: 0.85, L: 0.68, H: 0.5 } : { N: 0.85, L: 0.62, H: 0.27 })[m.get('PR') ?? ''];
  const UI = { N: 0.85, R: 0.62 }[m.get('UI') ?? ''];
  const cia = { H: 0.56, L: 0.22, N: 0 } as Record<string, number>;
  const C = cia[m.get('C') ?? ''];
  const I = cia[m.get('I') ?? ''];
  const A = cia[m.get('A') ?? ''];
  if (AV === undefined || AC === undefined || PR === undefined || UI === undefined) return null;
  if (C === undefined || I === undefined || A === undefined) return null;

  const issBase = 1 - (1 - C) * (1 - I) * (1 - A);
  const iss = scopeChanged ? 7.52 * (issBase - 0.029) - 3.25 * Math.pow(issBase - 0.02, 15) : 6.42 * issBase;
  const exploitability = 8.22 * AV * AC * PR * UI;

  // CVSS uses Roundup (ceiling to one decimal), not normal rounding
  const roundup = (value: number) => {
    const int = Math.round(value * 100_000);
    return int % 10_000 === 0 ? int / 100_000 : (Math.floor(int / 10_000) + 1) / 10;
  };
  const base =
    iss <= 0
      ? 0
      : scopeChanged
        ? roundup(Math.min(1.08 * (iss + exploitability), 10))
        : roundup(Math.min(iss + exploitability, 10));

  const severity = base === 0 ? 'none' : base < 4 ? 'low' : base < 7 ? 'medium' : base < 9 ? 'high' : 'critical';
  return { base, severity, vector };
}
