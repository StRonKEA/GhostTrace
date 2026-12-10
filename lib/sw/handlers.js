// GhostTrace - Mesaj isleyicileri

import {
  createDomainScope, extractHostname, getRootDomain, isInternalUrl, normalizeDomain
} from '../domain.js';
import {
  deleteDomainRule, matchDomainRule, normalizeRule, reconcileRuleAlarm, RuleType, setDomainRule, setRuleScope, SNOOZE_ALARM_PREFIX
} from '../rules.js';
import {
  purgeAllNonWhitelisted, purgeDomains
} from '../purge/index.js';
import {
  clampCleanDelay, clearStatsHistory, DEFAULT_SETTINGS, getSettings, getStats,
  getStatsHistory, getStatsHistoryFailure, flushStatsHistory, incrementStats, resetOnlyRules, resetOnlySettings, resetStats, resetToFactoryDefaults, mutateRules, updateSettings, patchHardening
} from '../storage.js';
import { removeCookie } from '../cookies.js';
import { initI18n, t } from '../i18n.js';
import {
  clearCleanupSummaries, clearLogs, formatLogsAsJSON, formatLogsAsText, getLogs, LogCategory, logInfo, logSuccess, logWarn} from '../logger.js';
import { Action } from '../messaging.js';
import { getCleanupResult, drainSessionWrites, reconcileTabMap } from '../session-state.js';
import {
  clearLoginSuggestion, clearThirdPartySeen, clearVisitedRoots, countThirdPartyUnder, dismissLoginSuggestion, getRemovalPolicy, getStorageEstimates, getTabMap, getThirdPartyMap, getThirdPartySeen, getVisitedRoots, hasLoginSuggestion, pruneThirdParty, recordStorageEstimate, recordThirdParty, resetSweepThrottle
} from '../session-state.js';
import { applyHardening, CONTEXT_MENUS_PERMISSION, hasHostAccess, hasCleanupScopeAccess, hasPermission, cleanupScopeOrigins, readHardeningState, hardeningApplied } from '../privacy.js';
import {
  ALARM_PERIODIC_SWEEP, ALARM_PURGE_PREFIX, ALARM_RESUME_PAUSE, ALARM_WHITELIST_PREFIX
} from './constants.js';
import { getTraceMetrics, scheduleBadgeRefresh } from './badge.js';
import {
  cancelAllScheduledPurges, cancelScheduledPurge, purgeSiteNow, purgeHistoryNow, runScheduledPurge, runWhitelistExceptionCleanup, scheduleDomainPurge, settleBulkPurge
} from './scheduler.js';
import { syncTrackingParamRules } from './dnr.js';
import { syncContextMenus } from './context-menu.js';
import { collectStoredDomains, describeDomainCookies } from './site-data.js';
import { notify } from '../notify.js';
import { ensurePeriodicAlarm, ensureMaintenanceAlarm } from './alarms.js';
import { syncContentScriptRegistration } from './observer.js';
import { sweepOrphanDomains } from './sweep.js';
import { jobName, scheduleRetry, drainRetryWrites } from './jobs.js';
import { isIncompleteResult, serializePurge } from '../purge/work.js';
import { runExclusive, runOperation } from '../lifecycle.js';
import { syncSettings } from './settings-sync.js';
import { reportCleanup } from '../purge/reporting.js';

export async function setAutomaticCleaningEnabled(enabled) {
  const active = enabled !== false;
  const written = await updateSettings({
    enabled: active,
    pausedUntil: null,
    ...(active ? { onboardingPending: false } : {})
  });
  if (!written?.ok) {
    // Yazma basarisizsa ana anahtari degistirdigimizi soylememeliyiz.
    return { success: false, error: written?.error || 'STORAGE_WRITE_FAILED' };
  }
  try {
    await chrome.alarms?.clear(ALARM_RESUME_PAUSE);
    if (!active) {
      await cancelAllScheduledPurges();
      await chrome.alarms.clear(ALARM_PERIODIC_SWEEP);
    } else {
      await ensurePeriodicAlarm();
      // YETISME SUPURMESI: anahtar kapaliyken sekme kapanislari alarm kurmaz, yani anahtar geri acildiginda biriken veriyi bekleyen hicbir sey yok (olculdu: 120 sn sonra hala duruyordu).
      await resetSweepThrottle();
      await sweepOrphanDomains({ force: true });
    }
    await syncContentScriptRegistration();
    scheduleBadgeRefresh();
    const applied = await syncSettings();
    return { ...applied, enabled: active, pausedUntil: null, saved: true };
  } catch (error) {
    return { success: false, saved: true, applied: false, enabled: active, error: String(error?.message || error) };
  }
}

export const handlers = {
  async [Action.UPDATE_SETTINGS](message) {
    const patch = Object.fromEntries(Object.entries(message.settings || {}).filter(([key]) =>
      Object.hasOwn(DEFAULT_SETTINGS, key) && !['rules', 'stats', 'schemaVersion', 'hardening', 'onboardingPending'].includes(key)));
    const result = await updateSettings(patch);
    return { success: result.ok, error: result.error };
  },
  async [Action.RESET_SETTINGS]() {
    await resetOnlySettings();
    await chrome.alarms?.clear(ALARM_RESUME_PAUSE);
    return { success: true };
  },
  async [Action.FACTORY_RESET]() {
    return serializePurge(async () => {
      const previous = await getSettings();
      let phase = 'prepare';
      let destructive = false;
      const recoveryErrors = [];
      const recover = async (component, task) => {
        try { await task(); } catch (error) {
          recoveryErrors.push({ component, error: String(error?.message || error) });
        }
      };
      try {
      const stopped = await updateSettings({ enabled: false, developerLogging: false });
      if (!stopped.ok) return { success: false, error: stopped.error };
      await syncContentScriptRegistration({ strict: true });
      await drainSessionWrites();
      await drainRetryWrites();
      phase = 'logs';
      if (!await clearLogs()) throw new Error('LOG_RESET_FAILED');
      phase = 'history';
      await clearStatsHistory();
      destructive = true;
      phase = 'alarms';
      await chrome.alarms.clearAll();
      phase = 'settings';
      await resetToFactoryDefaults({ enabled: false });
      phase = 'session';
      await chrome.storage.session?.clear();
      phase = 'reinitialize';
      await recover('tabs', () => reconcileTabMap(isInternalUrl, { strict: true }));
      await recover('maintenance', ensureMaintenanceAlarm);
      const prepared = await syncSettings();
      recoveryErrors.push(...prepared.errors);
      if (recoveryErrors.length) throw new Error('RESET_REINITIALIZATION_FAILED');
      phase = 'activate';
      const activated = await updateSettings({ enabled: DEFAULT_SETTINGS.enabled });
      if (!activated.ok) throw new Error(activated.error || 'RESET_ACTIVATION_FAILED');
      const applied = await syncSettings();
      recoveryErrors.push(...applied.errors);
      if (recoveryErrors.length) throw new Error('RESET_REINITIALIZATION_FAILED');
      return { success: true };
      } catch (error) {
        let restored = false;
        if (!destructive) {
          await recover('preferences', async () => {
            const rollback = await updateSettings({ enabled: previous.enabled, developerLogging: previous.developerLogging });
            restored = rollback.ok;
            if (!restored) throw new Error(rollback.error || 'RESET_ROLLBACK_FAILED');
          });
          if (restored) {
            // Tercihi geri yuklemek yetmez: kayitlar ve alarmlar da eslenir.
            await recover('scripts', () => syncContentScriptRegistration({ strict: true }));
            await recover('alarms', ensurePeriodicAlarm);
          }
        } else {
          // Kismi sifirlamada kuralsiz/etkin bir motor birakma. Hata durumunu
          // koru; kullanici sonuc ekranindan tekrar deneyebilir.
          await recover('disable', async () => {
            const disabled = await updateSettings({ enabled: false });
            if (!disabled.ok) throw new Error(disabled.error || 'RESET_DISABLE_FAILED');
          });
          await recover('scripts', () => syncContentScriptRegistration({ strict: true }));
          await recover('alarms', ensurePeriodicAlarm);
        }
        const current = await getSettings().catch(() => null);
        return { success: false, error: String(error?.message || error), phase,
          partial: phase !== 'prepare', preferencesRestored: restored,
          recoveryErrors,
          enabled: current?.enabled ?? null, developerLogging: current?.developerLogging ?? null };
      }
    });
  },
  async [Action.RESET_STATS]() {
    await resetStats();
    return { success: true };
  },
  async [Action.GET_CONTENT_SETTINGS](_message, sender) {
    const settings = await getSettings();
    return { stripTrackingParams: sender?.tab?.incognito !== true && settings.enabled && settings.stripTrackingParams !== false };
  },
  async [Action.GET_ACTIVE_TAB_INFO]() {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });

    // enabled ve cleanDelay SEKMEYE degil GENEL ayarlara ait; erken donuslerde de gonderilmeli.
    const genel = async () => {
      const settings = await getSettings();
      return {
        enabled: settings.enabled !== false,
        pausedUntil: settings.pausedUntil || null,
        cleanDelay: clampCleanDelay(settings.cleanDelay)
      };
    };

    if (tab?.incognito === true) {
      // Gizli pencerede normal profilin verisini gostermek ve uzerinde islem yaptirmak yanlis olur.
      return { success: true, isIncognito: true, url: '', ...await genel() };
    }
    const tabUrl = tab?.url || tab?.pendingUrl || '';
    if (!tabUrl || isInternalUrl(tabUrl)) {
      return { success: true, isInternal: true, url: tabUrl, ...await genel() };
    }

    const host = extractHostname(tabUrl);
    const clean = normalizeDomain(host);
    const root = getRootDomain(clean);

    // 3. taraf sayimi KOK kapsamiyla yapilir. Gozlemci ebeveyni tam hostname
    // olarak bildiriyor (`www.site.com`), sayfa ise `site.com`'da da olabilir;
    // kok kapsami ikisini de yakalar. Sekme url'siyle kapsam kurmak alt alan
    // adinda `base`i `www.site.com` yapar ve `site.com` ebeveyni kacardi.
    const parentScope = createDomainScope(root || clean);

    const cleanupScope = createDomainScope(tabUrl);
    const [metrics, settings, hostAccess, thirdPartyCount, cleanupAccess, loginSuggestion] = await Promise.all([
      getTraceMetrics(tabUrl),
      getSettings(),
      hasHostAccess(tabUrl),
      parentScope ? countThirdPartyUnder(parentScope.matches) : 0,
      cleanupScope ? hasCleanupScopeAccess(cleanupScope) : false,
      hasLoginSuggestion(clean)
    ]);
    const status = matchDomainRule(tabUrl, settings.rules);
    const loginDetected = Boolean(
      loginSuggestion
      && settings.enabled !== false
      && settings.detectLoginPrompt !== false
      && status.type === RuleType.DEFAULT
    );

    return {
      success: true,
      isInternal: false,
      domain: clean,
      rawHost: host,
      url: tabUrl,
      title: tab.title || '',
      isSubdomain: Boolean(clean && root && clean !== root),
      rootDomain: root,
      ruleType: status.type,
      rule: status.rule,
      matchedDomain: status.matchedDomain,
      cookieCount: metrics.cookieCount,
      historyCount: metrics.historyCount,
      downloadCount: metrics.downloadCount,
      // totalTraces'e KATILMAZ: o deger rozeti besliyor ve rozet "ayrilinca
      // silinecek iz" demek. 3. taraf verisi site temizliginde silinmiyor
      // (periyodik supurme aliyor), dolayisiyla oraya sayilmasi yanlis vaat olurdu.
      thirdPartyCount,
      totalTraces: metrics.total,
      enabled: settings.enabled !== false,
      pausedUntil: settings.pausedUntil || null,
      cleanDelay: clampCleanDelay(settings.cleanDelay),
      hasHostAccess: hostAccess,
      hasCleanupAccess: cleanupAccess,
      loginDetected,
      requiredOrigins: cleanupScope ? cleanupScopeOrigins(cleanupScope) : [],
      lastCleanup: await getCleanupResult(clean)
    };
  },

  async [Action.GET_DOMAIN_COOKIES](message) {
    return describeDomainCookies(message.domain);
  },

  async [Action.GET_ALL_STORED_DOMAINS]() {
    const { domains, truncated } = await collectStoredDomains();
    // `domains` SU ANDA veri barindiranlari anlatir.
    const [thirdPartySeen, visitedRoots, statsHistory] = await Promise.all([
      getThirdPartySeen(), getVisitedRoots(), getStatsHistory()
    ]);
    return { success: true, domains, truncated, thirdPartySeen, visitedRoots, statsHistory };
  },

  async [Action.CLEAR_STATS_HISTORY](message) {
    const kind = message?.kind === 'thirdParty' || message?.kind === 'sites' ? message.kind : null;
    await clearStatsHistory(kind);
    return { success: true };
  },

  /**
   * Istatistik sekmesindeki IKI LISTEYI besleyen her seyi siler.
   *
   * Neden ayri bir eylem: "Istatistikleri sifirla" YALNIZCA sayaclari
   * (`stats`) sifirliyor ve listeler ondan beslenmiyor - liste, temizlik
   * OZETI gunluklerinden ve karsilasma haritalarindan turetiliyor
   * (bkz. options/tabs/insights.js). Kullanici bunu bildirdi: sayaclar
   * sifirlaniyor, "En cok temizlenen siteler" duruyordu.
   *
   * Gunluklerin TAMAMI silinmez: yalnizca temizlik ozetleri. Gunlukler ayni
   * zamanda tek teshis aracimiz ("butceye takildi -> devam alarmi" zinciri
   * orada goruluyor) ve listeleri temizlemek onu goturmemeli.
   */
  async [Action.CLEAR_INSIGHT_LISTS]() {
    const names = ['cleanupSummaries', 'statsHistory', 'thirdPartySeen', 'visitedRoots'];
    const results = await Promise.allSettled([
      clearCleanupSummaries(),   // oturum: temizlik ozeti gunlukleri
      clearStatsHistory(),       // disk: kalici 3. taraf + site listeleri
      clearThirdPartySeen(),     // oturum: karsilasma sayimi
      clearVisitedRoots()        // oturum: ziyaret edilen kokler
    ]);
    const failed = names.filter((_, index) => results[index].status === 'rejected' || results[index].value === false);
    if (failed.length) return { success: false, error: 'LIST_CLEAR_INCOMPLETE', failed };
    await logInfo(LogCategory.SYSTEM, 'Istatistik listeleri temizlendi');
    return { success: true };
  },

  async [Action.GET_DIAGNOSTICS]() {
    await flushStatsHistory();
    const [settings, stats, alarms, hardening, thirdParty, tabMap, removalPolicy, storageEstimates, statsHistoryWriteFailure] = await Promise.all([
      getSettings(), getStats(), chrome.alarms.getAll(), readHardeningState(),
      getThirdPartyMap(), getTabMap(), getRemovalPolicy(), getStorageEstimates(), getStatsHistoryFailure()
    ]);

    // Oturum bellegi kotasi sinirlidir; sekme haritasi + 3. taraf haritasi + teshis loglari hep orada.
    let sessionBytes = null;
    try {
      if (typeof chrome.storage.session?.getBytesInUse === 'function') {
        sessionBytes = await chrome.storage.session.getBytesInUse(null);
      }
    } catch {
      sessionBytes = null;
    }

    // Kota sabit gomulmez.
    const rawQuota = chrome.storage.session?.QUOTA_BYTES;
    const sessionQuota = Number.isFinite(rawQuota) && rawQuota > 0 ? rawQuota : null;

    return {
      success: true,
      version: chrome.runtime.getManifest().version,
      settings: { ...settings, rules: undefined, stats: undefined },
      ruleCount: Object.keys(settings.rules).length,
      stats,
      alarms: alarms.map(a => ({ name: a.name, scheduledTime: a.scheduledTime, periodInMinutes: a.periodInMinutes })),
      hardening,
      thirdPartyCount: Object.keys(thirdParty).length,
      trackedTabs: Object.keys(tabMap).length,
      storageEstimateCount: Object.keys(storageEstimates).length,
      sessionBytes,
      sessionQuota,
      statsHistoryWriteFailure,
      // null = okunamadi/API yok. false = politika engelliyor.
      historyRemovalPermitted: removalPolicy ? removalPolicy.history : null,
      downloadsRemovalPermitted: removalPolicy ? removalPolicy.downloads : null
    };
  },

  async [Action.SET_RULE](message) {
    const { domain, type, options = {} } = message;
    const rule = await setDomainRule(domain, type, options);
    if (!rule) return { success: false, error: 'INVALID_DOMAIN' };

    await cancelScheduledPurge(rule.domain);
    await clearLoginSuggestion(rule.domain);
    scheduleBadgeRefresh();
    await logInfo(LogCategory.RULE, `Kural kaydedildi: ${rule.type}`, { rule }, rule.domain);
    return { success: true, rule };
  },

  async [Action.DISMISS_LOGIN_SUGGESTION](message) {
    await dismissLoginSuggestion(message?.domain);
    return { success: true };
  },

  async [Action.DELETE_RULE](message) {
    const deleted = await deleteDomainRule(message.domain, message.expectedRule);
    scheduleBadgeRefresh();
    if (deleted) {
      await logInfo(LogCategory.RULE, 'Kural silindi', null, normalizeDomain(message.domain));
      // Kural kalkti: site artik korumali degil, temizligi planla.
      if (message.purgeAfter !== false) {
        await scheduleDomainPurge(message.domain, { reason: 'rule-removed' });
      }
    }
    return { success: deleted };
  },

  async [Action.SET_RULE_SCOPE](message) {
    const host = normalizeDomain(message.domain);
    const rule = await setRuleScope(host, message.subdomains);
    if (!rule) return { success: false, error: 'RULE_NOT_FOUND' };
    scheduleBadgeRefresh();
    return { success: true, rule };
  },

  async [Action.IMPORT_RULES](message) {
    const incoming = Array.isArray(message.rules) ? message.rules : [];
    const normalized = {};
    let imported = 0;
    let rejected = 0;

    for (const candidate of incoming) {
      if (!candidate || typeof candidate !== 'object') { rejected++; continue; }
      const rule = normalizeRule(candidate.domain, candidate.type, candidate);
      if (!rule) { rejected++; continue; }
      // Ice aktarimda suresi dolmus gecici izin KALICI beyaz listeye cevrilir: sure bu profilde hic yasamadi, kaydi dusurmek listeyi eksiltmek olur. (runMigrations tersini yapar - orada sure gercekten doldu.) Yon veri SAKLAMA yonunde; service-worker.test.js kilitliyor.
      if (rule.type === RuleType.TEMP && (!rule.expiresAt || rule.expiresAt <= Date.now())) {
        rule.type = RuleType.WHITE;
        rule.expiresAt = null;
        rule.durationMinutes = null;
      }
      normalized[rule.domain] = rule;
      imported++;
    }

    const incomingSettings = message.settings && typeof message.settings === 'object' && !Array.isArray(message.settings)
      ? message.settings : null;
    const mode = message.mode === 'replace' ? 'replace' : 'merge';

    if (imported === 0 && !incomingSettings) {
      return { success: false, imported: 0, rejected, settingsImported: false };
    }

    if (imported > 0 || mode === 'replace') {
      const existingAlarms = mode === 'replace' && chrome.alarms
        ? (await chrome.alarms.getAll()).filter(a => a.name.startsWith(SNOOZE_ALARM_PREFIX))
        : [];
      await Promise.all(existingAlarms.map(a => chrome.alarms.clear(a.name)));
      await mutateRules(rules => (mode === 'replace' ? normalized : { ...rules, ...normalized }));
      for (const rule of Object.values(normalized)) {
        await reconcileRuleAlarm(rule.domain);
      }
    }

    let settingsImported = false;
    if (incomingSettings) {
      const patch = Object.fromEntries(Object.entries(incomingSettings).filter(([key]) =>
        Object.hasOwn(DEFAULT_SETTINGS, key) && !['rules', 'stats', 'schemaVersion', 'hardening'].includes(key)));
      if (Object.keys(patch).length > 0) {
        if (patch.enabled === true && !('pausedUntil' in patch)) patch.pausedUntil = null;
        if (patch.contextMenuEnabled === true && !await hasPermission(CONTEXT_MENUS_PERMISSION)) {
          patch.contextMenuEnabled = false;
        }
        const res = await updateSettings(patch);
        if (res.ok) {
          settingsImported = true;
          if (patch.enabled === false) {
            await cancelAllScheduledPurges();
            if (patch.pausedUntil && patch.pausedUntil > Date.now()) {
              await chrome.alarms?.create?.(ALARM_RESUME_PAUSE, { when: patch.pausedUntil });
            } else {
              await chrome.alarms.clear(ALARM_RESUME_PAUSE);
            }
          } else if (patch.enabled === true) {
            await chrome.alarms.clear(ALARM_RESUME_PAUSE);
          }
        }
      }
      if (incomingSettings.hardening && typeof incomingSettings.hardening === 'object') {
        await patchHardening(incomingSettings.hardening);
        settingsImported = true;
      }
      if (settingsImported) await syncSettings();
    }

    if (imported === 0 && !settingsImported) {
      return { success: false, imported: 0, rejected, settingsImported: false };
    }

    scheduleBadgeRefresh();
    await logSuccess(LogCategory.RULE, `${imported} kural ice aktarildi`, { imported, rejected, settingsImported, mode });
    return { success: true, imported, rejected, settingsImported };
  },

  async [Action.DELETE_SINGLE_COOKIE](message) {
    const cookie = message?.cookie;
    if (!cookie?.domain || cookie?.name === undefined || cookie?.name === null) {
      return { success: false, error: 'INVALID_COOKIE' };
    }
    const res = await serializePurge(() => removeCookie(cookie));
    if (!res?.removed) {
      return { success: false, error: res?.failure?.reason || 'COOKIE_DELETE_FAILED' };
    }
    const deletedCount = res.count || 1;
    await incrementStats({ cookies: deletedCount, bytes: res.bytes || 0 });
    await logSuccess(LogCategory.COOKIE, `Tekil cerez silindi: ${cookie.name}`, { bytes: res.bytes || 0, count: deletedCount }, normalizeDomain(cookie.domain));
    scheduleBadgeRefresh();
    return { success: true, bytes: res.bytes || 0 };
  },

  async [Action.RESET_RULES]() {
    // Kurallar giderken alarmlarini da toparla.
    const alarms = await chrome.alarms.getAll();
    await Promise.all(
      alarms.filter(a => a.name.startsWith(SNOOZE_ALARM_PREFIX)).map(a => chrome.alarms.clear(a.name))
    );
    await resetOnlyRules();
    scheduleBadgeRefresh();
    return { success: true };
  },

  async [Action.PURGE_DOMAIN](message) {
    const outcome = await purgeSiteNow(message.domain);
    if (!outcome.ok && outcome.reason === 'INVALID_DOMAIN') {
      return { success: false, error: 'INVALID_DOMAIN' };
    }
    if (!outcome.ok && outcome.reason === 'NO_HOST_ACCESS') {
      // Hicbir sey silinmedi; arayuz bunu "temizlendi" diye gostermemeli.
      return { success: false, error: 'NO_HOST_ACCESS', domain: outcome.domain, ...outcome.result };
    }
    if (!outcome.ok) {
      return {
        success: false,
        protected: true,
        ruleType: outcome.match.type,
        error: 'PROTECTED_BY_RULE',
        matchedDomain: outcome.match.matchedDomain
      };
    }
    return { success: !outcome.result.failed, error: outcome.result.failed ? 'CLEANUP_INCOMPLETE' : undefined, ...outcome.result };
  },

  async [Action.PURGE_DOMAIN_HISTORY_ONLY](message) {
    const scope = createDomainScope(message.domain);
    if (!scope) return { success: false, error: 'INVALID_DOMAIN' };

    // Beyaz listedeki bir sitenin gecmisini elle silmek istiyoruz.
    const result = await purgeHistoryNow(message.domain);
    return { success: !result.failed, ...result };
  },

  async [Action.PURGE_SELECTED_DOMAINS](message) {
    const domains = Array.isArray(message.domains) ? message.domains : [];
    if (domains.length === 0) return { success: false, error: 'NO_DOMAINS' };

    const summary = await purgeDomains(domains);
    // Yarim kalan isde budama YAPILMAZ: kayit, o alan adinda hala veri bulunabilecegine dair tek sinyal.
    for (const outcome of summary.outcomes) {
      await reportCleanup(summary, async () => { await scheduleRetry(jobName(outcome.target), outcome); });
    }
    if ((summary.purgedDomains || []).length > 0) {
      // ISTENEN degil GERCEKLESEN listeye gore budanir: korumali veya yarim kalan sitenin kaydi durmali.
      await reportCleanup(summary, () => pruneThirdParty(host => (summary.purgedDomains || []).some(domain => {
        const scope = createDomainScope(domain);
        return scope ? scope.matches(host) : false;
      })));
    }
    if (isIncompleteResult(summary)) {
      // DEVAM YALNIZCA SECILEN SITELER ICIN kurulur.
      await logWarn(
        LogCategory.PURGE,
        `Secili site temizligi tamamlanamadi; devam gerektiren hedefler ayri degerlendirildi`,
        { remaining: summary.remaining, domains: summary.outcomes.map(outcome => outcome.target) }
      );
    }
    scheduleBadgeRefresh();
    return { success: !summary.failed, error: summary.failed ? 'CLEANUP_INCOMPLETE' : undefined, ...summary };
  },

  async [Action.PURGE_ALL_NON_WHITELIST]() {
    const result = await purgeAllNonWhitelisted();
    // remaining > 0 ise devam alarmi kurar ve haritayi KORUR (bkz. scheduler).
    await settleBulkPurge(result, { manual: true });
    await reportCleanup(result, resetSweepThrottle);
    scheduleBadgeRefresh();

    const settings = await getSettings();
    if (result.complete && settings.notifyOnClean && (result.cookies > 0 || result.history > 0)) {
      await notify({
        titleKey: 'serviceWorker.periodicCleanTitle',
        messageKey: 'serviceWorker.periodicCleanMsg',
        params: { cookies: result.cookies, history: result.history },
        tag: 'purge-all'
      });
    }
    return { success: !result.failed && !result.limitedAccess, error: result.failed || result.limitedAccess ? 'CLEANUP_INCOMPLETE' : undefined, ...result };
  },

  async [Action.SET_AUTOMATIC_CLEANING_ENABLED](message) {
    return setAutomaticCleaningEnabled(message?.enabled !== false);
  },

  async [Action.PAUSE_CLEANING](message) {
    const minutes = Number(message?.minutes);
    if (!Number.isFinite(minutes) || minutes <= 0) {
      return { success: false, error: 'INVALID_DURATION' };
    }
    const pausedUntil = Date.now() + Math.round(minutes * 60_000);
    const written = await updateSettings({ enabled: false, pausedUntil });
    if (!written?.ok) {
      return { success: false, error: written?.error || 'STORAGE_WRITE_FAILED' };
    }
    await cancelAllScheduledPurges();
    await chrome.alarms?.clear(ALARM_PERIODIC_SWEEP);
    await chrome.alarms?.create(ALARM_RESUME_PAUSE, { when: pausedUntil });
    await syncContentScriptRegistration();
    await syncTrackingParamRules();
    await syncContextMenus();
    scheduleBadgeRefresh();
    await logInfo(LogCategory.SYSTEM, `Otomatik temizlik ${minutes} dk duraklatildi`, { pausedUntil });
    return { success: true, enabled: false, pausedUntil };
  },

  async [Action.GET_PENDING_PURGES]() {
    if (!chrome.alarms?.getAll) return { success: true, items: [] };
    const alarms = await chrome.alarms.getAll();
    const items = [];
    for (const alarm of alarms) {
      if (alarm.name.startsWith(ALARM_PURGE_PREFIX)) {
        items.push({
          domain: alarm.name.slice(ALARM_PURGE_PREFIX.length),
          kind: 'purge',
          scheduledTime: alarm.scheduledTime || Date.now()
        });
      } else if (alarm.name.startsWith(ALARM_WHITELIST_PREFIX)) {
        items.push({
          domain: alarm.name.slice(ALARM_WHITELIST_PREFIX.length),
          kind: 'whitelist',
          scheduledTime: alarm.scheduledTime || Date.now()
        });
      }
    }
    items.sort((a, b) => a.scheduledTime - b.scheduledTime);
    return { success: true, items };
  },

  async [Action.RUN_PENDING_PURGE_NOW](message) {
    const domain = normalizeDomain(message?.domain);
    if (!domain) return { success: false, error: 'INVALID_DOMAIN' };
    await cancelScheduledPurge(domain);
    const result = message?.kind === 'whitelist'
      ? await runWhitelistExceptionCleanup(domain)
      : await runScheduledPurge(domain);
    scheduleBadgeRefresh();
    return {
      success: Boolean(result && !result.failed && !result.noHostAccess && !result.deferred && !result.protected),
      domain,
      result
    };
  },

  async [Action.CANCEL_PENDING_PURGE](message) {
    const domain = normalizeDomain(message?.domain);
    if (!domain) return { success: false, error: 'INVALID_DOMAIN' };
    await cancelScheduledPurge(domain);
    await logInfo(LogCategory.ALARM, 'Bekleyen temizlik iptal edildi', null, domain);
    return { success: true, domain };
  },

  async [Action.SETTINGS_CHANGED]() {
    const result = await syncSettings();
    scheduleBadgeRefresh();
    return result;
  },

  async [Action.GET_LOGS](message) {
    return { success: true, logs: await getLogs(message.limit || 500) };
  },

  async [Action.CLEAR_LOGS]() {
    return { success: await clearLogs() };
  },

  async [Action.EXPORT_LOGS](message) {
    const logs = await getLogs();
    if (message.format === 'json') {
      return { success: true, format: 'json', content: formatLogsAsJSON(logs), count: logs.length };
    }
    await initI18n();
    return {
      success: true,
      format: 'text',
      content: formatLogsAsText(logs, { title: t('options.logsExportTitle'), locale: message.locale || 'tr-TR' }),
      count: logs.length
    };
  },

  async [Action.APPLY_HARDENING](message) {
    // OKUMA ile YAZMA ayrilir. `hardening` gelmediyse bu bir DURUM SORGUSUDUR
    // ve tarayici ayarina DOKUNULMAZ. Onceden bu yolda da applyHardening()
    // kosuyordu: Ayarlar sekmesini acmak chrome.privacy uzerinde set()/clear()
    // isletiyordu, yani okuma yolunun yan etkisi vardi. Sertlestirmeyi yeniden
    // dayatan yollar zaten ayrica var (SETTINGS_CHANGED ve onInstalled).
    if (!message.hardening && !message.hardeningPatch) {
      return { success: true, outcome: null, state: await readHardeningState() };
    }
    try {
      // Eski tam-ayar mesajlari desteklenir; UI yalniz hardeningPatch kullanir.
      await patchHardening(message.hardeningPatch || { ...DEFAULT_SETTINGS.hardening, ...message.hardening });
    } catch (error) { return { success: false, saved: false, error: error.message || 'STORAGE_WRITE_FAILED' }; }
    let requested;
    const outcome = await applyHardening(async () => {
      requested = (await getSettings()).hardening;
      return requested;
    });
    const state = await readHardeningState();
    const applied = hardeningApplied(outcome, requested);
    return { success: applied, saved: true, applied, outcome, state };
  },


  async [Action.REPORT_STORAGE_ESTIMATE](message, sender) {
    const settings = await getSettings();
    if (!settings.enabled || !settings.trackThirdParty) return { success: false };

    // Guvenilir kaynak: host gonderenin gercek sekme URL'sinden alinir.
    let host;
    try {
      const parsed = new URL(sender?.url || sender?.tab?.url);
      if (!['http:', 'https:'].includes(parsed.protocol) || parsed.origin === 'null') return { success: false };
      host = parsed.origin;
    } catch { return { success: false }; }
    if (!host) return { success: false };
    if (sender?.tab?.incognito === true) return { success: false };

    const written = await recordStorageEstimate(host, Number(message.usage));
    return { success: written === true };
  },

  async [Action.REPORT_THIRD_PARTY](message, sender) {
    const settings = await getSettings();
    if (!settings.enabled || !settings.trackThirdParty) return { success: false, stop: true };

    // GIZLI PENCERE: gizli sekmelerde 3. taraf izi normal profille karistirilmaz, gozlem durdurulur.
    if (sender?.tab?.incognito === true) return { success: false, stop: true };

    // Guvenilir kaynak: parent, gonderen sekmenin gercek URL'sinden alinir.
    const parentRoot = getRootDomain(sender?.tab?.url || message.parent || '');
    if (!parentRoot) return { success: false };

    const hosts = Array.isArray(message.hosts) ? message.hosts : [];
    const thirdPartyRoots = [...new Set(
      hosts.map(host => getRootDomain(host)).filter(root => root && root !== parentRoot)
    )];

    if (thirdPartyRoots.length && await recordThirdParty(parentRoot, thirdPartyRoots) !== true) {
      return { success: false, recorded: 0, error: 'SESSION_WRITE_FAILED' };
    }
    return { success: true, recorded: thirdPartyRoots.length };
  }
};

// Yalnizca giris noktalarinda kilit: ic fonksiyonlar tekrar kilit almaz.
for (const [action, handler] of Object.entries(handlers)) {
  handlers[action] = (...args) => action === Action.FACTORY_RESET
    ? runExclusive(() => handler(...args))
    : runOperation(() => handler(...args));
}
