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
