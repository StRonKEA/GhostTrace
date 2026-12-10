// GhostTrace - Arka Plan Service Worker (MV3) - GIRIS NOKTASI

import { createDomainScope, extractHostname, getRootDomain, hostFromCookieDomain, isInternalUrl, normalizeDomain, stripTrackingParamsDetailed } from './lib/domain.js';
import { isLikelySessionCookie } from './lib/cookies.js';
import {
  deleteDomainRule, expireDomainRule, reconcileRuleAlarm, hostFromSnoozeAlarm, matchDomainRule, pruneExpiredRules, RuleType, setDomainRule, SNOOZE_ALARM_PREFIX
} from './lib/rules.js';
import { purgeAllNonWhitelisted } from './lib/purge/index.js';
import { getRules, getSettings, incrementStats, pruneStatsHistory } from './lib/storage.js';
import { notify } from './lib/notify.js';
import { flushLogs, LogCategory, logError, logInfo, logWarn } from './lib/logger.js';
import { recordLoginSuggestion, removeTab, setTabUrl } from './lib/session-state.js';
import { watchHardeningChanges } from './lib/privacy.js';
import {
  ALARM_MAINTENANCE, ALARM_RESUME_PAUSE,
  ALARM_SWEEP_RETRY, ALARM_PERIODIC_SWEEP, ALARM_PURGE_PREFIX, ALARM_WHITELIST_PREFIX,
  MENU_PURGE, MENU_CLOSE_AND_PURGE, MENU_WHITELIST, BULK_CONTINUE_ALARM
} from './lib/sw/constants.js';
import { isManagedTab, managedTabUrls } from './lib/sw/tabs.js';
import { handlers, setAutomaticCleaningEnabled } from './lib/sw/handlers.js';
import { lightBootstrap, sessionBootstrap } from './lib/sw/bootstrap.js';
import { runSweepRetry, sweepOrphanDomains } from './lib/sw/sweep.js';
import {
  cancelScheduledPurge, purgeSiteNow, purgeHistoryNow, runScheduledPurge, runWhitelistExceptionCleanup, scheduleDomainPurge, settleBulkPurge
} from './lib/sw/scheduler.js';
import { refreshContextMenuLabels, syncContextMenus } from './lib/sw/context-menu.js';
import { syncContentScriptRegistration } from './lib/sw/observer.js';
import { syncTrackingParamRules } from './lib/sw/dnr.js';
import { ensurePeriodicAlarm } from './lib/sw/alarms.js';
import { scheduleBadgeRefresh, updateBadgeForTab } from './lib/sw/badge.js';
import { parseJob, scheduleRetry } from './lib/sw/jobs.js';
import { Action } from './lib/messaging.js';
import { runOperation } from './lib/lifecycle.js';
import { serializePurge } from './lib/purge/work.js';
import { createPurgeContext, guardPurgeContext } from './lib/purge/context.js';

function listen(event, callback) {
  event?.addListener((...args) => runOperation(() => callback(...args)).catch(err => console.warn('[GhostTrace] Olay hatasi:', err)));
}


// Olay dinleyicileri

/** Kullanici istegiyle tek siteyi temizler ve SONUCU BILDIRIR. */
async function purgeActiveSite(url, tag) {
  const outcome = await purgeSiteNow(url);
  if (!outcome.ok) {
    if (outcome.reason === 'PROTECTED') {
      await notify({
        titleKey: 'serviceWorker.protectedTitle',
        messageKey: 'serviceWorker.protectedMsg',
        params: { domain: outcome.domain },
        tag
      });
    }
    if (outcome.reason === 'NO_HOST_ACCESS') {
      // Sessiz kalmak, kullanicinin temizlendigini SANMASI demek.
      await notify({
        titleKey: 'serviceWorker.noAccessTitle',
        messageKey: 'serviceWorker.noAccessMsg',
        params: { domain: outcome.domain },
        tag
      });
    }
    return;
  }
  if (outcome.result.complete === false) {
    await notify({ titleKey: 'serviceWorker.noAccessTitle', messageKey: 'options.toastPurgeError', tag });
    return;
  }
  await notify({
    titleKey: 'serviceWorker.siteCleanedTitle',
    messageKey: 'serviceWorker.siteCleanedMsg',
    params: {
      domain: outcome.domain,
      cookies: outcome.result.cookies,
      history: outcome.result.history
    },
    tag
  });
}

async function closeAndPurgeTab(tab, tag) {
  if (!tab || !isManagedTab(tab)) return;
  const tabUrl = managedTabUrls(tab)[0];
  const host = extractHostname(tabUrl);
  if (tab.id !== undefined) {
    await removeTab(tab.id);
    try {
      await chrome.tabs.remove(tab.id);
    } catch {
      // Sekme zaten kapanmis olabilir.
    }
  }
  if (host) await cancelScheduledPurge(host);
  await purgeActiveSite(tabUrl, tag);
}

const CONTENT_ACTIONS = new Set([
  Action.GET_CONTENT_SETTINGS,
  Action.REPORT_THIRD_PARTY,
  Action.REPORT_STORAGE_ESTIMATE
]);

function isTrustedExtensionSender(sender) {
  return sender?.id === chrome.runtime.id
    && typeof sender?.url === 'string'
    && sender.url.startsWith(chrome.runtime.getURL(''));
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (sender?.id !== chrome.runtime.id) {
    sendResponse({ success: false, error: 'UNAUTHORIZED_SENDER' });
    return false;
  }

  const handler = Object.hasOwn(handlers, message?.action) ? handlers[message.action] : null;
  if (!handler) {
    sendResponse({ success: false, error: 'UNKNOWN_ACTION' });
    return false;
  }

  if (!CONTENT_ACTIONS.has(message.action) && !isTrustedExtensionSender(sender)) {
    sendResponse({ success: false, error: 'UNAUTHORIZED_SENDER' });
    return false;
  }

  handler(message, sender)
    .then(result => sendResponse(result ?? { success: true }))
    .catch(err => {
      const errorText = String(err?.message || err || 'HANDLER_ERROR');
      console.error(`[GhostTrace] ${message.action} hatasi:`, err);
      sendResponse({ success: false, error: errorText });
      void logError(LogCategory.SYSTEM, `${message.action} basarisiz: ${errorText}`, { error: String(err) }).catch(() => {});
    });

  return true; // asenkron yanit
});


listen(chrome.tabs.onCreated, async (tab) => {
  // Gizli sekmeler haritaya HIC girmez.
  if (tab?.id !== undefined && isManagedTab(tab)) {
    await setTabUrl(tab.id, managedTabUrls(tab)[0]);
  }
});

listen(chrome.tabs.onUpdated, async (tabId, changeInfo, tab) => {
  if (tab?.incognito === true) return;
  const rawUrl = changeInfo.url || tab?.url || tab?.pendingUrl;

  if (changeInfo.url && rawUrl) {
    const internal = isInternalUrl(rawUrl);
    const settings = await getSettings();
    let effectiveUrl = rawUrl;

    if (!internal && settings.enabled && settings.stripTrackingParams !== false) {
      const stripped = stripTrackingParamsDetailed(rawUrl);
      if (stripped.removed > 0) {
        effectiveUrl = stripped.url;
        await incrementStats({ trackingParams: stripped.removed });
        if (settings.cleanHistory !== false && chrome.history?.deleteUrl) {
          try {
            await serializePurge(async () => {
              const ctx = await guardPurgeContext(await createPurgeContext(), { automatic: true });
              if (!ctx.settings.cleanHistory || ctx.isHistoryProtected(rawUrl)) return;
              await ctx.checkpoint();
              await chrome.history.deleteUrl({ url: rawUrl });
            });
          } catch (err) {
            await logWarn(LogCategory.HISTORY, `Takip parametresi gecmis silme uyarisi: ${err.message}`);
          }
        }
      }
    }

    // Dahili adrese gecis de onceki siteden ayrilmadir; dahili adresi izlemeyiz.
    const previousUrl = internal ? await removeTab(tabId) : await setTabUrl(tabId, effectiveUrl);
    const previousHost = extractHostname(previousUrl);
    const newHost = extractHostname(effectiveUrl);

    if (newHost) await cancelScheduledPurge(newHost);

    // Ayni siteye ait olmayan bir adrese gecildiyse eskisini temizligi planla.
    if (previousHost && previousHost !== newHost) {
      const previousScope = createDomainScope(previousHost);
      if (previousScope && !previousScope.matches(newHost)) {
        await scheduleDomainPurge(previousUrl || previousHost, { reason: 'navigated-away' });
      }
    }
  }

  if ((changeInfo.url || changeInfo.status === 'complete') && tab?.active) {
    scheduleBadgeRefresh();
    await refreshContextMenuLabels(tab);
  }
});

listen(chrome.tabs.onActivated, async (activeInfo) => {
  try {
    const tab = await chrome.tabs.get(activeInfo.tabId);
    if (isManagedTab(tab)) await setTabUrl(tab.id, managedTabUrls(tab)[0]);
    await updateBadgeForTab(tab);
    await refreshContextMenuLabels(tab);
  } catch {
    // Sekme aninda kapanmis olabilir
  }
});

listen(chrome.tabs.onRemoved, async (tabId) => {
  const closedUrl = await removeTab(tabId);

  // URL bilinmiyorsa dururuz: ya gizli sekme (devam etmek normal profildeki veriyi silerdi) ya da harita kaybolmus (bunu bootstrap ve supurme toparlar).
  if (!closedUrl || isInternalUrl(closedUrl)) return;

  const host = extractHostname(closedUrl);
  if (!host) return;

  const scope = createDomainScope(host);
  await logInfo(LogCategory.TAB, 'Sekme kapatildi', { tabId }, scope?.base || host);

  // 3. taraf kayitlari BURADA budanmaz: sekmeyi kapatmak o CDN'in verisini silmez.
  await scheduleDomainPurge(closedUrl, { excludeTabId: tabId, reason: 'tab-closed' });

  // Emniyet agi; kisitlanmis oldugu icin her kapanista tam tarama yapmaz.
  await sweepOrphanDomains({ excludeTabId: tabId });
});

listen(chrome.tabs.onReplaced, async (addedTabId, removedTabId) => {
  const previousUrl = await removeTab(removedTabId);
  const previousHost = extractHostname(previousUrl);
  let newHost = '';
  try {
    const tab = await chrome.tabs.get(addedTabId);
    // isManagedTab: gizli pencere karari TEK yerde.
    if (isManagedTab(tab)) {
      const effectiveUrl = managedTabUrls(tab)[0];
      await setTabUrl(addedTabId, effectiveUrl);
      newHost = extractHostname(effectiveUrl);
      if (newHost) await cancelScheduledPurge(newHost);
    }
    if (tab?.active) {
      scheduleBadgeRefresh();
      await refreshContextMenuLabels(tab);
    }
  } catch {
    // yok sayilir
  }
  if (previousHost && previousHost !== newHost) {
    const previousScope = createDomainScope(previousHost);
    if (previousScope && (!newHost || !previousScope.matches(newHost))) {
      await scheduleDomainPurge(previousUrl || previousHost, { reason: 'navigated-away' });
    }
  }
});

listen(chrome.alarms.onAlarm, async (alarm) => {
  try {
    const job = parseJob(alarm.name);
    if (alarm.name === 'gt:startupRetry') {
      await sessionBootstrap({ retry: true });
      return;
    }
    if (job) {
      if (job.kind === 'site') await purgeSiteNow(job.target, { continuation: true });
      else if (job.kind === 'history') await purgeHistoryNow(job.target, { continuation: true });
      else {
        const result = await purgeAllNonWhitelisted();
        await settleBulkPurge(result, { manual: true });
        scheduleBadgeRefresh();
      }
      return;
    }
    if (alarm.name.startsWith(ALARM_PURGE_PREFIX)) {
      const host = alarm.name.slice(ALARM_PURGE_PREFIX.length);
      await logInfo(LogCategory.ALARM, 'Temizlik alarmi tetiklendi', null, host);
      await runScheduledPurge(host);
      return;
    }

    if (alarm.name === ALARM_SWEEP_RETRY) {
      // Kisitlanan yetim supurmesinin ikinci sansi.
      await runSweepRetry();
      return;
    }

    if (alarm.name.startsWith(ALARM_WHITELIST_PREFIX)) {
      const host = alarm.name.slice(ALARM_WHITELIST_PREFIX.length);
      await runWhitelistExceptionCleanup(host);
      return;
    }

    if (alarm.name.startsWith(SNOOZE_ALARM_PREFIX)) {
      const host = hostFromSnoozeAlarm(alarm.name);
      if (!host) return;

      // GUVENLIK KONTROLU: Alarm ateslendiginde kuralin GERCEKTEN suresi dolmus bir gecici izin oldugunu dogrula. v1.1.0'da bu kontrol yoktu; yetim kalmis bir alarm, ayni host icin sonradan eklenen BEYAZ LISTE kuralini silip sitenin tum verisini yok ediyordu.
      const rules = await getRules();
      const rule = rules[host];
      if (!rule) {
        await logInfo(LogCategory.ALARM, 'Yetim snooze alarmi yok sayildi', null, host);
        return;
      }
      if (rule.type !== RuleType.TEMP) {
        await logWarn(LogCategory.ALARM, `Snooze alarmi '${rule.type}' kuraline dokunmadi`, { ruleType: rule.type }, host);
        await reconcileRuleAlarm(host);
        return;
      }
      if (rule.expiresAt && rule.expiresAt > Date.now()) {
        // Sure uzatilmis; alarmi yeni zamana tasi.
        await reconcileRuleAlarm(host);
        return;
      }

      if (!await expireDomainRule(host)) { await reconcileRuleAlarm(host); return; }
      await logInfo(LogCategory.RULE, 'Gecici izin suresi doldu', null, host);
      await runScheduledPurge(host);
      return;
    }

    if (alarm.name === BULK_CONTINUE_ALARM) {
      // Yarim kalan toplu temizligi surdur (idempotent).
      const settings = await getSettings();
      if (!settings.enabled) return;
      const result = await purgeAllNonWhitelisted({ settings, automatic: true });
      await settleBulkPurge(result);
      scheduleBadgeRefresh();
      return;
    }

    if (alarm.name === ALARM_PERIODIC_SWEEP) {
      const settings = await getSettings();
      if (!settings.enabled || !settings.periodicCleanEnabled) return;

      const result = await purgeAllNonWhitelisted({ settings, automatic: true });

      await settleBulkPurge(result);
      scheduleBadgeRefresh();

      if (result.complete && settings.notifyOnClean && (result.cookies > 0 || result.history > 0)) {
        await notify({
          titleKey: 'serviceWorker.periodicCleanTitle',
          messageKey: 'serviceWorker.periodicCleanMsg',
          params: { cookies: result.cookies, history: result.history },
          tag: 'periodic'
        });
      }
      return;
    }

    if (alarm.name === ALARM_RESUME_PAUSE) {
      await setAutomaticCleaningEnabled(true);
      return;
    }

    if (alarm.name === ALARM_MAINTENANCE) {
      const expired = await pruneExpiredRules();
      if (expired.length) {
        // runScheduledPurge, purgeDomain DEGIL: purgeDomain acik sekme kontrolu yapmaz ve kullanicinin o an baktigi sayfanin altindan cerezi cekerdi.
        for (const host of expired) await runScheduledPurge(host);
        scheduleBadgeRefresh();
      }
      await pruneStatsHistory();
      await flushLogs();
    }
  } catch (err) {
    if (parseJob(alarm.name) || alarm.name.startsWith(ALARM_PURGE_PREFIX) || alarm.name.startsWith(ALARM_WHITELIST_PREFIX) || alarm.name === BULK_CONTINUE_ALARM) {
      await scheduleRetry(alarm.name, { failed: true });
    }
    await logError(LogCategory.ALARM, `Alarm isleme hatasi (${alarm.name}): ${err.message}`, { error: String(err) });
    console.error('[GhostTrace] Alarm hatasi:', err);
  }
});

listen(chrome.storage.onChanged, async (changes, areaName) => {
  if (areaName !== 'local') return;
  try {
    if (changes.rules || changes.showBadgeCount || changes.enabled || changes.language) {
      scheduleBadgeRefresh();
    }
    if (changes.trackThirdParty || changes.trackThirdPartyFrames || changes.stripTrackingParams || changes.sendGpcHeader || changes.enabled) {
      await syncContentScriptRegistration();
    }
    if (changes.stripTrackingParams || changes.stripThirdPartyReferer || changes.sendGpcHeader || changes.blockTrackingBeacons || changes.enabled) {
      await syncTrackingParamRules();
    }
    if (changes.contextMenuEnabled || changes.language || changes.enabled) {
      await syncContextMenus();
    }
    if (changes.rules) {
      const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (activeTab) await refreshContextMenuLabels(activeTab);
    }
    if (changes.periodicCleanEnabled || changes.periodicCleanInterval || changes.enabled) {
      await ensurePeriodicAlarm();
    }
  } catch (err) {
    await logError(LogCategory.SYSTEM, `Ayar degisimi isleme hatasi: ${err.message}`, { error: String(err) });
  }
});

listen(chrome.runtime.onStartup, async () => {
  await sessionBootstrap({ isBrowserStartup: true, prepare: async () => {
  await logInfo(LogCategory.SYSTEM, 'Tarayici baslatildi', {
    version: chrome.runtime.getManifest().version,
    pendingAlarms: (await chrome.alarms.getAll()).map(({ name, scheduledTime }) => ({ name, scheduledTime }))
  });

  // Bekleyen hedefler korunur; calisirken guncel kural ve acik sekmeler yeniden kontrol edilir.
  } });
});

// Kurulum/guncelleme sirasinda bekleyen temizlikler iptal edilmez; runScheduledPurge acik sekmeleri canli sorgular.
listen(chrome.runtime.onInstalled, async (details) => {
  await sessionBootstrap({ isBrowserStartup: false, installationReason: details.reason });
});

if (!chrome.commands?.onCommand) {
  // Optional chaining sessizce hicbir sey kaydetmez.
  void logWarn(LogCategory.SYSTEM, 'chrome.commands API yok; klavye kisayollari devre disi');
}

listen(chrome.commands?.onCommand, async (command) => {
  try {
    if (command === 'quick-purge-all') {
      const result = await purgeAllNonWhitelisted();
      await settleBulkPurge(result, { manual: true });
      scheduleBadgeRefresh();
      const noAccess = Boolean(result.limitedAccess || result.noHostAccess);
      await notify({
        titleKey: noAccess ? 'serviceWorker.noAccessTitle' : 'serviceWorker.emergencyCleanTitle',
        messageKey: result.storageDiscoveryLimited ? 'options.toastPurgeDiscoveryLimited'
          : result.complete === false ? 'options.toastPurgeError' : 'serviceWorker.emergencyCleanMsg',
        params: { cookies: result.cookies, history: result.history },
        tag: 'shortcut'
      });
      return;
    }

    if (command === 'quick-purge-current') {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (!tab || !isManagedTab(tab)) return;
      await purgeActiveSite(managedTabUrls(tab)[0], 'shortcut');
      return;
    }

    if (command === 'quick-close-and-purge') {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      await closeAndPurgeTab(tab, 'shortcut');
    }
  } catch (err) {
    await logError(LogCategory.SYSTEM, `Kisayol hatasi: ${err.message}`, { error: String(err) });
  }
});

// Gizlilik ayarlarinin DIS degisikliklerini dinle: baskasi degistirdiginde arayuz "korumali" demeye devam etmemeli.

function attachHardeningWatch() {
  return watchHardeningChanges(async (change) => {
    await logInfo(
      LogCategory.SYSTEM,
      `Gizlilik ayari disaridan degisti: ${change.key}`,
      { value: change.value, levelOfControl: change.levelOfControl, controllable: change.controllable }
    );
    scheduleBadgeRefresh();
  });
}

attachHardeningWatch();

// Sag tik menusu tiklamalari

// Izin SONRADAN verilebilir, dinleyici de o zaman baglanmali: chrome.contextMenus izin verildigi anda olusur ama bu dosyanin ust duzeyi coktan calismistir - menu gorunur, tiklama hicbir sey yapmazdi.
let menuTiklamaBagli = false;

function attachContextMenuClicks() {
  if (menuTiklamaBagli || !chrome.contextMenus?.onClicked) return;
  menuTiklamaBagli = true;
  listen(chrome.contextMenus.onClicked, onContextMenuClicked);
}

async function onContextMenuClicked(info, tab) {
  try {
    if (!isManagedTab(tab)) return;
    const scope = createDomainScope(tab.url);
    if (!scope) return;

    if (info.menuItemId === MENU_PURGE) {
      await purgeActiveSite(tab.url, 'menu');
      return;
    }

    if (info.menuItemId === MENU_CLOSE_AND_PURGE) {
      await closeAndPurgeTab(tab, 'menu');
      return;
    }

    if (info.menuItemId === MENU_WHITELIST) {
      const rules = await getRules();
      const match = matchDomainRule(scope.base, rules);
      if (match.type === RuleType.WHITE) {
        const targetHost = match.matchedDomain || scope.base;
        await deleteDomainRule(targetHost);
        await cancelScheduledPurge(targetHost);
      } else {
        await setDomainRule(scope.base, RuleType.WHITE, { subdomains: scope.isRoot });
        await cancelScheduledPurge(scope.base);
      }
      scheduleBadgeRefresh();
      await refreshContextMenuLabels(tab);
    }
  } catch (err) {
    await logError(LogCategory.SYSTEM, `Sag tik menusu hatasi: ${err.message}`, { error: String(err) });
  }
}

attachContextMenuClicks();

// Kullanici chrome://extensions'ta site erisimini daralttiginda eklenti sessizce calisamaz hale gelir; bunu loglayip rozeti guncelliyoruz.
listen(chrome.permissions?.onRemoved, async (permissions) => {
  try {
    const origins = permissions?.origins || [];
    if (origins.length > 0) {
      await logWarn(
        LogCategory.SYSTEM,
        `Site erisimi kaldirildi (${origins.length} adres); bu sitelerde temizlik yapilamaz`,
        { origins }
      );
    }
    scheduleBadgeRefresh();
  } catch (err) {
    await logError(LogCategory.SYSTEM, `Izin kaldirma hatasi: ${err.message}`, { error: String(err) });
  }
});

if (!chrome.permissions?.onAdded) {
  void logWarn(LogCategory.SYSTEM, 'chrome.permissions.onAdded yok; opsiyonel izin sonradan verilirse dinleyici yeniden baglanmayacak');
}

listen(chrome.permissions?.onAdded, async (permissions) => {
  try {
    if (permissions?.permissions?.includes('privacy')) {
      attachHardeningWatch();
    }
    if (permissions?.permissions?.includes('contextMenus')) {
      // API yeni olustu: once tiklama dinleyicisini bagla, sonra menuyu kur.
      attachContextMenuClicks();
      await syncContextMenus();
    }
    if (permissions?.origins?.length) scheduleBadgeRefresh();
  } catch (err) {
    await logError(LogCategory.SYSTEM, `Izin ekleme hatasi: ${err.message}`, { error: String(err) });
  }
});

// Akilli oturum algilama: acik korumasiz bir sitede yeni oturum cerezi yazilirsa popup'ta tek tikla koruma onerilir.
const CSRF_ONLY_COOKIE_NAMES = new Set([
  'csrftoken', 'xsrf-token', 'csrf_token', '_csrf', 'cf_clearance', '__cf_bm'
]);

listen(chrome.cookies?.onChanged, async (changeInfo) => {
  try {
    if (!changeInfo || changeInfo.removed || !changeInfo.cookie) return;
    const cookie = changeInfo.cookie;
    // Gizli pencere cerez deposundan ('0' disindaki storeId) gelen oturumlari normal profile tasima.
    if (cookie.storeId && cookie.storeId !== '0') return;
    const lowerName = (cookie.name || '').toLowerCase();
    if (!lowerName || CSRF_ONLY_COOKIE_NAMES.has(lowerName)) return;
    if (!isLikelySessionCookie(cookie)) return;

    const cookieHost = hostFromCookieDomain(cookie.domain);
    if (!cookieHost) return;
    const cookieRoot = getRootDomain(cookieHost) || cookieHost;

    const settings = await getSettings();
    if (!settings.enabled || settings.detectLoginPrompt === false) return;
    if (matchDomainRule(cookieHost, settings.rules).type !== RuleType.DEFAULT) return;

    // Yalnizca acik, gizli olmayan bir sekmenin korumasiz kok/tam alan adina yazilan cerezlerde oner (3. taraf gurultusunu onler).
    const tabs = await chrome.tabs.query({});
    let matchedTabHost = '';
    for (const tab of tabs) {
      if (!isManagedTab(tab)) continue;
      for (const url of managedTabUrls(tab)) {
        const tabHost = normalizeDomain(extractHostname(url));
        if (!tabHost) continue;
        if ((getRootDomain(tabHost) || tabHost) !== cookieRoot) continue;
        if (matchDomainRule(tabHost, settings.rules).type !== RuleType.DEFAULT) continue;
        matchedTabHost = tabHost;
        if (tabHost === cookieHost) break;
      }
      if (matchedTabHost === cookieHost) break;
    }
    if (!matchedTabHost) return;

    const recorded = await recordLoginSuggestion(matchedTabHost);
    if (recorded) scheduleBadgeRefresh();
  } catch (err) {
    console.warn('[GhostTrace] Oturum algilama hatasi:', err);
  }
});

// SW her uyandiginda yalnizca hafif hazirlik calisir.
void runOperation(() => lightBootstrap()).catch(err => console.warn('[GhostTrace] Hafif hazirlik basarisiz:', err));
