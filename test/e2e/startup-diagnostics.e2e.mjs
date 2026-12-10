// Gercek tarayici yeniden baslatma; komut satiri kurulumu onInstalled urettigi
// icin baslangic temizligi ikinci oturumda acikca cagrilir. onStartup olayi taklit edilmez.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { launchChrome, attachExtension, openExtensionPage, evaluate,
  createRunner, assertOk, assertEqual, waitFor } from './harness.mjs';

const profileDir = mkdtempSync(join(tmpdir(), 'gt-startup-diagnostics-'));
const runner = createRunner();
let browser;
const launch = () => launchChrome({ live: true, profileDir, keepProfile: true,
  refreshExtension: false });
try {
  browser = await launch();
  const { extensionId: id } = await attachExtension(browser.client);
  let page = await openExtensionPage(browser.client, id, 'options/options.html');
  await attachExtension(browser.client);
  let run = code => evaluate(browser.client, page.sessionId, code);
  await waitFor('ayar arayuzu hazir', () => run(`return document.getElementById('versionBadge')?.textContent === 'v'+chrome.runtime.getManifest().version;`));
  await run(`document.querySelector('[data-tab="logs-tab"]').click(); document.getElementById('settingDeveloperLogging').click(); return true;`);
  await waitFor('gelistirici ayari kaydedildi', () => run(`return (await chrome.storage.local.get('developerLogging')).developerLogging===true;`));
  await run(`
    await chrome.storage.local.set({logLevel:'info', enabled:true,
      cleanOnStartup:true, cleanDelay:60, periodicCleanEnabled:false,
      rules:{'iana.org':{type:'white'}}});
    await chrome.runtime.sendMessage({action:'SETTINGS_CHANGED'});
    for(const host of ['example.com','iana.org']) await chrome.cookies.set({
      url:'https://'+host+'/', name:'restart_probe', value:'1', expirationDate:Date.now()/1000+3600});
    await chrome.alarms.create('gt:purge:example.com',{when:Date.now()+60000});
    await chrome.runtime.sendMessage({action:'SET_RULE',domain:'iana.org',type:'white'});
    await chrome.runtime.sendMessage({action:'GET_LOGS'});
    return true;
  `);
  // Surdurulecek isin verisi ve alarminin gercekten var oldugunu olc.
  await runner.test('kapanmadan once bekleyen temizlik ve kalici gunluk mevcut', async () => {
    assertOk(await run(`return Boolean(await chrome.alarms.get('gt:purge:example.com'));`));
    assertEqual(await run(`return (await chrome.cookies.getAll({domain:'example.com'})).length;`), 1);
    assertOk(await run(`return (await chrome.storage.local.get('gt_developerLogs')).gt_developerLogs.length > 0;`));
  });
  const previousId = await run(`return (await chrome.storage.local.get('gt_developerLogs')).gt_developerLogs[0].id;`);
  await browser.close();
  browser = null;
  browser = await launch();
  page = await openExtensionPage(browser.client, id, 'options/options.html');
  run = code => evaluate(browser.client, page.sessionId, code);
  await runner.test('gercek yeniden baslatmada onceki oturumun gunlugu korunur', async () => {
    assertOk(await run(`return (await chrome.storage.local.get('gt_developerLogs')).gt_developerLogs.some(e=>e.id===${JSON.stringify(previousId)});`));
  });
  await runner.test('alarmdan once kapanan sitenin verisi acilista silinir; korumali cerez kalir', async () => {
    await run(`const {runStartupCleanup}=await import(chrome.runtime.getURL('lib/sw/bootstrap.js')); await runStartupCleanup(); return true;`);
    await waitFor('acilis temizligi', () => run(`return (await chrome.cookies.getAll({domain:'example.com'})).length===0;`));
    assertEqual(await run(`return (await chrome.cookies.getAll({domain:'iana.org'})).length;`), 1);
  });
  await runner.test('gelistirici modu kapatilinca arsiv silinir', async () => {
    await run(`await chrome.storage.local.set({developerLogging:false}); return true;`);
    await waitFor('arsiv silindi', () => run(`return !(await chrome.storage.local.get('gt_developerLogs')).gt_developerLogs;`));
  });
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  runner.summary();
  if (browser) await browser.close();
  rmSync(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
}
