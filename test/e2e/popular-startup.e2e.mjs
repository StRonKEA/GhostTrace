// Gercek Chrome kurulumu ve gercek onStartup; hazirlanmis test profili gerekir.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { launchChrome, attachExtension, openExtensionPage, visit, closeTarget,
  evaluate, waitFor, createRunner, assertEqual, assertOk } from './harness.mjs';

if (!process.env.GT_PROFILE || !process.env.GT_CHROME) throw new Error('GT_PROFILE ve GT_CHROME gerekli');
const sites = ['https://www.google.com/', 'https://www.youtube.com/',
  'https://www.wikipedia.org/', 'https://github.com/', 'https://www.microsoft.com/',
  'https://www.amazon.com/', 'https://www.reddit.com/', 'https://stackoverflow.com/',
  'https://www.bbc.com/', 'https://www.mozilla.org/'];
const out = join('.cache', 'popular-startup', new Date().toISOString().replace(/[:.]/g, '-'));
mkdirSync(out, { recursive: true });
const token = `gt_restart_${Date.now()}`;
const startupCleanup = process.env.GT_STARTUP_CLEAN !== '0';
const runner = createRunner();
const visited = [];
let browser;
let run;
let initialIds;
const launch = (refreshExtension = false) => launchChrome({ live: true, headless: false,
  profileDir: process.env.GT_PROFILE, chromePath: process.env.GT_CHROME,
  keepProfile: true, registeredExtension: true, refreshExtension });
const attach = async () => {
  const worker = await attachExtension(browser.client);
  const page = await openExtensionPage(browser.client, worker.extensionId, 'options/options.html');
  run = code => evaluate(browser.client, page.sessionId, code);
};
const cookies = () => browser.client.send('Storage.getCookies').then(r => r.cookies.filter(c => c.name === token));
try {
  browser = await launch(true);
  await attach();
  await run(`await chrome.storage.local.set({enabled:false, developerLogging:true, logLevel:'info',
    rules:{}, cleanOnStartup:${startupCleanup}, periodicCleanEnabled:false, cleanDelay:60, trackThirdParty:false,
    cleanCookies:true, cleanHistory:true, cleanLocalStorage:true, cleanIndexedDB:true,
    cleanDownloads:true}); await chrome.runtime.sendMessage({action:'SETTINGS_CHANGED'}); return true;`);
  assertOk(await run(`return (await fetch(chrome.runtime.getURL('lib/logger.js')).then(r=>r.text())).includes('DEVELOPER_LOGS_KEY');`), 'guncel eklenti kodu yuklenmeli');
  for (const url of sites) {
    await runner.test(`ziyaret ve veri hazirligi: ${new URL(url).host}`, async () => {
      const tab = await visit(browser.client, url, { settleMs: 3000 });
      const state = await evaluate(browser.client, tab.sessionId, `
        localStorage.setItem(${JSON.stringify(token)},'retained');
        return {url:location.href,origin:location.origin,host:location.hostname,title:document.title};`);
      assertOk(state.origin.startsWith('https://'), 'HTTPS sayfasi yuklenmeli');
      state.blocked = /denied|blocked|robot|captcha|humanity|access to this page/i.test(state.title);
      const cookie = await run(`return await chrome.cookies.set({url:${JSON.stringify(state.origin)},
        name:${JSON.stringify(token)},value:'1',expirationDate:Date.now()/1000+3600});`);
      assertOk(cookie, 'gercek tarayici test cerezi olusmali');
      visited.push({ ...state, requested: url, tab, protected: visited.length < 2 });
      console.log(`      ${state.title} | ${state.host}${state.blocked ? ' [site erisim siniri]' : ''}`);
    });
  }
  assertEqual(visited.length, 10, '10 sitenin tamaminda olcum hazir olmali');
  for (const s of visited.filter(s => s.protected)) {
    const result = await run(`return await chrome.runtime.sendMessage({action:'SET_RULE', domain:${JSON.stringify(s.host)}, type:'white', options:{subdomains:true}});`);
    assertOk(result.success, 'koruma normal mesaj API ile kaydedilmeli');
  }
  await run(`await chrome.storage.local.set({enabled:true});
    await chrome.runtime.sendMessage({action:'SETTINGS_CHANGED'}); return true;`);
  for (const s of visited) await closeTarget(browser.client, s.tab.targetId);
  await runner.test('kapanistan once 10 test cerezi ve bekleyen alarmlar mevcut', async () => {
    assertEqual((await cookies()).length, 10);
    const alarms = await run('return await chrome.alarms.getAll();');
    assertOk(alarms.some(a => a.name.startsWith('gt:purge:')), 'kapanis temizligi planlanmali');
    writeFileSync(join(out, 'before.json'), JSON.stringify({visited, alarms, cookies: await cookies()}, null, 2));
  });
  const before = await run(`return await chrome.runtime.sendMessage({action:'EXPORT_LOGS',format:'json'});`);
  writeFileSync(join(out, 'before-logs.json'), JSON.stringify(before, null, 2));
  initialIds = await run(`return ((await chrome.storage.local.get('gt_developerLogs')).gt_developerLogs || []).map(e=>e.id);`);
  await browser.close();
  browser = null;
  browser = await launch();
  await attach();
  await runner.test('gercek onStartup olayi ve kalici gunluk devamligi', async () => {
    await waitFor('yeni startup kaydi', () => run(`const logs=(await chrome.runtime.sendMessage({action:'GET_LOGS'})).logs;
      return logs.some(e=>e.message==='Tarayici baslatildi' && !${JSON.stringify(initialIds)}.includes(e.id));`));
    assertOk(await run(`return (await chrome.storage.local.get('gt_developerLogs')).gt_developerLogs.some(e=>${JSON.stringify(initialIds)}.includes(e.id));`));
  });
  await runner.test(`${startupCleanup ? 'acilis temizligi' : 'korunan gecikmeli alarmlar'}: 8 korumasiz cerez silinir, 2 korumali cerez kalir`, async () => {
    await waitFor('8 sitenin acilis temizligi', async () => (await cookies()).length === 2, {timeoutMs:120000});
    const remaining = (await cookies()).map(c=>c.domain.replace(/^\./,'')).sort();
    assertEqual(remaining, visited.filter(s=>s.protected).map(s=>s.host).sort());
  });
  // Olcum icin sayfalari yeniden acarken otomatik silmenin sonucu degistirmesini engelle.
  await run(`await chrome.storage.local.set({enabled:false}); await chrome.runtime.sendMessage({action:'SETTINGS_CHANGED'}); return true;`);
  for (const s of visited) {
    await runner.test(`yeniden acilista localStorage: ${s.host}`, async () => {
      const tab = await visit(browser.client, s.origin, {settleMs:2000});
      const value = await evaluate(browser.client, tab.sessionId, `return localStorage.getItem(${JSON.stringify(token)});`);
      assertEqual(value, s.protected ? 'retained' : null);
      await closeTarget(browser.client, tab.targetId);
    });
  }
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  if (browser && run) {
    try {
      const logs = await run(`return await chrome.runtime.sendMessage({action:'EXPORT_LOGS',format:'json'});`);
      writeFileSync(join(out, 'after-logs.json'), JSON.stringify(logs, null, 2));
    } catch (error) { console.error('Gunluk alinamadi:', error.message); }
  }
  runner.summary();
  writeFileSync(join(out, 'results.json'), JSON.stringify({token,startupCleanup,visited,results:runner.results},null,2));
  console.log(`Rapor: ${out}`);
  if (browser) await browser.close();
}
