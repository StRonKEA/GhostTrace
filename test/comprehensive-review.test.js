import { test, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { installChromeStub, makeCookie, makeHistoryItem } from './helpers/chrome-stub.js';
installChromeStub();
const storage = await import('../lib/storage.js');
const rules = await import('../lib/rules.js');
const purge = await import('../lib/purge/index.js');
const scheduler = await import('../lib/sw/scheduler.js');
const session = await import('../lib/session-state.js');
const { handlers } = await import('../lib/sw/handlers.js');
const { sessionBootstrap } = await import('../lib/sw/bootstrap.js');
const privacy = await import('../lib/privacy.js');
let stub;
beforeEach(async () => {
  stub = installChromeStub(); storage.__resetCacheForTests();
  await storage.updateSettings({ ...storage.DEFAULT_SETTINGS, logLevel: 'off', periodicCleanEnabled: false });
});
afterEach(() => mock.restoreAll());

test('R01: alt hedef kapsam disi ust cerezi silemez', async () => {
  stub._state.cookies.push(makeCookie({domain:'.example.com',name:'same'}),makeCookie({domain:'sub.example.com',name:'same'}));
  const result = await purge.purgeDomain('sub.example.com');
  assert.equal(result.failed,true);
  assert.equal(stub._state.cookies.length,2);
});
test('R01: kapsam icindeki yan silmeler de muhasebeye katilir', async () => {
  stub._state.cookies.push(makeCookie({domain:'sub.example.com',name:'same'}),makeCookie({domain:'.example.com',name:'same'}));
  const result = await purge.purgeDomain('example.com');
  assert.equal(result.cookies,2);
  assert.equal(stub._state.cookies.length,0);
});
test('R02: suresi dolmus alt kural ust beyaz listeyi maskelemez', async () => {
  await storage.updateSettings({rules:{'example.com':{type:'white',subdomains:true},'sub.example.com':{type:'temp',expiresAt:1}}});
  stub._state.history.push(makeHistoryItem('https://sub.example.com/private'));
  assert.equal((await purge.purgeDomain('sub.example.com')).protected,true);
  assert.equal(stub._state.history.length,1);
});
test('R03: migration beklerken gelen yeni kural kaybolmaz', async () => {
  await storage.updateSettings({rules:{'old.com':{type:'white'}}});
  let resume, entered;
  const ready=new Promise(r=>{entered=r;});
  const get=chrome.storage.local.get.bind(chrome.storage.local);
  mock.method(chrome.storage.local,'get',async keys=>{
    const value=await get(keys);
    if(keys===null){entered();await new Promise(r=>{resume=r;});}
    return value;
  });
  const migration=storage.runMigrations(); await ready;
  const update=rules.setDomainRule('new.com','white'); resume();
  await Promise.all([migration,update]);
  assert.equal((await storage.getRules())['new.com'].type,'white');
});
test('R05: baseline olcumu etkin korumayi clear etmez', async () => {
  mock.method(chrome.permissions,'contains',async()=>true);
  let cleared=0;
  chrome.privacy={network:{networkPredictionEnabled:{
    get:async()=>({value:false,levelOfControl:'controlled_by_this_extension'}),
    clear:async()=>{cleared++;},set:async()=>{throw new Error('set failed');}
  }}};
  const result=await privacy.applyHardening({disableNetworkPrediction:true});
  assert.equal(cleared,0);assert.equal(result.errors.length,1);
});
test('R06: ilk metadata okuma hatasi startup turunu kaybettirmez', async () => {
  await storage.updateSettings({rules:{'example.com':{type:'grey',updatedAt:1}}});
  const get=chrome.storage.session.get.bind(chrome.storage.session);let fail=true;
  mock.method(chrome.storage.session,'get',async keys=>{
    if(keys==='gt_bootstrapJob'&&fail){fail=false;throw new Error('read failed');}return get(keys);
  });
  await assert.rejects(sessionBootstrap({isBrowserStartup:true}));
  await sessionBootstrap({retry:true});
  assert.equal((await storage.getRules())['example.com'],undefined);
});
test('R07: gecmis read reddi eski kayitlari ezmez', async () => {
  await storage.updateSettings({keepSiteHistory:true});
  await chrome.storage.local.set({statsHistory:{sites:{'old.com':{n:4,t:1}},thirdParty:{}}});
  const get=chrome.storage.local.get.bind(chrome.storage.local);
  mock.method(chrome.storage.local,'get',async key=>{if(key==='statsHistory')throw new Error('read failed');return get(key);});
  await storage.recordStatsHistory('sites','new.com');
  assert.equal(await storage.flushStatsHistory(),false);
  assert.equal((await get('statsHistory')).statsHistory.sites['old.com'].n,4);
});
test('R08: yazilamayan gozlem basarili ACK almaz', async () => {
  const set=chrome.storage.session.set.bind(chrome.storage.session);
  mock.method(chrome.storage.session,'set',async data=>{if(data.gt_thirdParty)throw new Error('full');return set(data);});
  const result=await handlers.REPORT_THIRD_PARTY({hosts:['tracker.net']},{tab:{url:'https://example.com/'}});
  assert.equal(result.success,false);assert.equal(result.recorded,0);
});
test('R08: tuketim yazmasi reddedilen tahmin kazanc sayilmaz', async () => {
  await session.recordStorageEstimate('https://example.com',1000);
  mock.method(chrome.storage.session,'set',async()=>{throw new Error('full');});
  await assert.rejects(session.consumeStorageEstimates(()=>true),/STORAGE_ESTIMATE_WRITE_FAILED/);
});
test('R09: alarm hatasi gercek silme sonucunu kaybettirmez', async () => {
  stub._state.cookies.push(makeCookie({domain:'example.com',name:'probe'}));
  mock.method(chrome.alarms,'clear',async()=>{throw new Error('alarm failed');});
  const result=await scheduler.purgeSiteNow('example.com');
  assert.equal(result.result.cookies,1);assert.ok(result.result.reportingErrors.includes('alarm failed'));
});
test('R09: toplu gec asama arizasinda tamamlanan cerezler sayilir', async () => {
  stub._state.cookies.push(makeCookie({domain:'example.com',name:'probe'}));
  mock.method(chrome.downloads,'search',async()=>{throw new Error('downloads failed');});
  const result=await purge.purgeAllNonWhitelisted();
  assert.equal(result.cookies,1);assert.equal((await storage.getStats()).cookiesDeleted,1);
});
test('R10: alarm kaybolmus aktif gecici kural bakimda onarilir', async () => {
  await rules.setDomainRule('example.com','temp',{durationMinutes:60});
  await chrome.alarms.clearAll();await rules.pruneExpiredRules();
  assert.ok(await chrome.alarms.get('gt:snooze:example.com'));
});
test('R11: generic ayar mesaji hardening kuyrugunu atlayamaz', async () => {
  await handlers.UPDATE_SETTINGS({settings:{hardening:{blockThirdPartyCookies:true}}});
  assert.equal((await storage.getSettings()).hardening.blockThirdPartyCookies,false);
});
test('R12: eski geri alma yeni kural revizyonunu silemez', async () => {
  const first=await rules.setDomainRule('example.com','white');
  await rules.setDomainRule('example.com','grey');
  assert.equal(await rules.deleteDomainRule('example.com',first),false);
  assert.equal((await storage.getRules())['example.com'].type,'grey');
});
test('R13: secici white site verileri tam korumali sayilmaz', async () => {
  await rules.setDomainRule('example.com','white',{keepMode:'custom',keepCookies:['sid']});
  const result=await handlers.GET_ALL_STORED_DOMAINS();
  assert.equal(result.domains.find(item=>item.domain==='example.com').fullyProtected,false);
});

test('R06: startup gecikmesi sirasinda eklenen gri koruma korunur', async () => {
  let release,entered;
  const ready=new Promise(r=>{entered=r;});
  const pending=sessionBootstrap({isBrowserStartup:true,prepare:async()=>{entered();await new Promise(r=>{release=r;});}});
  await ready;
  await rules.setDomainRule('new.com','grey',{addedAt:Date.now()+1000});
  await storage.mutateRules(current=>{current['new.com'].updatedAt=Date.now()+1000;return current;});
  release();await pending;
  assert.equal((await storage.getRules())['new.com'].type,'grey');
});

test('R07: oturum read reddi sonraki gozlemde eski haritayi ezmez', async () => {
  await session.recordThirdParty('source.com',['old.net']);
  const get=chrome.storage.session.get.bind(chrome.storage.session);
  mock.method(chrome.storage.session,'get',async keys=>{
    if(Array.isArray(keys)&&keys.includes('gt_thirdParty'))throw new Error('read failed');
    return get(keys);
  });
  await assert.rejects(session.recordThirdParty('source.com',['new.net']));
  assert.ok((await get('gt_thirdParty')).gt_thirdParty['old.net']);
});

test('R04: gezinme URL temizligi beyaz listenin gecmisini silemez', async () => {
  await import('../service-worker.js');
  await rules.setDomainRule('example.com','white');
  const removed=[];
  mock.method(chrome.history,'deleteUrl',async data=>{removed.push(data.url);});
  await chrome.tabs.onUpdated._fire(42,{url:'https://example.com/?utm_source=test'},
    {id:42,url:'https://example.com/?utm_source=test'});
  assert.deepEqual(removed,[]);
});

test('R10: beyaz liste alarmindaki sekme sorgusu arizasi yeniden planlanir', async () => {
  await import('../service-worker.js');
  await storage.updateSettings({whitelistCleanHistory:true});
  await rules.setDomainRule('example.com','white');
  mock.method(chrome.tabs,'query',async()=>{throw new Error('tabs failed');});
  await chrome.alarms.onAlarm._fire({name:'gt:wlclean:example.com'});
  assert.ok(await chrome.alarms.get('gt:wlclean:example.com'));
});

test('R11: reset ile eszamanli hardening yamasi kayit sirasi disina cikmaz', async () => {
  await storage.patchHardening({blockThirdPartyCookies:true});
  await Promise.all([storage.resetOnlySettings(),storage.patchHardening({disableNetworkPrediction:true})]);
  const result=await storage.getSettings();
  assert.equal(result.hardening.blockThirdPartyCookies,false);
  assert.equal(result.hardening.disableNetworkPrediction,true);
});

test('R06: tukenmis aktif is sonraki farkli isi bloke etmez', async () => {
  await chrome.storage.session.set({
    gt_bootstrapJob:{installationReason:'update',isBrowserStartup:false},
    gt_bootstrapPending:[{isBrowserStartup:true,receivedAt:1}],
    gt_jobRetries:{'gt:startupRetry:install:update':7}
  });
  const get=chrome.storage.local.get.bind(chrome.storage.local);
  const bad=mock.method(chrome.storage.local,'get',async key=>{if(key===null)throw new Error('migration failed');return get(key);});
  await assert.rejects(sessionBootstrap({retry:true}));
  assert.ok((await chrome.storage.session.get('gt_bootstrapFailed:install:update'))['gt_bootstrapFailed:install:update']);
  assert.ok(await chrome.alarms.get('gt:startupRetry'));
  bad.mock.restore();
  await sessionBootstrap({retry:true});
  assert.equal((await chrome.storage.session.get('gt_startupCleanupComplete')).gt_startupCleanupComplete,true);
});
