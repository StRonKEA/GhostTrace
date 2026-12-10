import { test, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { installChromeStub, makeCookie, makeHistoryItem } from './helpers/chrome-stub.js';
installChromeStub();
const storage = await import('../lib/storage.js');
const rules = await import('../lib/rules.js');
const jobs = await import('../lib/sw/jobs.js');
const scheduler = await import('../lib/sw/scheduler.js');
const { sweepOrphanDomains } = await import('../lib/sw/sweep.js');
const { handlers } = await import('../lib/sw/handlers.js');
const { cookieRemovalUrl } = await import('../lib/cookies.js');
const { cleanDownloadsForScope } = await import('../lib/purge/downloads.js');
const { createDomainScope } = await import('../lib/domain.js');
const { createPurgeContext } = await import('../lib/purge/context.js');
const { removeCookie } = await import('../lib/cookies.js');
const { purgeDomain, purgeAllNonWhitelisted } = await import('../lib/purge/index.js');
const { claimBootstrap, releaseBootstrap } = await import('../lib/session-state.js');
const { lightBootstrap, sessionBootstrap } = await import('../lib/sw/bootstrap.js');
let stub;
beforeEach(async () => {
  stub = installChromeStub();
  storage.__resetCacheForTests();
  await chrome.storage.local.set({ ...storage.DEFAULT_SETTINGS, logLevel: 'off' });
});
afterEach(() => mock.restoreAll());

test('eski gecici kural karari yeni beyaz kurali silemez', async () => {
  await rules.setDomainRule('example.com', 'temp', { expiresAt: Date.now()-1 });
  const old = (await storage.getRules())['example.com'];
  assert.equal(old.type, 'temp');
  await rules.setDomainRule('example.com', 'white');
  assert.equal(await rules.expireDomainRule('example.com'), false);
  assert.equal((await storage.getRules())['example.com'].type, 'white');
  await rules.setDomainRule('grey.com', 'grey');
  await rules.setDomainRule('grey.com', 'white');
  assert.deepEqual(await rules.removeSessionRules(), []);
});

test('es zamanli devam guncellemeleri birbirinin sayacini ezmez', async () => {
  await Promise.all(Array.from({length:20}, (_,i) => jobs.scheduleRetry(jobs.jobName(`site${i}.com`), {failed:true})));
  assert.equal(Object.keys((await chrome.storage.session.get('gt_jobRetries')).gt_jobRetries).length,20);
});

test('erteleme hata butcesini tuketmez, otomatik basari sayaci sifirlar', async () => {
  const name = 'gt:purge:example.com';
  for(let i=0;i<10;i++) await jobs.scheduleRetry(name,{deferred:true});
  assert.equal((await chrome.storage.session.get('gt_jobRetries')).gt_jobRetries[name],0);
  await jobs.scheduleRetry(name,{failed:true});
  await scheduler.runScheduledPurge('example.com');
  assert.equal((await chrome.storage.session.get('gt_jobRetries')).gt_jobRetries[name],undefined);
  assert.equal(await chrome.alarms.get(name),undefined);
});

test('sifir gecikmeli taramada yeniden acilan site silinmez', async () => {
  await storage.updateSettings({cleanDelay:0});
  stub._state.cookies.push(makeCookie({domain:'example.com',name:'probe'}));
  let calls=0;
  mock.method(chrome.tabs,'query',async()=>++calls===1?[]:[{id:1,url:'https://example.com/'}]);
  await sweepOrphanDomains({force:true});
  assert.equal(stub._state.cookies.length,1);
  assert.equal(stub._state.browsingDataCalls.length,0);
});

test('beyaz liste istisnasinda kural degisikligi sonraki silme grubunu durdurur', async () => {
  await rules.setDomainRule('example.com','white');
  await storage.updateSettings({whitelistCleanHistory:true});
  mock.method(chrome.history,'search',async()=>{
    await rules.setDomainRule('example.com','grey');
    return [makeHistoryItem('https://example.com/private')];
  });
  const remove=mock.method(chrome.history,'deleteUrl',async()=>{});
  const result=await scheduler.runWhitelistExceptionCleanup('example.com');
  assert.equal(remove.mock.callCount(),0);
  assert.equal(result.deferred,true);
  assert.ok(await chrome.alarms.get('gt:wlclean:example.com'));
});

test('ice aktarma depo hatasinda basari dondurmez', async () => {
  mock.method(chrome.storage.local,'set',async()=>{throw new Error('disk full');});
  await assert.rejects(handlers.IMPORT_RULES({rules:[{domain:'example.com',type:'white'}]}),/disk full/);
});

test('ayar sifirlama kural veya sayac anahtarina yazmaz', async () => {
  const set=chrome.storage.local.set.bind(chrome.storage.local);
  const writes=[];
  mock.method(chrome.storage.local,'set',async payload=>{writes.push(payload);return set(payload);});
  await storage.resetOnlySettings();
  assert.ok(writes.every(p=>!('rules' in p)&&!('stats' in p)));
});

test('indirme bos silme sonucu sayilmaz ve sonraki checkpoint hatasi onceki sayimi korur', async () => {
  mock.method(chrome.downloads,'search',async()=>[{id:1,url:'https://example.com/a'}]);
  mock.method(chrome.downloads,'erase',async()=>[]);
  assert.deepEqual(await cleanDownloadsForScope(createDomainScope('example.com'),await createPurgeContext()),{count:0,failed:1});
  mock.method(chrome.downloads,'search',async()=>Array.from({length:1000},(_,id)=>({id,url:'https://example.com/a'})));
  mock.method(chrome.downloads,'erase',async({id})=>[id]);
  let calls=0;
  const ctx=await createPurgeContext();
  ctx.checkpoint=async()=>{if(++calls===2)throw new Error('changed');};
  const result=await cleanDownloadsForScope(createDomainScope('example.com'),ctx);
  assert.ok(result.count>0&&result.count<1000);
  assert.equal(result.failed,1);
});

test('IPv6 cerez silme adresi koseli parantezleri korur',()=>{
  assert.equal(cookieRemovalUrl({domain:'[::1]',path:'/',secure:true}),'https://[::1]/');
});

test('sifir gecikmeli yetim taramasinda depolama hatasi devam alarmina donusur', async () => {
  await storage.updateSettings({cleanDelay:0});
  stub._state.cookies.push(makeCookie({domain:'example.com',name:'probe'}));
  mock.method(chrome.browsingData,'remove',async()=>{throw new Error('storage failed');});
  await sweepOrphanDomains({force:true});
  assert.ok(await chrome.alarms.get('gt:purge:example.com'));
});

test('beyaz liste indirme hatasi devam gerektirir', async () => {
  await rules.setDomainRule('example.com','white');
  await storage.updateSettings({whitelistCleanDownloads:true,whitelistCleanHistory:false});
  mock.method(chrome.downloads,'search',async()=>[{id:1,url:'https://example.com/file'}]);
  mock.method(chrome.downloads,'erase',async()=>{throw new Error('denied');});
  const result=await scheduler.runWhitelistExceptionCleanup('example.com');
  assert.equal(result.failed,true);
  assert.ok(await chrome.alarms.get('gt:wlclean:example.com'));
});

test('remove basarili donse de hedef duruyorsa silindi sayilmaz', async () => {
  const cookie = makeCookie({domain:'example.com',name:'probe'});
  stub._state.cookies.push(cookie);
  mock.method(chrome.cookies,'remove',async()=>({url:'https://example.com/',name:'probe'}));
  const result=await removeCookie(cookie);
  assert.equal(result.removed,false);
  assert.equal(result.failure.reason,'TARGET_COOKIE_REMAINS');
});

test('acik ust sitenin cerezi alt hedefin dolayli silmesine karsi korunur', async () => {
  stub._state.cookies.push(makeCookie({domain:'.example.com',name:'sid'}),makeCookie({domain:'sub.example.com',name:'sid'}));
  mock.method(chrome.tabs,'query',async()=>[{id:1,url:'https://example.com/'}]);
  const remove=mock.method(chrome.cookies,'remove',async()=>{throw new Error('must not delete');});
  const result=await purgeAllNonWhitelisted();
  assert.equal(remove.mock.callCount(),0);
  assert.equal(result.failed,true);
});

test('kapsam degisikligi kuyrukta yeni kural turunu korur', async () => {
  await rules.setDomainRule('example.com','temp',{durationMinutes:1});
  await Promise.all([rules.setDomainRule('example.com','white'),rules.setRuleScope('example.com',true)]);
  const rule=(await storage.getRules())['example.com'];
  assert.equal(rule.type,'white');assert.equal(rule.subdomains,true);
});

test('baslangic sahiplenmesi tek ve hata sonrasi yeniden alinabilir', async () => {
  assert.equal((await Promise.all([claimBootstrap(),claimBootstrap()])).filter(Boolean).length,1);
  await releaseBootstrap();assert.equal(await claimBootstrap(),true);
});

test('teshis arsivi hatasi alarm hazirligini durdurmaz', async () => {
  await storage.updateSettings({developerLogging:true});
  const get=chrome.storage.local.get.bind(chrome.storage.local);
  mock.method(chrome.storage.local,'get',async keys=>{if(keys==='gt_developerLogs')throw new Error('archive unavailable');return get(keys);});
  await lightBootstrap();
  assert.ok(await chrome.alarms.get('gt:maintenance'));
});

test('baslangic hazirligi hatasinda yeni baslangic alarmi kurulur', async () => {
  const get=chrome.storage.local.get.bind(chrome.storage.local);
  mock.method(chrome.storage.local,'get',async keys=>{if(Array.isArray(keys))throw new Error('settings unavailable');return get(keys);});
  await assert.rejects(sessionBootstrap({isBrowserStartup:true}),/settings unavailable/);
  assert.ok(await chrome.alarms.get('gt:startupRetry'));
  assert.equal(await claimBootstrap(),true);
});

test('ilerlemesiz truncated isler de deneme sinirinda durur', async () => {
  const name=jobs.jobName('example.com');
  for(let i=0;i<8;i++) await jobs.scheduleRetry(name,{truncated:true});
  assert.equal(await chrome.alarms.get(name),undefined);
});

test('surekli ilk 60 hedef sonraki hedefleri ac birakmaz', async () => {
  for(let i=0;i<67;i++)stub._state.cookies.push(makeCookie({domain:`site${String(i).padStart(2,'0')}.com`,name:'probe'}));
  await sweepOrphanDomains({force:true});
  await sweepOrphanDomains({force:true});
  assert.equal((await chrome.alarms.getAll()).filter(a=>a.name.startsWith('gt:purge:')).length,67);
});

test('fabrika sifirlamasi bekleyen sayac yazisini geri getirmez', async () => {
  await rules.setDomainRule('example.com','white');
  const pending=storage.incrementStats({cookies:3});
  assert.equal((await handlers.FACTORY_RESET()).success,true);
  await pending;
  assert.equal((await storage.getStats()).cookiesDeleted,0);
  assert.deepEqual(await storage.getRules(),{});
});

test('sertlestirme ayari diske yazilamazsa basari raporlanmaz', async () => {
  mock.method(chrome.storage.local,'set',async()=>{throw new Error('disk full');});
  const result=await handlers.APPLY_HARDENING({hardening:{disableNetworkPrediction:true}});
  assert.equal(result.success,false);
});

test('yalniz depolama istegi veri silinmis site gecmisi uretmez', async () => {
  await storage.updateSettings({keepSiteHistory:true});
  await purgeDomain('empty.com');
  assert.equal((await storage.getStats()).totalCleans,0);
  await storage.flushStatsHistory();
  assert.deepEqual((await storage.getStatsHistory()).sites,{});
});

test('istatistik yazma hatasi gercek silme sonucunu kaybettirmez', async () => {
  mock.method(chrome.downloads,'search',async()=>[]);
  mock.method(chrome.history,'search',async()=>[]);
  stub._state.cookies.push(makeCookie({domain:'example.com',name:'probe'}));
  const set=chrome.storage.local.set.bind(chrome.storage.local);
  mock.method(chrome.storage.local,'set',async data=>{if(data.stats)throw new Error('stats full');return set(data);});
  const result=await purgeDomain('example.com');
  assert.equal(result.cookies,1);
  assert.equal(result.complete,true,JSON.stringify(result));
  assert.ok(result.reportingErrors.includes('stats full'));
});
