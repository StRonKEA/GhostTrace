// GhostTrace E2E - Yeni ozelliklerin canli Chromium 152 dogrulamasi.
// DNR URL temizligi, tekil cerez silme, yedek ice aktarma, bekleyen kuyruk,
// sureli duraklatma ve yeni arayuz kontrollerini gercek tarayicida sinar.

import {
  launchChrome, attachExtension, openExtensionPage, visit, evaluate,
  waitFor, sleep, closeTarget, createRunner, assertEqual, assertOk
} from './harness.mjs';
import {
  makeMsg, makeEval, resetAll, applySettings, setTestCookie, cookieCountFor, alarmNames
} from './features-common.mjs';

const chrome = await launchChrome({ live: true, headless: true });
const runner = createRunner();
const runtimeErrors = [];

try {
  const { extensionId } = await attachExtension(chrome.client);
  const page = await openExtensionPage(chrome.client, extensionId, 'options/options.html');
  await chrome.client.send('Runtime.enable', {}, page.sessionId);
  chrome.client.on('Runtime.exceptionThrown', (params) => {
    runtimeErrors.push(params.exceptionDetails?.text || 'Runtime exception');
  });
  const msg = makeMsg(chrome, page);
  const run = makeEval(chrome, page);
  const settings = patch => applySettings(msg, run, patch);

  await resetAll(msg, run);
  await settings({
    enabled: true,
    cleanDelay: 60,
    stripTrackingParams: true,
    periodicCleanEnabled: false,
    trackThirdParty: false
  });

  console.log(`\nCANLI YENI OZELLIKLER E2E (eklenti ${extensionId})\n`);

  await runner.test('1. DNR dinamik kurallari kurulur ve host bazli si korunur', async () => {
    const initialRules = await run(`return await chrome.declarativeNetRequest.getDynamicRules();`);
    assertEqual(initialRules.length, 2, 'DNR 1001 ve 1002 kurallari kayitli olmali');

    const tab = await visit(chrome.client, 'https://example.com/?utm_source=e2e&ttclid=abc&si=keep42&keep=1');
    try {
      await waitFor('DNR + cleaner sorgusu', () => evaluate(chrome.client, tab.sessionId,
        `return document.readyState === 'complete' && !/[?&](utm_source|ttclid)=/.test(location.href);`));
      const search = await evaluate(chrome.client, tab.sessionId, `return location.search;`);
      assertEqual(search, '?si=keep42&keep=1', 'global izleme parametreleri gitmeli, genel sitede si kalmali');
    } finally {
      await closeTarget(chrome.client, tab.targetId);
    }

    await settings({ stripTrackingParams: false });
    const disabledRules = await run(`return await chrome.declarativeNetRequest.getDynamicRules();`);
    assertEqual(disabledRules.length, 0, 'ayar kapatilinca DNR kurallari kaldirilmali');

    await settings({ stripTrackingParams: true });
    const restoredRules = await run(`return await chrome.declarativeNetRequest.getDynamicRules();`);
    assertEqual(restoredRules.length, 2, 'ayar acilinca DNR kurallari geri gelmeli');

    await settings({ stripThirdPartyReferer: true, sendGpcHeader: true });
    const privacyRules = await run(`return await chrome.declarativeNetRequest.getDynamicRules();`);
    assertEqual(privacyRules.length, 4, 'Referer ve Sec-GPC kurallari DNR 1003 ve 1004 olarak kurulmali');
    assertOk(privacyRules.some(r => r.id === 1003 && r.action?.type === 'modifyHeaders'), 'DNR 1003 Referer kurali olmali');
    assertOk(privacyRules.some(r => r.id === 1004 && r.action?.type === 'modifyHeaders'), 'DNR 1004 Sec-GPC kurali olmali');

    await settings({ stripThirdPartyReferer: false, sendGpcHeader: false });
    const backToTwo = await run(`return await chrome.declarativeNetRequest.getDynamicRules();`);
    assertEqual(backToTwo.length, 2, 'baslik kurallari kapatilinca yalnizca URL kurallari kalmali');
  });

  await runner.test('2. Tekil cerez denetimi deger sizdirmaz ve tek cerezi siler', async () => {
    await setTestCookie(run, 'example.com', 'session_id', 'httpOnly: true, secure: true');
    await setTestCookie(run, 'example.com', '_ga', 'secure: false');

    const res = await msg({ action: 'GET_DOMAIN_COOKIES', domain: 'example.com' });
    assertOk(res.success, 'GET_DOMAIN_COOKIES basarili olmali');
    const ga = res.cookies.find(c => c.name === '_ga');
    const sid = res.cookies.find(c => c.name === 'session_id');
    assertOk(ga && sid, 'iki cerez de listelenmeli');
    assertEqual(ga.value, undefined, 'cerez degeri asla arayuze donmemeli');
    assertEqual(sid.httpOnly, true, 'httpOnly metasi korunmali');

    const delRes = await msg({ action: 'DELETE_SINGLE_COOKIE', cookie: ga });
    assertOk(delRes.success, 'DELETE_SINGLE_COOKIE basarili olmali');

    const remaining = await run(`return (await chrome.cookies.getAll({ domain: 'example.com' })).map(c => c.name);`);
    assertOk(!remaining.includes('_ga'), '_ga silinmis olmali');
    assertOk(remaining.includes('session_id'), 'session_id korunmus olmali');
  });

  await runner.test('3. Yedek ice aktarma ayarlari uygular ve merge/replace modlarini isler', async () => {
    await msg({ action: 'SET_RULE', domain: 'alpha.example', type: 'white' });
    const mergeRes = await msg({
      action: 'IMPORT_RULES',
      mode: 'merge',
      rules: [{ domain: 'beta.example', type: 'white', subdomains: true }],
      settings: { cleanDelay: 90 }
    });
    assertOk(mergeRes.success && mergeRes.settingsImported, 'merge ice aktarma basarili olmali');

    let st = await run(`return await chrome.storage.local.get(['rules', 'cleanDelay']);`);
    assertEqual(st.cleanDelay, 90, 'cleanDelay yedekten guncellenmeli');
    assertOk(st.rules['alpha.example'] && st.rules['beta.example'], 'merge iki kurali da tutmali');

    const replaceRes = await msg({
      action: 'IMPORT_RULES',
      mode: 'replace',
      rules: [{ domain: 'gamma.example', type: 'white' }]
    });
    assertOk(replaceRes.success, 'replace ice aktarma basarili olmali');
    st = await run(`return await chrome.storage.local.get('rules');`);
    assertEqual(st.rules['alpha.example'], undefined, 'replace eski kurallari kaldirmali');
    assertOk(st.rules['gamma.example'], 'replace yeni kurali eklemeli');

    await resetAll(msg, run);
    await settings({ cleanDelay: 60 });
  });

  await runner.test('4. Bekleyen temizlik kuyrugu listeleme, iptal ve aninda calistirma', async () => {
    await run(`
      for (const a of await chrome.alarms.getAll()) {
        if (a.name.startsWith('gt:purge:') || a.name.startsWith('gt:wlclean:')) await chrome.alarms.clear(a.name);
      }
      return true;
    `);
    await setTestCookie(run, 'pending1.example', 'p1');
    await setTestCookie(run, 'pending2.example', 'p2');
    await run(`
      await chrome.alarms.create('gt:purge:pending1.example', { when: Date.now() + 30000 });
      await chrome.alarms.create('gt:purge:pending2.example', { when: Date.now() + 60000 });
      return true;
    `);

    const listed = await msg({ action: 'GET_PENDING_PURGES' });
    assertOk(listed.success && listed.items.length === 2, `2 bekleyen temizlik listelenmeli (gelen: ${listed.items?.length})`);
    assertEqual(listed.items[0].domain, 'pending1.example');

    await msg({ action: 'CANCEL_PENDING_PURGE', domain: 'pending2.example' });
    const afterCancel = await msg({ action: 'GET_PENDING_PURGES' });
    assertEqual(afterCancel.items.length, 1, 'iptal sonrasi 1 bekleyen kalmali');
    assertEqual(await cookieCountFor(run, 'pending2.example'), 1, 'iptal edilen sitenin verisi silinmemeli');

    await msg({ action: 'RUN_PENDING_PURGE_NOW', domain: 'pending1.example', kind: 'purge' });
    const afterRun = await msg({ action: 'GET_PENDING_PURGES' });
    assertEqual(afterRun.items.length, 0, 'calistirilan alarm listeden dusmeli');
    assertEqual(await cookieCountFor(run, 'pending1.example'), 0, 'RUN_PENDING_PURGE_NOW cerezleri temizlemeli');
  });

  await runner.test('5. Sureli duraklatma (15 dk) ve elle yeniden baslatma', async () => {
    const pauseRes = await msg({ action: 'PAUSE_CLEANING', minutes: 15 });
    assertOk(pauseRes.success && pauseRes.pausedUntil > Date.now(), 'PAUSE_CLEANING basarili olmali');

    let st = await run(`return await chrome.storage.local.get(['enabled', 'pausedUntil']);`);
    assertEqual(st.enabled, false, 'duraklatmada enabled false olmali');
    assertOk(st.pausedUntil > Date.now(), 'pausedUntil gelecekte olmali');
    assertOk((await alarmNames(run)).includes('gt:resumePause'), 'gt:resumePause alarmi kurulmali');
    assertEqual((await run(`return await chrome.declarativeNetRequest.getDynamicRules();`)).length, 0,
      'duraklatmada DNR kurallari kaldirilmali');

    const resumeRes = await msg({ action: 'SET_AUTOMATIC_CLEANING_ENABLED', enabled: true });
    assertOk(resumeRes.success, 'elle acma basarili olmali');
    st = await run(`return await chrome.storage.local.get(['enabled', 'pausedUntil']);`);
    assertEqual(st.enabled, true, 'enabled yeniden true olmali');
    assertEqual(st.pausedUntil, null, 'pausedUntil temizlenmeli');
    assertOk(!(await alarmNames(run)).includes('gt:resumePause'), 'resume alarmi temizlenmeli');
    assertEqual((await run(`return await chrome.declarativeNetRequest.getDynamicRules();`)).length, 2,
      'devam edilince DNR kurallari geri gelmeli');
  });

  await runner.test('6. Options ve Popup yeni DOM ogeleri hatasiz yuklenir', async () => {
    await sleep(300);
    const optCheck = await evaluate(chrome.client, page.sessionId, `
      return {
        countTemp: Boolean(document.getElementById('countTemp')),
        countSiteTemp: Boolean(document.getElementById('countSiteTemp')),
        btnProtectSelected: Boolean(document.getElementById('btnProtectSelected')),
        btnPurgeThirdParty: Boolean(document.getElementById('btnPurgeThirdParty')),
        sortHeaders: document.querySelectorAll('#site-data-tab [data-sort]').length,
        statTrackingParams: Boolean(document.getElementById('statTrackingParams')),
        hardeningCount: document.querySelectorAll('[data-hardening]').length
      };
    `);
    assertOk(optCheck.countTemp && optCheck.countSiteTemp, 'temp filtreleri mevcut olmali');
    assertOk(optCheck.btnProtectSelected && optCheck.btnPurgeThirdParty, 'toplu site dugmeleri mevcut olmali');
    assertEqual(optCheck.sortHeaders, 5, '5 siralanabilir sutun basligi olmali');
    assertOk(optCheck.statTrackingParams, 'URL parametre sayaci mevcut olmali');
    assertEqual(optCheck.hardeningCount, 7, '7 aktif hardening anahtari olmali');

    const popup = await openExtensionPage(chrome.client, extensionId, 'popup/popup.html');
    try {
      await chrome.client.send('Runtime.enable', {}, popup.sessionId);
      await sleep(400);
      const popCheck = await evaluate(chrome.client, popup.sessionId, `
        return {
          pendingBar: Boolean(document.getElementById('pendingBar')),
          pauseBtns: document.querySelectorAll('.pausegrp__b[data-pause]').length,
          btnEditCookies: Boolean(document.getElementById('btnEditCookies'))
        };
      `);
      assertOk(popCheck.pendingBar && popCheck.btnEditCookies, 'popup yeni kontrolleri mevcut olmali');
      assertEqual(popCheck.pauseBtns, 2, '15 dk / 1 sa duraklatma dugmeleri mevcut olmali');
    } finally {
      await closeTarget(chrome.client, popup.targetId);
    }

    assertEqual(runtimeErrors.length, 0, `Konsol/calisma hatasi olmamali: ${runtimeErrors.join('; ')}`);
  });
} finally {
  await chrome.close();
}

runner.summary();
if (runner.failed > 0) process.exitCode = 1;
