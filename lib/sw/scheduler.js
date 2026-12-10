// GhostTrace - Temizlik zamanlamasi

import { createDomainScope, getRootDomain, normalizeDomain } from '../domain.js';
import { isRuleProtected, RuleType } from '../rules.js';
import {
  purgeDomain, createPurgeContext, cleanHistoryForDomain, cleanDownloadsForDomain
} from '../purge/index.js';
import { getSettings, clampCleanDelay, incrementStats } from '../storage.js';
import { logInfo, logSuccess, logWarn, LogCategory } from '../logger.js';
import { pruneThirdParty, recordOrigin } from '../session-state.js';
import {
  ALARM_PURGE_PREFIX, ALARM_WHITELIST_PREFIX,
  BULK_CONTINUE_ALARM, purgeAlarmName, whitelistAlarmName
} from './constants.js';
import { hasOpenTabInScope } from './tabs.js';
import { scheduleBadgeRefresh } from './badge.js';
import { jobName, scheduleRetry } from './jobs.js';
import { cleanupStatus, isIncompleteResult, serializePurge } from '../purge/work.js';
import { guardPurgeContext } from '../purge/context.js';
import { reportCleanup } from '../purge/reporting.js';

async function settleRetry(name, result) {
  let scheduled = true; // Planlama hatasinda kesif kayitlarini koru.
  await reportCleanup(result, async () => { scheduled = await scheduleRetry(name, result); });
  return scheduled;
}

/** Bekleyen bir temizlik alarmini iptal eder. */
export async function cancelScheduledPurge(host) {
  const clean = normalizeDomain(host);
  if (!clean) return;
  const root = getRootDomain(clean);
  const targets = root && root !== clean ? [clean, root] : [clean];
  await Promise.all(targets.flatMap(domain => [
    chrome.alarms.clear(purgeAlarmName(domain)),
    chrome.alarms.clear(whitelistAlarmName(domain))
  ]));
}

/** Otomatik temizlik kapatildiginda tum bekleyen temizlikleri iptal eder. */
export async function cancelAllScheduledPurges() {
  try {
    const alarms = await chrome.alarms.getAll();
    const targets = alarms.filter(alarm =>
      alarm.name.startsWith(ALARM_PURGE_PREFIX) || alarm.name.startsWith(ALARM_WHITELIST_PREFIX)
    );
    await Promise.all(targets.map(alarm => chrome.alarms.clear(alarm.name)));
    if (targets.length) {
      await logInfo(LogCategory.ALARM, `${targets.length} bekleyen temizlik iptal edildi`);
    }
  } catch (err) {
    await logWarn(LogCategory.ALARM, `Bekleyen temizlikler iptal edilemedi: ${err.message}`);
  }
}

/** Beyaz listedeki bir sitenin gecmis/indirme istisnasini uygular. */
export async function runWhitelistExceptionCleanup(host) {
  return serializePurge(() => runWhitelistException(host));
}

async function runWhitelistException(host) {
  const scope = createDomainScope(host);
  if (!scope) return;

  const settings = await getSettings();
  if (!settings.enabled) return;
  if (!settings.whitelistCleanHistory && !settings.whitelistCleanDownloads) return;
  const ctx = await guardPurgeContext(await createPurgeContext({ settings }), { automatic: true, protectOpen: true });
  if (await hasOpenTabInScope(scope, null, { strict: true })) return;
  let history = 0;
  let downloads = 0;
  let bytes = 0;
  let remaining = 0;
  let truncated = false;
  let failed = false;

  if (settings.whitelistCleanHistory) {
    const result = await cleanHistoryForDomain(scope.base, ctx);
    history = result.count;
    bytes += result.bytes;
    remaining = result.remaining || 0;
    truncated = Boolean(result.truncated);
    failed ||= Boolean(result.failed);
  }
  if (settings.whitelistCleanDownloads) {
    const result = await cleanDownloadsForDomain(scope.base, ctx);
    downloads = result.count;
    failed ||= Boolean(result.failed);
  }

  // Butceye takildiysa kalani yeni bir alarmla surdur; otomatik temizlik kapandiysa zombi alarm kurma.
  const outcome = { history, downloads, remaining, truncated, failed, deferred: Boolean(ctx.deferred) };
  const liveAfterWhitelist = await getSettings();
  const scheduled = liveAfterWhitelist.enabled
    ? await settleRetry(whitelistAlarmName(scope.base), outcome)
    : (await chrome.alarms?.clear(whitelistAlarmName(scope.base)), false);
  if (isIncompleteResult(outcome)) {
    await logWarn(
      LogCategory.PURGE,
      scheduled ? 'Beyaz liste istisnasi yarim kaldi; devam alarmi kuruldu' : 'Beyaz liste istisnasi yarim kaldi; devam durduruldu',
      { ...outcome, scheduled },
      scope.base
    );
  }

  if (history > 0 || downloads > 0) {
    await reportCleanup(outcome, () => incrementStats({ history, downloads, bytes }));
    await (isIncompleteResult(outcome) ? logWarn : logSuccess)(
      LogCategory.PURGE,
      `Beyaz liste istisnasi | gecmis: ${history}, indirme: ${downloads}`,
      { history, downloads, bytes },
      scope.base
    );
  }
  return outcome;
}

/** Alarmi tetiklenmis bir temizligi calistirir (tek gercek temizlik yolu). */
export async function runScheduledPurge(host, { excludeTabId = null } = {}) {
  const scope = createDomainScope(host);
  if (!scope) return null;

  const settings = await getSettings();
  if (!settings.enabled) return null;

  if (await hasOpenTabInScope(scope, excludeTabId, { strict: true })) {
    await logInfo(LogCategory.TAB, 'Sekme hala acik; temizlik iptal', null, scope.base);
    return null;
  }

  const ctx = await createPurgeContext({ settings });
  // TAM koruma. keepMode 'session'/'custom' olan beyaz liste sitesi burada DURMAZ: alarm yolu (cleanDelay >= 30) sekme kapanisinin asil yolu, ve burada durmak "izleyicileri sil" ayarini gecikmeli kurulumlarda sessizce etkisiz birakirdi. purgeDomain her veri turunu kendi korumasiyla degerlendiriyor.
  if (ctx.isFullyProtected(scope.base)) {
    await scheduleRetry(purgeAlarmName(scope.base), { protected: true });
    await logInfo(LogCategory.PURGE, 'Kural korumasi devrede; temizlik iptal', null, scope.base);
    return null;
  }

  // Host erisimi kontrolu ARTIK BURADA DEGIL: purgeDomain'in kendisinde, yani motorun tek girisinde.
  const result = await purgeDomain(host, { ...ctx, automatic: true });
  if (result.protected || result.noHostAccess) {
    await scheduleRetry(purgeAlarmName(scope.base), result);
    scheduleBadgeRefresh();
    return result;
  }

  // Temizlik zaman butcesine takildiysa kalani yeni bir olayda surdur; otomatik temizlik kapandiysa zombi alarm kurma.
  const liveAfterPurge = await getSettings();
  const scheduled = liveAfterPurge.enabled
    ? await settleRetry(purgeAlarmName(scope.base), result)
    : (await chrome.alarms?.clear(purgeAlarmName(scope.base)), false);
  if (isIncompleteResult(result)) {
    await logInfo(
      LogCategory.ALARM,
      scheduled ? 'Temizlik yarim kaldi; devam alarmi kuruldu' : 'Temizlik yarim kaldi; deneme siniri nedeniyle devam durduruldu',
      { remaining: result.remaining, failed: Boolean(result.failed), deferred: Boolean(result.deferred), truncated: Boolean(result.truncated), scheduled },
      scope.base
    );
  } else {
    await reportCleanup(result, () => pruneThirdParty(candidate => scope.matches(candidate)));
  }

  scheduleBadgeRefresh();
  return result;
}

/** Sekmesi kapanan / terk edilen alan adi icin temizligi planlar. */
export async function scheduleDomainPurge(hostOrUrl, { excludeTabId = null, reason = 'tab-closed' } = {}) {
  let scope = createDomainScope(hostOrUrl);
  if (!scope) return;

  await recordOrigin(hostOrUrl).catch(() => {});

  const settings = await getSettings();
  if (!settings.enabled) return;

  const ctx = await createPurgeContext({ settings });

  // Kapsami KAYIT EDILEBILIR ALAN ADINA genislet.
  if (!scope.isRoot
    && ctx.matchFor(scope.base).type === RuleType.DEFAULT
    && !isRuleProtected(ctx.matchFor(scope.root))) {
    scope = createDomainScope(scope.root) || scope;
  }

  if (await hasOpenTabInScope(scope, excludeTabId)) return;

  const match = ctx.matchFor(scope.base);

  // 1. Beyaz liste: yalnizca istisna (gecmis/indirme) temizligi olabilir.
  if (match.type === RuleType.WHITE && ctx.isFullyProtected(scope.base)) {
    if (!settings.whitelistCleanHistory && !settings.whitelistCleanDownloads) return;
    const delay = clampCleanDelay(settings.cleanDelay);
    if (delay === 0) {
      await runWhitelistExceptionCleanup(scope.base);
    } else {
      await chrome.alarms.create(whitelistAlarmName(scope.base), { when: Date.now() + delay * 1000 });
      await logInfo(LogCategory.ALARM, `Beyaz liste istisnasi ${delay} sn sonra`, { delay }, scope.base);
    }
    return;
  }

  // 2. Gri liste, aktif gecici izin ve TAM korumali beyaz liste.
  if (ctx.isFullyProtected(scope.base)) {
    await logInfo(LogCategory.PURGE, `Korumali (${match.type}); temizlik planlanmadi`, null, scope.base);
    return;
  }

  // 3. Varsayilan: temizle.
  const delay = clampCleanDelay(settings.cleanDelay);
  if (delay === 0) {
    const target = scope.base === normalizeDomain(hostOrUrl) ? hostOrUrl : scope.base;
    await runScheduledPurge(target, { excludeTabId });
    return;
  }

  await chrome.alarms.create(purgeAlarmName(scope.base), { when: Date.now() + delay * 1000 });
  await logInfo(LogCategory.ALARM, `Temizlik ${delay} sn sonra planlandi`, { delay, reason }, scope.base);
}

/** Kullanici istegiyle TEK siteyi hemen temizler. */
export async function purgeSiteNow(urlOrHost, { continuation = false } = {}) {
  const scope = createDomainScope(urlOrHost);
  if (!scope) return { ok: false, reason: 'INVALID_DOMAIN' };

  const ctx = await createPurgeContext();
  const match = ctx.matchFor(scope.base);
  // Yalnizca TAM korumada duruyoruz: keepMode 'session'/'custom' olan bir sitede kullanici zaten "bazi cerezleri sil" demis, "Simdi Temizle" dugmesi de onu uygulamali.
  if (ctx.isFullyProtected(scope.base)) {
    await scheduleRetry(jobName(urlOrHost), { protected: true });
    // GUNLUGE YAZILIR.
    await logInfo(LogCategory.PURGE, `Korumali liste (${match.type}); temizlik yapilmadi`,
      { ruleType: match.type, reason: 'manual' }, scope.base);
    return { ok: false, reason: 'PROTECTED', domain: scope.base, match };
  }

  const result = await purgeDomain(urlOrHost, { continuation });
  if (result.protected) {
    await scheduleRetry(jobName(urlOrHost), result);
    scheduleBadgeRefresh();
    return { ok: false, reason: 'PROTECTED', domain: scope.base, match: result.match };
  }

  // Erisim kisitliysa hicbir sey silinmedi. "Temizlendi" demek ve 3. taraf kaydini dusurmek, temizlenmemis veriyi kullanicidan GIZLEMEK olur.
  if (result.noHostAccess) {
    await scheduleRetry(jobName(urlOrHost), result);
    scheduleBadgeRefresh();
    return { ok: false, reason: 'NO_HOST_ACCESS', domain: scope.base, result };
  }

  const retry = await settleRetry(jobName(urlOrHost), result);
  if (!retry && result.complete) {
    await reportCleanup(result, () => pruneThirdParty(candidate => scope.matches(candidate)));
  }
  scheduleBadgeRefresh();
  return { ok: true, domain: scope.base, result };
}

/** Toplu temizlik sonucunu sonuclandirir. */
export async function settleBulkPurge(result, { manual = false } = {}) {
  const scheduled = await settleRetry(manual ? jobName('*', 'bulk') : BULK_CONTINUE_ALARM, result);
  if (isIncompleteResult(result)) {
    await logWarn(
      LogCategory.PURGE,
      scheduled ? 'Toplu temizlik yarim kaldi; devam alarmi kuruldu' : 'Toplu temizlik yarim kaldi; deneme siniri nedeniyle devam durduruldu',
      { remaining: result.remaining, failed: Boolean(result.failed), deferred: Boolean(result.deferred), truncated: Boolean(result.truncated), scheduled }
    );
    return false;
  }
  // Yalnizca gercekten temizlenen hostlarin kaydi dusulur.
  if (result.limitedAccess) return false;
  if (result.storageDiscoveryLimited) {
    const purged = new Set((result.purgedStorageHosts || []).map(host => normalizeDomain(host)).filter(Boolean));
    if (purged.size > 0) {
      const atlanan = new Set(result.skippedOpenDomains || []);
      const ctx = await createPurgeContext();
      await reportCleanup(result, () => pruneThirdParty(host => {
        const clean = normalizeDomain(host);
        if (!clean || !purged.has(clean)) return false;
        if (isRuleProtected(ctx.matchFor(clean))) return false;
        for (const base of atlanan) {
          const scope = createDomainScope(base);
          if (scope && scope.matches(clean)) return false;
        }
        return true;
      }));
    }
    return false;
  }
  const atlanan = new Set(result.skippedOpenDomains || []);
  const ctx = await createPurgeContext();
  await reportCleanup(result, () => pruneThirdParty(host => {
    if (isRuleProtected(ctx.matchFor(host))) return false;
    for (const base of atlanan) {
      const scope = createDomainScope(base);
      if (scope && scope.matches(host)) return false;
    }
    return true;
  }));
  return true;
}

export async function purgeHistoryNow(target, { continuation = false } = {}) {
  return serializePurge(async () => {
    const settings = await getSettings();
    const ctx = await guardPurgeContext(await createPurgeContext({ settings }), { protectOpen: continuation });
    const scope = createDomainScope(target);
    if (continuation && scope && await hasOpenTabInScope(scope)) {
      const result = { count: 0, history: 0, bytes: 0, deferred: true, complete: false, status: 'deferred' };
      await scheduleRetry(jobName(target, 'history'), result);
      return result;
    }
    // Yalnizca bu eylemin beyaz liste gecmis istisnasi; ayar imzasi degismez.
    const historyContext = await createPurgeContext({ settings: { ...settings, whitelistCleanHistory: true } });
    ctx.isHistoryProtected = historyContext.isHistoryProtected;
    const result = await cleanHistoryForDomain(target, ctx);
    const outcome = { ...result, history: result.count, failed: Boolean(result.failed),
      deferred: Boolean(ctx.deferred),
      complete: !ctx.deferred && !result.failed && !result.truncated && !result.remaining };
    outcome.status = cleanupStatus(outcome);
    await settleRetry(jobName(target, 'history'), outcome);
    if (result.count > 0) await reportCleanup(outcome, () => incrementStats({ history: result.count, bytes: result.bytes }));
    scheduleBadgeRefresh();
    return outcome;
  });
}
