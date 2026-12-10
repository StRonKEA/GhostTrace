// GhostTrace - Baslangic hazirligi

import { isInternalUrl } from '../domain.js';
import { reconcileRuleAlarm } from '../rules.js';
import { purgeAllNonWhitelisted, readRemovalPolicy } from '../purge/index.js';
import { getSettings, clearStatsHistory, mutateRules, runMigrations, updateSettings } from '../storage.js';
import { logSuccess, logWarn, logError, logInfo, syncDeveloperLogs, LogCategory } from '../logger.js';
import { notify } from '../notify.js';
import {
  getTabMap, reconcileTabMap, claimBootstrap, completeBootstrap, clearThirdParty, setRemovalPolicy, releaseBootstrap
} from '../session-state.js';
import { ensurePeriodicAlarm, ensureMaintenanceAlarm } from './alarms.js';
import { ALARM_RESUME_PAUSE } from './constants.js';
import { syncContentScriptRegistration } from './observer.js';
import { sweepOrphanDomains } from './sweep.js';
import { settleBulkPurge, runScheduledPurge } from './scheduler.js';
import { scheduleBadgeRefresh } from './badge.js';
import { scheduleRetry } from './jobs.js';
import { syncContextMenus } from './context-menu.js';
import { syncTrackingParamRules } from './dnr.js';
import { isIncompleteResult } from '../purge/work.js';
import { applyHardening } from '../privacy.js';

const STARTUP_RETRY_ALARM = 'gt:startupRetry';
let bootstrapTask = null;
let pendingQueue = Promise.resolve();

function pendingJobs(change) {
  const task = pendingQueue.then(async () => {
    if (!chrome.storage.session) throw new Error('BOOTSTRAP_STATE_UNAVAILABLE');
    const stored = await chrome.storage.session.get('gt_bootstrapPending');
    const jobs = stored.gt_bootstrapPending || [];
    const result = change(jobs);
    await chrome.storage.session.set({ gt_bootstrapPending: jobs });
    return result;
  });
  pendingQueue = task.catch(() => {});
  return task;
}

const jobKey = options => options.isBrowserStartup ? 'startup' : `install:${options.installationReason || 'session'}`;

function enqueuePendingJob(options) {
  return pendingJobs(jobs => {
    if (!jobs.some(job => jobKey(job) === jobKey(options))) {
      jobs.push({
        isBrowserStartup: options.isBrowserStartup === true,
        installationReason: options.installationReason || null
      });
    }
  });
}

/** Depolamayi yalnizca guvenilir baglamlara kapatir. */
export async function hardenStorageAccess() {
  if (typeof chrome.storage?.local?.setAccessLevel !== 'function') return;
  try {
    await chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
  } catch (err) {
    // Idempotent bir islem; ayni deger tekrar yazilirsa veya surum desteklemiyorsa sessizce gecilir.
    await logWarn(LogCategory.SYSTEM, `storage erisim seviyesi ayarlanamadi: ${err.message}`);
  }
}

/** Her SW uyanisinda calisan HAFIF hazirlik. */
export async function lightBootstrap() {
  await hardenStorageAccess();
  try { await syncDeveloperLogs(); } catch (err) {
    console.warn('[GhostTrace] Teshis arsivi hazirlanamadi:', err);
  }
  const settings = await getSettings();
  if (settings.pausedUntil && settings.pausedUntil <= Date.now()) {
    const written = await updateSettings({ enabled: true, pausedUntil: null });
    if (written?.ok) {
      await chrome.alarms?.clear(ALARM_RESUME_PAUSE);
      // Duraklatma sirasinda kapanan sekmelerin yakalama supurmesi atlanmamali.
      await sweepOrphanDomains({ force: true }).catch(() => {});
    }
  } else if (settings.enabled === false && settings.pausedUntil && settings.pausedUntil > Date.now()) {
    try {
      if (!await chrome.alarms?.get?.(ALARM_RESUME_PAUSE)) {
        await chrome.alarms?.create?.(ALARM_RESUME_PAUSE, { when: settings.pausedUntil });
      }
    } catch { /* alarm olusturulamadi */ }
  }
  await ensureMaintenanceAlarm();
  await ensurePeriodicAlarm();

  // Sekme haritasi bossa (yeni oturum veya session temizlendi) yeniden kur.
  const tabMap = await getTabMap();
  if (Object.keys(tabMap).length === 0) {
    await reconcileTabMap(isInternalUrl);
  }
}

/** Kurumsal politika gecmis silmeyi engelliyor mu? */
export async function checkRemovalPolicy() {
  const policy = await readRemovalPolicy();
  if (!policy) return;
  await setRemovalPolicy(policy);

  if (!policy.history || !policy.downloads) {
    const blocked = [
      !policy.history ? 'gecmis' : null,
      !policy.downloads ? 'indirmeler' : null
    ].filter(Boolean).join(' ve ');
    await logError(
      LogCategory.SYSTEM,
      `Bu profilde ${blocked} silme izni yok; bu turler temizlenemeyecek. Kurumsal politika (AllowDeletingBrowserHistory) engelliyor olabilir.`,
      { policy }
    );
  }
}

/** Tarayici oturumu basina BIR KEZ calisan agir hazirlik. */
export async function sessionBootstrap(options = {}) {
  if (!chrome.storage.session) throw new Error('BOOTSTRAP_STATE_UNAVAILABLE');
  const receivedAt = Date.now();
  // Gelen olayin turu ilk okuma arizasinda da kaybolmaz. Sabit anahtarlar
  // farkli olaylarin birbirinin talebini ezmesini engeller.
  if (!options.retry && !options.drain) {
    const key = `gt_bootstrapInbox:${jobKey(options)}`;
    await chrome.storage.session.set({ [key]: {
      isBrowserStartup: options.isBrowserStartup === true,
      installationReason: options.installationReason || null, receivedAt
    } });
    await chrome.alarms.create(STARTUP_RETRY_ALARM, { when: Date.now() + 60000 });
  }
  if (bootstrapTask) {
    const running = bootstrapTask;
    if (!options.retry && !options.drain) {
      await enqueuePendingJob(options);
    }
    await chrome.alarms.create(STARTUP_RETRY_ALARM, { when: Date.now() + 60000 });
    if (!options.retry && !options.drain) {
      // Basarisiz aktif isin alarmi/backoff'u sahibinde kalir.
      await running;
      return sessionBootstrap({ drain: true });
    }
    return;
  }
  bootstrapTask = (async () => {
    let active;
    try {
      if (!chrome.storage.session) throw new Error('BOOTSTRAP_STATE_UNAVAILABLE');
      active = await chrome.storage.session.get('gt_bootstrapJob');
    } catch (error) {
      await scheduleRetry(STARTUP_RETRY_ALARM, { failed: true });
      throw error;
    }
    const inbox = await chrome.storage.session.get(null);
    const incoming = Object.entries(inbox).filter(([key]) => key.startsWith('gt_bootstrapInbox:')).map(([,job]) => job);
    await pendingJobs(jobs => {
      for (const job of incoming) if (!jobs.some(old => jobKey(old) === jobKey(job))) jobs.push(job);
    });
    if (active.gt_bootstrapJob) {
      if (!options.retry && !options.drain && jobKey(options) !== jobKey(active.gt_bootstrapJob)) {
        await enqueuePendingJob(options);
      }
      await bootstrapAttempt({ ...options, retry: true });
    } else if (!options.drain && !options.retry) await bootstrapAttempt({ ...options, receivedAt });
    while (true) {
      const next = await pendingJobs(jobs => jobs[0]);
      if (!next) break;
      // Kuyruktan yalniz basaridan sonra cikar: worker kesilirse hedef durur.
      await bootstrapAttempt(next);
    }
    await finishBootstrapQueue();
  })();
  try { return await bootstrapTask; } finally { bootstrapTask = null; }
}

async function bootstrapAttempt({ isBrowserStartup = false, retry = false, prepare = null, installationReason = null, receivedAt = Date.now() } = {}) {
  let claimed = false;
  let counterKey = `${STARTUP_RETRY_ALARM}:${jobKey({ isBrowserStartup, installationReason })}`;
  try {
  await chrome.alarms.create(STARTUP_RETRY_ALARM, { when: Date.now() + 60000 });
  const stored = await chrome.storage.session.get('gt_bootstrapJob');
  if (retry) {
    isBrowserStartup = stored.gt_bootstrapJob?.isBrowserStartup === true;
    installationReason = stored.gt_bootstrapJob?.installationReason || null;
    receivedAt = stored.gt_bootstrapJob?.receivedAt || receivedAt;
  }
  const job = { isBrowserStartup, installationReason, receivedAt,
    installationPrepared: retry && stored.gt_bootstrapJob?.installationPrepared === true };
  counterKey = `${STARTUP_RETRY_ALARM}:${jobKey(job)}`;
  await chrome.storage.session.set({ gt_bootstrapJob: job });
  if (isBrowserStartup) {
    const cutoff = await chrome.storage.session.get('gt_startupCutoff');
    if (!cutoff.gt_startupCutoff) await chrome.storage.session.set({ gt_startupCutoff: receivedAt });
  }
  let lightBootstrapped = false;
  if (installationReason && !job.installationPrepared) {
    const report = await runMigrations({ installationReason });
    await logInfo(LogCategory.SYSTEM, `Kurulum/guncelleme: ${installationReason}`, report);
    await lightBootstrap();
    lightBootstrapped = true;
    await syncContentScriptRegistration({ backfillOpenTabs: true, strict: true });
    await syncTrackingParamRules({ strict: true });
    await syncContextMenus({ strict: true });
    const hardening = await applyHardening(async () => (await getSettings()).hardening);
    // Desteksiz/politikayla kilitli anahtarlar tekrar denemeyle duzelmez.
    if (hardening.errors.length || hardening.unverified.length) throw new Error('HARDENING_PREPARATION_FAILED');
    await chrome.storage.session.set({ gt_bootstrapJob: { ...job, installationPrepared: true } });
    if (report.freshInstall) {
      try {
        const url = chrome.runtime?.getURL?.('options/options.html#welcome-tab');
        if (url && chrome.tabs?.create) await chrome.tabs.create({ url });
      } catch { /* sekme acilamadi; kullanici eklenti simgesinden erisebilir */ }
    }
  }
  if (prepare) await prepare();
  if (!lightBootstrapped) await lightBootstrap();
  claimed = await claimBootstrap();
  if (!claimed) {
    const state = await chrome.storage.session.get('gt_startupCleanupComplete');
    if (isBrowserStartup && !state.gt_startupCleanupComplete) {
      await runStartupCleanup();
      await chrome.storage.session.set({ gt_startupCleanupComplete: true });
    }
    await finishBootstrapJob(job);
    return;
  }

  // Saklama suresi 'session' ise kalici gecmis tarayici kapanisinda gider.
  // Burasi oturum basina BIR KEZ kosar (claimBootstrap isareti storage.session'da).
  const stages = (await chrome.storage.session.get('gt_bootstrapStages')).gt_bootstrapStages || {};
  if (!stages.history) {
    if ((await getSettings()).statsHistoryRetention === 'session') await clearStatsHistory();
    stages.history = true;
    await chrome.storage.session.set({ gt_bootstrapStages: stages });
  }

  await reconcileTabMap(isInternalUrl);
  if (!stages.thirdParty) {
    if (await clearThirdParty() !== true) throw new Error('SESSION_WRITE_FAILED');
    stages.thirdParty = true;
    await chrome.storage.session.set({ gt_bootstrapStages: stages });
  }
  await syncContentScriptRegistration();
  await syncTrackingParamRules();
  await checkRemovalPolicy();

  if (isBrowserStartup && (await chrome.storage.session.get('gt_startupCleanupComplete')).gt_startupCleanupComplete !== true) {
    await runStartupCleanup();
    await chrome.storage.session?.set({ gt_startupCleanupComplete: true });
  }
  await sweepOrphanDomains({ force: true });
  await completeBootstrap();
  await finishBootstrapJob(job);
  } catch (error) {
    if (claimed) await releaseBootstrap();
    const scheduled = await scheduleRetry(STARTUP_RETRY_ALARM, { failed: true }, { counterKey });
    if (!scheduled) {
      if (!chrome.storage.session) throw error;
      const failed = { isBrowserStartup, installationReason, receivedAt, error: String(error), state: 'exhausted' };
      await chrome.storage.session.set({ [`gt_bootstrapFailed:${jobKey(failed)}`]: failed });
      await finishBootstrapJob(failed);
      await finishBootstrapQueue();
    }
    await logWarn(LogCategory.SYSTEM, scheduled ? 'Baslangic hazirligi yeniden denenecek' : 'Baslangic hazirligi deneme sinirinda durdu', { error: String(error), scheduled });
    throw error;
  }
}

async function finishBootstrapJob(job) {
  await pendingJobs(jobs => {
    const index = jobs.findIndex(pending => jobKey(pending) === jobKey(job));
    if (index >= 0) jobs.splice(index, 1);
  });
  // Isler arasi geciste alarm HIC silinmez. Once siradaki olayin guvencesi,
  // sonra biten isin kaydi temizlenir.
  await chrome.alarms.create(STARTUP_RETRY_ALARM, { when: Date.now() + 60000 });
  await scheduleRetry(STARTUP_RETRY_ALARM, {}, {
    counterKey: `${STARTUP_RETRY_ALARM}:${jobKey(job)}`, keepAlarm: true
  });
  await chrome.storage.session?.remove('gt_bootstrapJob');
  await chrome.storage.session?.remove(`gt_bootstrapInbox:${jobKey(job)}`);
}

function finishBootstrapQueue() {
  // Yeni talep ekleme ile bos kuyrugun alarmini kaldirma ayni kuyrukta.
  const task = pendingQueue.then(async () => {
    if (!chrome.storage.session) throw new Error('BOOTSTRAP_STATE_UNAVAILABLE');
    const stored = await chrome.storage.session.get(null);
    if (stored.gt_bootstrapJob || stored.gt_bootstrapPending?.length || Object.keys(stored).some(key => key.startsWith('gt_bootstrapInbox:'))) {
      await chrome.alarms.create(STARTUP_RETRY_ALARM, { when: Date.now() + 60000 });
      return;
    }
    await scheduleRetry(STARTUP_RETRY_ALARM, {});
  });
  pendingQueue = task.catch(() => {});
  return task;
}

/** Tarayici acilisinda: gri liste (oturumluk) kurallari ve suresi dolmus gecici izinler silinir, verileri yok edilir.
 * cleanOnStartup aciksa korumasiz tum veriler tam supurulur. */
export async function runStartupCleanup() {
  try {
    const stored = await chrome.storage.session.get(['gt_startupTargets', 'gt_startupRules']);
    let snapshot = stored.gt_startupRules;
    if (!snapshot) {
      const initial = await getSettings();
      const cutoff = (await chrome.storage.session.get('gt_startupCutoff')).gt_startupCutoff || Date.now();
      snapshot = Object.fromEntries(Object.entries(initial.rules).filter(([,rule]) =>
        (rule.type === 'grey' && (rule.updatedAt || rule.addedAt || 0) <= cutoff)
        || (rule.type === 'temp' && rule.expiresAt && rule.expiresAt <= cutoff)));
      // Ilk oturumun kural kimlikleri once kaydedilir. Yeniden deneme yeni
      // oturumda eklenen veya degistirilen gri kurallara dokunmaz.
      await chrome.storage.session.set({ gt_startupRules: snapshot });
    }
    const pendingHosts = [...new Set([...(stored.gt_startupTargets || []), ...Object.keys(snapshot)])];
    await chrome.storage.session.set({ gt_startupTargets: pendingHosts });
    const greyHosts = [];
    const expiredHosts = [];
    await mutateRules(rules => {
      for (const [host, original] of Object.entries(snapshot)) {
        if (JSON.stringify(rules[host]) !== JSON.stringify(original)) continue;
        (original.type === 'grey' ? greyHosts : expiredHosts).push(host);
        delete rules[host];
      }
      return greyHosts.length || expiredHosts.length ? rules : undefined;
    });
    for (const host of Object.keys(snapshot)) await reconcileRuleAlarm(host);


    const settings = await getSettings();
    await logInfo(LogCategory.SYSTEM, 'Baslangic temizligi karari', {
      enabled: settings.enabled, cleanOnStartup: settings.cleanOnStartup,
      greyHosts, expiredHosts
    });
    if (!settings.enabled) return;
    if (settings.cleanOnStartup) {
      const result = await purgeAllNonWhitelisted({ settings });
      if (isIncompleteResult(result) || result.limitedAccess) throw new Error('STARTUP_CLEANUP_INCOMPLETE');
      await settleBulkPurge(result);
      await chrome.storage.session.remove('gt_startupTargets');
      scheduleBadgeRefresh();

      if (result.complete && settings.notifyOnClean && (result.cookies > 0 || result.history > 0)) {
        await notify({
          titleKey: 'serviceWorker.startupCleanTitle',
          messageKey: 'serviceWorker.startupCleanMsg',
          params: { count: result.cookies + result.history },
          tag: 'startup'
        });
      }
      return;
    }

    const hosts = pendingHosts;
    if (hosts.length === 0) return;

    let cleaned = 0;
    for (const host of hosts) {
      const result = await runScheduledPurge(host);
      if (result?.complete) cleaned++;
    }
    await chrome.storage.session?.remove('gt_startupTargets');

    await logSuccess(
      LogCategory.SYSTEM,
      `Oturum basi temizligi: ${cleaned} sitenin kurali ve verisi kaldirildi`,
      { greyHosts: greyHosts.length, expiredHosts: expiredHosts.length }
    );

    if (cleaned > 0 && settings.notifyOnClean) {
      await notify({
        titleKey: 'serviceWorker.startupCleanTitle',
        messageKey: 'serviceWorker.startupCleanMsg',
        params: { count: cleaned },
        tag: 'startup'
      });
    }
  } catch (err) {
    await logError(LogCategory.SYSTEM, `Oturum basi temizligi hatasi: ${err.message}`, { error: String(err) });
    throw err;
  }
}
