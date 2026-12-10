import { test, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers';
import { installChromeStub, makeCookie, makeHistoryItem } from './helpers/chrome-stub.js';
installChromeStub();
const storage = await import('../lib/storage.js');
const { sessionBootstrap } = await import('../lib/sw/bootstrap.js');
const { releaseBootstrap } = await import('../lib/session-state.js');
const { removeCookies } = await import('../lib/cookies.js');
const { createPurgeContext, guardPurgeContext } = await import('../lib/purge/context.js');
const { purgeDomain } = await import('../lib/purge/index.js');
const { purgeHistoryNow, runWhitelistExceptionCleanup } = await import('../lib/sw/scheduler.js');
const { setDomainRule } = await import('../lib/rules.js');
const { runOperation, runExclusive } = await import('../lib/lifecycle.js');
const { isCleanupSummary } = await import('../lib/logger.js');
const logger = await import('../lib/logger.js');
const { runStartupCleanup } = await import('../lib/sw/bootstrap.js');
const { handlers } = await import('../lib/sw/handlers.js');
const { purgeDomains } = await import('../lib/purge/index.js');
const { serializePurge } = await import('../lib/purge/work.js');
const { purgeSiteNow } = await import('../lib/sw/scheduler.js');
let stub;
beforeEach(async () => {
  stub = installChromeStub();
  storage.__resetCacheForTests();
  await storage.updateSettings({ ...storage.DEFAULT_SETTINGS, logLevel: 'off', periodicCleanEnabled: false });
});
afterEach(() => mock.restoreAll());

test('guncelleme hazirligi yeniden denenirken gri liste korunur', async () => {
  await setDomainRule('example.com', 'grey');
  await assert.rejects(sessionBootstrap({isBrowserStartup:false,prepare:async()=>{throw new Error('update interrupted');}}));
  assert.equal((await chrome.storage.session.get('gt_bootstrapJob')).gt_bootstrapJob.isBrowserStartup,false);
  await sessionBootstrap({retry:true});
  assert.equal((await storage.getRules())['example.com'].type,'grey');
  assert.equal(await chrome.alarms.get('gt:startupRetry'),undefined);
});

test('calisan baslangic guvence alarmini yeniler; bitiste kaldirir', async () => {
  let unblock;
  let started;
  const ready=new Promise(resolve=>{started=resolve;});
  const pending=sessionBootstrap({prepare:async()=>{started();await new Promise(resolve=>{unblock=resolve;});}});
  await ready;
  await chrome.alarms.clear('gt:startupRetry');
  await sessionBootstrap({retry:true});
  assert.ok(await chrome.alarms.get('gt:startupRetry'));
  unblock();await pending;
  assert.equal(await chrome.alarms.get('gt:startupRetry'),undefined);
});

test('erken baslangic hatalari ortak deneme sinirini asmaz', async () => {
  for(let i=0;i<8;i++) {
    await assert.rejects(sessionBootstrap({isBrowserStartup:true,prepare:async()=>{throw new Error('early failure');}}));
  }
  assert.equal(await chrome.alarms.get('gt:startupRetry'),undefined);
  assert.equal(await chrome.alarms.get('gt:bulkContinue'),undefined);
  await releaseBootstrap();
});

test('ayni isimli sirali cerezler yeni korumayi silmeden once gorur', async () => {
  const first=makeCookie({domain:'a.com',name:'sid'});
  const second=makeCookie({domain:'b.com',name:'sid'});
  stub._state.cookies.push(first,second);
  const remove=chrome.cookies.remove.bind(chrome.cookies);
  const calls=[];
  mock.method(chrome.cookies,'remove',async details=>{
    calls.push(details.url);
    const result=await remove(details);
    await setDomainRule('b.com','white');
    return result;
  });
  const ctx=await guardPurgeContext(await createPurgeContext());
  const result=await removeCookies([first,second],{checkpoint:ctx.checkpoint,shouldPreserve:ctx.isCookieProtected});
  assert.equal(result.count,1);
  assert.equal(calls.length,1);
  assert.ok(stub._state.cookies.some(c=>c.domain==='b.com'));
});

test('sifirlama once eski islemleri bekler sonra yeni islemlere izin verir', async () => {
  const order=[];
  let finish;
  const old=runOperation(async()=>{await new Promise(r=>{finish=r;});order.push('old-write');});
  await Promise.resolve();
  const reset=runExclusive(async()=>{order.push('reset');});
  const next=runOperation(async()=>{order.push('new-write');});
  finish();await Promise.all([old,reset,next]);
  assert.deepEqual(order,['old-write','reset','new-write']);
});

test('yalniz gecmis ve beyaz liste istisnasinda sayac reddi silme sonucunu korur', async () => {
  mock.method(chrome.history,'search',async()=>[makeHistoryItem('https://example.com/probe')]);
  mock.method(chrome.history,'deleteUrl',async()=>{});
  const set=chrome.storage.local.set.bind(chrome.storage.local);
  mock.method(chrome.storage.local,'set',async data=>{if(data.stats)throw new Error('stats unavailable');return set(data);});
  const direct=await purgeHistoryNow('example.com');
  assert.equal(direct.history,1);assert.ok(direct.reportingErrors.includes('stats unavailable'));
  await setDomainRule('example.com','white');
  await storage.updateSettings({whitelistCleanHistory:true});
  const automatic=await runWhitelistExceptionCleanup('example.com');
  assert.equal(automatic.history,1);assert.ok(automatic.reportingErrors.includes('stats unavailable'));
});

test('son sonuc deposu false donerse raporlama hatasi gorunur', async () => {
  const set=chrome.storage.session.set.bind(chrome.storage.session);
  mock.method(chrome.storage.session,'set',async data=>{if(data.gt_cleanupResults)throw new Error('session full');return set(data);});
  const result=await purgeDomain('example.com');
  assert.ok(result.reportingErrors.includes('REPORT_WRITE_FAILED'));
});

test('tampon kabul edilse de kalici gecmis yazma reddi teshiste saklanir', async () => {
  await storage.updateSettings({keepSiteHistory:true});
  await storage.recordStatsHistory('sites','example.com');
  const set=chrome.storage.local.set.bind(chrome.storage.local);
  mock.method(chrome.storage.local,'set',async data=>{if(data.statsHistory)throw new Error('archive full');return set(data);});
  assert.equal(await storage.flushStatsHistory(),false);
  assert.equal((await storage.getStatsHistoryFailure()).error,'archive full');
});

test('IPv6 izin sorgusu gecerli origin ile yapilir', async () => {
  const origins=[];
  mock.method(chrome.permissions,'contains',async request=>{origins.push(...request.origins);return false;});
  await purgeDomain('http://[::1]/');
  assert.deepEqual(origins,['http://[::1]/*']);
});

test('bos depolama istegi temizlenen siteler listesine girmez',()=>{
  assert.equal(isCleanupSummary({domain:'empty.com',level:'SUCCESS',details:{cookies:0,history:0,downloads:0,storage:1}}),false);
  assert.equal(isCleanupSummary({domain:'example.com',level:'SUCCESS',details:{cookies:1,history:0,downloads:0}}),true);
});

test('baslangic tekrari yeni gri kurali silmez', async () => {
  await setDomainRule('old.com','grey');
  await storage.updateSettings({cleanOnStartup:true});
  const remove=mock.method(chrome.browsingData,'remove',async()=>{throw new Error('temporary error');});
  await assert.rejects(runStartupCleanup(),/STARTUP_CLEANUP_INCOMPLETE/);
  await setDomainRule('new.com','grey');
  await setDomainRule('old.com','grey');
  remove.mock.restore();
  await runStartupCleanup();
  const current=await storage.getRules();
  assert.equal(current['new.com'].type,'grey');
  assert.equal(current['old.com'].type,'grey');
});

test('guncelleme migration hatasi sonraki denemede tekrar uygulanir', async () => {
  const get=chrome.storage.local.get.bind(chrome.storage.local);
  let migrations=0;
  mock.method(chrome.storage.local,'get',async keys=>{
    if(keys===null && ++migrations===1)throw new Error('migration read failed');
    return get(keys);
  });
  await assert.rejects(sessionBootstrap({installationReason:'update'}),/migration read failed/);
  await sessionBootstrap({retry:true});
  assert.equal(migrations,2);
  assert.equal(await chrome.alarms.get('gt:startupRetry'),undefined);
});

test('fabrika sifirlamasi acik arka plan sekmesini haritaya geri koyar', async () => {
  mock.method(chrome.tabs,'query',async()=>[{id:101,url:'https://example.com/',active:false}]);
  assert.equal((await handlers.FACTORY_RESET()).success,true);
  assert.equal((await chrome.storage.session.get('gt_tabMap')).gt_tabMap[101],'https://example.com/');
});

test('ayar mesajlari yalniz izin verilen ayarlari degistirir', async () => {
  await setDomainRule('keep.com','white');
  await handlers.UPDATE_SETTINGS({settings:{theme:'dark',rules:{},stats:{cookiesDeleted:999}}});
  assert.equal((await storage.getSettings()).theme,'dark');
  assert.equal((await storage.getRules())['keep.com'].type,'white');
  await handlers.RESET_SETTINGS();
  assert.equal((await storage.getSettings()).theme,storage.DEFAULT_SETTINGS.theme);
  assert.equal((await storage.getRules())['keep.com'].type,'white');
});

test('reddedilen arsiv zincirinden sonraki log grubu kaybolmaz', async () => {
  await storage.updateSettings({developerLogging:true});
  const get=chrome.storage.local.get.bind(chrome.storage.local);
  const failing=mock.method(chrome.storage.local,'get',async key=>{
    if(key===logger.DEVELOPER_LOGS_KEY)throw new Error('archive failure');return get(key);
  });
  await assert.rejects(logger.syncDeveloperLogs(),/archive failure/);
  failing.mock.restore();
  await logger.logInfo('SYSTEM','post-failure-marker');
  await logger.flushLogs();
  assert.ok((await logger.getLogs()).some(e=>e.message==='post-failure-marker'));
});

test('istatistik yazma hatasi yeni modul baglaminda da okunur', async () => {
  await chrome.storage.session.set({gt_statsHistoryFailure:{at:1,error:'persistent session failure'}});
  const fresh=await import('../lib/storage.js?failure-reload');
  assert.equal((await fresh.getStatsHistoryFailure()).error,'persistent session failure');
});

test('secili temizlik alt raporlama hatasini hedefiyle ust ozete tasir', async () => {
  mock.method(chrome.history,'search',async()=>[]);
  mock.method(chrome.downloads,'search',async()=>[]);
  stub._state.cookies.push(makeCookie({domain:'example.com',name:'probe'}));
  const set=chrome.storage.local.set.bind(chrome.storage.local);
  mock.method(chrome.storage.local,'set',async data=>{if(data.stats)throw new Error('stats unavailable');return set(data);});
  const result=await purgeDomains(['example.com']);
  assert.equal(result.cookies,1);
  assert.ok(result.reportingErrors.includes('example.com: stats unavailable'));
});

test('guncelleme betik kaydi arizasini tamamlandi saymaz ve tekrar dener', async () => {
  const register=chrome.scripting.registerContentScripts.bind(chrome.scripting);
  let fail=true;
  mock.method(chrome.scripting,'registerContentScripts',async scripts=>{
    if(fail)throw new Error('temporary scripting failure');
    return register(scripts);
  });
  await assert.rejects(sessionBootstrap({installationReason:'update'}),/temporary scripting failure/);
  assert.equal((await chrome.storage.session.get('gt_bootstrapJob')).gt_bootstrapJob.installationPrepared,false);
  fail=false;
  await sessionBootstrap({retry:true});
  assert.equal(await chrome.alarms.get('gt:startupRetry'),undefined);
});

test('guncelleme sertlestirme API arizasini tamamlandi saymaz', async () => {
  mock.method(chrome.permissions,'contains',async()=>true);
  chrome.privacy = { network: { networkPredictionEnabled: {
    get: async()=>{throw new Error('privacy read failed');}, set: async()=>{}
  } } };
  await assert.rejects(sessionBootstrap({installationReason:'update'}),/HARDENING_PREPARATION_FAILED/);
  assert.equal((await chrome.storage.session.get('gt_bootstrapJob')).gt_bootstrapJob.installationPrepared,false);
  assert.ok(await chrome.alarms.get('gt:startupRetry'));
});

test('guncelleme olmayan opsiyonel privacy izni icin sonsuz deneme kurmaz', async () => {
  mock.method(chrome.permissions,'contains',async request=>!request.permissions?.includes('privacy'));
  await sessionBootstrap({installationReason:'update'});
  assert.equal(await chrome.alarms.get('gt:startupRetry'),undefined);
});

test('gercek HTTP www adresinin izni normalize edilmeden sorgulanir', async () => {
  const origins=[];
  mock.method(chrome.permissions,'contains',async request=>{
    origins.push(...request.origins);
    return request.origins[0]==='http://www.example.com/*';
  });
  const result=await purgeDomain('http://www.example.com/path');
  assert.deepEqual(origins,['http://www.example.com/*','http://*.example.com/*','https://*.example.com/*']);
  assert.equal(result.noHostAccess,true);
  assert.equal(stub._state.browsingDataCalls.length,0);
});

test('ciplak host iki sema icin izin ister', async () => {
  const origins=[];
  mock.method(chrome.permissions,'contains',async request=>{origins.push(...request.origins);return true;});
  await purgeDomain('example.com');
  assert.deepEqual(origins.sort(),['http://*.example.com/*','http://example.com/*','https://*.example.com/*','https://example.com/*']);
});

test('silme sonrasi sekme kesif hatasi gercek sayimi korur ve devam kurar', async () => {
  stub._state.cookies.push(makeCookie({domain:'example.com',name:'probe'}));
  mock.method(chrome.tabs,'query',async()=>{throw new Error('tabs unavailable');});
  const result=await purgeSiteNow('https://example.com/');
  assert.equal(result.result.cookies,1);
  assert.equal(result.result.failed,true);
  assert.equal(result.result.storageError,'OPEN_TABS_UNAVAILABLE');
  assert.ok((await chrome.alarms.getAll()).some(a=>a.name.startsWith('gt:job:site:')));
});

test('kuyrukta korunan hedef basari sayilmaz ve ucuncu taraf kaydi budanmaz', async () => {
  let unblock;
  let entered;
  const ready=new Promise(resolve=>{entered=resolve;});
  const blocking=serializePurge(async()=>{entered();await new Promise(resolve=>{unblock=resolve;});});
  await ready;
  // Dis kontrol gecsin, asil motor kuyrukta beklesin.
  const pending=purgeSiteNow('example.com');
  await new Promise(resolve=>setImmediate(resolve));
  await chrome.storage.session.set({gt_thirdParty:{'example.com':{count:1,parents:['source.com']}}});
  await setDomainRule('example.com','white');
  unblock();await blocking;
  const result=await pending;
  assert.equal(result.ok,false);
  assert.equal(result.reason,'PROTECTED');
  assert.equal(result.match.type,'white');
  assert.ok((await chrome.storage.session.get('gt_thirdParty')).gt_thirdParty['example.com']);
});

test('ayar kaydedilmis olsa da script uygulama arizasi basari degildir', async () => {
  await handlers.UPDATE_SETTINGS({settings:{trackThirdParty:true}});
  mock.method(chrome.scripting,'getRegisteredContentScripts',async()=>{throw new Error('script API failure');});
  const result=await handlers.SETTINGS_CHANGED();
  assert.equal(result.saved,true);
  assert.equal(result.applied,false);
  assert.equal(result.success,false);
  assert.ok(result.errors.some(e=>e.component==='scripts'));
});

test('es zamanli sertlestirme yamalari birbirini ezmez', async () => {
  await Promise.all([
    handlers.APPLY_HARDENING({hardeningPatch:{blockThirdPartyCookies:true}}),
    handlers.APPLY_HARDENING({hardeningPatch:{disableNetworkPrediction:true}})
  ]);
  const current=(await storage.getSettings()).hardening;
  assert.equal(current.blockThirdPartyCookies,true);
  assert.equal(current.disableNetworkPrediction,true);
  await handlers.APPLY_HARDENING({hardeningPatch:{disableNetworkPrediction:false}});
  assert.equal((await storage.getSettings()).hardening.blockThirdPartyCookies,true);
});

test('calisan guncelleme sirasinda gelen baslangic istegi kaybolmaz', async () => {
  await setDomainRule('example.com','grey');
  let entered,unblock;
  const ready=new Promise(resolve=>{entered=resolve;});
  const first=sessionBootstrap({installationReason:'update',prepare:async()=>{
    entered();await new Promise(resolve=>{unblock=resolve;});
  }});
  await ready;
  const second=sessionBootstrap({isBrowserStartup:true});
  await new Promise(resolve=>setImmediate(resolve));
  assert.ok((await chrome.storage.session.get('gt_bootstrapPending')).gt_bootstrapPending.some(j=>j.isBrowserStartup));
  unblock();await Promise.all([first,second]);
  assert.equal((await storage.getRules())['example.com'],undefined);
  assert.deepEqual((await chrome.storage.session.get('gt_bootstrapPending')).gt_bootstrapPending,[]);
});

test('liste silme alt depo reddinde eksik bolumu bildirir', async () => {
  const set=chrome.storage.session.set.bind(chrome.storage.session);
  mock.method(chrome.storage.session,'set',async data=>{
    if(data.gt_thirdPartySeen)throw new Error('session write failed');
    return set(data);
  });
  const result=await handlers.CLEAR_INSIGHT_LISTS();
  assert.equal(result.success,false);
  assert.deepEqual(result.failed,['thirdPartySeen']);
});

test('basarisiz A isi kuyruktaki B tarafindan ezilmez', async () => {
  let entered, unblock;
  const ready=new Promise(resolve=>{entered=resolve;});
  const first=sessionBootstrap({installationReason:'update',prepare:async()=>{
    entered();await new Promise(resolve=>{unblock=resolve;});throw new Error('A failed');
  }});
  await ready;
  const second=sessionBootstrap({isBrowserStartup:true});
  const results=Promise.allSettled([first,second]);
  await new Promise(resolve=>setImmediate(resolve));
  unblock();
  assert.ok((await results).every(result=>result.status==='rejected'));
  const pending=await chrome.storage.session.get(['gt_bootstrapJob','gt_bootstrapPending','gt_jobRetries']);
  assert.equal(pending.gt_bootstrapJob.installationReason,'update');
  assert.ok(pending.gt_bootstrapPending.some(job=>job.isBrowserStartup));
  assert.equal(pending.gt_jobRetries['gt:startupRetry:install:update'],1);
  assert.ok(await chrome.alarms.get('gt:startupRetry'));
  await sessionBootstrap({retry:true});
  assert.deepEqual((await chrome.storage.session.get('gt_bootstrapPending')).gt_bootstrapPending,[]);
});

test('isler arasi geciste bekleyen talep varken alarm silinmez', async () => {
  let entered,unblock;
  const ready=new Promise(resolve=>{entered=resolve;});
  const clear=chrome.alarms.clear.bind(chrome.alarms);
  mock.method(chrome.alarms,'clear',async name=>{
    if(name==='gt:startupRetry') {
      const state=await chrome.storage.session.get(['gt_bootstrapPending','gt_bootstrapJob']);
      assert.equal(state.gt_bootstrapPending?.length || 0,0,'bekleyen is varken guvence kalkmamali');
      assert.equal(state.gt_bootstrapJob,undefined,'aktif is varken guvence kalkmamali');
    }
    return clear(name);
  });
  const first=sessionBootstrap({installationReason:'update',prepare:async()=>{
    entered();await new Promise(resolve=>{unblock=resolve;});
  }});
  await ready;
  const second=sessionBootstrap({isBrowserStartup:true});
  await new Promise(resolve=>setImmediate(resolve));
  unblock();await Promise.all([first,second]);
  assert.equal(await chrome.alarms.get('gt:startupRetry'),undefined);
});

test('erken fabrika sifirlama hatasi otomatik temizligi geri acar', async () => {
  await storage.updateSettings({enabled:true,developerLogging:true});
  const remove=chrome.storage.local.remove.bind(chrome.storage.local);
  mock.method(chrome.storage.local,'remove',async keys=>{
    if(keys==='gt_developerLogs')throw new Error('log storage unavailable');
    return remove(keys);
  });
  const result=await handlers.FACTORY_RESET();
  assert.equal(result.success,false);
  assert.equal(result.phase,'logs');
  assert.equal(result.preferencesRestored,true);
  const settings=await storage.getSettings();
  assert.equal(settings.enabled,true);
  assert.equal(settings.developerLogging,true);
});

test('gec fabrika sifirlama hatasi kalan durumu ve asamayi bildirir', async () => {
  mock.method(chrome.storage.session,'clear',async()=>{throw new Error('session unavailable');});
  const result=await handlers.FACTORY_RESET();
  assert.equal(result.success,false);
  assert.equal(result.phase,'session');
  assert.equal(result.partial,true);
  assert.equal(result.preferencesRestored,false);
  assert.equal(result.enabled,false);
});

test('aktif URL izni ile temizlik kapsami izni ayri bildirilir', async () => {
  mock.method(chrome.tabs,'query',async()=>[{id:3,url:'https://sub.example.com/',active:true}]);
  mock.method(chrome.permissions,'contains',async request=>request.origins?.[0]==='https://sub.example.com/*');
  const result=await handlers.GET_ACTIVE_TAB_INFO();
  assert.equal(result.hasHostAccess,true);
  assert.equal(result.hasCleanupAccess,false);
  assert.deepEqual(result.requiredOrigins,['http://*.sub.example.com/*','https://*.sub.example.com/*']);
});

test('A yedi kez hata verse de B kendi ilk deneme butcesini alir', async () => {
  await chrome.storage.session.set({
    gt_bootstrapJob: {isBrowserStartup:false,installationReason:'update',installationPrepared:true},
    gt_bootstrapPending: [{isBrowserStartup:true,installationReason:null}],
    gt_jobRetries: {'gt:startupRetry:install:update':7}
  });
  // A normal hazirligi bitirir; B'nin oturum temizligi depo okumada reddedilir.
  const get=chrome.storage.session.get.bind(chrome.storage.session);
  mock.method(chrome.storage.session,'get',async keys=>{
    if(Array.isArray(keys)&&keys.includes('gt_startupRules'))throw new Error('B first failure');
    return get(keys);
  });
  await assert.rejects(sessionBootstrap({retry:true}),/B first failure/);
  const retries=(await get('gt_jobRetries')).gt_jobRetries;
  assert.equal(retries['gt:startupRetry:install:update'],undefined);
  assert.equal(retries['gt:startupRetry:startup'],1);
  assert.ok(await chrome.alarms.get('gt:startupRetry'));
});

test('varsayilan yazmasi reddedilirse mevcut korumalar silinmez', async () => {
  await setDomainRule('protected.com','white');
  const set=chrome.storage.local.set.bind(chrome.storage.local);
  mock.method(chrome.storage.local,'set',async data=>{
    if(data.rules && Object.keys(data.rules).length===0 && data.schemaVersion)throw new Error('defaults rejected');
    return set(data);
  });
  const clear=mock.method(chrome.storage.local,'clear',async()=>{throw new Error('must not clear');});
  const result=await handlers.FACTORY_RESET();
  assert.equal(result.success,false);
  assert.equal(result.phase,'settings');
  assert.equal(result.enabled,false);
  assert.equal((await storage.getRules())['protected.com'].type,'white');
  assert.equal(clear.mock.callCount(),0);
});

test('eski anahtar temizligi reddedilirse sifirlama kapali durumda kalir', async () => {
  await chrome.storage.local.set({obsoleteProbe:true});
  const remove=chrome.storage.local.remove.bind(chrome.storage.local);
  mock.method(chrome.storage.local,'remove',async keys=>{
    if(Array.isArray(keys)&&keys.includes('obsoleteProbe'))throw new Error('old key deletion failed');
    return remove(keys);
  });
  const result=await handlers.FACTORY_RESET();
  assert.equal(result.success,false);
  assert.equal(result.phase,'settings');
  assert.equal((await storage.getSettings()).enabled,false);
});

test('sekme haritasi kurulamiyorsa sifirlama basarili sayilmaz', async () => {
  mock.method(chrome.tabs,'query',async()=>{throw new Error('tabs failed');});
  const result=await handlers.FACTORY_RESET();
  assert.equal(result.success,false);
  assert.equal(result.phase,'reinitialize');
  assert.equal(result.enabled,false);
  assert.ok(result.recoveryErrors.some(item=>item.component==='tabs'));
});

test('ayar geri yuklemesinde alarm da hata verse asil sonuc korunur', async () => {
  await storage.updateSettings({enabled:true,developerLogging:true,periodicCleanEnabled:true});
  const remove=chrome.storage.local.remove.bind(chrome.storage.local);
  mock.method(chrome.storage.local,'remove',async keys=>{
    if(keys==='gt_developerLogs')throw new Error('logs failed');
    return remove(keys);
  });
  mock.method(chrome.alarms,'get',async()=>{throw new Error('alarm failed');});
  const result=await handlers.FACTORY_RESET();
  assert.equal(result.error,'LOG_RESET_FAILED');
  assert.equal(result.phase,'logs');
  assert.equal(result.preferencesRestored,true);
  assert.equal(result.enabled,true);
  assert.ok(result.recoveryErrors.some(item=>item.component==='alarms'&&item.error==='alarm failed'));
});
