// Gercek Chrome'da surekli oturum + periyodik yeniden baslatma.
// Bilinen veri isaretleri once/sonra okunur; bir test hatasi yeniden denenip gizlenmez.
import { mkdirSync, writeFileSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { getRootDomain } from '../../lib/domain.js';
import { launchChrome, attachExtension, openExtensionPage, visit, closeTarget,
  evaluate, waitFor, sleep, assertOk, assertEqual } from './harness.mjs';

if (!process.env.GT_PROFILE || !process.env.GT_CHROME) throw new Error('GT_PROFILE ve GT_CHROME gerekli');
const minutes = Number(process.env.GT_LONG_MINUTES || 180);
if (!Number.isFinite(minutes) || minutes < 1 || minutes > 1440) throw new Error('Gecersiz test suresi');
const sites = ['https://www.google.com/', 'https://www.youtube.com/',
  'https://www.wikipedia.org/', 'https://github.com/', 'https://www.microsoft.com/',
  'https://www.amazon.com/', 'https://www.reddit.com/', 'https://stackoverflow.com/',
  'https://www.bbc.com/', 'https://www.mozilla.org/'];
const loadMode = process.env.GT_LOAD_MODE === '1';
if (loadMode) sites.push(
  'https://www.apple.com/', 'https://www.adobe.com/', 'https://www.nvidia.com/',
  'https://www.intel.com/', 'https://www.samsung.com/', 'https://www.spotify.com/',
  'https://www.netflix.com/', 'https://www.imdb.com/', 'https://www.twitch.tv/',
  'https://www.cnn.com/', 'https://www.reuters.com/', 'https://www.theguardian.com/',
  'https://www.nytimes.com/', 'https://www.etsy.com/', 'https://www.ebay.com/',
  'https://www.booking.com/', 'https://www.tripadvisor.com/', 'https://www.paypal.com/',
  'https://www.dropbox.com/', 'https://www.cloudflare.com/'
);
const batchSize = loadMode ? 12 : 8;
const cycleIntervalMs = (loadMode ? 10 : 15) * 60000;
const candidates = sites.slice(2);
// GhostTrace yuklu olmayan Chrome'da da probe cerezi 30 sn icinde kayboldu.
// Bu origin cookie yoklugu icin eklentiye ozgu bir oracle olamaz.
const unstableFixtures = new Set(['https://www.paypal.com/']);
const started = Date.now();
const out = join('.cache', 'long-use', new Date(started).toISOString().replace(/[:.]/g, '-'));
mkdirSync(out, { recursive: true });
const marker = `gt_long_${started}`;
const q = JSON.stringify;
const report = { started: new Date(started).toISOString(), requestedMinutes: minutes,
  profile: process.env.GT_PROFILE, sites, loadMode, batchSize, cycleIntervalMs,
  cycles: [], checks: 0, failures: [], exclusions: [] };
let browser;
let run;
let extensionId;
let currentCycle = 0;
const protectedSites = [];
const save = () => writeFileSync(join(out, 'summary.json'), JSON.stringify(report, null, 2));
const record = event => appendFileSync(join(out, 'measurements.jsonl'), JSON.stringify({ at: new Date().toISOString(), cycle: currentCycle, ...event }) + '\n');
const launch = async (refreshExtension = false) => {
  browser = await launchChrome({ live: true, headless: false, registeredExtension: true,
    refreshExtension, keepProfile: true, profileDir: process.env.GT_PROFILE, chromePath: process.env.GT_CHROME });
  const worker = await attachExtension(browser.client);
  extensionId = worker.extensionId;
  const page = await openExtensionPage(browser.client, extensionId, 'options/options.html');
  run = code => evaluate(browser.client, page.sessionId, code);
  record({ type: 'browser', version: await browser.client.send('Browser.getVersion') });
};
const settings = async patch => {
  await run(`await chrome.storage.local.set(${q(patch)}); return true;`);
  const result = await run(`return await chrome.runtime.sendMessage({action:'SETTINGS_CHANGED'});`);
  assertOk(result?.success, 'ayar bildirimi basarili olmali');
};
const cookies = async () => (await browser.client.send('Storage.getCookies')).cookies.filter(c=>c.name.startsWith(marker));
const close = async tab => assertOk(await closeTarget(browser.client, tab.targetId), 'sekme kapanmali');
const seed = async (tab, key) => {
  const info = await evaluate(browser.client, tab.sessionId, `
    if(location.protocol!=='https:') throw new Error('HTTPS sayfasi yuklenmedi');
    localStorage.setItem(${q(key)},'probe');
    await new Promise((resolve,reject)=>{
      const req=indexedDB.open(${q(key)},1);
      req.onupgradeneeded=()=>req.result.createObjectStore('probe');
      req.onerror=()=>reject(req.error);
      req.onsuccess=()=>{ const db=req.result; const tx=db.transaction('probe','readwrite');
        tx.objectStore('probe').put('probe','value'); tx.oncomplete=()=>{db.close();resolve();};
        tx.onerror=()=>{db.close();reject(tx.error);}; };
    });
    return {origin:location.origin,host:location.hostname,title:document.title};
  `);
  assertOk(!/denied|blocked|robot|captcha|humanity|access to this page/i.test(info.title), `site erisimi engellendi: ${info.title}`);
  const written = await run(`return await chrome.cookies.set({url:${q(info.origin)},name:${q(key)},value:'probe',expirationDate:Date.now()/1000+86400});`);
  assertOk(written, 'cerez yerlestirilmeli');
  record({type:'cookie-seeded',host:info.host,key,domain:written.domain,path:written.path,secure:written.secure,expirationDate:written.expirationDate});
  return { ...info, key, tab };
};
const verifyStorage = async (s, present, tab = s.tab) => {
  const actual = await evaluate(browser.client, tab.sessionId, `
    const dbs=await indexedDB.databases();
    let value=null;
    if(dbs.some(db=>db.name===${q(s.key)})) value=await new Promise((resolve,reject)=>{
      const req=indexedDB.open(${q(s.key)}); req.onerror=()=>reject(req.error);
      req.onsuccess=()=>{const db=req.result;const tx=db.transaction('probe');const get=tx.objectStore('probe').get('value');
        get.onsuccess=()=>{db.close();resolve(get.result);};get.onerror=()=>{db.close();reject(get.error);};};
    });
    return {origin:location.origin,local:localStorage.getItem(${q(s.key)}),indexed:value};
  `);
  assertEqual(actual, {origin:s.origin,local:present?'probe':null,indexed:present?'probe':null}, `${s.host}: localStorage/IndexedDB`);
  report.checks += 2;
  record({ type: 'storage-check', host: s.host, present, actual });
};
const snapshot = async label => {
  const data = await run(`const session=await chrome.storage.session.get(null); const local=await chrome.storage.local.get('gt_developerLogs');
    return {sessionBytes:await chrome.storage.session.getBytesInUse(null),
      archiveBytes:await chrome.storage.local.getBytesInUse('gt_developerLogs'),archiveCount:(local.gt_developerLogs||[]).length,
      sessionLogCount:(session.gt_logs||[]).length,retries:session.gt_jobRetries||{},alarms:await chrome.alarms.getAll()};`);
  assertOk(data.archiveCount <= 5000 && data.sessionLogCount <= 500, 'gunluk sinirlari korunmali');
  // JSON anahtari/kota hesabina kucuk ek pay; sinir 2 MiB arsiv + anahtar.
  assertOk(data.archiveBytes < 2 * 1024 * 1024 + 1024, 'kalici arsiv boyutu sinirli olmali');
  record({ type:'snapshot',label,...data });
  return data;
};
const exportLogs = async label => {
  const result = await run(`return await chrome.runtime.sendMessage({action:'EXPORT_LOGS',format:'json'});`);
  assertOk(result.success, 'gunluk disari aktarilmali');
  writeFileSync(join(out, `${label}-logs.json`), result.content);
  const logs = JSON.parse(result.content).logs.filter(e=>e.timestamp>=started);
  const errors = logs.filter(e=>e.level==='ERROR');
  record({type:'log-review',label,entries:logs.length,errors,warnings:logs.filter(e=>e.level==='WARN')});
  assertEqual(errors.length,0,'test suresinde ERROR kaydi olmamali');
};

console.log(`Uzun kullanim: ${minutes} dakika; rapor: ${out}`);
save();
try {
  await launch(true);
  await settings({enabled:false,developerLogging:true,logLevel:'info',rules:{},trackThirdParty:false,
    cleanOnStartup:false,periodicCleanEnabled:false,cleanDelay:60,cleanCookies:true,
    cleanLocalStorage:true,cleanIndexedDB:true,cleanHistory:true,cleanDownloads:true});
  // Test profilinden kalmis gorevler bu kosunun verilerine karismasin.
  await run(`for(const a of await chrome.alarms.getAll()) if(a.name.startsWith('gt:purge:')||a.name.startsWith('gt:job:')||a.name==='gt:sweepRetry') await chrome.alarms.clear(a.name); return true;`);
  for (const url of sites.slice(0,2)) {
    const tab=await visit(browser.client,url,{settleMs:3000});
    const s=await seed(tab,`${marker}_protected_${protectedSites.length}`);
    assertOk((await run(`return await chrome.runtime.sendMessage({action:'SET_RULE',domain:${q(s.host)},type:'white',options:{subdomains:true}});`)).success);
    protectedSites.push(s);
    await verifyStorage(s,true);
  }
  while (Date.now()-started < minutes*60000) {
    currentCycle++;
    const cycleStarted=Date.now();
    console.log(`Tur ${currentCycle}: ${new Date().toISOString()}`);
    await settings({enabled:false});
    const active=[];
    const batch = Array.from({length:candidates.length}, (_, i) =>
      candidates[((currentCycle-1)*batchSize+i)%candidates.length]);
    for(const url of batch) {
      if (unstableFixtures.has(url)) {
        const exclusion={cycle:currentCycle,requested:url,reason:'probe-cookie-disappears-without-extension'};
        report.exclusions.push(exclusion); record({type:'not-measured',...exclusion}); save();
        console.log(`OLCULEMEDI: ${url} | eklentisiz kontrolde test cerezi kayboluyor`);
        continue;
      }
      record({type:'navigation-start',requested:url});
      const tab=await visit(browser.client,url,{settleMs:2500});
      const access = await waitFor(`sayfa yuklendi: ${url}`, async () => {
        const state = await evaluate(browser.client, tab.sessionId,
          `return {title:document.title,url:location.href,ready:document.readyState,
            error:document.querySelector('#main-frame-error .error-code')?.textContent || null};`);
        return state.url !== 'about:blank' && state.ready !== 'loading' ? state : false;
      }, {timeoutMs:30000});
      record({type:'navigation-result',requested:url,...access});
      const browserError = access.url.startsWith('chrome-error://') || Boolean(access.error);
      if (browserError || /denied|blocked|robot|captcha|humanity|access to this page/i.test(access.title)) {
        const exclusion = {cycle:currentCycle,requested:url,...access,
          reason:browserError ? 'browser-navigation-error' : 'site-access-challenge'};
        report.exclusions.push(exclusion);
        record({type:'not-measured',...exclusion});
        save();
        console.log(`OLCULEMEDI: ${url} | ${access.error || access.title}`);
        await close(tab);
        continue;
      }
      const s=await seed(tab,`${marker}_${currentCycle}_${active.length}`);
      active.push(s); await verifyStorage(s,true);
      if(active.length===batchSize) break;
    }
    assertEqual(active.length,batchSize,'yeterli erisilebilir site bulunmali');
    const keys=active.map(s=>s.key);
    const presentCookies=(await cookies()).filter(c=>keys.includes(c.name));
    record({type:'cookie-baseline',expected:active.map(s=>({host:s.host,key:s.key})),
      actual:presentCookies.map(({name,domain,path,expires})=>({name,domain,path,expires})),
      missing:active.filter(s=>!presentCookies.some(c=>c.name===s.key)).map(s=>({host:s.host,key:s.key}))});
    assertEqual(presentCookies.length,batchSize,'tum hedeflerin onceki cerezleri mevcut');
    record({type:'seeded',sites:active.map(({host,origin,key})=>({host,origin,key}))});
    await settings({enabled:true,cleanOnStartup:currentCycle%2===0});
    // Tum hedefler acikken toplu temizleme: test verileri korunmali.
    const bulk=await run(`return await chrome.runtime.sendMessage({action:'PURGE_ALL_NON_WHITELIST'});`);
    record({type:'open-tab-bulk',result:bulk});
    assertEqual((await cookies()).filter(c=>keys.includes(c.name)).length,batchSize,'acik sekme cerezleri korunmali');
    for(const s of active) await verifyStorage(s,true);
    for(const s of active) await close(s.tab);
    if(currentCycle%3===0) {
      for(const s of protectedSites) await close(s.tab);
      const boundary=Date.now();
      await snapshot('before-restart'); await exportLogs(`cycle-${currentCycle}-before-restart`);
      await browser.close();browser=null;
      await launch();
      await waitFor('gercek onStartup',()=>run(`return (await chrome.runtime.sendMessage({action:'GET_LOGS'})).logs.some(e=>e.message==='Tarayici baslatildi'&&e.timestamp>=${boundary});`));
      record({type:'restart',startupCleanup:currentCycle%2===0});
      for(const s of protectedSites) s.tab=await visit(browser.client,s.origin,{settleMs:2500});
    }
    const cleanupStart=Date.now();
    await waitFor('tum hedeflerin gercek cerez temizligi',async()=>!(await cookies()).some(c=>keys.includes(c.name)),{timeoutMs:180000});
    // Ayni kuyruktaki depolama asamasi da bitsin: her hedefin sonucunu denetle.
    await waitFor('hedef temizligi tamamlandi',()=>run(`const s=(await chrome.storage.session.get('gt_cleanupResults')).gt_cleanupResults||{};
      return ${q(active.map(s=>getRootDomain(s.host)))}.every(host=>s[host]?.status==='complete'&&s[host].at>=${cycleStarted});`),{timeoutMs:30000}).catch(async error=>{
      // Toplu baslangic temizligi host basina sonuc uretmez; yalniz bu dalda dogrudan sonraki veri olcumu yapilir.
      if(!(currentCycle%3===0 && currentCycle%2===0)) throw error;
    });
    await settings({enabled:false});
    for(const s of active) {
      const tab=await visit(browser.client,s.origin,{settleMs:2000});
      await verifyStorage(s,false,tab); await close(tab);
    }
    for(const s of protectedSites) {
      await verifyStorage(s,true);
      assertOk((await cookies()).some(c=>c.name===s.key),'ilk turdan beri korunan cerez yerinde');
      report.checks++;
    }
    await settings({enabled:true});
    const state=await snapshot('cycle-end');
    const targetAlarms = new Set(active.map(s=>`gt:purge:${getRootDomain(s.host)}`));
    assertOk(!state.alarms.some(a=>targetAlarms.has(a.name)), 'temizlenen hedeflerin gecikmeli alarmlari bitmeli');
    record({type:'target-alarm-check',targets:[...targetAlarms],remaining:0});
    await exportLogs(`cycle-${currentCycle}`);
    report.cycles.push({cycle:currentCycle,at:new Date().toISOString(),elapsedMs:Date.now()-cycleStarted,
      cleanupWaitMs:Date.now()-cleanupStart,alarmCount:state.alarms.length,status:'passed'});
    save();console.log(`PASS tur ${currentCycle}; kontroller: ${report.checks}`);
    // Oturumlar arasinda da yasamaya devam eder; dakika basi durumu kaydet.
    const next=Math.min(started+minutes*60000,cycleStarted+cycleIntervalMs);
    while(Date.now()<next){await sleep(Math.min(60000,next-Date.now()));await snapshot('idle');}
  }
  await exportLogs('final');
  report.status=report.exclusions.length ? 'passed-with-exclusions' : 'passed';
} catch(error) {
  report.status='failed';report.failures.push({cycle:currentCycle,error:error.stack});
  console.error(error);process.exitCode=1;
  if(browser&&run) try{await exportLogs('failure');}catch(e){console.error(e.message);}
} finally {
  report.finished=new Date().toISOString();report.actualMinutes=(Date.now()-started)/60000;
  save();if(browser)await browser.close();
  console.log(`${report.status}: ${report.cycles.length} tur, ${report.checks} veri kontrolu; ${out}`);
}
