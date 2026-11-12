import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseTarget, looksLikeTarget } from '../src/scope/target.js';

test('target: full URL with port locks host and port', () => {
  const t = parseTarget('http://127.0.0.1:8080')!;
  assert.ok(t);
  assert.equal(t.host, '127.0.0.1');
  assert.deepEqual(t.ports, [8080]);
  assert.equal(t.label, 'http://127.0.0.1:8080');
  assert.deepEqual(t.scope.include, { hosts: ['127.0.0.1'], ports: [8080] });
  assert.equal(t.scope.asserted_by, 'operator (target argument)');
});

test('target: https URL defaults to port 443', () => {
  const t = parseTarget('https://lab.example.com/')!;
  assert.equal(t.host, 'lab.example.com');
  assert.deepEqual(t.ports, [443]);
});

test('target: bare host with a dot gets ports 80 and 443', () => {
  const t = parseTarget('example.com')!;
  assert.deepEqual(t.ports, [80, 443]);
});

test('target: host:port without scheme', () => {
  const t = parseTarget('10.0.0.5:8443')!;
  assert.deepEqual(t.ports, [8443]);
  assert.equal(t.label, 'http://10.0.0.5:8443');
});

test('target: rejects bare words, empty strings and bad ports', () => {
  assert.equal(parseTarget('hunt the admin panel'), null);
  assert.equal(parseTarget(''), null);
  assert.equal(parseTarget('host:99999'), null);
  assert.equal(parseTarget('http://'), null);
});

test('looksLikeTarget: URLs and host:port yes, prose no', () => {
  assert.ok(looksLikeTarget('http://127.0.0.1:8080'));
  assert.ok(looksLikeTarget('10.0.0.5:8443'));
  assert.ok(looksLikeTarget('example.com'));
  assert.ok(!looksLikeTarget('probe the login form thoroughly'));
  assert.ok(!looksLikeTarget('server'));
});
