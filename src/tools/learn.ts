// The `learn` tool — how the agent writes to cross-session memory.
//
// Three things are worth remembering, and they are separate on purpose:
//
//   experience  an approach and what it produced, for one class of problem.
//               Recorded after a test either worked or did not, so the next
//               run starts with a ranked list instead of a blank page.
//   technique   a short reusable procedure, independent of any one target.
//   target      what a specific host is: its stack, confirmed findings and
//               dead ends, so a second visit does not repeat the first.
//
// The model decides what to write. Nothing here judges correctness — the verify
// tool already decided that; this tool only records it as evidence.

import type { Tool, ToolContext, ToolResult } from './registry.js';
import type { LearningMemory } from '../store/learning.js';

export function learningTools(memory: LearningMemory): Tool[] {
  const learn: Tool = {
    name: 'learn',
    description:
      'Write to your persistent memory, which survives across sessions. Use it after any test you ran: record what you tried and whether it worked (action=experience), save a reusable procedure you would want next time (action=technique), or note what a host is and what failed against it (action=target). Later sessions read this back and start from your results instead of from nothing.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', description: 'experience | technique | target' },
        // experience
        fingerprint: {
          type: 'string',
          description:
            'experience: the class of problem, as stack|vuln-class — e.g. "php+mysql|sqli", "node+express|idor", "nginx|path-traversal". Keep the vocabulary stable so it matches later.',
        },
        approach: { type: 'string', description: 'experience: what you actually tried, one line' },
        outcome: { type: 'string', description: 'experience: what happened — the signal, the status, the payload that landed' },
        worked: { type: 'boolean', description: 'experience/technique: did it work' },
        // technique
        situation: { type: 'string', description: 'technique: when to use this, one line' },
        steps: { type: 'string', description: 'technique: the procedure, compact' },
        // target
        host: { type: 'string', description: 'target: hostname' },
        profile: { type: 'string', description: 'target: stack / server / framework observed' },
        finding: { type: 'string', description: 'target: a confirmed finding, one line' },
        deadEnd: { type: 'string', description: 'target: something that did not work, so it is not retried' },
      },
      required: ['action'],
    },
    async run(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
      const action = String(args.action ?? '');

      if (action === 'experience') {
        const fingerprint = String(args.fingerprint ?? '').trim();
        const approach = String(args.approach ?? '').trim();
        if (!fingerprint || !approach) return { content: 'experience needs fingerprint and approach', isError: true };
        memory.recordExperience({
          fingerprint,
          approach,
          outcome: String(args.outcome ?? ''),
          worked: args.worked === true,
        });
        ctx.log.append('memory.write', { action, fingerprint, approach, worked: args.worked === true });
        const ranked = memory.experienceFor(fingerprint, 4);
        return {
          content: [
            `recorded for ${fingerprint}`,
            ...ranked.map((e) => `  ${(e.score * 100).toFixed(0)}% · ${e.approach} (${e.success}/${e.attempts})`),
          ].join('\n'),
        };
      }

      if (action === 'technique') {
        const situation = String(args.situation ?? '').trim();
        const steps = String(args.steps ?? '').trim();
        if (!situation || !steps) return { content: 'technique needs situation and steps', isError: true };
        memory.recordTechnique({ situation, steps, worked: args.worked !== false });
        ctx.log.append('memory.write', { action, situation });
        return { content: `technique saved: when ${situation} → ${steps.slice(0, 120)}` };
      }

      if (action === 'target') {
        const host = String(args.host ?? '').trim();
        if (!host) return { content: 'target needs host', isError: true };
        memory.noteTarget(host, {
          profile: args.profile ? String(args.profile) : undefined,
          finding: args.finding ? String(args.finding) : undefined,
          deadEnd: args.deadEnd ? String(args.deadEnd) : undefined,
        });
        ctx.log.append('memory.write', { action, host });
        const history = memory.targetHistory(host);
        return {
          content: history
            ? [
                `${host} · visit ${history.visits}`,
                history.profile && `stack: ${history.profile}`,
                history.findings && `found: ${history.findings}`,
                history.deadEnds && `dead ends: ${history.deadEnds}`,
              ]
                .filter(Boolean)
                .join('\n')
            : `recorded ${host}`,
        };
      }

      return { content: 'action must be experience | technique | target', isError: true };
    },
  };

  return [learn];
}
