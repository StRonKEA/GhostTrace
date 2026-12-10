import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { installChromeStub, makeCookie } from './helpers/chrome-stub.js';
installChromeStub();
const storage = await import('../lib/storage.js');
const logger = await import('../lib/logger.js');
const { sweepOrphanDomains } = await import('../lib/sw/sweep.js');
const { ALARM_SWEEP_RETRY } = await import('../lib/sw/constants.js');
beforeEach(async () => {
  await logger.flushLogs();
  installChromeStub();
  storage.__resetCacheForTests();
  logger.__resetLoggerForTests();
  await chrome.storage.local.set({ ...storage.DEFAULT_SETTINGS });
});

test('varsayilan gunluk diske yazilmaz; gelistirici kaydi session kaybindan sag cikar', async () => {
  await logger.logInfo('SYSTEM', 'session only');
  await logger.flushLogs();
  assert.equal((await chrome.storage.local.get(logger.DEVELOPER_LOGS_KEY))[logger.DEVELOPER_LOGS_KEY], undefined);
  await storage.updateSettings({ developerLogging: true, logLevel: 'off' });
  await logger.logInfo('SYSTEM', 'persistent probe');
  await logger.flushLogs();
  await chrome.storage.session.clear();
  logger.__resetLoggerForTests();
  assert.equal((await logger.getLogs())[0].message, 'persistent probe');
  await storage.updateSettings({ developerLogging: false });
  await logger.syncDeveloperLogs();
  assert.equal((await chrome.storage.local.get(logger.DEVELOPER_LOGS_KEY))[logger.DEVELOPER_LOGS_KEY], undefined);
});

test('arsiv eski kayitlari ve buyuk ayrintilari sinirlar; temizleme kalici kopyayi da siler', async () => {
  await storage.updateSettings({ developerLogging: true });
  await chrome.storage.local.set({ [logger.DEVELOPER_LOGS_KEY]: [
    { timestamp: Date.now() - 8 * 86400000, message: 'expired' }
  ] });
  await logger.logInfo('SYSTEM', 'x'.repeat(3 * 1024 * 1024));
  await logger.logInfo('SYSTEM', 'retained');
  await logger.flushLogs();
  assert.deepEqual((await logger.getLogs()).map(e => e.message), ['retained']);
  await logger.clearLogs();
  assert.deepEqual(await logger.getLogs(), []);
});

test('60 hedef sinirindan kalanlar icin yeni tarama planlanir', async () => {
  const stub = installChromeStub();
  storage.__resetCacheForTests();
  await chrome.storage.local.set({ ...storage.DEFAULT_SETTINGS, cleanDelay: 60 });
  for (let i = 0; i < 67; i++) stub._state.cookies.push(makeCookie({ domain: `site${i}.com`, name: 'probe' }));
  const result = await sweepOrphanDomains({ force: true });
  assert.equal(result.capped, true);
  assert.equal(result.scheduled, 60);
  assert.ok(await chrome.alarms.get(ALARM_SWEEP_RETRY));
});
