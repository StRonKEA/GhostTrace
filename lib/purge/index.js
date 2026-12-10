// GhostTrace - Temizlik motoru: yonetim ve dis yuzey.

import { buildOrigins, createDomainScope, hostFromCookieDomain, normalizeDomain } from '../domain.js';

import { fetchCookies, removeCookies } from '../cookies.js';
import { searchHistoryPaged, deleteHistoryItems } from '../history.js';
import { incrementStats, recordStatsHistory } from '../storage.js';
import { logInfo, logSuccess, logWarn, logError, LogCategory } from '../logger.js';
import { notify } from '../notify.js';
import { hasAllSitesAccess, hasHostAccess, hasCleanupScopeAccess, cleanupScopeOrigins } from '../privacy.js';
import { consumeStorageEstimates, getStorageEstimates, getThirdPartyMap, getRemovalPolicy, getKnownOrigins, recordCleanupResult } from '../session-state.js';
import { serializePurge, cleanupStatus } from './work.js';
import { reportCleanup } from './reporting.js';
import {
  EMPTY_RESULT, BULK_HISTORY_BUDGET_MS
} from './constants.js';
import {
  createPurgeContext, openTabHosts, buildProtectedOrigins, createOpenHostMatcher,
  guardPurgeContext
} from './context.js';
import { cleanCookiesForScope, raporlaGeriKonamayan } from './cookies.js';
import { cleanHistoryForScope, cleanHistoryForDomain, readRemovalPolicy } from './history.js';
import { cleanDownloadsForScope, cleanDownloadsForDomain, downloadUrls, eraseDownloads } from './downloads.js';
import { storageTypesFor, cleanStorageForScope } from './storage.js';

// Alt modullerin dis yuzeyini buradan da veriyoruz: tuketiciler tek bir giris noktasi gorur, ama bir hatayi ararken dogru dosyaya gidebilir.
export {
  createPurgeContext, cleanCookiesForScope, cleanHistoryForScope,
  cleanHistoryForDomain, cleanDownloadsForScope, cleanDownloadsForDomain,
  cleanStorageForScope, readRemovalPolicy
};

function canCountStorageEstimate(settings) {
  return settings.cleanLocalStorage !== false && settings.cleanIndexedDB !== false
    && settings.cleanServiceWorkers !== false;
}


/** Bir alan adinin butun izlerini siler. */
export async function purgeDomain(hostOrUrl, options = {}) {
  return serializePurge(() => runDomainPurge(hostOrUrl, options));
}

async function runDomainPurge(hostOrUrl, options) {
  const scope = createDomainScope(hostOrUrl);
  if (!scope) return { ...EMPTY_RESULT };

  const ctx = await guardPurgeContext(await createPurgeContext(),
    { automatic: options.automatic === true, protectOpen: options.automatic === true || options.continuation === true });
  const match = ctx.matchFor(scope.base);
  if ((options.automatic || options.continuation) && createOpenHostMatcher(await openTabHosts())(scope.base)) {
    return { ...EMPTY_RESULT, deferred: true, complete: false, status: 'deferred' };
  }

  // keepMode 'custom'/'session' ise burada durmayiz: her alt temizleyici kendi korumasini uygular (isHistory/Download/Storage/CookieProtected).
  if (ctx.isFullyProtected(scope.base)) {
    await logInfo(LogCategory.PURGE, `Korumali liste (${match.type}); temizlik yapilmadi`, { ruleType: match.type }, scope.base);
    return { ...EMPTY_RESULT, protected: true, complete: false, status: 'protected', ruleType: match.type, match };
  }

  // Site erisimi kontrolu MOTORUN TEK GIRISINDE: erisim daraltilmissa API'ler sessizce bos doner ve "Temizlendi | cerez: 0" diye yanlis rapor cikar.
  let accessUrls;
  try {
    const url = new URL(hostOrUrl);
    if (!['http:', 'https:'].includes(url.protocol)) throw new Error('host input');
    accessUrls = [url.href];
  } catch {
    // Ciplak host icin iki sema da temizleme kapsaminda; tekine erisim
    // tum kapsamin gorulebildigi anlamina gelmez.
    const authority = scope.base.includes(':') ? `[${scope.base}]` : scope.base;
    accessUrls = [`http://${authority}/`, `https://${authority}/`];
  }
  const access = await Promise.all(accessUrls.map(url => hasHostAccess(url)));
  if (!access.every(Boolean)) {
    await logError(
      LogCategory.PURGE,
      'Site erisimi kisitli; temizlik YAPILAMADI. chrome://extensions -> Site erisimi ayarini kontrol edin.',
      { host: scope.base },
      scope.base
    );
    return { ...EMPTY_RESULT, noHostAccess: true, limitedAccess: true,
      complete: false, status: 'access', requiredOrigins: cleanupScopeOrigins(scope) };
  }
  if (!await hasCleanupScopeAccess(scope)) {
    // Dar izinde genis motoru calistirmak gorunmeyen cerezleri basari sayar.
    return { ...EMPTY_RESULT, noHostAccess: true, limitedAccess: true,
      complete: false, status: 'access', requiredOrigins: cleanupScopeOrigins(scope) };
  }

  await logInfo(LogCategory.PURGE, 'Temizlik basliyor', {
    reason: options.reason || (options.automatic ? 'automatic' : options.continuation ? 'continuation' : 'manual')
  }, scope.base);

  // Bagimsiz temizleyiciler birlikte baslar; depolama origin kesfi icin hepsi beklenir.
  const [historyResult, cookieResult, downloadResult] = await Promise.all([
    ctx.settings.cleanHistory !== false ? cleanHistoryForScope(scope, ctx)
      : Promise.resolve({ count: 0, bytes: 0, origins: new Set(), truncated: false }),
    ctx.settings.cleanCookies !== false ? cleanCookiesForScope(scope, ctx) : Promise.resolve({ count: 0, bytes: 0, hosts: new Set() }),
    ctx.settings.cleanDownloads !== false ? cleanDownloadsForScope(scope, ctx) : Promise.resolve({ count: 0 })
  ]);

  // 3. Depolama: cerezlerden, gecmisten ve acik sekmelerden kesfedilen tum kapsam ici hostlar origin listesine girer.
  let storageResult;
  try {
  const discoveredHosts = new Set([...cookieResult.hosts, hostOrUrl, ...await getKnownOrigins()]);
  for (const origin of historyResult.origins) {
    if (scope.matches(origin)) discoveredHosts.add(origin);
  }
  for (const host of await openTabHosts()) {
    if (scope.matches(host)) discoveredHosts.add(host);
  }
  // Depolama olcumu de bir KESIF kaynagidir: yalnizca IndexedDB tutan bir alt alan adi cerez/gecmis listesine girmez, olcum olmadan diskte kalirdi.
  for (const host of Object.keys(await getStorageEstimates())) {
    if (scope.matches(host)) discoveredHosts.add(host);
  }

  storageResult = await cleanStorageForScope(scope, ctx, discoveredHosts);
  } catch (error) {
    storageResult = { count: 0, failed: true, error: String(error?.message || error) };
  }

  // Tarayicinin bildirdigi depolama kullanimi (sayfa acikken olculmustu).
  let storageBytes = 0;
  const reporting = {};
  if (!storageResult.failed && storageResult.count > 0 && canCountStorageEstimate(ctx.settings)) {
    await reportCleanup(reporting, async () => {
      storageBytes = await consumeStorageEstimates(host => scope.matches(host) && !ctx.isStorageProtected(host));
    });
  }

  const result = {
    ...reporting,
    cookies: cookieResult.count,
    history: historyResult.count,
    downloads: downloadResult.count,
    storage: storageResult.count,
    // Yalnizca gercekten olculen buyuklukler toplanir.
    bytes: cookieResult.bytes + historyResult.bytes,
    truncated: historyResult.truncated,
    // > 0 ise temizlik yarim kalmistir; cagiran taraf yeni bir olayda devam ettirmeli (service-worker.js -> runScheduledPurge).
    remaining: historyResult.remaining || 0,
    storageBytes
  };
  result.failed = Boolean(cookieResult.failed || historyResult.failed || downloadResult.failed || storageResult.failed);
  result.nonRetryable = Boolean(
    cookieResult.ambiguousOnly
    && !historyResult.failed
    && !downloadResult.failed
    && !storageResult.failed
    && !ctx.deferred
    && !result.truncated
    && result.remaining === 0
  );
  if (storageResult.error) result.storageError = storageResult.error;
  result.deferred = Boolean(ctx.deferred);
  result.complete = !result.failed && !result.truncated && result.remaining === 0;
  result.status = cleanupStatus(result);
  await reportCleanup(result, () => recordCleanupResult(scope.base, result));

  await reportCleanup(result, () => incrementStats({
    cookies: result.cookies, history: result.history, downloads: result.downloads,
    storage: result.storage, bytes: result.bytes, storageBytes: result.storageBytes
  }));

  // Kalici site gecmisi (varsayilan kapali): yalnizca GERCEKTEN iz silinmisse.
  if (result.cookies > 0 || result.history > 0 || result.downloads > 0) {
    await reportCleanup(result, () => recordStatsHistory('sites', scope.base));
  }

  await reportCleanup(result, () => (result.complete ? logSuccess : logWarn)(
    LogCategory.PURGE,
    `${result.complete ? 'Temizlendi' : 'Temizlik eksik'} | cerez: ${result.cookies}, gecmis: ${result.history}, indirme: ${result.downloads}, origin: ${result.storage}`,
    result,
    scope.base
  ));

  if (result.complete && ctx.settings.notifyOnClean && (result.cookies > 0 || result.history > 0 || result.downloads > 0)) {
    await reportCleanup(result, () => notify({
      titleKey: 'serviceWorker.siteCleanedTitle',
      messageKey: 'serviceWorker.siteCleanedMsg',
      params: { domain: scope.base, cookies: result.cookies, history: result.history },
      tag: 'clean'
    }));
  }

  return result;
}

/** Beyaz/gri/gecici listede olmayan TUM sitelerin izlerini siler. */
export async function purgeAllNonWhitelisted(options = {}) {
  return serializePurge(() => runBulkPurge(options));
}

async function runBulkPurge(options) {
  const ctx = await guardPurgeContext(options.matchFor ? { ...options } : await createPurgeContext(options),
    { automatic: options.automatic === true, protectOpen: true });

  const result = {
    cookies: 0,
    history: 0,
    downloads: 0,
    storage: 0,
    bytes: 0,
    truncated: false,
    remaining: 0,
    cacheCleared: false,
    // Sessiz atlama YOK: acik oldugu icin dokunulmayan siteler raporlanir.
    skippedOpen: 0,
    skippedOpenDomains: [],
    // Site erisimi daraltilmissa toplu temizlik EKSIK kalir ama bunu goremez.
    limitedAccess: false
  };

  // Kullanici chrome://extensions'ta site erisimini daralttiysa chrome.cookies erisilemeyen hostlari HIC dondurmez: toplu temizlik onlarin var oldugunu bile bilmez ve "N cerez silindi" diye tam basari raporlar.
  if (!await hasAllSitesAccess()) {
    result.limitedAccess = true;
    await logError(
      LogCategory.PURGE,
      'Site erisimi daraltilmis: toplu temizlik erisilemeyen siteleri GOREMEZ, sonuc eksik olabilir'
    );
  }

  const knownHosts = new Set(await getKnownOrigins());
  result.failed = false;

  // Acik sekmesi olan siteye dokunulmaz - sekme kapanisi yolundaki kuralin aynisi.
  const openHosts = await openTabHosts();
  const matchesOpenHost = createOpenHostMatcher(openHosts);
  const atlananlar = new Set();
  const acikSekmeVar = (hostOrUrl) => {
    if (openHosts.size === 0) return false;
    if (!matchesOpenHost(hostOrUrl)) return false;
    atlananlar.add(normalizeDomain(hostOrUrl));
    return true;
  };

  let cookieAmbiguousOnly = false;
  let otherFailure = false;

  // Kesif silme ayarlarindan BAGIMSIZ: knownHosts yalnizca koruma listesini besler.
  const kesifGerekli = ctx.protectedHosts.size > 0 || openHosts.size > 0;

  try {
    // Cerez listesi silme ayarindan BAGIMSIZ cekilir.
    const cookies = (ctx.settings.cleanCookies !== false || kesifGerekli)
      ? await fetchCookies()
      : [];
    for (const cookie of cookies) {
      const host = hostFromCookieDomain(cookie.domain);
      if (host) knownHosts.add(host);
    }

    // 1. Cerezler
    if (ctx.settings.cleanCookies !== false) {
      const targets = [];
      for (const cookie of cookies) {
        const host = hostFromCookieDomain(cookie.domain);
        if (ctx.isCookieProtected(cookie)) continue;
        if (host && acikSekmeVar(host)) continue;
        targets.push(cookie);
      }
      // Tek site yoluyla AYNI dongu (lib/cookies.js removeCookies): parcali calisir, sayaclari ve geri koyma raporunu ayni sekilde uretir.
      const outcome = await removeCookies(targets, {
        shouldPreserve: (candidate) => ctx.isCookieProtected(candidate) || matchesOpenHost(hostFromCookieDomain(candidate.domain)),
        checkpoint: ctx.checkpoint
      });
      result.cookies += outcome.count;
      result.bytes += outcome.bytes;
      if (outcome.failed > 0 || outcome.failedRestores.length > 0) {
        result.failed = true;
        if (outcome.ambiguousOnly) cookieAmbiguousOnly = true;
        else otherFailure = true;
      }
      await raporlaGeriKonamayan(outcome.failedRestores);
    }

    // 2. Gecmis. Tam silme yolu: chrome.history.search() arama motoru ve yonlendirme artiklarini kacirdigi icin yalnizca beyaz listenin gecmisi korunmuyorsa filtresiz silinir.
    const tamSilme = ctx.settings.cleanHistory !== false
      && ctx.settings.whitelistCleanHistory === true
      && openHosts.size === 0
      && !Object.keys(ctx.rules).some(host => ctx.isHistoryProtected(host));

    if (tamSilme) {
      // Politika oturum basi okunup session'a yazilir (bootstrap.js);
      // ctx uzerinde boyle bir alan YOK - dogrudan kaynagindan okunur.
      const politika = await getRemovalPolicy();
      if (politika && politika.history === false) {
        result.failed = true;
        otherFailure = true;
        await logWarn(LogCategory.PURGE,
          'Kurumsal politika gecmis silmeyi engelliyor; tam silme atlandi');
      } else {
        const historyScan = await searchHistoryPaged({ text: '' });
        if (kesifGerekli) {
          for (const item of historyScan.items) knownHosts.add(item.url);
          result.truncated ||= historyScan.truncated;
        }
        const oncekiSayim = historyScan.items.length;
        try {
          await ctx.checkpoint();
          await chrome.browsingData.remove({}, { history: true });
          result.history += oncekiSayim;
          await logSuccess(LogCategory.PURGE,
            `Gecmis TAMAMEN silindi (${oncekiSayim} kayit) - secici silmenin ulasamadigi ` +
            'arama motoru izleri dahil');
        } catch (err) {
          result.failed = true;
          otherFailure = true;
          await logWarn(LogCategory.PURGE,
            `Tam gecmis silme basarisiz: ${err.message}`, { error: String(err) });
        }
      }
    }

    if (!tamSilme && ctx.settings.cleanHistory !== false) {
      const { items, truncated } = await searchHistoryPaged({
        text: '',
        filter: (item) => {
          const host = normalizeDomain(item.url);
          if (host) knownHosts.add(item.url);
          if (ctx.isHistoryProtected(item.url)) return false;
          return !(host && acikSekmeVar(host));
        }
      });
      result.truncated = truncated;

      // Parcali + butceli silme lib/history.js deleteHistoryItems icinde: ayni dongu burada ikinci kez yaziliydi (parcalama, butce kontrolu, politika reddini sayma - hepsi kopya).
      const deletion = await deleteHistoryItems(items, { budgetMs: BULK_HISTORY_BUDGET_MS, checkpoint: ctx.checkpoint });
      result.history += deletion.count;
      result.bytes += deletion.bytes;
      result.remaining = deletion.remaining;
      if (deletion.failed > 0) {
        result.failed = true;
        otherFailure = true;
      }

      if (deletion.remaining > 0) {
        await logWarn(
          LogCategory.PURGE,
          `Toplu gecmis temizligi butceye takildi; ${deletion.remaining} kayit kaldi`,
          { remaining: deletion.remaining }
        );
      }
      if (deletion.failed > 0) {
        await logWarn(
          LogCategory.PURGE,
          `${deletion.failed} gecmis kaydi silinemedi (kurumsal politika gecmis silmeyi engelliyor olabilir)`,
          { failed: deletion.failed, deleted: deletion.count }
        );
      }
    } else if (!tamSilme && kesifGerekli) {
      // Gecmis TEMIZLIGI kapali ama koruma listesi yine de beslenmeli.
      const discovery = await searchHistoryPaged();
      for (const item of discovery.items) knownHosts.add(item.url);
      result.truncated ||= discovery.truncated;
    }

    // 3. Indirme kayitlari
    if (ctx.settings.cleanDownloads !== false && chrome.downloads?.search) {
      const items = await chrome.downloads.search({});
      const targets = items.filter(item => {
        const urls = downloadUrls(item);
        return urls.length > 0 && !urls.some(u => ctx.isDownloadProtected(u) || acikSekmeVar(u));
      });
      const erased = await eraseDownloads(targets, ctx, (n) => { result.downloads += n; });
      if (erased.failed) {
        result.failed = true;
        otherFailure = true;
      }
    }

    // 4. Depolama: korumali origin'ler haric. excludeOrigins "bunlar HARIC her seyi sil" demek.
    for (const host of await openTabHosts()) knownHosts.add(host);
    for (const host of Object.keys(await getStorageEstimates())) knownHosts.add(host);
    for (const host of Object.keys(await getThirdPartyMap())) knownHosts.add(host);
    // Depolama tarafinda da ayni koruma: acik sekmelerin origin'leri excludeOrigins listesine eklenir.
    const protectedOrigins = [
      ...new Set([
        ...await buildProtectedOrigins(ctx, knownHosts),
        ...buildOrigins([...openHosts])
      ])
    ];
    const types = storageTypesFor(ctx.settings);

    // originTypes bilerek verilmez: bu bir SUPURME, protectedWeb eklemek kurulu uygulamalarin verisini de silerdi.
    try {
      await ctx.checkpoint();
      if (protectedOrigins.length > 0) {
        if (ctx.settings.aggressiveBulkStorage === true) {
          if (ctx.settings.developerLogging) {
            await logInfo(LogCategory.STORAGE, 'Toplu depolama agresif supurme (excludeOrigins)', { protectedOriginCount: protectedOrigins.length });
          }
          await chrome.browsingData.remove({ excludeOrigins: protectedOrigins }, types);
          result.storage = 1;
          result.aggressiveStorageCleared = true;
        } else {
          // Bilinmeyen korumali alt origin'leri global dislama ile silemeyiz.
          // Koruma varken yalnizca kesfedilmis, korumasiz origin'leri hedefle.
          const targetHosts = [...knownHosts].filter(host =>
            !ctx.isStorageProtected(host) && !matchesOpenHost(host));
          const targets = buildOrigins(targetHosts);
          if (ctx.settings.developerLogging) {
            await logInfo(LogCategory.STORAGE, 'Toplu depolama hedefleri', { targets, protectedOriginCount: protectedOrigins.length });
          }
          if (targets.length > 0) await chrome.browsingData.remove({ origins: targets }, types);
          result.storage = targets.length > 0 ? 1 : 0;
          result.purgedStorageHosts = [...new Set(targetHosts.map(host => normalizeDomain(host)).filter(Boolean))];
          result.storageDiscoveryLimited = true;
        }
      } else {
        await chrome.browsingData.remove({}, types);
        result.storage = 1;
      }
    } catch (err) {
      result.failed = true;
      otherFailure = true;
      await logWarn(LogCategory.STORAGE, `Toplu depolama temizleme uyarisi: ${err.message}`, { error: String(err) });
    }

    // 5. Global onbellek: yalnizca origin filtresine GIRMEYEN agsal izler (HSTS, QUIC/alt-svc, zero-suggest).
    if (ctx.settings.cleanCacheOnPurgeAll) {
      try {
        await ctx.checkpoint();
        await chrome.browsingData.remove({}, { cache: true });
        result.cacheCleared = true;
        await logInfo(LogCategory.STORAGE, 'Global onbellek temizligi: origin filtresine girmeyen ag izleri (HSTS, QUIC, arama onerisi) de silindi');
      } catch (err) {
        result.failed = true;
        otherFailure = true;
        await logWarn(LogCategory.STORAGE, `Onbellek temizleme uyarisi: ${err.message}`, { error: String(err) });
      }
    }

    // 6. Global form verisi: Chrome'da formData yalnizca global olarak silinebilir (origin bazli desteklenmez).
    if (ctx.settings.cleanFormData) {
      try {
        await ctx.checkpoint();
        await chrome.browsingData.remove({}, { formData: true });
        result.formDataCleared = true;
        await logInfo(LogCategory.STORAGE, 'Global form verisi temizlendi (otomatik doldurma gecmisi)');
      } catch (err) {
        result.failed = true;
        otherFailure = true;
        await logWarn(LogCategory.STORAGE, `Form verisi temizleme uyarisi: ${err.message}`, { error: String(err) });
      }
    }

    // Olcum burada tuketilir; yoksa ayni baytlar sonraki temizlikte bir kez daha sayilir.
    let storageBytes = 0;
    if (!result.failed && result.storage && canCountStorageEstimate(ctx.settings)) {
      await reportCleanup(result, async () => {
        storageBytes = await consumeStorageEstimates(host => !ctx.isStorageProtected(host) && !matchesOpenHost(host));
      });
    }

    result.storageBytes = storageBytes;

    result.skippedOpen = atlananlar.size;
    result.skippedOpenDomains = [...atlananlar];
    if (atlananlar.size > 0) {
      await logInfo(
        LogCategory.PURGE,
        `${atlananlar.size} site ACIK oldugu icin atlandi; sekmeleri kapaninca temizlenecekler`,
        { domains: [...atlananlar] }
      );
    }

    await (result.failed || result.truncated || result.remaining || result.storageDiscoveryLimited ? logWarn : logSuccess)(
      LogCategory.PURGE,
      `Toplu temizlik sonucu | cerez: ${result.cookies}, gecmis: ${result.history}, indirme: ${result.downloads}`,
      result
    );
  } catch (err) {
    result.failed = true;
    otherFailure = true;
    await logError(LogCategory.PURGE, `Toplu temizlik hatasi: ${err.message}`, { error: String(err) });
    console.error('[GhostTrace] Toplu temizlik hatasi:', err);
  }

  await reportCleanup(result, () => incrementStats({
    cookies: result.cookies, history: result.history, downloads: result.downloads,
    storage: result.storage, bytes: result.bytes, storageBytes: result.storageBytes || 0
  }));
  result.nonRetryable = Boolean(
    cookieAmbiguousOnly
    && !otherFailure
    && !ctx.deferred
    && !result.truncated
    && result.remaining === 0
  );
  result.complete = !ctx.deferred && !result.failed && !result.limitedAccess && !result.storageDiscoveryLimited && !result.truncated && result.remaining === 0;
  result.deferred = Boolean(ctx.deferred);
  result.status = cleanupStatus(result);
  await reportCleanup(result, () => recordCleanupResult('*', result));
  return result;
}

/** Birden fazla alan adini sirayla temizler; korumali olanlari atlar. */
export async function purgeDomains(domains, options = {}) {
  const ctx = options.matchFor ? options : await createPurgeContext(options);
  const summary = {
    count: 0, skippedProtected: 0,
    cookies: 0, history: 0, downloads: 0, storage: 0, bytes: 0,
    truncated: false, remaining: 0, failed: false, complete: true,
    noHostAccess: false, limitedAccess: false,
    // GERCEKTEN temizlenenler.
    purgedDomains: [], outcomes: [], deferred: false
  };

  for (const domain of domains) {
    const scope = createDomainScope(domain);
    if (!scope) continue;
    let target = scope.base;
    try { target = new URL(domain).origin; } catch { /* Host girdisi */ }
    // TAM korumali olanlar atlanir; keepMode ile secici olanlar islenir (bkz. purgeDomain).
    if (ctx.isFullyProtected(scope.base)) {
      summary.skippedProtected++;
      summary.outcomes.push({ target, protected: true });
      continue;
    }
    let result;
    try {
      result = await purgeDomain(domain, {
        automatic: options.automatic,
        continuation: options.continuation,
        reason: options.reason
      });
    } catch {
      result = { ...EMPTY_RESULT, failed: true, complete: false };
    }
    summary.outcomes.push({ target, ...result });
    if (result.reportingErrors?.length) {
      (summary.reportingErrors ||= []).push(...result.reportingErrors.map(error => `${target}: ${error}`));
    }
    summary.deferred ||= Boolean(result.deferred);
    summary.noHostAccess ||= Boolean(result.noHostAccess);
    summary.limitedAccess ||= Boolean(result.limitedAccess);
    if (result.noHostAccess) {
      summary.failed = true;
      summary.complete = false;
      continue;
    }
    if (result.protected) {
      summary.skippedProtected++;
      continue;
    }
    summary.count++;
    if (result.complete) summary.purgedDomains.push(scope.base);
    summary.failed ||= Boolean(result.failed);
    summary.complete &&= result.complete !== false;
    summary.cookies += result.cookies;
    summary.history += result.history;
    summary.downloads += result.downloads;
    summary.storage += result.storage;
    summary.bytes += result.bytes;
    summary.truncated = summary.truncated || Boolean(result.truncated);
    summary.remaining += result.remaining || 0;
  }

  summary.status = cleanupStatus(summary);
  return summary;
}
