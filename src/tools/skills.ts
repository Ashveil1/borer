// Skills — reusable playbooks the model can pull in on demand.
//
// A skill is a directory with SKILL.md containing YAML front matter:
//
//   ---
//   name: sqli-probing
//   description: How to confirm SQL injection without wrecking the target.
//   ---
//   ...markdown body...
//
// Progressive disclosure: only name + description go into the system prompt, so
// twenty skills cost twenty lines. The model calls `skill` with a name to read
// the body (and `skill` with a name and file to read a bundled reference).
//
// Search paths, first match wins: $CODEZ_SKILLS (colon-separated), ./.codez/skills,
// ~/.codez/skills.

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import type { Tool, ToolContext, ToolResult } from './registry.js';

export interface Skill {
  name: string;
  description: string;
  dir: string;
  body: string;
}

function parseFrontMatter(text: string): { meta: Record<string, string>; body: string } {
  if (!text.startsWith('---')) return { meta: {}, body: text };
  const end = text.indexOf('\n---', 3);
  if (end === -1) return { meta: {}, body: text };
  const raw = text.slice(3, end).trim();
  const meta: Record<string, string> = {};
  for (const line of raw.split('\n')) {
    const match = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line.trim());
    if (match) meta[match[1]!] = match[2]!.replace(/^["']|["']$/g, '');
  }
  return { meta, body: text.slice(end + 4).trim() };
}

export function skillDirs(workdir: string): string[] {
  const dirs = (process.env.CODEZ_SKILLS ?? '')
    .split(':')
    .map((d) => d.trim())
    .filter(Boolean);
  dirs.push(resolve(workdir, '.codez', 'skills'), join(homedir(), '.codez', 'skills'));
  return dirs;
}

export function loadSkills(workdir: string): Skill[] {
  const skills: Skill[] = [];
  const seen = new Set<string>();
  for (const dir of skillDirs(workdir)) {
    if (!existsSync(dir)) continue;
    for (const entry of readdirSync(dir)) {
      const skillDir = join(dir, entry);
      const file = join(skillDir, 'SKILL.md');
      if (!existsSync(file) || !statSync(skillDir).isDirectory()) continue;
      const { meta, body } = parseFrontMatter(readFileSync(file, 'utf8'));
      const name = meta.name ?? entry;
      if (seen.has(name)) continue;
      seen.add(name);
      skills.push({ name, description: meta.description ?? '', dir: skillDir, body });
    }
  }
  return skills.sort((a, b) => a.name.localeCompare(b.name));
}

/** the one-line index that goes into the system prompt */
export function skillIndex(skills: Skill[]): string {
  if (skills.length === 0) return '';
  return [
    'Skills are playbooks you can load by name with the `skill` tool. Load one before',
    'working on a matching problem; it is cheaper than rediscovering it.',
    ...skills.map((s) => `- ${s.name}: ${s.description}`),
  ].join('\n');
}

export function skillTool(skills: Skill[]): Tool {
  return {
    name: 'skill',
    description:
      'Read a skill playbook by name (returns its full instructions). Pass `file` to read a bundled reference file inside the skill directory instead.',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'skill name from the list in your instructions' },
        file: { type: 'string', description: 'optional path inside the skill directory' },
      },
      required: ['name'],
    },
    async run(args: Record<string, unknown>, _ctx: ToolContext): Promise<ToolResult> {
      const wanted = String(args.name ?? '');
      const skill = skills.find((s) => s.name === wanted);
      if (!skill) {
        return {
          content: `no skill named ${wanted}. available: ${skills.map((s) => s.name).join(', ') || '(none)'}`,
          isError: true,
        };
      }
      if (args.file) {
        const target = resolve(skill.dir, String(args.file));
        if (!target.startsWith(skill.dir)) return { content: 'path escapes the skill directory', isError: true };
        if (!existsSync(target)) return { content: `no such file in ${skill.name}: ${args.file}`, isError: true };
        return { content: readFileSync(target, 'utf8') };
      }
      return { content: `# ${skill.name}\n\n${skill.body}` };
    },
  };
}
