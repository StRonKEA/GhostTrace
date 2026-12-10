// GhostTrace - 3. taraf gozlemcisinin yasam dongusu.

import { Action } from '../messaging.js';
import { getSettings } from '../storage.js';
import { logInfo, logWarn, LogCategory } from '../logger.js';
import { CONTENT_SCRIPT_ID } from './constants.js';
import { openWebTabs } from './tabs.js';

function expectedInjectionFailure(error) {
  return /cannot access|missing host permission|no tab with id|no frame with id|frame.*removed|frame.*not found|showing error page|tab.*closed|extensions gallery|chrome web store/i.test(error?.message || '');
}

async function observerTabs(strict) {
  return strict
    ? (await chrome.tabs.query({ url: ['http://*/*', 'https://*/*'] })).filter(tab => !tab.incognito)
    : openWebTabs();
}

/** Gozlemciyi ZATEN ACIK sekmelere enjekte eder. */
export async function backfillObserverIntoOpenTabs(allFrames = false, { strict = false } = {}) {
  if (!chrome.scripting?.executeScript) {
    if (strict) throw new Error('SCRIPT_INJECTION_UNAVAILABLE');
    return 0;
  }

  const tabs = await observerTabs(strict);

  // PARALEL: sekmeler birbirinden bagimsiz.
  const outcomes = await Promise.all(tabs.map(tab => {
    if (tab.id === undefined) return Promise.resolve(false);
    return chrome.scripting.executeScript({
      // Kapsam KAYITLA AYNI olmali.
      target: { tabId: tab.id, allFrames },
      files: ['content/trace-observer.js']
    }).then(() => true, error => {
      if (strict && !expectedInjectionFailure(error)) throw error;
      return false;
    });
    // chrome://, Web Store ve erisim verilmemis sayfalarda hata atar.
  }));
  const injected = outcomes.filter(Boolean).length;

  if (injected > 0) {
    await logInfo(LogCategory.SYSTEM, `3. taraf gozlemcisi ${injected} acik sekmeye enjekte edildi`);
  }
  return injected;
}

/** Acik sekmelerdeki gozlemciye "dur" der: kaydi silmek zaten enjekte edilmis script'i durdurmaz, yani "kapali" derken veri toplamaya devam ederdi. */
export async function stopObserverInOpenTabs() {
  const tabs = await openWebTabs();

  // Enjeksiyonla ayni gerekce: sekmeler bagimsiz, seri beklemenin karsiligi yok.
  const durdur = async (tabId) => {
    try {
      // Gozlemci o sekmede hic calismamis olabilir; hata beklenen bir hal.
      await chrome.tabs.sendMessage(tabId, { action: Action.STOP_THIRD_PARTY_OBSERVER });
      return true;
    } catch {
      return false;
    }
  };
  const outcomes = await Promise.all(
    tabs.map(tab => (tab.id === undefined ? false : durdur(tab.id)))
  );
  const stopped = outcomes.filter(Boolean).length;

  if (stopped > 0) {
    await logInfo(LogCategory.SYSTEM, `${stopped} sekmede 3. taraf gozlemcisi durduruldu`);
  }
  return stopped;
}

/** Kaydi kurar; zaten varsa false doner. "Duplicate script ID" ariza degil beklenen bir hal - yukari atmak ardindaki geri doldurmayi atlatiyordu. */
async function registerObserverScript(allFrames) {
  try {
    await chrome.scripting.registerContentScripts([{
      id: CONTENT_SCRIPT_ID,
      js: ['content/trace-observer.js'],
      matches: ['http://*/*', 'https://*/*'],
      // document_start: Resource Timing tamponu 250 girdide tasabilir ve document_idle'a kadar beklenirse ilk kaynaklar kacirilabilir.
      runAt: 'document_start',
      allFrames,
      ...(allFrames ? { matchOriginAsFallback: true } : {}),
      persistAcrossSessions: true
    }]);
    return true;
  } catch (err) {
    if (/duplicate/i.test(err?.message || '')) return false;
    throw err;
  }
}

/** Kaydi kaldirir. Zaten yoksa hatayi yutar (ayni saklama gecikmesi). */
async function unregisterObserverScript() {
  try {
    await chrome.scripting.unregisterContentScripts({ ids: [CONTENT_SCRIPT_ID] });
  } catch (err) {
    if (!/nonexistent|no script|not found/i.test(err?.message || '')) throw err;
  }
}

/** Ayar kapaliysa icerik script'i HIC kaydedilmez - sayfalarda kod calismaz. options.backfillOpenTabs: kayit zaten varken de acik sekmeleri doldur; guncelleme enjekte edilmis script'i oldurdugu icin zorunlu. */
async function runRegistrationSync({ backfillOpenTabs = false, strict = false } = {}) {
  if (!chrome.scripting?.getRegisteredContentScripts) {
    if (strict) throw new Error('SCRIPTING_API_UNAVAILABLE');
    return;
  }

  try {
    const settings = await getSettings();
    const urlId = 'gt-url-cleaner';
    const urlScripts = await chrome.scripting.getRegisteredContentScripts({ ids: [urlId] });
    const wantsUrlCleaner = settings.enabled && settings.stripTrackingParams !== false;
    if (wantsUrlCleaner && urlScripts.length === 0) {
      await chrome.scripting.registerContentScripts([{
        id: urlId, js: ['content/url-cleaner.js'], matches: ['http://*/*', 'https://*/*'],
        runAt: 'document_start', allFrames: false, persistAcrossSessions: true
      }]).catch(err => { if (!/duplicate/i.test(err?.message || '')) throw err; });
    } else if (!wantsUrlCleaner && urlScripts.length > 0) {
      await chrome.scripting.unregisterContentScripts({ ids: [urlId] });
    }
    const gpcId = 'gt-gpc-signal';
    const gpcScripts = await chrome.scripting.getRegisteredContentScripts({ ids: [gpcId] });
    const wantsGpc = settings.enabled && settings.sendGpcHeader === true;
    if (wantsGpc && gpcScripts.length === 0) {
      await chrome.scripting.registerContentScripts([{
        id: gpcId, js: ['content/gpc.js'], matches: ['http://*/*', 'https://*/*'],
        runAt: 'document_start', allFrames: true, world: 'MAIN', persistAcrossSessions: true
      }]).catch(err => { if (!/duplicate/i.test(err?.message || '')) throw err; });
    } else if (!wantsGpc && gpcScripts.length > 0) {
      await chrome.scripting.unregisterContentScripts({ ids: [gpcId] });
    }
    const registered = await chrome.scripting.getRegisteredContentScripts({ ids: [CONTENT_SCRIPT_ID] });
    if (wantsUrlCleaner && (urlScripts.length === 0 || backfillOpenTabs)) {
      const tabs = await observerTabs(strict);
      await Promise.all(tabs.filter(tab => tab.id !== undefined).map(tab =>
        chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['content/url-cleaner.js'] })
          .catch(error => { if (strict && !expectedInjectionFailure(error)) throw error; })));
    }
    const isRegistered = registered.length > 0;
    const wanted = settings.enabled && settings.trackThirdParty;
    const wantAllFrames = settings.trackThirdPartyFrames === true;

    // Kayit VAR ama kapsami degismisse yeniden kurulmali: registerContentScripts mevcut bir kaydin allFrames degerini guncellemez.
    const scopeChanged = isRegistered && Boolean(registered[0]?.allFrames) !== wantAllFrames;

    if (wanted && isRegistered && scopeChanged) {
      await unregisterObserverScript();
      // Eski kapsamdaki enjekte script'ler susturulmali.
      await stopObserverInOpenTabs();
      await registerObserverScript(wantAllFrames);
      await backfillObserverIntoOpenTabs(wantAllFrames, { strict });
      await logInfo(LogCategory.SYSTEM,
        `3. taraf gozlemcisi kapsami degisti (iframe: ${wantAllFrames ? 'acik' : 'kapali'})`);
    } else if (wanted && !isRegistered) {
      // Yeni mi kuruldu, zaten mi vardi?
      if (await registerObserverScript(wantAllFrames)) {
        await logInfo(LogCategory.SYSTEM, '3. taraf gozlemcisi etkinlestirildi');
      }
      // Kayit yalnizca SONRAKI yuklemelere uygular; acik sekmeleri geri doldur.
      await backfillObserverIntoOpenTabs(wantAllFrames, { strict });
    } else if (wanted && isRegistered && backfillOpenTabs) {
      // Kayit sag kalmis ama enjekte edilmis script olmus olabilir (guncelleme).
      await backfillObserverIntoOpenTabs(wantAllFrames, { strict });
    } else if (!wanted && isRegistered) {
      await unregisterObserverScript();
      // Kayit silmek, enjekte edilmis script'i durdurmaz; acikca soylemeliyiz.
      await stopObserverInOpenTabs();
      await logInfo(LogCategory.SYSTEM, '3. taraf gozlemcisi kapatildi');
    }
  } catch (err) {
    await logWarn(LogCategory.SYSTEM, `Icerik script'i kaydi guncellenemedi: ${err.message}`);
    if (strict) throw err;
  }
}

// Cagrilar SIRAYA girer: ayni ayar yazmasi bu isi iki yoldan tetikliyor (mesaj isleyicisi + onChanged).
let syncChain = Promise.resolve();

export function syncContentScriptRegistration(options) {
  const next = () => runRegistrationSync(options);
  syncChain = syncChain.then(next, next);
  return syncChain;
}
