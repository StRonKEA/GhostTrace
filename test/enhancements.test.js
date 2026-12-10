import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import { installChromeStub, makeCookie, sendMessage } from './helpers/chrome-stub.js';

let chromeStub = installChromeStub();

const storage = await import('../lib/storage.js');
const logger = await import('../lib/logger.js');
const domain = await import('../lib/domain.js');
const rulesMod = await import('../lib/rules.js');
const privacy = await import('../lib/privacy.js');
const { Action } = await import('../lib/messaging.js');
const { ALARM_PURGE_PREFIX, ALARM_RESUME_PAUSE, MENU_WHITELIST } = await import('../lib/sw/constants.js');
const { syncTrackingParamRules } = await import('../lib/sw/dnr.js');
const { collectStoredDomains } = await import('../lib/sw/site-data.js');
const { getStorageEstimates, recordStorageEstimate } = await import('../lib/session-state.js');
const { removeCookie } = await import('../lib/cookies.js');
const { cancelScheduledPurge } = await import('../lib/sw/scheduler.js');

await import('../service-worker.js');

const settle = (ms = 20) => new Promise(resolve => setTimeout(resolve, ms));

async function setup({ cookies = [], history = [], downloads = [], tabs = [], rules = {}, settings = {} } = {}) {
  chromeStub = installChromeStub({ cookies, history, downloads, tabs });
  storage.__resetCacheForTests();
  logger.__resetLoggerForTests();
  await chrome.storage.local.set({
    ...storage.DEFAULT_SETTINGS,
    logLevel: 'off',
    rules,
    ...settings
  });
  storage.__resetCacheForTests();
}

describe('Paket 1–3 iyilestirmeleri', () => {
  beforeEach(async () => {
    await setup();
  });

  test('sag tik menusu miras alinan alt alan adi beyaz liste kuralini kaldirir', async () => {
    await setup({
      rules: {
        'example.com': rulesMod.normalizeRule('example.com', rulesMod.RuleType.WHITE, { subdomains: true })
      }
    });
    await chrome.contextMenus.onClicked._fire(
      { menuItemId: MENU_WHITELIST },
      { id: 1, url: 'https://mail.example.com/inbox', incognito: false }
    );
    await settle();
    const current = await storage.getRules();
    assert.equal(current['example.com'], undefined);
  });

  test('IMPORT_RULES ayarlari da ice aktarir ve replace/merge modlarini destekler', async () => {
    await setup({
      rules: {
        'old.com': rulesMod.normalizeRule('old.com', rulesMod.RuleType.WHITE)
      }
    });

    const mergeRes = await sendMessage({
      action: Action.IMPORT_RULES,
      mode: 'merge',
      rules: [{ domain: 'new.com', type: 'white', subdomains: true }],
      settings: { cleanDelay: 120, stripTrackingParams: false }
    });
    assert.equal(mergeRes.success, true);
    assert.equal(mergeRes.settingsImported, true);
    let current = await storage.getSettings();
    assert.ok(current.rules['old.com']);
    assert.ok(current.rules['new.com']);
    assert.equal(current.cleanDelay, 120);
    assert.equal(current.stripTrackingParams, false);

    const replaceRes = await sendMessage({
      action: Action.IMPORT_RULES,
      mode: 'replace',
      rules: [{ domain: 'only.com', type: 'white' }]
    });
    assert.equal(replaceRes.success, true);
    current = await storage.getSettings();
    assert.equal(current.rules['old.com'], undefined);
    assert.equal(current.rules['new.com'], undefined);
    assert.ok(current.rules['only.com']);
  });

  test('DELETE_SINGLE_COOKIE yalnizca secilen cerezi siler ve istatistigi gunceller', async () => {
    const keep = makeCookie({ name: 'session_id', domain: 'example.com' });
    const drop = makeCookie({ name: '_ga', domain: 'example.com' });
    await setup({ cookies: [keep, drop] });

    const res = await sendMessage({
      action: Action.DELETE_SINGLE_COOKIE,
      cookie: { name: '_ga', domain: 'example.com', path: '/', secure: false, storeId: '0' }
    });
    assert.equal(res.success, true);
    assert.equal(chromeStub._state.cookies.length, 1);
    assert.equal(chromeStub._state.cookies[0].name, 'session_id');
    const stats = await storage.getStats();
    assert.equal(stats.cookiesDeleted, 1);
  });

  test('yalnizca IndexedDB/depolama olcumu olan siteler Site Verileri listesinde gorunur', async () => {
    await recordStorageEstimate('https://storageonly.example', 4096);
    const { domains } = await collectStoredDomains();
    const item = domains.find(d => d.domain === 'storageonly.example');
    assert.ok(item);
    assert.equal(item.storageBytes, 4096);
  });

  test('stripTrackingParams si parametresini yalnizca YouTube/Spotify icin siler ve DNR kurallarini esler', async () => {
    const yt = domain.stripTrackingParams('https://www.youtube.com/watch?v=abc&si=track123&ttclid=x');
    assert.equal(yt, 'https://www.youtube.com/watch?v=abc');

    const generic = domain.stripTrackingParams('https://app.example.com/item?si=42&li_fat_id=xyz&_gl=1');
    assert.equal(generic, 'https://app.example.com/item?si=42');

    await syncTrackingParamRules();
    let rules = await chrome.declarativeNetRequest.getDynamicRules();
    assert.equal(rules.length, 2);

    await storage.updateSettings({ stripTrackingParams: false });
    await syncTrackingParamRules();
    rules = await chrome.declarativeNetRequest.getDynamicRules();
    assert.equal(rules.length, 0);
  });

  test('stripThirdPartyReferer ve sendGpcHeader DNR baslik kurallarini yonetir', async () => {
    await storage.updateSettings({
      enabled: true,
      stripTrackingParams: true,
      stripThirdPartyReferer: true,
      sendGpcHeader: true
    });
    await syncTrackingParamRules();
    let rules = await chrome.declarativeNetRequest.getDynamicRules();
    assert.equal(rules.length, 4);

    const refRule = rules.find(r => r.id === 1003);
    assert.equal(refRule?.action?.type, 'modifyHeaders');
    assert.equal(refRule?.condition?.domainType, 'thirdParty');
    assert.deepEqual(refRule?.action?.requestHeaders, [{ header: 'referer', operation: 'remove' }]);

    const gpcRule = rules.find(r => r.id === 1004);
    assert.equal(gpcRule?.action?.type, 'modifyHeaders');
    assert.deepEqual(gpcRule?.action?.requestHeaders, [{ header: 'Sec-GPC', operation: 'set', value: '1' }]);

    await storage.updateSettings({ enabled: false });
    await syncTrackingParamRules();
    rules = await chrome.declarativeNetRequest.getDynamicRules();
    assert.equal(rules.length, 0);
  });

  test('limitWebRtcIp ve yeni privacy hardening anahtarlari dogru deger yazar', async () => {
    const written = {};
    const mk = (key, initial) => {
      written[key] = initial;
      return {
        async get() { return { value: written[key], levelOfControl: 'controllable_by_this_extension' }; },
        async set({ value }) { written[key] = value; },
        async clear() {},
        onChange: { addListener() {} }
      };
    };
    chrome.privacy = {
      websites: {
        thirdPartyCookiesAllowed: mk('thirdPartyCookiesAllowed', true),
        hyperlinkAuditingEnabled: mk('hyperlinkAuditingEnabled', true)
      },
      network: {
        webRTCIPHandlingPolicy: mk('webRTCIPHandlingPolicy', 'default')
      },
      services: {}
    };
    chrome.permissions.contains = async () => true;

    const outcome = await privacy.applyHardening({
      disableHyperlinkAuditing: true,
      limitWebRtcIp: true
    });
    assert.equal(written.hyperlinkAuditingEnabled, false);
    assert.equal(written.webRTCIPHandlingPolicy, 'disable_non_proxied_udp');
    assert.ok(outcome.applied.includes('limitWebRtcIp=true'));
  });

  test('bekleyen temizlik kuyrugu listeleme, iptal ve simdi calistirma isler', async () => {
    await setup({ cookies: [makeCookie({ name: 'a', domain: 'pending1.test' })] });
    await chrome.alarms.create(`${ALARM_PURGE_PREFIX}pending1.test`, { when: Date.now() + 30000 });
    await chrome.alarms.create(`${ALARM_PURGE_PREFIX}pending2.test`, { when: Date.now() + 60000 });

    const listed = await sendMessage({ action: Action.GET_PENDING_PURGES });
    assert.equal(listed.items.length, 2);
    assert.equal(listed.items[0].domain, 'pending1.test');

    await sendMessage({ action: Action.CANCEL_PENDING_PURGE, domain: 'pending2.test' });
    const afterCancel = await sendMessage({ action: Action.GET_PENDING_PURGES });
    assert.equal(afterCancel.items.length, 1);

    await sendMessage({ action: Action.RUN_PENDING_PURGE_NOW, domain: 'pending1.test', kind: 'purge' });
    assert.equal(chromeStub._state.cookies.length, 0);
  });

  test('PAUSE_CLEANING sureli duraklatir ve alarm calisinca otomatik devam eder', async () => {
    const pauseRes = await sendMessage({ action: Action.PAUSE_CLEANING, minutes: 15 });
    assert.equal(pauseRes.success, true);
    assert.ok(pauseRes.pausedUntil > Date.now());
    let settings = await storage.getSettings();
    assert.equal(settings.enabled, false);
    assert.ok(await chrome.alarms.get(ALARM_RESUME_PAUSE));

    await chrome.alarms._fire(ALARM_RESUME_PAUSE);
    await settle();
    settings = await storage.getSettings();
    assert.equal(settings.enabled, true);
    assert.equal(settings.pausedUntil, null);
  });

  test('quick-close-and-purge aktif sekmeyi kapatir ve verisini temizler', async () => {
    await setup({
      tabs: [{ id: 77, active: true, url: 'https://closeme.example/page', incognito: false }],
      cookies: [makeCookie({ name: 'sid', domain: 'closeme.example' })]
    });
    await chrome.commands.onCommand._fire('quick-close-and-purge');
    await settle();
    assert.equal(chromeStub._state.tabs.length, 0);
    assert.equal(chromeStub._state.cookies.length, 0);
  });

  test('hasHostAccess ve requestHostAccess ozel portlu URL icin portsuz desen kullanir', async () => {
    const queried = [];
    const origContains = chrome.permissions.contains;
    const origRequest = chrome.permissions.request;
    chrome.permissions.contains = async (arg) => {
      queried.push(arg.origins[0]);
      if (/:\d+/.test(arg.origins[0])) throw new Error('Invalid port in match pattern');
      return true;
    };
    chrome.permissions.request = async (arg) => {
      queried.push(arg.origins[0]);
      if (/:\d+/.test(arg.origins[0])) throw new Error('Invalid port in match pattern');
      return true;
    };
    try {
      assert.equal(await privacy.hasHostAccess('http://localhost:3000/app'), true);
      assert.equal(await privacy.requestHostAccess('https://nas.local:8443/login'), true);
      assert.deepEqual(queried, ['http://localhost/*', 'https://nas.local/*']);
    } finally {
      chrome.permissions.contains = origContains;
      chrome.permissions.request = origRequest;
    }
  });

  test('gizli sekmeden REPORT_THIRD_PARTY durdurma sinyali doner ve kisayollar gizli sekmeye dokunmaz', async () => {
    await setup({
      tabs: [{ id: 88, active: true, url: 'https://secret.example/page', incognito: true }],
      cookies: [makeCookie({ name: 'sid', domain: 'secret.example' })]
    });

    const reportRes = await sendMessage(
      { action: Action.REPORT_THIRD_PARTY, parent: 'secret.example', hosts: ['tracker.example'] },
      { tab: { id: 88, url: 'https://secret.example/page', incognito: true } }
    );
    assert.equal(reportRes.success, false);
    assert.equal(reportRes.stop, true);

    await chrome.commands.onCommand._fire('quick-purge-current');
    await chrome.commands.onCommand._fire('quick-close-and-purge');
    await settle();
    assert.equal(chromeStub._state.tabs.length, 1);
    assert.equal(chromeStub._state.cookies.length, 1);
  });

  test('cancelScheduledPurge alt alan adinda kok alan adi alarmini da iptal eder', async () => {
    await chrome.alarms.create(`${ALARM_PURGE_PREFIX}example.com`, { when: Date.now() + 60000 });
    await cancelScheduledPurge('app.example.com');
    assert.equal(await chrome.alarms.get(`${ALARM_PURGE_PREFIX}example.com`), undefined);
  });

  test('IMPORT_RULES bozuk null ogede cokmez ve suresi dolmus temp kurali temizler', async () => {
    const res = await sendMessage({
      action: Action.IMPORT_RULES,
      rules: [null, 'bad', { domain: 'expired.example', type: 'temp', durationMinutes: 15, expiresAt: Date.now() - 1000 }]
    });
    assert.equal(res.success, true);
    assert.equal(res.imported, 1);
    assert.equal(res.rejected, 2);
    const rules = await storage.getRules();
    assert.equal(rules['expired.example'].type, 'white');
    assert.equal(rules['expired.example'].durationMinutes, null);
  });

  test('REPORT_STORAGE_ESTIMATE opak null origin ve http disi gondericiyi reddeder', async () => {
    const res = await sendMessage(
      { action: Action.REPORT_STORAGE_ESTIMATE, usage: 2048 },
      { url: 'about:blank', tab: { id: 1, url: 'about:blank', incognito: false } }
    );
    assert.equal(res.success, false);
    assert.deepEqual(await getStorageEstimates(), {});
  });

  test('removeCookie ilk sema bos donunce alternatif semayi dener', async () => {
    const cookie = makeCookie({ name: 'alt_sid', domain: 'alt.example', secure: false });
    await setup({ cookies: [cookie] });
    const origGetAll = chrome.cookies.getAll;
    const seenUrls = [];
    chrome.cookies.getAll = async (filter) => {
      if (filter.url) seenUrls.push(filter.url);
      if (filter.url?.startsWith('http://')) return [];
      return origGetAll(filter);
    };
    try {
      const outcome = await removeCookie(cookie);
      assert.equal(outcome.removed, true);
      assert.ok(seenUrls.some(u => u.startsWith('http://')));
      assert.ok(seenUrls.some(u => u.startsWith('https://')));
    } finally {
      chrome.cookies.getAll = origGetAll;
    }
  });
});
