// GhostTrace - Ayarlar sekmesi ve gizlilik sertlestirme

import { applyTranslationsToDOM, getConfiguredLanguage, initI18n, setLanguage, t } from '../../lib/i18n.js';
import { Action, sendToBackground } from '../../lib/messaging.js';
import {
  CONTEXT_MENUS_PERMISSION, hasPermission, PRIVACY_PERMISSION, requestPermission
} from '../../lib/privacy.js';
import {
  clampCleanDelay, DEFAULT_SETTINGS, getSettings
} from '../../lib/storage.js';
import { el, h, qsa } from '../ui/dom.js';
import { formatRemaining } from '../ui/format.js';
import { openConfirm, showToast } from '../ui/toast.js';
import { refreshViews, registerView } from '../ui/refresh.js';
import { debounce } from '../ui/util.js';

// Ayarlar sekmesi

export const settingsUi = {
  autoCleanEnabled: el('settingAutoCleanEnabled'),
  pauseRow: el('settingsPauseRow'),
  pauseText: el('settingsPauseText'),
  btnResumeAutoClean: el('btnResumeAutoClean'),
  btnOpenShortcuts: el('btnOpenShortcuts'),
  rangeDelay: el('rangeCleanDelay'),
  numDelay: el('numCleanDelay'),
  selectLanguage: el('selectLanguage'),
  selectTheme: el('selectTheme'),
  selectPeriodicInterval: el('selectPeriodicInterval'),
  selectLogLevel: el('selectLogLevel'),
  btnResetSettings: el('btnResetOnlySettings'),
  btnResetRules: el('btnResetOnlyRules'),
  btnFactoryReset: el('btnFactoryReset'),
  hardeningRow: el('hardeningPermissionRow'),
  hardeningList: el('hardeningToggleList'),
  btnRequestHardening: el('btnRequestHardeningPermission'),
  selectRetention: el('selectStatsHistoryRetention'),
  btnClearHistory: el('btnClearStatsHistory')
};

// Ayar anahtari -> checkbox id eslemesi (elle tekrar eden listeler yerine)
export const TOGGLE_SETTINGS = {
  developerLogging: 'settingDeveloperLogging',
  cleanHistory: 'settingCleanHistory',
  cleanCookies: 'settingCleanCookies',
  cleanLocalStorage: 'settingCleanLocalStorage',
  cleanIndexedDB: 'settingCleanIndexedDB',
  cleanServiceWorkers: 'settingCleanServiceWorkers',
  cleanDownloads: 'settingCleanDownloads',
  cleanCacheOnPurgeAll: 'settingCleanCacheOnPurgeAll',
  aggressiveBulkStorage: 'settingAggressiveBulkStorage',
  cleanFormData: 'settingCleanFormData',
  cleanOnStartup: 'settingCleanOnStartup',
  periodicCleanEnabled: 'settingPeriodicCleanEnabled',
  whitelistCleanHistory: 'settingWhitelistCleanHistory',
  whitelistCleanDownloads: 'settingWhitelistCleanDownloads',
  notifyOnClean: 'settingNotifyOnClean',
  showBadgeCount: 'settingShowBadgeCount',
  detectLoginPrompt: 'settingDetectLoginPrompt',
  trackThirdParty: 'settingTrackThirdParty',
  trackThirdPartyFrames: 'settingTrackThirdPartyFrames',
  stripTrackingParams: 'settingStripTrackingParams',
  stripThirdPartyReferer: 'settingStripThirdPartyReferer',
  sendGpcHeader: 'settingSendGpcHeader',
  blockTrackingBeacons: 'settingBlockTrackingBeacons',
  contextMenuEnabled: 'settingContextMenuEnabled',
  keepThirdPartyHistory: 'settingKeepThirdPartyHistory',
  keepSiteHistory: 'settingKeepSiteHistory'
};

export function collectSettingsFromUi() {
  const payload = {};
  for (const [key, id] of Object.entries(TOGGLE_SETTINGS)) {
    const node = el(id);
    if (node) payload[key] = node.checked;
  }
  payload.cleanDelay = clampCleanDelay(settingsUi.numDelay?.value);
  if (settingsUi.selectPeriodicInterval) {
    payload.periodicCleanInterval = Number.parseInt(settingsUi.selectPeriodicInterval.value, 10) || 60;
  }
  if (settingsUi.selectLogLevel) payload.logLevel = settingsUi.selectLogLevel.value;
  if (settingsUi.selectLanguage) payload.language = settingsUi.selectLanguage.value;
  if (settingsUi.selectTheme) payload.theme = settingsUi.selectTheme.value;
  if (settingsUi.selectRetention) payload.statsHistoryRetention = settingsUi.selectRetention.value;
  return payload;
}

let renderedSettings = {};
export async function saveSettings({ toast = null, key = null } = {}) {
  const values = collectSettingsFromUi();
  const payload = Object.fromEntries(Object.entries(values).filter(([name, value]) =>
    key ? name === key : value !== renderedSettings[name]));
  if (!Object.keys(payload).length) return true;
  const written = await sendToBackground(Action.UPDATE_SETTINGS, { settings: payload });

  // Kota reddi veya yonetilen profil kisitlamasinda sessizce "kaydedildi" demek yanlis guven verir.
  if (!written?.success) {
    showToast(t('options.toastSaveFailed'), 5000);
    await loadSettings();
    return false;
  }

  // Alarm ve icerik script'i kaydini service worker yeniden degerlendirir.
  Object.assign(renderedSettings, payload);
  const synced = await sendToBackground(Action.SETTINGS_CHANGED);
  if (!synced?.success) { showToast(t('options.settingsApplyFailed'), 5000); return false; }
  if (toast) showToast(t(toast));
  // Kirpilmis degerler geri yansitilir (ornek: 17 sn -> 30 sn)
  if ('cleanDelay' in payload) syncDelayInputs(payload.cleanDelay);
  return true;
}

export function syncDelayInputs(value) {
  const delay = clampCleanDelay(value);
  if (settingsUi.rangeDelay) settingsUi.rangeDelay.value = String(delay);
  if (settingsUi.numDelay && document.activeElement !== settingsUi.numDelay) {
    settingsUi.numDelay.value = String(delay);
  }
}

/** Baska bir ayara BAGLI olan kutularin durumunu esler. */
export function syncDependentToggles() {
  const parent = el(TOGGLE_SETTINGS.trackThirdParty);
  const child = el(TOGGLE_SETTINGS.trackThirdPartyFrames);
  if (parent && child) {
    child.disabled = !parent.checked;
    child.closest('.toggle-item')?.classList.toggle('is-locked', !parent.checked);
  }

  const periodicToggle = el(TOGGLE_SETTINGS.periodicCleanEnabled);
  if (periodicToggle && settingsUi.selectPeriodicInterval) {
    const locked = !periodicToggle.checked;
    settingsUi.selectPeriodicInterval.disabled = locked;
    settingsUi.selectPeriodicInterval.closest('.row')?.classList.toggle('is-locked', locked);
  }

  const keepTp = el(TOGGLE_SETTINGS.keepThirdPartyHistory);
  const keepSites = el(TOGGLE_SETTINGS.keepSiteHistory);
  if (keepTp && keepSites && settingsUi.selectRetention) {
    const locked = !keepTp.checked && !keepSites.checked;
    settingsUi.selectRetention.disabled = locked;
    settingsUi.selectRetention.closest('.row')?.classList.toggle('is-locked', locked);
  }
}

export async function loadSettings() {
  const settings = await getSettings();
  const menuGranted = await hasPermission(CONTEXT_MENUS_PERMISSION);

  if (settingsUi.autoCleanEnabled) {
    settingsUi.autoCleanEnabled.checked = settings.enabled !== false;
  }
  const stopped = settings.enabled === false;
  const pausedRemaining = stopped && settings.pausedUntil ? settings.pausedUntil - Date.now() : 0;
  if (settingsUi.pauseRow) {
    settingsUi.pauseRow.classList.toggle('hidden', !stopped);
    if (stopped && settingsUi.pauseText) {
      settingsUi.pauseText.textContent = pausedRemaining > 0
        ? t('options.pausedUntilNote', { time: formatRemaining(pausedRemaining) })
        : t('options.stoppedNote');
    }
  }

  syncDelayInputs(settings.cleanDelay);
  // Varsayilan degeri DEFAULT_SETTINGS belirler; burada yeniden yorumlanmaz.
  for (const [key, id] of Object.entries(TOGGLE_SETTINGS)) {
    const node = el(id);
    if (!node) continue;
    const value = settings[key];
    const checked = value === undefined ? Boolean(DEFAULT_SETTINGS[key]) : Boolean(value);
    node.checked = key === 'contextMenuEnabled' ? (checked && menuGranted) : checked;
  }

  if (settingsUi.selectPeriodicInterval) {
    settingsUi.selectPeriodicInterval.value = String(settings.periodicCleanInterval || 60);
  }
  if (settingsUi.selectLogLevel) settingsUi.selectLogLevel.value = settings.logLevel || 'info';
  const effectiveLang = settings.language || 'auto';
  if (settingsUi.selectLanguage) settingsUi.selectLanguage.value = effectiveLang;
  if (effectiveLang !== getConfiguredLanguage()) {
    await initI18n();
    applyTranslationsToDOM();
  }
  if (settingsUi.selectTheme) settingsUi.selectTheme.value = settings.theme || 'system';
  if (settingsUi.selectRetention) {
    settingsUi.selectRetention.value = settings.statsHistoryRetention || 'monthly';
  }

  syncDependentToggles();
  renderedSettings = collectSettingsFromUi();
  await loadHardeningState(settings);
}

async function applyAutoCleanEnabled(enabled) {
  if (settingsUi.autoCleanEnabled) settingsUi.autoCleanEnabled.disabled = true;
  if (settingsUi.btnResumeAutoClean) settingsUi.btnResumeAutoClean.disabled = true;
  try {
    const response = await sendToBackground(Action.SET_AUTOMATIC_CLEANING_ENABLED, { enabled });
    await Promise.all([loadSettings(), refreshViews('siteData')]);
    if (!response?.success) {
      showToast(t(response?.saved ? 'options.settingsApplyFailed' : 'options.toastSaveFailed'), 5000);
      return;
    }
    showToast(t('options.toastSettingSaved'));
  } finally {
    if (settingsUi.autoCleanEnabled) settingsUi.autoCleanEnabled.disabled = false;
    if (settingsUi.btnResumeAutoClean) settingsUi.btnResumeAutoClean.disabled = false;
  }
}

settingsUi.autoCleanEnabled?.addEventListener('change', () => {
  void applyAutoCleanEnabled(Boolean(settingsUi.autoCleanEnabled.checked));
});

settingsUi.btnResumeAutoClean?.addEventListener('click', () => {
  void applyAutoCleanEnabled(true);
});

settingsUi.btnOpenShortcuts?.addEventListener('click', () => {
  try {
    void chrome.tabs?.create?.({ url: 'chrome://extensions/shortcuts' });
  } catch { /* tarayici dahili sekme acamadi */ }
});

export const debouncedSave = debounce(() => saveSettings({ key: 'cleanDelay' }));

settingsUi.rangeDelay?.addEventListener('input', () => {
  if (settingsUi.numDelay) settingsUi.numDelay.value = settingsUi.rangeDelay.value;
  debouncedSave();
});

settingsUi.numDelay?.addEventListener('input', () => {
  if (settingsUi.rangeDelay) settingsUi.rangeDelay.value = settingsUi.numDelay.value;
  debouncedSave();
});

settingsUi.numDelay?.addEventListener('change', () => syncDelayInputs(settingsUi.numDelay.value));

settingsUi.selectTheme?.addEventListener('change', () => void saveSettings({ key: 'theme', toast: 'options.toastSettingSaved' }));
settingsUi.selectPeriodicInterval?.addEventListener('change', () => void saveSettings({ key: 'periodicCleanInterval' }));
settingsUi.selectRetention?.addEventListener('change', () => void saveSettings({ key: 'statsHistoryRetention', toast: 'options.toastSettingSaved' }));
settingsUi.selectLogLevel?.addEventListener('change', () => void saveSettings({ key: 'logLevel', toast: 'options.toastSettingSaved' }));

for (const [key, id] of Object.entries(TOGGLE_SETTINGS)) {
  el(id)?.addEventListener('change', async () => {
    // Bagli kutular ANINDA eslenir.
    syncDependentToggles();
    // Sag tik menusu opsiyonel izin gerektirir; kullanici jesti burada.
    if (key === 'contextMenuEnabled' && el(id).checked) {
      const granted = await requestPermission(CONTEXT_MENUS_PERMISSION);
      if (!granted) {
        el(id).checked = false;
        showToast(t('options.toastPermissionsDenied'));
        return;
      }
    }
    await saveSettings({ key, toast: 'options.toastSettingSaved' });
  });
}


settingsUi.selectLanguage?.addEventListener('change', async (event) => {
  try { await setLanguage(event.target.value); }
  catch { await loadSettings(); showToast(t('options.toastSaveFailed')); return; }
  applyTranslationsToDOM();
  showToast(t('options.toastSettingSaved'));
  // Dil degisti: KAYITLI tum gorunumler yeniden cizilir.
  await refreshViews();
});

settingsUi.btnClearHistory?.addEventListener('click', () => openConfirm({
  titleKey: 'options.modalClearStatsHistoryTitle',
  descKey: 'options.modalClearStatsHistoryDesc',
  confirmKey: 'options.clearStatsHistoryBtn',
  onConfirm: async () => {
    const result = await sendToBackground(Action.CLEAR_STATS_HISTORY);
    if (!result?.success) { showToast(t('options.toastSaveFailed')); return; }
    await refreshViews('insights');
    showToast(t('options.toastStatsHistoryCleared'));
  }
}));

settingsUi.btnResetSettings?.addEventListener('click', () => openConfirm({
  titleKey: 'options.modalResetSettingsTitle',
  descKey: 'options.modalResetSettingsDesc',
  confirmKey: 'options.modalResetSettingsConfirm',
  onConfirm: async () => {
    const result = await sendToBackground(Action.RESET_SETTINGS);
    if (!result?.success) { showToast(t('options.toastSaveFailed')); return; }
    await loadSettings();
    const applied = await sendToBackground(Action.SETTINGS_CHANGED);
    if (!applied?.success) { showToast(t('options.settingsApplyFailed')); return; }
    showToast(t('options.toastSettingsReset'));
  }
}));

settingsUi.btnResetRules?.addEventListener('click', () => openConfirm({
  titleKey: 'options.modalResetRulesTitle',
  descKey: 'options.modalResetRulesDesc',
  confirmKey: 'options.modalResetRulesConfirm',
  onConfirm: async () => {
    const result = await sendToBackground(Action.RESET_RULES);
    if (!result?.success) { showToast(t('options.toastSaveFailed')); return; }
    await refreshViews('rules', 'unprotected');
    if (typeof CustomEvent === 'function') window.dispatchEvent?.(new CustomEvent('gt:site-data-dirty'));
    showToast(t('options.toastRulesReset'));
  }
}));

settingsUi.btnFactoryReset?.addEventListener('click', () => openConfirm({
  titleKey: 'options.modalFactoryResetTitle',
  descKey: 'options.modalFactoryResetDesc',
  confirmKey: 'options.modalFactoryResetConfirm',
  onConfirm: async () => {
    const result = await sendToBackground(Action.FACTORY_RESET);
    if (!result?.success) {
      await loadSettings();
      showToast(t(result?.preferencesRestored ? 'options.factoryResetRestored' : 'options.factoryResetIncomplete',
        { phase: result?.phase || '-', enabled: String(result?.enabled ?? '?') })
        + (result?.recoveryErrors?.length ? ` ${t('options.factoryResetRecoveryFailed')}` : ''), 7000);
      return;
    }
    await Promise.all([loadSettings(), refreshViews('rules', 'unprotected', 'stats', 'insights', 'logs', 'diagnostics')]);
    if (typeof CustomEvent === 'function') window.dispatchEvent?.(new CustomEvent('gt:site-data-dirty'));
    const applied = await sendToBackground(Action.SETTINGS_CHANGED);
    if (!applied?.success) { showToast(t('options.settingsApplyFailed')); return; }
    showToast(t('options.toastFactoryReset'));
  }
}));

// Gizlilik sertlestirme

export const HARDENING_INPUTS = () => qsa('[data-hardening]');

export async function loadHardeningState(settings = null, appliedOutcome = null) {
  const granted = await hasPermission(PRIVACY_PERMISSION);
  settingsUi.hardeningRow?.classList.toggle('hidden', granted);
  settingsUi.hardeningList?.classList.toggle('is-locked', !granted);

  const current = settings || await getSettings();
  const response = granted ? await sendToBackground(Action.APPLY_HARDENING, {}) : null;
  const browserState = response?.state?.values || {};
  const outcome = appliedOutcome || response?.outcome;

  for (const input of HARDENING_INPUTS()) {
    const key = input.dataset.hardening;
    // Tarayicidaki gercek durum onceliklidir; okunamazsa kayitli tercih.
    input.checked = browserState[key] !== undefined ? browserState[key] : Boolean(current.hardening?.[key]);

    // Ayarin gercekten degistirilebilir olup olmadigini levelOfControl belirler. 'not_controllable' (kurumsal politika) durumunda set() sessizce yutulur; kutuyu aktif bırakmak kullanicinin korunduguna inanmasina yol acar.
    const unsupported = response?.state?.unsupported?.includes(key)
      || outcome?.unsupported?.includes(key);
    const notControllable = response?.state?.notControllable?.includes(key);
    const controlledElsewhere = response?.state?.controlledElsewhere?.includes(key);
    const unverified = outcome?.unverified?.includes(key);
    // Tarayici zaten siki tutuyorsa kapatmak bir sey degistirmez; kilitle.
    const browserEnforced = response?.state?.browserEnforced?.includes(key);
    const row = input.closest('.toggle-item');
    if (unsupported) {
      row?.remove();
      continue;
    }
    input.disabled = !granted || notControllable
      || controlledElsewhere || browserEnforced;

    let noteKey = null;
    if (notControllable) noteKey = 'options.hardeningNotControllable';
    else if (controlledElsewhere) noteKey = 'options.hardeningControlledElsewhere';
    else if (browserEnforced) noteKey = 'options.hardeningBrowserEnforced';
    else if (unverified) noteKey = 'options.hardeningUnverified';

    const meta = row?.querySelector('.toggle-meta');
    const existing = meta?.querySelector('.setting-warning');
    if (noteKey && meta) {
      const text = t(noteKey);
      if (existing) existing.textContent = text;
      else meta.append(h('span', { class: 'setting-warning', text }));
    } else if (existing) {
      existing.remove();
    }
  }
}

export async function applyHardeningFromUi(input = null) {
  const hardeningPatch = input ? { [input.dataset.hardening]: input.checked } : {};
  const response = await sendToBackground(Action.APPLY_HARDENING, { hardeningPatch });
  showToast(t(response?.success ? 'options.hardeningApplied'
    : response?.outcome?.available ? 'options.hardeningPartial' : response?.error ? 'options.toastSaveFailed' : 'options.hardeningPermissionMissing'));
  await loadHardeningState(null, response?.outcome);
}

for (const input of HARDENING_INPUTS()) {
  input.addEventListener('change', () => void applyHardeningFromUi(input));
}

settingsUi.btnRequestHardening?.addEventListener('click', async () => {
  const granted = await requestPermission(PRIVACY_PERMISSION);
  if (!granted) {
    showToast(t('options.hardeningDenied'));
    return;
  }
  await applyHardeningFromUi();
});

registerView('settings', loadSettings);
