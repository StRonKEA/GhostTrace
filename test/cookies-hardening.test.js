import { test, describe, beforeEach, mock } from 'node:test';
import assert from 'node:assert/strict';

import { installChromeStub, makeCookie } from './helpers/chrome-stub.js';

let stub = installChromeStub();

const { removeCookies } = await import('../lib/cookies.js');

beforeEach(() => {
  stub = installChromeStub();
});

describe('Cerez silme sertlestirme ve IPC azaltma', () => {
  test('AMBIGUOUS_PROTECTED_COOKIE ambiguousOnly isaretler ve retry alarmi kurmaz', async () => {
    const target = makeCookie({ domain: 'sub.example.com', name: 'sid', path: '/' });
    const protectedParent = makeCookie({ domain: '.example.com', name: 'sid', path: '/' });
    stub._state.cookies.push(target, protectedParent);

    const outcome = await removeCookies([target], {
      shouldPreserve: (c) => c.domain === '.example.com'
    });

    assert.equal(outcome.count, 0);
    assert.equal(outcome.failed, 1);
    assert.equal(outcome.ambiguousOnly, true);
    assert.equal(outcome.failures[0].reason, 'AMBIGUOUS_PROTECTED_COOKIE');
    assert.equal(stub._state.cookies.length, 2);
  });

  test('shouldPreserve varken ayni filtre icin chrome.cookies.getAll iki kez cagrilmaz', async () => {
    const target = makeCookie({ domain: 'example.com', name: 'track', path: '/', secure: true });
    stub._state.cookies.push(target);

    let getAllCalls = 0;
    const origGetAll = chrome.cookies.getAll.bind(chrome.cookies);
    mock.method(chrome.cookies, 'getAll', async (filter) => {
      getAllCalls++;
      return origGetAll(filter);
    });

    const outcome = await removeCookies([target], {
      shouldPreserve: () => false
    });

    assert.equal(outcome.count, 1);
    // 1 oncesi (koruma + before tek cagri) + 1 sonrasi (silme teyidi) = 2
    assert.equal(getAllCalls, 2);
  });
});
