# codez

An autonomous security-testing agent harness. The model does the hunting; `codez` gives it the
primitives, the memory and the feedback loop that make hunting possible at all.

```
codez                                  # interactive chat in a full-screen TUI
codez run "find vulnerabilities in 10.0.0.5:8080"
codez run "hunt" --resume               # pick up the newest session here
```

No bundled scanners, no wrapper around someone else's fuzzer. The agent reads, writes, runs its
own scripts, sends its own HTTP, and proves what it finds. The harness supplies what a
general-purpose agent does not:

1. **An audit trail that cannot be talked out of.** Every `http` call and every child process
   request goes through one observer and lands in `http.jsonl`. The record is the deliverable.
2. **Memory across sessions.** Notes, artifacts and a full event log live on disk; `~/.codez/memory.db`
   keeps what worked and what did not, so the tenth run on a stack starts where the ninth ended.
3. **Verification before reporting.** `verify` re-runs the PoC and measures reproducibility;
   `report` refuses to invent a CVSS score it cannot compute.
4. **A system prompt that stays out of the way.** Who you are, what you have, obey the operator.
   No workflow, no checklist, no tool ordering.

## Install

```bash
git clone <repo> && cd codez-ts
npm install
cp .env.example .env      # then fill in a provider
npm run build
npm link                  # gives you the `codez` command
```

Needs Node >= 22 (`node:sqlite`, `fetch`). No native dependencies.

## Provider config

Any OpenAI-compatible endpoint works — OpenAI, Azure, OpenRouter, vLLM, Ollama, LM Studio, or a
company gateway. One profile per endpoint; profiles form a fallback chain, tried in order.

```ini
CODEZ_PROVIDER_1_NAME=primary
CODEZ_PROVIDER_1_BASE_URL=https://api.openai.com/v1
CODEZ_PROVIDER_1_MODEL=gpt-5
CODEZ_PROVIDER_1_API_KEY=sk-...
CODEZ_PROVIDER_1_CONTEXT=272000        # optional; detected from /models or the model name
```

Config lookup order (first existing file wins, override with `CODEZ_ENV`):
`./.env` → `./.codez.env` → `~/.config/codez/.env` → `~/.config/codez/env` → `~/.codez.env` →
the `.env` next to the installed package. `codez` therefore works from any directory.

## Targets and the audit trail

Naming a host is the model's judgement, not a parser's: you say what you want in prose and the
model decides which hosts that implies. Nothing is sniffed out of your message.

Every request is recorded. `http.jsonl` holds what left the box; the `scope` tool reports what
has been reached so far. Requests through child processes (`curl`, a script the model wrote)
are captured too, by an in-process CONNECT proxy wired in through `HTTP_PROXY`/`HTTPS_PROXY`.

Caveat: a statically linked binary that ignores proxy env vars can escape the proxy. Closing
that needs a network namespace, which is not in v1.

## Commands

```bash
codez                                   # chat
codez run "<task>"                      # autonomous, exits when done
codez --resume [--run-dir <id>]         # continue a run
codez hunt --targets targets.txt        # unattended queue, one run per target
```

In chat: `/resume` lists, resumes, archives or deletes sessions; `/usage`, `/help`, `/quit`.
Ctrl-C interrupts at the turn boundary, twice within 2s quits.

Signals: create `runs/<id>/STOP` or send SIGTERM to stop after the current turn.

## Tools

Primitives: `bash`, `read`, `write`, `edit`, `ls`, `glob`, `grep`.

Purpose-built for hunting:

| tool | what it is for |
|---|---|
| `http` | full-control client: any method/headers/body, redirect control, TLS toggle, timings, body spilled to artifacts |
| `net` | raw TCP/UDP, optional TLS wrap, read-until-pattern — for protocols that are not HTTP |
| `recall` | page, grep or byte-slice any past output; nothing is ever lost |
| `notes` | structured knowledge base (asset/endpoint/param/hypothesis/finding/credential/fact) with full-text search and links |
| `diff` | structural baseline-vs-payload comparison with similarity score |
| `transform` | url/base64/hex/hash/hmac/jwt/gzip/html/charset/caesar |
| `mutate` | deterministic payload variant generator (rules + wrapper contexts) |
| `job` | background processes with tail/poll/kill — long work no longer blocks a turn |
| `session` | snapshot and fork a run to explore two hypotheses in parallel |
| `verify` | re-run a PoC N times, check determinism, pass/fail |
| `report` | validated finding + CVSS 3.1 score + markdown in `reports/` |
| `learn` | write to cross-session memory: experience, technique, target history |
| `skill` | load a playbook from `.codez/skills/<name>/SKILL.md` |
| `finish` | end the run with a summary; the model decides when it is done |

Plus every tool of every configured MCP server, as `mcp__<server>__<tool>`.

## Extending

### MCP servers

`codez.config.yaml` (searched in `~/.config/codez/`, `./.codez/`, `./`; servers merge, later
files win):

```yaml
mcp:
  servers:
    - name: browse
      command: browse
      args: ["mcp"]
      relay:                          # optional companion daemon on a fixed port
        command: browse
        args: ["serve"]
        port: 19988
```

The server process starts with the session and dies with it. A declared relay is probed first:
already listening means reuse and leave alone, otherwise codez starts it and stops it on exit.

### Skills

```markdown
---
name: sqli-probing
description: Confirm SQL injection safely — error-based first, then boolean.
---
Order of tests: ...
```

Directories searched: `$CODEZ_SKILLS`, `./.codez/skills`, `~/.codez/skills`. Only name and
description enter the system prompt; the body loads on demand through the `skill` tool.

### Memory

`~/.codez/memory.db` (override with `CODEZ_MEMORY`) survives every run: ranked techniques,
approach outcomes by `stack|vuln-class`, and per-host history. Each session prints what it
already knows:

```
memory: 12 experiment(s), 4 technique(s), 3 host profile(s) — 9 confirmed
```

Scores use `(success+1)/(attempts+2)`, so a technique that stops working sinks out of the brief
on its own.

## How the context stays coherent

- Tool output over `inlineBudget` (8 KB) goes to an artifact; the model sees an id, size and
  preview, and can page it back.
- Notes are the model's own writing, not a harness summary. Compaction folds early turns and
  re-injects a digest of what exists on disk.
- Compaction triggers at 80% of the window, only at turn boundaries, so the prompt prefix stays
  byte-stable and prefix caching keeps working.
- Token usage comes from the provider. When a gateway sends no usage chunk it is estimated and
  marked `estimated: true`.

## Run artifacts

```
runs/<id>/
  events.jsonl     every message, tool call, result, usage
  http.jsonl       every request that actually left the box
  messages.json    the transcript, which is what /resume reloads
  state.db         notes, artifacts index, findings, jobs (SQLite + FTS)
  artifacts/       full bodies, file dumps, oversized tool output
  reports/         finding markdown
  summary.md       what the model said it did
```

## Development

```bash
npm run typecheck
npm test                       # gate, cvss, artifacts, notes, mutate, target parsing
npm run build                  # bin/codez runs from dist/, so build before testing
node tests/lab/server.mjs 8080 # deliberately vulnerable local target
```

The TUI is hand-written ANSI over stdin/stdout — no dependency, no framework.

## Status

v0.1. Working: agent loop, streaming provider with fallback chain, audit trail with a proxy for
child processes, 15 tools, MCP, skills, cross-session memory, notes/FTS, artifacts, compaction,
verification, reporting, `/resume`, background jobs, notifications. Not yet: L3 isolation (raw
sockets or static binaries that ignore the proxy), codebase-wide indexing, multi-agent teams.

## Licence

GPLv3. See `LICENSE`.
