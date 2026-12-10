import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDomainScope } from '../lib/domain.js';
import { chunked, createOpenHostMatcher } from '../lib/purge/context.js';

test('acik host dizini eski kapsam kontroluyle ayni kararlari verir', () => {
  const hosts = ['mail.example.com', 'www.example.net', 'alice.github.io',
    '127.0.0.1', 'localhost', 'deep.sub.example.co.uk'];
  const matches = createOpenHostMatcher(hosts);
  const candidates = [...hosts, 'example.com', 'other.example.com', 'example.net',
    'github.io', 'bob.github.io', 'com', 'co.uk', 'example.co.uk',
    '0.0.1', 'other.test', '', 'chrome://settings', 'https://EXAMPLE.com/path'];
  for (const candidate of candidates) {
    const scope = createDomainScope(candidate);
    assert.equal(matches(candidate), Boolean(scope && hosts.some(host => scope.matches(host))), candidate);
  }
});

test('buyuk oturum dizini kaynak sekmeleri her sorguda yeniden dolasmaz', () => {
  let visits = 0;
  const hosts = { *[Symbol.iterator]() {
    for (let i = 0; i < 500; i++) { visits++; yield `sub.site${i}.com`; }
  } };
  const matches = createOpenHostMatcher(hosts);
  for (let i = 0; i < 20000; i++) {
    assert.equal(matches(`https://site${i % 1000}.com/page${i}`), i % 1000 < 500);
  }
  assert.equal(visits, 500);
});

test('silme gruplari tum listeyi bastan kopyalamaz', () => {
  const items = Array.from({ length: 100000 }, (_, i) => i);
  let copied = 0;
  const source = { length: items.length, slice(start, end) {
    copied += Math.min(end, items.length) - start;
    return items.slice(start, end);
  } };
  const groups = chunked(source, 200);
  assert.equal(copied, 0);
  assert.deepEqual(groups.next().value, items.slice(0, 200));
  assert.equal(copied, 200);
  groups.return();
  assert.equal(copied, 200);
  assert.deepEqual([...chunked([1, 2, 3, 4, 5], 2)], [[1, 2], [3, 4], [5]]);
  assert.throws(() => [...chunked([1], 0)], RangeError);
});
