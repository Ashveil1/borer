# MCP servers and skills

Two extension points. Neither can shadow a native tool, and neither is required.

## MCP

Any MCP server works — stdio or streamable HTTP. Configure in `codez.config.yaml`
(searched: `./codez.config.yaml`, `./.codez/config.yaml`, `~/.config/codez/config.yaml`):

```yaml
mcp:
  servers:
    - name: fs
      command: npx
      args: ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"]
      env: { TZ: UTC }
      optional: true
    - name: remote
      url: https://example.com/mcp
```

Its tools appear to the model as `mcp__<server>__<tool>` with the server's own
JSON schema. A server that fails to start prints a warning and is skipped; it
never takes the session down. The client is ~150 lines of JSON-RPC over
newline-delimited stdio — no SDK, no dependency.

## Skills

A skill is a directory with `SKILL.md` and YAML front matter:

```markdown
---
name: sqli-probing
description: Confirm SQL injection safely — error-based first, then boolean.
---
Body: the playbook.
```

Directories searched, first match wins: `$CODEZ_SKILLS` (colon separated),
`./.codez/skills`, `~/.codez/skills`.

Progressive disclosure: only `name: description` enters the system prompt, so a
hundred skills cost a hundred lines. The model calls `skill` with a name to read
the body, or `skill` with `name` plus `file` to read a bundled reference.

## Memory — getting better with use

`~/.codez/memory.db` (override with `CODEZ_MEMORY`) survives every run. Three
tables, all written by the model through the `learn` tool and read back into the
system prompt of later sessions:

| table | what it holds | how it is ranked |
|---|---|---|
| `experience` | an approach and its outcome, keyed by `stack\|vuln-class` | `(success+1)/(attempts+2)` — one lucky hit is not a proven technique |
| `techniques` | reusable procedures, target independent | same score; failing ones fall out of the brief |
| `targets` | per-host stack, confirmed findings, dead ends | shown only for the host a task names |

Each session prints what it already knows:

```
memory: 12 experiment(s), 4 technique(s), 3 host profile(s) — 9 confirmed
```

and the prompt gets a `<memory>` block plus, when the task names a host, a
`<target-history>` block listing what was already found there and what not to
retry. A technique's score decays as it fails, so stale advice sinks on its own.

## Lifecycle — started and stopped with the session

A stdio MCP server is codez's child: it starts with the session and dies with
it. Some servers need a companion daemon on a fixed port (browse's relay on
19988). Declare it and codez owns it too:

```yaml
mcp:
  servers:
    - name: browse
      command: browse
      args: ["mcp"]
      relay:
        command: browse
        args: ["serve"]
        port: 19988
```

On startup codez probes the port: if nothing answers it starts the relay and
waits for the port; if something is already there it reuses it and leaves it
running on exit. Either way `codez` cleans up after itself — start a session,
quit, and nothing is left listening.
