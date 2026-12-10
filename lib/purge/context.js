// GhostTrace - Temizlik baglami: ayarlar ve kurallar islem boyunca TEK KEZ okunur. buildProtectedOrigins http/https ve www varyantlarini uretir - Chrome origin eslemesini birebir yapar, birini atlamak korumali siteyi silmek demektir.

import {
  buildOrigins, createDomainScope, getRootDomain, hostFromCookieDomain, normalizeDomain, isIpHost
} from '../domain.js';
import { matchDomainRule, isRuleProtected, isRuleFullyProtected, RuleType } from '../rules.js';
import { shouldKeepCookie } from '../cookies.js';
import { getSettings } from '../storage.js';
import { managedTabUrls } from '../sw/tabs.js';

/** Bir diziyi sabit boyutlu parcalara boler. */
export function* chunked(items, size) {
  if (!Number.isInteger(size) || size <= 0) throw new RangeError('Gecersiz parca boyutu');
  for (let i = 0; i < items.length; i += size) yield items.slice(i, i + size);
}

/** Acik hostlarin ust alanlarini bir kez dizinler; her kayitta sekmeleri taramaz. */
export function createOpenHostMatcher(hosts) {
  const exact = new Set();
  const ancestors = new Set();
  for (const value of hosts) {
    const host = normalizeDomain(value);
    if (!host) continue;
    exact.add(host);
    const root = getRootDomain(host);
    const labels = host.split('.');
    for (let i = 0; i < labels.length; i++) {
      const part = labels.slice(i).join('.');
      ancestors.add(part);
      if (part === root) break;
    }
  }
  return value => {
    const host = normalizeDomain(value);
    return Boolean(host) && (isIpHost(host) ? exact.has(host) : ancestors.has(host));
  };
}

/** Bir temizlik islemi icin paylasilan baglam. */
export async function createPurgeContext({ settings = null, rules = null } = {}) {
  const resolvedSettings = settings || await getSettings();
  const resolvedRules = rules || resolvedSettings.rules || {};

  const matchFor = (hostOrUrl) => matchDomainRule(hostOrUrl, resolvedRules);

  // Korumali kural TASIYAN hostlar.
  const protectedHosts = new Set(
    Object.keys(resolvedRules).filter(host => isRuleProtected(matchDomainRule(host, resolvedRules)))
  );

  return {
    settings: resolvedSettings,
    rules: resolvedRules,
    matchFor,
    protectedHosts,

    /** Bu host'un GECMISI korunacak mi? */
    isHistoryProtected(hostOrUrl) {
      const match = matchFor(hostOrUrl);
      if (!isRuleProtected(match)) return false;
      if (match.type === RuleType.WHITE) return !resolvedSettings.whitelistCleanHistory;
      return true; // gri liste ve aktif gecici izin her zaman korunur
    },

    /** Bu host'un INDIRME kayitlari korunacak mi? */
    isDownloadProtected(hostOrUrl) {
      const match = matchFor(hostOrUrl);
      if (!isRuleProtected(match)) return false;
      if (match.type === RuleType.WHITE) return !resolvedSettings.whitelistCleanDownloads;
      return true;
    },

    /** Bu host'un DEPOLAMASI korunacak mi? */
    isStorageProtected(hostOrUrl) {
      return isRuleProtected(matchFor(hostOrUrl));
    },

    /** Bu host'a HIC dokunulmayacak mi? */
    isFullyProtected(hostOrUrl) {
      return isRuleFullyProtected(matchFor(hostOrUrl));
    },

    /** Cerez korunacak mi? (kural turu + keepMode birlikte) */
    isCookieProtected(cookie) {
      const host = hostFromCookieDomain(cookie?.domain);
      if (!host) return false;
      const match = matchFor(host);
      if (!isRuleProtected(match)) return false;
      if (match.type === RuleType.WHITE) return shouldKeepCookie(cookie, match.rule);
      return true;
    }
  };
}

/** Islem basinda alinan karar degisirse bir sonraki silme grubunu durdurur.
 * Chrome'a gonderilmis bir istegi geri alamayiz; kontrol her yeni grup oncesindedir. */
export async function guardPurgeContext(ctx, { automatic = false, protectOpen = false } = {}) {
  const signature = settings => JSON.stringify(Object.fromEntries(Object.entries(settings)
    .filter(([key]) => key !== 'stats')));
  const initial = signature(ctx.settings);
  // getSettings ayni nesli ayni nesneyle verir; storage.onChanged yeni
  // goruntu uretir. Kontrol atlanmaz, yalniz degismeyen goruntu tekrar kodlanmaz.
  let lastSettings = ctx.settings;
  let lastSignature = initial;
  const initialTabs = protectOpen ? [...await openTabHosts()].sort().join('\n') : null;
  if (protectOpen) {
    const matchesOpen = createOpenHostMatcher(initialTabs.split('\n'));
    ctx.isOpenCookie = cookie => matchesOpen(hostFromCookieDomain(cookie.domain));
  }
  ctx.checkpoint = async () => {
    const current = await getSettings();
    if (current !== lastSettings) {
      lastSignature = signature(current);
      lastSettings = current;
    }
    const tabsChanged = protectOpen && [...await openTabHosts()].sort().join('\n') !== initialTabs;
    if (lastSignature !== initial || (automatic && !current.enabled) || tabsChanged) {
      ctx.deferred = true;
      throw new Error(`CLEANUP_STATE_CHANGED: ${tabsChanged ? 'open-tabs' : 'settings'}`);
    }
  };
  return ctx;
}

/** Host icin temizlik adayini secer: normalde kok, kok korumali ve host korumasizsa host. */
export function selectPurgeTarget(host, ctx) {
  const root = getRootDomain(host);
  if (!root) return null;
  if (!isRuleProtected(ctx.matchFor(root))) return root;

  const clean = normalizeDomain(host);
  if (clean && clean !== root && !isRuleProtected(ctx.matchFor(clean))) return clean;
  return null;
}

/** Acik sekmelerin hostlarini (ve standart disi portlu origin'lerini) toplar. */
export async function openTabHosts() {
  try {
    const tabs = await chrome.tabs.query({});
    const hosts = new Set();
    for (const tab of tabs) {
      // Gizli sekmeler haric: service worker normal profilin baglaminda calisir.
      for (const url of managedTabUrls(tab)) {
        const host = normalizeDomain(url);
        if (host) {
          hosts.add(host);
          try {
            const parsed = new URL(url);
            if (parsed.port) hosts.add(parsed.origin);
          } catch { /* Gecersiz URL */ }
        }
      }
    }
    return hosts;
  } catch (err) {
    throw new Error('OPEN_TABS_UNAVAILABLE', { cause: err });
  }
}

/** Korumali kurallardan browsingData icin haric tutulacak origin listesi uretir. */
export async function buildProtectedOrigins(ctx, knownHosts) {
  const hosts = new Set();

  for (const [host, rule] of Object.entries(ctx.rules)) {
    const match = matchDomainRule(host, ctx.rules);
    if (!isRuleProtected(match)) continue;

    hosts.add(host);

    // Kural alt alan adlarini kapsiyorsa bilinen alt alan adlarini da koru.
    if (rule.subdomains !== false) {
      const scope = createDomainScope(host);
      if (!scope) continue;
      for (const candidate of knownHosts) {
        if (scope.matches(candidate)) hosts.add(candidate);
      }
    }
  }

  return buildOrigins([...hosts]);
}
