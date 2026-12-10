// Gercek alarm dispatch'i ve worker kesintisi. Motor sayfa baglamindan cagrilmaz.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { launchChrome, attachExtension, openExtensionPage, evaluate, waitFor,
  createRunner, assertEqual, assertOk } from './harness.mjs';

const browser = await launchChrome({ live: true });
const runner = createRunner();
const out = join('.cache', 'worker-interruption', new Date().toISOString().replace(/[:.]/g, '-'));
mkdirSync(out, { recursive: true });
try {
  let worker = await attachExtension(browser.client);
  const page = await openExtensionPage(browser.client, worker.extensionId, 'options/options.html');
  const run = code => evaluate(browser.client, page.sessionId, code);
  await waitFor('ilk kurulum tamamlandi', () => run(`return (await chrome.storage.session.get('gt_bootstrapped')).gt_bootstrapped?.state === 'complete';`));
  for (const point of [
    { key: 'gt_bootstrapJob', after: true },
    { key: 'gt_bootstrapStages', after: false },
    { key: 'gt_bootstrapStages', after: true }
  ]) {
    await runner.test(`${point.key} ${point.after ? 'yazildiktan sonra' : 'yazilmadan once'} worker kesintisi`, async () => {
      worker = await attachExtension(browser.client);
      await run(`
        await chrome.storage.local.set({ enabled: true, cleanOnStartup: true, periodicCleanEnabled: false,
          trackThirdParty: false, notifyOnClean: false, rules: {'iana.org': {type:'white',subdomains:true}} });
        await chrome.storage.session.remove(['gt_bootstrapped','gt_bootstrapStages','gt_startupCleanupComplete','gt_startupRules','gt_startupTargets','gt_startupCutoff']);
        await chrome.storage.session.set({gt_bootstrapPending:[],gt_bootstrapJob:{isBrowserStartup:true,receivedAt:Date.now()-1000}});
        for (const host of ['example.com','iana.org']) await chrome.cookies.set({url:'https://'+host+'/',name:'interruption_probe',value:'keep',expirationDate:Date.now()/1000+3600});
        return true;
      `);
      await evaluate(browser.client, worker.sessionId, `
        const original = chrome.storage.session.set.bind(chrome.storage.session);
        globalThis.interruptionReached = false;
        chrome.storage.session.set = async data => {
          if (Object.hasOwn(data, ${JSON.stringify(point.key)}) && !globalThis.interruptionReached) {
            if (${point.after}) await original(data);
            globalThis.interruptionReached = true;
            await new Promise(() => {});
          }
          return original(data);
        }; return true;
      `);
      await run(`await chrome.alarms.create('gt:startupRetry',{when:Date.now()+300});return true;`);
      await waitFor('worker hedef noktada bekliyor', () => evaluate(browser.client, worker.sessionId, 'return globalThis.interruptionReached;'));
      assertOk(await run(`return Boolean(await chrome.alarms.get('gt:startupRetry'));`), 'kesinti oncesi guvence alarmi mevcut');
      const oldTarget = worker.target.targetId;
      await browser.client.send('ServiceWorker.enable', {}, page.sessionId);
      await browser.client.send('ServiceWorker.stopAllWorkers', {}, page.sessionId);
      await waitFor('eski worker kapandi', async () => !(await browser.client.send('Target.getTargets')).targetInfos.some(t => t.targetId === oldTarget));
      // Yalniz gercek guvence alarminin saatini test icin one al.
      await run(`await chrome.alarms.create('gt:startupRetry',{when:Date.now()+500});return true;`);
      await waitFor('alarm yeni worker ile isi tamamladi', () => run(`return (await chrome.storage.session.get('gt_startupCleanupComplete')).gt_startupCleanupComplete===true;`), {timeoutMs:30000});
      const cookies = (await browser.client.send('Storage.getCookies')).cookies.filter(c => c.name === 'interruption_probe');
      assertEqual(cookies.map(c => c.domain.replace(/^\./, '')).sort(), ['iana.org'], 'korunan cerez kalmali, digeri silinmeli');
      await waitFor('kuyruk ve alarm tamamlandi', () => run(`const s=await chrome.storage.session.get('gt_bootstrapJob');return !s.gt_bootstrapJob && !await chrome.alarms.get('gt:startupRetry');`));
      const next = await attachExtension(browser.client);
      assertEqual(await evaluate(browser.client,next.sessionId,'return typeof globalThis.interruptionReached;'), 'undefined', 'yeni worker eski bellek/hata enjeksiyonunu tasimamali');
    });
  }
} catch (error) { console.error(error); process.exitCode = 1; }
finally {
  runner.summary();
  writeFileSync(join(out, 'results.json'), JSON.stringify({results:runner.results}, null, 2));
  await browser.close();
  console.log(`Rapor: ${out}`);
}
