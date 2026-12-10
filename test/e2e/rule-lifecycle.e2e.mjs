// Kayitli Chrome profilinde kural omru: gercek saat ve gercek yeniden baslatma.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { launchChrome, attachExtension, openExtensionPage, evaluate,
  waitFor, createRunner, assertOk, assertEqual } from './harness.mjs';

if (!process.env.GT_PROFILE || !process.env.GT_CHROME) throw new Error('Test profili ve Chrome gerekli');
const out = join('.cache', 'rule-lifecycle', new Date().toISOString().replace(/[:.]/g, '-'));
mkdirSync(out, {recursive:true});
const runner = createRunner();
const prefix = `gt_lifecycle_${Date.now()}`;
const hosts = {white:'google.com',grey:'wikipedia.org',temp:'mozilla.org',custom:'github.com',session:'bbc.com'};
let browser;
let run;
const launch = async refreshExtension => {
  browser = await launchChrome({live:true,headless:false,registeredExtension:true,refreshExtension,
    profileDir:process.env.GT_PROFILE,chromePath:process.env.GT_CHROME,keepProfile:true});
  const {extensionId} = await attachExtension(browser.client);
  const page = await openExtensionPage(browser.client, extensionId, 'options/options.html');
  run = code => evaluate(browser.client,page.sessionId,code);
};
const msg = value => run(`return await chrome.runtime.sendMessage(${JSON.stringify(value)});`);
const names = async host => (await browser.client.send('Storage.getCookies')).cookies
  .filter(c=>c.domain.replace(/^\./,'')===host && c.name.startsWith(prefix)).map(c=>c.name).sort();
const cookie = async (host, suffix, session=false) => {
  const value={url:`https://${host}/`,name:`${prefix}_${suffix}`,value:'probe',...(session?{}:{expirationDate:Date.now()/1000+86400})};
  assertOk(await run(`return await chrome.cookies.set(${JSON.stringify(value)});`), 'test cerezi yazilmali');
};
const rule = async (host,type,options={}) => assertOk((await msg({action:'SET_RULE',domain:host,type,options:{subdomains:true,...options}})).success);
let expiresAt;
try {
  await launch(true);
  await run(`await chrome.storage.local.set({enabled:false,rules:{},developerLogging:true,logLevel:'info',
    periodicCleanEnabled:false,cleanOnStartup:false,cleanDelay:30,trackThirdParty:false,
    cleanCookies:true,whitelistCleanHistory:false,whitelistCleanDownloads:false}); return true;`);
  await msg({action:'SETTINGS_CHANGED'});
  await rule(hosts.white,'white');
  await rule(hosts.grey,'grey');
  expiresAt=Date.now()+120000;
  await rule(hosts.temp,'temp',{expiresAt,durationMinutes:2});
  await rule(hosts.custom,'white',{keepMode:'custom',keepCookies:[`${prefix}_keep`]});
  await rule(hosts.session,'white',{keepMode:'session'});
  for(const host of [hosts.white,hosts.grey,hosts.temp]) await cookie(host,'keep');
  await cookie(hosts.custom,'keep'); await cookie(hosts.custom,'remove');
  await cookie(hosts.session,'session',true); await cookie(hosts.session,'persistent');
  await run(`await chrome.storage.local.set({enabled:true}); return true;`);
  await msg({action:'SETTINGS_CHANGED'});
  await runner.test('beyaz, gri ve aktif gecici koruma manuel temizligi durdurur',async()=>{
    for(const host of [hosts.white,hosts.grey,hosts.temp]) {
      const result=await msg({action:'PURGE_DOMAIN',domain:host});
      assertOk(result.protected,`${host}: koruma bildirilmeli`);
      assertEqual(await names(host),[`${prefix}_keep`],`${host}: veri korunmali`);
    }
  });
  await runner.test('secici koruma yalnizca izin verilen cerez adini saklar',async()=>{
    await msg({action:'PURGE_DOMAIN',domain:hosts.custom});
    assertEqual(await names(hosts.custom),[`${prefix}_keep`]);
  });
  await runner.test('oturum cerezi modu kalici cerezi siler oturum cerezini korur',async()=>{
    await msg({action:'PURGE_DOMAIN',domain:hosts.session});
    assertEqual(await names(hosts.session),[`${prefix}_session`]);
  });
  if(runner.results.some(r=>!r.ok)) throw new Error('On kosul basarisiz; yeniden baslatma olculemedi');
  const boundary=Date.now();
  assertOk(boundary<expiresAt-30000,'yeniden baslatma icin gecici izin suresi kalmali');
  await browser.close();browser=null;
  await launch(false);
  await runner.test('gercek onStartup gri kurali kaldirir beyaz ve gecici kurallari korur',async()=>{
    await waitFor('gercek startup',async()=> (await msg({action:'GET_LOGS'})).logs.some(e=>e.message==='Tarayici baslatildi'&&e.timestamp>=boundary));
    await waitFor('gri veri silindi',async()=>!(await names(hosts.grey)).length);
    const rules=await run(`return (await chrome.storage.local.get('rules')).rules;`);
    assertEqual(rules[hosts.grey],undefined);
    assertEqual(rules[hosts.white].type,'white');
    assertEqual(rules[hosts.temp].expiresAt,expiresAt,'yeniden baslatma izin suresini uzatmamali');
    assertOk(Date.now()<expiresAt,'sure dolmadan kontrol edilmeli');
    assertEqual(await names(hosts.temp),[`${prefix}_keep`]);
    assertEqual(await names(hosts.white),[`${prefix}_keep`]);
  });
  await runner.test('gercek sure dolunca gecici izin kalkar ve kapali hedef temizlenir',async()=>{
    await waitFor('gecici izin bitisi ve temizlik',async()=>!(await names(hosts.temp)).length,
      {timeoutMs:Math.max(1000,expiresAt-Date.now())+120000});
    assertOk(Date.now()>=expiresAt,'erken silme olmamali');
    assertEqual((await run(`return (await chrome.storage.local.get('rules')).rules;`))[hosts.temp],undefined);
    assertEqual(await names(hosts.white),[`${prefix}_keep`]);
  });
} catch(error) {
  console.error(error);process.exitCode=1;
  writeFileSync(join(out,'error.txt'),error.stack||String(error));
} finally {
  if(browser&&run) try {
    const logs=await msg({action:'EXPORT_LOGS',format:'json'});
    writeFileSync(join(out,'logs.json'),logs.content);
  } catch(error) {console.error('Gunluk alinamadi:',error.message);process.exitCode=1;}
  runner.summary();
  writeFileSync(join(out,'results.json'),JSON.stringify({expiresAt,results:runner.results},null,2));
  if(browser)await browser.close();
  console.log(`Rapor: ${out}`);
}
