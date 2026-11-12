import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EngagementGate } from '../src/scope/gate.js';
import { ArtifactStore } from '../src/context/artifacts.js';
import { Store } from '../src/store/db.js';
import { scoreCvss31 } from '../src/tools/evidence.js';
import { mutateTool } from '../src/tools/net.js';

test('open mode allows anything and records what was reached', async () => {
  const g = new EngagementGate();
  const decision = await g.check({ url: 'https://anything.example.org:8443/x', method: 'DELETE' });
  assert.equal(decision.ok, true);
  assert.equal(g.reached.get('anything.example.org'), 1);
  assert.equal(g.requestsMade, 1);

  // non-web protocols stay impossible — the transport only speaks http(s)
  const bad = await g.check({ url: 'ftp://files.example.org/x', method: 'GET' });
  assert.equal(bad.ok, false);

  // malformed input is rejected, but never a target
  assert.equal((await g.check({ url: 'not a url' })).ok, false);
});

test('open mode counts every hit on the same host', async () => {
  const g = new EngagementGate();
  await g.check({ url: 'http://example.com/a' });
  await g.check({ url: 'http://example.com/b' });
  assert.equal(g.reached.get('example.com'), 2);
  assert.equal(g.requestsMade, 2);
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
