// Gecici profilde olcum; urun davranisini veya koruma kontrollerini degistirmez.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { launchChrome, attachExtension, openExtensionPage, evaluate, waitFor, sleep, closeTarget } from '../test/e2e/harness.mjs';
const dir = join('.cache','performance',new Date().toISOString().replace(/[:.]/g,'-'));
mkdirSync(dir,{recursive:true});
const report = { measurements: [], notes: ['Sentetik kural ve cerezler; varsayilan acik sekme yuku dusuk. Zamanlar bu makine ve Chrome surumune aittir.'] };
const b = await launchChrome({live:true});
try {
  const worker = await attachExtension(b.client);
  const page = await openExtensionPage(b.client,worker.extensionId,'options/options.html');
  const run = code => evaluate(b.client,page.sessionId,code);
  const sw = code => evaluate(b.client,worker.sessionId,code);
  report.browser = await b.client.send('Browser.getVersion');
  await waitFor('kurulum',()=>run(`return document.getElementById('versionBadge')?.textContent.startsWith('v');`));
  await run(`await chrome.storage.local.set({enabled:true,periodicCleanEnabled:false,trackThirdParty:false,logLevel:'off',notifyOnClean:false,cleanHistory:false,cleanDownloads:false});await chrome.runtime.sendMessage({action:'SETTINGS_CHANGED'});return true;`);
  await sw(`globalThis.perfCounts={};for(const [group,name] of [['tabs','query'],['cookies','getAll'],['cookies','remove'],['history','search'],['downloads','search'],['permissions','contains'],['storage.local','get'],['storage.session','get'],['storage.session','set']]) {
    const obj=group.split('.').reduce((a,k)=>a[k],chrome);const fn=obj[name].bind(obj);const key=group+'.'+name;
    obj[name]=(...args)=>{globalThis.perfCounts[key]=(globalThis.perfCounts[key]||0)+1;return fn(...args);};}return true;`);
  for (const rulesCount of [0,1000,5000]) {
    await run(`const rules={};for(let i=0;i<${rulesCount};i++)rules['protected'+i+'.test']={type:'white',subdomains:true,keepMode:'all',updatedAt:1};await chrome.storage.local.set({rules});return true;`);
    await sleep(500);
    for (const kind of ['manual','continuation']) {
      await run(`for(let i=0;i<100;i++)await chrome.cookies.set({url:'https://example.com/',name:'perf_'+i,value:'probe',expirationDate:Date.now()/1000+3600});return true;`);
      await sleep(500);
      await sw('globalThis.perfCounts={};return true;');
      const start=performance.now();
      let result;
      if(kind==='manual') result=await run(`return await chrome.runtime.sendMessage({action:'PURGE_DOMAIN',domain:'example.com'});`);
      else {
        await run(`await chrome.storage.session.remove('gt_cleanupResults');await chrome.alarms.create('gt:job:site:example.com',{when:Date.now()+300});return true;`);
        await waitFor('devam bitti',()=>run(`return (await chrome.storage.session.get('gt_cleanupResults')).gt_cleanupResults?.['example.com']?.cookies===100 && !await chrome.alarms.get('gt:job:site:example.com');`));
        result=await run(`return (await chrome.storage.session.get('gt_cleanupResults')).gt_cleanupResults['example.com'];`);
      }
      if (result.cookies !== 100 || result.status !== 'complete') throw new Error('Olcum temizligi tamamlanmadi');
      report.measurements.push({kind,rulesCount,cookies:100,elapsedMs:Math.round(performance.now()-start),result,calls:await sw('return globalThis.perfCounts;')});
    }
  }
  // CPU maliyetini IPC'den ayir: gercek worker'da degismeyen ayar imzasi.
  report.signature = await sw(`const {rules,...rest}=await chrome.storage.local.get(null);const settings={...rest,rules};const start=performance.now();let bytes=0;for(let i=0;i<1000;i++)bytes=JSON.stringify(Object.fromEntries(Object.entries(settings).filter(([k])=>k!=='stats'))).length;return {iterations:1000,rules:Object.keys(rules).length,elapsedMs:performance.now()-start,characters:bytes};`);
  const popup = await openExtensionPage(b.client,worker.extensionId,'popup/popup.html');
  // Gercek hedefi aktive et; sayfa yukleme ag maliyeti olcume dahil degil.
  await run(`const tab=await chrome.tabs.create({url:'https://example.com/'});await chrome.tabs.update(tab.id,{active:true});return true;`);
  await b.client.send('Page.reload',{},popup.sessionId);await sleep(3000);
  await sw('globalThis.perfCounts={};return true;');
  await sleep(10000);
  report.popup10Seconds = await sw('return globalThis.perfCounts;');
  await closeTarget(b.client,popup.targetId);
  await sleep(2000);await sw('globalThis.perfCounts={};return true;');
  await sleep(10000);
  report.withoutPopup10Seconds = await sw('return globalThis.perfCounts;');
  console.log(JSON.stringify(report,null,2));
} finally {
  writeFileSync(join(dir,'results.json'),JSON.stringify(report,null,2));
  await b.close();console.log(`Rapor: ${dir}`);
}
