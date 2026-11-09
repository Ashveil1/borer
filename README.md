# codez

An autonomous security-testing agent harness. The model does the hunting; `codez` gives it
the primitives, the memory and the feedback loop that make hunting possible at all.

```
codez run "find vulnerabilities in example.com" --scope scope.yaml
```

No bundled scanners, no wrapper around someone else's fuzzer. The agent reads, writes, runs
its own scripts, sends its own HTTP, and proves what it finds. The harness supplies four
things a general-purpose agent does not:

1. **A scope gate that is code, not prompt.** Every request — including ones made by `curl`
   or a script the model wrote — passes through one gate. Out of scope is refused, logged
   and reported back as a refusal, not as an invitation to retry with a trick.
2. **Memory that survives compaction.** Notes, artifacts and a full event log live on disk.
   The context window is a view, never the source of truth.
3. **Verification before reporting.** `verify` re-runs the PoC and measures reproducibility;
   `report` refuses to invent a CVSS score it cannot compute.
4. **A system prompt that stays out of the way.** Who you are, what you have, obey the
   operator. No workflow, no checklist, no tool ordering, no caution boilerplate.

## Install

```bash
git clone <repo> && cd codez
npm install
cp .env.example .env      # then fill in a provider
npm run build
npm link                  # gives you the `codez` command
```

`codez` needs Node >= 22 (uses `node:sqlite`, `fetch`, `node:http2`). No native dependencies.

## Provider config

Any OpenAI-compatible endpoint works — OpenAI, Azure, OpenRouter, vLLM, Ollama, LM Studio,
or a company gateway. One profile per endpoint; profiles form a fallback chain, tried in order.

```ini
CODEZ_PROVIDER_1_NAME=primary
CODEZ_PROVIDER_1_BASE_URL=https://api.openai.com/v1
CODEZ_PROVIDER_1_MODEL=gpt-5
CODEZ_PROVIDER_1_API_KEY=sk-...
CODEZ_PROVIDER_1_CONTEXT=272000        # optional; detected from /models or the model name

CODEZ_PROVIDER_2_NAME=backup
CODEZ_PROVIDER_2_BASE_URL=https://gateway.internal/v1
CODEZ_PROVIDER_2_MODEL=deepseek-v4
CODEZ_PROVIDER_2_API_KEY=...
```

Config lookup order (first existing file wins, override with `CODEZ_ENV`):
`./.env` → `./.codez.env` → `~/.config/codez/.env` → `~/.config/codez/env` → `~/.codez.env` →
the `.env` next to the installed package. So `codez` works from any directory.

Context window resolution order: `CODEZ_PROVIDER_n_CONTEXT` → `/models` catalogue →
model-name table → 32768 with a warning.

## Scope

Without a scope file, **every network call is refused**.

```yaml
asserted_by: operator
include:
  hosts: ["*.example.com", "api.example.com:8443"]
  cidrs: ["203.0.113.0/28"]
  ports: [80, 443]
  methods: [GET, POST, PUT, PATCH]
exclude:
  hosts: ["payments.example.com"]
  paths: ["/admin/destructive/*"]
limits:
  max_requests: 5000
  soft_stop_errors: 20
aggression:
  default: active            # read | active | destructive
  hosts:
    "staging.example.com": destructive
data:
  evidence_records: 3
```

Enforcement levels:

| level | covers | mechanism |
|---|---|---|
| L1 | `http`, `net` | in-process check before connect, DNS resolved and pinned (anti-rebinding) |
| L2 | `bash`, child processes | `HTTP_PROXY`/`HTTPS_PROXY` → in-process CONNECT proxy that applies the same gate |

L2 caveat: a statically linked binary that ignores proxy env vars can escape. Closing that
needs a network namespace or iptables owner-match, which is not in v1.

Engagements without a scope require an explicit typed confirmation:

```bash
codez run "..." --no-scope --i-confirm="I ACCEPT RESPONSIBILITY"
```

## Commands

```bash
codez run "<task>" --scope scope.yaml [--workdir DIR] [--profile NAME]
codez chat --scope scope.yaml            # interactive, state carries across turns
codez run "<task>" --resume --run-dir <id>   # continue a previous run
```

Signals: create `runs/<id>/STOP` or send SIGTERM to stop after the current turn.

## Tools

Primitives: `bash`, `read`, `write`, `edit`, `ls`, `glob`, `grep`.

Purpose-built for hunting:

| tool | what it is for |
|---|---|
| `http` | full-control client: any method/headers/body, redirect control, TLS toggle, timings, body spilled to artifacts |
| `net` | raw TCP/UDP, optional TLS wrap, read-until-pattern — for protocols that are not HTTP |
| `recall` | page, grep or byte-slice any past output; nothing is ever lost |
| `notes` | the agent's structured knowledge base (asset/endpoint/param/hypothesis/finding/credential/fact) with full-text search and links |
| `diff` | structural baseline-vs-payload comparison with similarity score |
| `transform` | url/base64/hex/hash/hmac/jwt/gzip/html/charset/caesar |
| `mutate` | deterministic payload variant generator (rules + wrapper contexts) |
| `job` | background processes with tail/poll/kill — long work no longer blocks a turn |
| `session` | snapshot and fork a run to explore two hypotheses in parallel |
| `verify` | re-run a PoC N times, check determinism, pass/fail |
| `report` | validated finding + CVSS 3.1 score + markdown in `reports/` |
| `scope` | introspect the engagement and what has been refused |
| `finish` | end the run with a summary; the model decides when it is done |

## How the context stays coherent

- Tool output over `inlineBudget` (8 KB) goes to an artifact; the model sees an id, size and
  preview, and can page it back.
- Notes are the model's own writing, not a harness summary. Compaction folds early turns and
  re-injects a digest of what exists on disk, so nothing is lost and nothing is invented.
- Compaction triggers at 80% of the window, only at turn boundaries, so the prompt prefix
  stays byte-stable and prefix caching keeps working.
- Token usage comes from the provider. When a gateway sends no usage chunk, it is estimated
  and marked `estimated: true` in the log.

## Run artifacts

```
runs/<id>/
  events.jsonl     every message, tool call, result, denial, usage
  http.jsonl       every request that actually left the box
  state.db         notes, artifacts index, findings, jobs (SQLite + FTS)
  artifacts/       full bodies, file dumps, oversized tool output
  tmp/             shell logs
  reports/         finding markdown
  summary.md       what the model said it did
```

## Development

```bash
npm run typecheck
npm test                       # unit tests for gate, cvss, artifacts, notes, mutate
node tests/lab/server.mjs 8080 # deliberately vulnerable local target
```

## Status

v0.1. Working: agent loop, streaming provider with fallback chain, scope gate (L1+L2),
13 tools, notes/FTS, artifacts, compaction, verification, reporting, resume, background jobs,
notifications. Not yet: web search, codebase-wide indexing, L3 isolation, multi-agent teams,
web UI.

## Licence

GPLv3. See `LICENSE`.
