import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hostMatches, ScopeGate } from '../src/scope/gate.js';
import { ArtifactStore } from '../src/context/artifacts.js';
import { Store } from '../src/store/db.js';
import { scoreCvss31 } from '../src/tools/evidence.js';
import { mutateTool } from '../src/tools/net.js';

const scopeFixture = `
include:
  hosts: ["127.0.0.1", "*.lab.test"]
  cidrs: ["127.0.0.0/8"]
  ports: [8080, 443]
  methods: [GET, POST]
exclude:
  hosts: ["status.lab.test"]
  paths: ["/admin/destructive/*"]
aggression:
  default: active
  hosts:
    "127.0.0.1": destructive
`;

function gate(): ScopeGate {
  const dir = mkdtempSync(join(tmpdir(), 'codez-scope-'));
  const file = join(dir, 'scope.yaml');
  writeFileSync(file, scopeFixture);
  // these exercise the allowlist semantics, which now live in strict mode
  return new ScopeGate({ scopePath: file, mode: 'strict' });
}

test('host patterns: wildcard is subdomain-only, apex matches itself', () => {
  assert.equal(hostMatches('*.example.com', 'api.example.com'), true);
  assert.equal(hostMatches('*.example.com', 'example.com'), false);
  assert.equal(hostMatches('example.com', 'example.com'), true);
  assert.equal(hostMatches('example.com', 'api.example.com'), true);
  assert.equal(hostMatches('127.0.0.1', '127.0.0.1'), true);
  assert.equal(hostMatches('api.example.com:443', 'api.example.com'), true);
});

test('gate allows in-scope host+port and reports per-host aggression', async () => {
  const g = gate();
  const decision = await g.check({ url: 'http://127.0.0.1:8080/profile?id=1', method: 'GET' });
  assert.equal(decision.ok, true);
  assert.equal(decision.aggression, 'destructive');
});

test('gate denies out-of-scope port, method, host and excluded path', async () => {
  const g = gate();
  assert.equal((await g.check({ url: 'http://127.0.0.1:9999/', method: 'GET' })).ok, false);
  assert.equal((await g.check({ url: 'http://127.0.0.1:8080/', method: 'DELETE' })).ok, false);
  assert.equal((await g.check({ url: 'https://evil.test/', method: 'GET' })).ok, false);
  assert.equal(
    (await g.check({ url: 'http://status.lab.test:443/x', method: 'GET' })).ok,
    false,
  );
});

test('open mode (the default) allows anything and records what was reached', async () => {
  const g = new ScopeGate({});
  const decision = await g.check({ url: 'https://anything.example.org:8443/x', method: 'DELETE' });
  assert.equal(decision.ok, true);
  assert.equal(g.reached.get('anything.example.org'), 1);
  // non-web protocols stay impossible — the transport only speaks http(s)
  const bad = await g.check({ url: 'ftp://files.example.org/x', method: 'GET' });
  assert.equal(bad.ok, false);
});

test('strict mode requires an explicit scope', () => {
  assert.throws(() => new ScopeGate({ mode: 'strict' }), /strict mode needs a scope/);
  const open = new ScopeGate({ noScopeConfirmed: true });
  assert.equal(open.noScope, true);
});

test('soft-stop closes a host after repeated failures', async () => {
  const g = gate();
  for (let i = 0; i < 20; i++) g.recordFailure('127.0.0.1');
  const decision = await g.check({ url: 'http://127.0.0.1:8080/', method: 'GET' });
  assert.equal(decision.ok, false);
  assert.match(decision.reason ?? '', /soft-stopped/);
});

test('cvss 3.1 base score matches the spec for known vectors', () => {
  assert.equal(scoreCvss31('CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H')?.base, 9.8);
  assert.equal(scoreCvss31('CVSS:3.1/AV:N/AC:L/PR:N/UI:R/S:C/C:L/I:L/A:N')?.base, 6.1);
  assert.equal(scoreCvss31('CVSS:3.1/AV:L/AC:H/PR:H/UI:R/S:U/C:L/I:N/A:N')?.base, 1.8);
  assert.equal(scoreCvss31('CVSS:4.0/AV:N'), null);
});

test('artifacts keep overflow and can be paged back', () => {
  const dir = mkdtempSync(join(tmpdir(), 'codez-art-'));
  const store = new ArtifactStore({ dir });
  const text = Array.from({ length: 500 }, (_, i) => `line ${i} secret`).join('\n');
  const ref = store.put(text, 'http', 'big');
  assert.equal(ref.lines, 500);
  assert.equal(store.read(ref.id), text);
  assert.equal(store.slice(ref.id, 0, 4), 'line');
  const hits = store.grep(ref.id, 'line 42[0-9]', { max: 5 });
  assert.ok(hits && hits.length > 0, 'grep should find lines in the artifact');
});

test('notes survive as structured rows with full-text query', () => {
  const dir = mkdtempSync(join(tmpdir(), 'codez-db-'));
  const store = new Store(dir);
  store.putNote({ kind: 'endpoint', key: 'GET /profile', body: 'id parameter looks like an IDOR' });
  store.putNote({ kind: 'hypothesis', key: 'idor-profile', body: 'profile?id is reflected into the query' });
  assert.equal(store.queryNotes({ kind: 'endpoint' }).length, 1);
  const found = store.queryNotes({ text: 'idor' });
  assert.ok(found.length >= 1);
  assert.match(store.digest(), /endpoint=1/);
});

test('mutate is deterministic for a given seed', async () => {
  const args = { seed: "'", rules: ['case', 'url', 'traversal'], traversal_depth: 2, limit: 20 };
  const ctx = {
    artifacts: new ArtifactStore({ dir: mkdtempSync(join(tmpdir(), 'codez-m-')) }),
    settings: { inlineBudget: 8192 },
    log: { append() {}, appendHttp() {}, artifactMeta() {} },
    store: new Store(mkdtempSync(join(tmpdir(), 'codez-mdb-'))),
  } as never;
  const a = await mutateTool.run(args as never, ctx);
  const b = await mutateTool.run(args as never, ctx);
  assert.equal(a.content, b.content);
  assert.match(a.content, /\.\.\//);
});
