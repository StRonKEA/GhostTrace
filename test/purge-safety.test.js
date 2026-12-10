import { test, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { installChromeStub, makeCookie, makeHistoryItem } from './helpers/chrome-stub.js';

installChromeStub();
const storage = await import('../lib/storage.js');
const { purgeDomain, purgeDomains, purgeAllNonWhitelisted } = await import('../lib/purge/index.js');
const { recordStorageEstimate, getStorageEstimates, recordThirdParty, getThirdPartyMap } = await import('../lib/session-state.js');
const { purgeSiteNow, settleBulkPurge, scheduleDomainPurge, runScheduledPurge } = await import('../lib/sw/scheduler.js');
const { normalizeDomain } = await import('../lib/domain.js');
const { managedTabUrls } = await import('../lib/sw/tabs.js');
const { getLogs } = await import('../lib/logger.js');
const { handlers } = await import('../lib/sw/handlers.js');
const { createPurgeContext, guardPurgeContext } = await import('../lib/purge/context.js');
const { jobName, scheduleRetry } = await import('../lib/sw/jobs.js');
let stub;
test('web disi semalar alan adina donusmez ve temizlik planlamaz', async () => {
  for (const url of ['magnet:?xt=urn:btih:probe', 'steam://run/123', 'custom-app:open']) {
    assert.equal(normalizeDomain(url), '');
    assert.deepEqual(managedTabUrls({ url }), []);
    await scheduleDomainPurge(url);
    assert.equal((await purgeSiteNow(url)).reason, 'INVALID_DOMAIN');
  }
  assert.equal(normalizeDomain('localhost:8080'), 'localhost');
  assert.equal(normalizeDomain('example.com:8443/path'), 'example.com');
  assert.deepEqual(managedTabUrls({ url: 'magnet:?xt=x', pendingUrl: 'https://example.com/' }), ['https://example.com/']);
  assert.deepEqual(await chrome.alarms.getAll(), []);
  assert.equal(stub._state.browsingDataCalls.length, 0);
});

test('otomatik temizlik kaynagi ve tukenmis devam alarmi dogru raporlanir', async () => {
  await storage.updateSettings({ logLevel: 'info' });
  mock.method(chrome.browsingData, 'remove', async () => { throw new Error('storage failure'); });
  await chrome.storage.session.set({ gt_jobRetries: { 'gt:purge:example.com': 7 } });
  await runScheduledPurge('example.com');
  const logs = await getLogs();
  assert.ok(logs.some(log => log.message === 'Temizlik basliyor' && log.details.reason === 'automatic'));
  assert.ok(logs.some(log => log.message.includes('deneme siniri') && log.details.scheduled === false));
  assert.ok(!logs.some(log => log.message.includes('0 kayit icin')));
});
test('erisim kaldirildiginda manuel hedefin eski devami sonlandirilir', async () => {
  const name = jobName('example.com');
  await scheduleRetry(name, { failed: true });
  mock.method(chrome.permissions, 'contains', async () => false);
  const result = await purgeSiteNow('example.com');
  assert.equal(result.reason, 'NO_HOST_ACCESS');
  assert.equal(await chrome.alarms.get(name), undefined);
  assert.equal(stub._state.browsingDataCalls.length, 0);
});
test('secili temizligin devami yalnizca basarisiz hedefi portuyla saklar', async () => {
  const remove = chrome.browsingData.remove.bind(chrome.browsingData);
  mock.method(chrome.browsingData, 'remove', async (filter, types) => {
    if (filter.origins?.includes('https://broken.com:8443')) throw new Error('storage unavailable');
    return remove(filter, types);
  });
  const result = await handlers.PURGE_SELECTED_DOMAINS({ domains: ['https://broken.com:8443/private?token=secret', 'done.com'] });
  assert.equal(result.failed, true);
  const alarms = (await chrome.alarms.getAll()).map(a => a.name);
  assert.ok(alarms.includes(jobName('https://broken.com:8443')));
  assert.ok(!alarms.includes(jobName('done.com')));
  assert.ok(!alarms.some(name => name.includes('secret') || name.startsWith('gt:purge:')));
  assert.deepEqual(result.purgedDomains, ['done.com']);
});

test('basarili manuel temizlik eski devam alarmini ve sayacini kaldirir', async () => {
  const name = jobName('example.com');
  await scheduleRetry(name, { failed: true });
  await purgeSiteNow('example.com');
  assert.equal(await chrome.alarms.get(name), undefined);
  assert.equal((await chrome.storage.session.get('gt_jobRetries')).gt_jobRetries[name], undefined);
});

test('baglam ile kontrol noktasi arasinda eklenen koruma fark edilir', async () => {
  const ctx = await createPurgeContext();
  await storage.updateSettings({ rules: { 'example.com': { type: 'white' } } });
  await guardPurgeContext(ctx);
  await assert.rejects(ctx.checkpoint(), /CLEANUP_STATE_CHANGED/);
  assert.equal(ctx.deferred, true);
});

test('IndexedDB korunuyorsa toplam depolama tahmini kazanc sayilmaz', async () => {
  await storage.updateSettings({ cleanIndexedDB: false });
  await recordStorageEstimate('example.com', 10000);
  const result = await purgeDomain('example.com');
  assert.equal(result.storageBytes, 0);
  assert.ok(Object.keys(await getStorageEstimates()).length > 0);
});
afterEach(() => mock.restoreAll());
beforeEach(async () => {
  stub = installChromeStub();
  storage.__resetCacheForTests();
  await chrome.storage.local.set({ ...storage.DEFAULT_SETTINGS, logLevel: 'off' });
});

test('ayar okuma hatasi veri silmez ve sonraki okuma yeniden denenir', async () => {
  const get = chrome.storage.local.get.bind(chrome.storage.local);
  chrome.storage.local.get = async () => { throw new Error('read failed'); };
  await assert.rejects(purgeDomain('safe.com'), /read failed/);
  assert.equal(stub._state.browsingDataCalls.length, 0);
  chrome.storage.local.get = get;
  assert.equal((await storage.getSettings()).enabled, true);
});

test('toplu temizlik acik sekmeleri okuyamazsa silmeye baslamaz', async () => {
  mock.method(chrome.tabs, 'query', async () => { throw new Error('tabs failed'); });
  await assert.rejects(purgeAllNonWhitelisted(), /OPEN_TABS_UNAVAILABLE/);
  assert.equal(stub._state.browsingDataCalls.length, 0);
});

test('secici korunan kok, korumasiz alt alan temizligine yeniden eklenmez', async () => {
  await storage.updateSettings({ rules: { 'safe.com': {
    type: 'white', subdomains: false, keepMode: 'custom', keepCookies: ['auth']
  } } });
  await recordStorageEstimate('child.safe.com', 1024);
  await purgeDomain('safe.com');
  const origins = stub._state.browsingDataCalls.flatMap(call => call.filter.origins || []);
  assert.ok(origins.includes('https://child.safe.com'));
  assert.ok(!origins.includes('https://safe.com'));
});

test('hedefli temizlik girdisinin standart disi portu korunur', async () => {
  await purgeDomain('https://example.com:8443/page');
  assert.ok(stub._state.browsingDataCalls.some(call => call.filter.origins?.includes('https://example.com:8443')));
});

test('koruma varken bilinmeyen alt origin global silmeye maruz kalmaz', async () => {
  await storage.updateSettings({ rules: { 'safe.com': { type: 'white', subdomains: true } } });
  await recordStorageEstimate('other.com', 1024);
  const result = await purgeAllNonWhitelisted();
  const hidden = 'https://hidden.safe.com:8443';
  assert.ok(stub._state.browsingDataCalls.every(call =>
    Array.isArray(call.filter.origins) && !call.filter.origins.includes(hidden)));
  assert.equal(result.storageDiscoveryLimited, true);
  assert.equal(result.complete, false);
});

test('depolama silme hatasi kazanc sayilmaz, kesif kaydi korunur', async () => {
  await recordStorageEstimate('example.com', 1024);
  await recordThirdParty('news.com', ['example.com']);
  mock.method(chrome.browsingData, 'remove', async () => { throw new Error('remove failed'); });
  const outcome = await purgeSiteNow('example.com');
  assert.equal(outcome.result.failed, true);
  assert.equal(outcome.result.storageBytes, 0);
  assert.ok((await getStorageEstimates())['example.com']);
  assert.ok((await getThirdPartyMap())['example.com']);
});

test('erisim olmayan secili site temizlenenler arasina girmez', async () => {
  mock.method(chrome.permissions, 'contains', async () => false);
  const result = await purgeDomains(['example.com']);
  assert.equal(result.count, 0);
  assert.equal(result.failed, true);
  assert.deepEqual(result.purgedDomains, []);
});

test('beyaz liste gecmis istisnasi gri ve gecici kurallari asmaz', async () => {
  stub._state.history.push(makeHistoryItem('https://grey.com/'), makeHistoryItem('https://temp.com/'), makeHistoryItem('https://bad.com/'));
  await storage.updateSettings({ whitelistCleanHistory: true, rules: {
    'grey.com': { type: 'grey' }, 'temp.com': { type: 'temp', expiresAt: Date.now() + 60000 }
  } });
  await purgeAllNonWhitelisted();
  assert.deepEqual(stub._state.history.map(item => item.url).sort(), ['https://grey.com/', 'https://temp.com/']);
  assert.ok(!stub._state.browsingDataCalls.some(call => call.types.history));
});

test('acik sitenin depolama tahmini toplu temizlikte tuketilmez', async () => {
  stub._state.tabs.push({ id: 1, url: 'https://open.com/' });
  stub._state.cookies.push(makeCookie({ domain: 'closed.com' }));
  await recordStorageEstimate('open.com', 1024);
  await purgeAllNonWhitelisted();
  assert.ok((await getStorageEstimates())['open.com']);
});

test('kesilmis manuel ve toplu tarama devam alarmi kurar', async () => {
  mock.method(chrome.history, 'search', async () => { throw new Error('search failed'); });
  const outcome = await purgeSiteNow('example.com');
  assert.equal(outcome.result.truncated, true);
  assert.ok((await chrome.alarms.getAll()).length > 0);
  await settleBulkPurge({ truncated: true, remaining: 0 });
  assert.ok((await chrome.alarms.getAll()).length > 1);
});

test('icerik URL temizligi anahtar, ana izin ve gizli pencereye uyar', async () => {
  for (const enabled of [false, true]) {
    for (const stripTrackingParams of [false, true]) {
      for (const trackThirdParty of [false, true]) {
        await storage.updateSettings({ enabled, stripTrackingParams, trackThirdParty });
        assert.equal((await handlers.GET_CONTENT_SETTINGS({}, { tab: { incognito: false } })).stripTrackingParams,
          enabled && stripTrackingParams);
        assert.equal((await handlers.GET_CONTENT_SETTINGS({}, { tab: { incognito: true } })).stripTrackingParams, false);
      }
    }
  }
});

test('manuel temizlik portu scheduler boyunca korur', async () => {
  await purgeSiteNow('https://example.com:8443/path');
  assert.ok(stub._state.browsingDataCalls.some(call => call.filter.origins?.includes('https://example.com:8443')));
});

test('cerez kesif hatasi basarili bos sonuc sayilmaz', async () => {
  mock.method(chrome.cookies, 'getAll', async () => { throw new Error('unavailable'); });
  const result = await purgeDomain('example.com');
  assert.equal(result.failed, true);
  assert.equal(result.complete, false);
});

test('temizlik sirasinda eklenen koruma sonraki depolama silmesini durdurur', async () => {
  mock.method(chrome.history, 'search', async () => {
    await storage.updateSettings({ rules: { 'example.com': { type: 'white', subdomains: true } } });
    return [];
  });
  const result = await purgeDomain('example.com');
  assert.equal(result.deferred, true);
  assert.equal(stub._state.browsingDataCalls.length, 0);
});

test('cakisan temizlikler ayni anda depolama silmez', async () => {
  let active = 0;
  let peak = 0;
  mock.method(chrome.browsingData, 'remove', async () => {
    peak = Math.max(peak, ++active);
    await new Promise(resolve => globalThis.setImmediate(resolve));
    active--;
  });
  await Promise.all([purgeDomain('example.com'), purgeDomain('example.com')]);
  assert.equal(peak, 1);
});

test('aggressiveBulkStorage acikken korumali originler haric excludeOrigins ile supurme yapar', async () => {
  await storage.updateSettings({
    aggressiveBulkStorage: true,
    rules: { 'safe.com': { type: 'white', subdomains: false } }
  });
  await recordStorageEstimate('other.com', 1024);
  const result = await purgeAllNonWhitelisted();
  const excludeCall = stub._state.browsingDataCalls.find(call => Array.isArray(call.filter?.excludeOrigins));
  assert.ok(excludeCall, 'excludeOrigins ile browsingData.remove cagrilmali');
  assert.ok(excludeCall.filter.excludeOrigins.includes('https://safe.com'));
  assert.equal(excludeCall.filter.originTypes, undefined);
  assert.equal(Boolean(result.storageDiscoveryLimited), false);
  assert.equal(result.aggressiveStorageCleared, true);
  assert.equal(result.complete, true);
});

test('blob: ve finalUrl/referrer indirmeleri tekil temizlikte silinir, toplu temizlikte beyaz listeyi korur', async () => {
  await storage.updateSettings({ rules: { 'safe.com': { type: 'white', subdomains: false } } });
  stub._state.downloads.push(
    { id: 1, url: 'blob:https://safe.com/1111-2222' },
    { id: 2, url: 'blob:https://bad.com/3333-4444' },
    { id: 3, url: 'https://cdn.other.net/file.zip', referrer: 'https://bad.com/dl' }
  );
  await purgeAllNonWhitelisted();
  assert.deepEqual(stub._state.downloads.map(d => d.id), [1]);

  stub._state.downloads.push({ id: 4, url: 'blob:https://evil.com/5555-6666' });
  const single = await purgeDomain('evil.com');
  assert.equal(single.downloads, 1);
  assert.deepEqual(stub._state.downloads.map(d => d.id), [1]);
});

test('pruneThirdParty yazma hatasinda false doner ve getCleanupResult kok sonucu alt alan adina tasir', async () => {
  const sessionState = await import('../lib/session-state.js');
  await sessionState.recordThirdParty('news.com', ['tracker.com']);
  const origSet = chrome.storage.session.set;
  chrome.storage.session.set = async () => { throw new Error('session quota'); };
  try {
    const ok = await sessionState.pruneThirdParty(h => h === 'tracker.com');
    assert.equal(ok, false);
  } finally {
    chrome.storage.session.set = origSet;
  }
  await sessionState.recordCleanupResult('example.com', { status: 'complete', cookies: 2 });
  const res = await sessionState.getCleanupResult('sub.example.com');
  assert.equal(res?.cookies, 2);
});
