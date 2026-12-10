import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import { installChromeStub, sendMessage } from './helpers/chrome-stub.js';

installChromeStub();

const storage = await import('../lib/storage.js');
const logger = await import('../lib/logger.js');
const { Action } = await import('../lib/messaging.js');

await import('../service-worker.js');

beforeEach(async () => {
  installChromeStub();
  storage.__resetCacheForTests();
  logger.__resetLoggerForTests();
  await chrome.storage.local.set({ ...storage.DEFAULT_SETTINGS, logLevel: 'off' });
  storage.__resetCacheForTests();
});

describe('Mesaj gonderici yetki dogrulamasi', () => {
  const webSender = { id: 'ghosttrace-test', tab: { id: 1, incognito: false }, url: 'https://evil.example/page' };

  test('content script yalnizca izin verilen content eylemlerini cagirabilir', async () => {
    const settingsRes = await sendMessage({ action: Action.GET_CONTENT_SETTINGS }, webSender);
    assert.equal(typeof settingsRes.stripTrackingParams, 'boolean');

    const tpRes = await sendMessage(
      { action: Action.REPORT_THIRD_PARTY, parent: 'evil.example', hosts: ['tracker.net'] },
      webSender
    );
    assert.equal(tpRes.success, true);
  });

  test('content script ayricalikli UI/yonetim eylemlerini cagirinca reddedilir', async () => {
    const privileged = [
      { action: Action.FACTORY_RESET },
      { action: Action.GET_ALL_STORED_DOMAINS },
      { action: Action.GET_LOGS },
      { action: Action.SET_RULE, domain: 'evil.example', type: 'white' },
      { action: Action.PURGE_ALL_NON_WHITELIST }
    ];
    for (const msg of privileged) {
      const res = await sendMessage(msg, webSender);
      assert.equal(res.success, false, `${msg.action} reddedilmeliydi`);
      assert.equal(res.error, 'UNAUTHORIZED_SENDER');
    }
  });

  test('sekmede acilan options sayfasi ayricalikli eylemleri cagirabilir', async () => {
    const optionsSender = {
      id: 'ghosttrace-test',
      tab: { id: 2, incognito: false },
      url: chrome.runtime.getURL('options/options.html')
    };
    const res = await sendMessage({ action: Action.GET_LOGS }, optionsSender);
    assert.equal(res.success, true);
  });

  test('farkli eklenti kimliginden gelen tum mesajlar reddedilir', async () => {
    const foreignSender = {
      id: 'other-extension',
      url: chrome.runtime.getURL('popup/popup.html')
    };
    const res1 = await sendMessage({ action: Action.GET_CONTENT_SETTINGS }, foreignSender);
    assert.equal(res1.success, false);
    assert.equal(res1.error, 'UNAUTHORIZED_SENDER');

    const res2 = await sendMessage({ action: Action.GET_LOGS }, foreignSender);
    assert.equal(res2.success, false);
    assert.equal(res2.error, 'UNAUTHORIZED_SENDER');
  });
});
