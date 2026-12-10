// GhostTrace - Yetim alan adi taramasi (emniyet agi).

import { getRootDomain, hostFromCookieDomain } from '../domain.js';
import { isRuleProtected } from '../rules.js';
import { createPurgeContext } from '../purge/index.js';
import { runScheduledPurge } from './scheduler.js';
import { selectPurgeTarget } from '../purge/context.js';
import { isIncompleteResult } from '../purge/work.js';
import { getSettings, clampCleanDelay } from '../storage.js';
import { fetchCookies } from '../cookies.js';
import { logInfo, logWarn, logError, LogCategory } from '../logger.js';
import { getThirdPartyMap, claimSweepSlot, pruneThirdParty } from '../session-state.js';
import {
  ALARM_SWEEP_RETRY, SWEEP_MAX_DOMAINS,
  SWEEP_MIN_INTERVAL_MS, purgeAlarmName
} from './constants.js';
import { managedTabUrls } from './tabs.js';
import { scheduleBadgeRefresh } from './badge.js';

/** Kisitlama penceresi dolunca supurmeyi tekrar deneyecek alarmi kurar. */
async function ertelemeKur() {
  try {
    if (await chrome.alarms?.get?.(ALARM_SWEEP_RETRY)) return;
    await chrome.alarms?.create?.(ALARM_SWEEP_RETRY, {
      when: Date.now() + SWEEP_MIN_INTERVAL_MS
    });
  } catch {
    // Alarm kurulamadi: emniyet agi gecikir ama akis bozulmaz.
  }
}

/** Erteleme alarmi tetiklendiginde cagrilir. */
export async function runSweepRetry() {
  return sweepOrphanDomains({});
}

/** Acik sekmesi olmayan, kurali da olmayan alan adlarini temizler. */
let sweepQueue = Promise.resolve();
export function sweepOrphanDomains(options = {}) {
  const task = sweepQueue.then(() => sweepOrphans(options));
  sweepQueue = task.catch(() => {});
  return task;
}

async function sweepOrphans({ excludeTabId = null, force = false } = {}) {
  const settings = await getSettings();
  if (!settings.enabled) return { scanned: 0, purged: 0, scheduled: 0, capped: false };

  if (!force && !await claimSweepSlot(SWEEP_MIN_INTERVAL_MS)) {
    // Kisitlandi: IPTAL degil ERTELE.
    await ertelemeKur();
    return { scanned: 0, purged: 0, scheduled: 0, capped: false, throttled: true };
  }

  try {
    const [cookies, tabs, thirdParty] = await Promise.all([
      fetchCookies(),
      chrome.tabs.query({}),
      getThirdPartyMap()
    ]);

    const openRoots = new Set();
    for (const tab of tabs) {
      if (excludeTabId !== null && tab.id === excludeTabId) continue;
      for (const tabUrl of managedTabUrls(tab)) {
        const root = getRootDomain(tabUrl);
        if (root) openRoots.add(root);
      }
    }

    const ctx = await createPurgeContext({ settings });

    // Aday secimi lib/purge/context.js'te PAYLASILIYOR: sekme kapanisi yolu da aynisini kullaniyor.
    const adaySec = (host) => selectPurgeTarget(host, ctx);

    const candidates = new Set();
    for (const cookie of cookies) {
      const aday = adaySec(hostFromCookieDomain(cookie.domain));
      if (aday && !openRoots.has(getRootDomain(aday))) candidates.add(aday);
    }

    // Gorulmus 3. taraflar da adaydir.
    for (const [host, info] of Object.entries(thirdParty)) {
      const root = adaySec(host);
      if (!root || openRoots.has(getRootDomain(root))) continue;

      // Kaynak sayfa hala aciksa dokunmayiz: canli bir sayfanin altindan veri cekmek oturumunu bozabilir.
      const sourceStillOpen = (info.parents || [])
        .some(parent => openRoots.has(getRootDomain(parent)));
      if (sourceStillOpen) continue;

      candidates.add(root);
    }

    const targets = [...candidates].filter(root => !isRuleProtected(ctx.matchFor(root)));
    if (settings.developerLogging) {
      await logInfo(LogCategory.ALARM, 'Yetim taramasi hedefleri', { targets, openRoots: [...openRoots] });
    }

    const capped = targets.length > SWEEP_MAX_DOMAINS;
    targets.sort();
    const { gt_sweepCursor: cursor } = await chrome.storage.session?.get('gt_sweepCursor') || {};
    const next = cursor ? targets.findIndex(host => host > cursor) : 0;
    const start = next < 0 ? 0 : next;
    const ordered = [...targets.slice(start), ...targets.slice(0, start)];
    const batch = ordered.slice(0, SWEEP_MAX_DOMAINS);
    if (batch.length) await chrome.storage.session?.set({ gt_sweepCursor: batch.at(-1) });

    // Tarama, kullanicinin belirledigi bekleme suresini ATLAMAZ. (v1.1.0'da bu tarama her sekme kapanisinda dogrudan silme yaptigi icin cleanDelay ayari fiilen islevsizdi.)
    const delay = clampCleanDelay(settings.cleanDelay);
    let scheduled = 0;

    // Kaydi DUSURULMEYECEK alan adlari: butceye takilanlar (isi yarim kaldi) ve erisim kisitli olanlar (hic dokunulamadi).
    const truncated = [];
    const unreachable = [];
    const done = [];

    for (const root of batch) {
      if (delay === 0) {
        const result = await runScheduledPurge(root);
        if (!result) continue;
        if (result.noHostAccess) {
          unreachable.push(root);
          continue;
        }
        if (result.complete && !result.protected) done.push(root);
        if (isIncompleteResult(result)) {
          truncated.push(root);
        }
      } else {
        const name = purgeAlarmName(root);
        // Zaten planlanmis bir temizligin zamanini ileriye atmayiz.
        if (await chrome.alarms.get(name)) continue;
        await chrome.alarms.create(name, { when: Date.now() + delay * 1000 });
        scheduled++;
      }
    }

    if (unreachable.length > 0) {
      await logError(
        LogCategory.PURGE,
        `${unreachable.length} alan adinda site erisimi kisitli; temizlenemediler`,
        { domains: unreachable }
      );
    }
    if (done.length > 0) {
      // Yalnizca tamamlanan alan adlarinin kaydi dusulur.
      await pruneThirdParty(host => done.some(root => host === root || host.endsWith(`.${root}`)));
      scheduleBadgeRefresh();
    }
    if (truncated.length > 0) {
      await logWarn(
        LogCategory.PURGE,
        `${truncated.length} alan adinda temizlik tamamlanamadi; devam durumu degerlendirildi`,
        { domains: truncated }
      );
    }
    if (scheduled > 0) {
      await logInfo(LogCategory.ALARM, `${scheduled} yetim alan adi icin temizlik planlandi`, { delay });
    }
    if (capped) {
      await ertelemeKur();
      // Sessiz kirpma yapmiyoruz: kalan is bir sonraki taramada islenir.
      await logWarn(
        LogCategory.PURGE,
        `Tarama ust sinira takildi: ${batch.length}/${targets.length} alan adi islendi, kalan ${targets.length - batch.length} sonraki taramada`
      );
    }

    return { scanned: candidates.size, purged: done.length, scheduled, capped };
  } catch (err) {
    await logError(LogCategory.PURGE, `Yetim taramasi hatasi: ${err.message}`, { error: String(err) });
    return { scanned: 0, purged: 0, scheduled: 0, capped: false };
  }
}
