// Kontrollu hata enjeksiyonu; gercek Chrome silme, alarm ve UI yollari.
import { launchChrome, attachExtension, openExtensionPage, visit, evaluate, sleep,
  waitFor, createRunner, assertOk, assertEqual } from './harness.mjs';
import { makeMsg, makeEval, applySettings, setTestCookie } from './features-common.mjs';

const chrome = await launchChrome({ live: true });
const runner = createRunner();
try {
  const worker = await attachExtension(chrome.client);
  const page = await openExtensionPage(chrome.client, worker.extensionId, 'options/options.html');
  const run = makeEval(chrome, page);
  const msg = makeMsg(chrome, page);
  const sw = code => evaluate(chrome.client, worker.sessionId, code);
  await applySettings(msg, run, { enabled: false, rules: {}, cleanCookies: true, cleanHistory: true });

  await runner.test('islem sirasinda koruma degisince sonraki depolama silme durur', async () => {
    await setTestCookie(run, 'example.com');
    await run(`await chrome.history.addUrl({url:'https://example.com/race-probe'}); return true;`);
    await sw(`
      globalThis.originalRemoveCookie = chrome.cookies.remove;
      globalThis.originalRaceStorage = chrome.browsingData.remove;
      globalThis.raceStorageCalls = 0;
      chrome.browsingData.remove = async (...args) => {
        globalThis.raceStorageCalls++;
        return globalThis.originalRaceStorage.apply(chrome.browsingData, args);
      };
      chrome.cookies.remove = async (...args) => {
        const result = await globalThis.originalRemoveCookie.apply(chrome.cookies, args);
        await chrome.storage.local.set({rules: {'example.com': {type:'white'}}});
        await new Promise(resolve => setTimeout(resolve, 100));
        return result;
      }; return true;
    `);
    try {
      const result = await msg({ action: 'PURGE_DOMAIN', domain: 'example.com' });
      assertOk(result.deferred, 'koruma degisikligi ertelenme olarak bildirilmeli');
      assertEqual(await sw('return globalThis.raceStorageCalls;'), 0, 'sonraki depolama adimi durmali');
    } finally {
      await sw(`chrome.cookies.remove = globalThis.originalRemoveCookie; delete globalThis.originalRemoveCookie; return true;`);
      await sw(`chrome.browsingData.remove = globalThis.originalRaceStorage; delete globalThis.originalRaceStorage; delete globalThis.raceStorageCalls; return true;`);
      await applySettings(msg, run, { rules: {} });
    }
  });

  await runner.test('ilerlemesiz hatalarda devam isi sinirda sonlanir', async () => {
    const result = await run(`
      const {scheduleRetry, jobName} = await import(chrome.runtime.getURL('lib/sw/jobs.js'));
      const name = jobName('retry.example');
      const results = [];
      for (let i = 0; i < 8; i++) results.push(await scheduleRetry(name, {failed:true}));
      return {results, alarm: Boolean(await chrome.alarms.get(name)),
        retries: (await chrome.storage.session.get('gt_jobRetries')).gt_jobRetries[name]};
    `);
    assertEqual(result.alarm, false, 'sinirsiz alarm kurulmamalidir');
    assertEqual(result.results.at(-1), false, 'tukenme bildirilmeli');
    assertEqual(result.retries, undefined, 'eski sayac silinmeli');
  });

  await runner.test('popup kismi temizlik mesajini ve tekrar kullanilabilir dugmeyi gosterir', async () => {
    const tab = await visit(chrome.client, 'https://example.com/');
    await setTestCookie(run, 'example.com');
    await sw(`globalThis.originalStorageRemove = chrome.browsingData.remove;
      chrome.browsingData.remove = async () => {throw new Error('E2E storage failure');}; return true;`);
    try {
      const popup = await openExtensionPage(chrome.client, worker.extensionId, 'popup/popup.html');
      await chrome.client.send('Target.activateTarget', { targetId: tab.targetId });
      await chrome.client.send('Page.reload', {}, popup.sessionId);
      const ui = code => evaluate(chrome.client, popup.sessionId, code);
      await waitFor('popup temizleme dugmesi', () => ui(`return document.body.innerText.includes('example.com') && !document.getElementById('btnPurgeNow').disabled;`));
      await ui(`document.getElementById('btnPurgeNow').click(); document.getElementById('btnConfirmYes').click(); return true;`);
      await waitFor('kismi sonuc', () => ui(`const {t} = await import(chrome.runtime.getURL('lib/i18n.js')); return document.getElementById('errorNotice').textContent === t('popup.cleanup_partial');`));
      assertOk(await ui(`return !document.getElementById('btnPurgeNow').disabled;`), 'dugme yeniden kullanilabilmeli');
      await setTestCookie(run, 'example.com');
      await chrome.client.send('Page.reload', {}, page.sessionId);
      await waitFor('site verileri gezinme hazir', () => run(`return document.getElementById('versionBadge')?.textContent === 'v' + chrome.runtime.getManifest().version;`));
      await run(`document.querySelector('[data-tab="site-data-tab"]').click(); return true;`);
      await waitFor('site temizleme satiri', () => run(`return [...document.querySelectorAll('tr')].some(row => row.textContent.includes('example.com') && row.querySelector('.btn-purge-site'));`));
      await run(`const row = [...document.querySelectorAll('tr')].find(row => row.textContent.includes('example.com') && row.querySelector('.btn-purge-site')); row.querySelector('.btn-purge-site').click(); document.getElementById('modalBtnConfirm').click(); return true;`);
      await waitFor('site verileri kismi sonuc', () => run(`const {t} = await import(chrome.runtime.getURL('lib/i18n.js')); return document.getElementById('optionsToast').textContent.includes(t('popup.cleanup_partial'));`));
    } finally {
      await sw(`chrome.browsingData.remove = globalThis.originalStorageRemove; delete globalThis.originalStorageRemove; return true;`);
    }
  });
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  await sleep(100);
  runner.summary();
  await chrome.close();
}
