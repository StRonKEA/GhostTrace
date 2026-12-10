// GhostTrace - Popup Denetleyicisi

import { initI18n, t, getLocaleTag } from '../lib/i18n.js';
import { cleanupNotice } from '../lib/cleanup-feedback.js';
import { watchTheme } from '../ui/apply-theme.js';
import { getSettings } from '../lib/storage.js';
import { Action, sendToBackground } from '../lib/messaging.js';
import { requestCleanupScopeAccess } from '../lib/privacy.js';
import { createDomainScope } from '../lib/domain.js';
import { initSegmented, setActive, selectOne } from '../ui/segmented.js';

/** Zorunlu olmayan elementler icin guvenli erisim. */
const el = (id) => document.getElementById(id);

const ui = {
  masterToggle: el('masterToggle'),
  delayBadge: el('delayBadge'),
  pauseBtns: el('pauseBtns'),
  pausedBanner: el('pausedBanner'),
  pausedBannerText: el('pausedBannerText'),
  btnResumePopup: el('btnResumePopup'),
  btnStopExtension: el('btnStopExtension'),
  pendingBar: el('pendingBar'),
  pendingToggle: el('btnPendingToggle'),
  pendingToggleText: el('pendingToggleText'),
  pendingList: el('pendingList'),
  btnOpenOptions: el('btnOpenOptions'),
  inheritedNotice: el('inheritedNotice'),
  inheritedText: el('inheritedText'),
  btnEditInherited: el('btnEditInherited'),

  domainCard: el('domainCard'),
  internalCard: el('internalCard'),
  accessCard: el('accessCard'),
  loginBanner: el('loginBanner'),
  btnLoginProtect: el('btnLoginProtect'),
  btnLoginDismiss: el('btnLoginDismiss'),
  btnGrantAccess: el('btnGrantAccess'),
  // SINIF tabanli sorgu DEGIL, id: sinif adi yeniden tasarimda degisince sorgu sessizce null donuyordu ve eylemler Chrome'un kendi sayfalarinda gizlenmiyordu (kullanici bildirdi).
  actionsSection: el('actionsSection'),
  currentDomain: el('currentDomain'),
  statusBadge: el('statusBadge'),
  cookieCount: el('cookieCount'),
  historyCount: el('historyCount'),
  downloadCount: el('downloadCount'),
  thirdPartyCount: el('thirdPartyCount'),

  // Kapsam seridi: iki dugme, acilir menu yok.
  scopeExact: el('scopeExact'),
  scopeSubs: el('scopeSubs'),

  // Karar kartlari: TIKLANDIGI ANDA uygulanir, ayri bir "Uygula" adimi yok.
  cardProtect: el('cardProtect'),
  cardClean: el('cardClean'),
  protectOpts: el('protectOpts'),
  scopeOpts: el('scopeOpts'),
  dataLabel: el('dataLabel'),

  btnPurgeNow: el('btnPurgeNow'),
  editCookies: el('btnEditCookies'),
  decisionBlock: el('decisionBlock'),
  confirmBox: el('confirmBox'),
  confirmText: el('confirmText'),
  btnConfirmNo: el('btnConfirmNo'),
  btnConfirmYes: el('btnConfirmYes'),
  errorNotice: el('errorNotice')
};

const state = {
  domain: '',
  url: '',
  ruleType: 'default',
  rule: null,
  matchedDomain: null,
  isSubdomain: false,
  busy: false,
  hasCleanupAccess: null,
  hasHostAccess: null,
  // Koru karti hangi sureyle uygulasin.
  selectedDur: 'white',
  cleanDelay: 60,
  pausedUntil: null,
  enabled: true,
  loginDetected: false,
  pending: [],
  pendingOpen: false
};

let countdownTimer = null;

// Yardimcilar

// HATA seridi.
let hataZaman = null;

function hataGoster(message, duration = 4000) {
  if (!ui.errorNotice) return;
  ui.errorNotice.textContent = message;
  ui.errorNotice.classList.remove('hidden');
  if (hataZaman) clearTimeout(hataZaman);
  hataZaman = setTimeout(() => {
    ui.errorNotice.classList.add('hidden');
    hataZaman = null;
  }, duration);
}

// Yeni bir islem baslarken onceki hata silinmeli.
function hatayiTemizle() {
  if (!ui.errorNotice) return;
  if (hataZaman) clearTimeout(hataZaman);
  hataZaman = null;
  ui.errorNotice.classList.add('hidden');
}

/** Kalan sureyi yerelleştirilmis metne cevirir. */
function formatRemaining(expiresAt) {
  if (!expiresAt) return '';
  const diff = expiresAt - Date.now();
  if (diff <= 0) return t('popup.timeExpired');

  const minutes = Math.ceil(diff / 60000);
  if (minutes < 60) return t('popup.timeRemainingMins', { mins: minutes });

  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest > 0
    ? t('popup.timeRemainingHours', { hours, mins: rest })
    : t('popup.timeRemainingHoursOnly', { hours });
}

/** Dakikadan yerelleştirilmis sure etiketi uretir (kural icinde metin saklamayiz). */
function formatDuration(minutes) {
  if (!minutes) return t('popup.snoozeSessionShort');
  if (minutes < 60) return `${minutes} ${t('common.minutesUnit')}`;
  const hours = minutes / 60;
  return `${Number.isInteger(hours) ? hours : hours.toFixed(1)} ${t('common.hoursUnit')}`;
}

/** Islem sirasinda butonlari kilitler (cift tiklama korumasi). */
function setBusy(busy) {
  state.busy = busy;
  for (const button of [ui.scopeExact, ui.scopeSubs, ui.btnPurgeNow,
    ui.cardProtect, ui.cardClean, ui.btnLoginProtect, ui.btnLoginDismiss]) {
    if (button) button.disabled = busy;
  }
  if (!busy) applyProtectionState();
}

// Durum gosterimi

const STATUS_PRESETS = {
  white: { badge: 'badge-white', text: 'popup.statusWhite' },
  grey: { badge: 'badge-grey', text: 'popup.statusGrey' },
  temp: { badge: 'badge-temp', text: 'popup.statusTemp' },
  default: { badge: 'badge-default', text: 'popup.statusDefault' }
};

function isProtected() {
  if (state.ruleType === 'white' || state.ruleType === 'grey') return true;
  if (state.ruleType !== 'temp') return false;
  return !state.rule?.expiresAt || state.rule.expiresAt > Date.now();
}

function isFullyProtected() {
  return isProtected() && !(state.ruleType === 'white'
    && ['session', 'custom'].includes(state.rule?.keepMode));
}

function applyProtectionState() {
  for (const button of [ui.cardProtect, ui.cardClean, ui.scopeExact, ui.scopeSubs]) {
    if (button) button.disabled = state.busy || isInherited();
  }
  if (!ui.btnPurgeNow) return;
  const locked = isFullyProtected();
  ui.btnPurgeNow.disabled = locked || state.busy;
  ui.btnPurgeNow.title = locked ? t('popup.purgeProtectedTooltip') : t('popup.purgeDefaultTooltip');
  ui.btnPurgeNow.classList.toggle('disabled-protected', locked);
}

function isInherited() {
  return isProtected() && Boolean(state.matchedDomain && state.matchedDomain !== state.domain);
}

function renderStatus() {
  const preset = STATUS_PRESETS[state.ruleType] || STATUS_PRESETS.default;
  const statusText = ui.statusBadge?.querySelector('.status-text');

  // TUM className'i EZMEYIZ.
  if (ui.statusBadge) ui.statusBadge.className = `site__status ${preset.badge}`;
  if (statusText) {
    if (!state.enabled && state.ruleType === 'default') {
      if (ui.statusBadge) ui.statusBadge.className = 'site__status badge-paused';
      statusText.textContent = t('popup.statusPaused');
    } else if (state.ruleType === 'temp') {
      statusText.textContent = t('popup.statusTemp', { time: formatRemaining(state.rule?.expiresAt) || formatDuration(state.rule?.durationMinutes) });
    } else if (state.ruleType === 'white' && state.rule?.keepMode === 'custom') {
      statusText.textContent = t('popup.statusWhiteSelective', { count: state.rule.keepCookies?.length || 0 });
    } else {
      statusText.textContent = t(preset.text);
    }
  }

  // Iki secim birbirinin TAMAMLAYICISI: biri seciliyse oteki degil.
  const korunuyor = isProtected();
  ui.cardProtect?.classList.toggle('is-protect', korunuyor);
  ui.cardClean?.classList.toggle('is-clean', !korunuyor);
  ui.cardProtect?.setAttribute('aria-pressed', String(korunuyor));
  ui.cardClean?.setAttribute('aria-pressed', String(!korunuyor));

  // Sure ve kapsam yalnizca koruma acikken anlamli. "Temizle" secildiginde gosterilirse islevsiz bir kontrol olur ve belirsizlik uretir.
  // Ikisi AYRI kapsayici: kapsam sure kutusunun DISINDA duruyor ki o kutunun
  // "Ne kadar sureyle" basliginin kapsamina girmesin.
  const inherited = isInherited();
  ui.scopeOpts?.classList.toggle('hidden', !korunuyor || inherited);
  ui.protectOpts?.classList.toggle('hidden', !korunuyor || inherited);
  ui.editCookies?.classList.toggle('hidden', state.ruleType !== 'white' || inherited);
  ui.inheritedNotice?.classList.toggle('hidden', !inherited);
  if (ui.inheritedText) ui.inheritedText.textContent = inherited
    ? t('popup.inheritedProtection', { domain: state.matchedDomain }) : '';

  // Veri tablosunun basligi duruma gore degisir: korunan veri mi, silinecek veri mi?
  if (ui.dataLabel) {
    ui.dataLabel.textContent = t(korunuyor ? 'popup.dataLabelKept' : 'popup.dataLabel');
  }

  const purgeText = ui.btnPurgeNow?.querySelector('.btn-text');
  if (purgeText) {
    purgeText.textContent = t('popup.purgeNowBtn');
  }

  // Mevcut kuraldan secili sureyi turet; koruma kapaliysa varsayilan 'white'a don.
  if (korunuyor) {
    state.selectedDur = state.ruleType === 'white' ? 'white'
      : state.ruleType === 'grey' ? 'session'
        : String(state.rule?.durationMinutes || 60);
  } else {
    state.selectedDur = 'white';
  }
  for (const dugme of document.querySelectorAll('.durseg__b[data-dur]')) {
    setActive(dugme, dugme.dataset.dur === state.selectedDur);
  }

  // Kapsam seridinde hangi segment secili?
  const altDahil = state.rule?.subdomains === true;
  setActive(ui.scopeExact, !altDahil);
  setActive(ui.scopeSubs, altDahil);

  applyProtectionState();
  ui.loginBanner?.classList.toggle('hidden', !state.loginDetected || korunuyor || inherited);
}

// Veri yukleme

// Sayilari yazan TEK yer: hem ilk yukleme hem canli tazeleme buradan geciyor.
function yazMetrikler(info) {
  // `.is-zero` CSS'te tanimliydi ama HIC uygulanmiyordu: sifir sayilar dolu
  // sayilarla ayni guclukte okunuyordu. Solukluk bu arayuzde "burada hicbir
  // sey yok" demek (options/tabs/logs.js ayni sinifi kullaniyor).
  const yaz = (node, value) => {
    if (!node) return;
    const n = Number(value ?? 0);
    node.textContent = String(n);
    node.classList.toggle('is-zero', n === 0);
  };
  yaz(ui.cookieCount, info.cookieCount);
  yaz(ui.historyCount, info.historyCount);
  yaz(ui.downloadCount, info.downloadCount);
  // Onay penceresine KATILMAZ (bkz. onayiAc): bu sayi silinecek iz sayisi degil.
  yaz(ui.thirdPartyCount, info.thirdPartyCount);
}

// Sayilari sayfa yenilemeden tazeler; onay acikken dokunulmaz.
async function refreshMetrics() {
  if (bekleyenEylem !== null || state.busy) return;

  const info = await sendToBackground(Action.GET_ACTIVE_TAB_INFO);
  if (!info?.success) return;
  if (info.isInternal || info.isIncognito) { await loadActiveTab(info); return; }

  // Sekme, kural, erisim veya ana ayar degistiyse tum paneli tazele.
  if (info.domain !== state.domain || info.ruleType !== state.ruleType
    || info.hasCleanupAccess !== state.hasCleanupAccess || info.hasHostAccess !== state.hasHostAccess
    || (info.matchedDomain || info.rule?.domain || null) !== state.matchedDomain
    || JSON.stringify(info.rule || null) !== JSON.stringify(state.rule)
    || (info.enabled !== undefined && info.enabled !== state.enabled)
    || (info.pausedUntil !== undefined && info.pausedUntil !== state.pausedUntil)
    || (info.cleanDelay !== undefined && info.cleanDelay !== state.cleanDelay)
    || Boolean(info.loginDetected) !== state.loginDetected) {
    await loadActiveTab(info);
    return;
  }
  yazMetrikler(info);
}

function renderPauseBanner() {
  if (ui.pauseBtns) ui.pauseBtns.classList.toggle('hidden', !state.enabled);
  if (ui.pausedBanner) ui.pausedBanner.classList.toggle('hidden', state.enabled);
  if (!state.enabled) {
    const hasTimer = state.pausedUntil && state.pausedUntil > Date.now();
    const label = hasTimer
      ? t('popup.pausedBadge', {
        time: formatRemaining(state.pausedUntil) || formatDuration(Math.ceil((state.pausedUntil - Date.now()) / 60000))
      })
      : t('popup.stoppedBanner');
    if (ui.pausedBannerText) ui.pausedBannerText.textContent = label;
    if (ui.delayBadge) {
      ui.delayBadge.textContent = hasTimer ? label : t('popup.stoppedBadge');
    }
    return;
  }
  if (!ui.delayBadge) return;
  const gecikme = Number.isFinite(Number(state.cleanDelay)) ? Number(state.cleanDelay) : null;
  ui.delayBadge.textContent = gecikme === null ? ''
    : gecikme === 0 ? t('common.instant')
      : t('common.delayBadge', { delay: gecikme });
}

const inFlightPending = new Set();

function renderPendingQueue() {
  if (!ui.pendingBar || !ui.pendingList) return;
  const items = state.pending;
  ui.pendingBar.classList.toggle('hidden', items.length === 0);
  if (items.length === 0) {
    state.pendingOpen = false;
    ui.pendingToggle?.setAttribute('aria-expanded', 'false');
    ui.pendingList.classList.add('hidden');
    ui.pendingList.dataset.keys = '';
    ui.pendingList.replaceChildren();
    return;
  }

  if (ui.pendingToggleText) {
    ui.pendingToggleText.textContent = t('popup.pendingToggle', { count: items.length });
  }
  ui.pendingToggle?.setAttribute('aria-expanded', String(state.pendingOpen));
  ui.pendingList.classList.toggle('hidden', !state.pendingOpen);
  if (!state.pendingOpen) return;

  const keys = items.map(item => `${item.kind}:${item.domain}`).join('|');
  if (ui.pendingList.dataset.keys === keys && ui.pendingList.children.length === items.length) {
    items.forEach((item, index) => {
      const row = ui.pendingList.children[index];
      const key = `${item.kind}:${item.domain}`;
      const locked = inFlightPending.has(key);
      const [, eta, acts] = row.children;
      if (eta) {
        const secs = Math.max(0, Math.ceil((item.scheduledTime - Date.now()) / 1000));
        eta.textContent = t('popup.pendingSeconds', { secs });
      }
      for (const btn of acts?.children || []) btn.disabled = locked;
    });
    return;
  }

  const frag = document.createDocumentFragment();
  for (const item of items) {
    const key = `${item.kind}:${item.domain}`;
    const locked = inFlightPending.has(key);
    const row = document.createElement('div');
    row.className = 'pending__row';

    const dom = document.createElement('span');
    dom.className = 'pending__dom';
    dom.textContent = item.domain;
    dom.title = item.domain;

    const eta = document.createElement('span');
    eta.className = 'pending__eta';
    const secs = Math.max(0, Math.ceil((item.scheduledTime - Date.now()) / 1000));
    eta.textContent = t('popup.pendingSeconds', { secs });

    const acts = document.createElement('span');
    acts.className = 'pending__acts';

    const runBtn = document.createElement('button');
    runBtn.type = 'button';
    runBtn.className = 'pending__btn pending__btn--danger';
    runBtn.textContent = t('popup.pendingRunNow');
    runBtn.disabled = locked;

    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'pending__btn';
    cancelBtn.textContent = t('popup.pendingCancel');
    cancelBtn.disabled = locked;

    runBtn.addEventListener('click', async () => {
      inFlightPending.add(key);
      runBtn.disabled = true;
      cancelBtn.disabled = true;
      try {
        const res = await sendToBackground(Action.RUN_PENDING_PURGE_NOW, { domain: item.domain, kind: item.kind });
        if (!res?.success) hataGoster(t('popup.toastPurgeError'));
        await loadActiveTab();
        await refreshPendingQueue();
      } finally {
        inFlightPending.delete(key);
        renderPendingQueue();
      }
    });

    cancelBtn.addEventListener('click', async () => {
      inFlightPending.add(key);
      runBtn.disabled = true;
      cancelBtn.disabled = true;
      try {
        const res = await sendToBackground(Action.CANCEL_PENDING_PURGE, { domain: item.domain });
        if (!res?.success) hataGoster(t('popup.toastSettingsError'));
        await refreshPendingQueue();
      } finally {
        inFlightPending.delete(key);
        renderPendingQueue();
      }
    });

    acts.append(runBtn, cancelBtn);
    row.append(dom, eta, acts);
    frag.append(row);
  }
  ui.pendingList.dataset.keys = keys;
  ui.pendingList.replaceChildren(frag);
}

async function refreshPendingQueue() {
  const res = await sendToBackground(Action.GET_PENDING_PURGES);
  state.pending = res?.success && Array.isArray(res.items) ? res.items : [];
  renderPendingQueue();
}

async function loadActiveTab(preloadedInfo = null) {
  const info = preloadedInfo || await sendToBackground(Action.GET_ACTIVE_TAB_INFO);

  if (!info?.success) {
    if (ui.currentDomain) ui.currentDomain.textContent = t('popup.tabReadError');
    return;
  }

  state.enabled = info.enabled !== false;
  state.pausedUntil = info.pausedUntil || null;
  state.cleanDelay = Number.isFinite(Number(info.cleanDelay)) ? Number(info.cleanDelay) : null;
  if (ui.masterToggle) ui.masterToggle.checked = state.enabled;
  renderPauseBanner();
  void refreshPendingQueue();

  // Gizli pencere veya ic tarayici sayfasi: temizlik islemleri sunulmaz.
  if (info.isIncognito || info.isInternal) {
    state.domain = ''; state.url = ''; state.loginDetected = false; onayiKapat();
    ui.domainCard?.classList.add('hidden');
    ui.actionsSection?.classList.add('hidden');
    ui.accessCard?.classList.add('hidden');
    ui.loginBanner?.classList.add('hidden');
    ui.internalCard?.classList.remove('hidden');
    const title = ui.internalCard?.querySelector('strong');
    const desc = ui.internalCard?.querySelector('p');
    if (title) title.textContent = t(info.isIncognito ? 'popup.incognitoTitle' : 'popup.internalPageTitle');
    if (desc) desc.textContent = t(info.isIncognito ? 'popup.incognitoDesc' : 'popup.internalPageDesc');
    return;
  }

  // Site erisimi kisitliysa iz sayilari GUVENILMEZ ve temizlik calismaz.
  state.hasCleanupAccess = info.hasCleanupAccess;
  state.hasHostAccess = info.hasHostAccess;
  if (info.hasHostAccess === false || info.hasCleanupAccess === false) {
    state.url = info.url || '';
    state.domain = info.domain || '';
    state.loginDetected = false;
    onayiKapat();
    const description = ui.accessCard?.querySelector('p');
    if (description) description.textContent = t('popup.cleanupScopeAccessDesc');
    ui.domainCard?.classList.add('hidden');
    ui.actionsSection?.classList.add('hidden');
    ui.internalCard?.classList.add('hidden');
    ui.loginBanner?.classList.add('hidden');
    ui.accessCard?.classList.remove('hidden');
    return;
  }

  ui.domainCard?.classList.remove('hidden');
  ui.actionsSection?.classList.remove('hidden');
  ui.internalCard?.classList.add('hidden');
  ui.accessCard?.classList.add('hidden');

  state.domain = info.domain || '';
  state.url = info.url || '';
  state.ruleType = info.ruleType || 'default';
  state.rule = info.rule || null;
  state.matchedDomain = info.matchedDomain || info.rule?.domain || null;
  state.isSubdomain = Boolean(info.isSubdomain);
  state.loginDetected = Boolean(info.loginDetected);

  if (ui.currentDomain) {
    ui.currentDomain.textContent = state.domain;
    ui.currentDomain.title = info.url || state.domain;
  }
  yazMetrikler(info);

  // Kapsam seridi etiketleri.
  if (ui.scopeExact) {
    ui.scopeExact.textContent = t(state.isSubdomain ? 'options.scopeSubdomain' : 'options.scopeExact');
    ui.scopeExact.title = t('popup.whitelistExactDesc');
  }
  if (ui.scopeSubs) {
    ui.scopeSubs.textContent = t(state.isSubdomain ? 'options.scopeSubdomainAll' : 'options.scopeAll');
    ui.scopeSubs.title = state.isSubdomain
      ? t('popup.whitelistSubDisabledDesc', { domain: state.domain })
      : t('popup.whitelistSubDesc', { domain: state.domain });
  }

  renderStatus();
  const cleanup = info.lastCleanup;
  const resultNode = document.getElementById('cleanupResult');
  const statusKeys = {
    complete: 'popup.cleanup_complete', pending: 'popup.cleanup_pending',
    partial: 'popup.cleanup_partial', deferred: 'popup.cleanup_deferred',
    limited: 'popup.cleanup_limited', access: 'popup.cleanup_access',
    protected: 'popup.cleanup_protected'
  };
  if (resultNode) resultNode.textContent = cleanup
    ? `${t(statusKeys[cleanup.status] || statusKeys.partial)} · ${t('popup.cleanupCounts', cleanup)}` : '';
}

// Eylemler

async function setRule(type, options) {
  hatayiTemizle();
  if (!state.domain || state.busy || isInherited()) return;
  setBusy(true);

  const response = await sendToBackground(Action.SET_RULE, { domain: state.domain, type, options });
  setBusy(false);

  if (response?.success) {
    await loadActiveTab();
  } else {
    renderStatus();
    if (response?.error === 'INVALID_DOMAIN') {
      // Popup'ta alan adi aktif sekmeden geldigi icin bu neredeyse imkansiz.
      hataGoster(t('popup.toastInvalidDomain'));
    } else {
      hataGoster(t('popup.toastRuleSaveFailed'));
    }
  }
}

/** Yalnizca kapsami degistirir; kural turunu ve suresini KORUR. */
async function setScope(subdomains) {
  hatayiTemizle();
  if (!state.domain || state.busy || isInherited()) return;
  setBusy(true);

  const response = await sendToBackground(Action.SET_RULE_SCOPE, { domain: state.domain, subdomains });
  setBusy(false);

  if (response?.success) {
    await loadActiveTab();
  } else {
    hataGoster(t('popup.toastRuleSaveFailed'));
  }
}

async function removeRule() {
  hatayiTemizle();
  if (!state.domain || state.busy || isInherited()) return;
  setBusy(true);

  const response = await sendToBackground(Action.DELETE_RULE, { domain: state.domain });
  setBusy(false);

  if (response?.success) {
    await loadActiveTab();
  } else {
    hataGoster(t('popup.toastSettingsError'));
  }
}

// Olay baglantilari

async function toggleExtensionEnabled(enabled) {
  hatayiTemizle();
  for (const ctrl of [ui.masterToggle, ui.btnStopExtension, ui.btnResumePopup]) {
    if (ctrl) ctrl.disabled = true;
  }
  try {
    const response = await sendToBackground(Action.SET_AUTOMATIC_CLEANING_ENABLED, { enabled });

    if (!response?.success) {
      const resolved = response?.saved ? response.enabled !== false : !enabled;
      if (ui.masterToggle) ui.masterToggle.checked = resolved;
      if (response?.saved) {
        state.enabled = resolved;
        state.pausedUntil = null;
        renderPauseBanner();
        renderStatus();
      }
      hataGoster(t('popup.toastSettingsError'));
      return;
    }
    state.enabled = enabled;
    state.pausedUntil = null;
    if (ui.masterToggle) ui.masterToggle.checked = enabled;
    renderPauseBanner();
    renderStatus();
  } finally {
    for (const ctrl of [ui.masterToggle, ui.btnStopExtension, ui.btnResumePopup]) {
      if (ctrl) ctrl.disabled = false;
    }
  }
}

ui.masterToggle?.addEventListener('change', () => {
  void toggleExtensionEnabled(ui.masterToggle.checked);
});

ui.btnStopExtension?.addEventListener('click', () => {
  if (state.busy) return;
  void toggleExtensionEnabled(false);
});

ui.btnResumePopup?.addEventListener('click', () => {
  if (state.busy) return;
  void toggleExtensionEnabled(true);
});

for (const btn of document.querySelectorAll('.pausegrp__b[data-pause]')) {
  btn.addEventListener('click', async () => {
    const minutes = Number(btn.dataset.pause);
    if (!minutes || state.busy) return;
    hatayiTemizle();
    setBusy(true);
    try {
      const response = await sendToBackground(Action.PAUSE_CLEANING, { minutes });
      if (!response?.success) {
        hataGoster(t('popup.toastSettingsError'));
        return;
      }
      await loadActiveTab();
    } finally {
      setBusy(false);
    }
  });
}

ui.pendingToggle?.addEventListener('click', () => {
  state.pendingOpen = !state.pendingOpen;
  renderPendingQueue();
});

ui.btnGrantAccess?.addEventListener('click', async () => {
  if (!state.url) return;
  const granted = await requestCleanupScopeAccess(createDomainScope(state.url));
  if (granted) {
    await loadActiveTab();
  } else {
    hataGoster(t('popup.noAccessDenied'));
  }
});

ui.btnEditInherited?.addEventListener('click', async () => {
  if (!isInherited() || state.busy) return;
  try {
    await chrome.tabs.create({ url: chrome.runtime.getURL(
      `options/options.html?rule=${encodeURIComponent(state.matchedDomain)}#rules-tab`) });
  } catch {
    hataGoster(t('popup.toastSettingsError'));
  }
});

ui.editCookies?.addEventListener('click', async () => {
  if (!state.domain || state.busy) return;
  try {
    await chrome.tabs.create({ url: chrome.runtime.getURL(
      `options/options.html?rule=${encodeURIComponent(state.domain)}#rules-tab`) });
  } catch {
    hataGoster(t('popup.toastSettingsError'));
  }
});

ui.btnOpenOptions?.addEventListener('click', () => {
  if (chrome.runtime.openOptionsPage) {
    chrome.runtime.openOptionsPage();
  } else {
    window.open(chrome.runtime.getURL('options/options.html'));
  }
});

// Kapsam seridi YALNIZCA kapsami degistirir, kural TURUNU degil: eskiden kapsamla oynamak korumayi kaldiriyor ya da gecici izni kalici beyaz listeye ceviriyordu.
ui.scopeExact?.addEventListener('click', () => {
  if (state.rule?.subdomains === false) return; // zaten secili
  void setScope(false);
});

ui.scopeSubs?.addEventListener('click', () => {
  // Alt alan adinda da secilebilir: kapsam kuralin KENDI dallaridir (x.mail.google.com), kardes ve ust alan adi hicbir kosulda dahil degil.
  if (state.rule?.subdomains === true) return; // zaten secili
  void setScope(true);
});

// KARAR: iki secim, tiklandigi ANDA uygulanir

/** Secili sureyi bir SET_RULE cagrisina cevirir. */
function sureyiKuralaCevir() {
  if (state.selectedDur === 'white') {
    return { type: 'white', options: {} };
  }
  if (state.selectedDur === 'session') {
    return { type: 'grey', options: {} };
  }
  const dk = Number(state.selectedDur) || 60;
  return { type: 'temp', options: { durationMinutes: dk } };
}

ui.cardProtect?.addEventListener('click', async () => {
  if (!state.domain || state.busy) return;
  const k = sureyiKuralaCevir();
  // Kapsam ve beyaz liste secici cerez ayarlari korunur.
  const options = { ...k.options, subdomains: state.rule?.subdomains };
  if (k.type === 'white' && state.ruleType === 'white' && state.rule) {
    options.keepMode = state.rule.keepMode;
    options.keepCookies = state.rule.keepCookies;
  }
  await setRule(k.type, options);
});

ui.cardClean?.addEventListener('click', () => {
  if (!state.domain || state.busy || isInherited()) return;
  // Kural yoksa zaten temizlenecek durumdadir; gereksiz cagri yapma.
  if (state.ruleType === 'default') return;
  // KORUMAYI KALDIRIYOR -> onay sart.
  onayiAc('unprotect');
});

// Sure seridi: secimi degistirir ve site ZATEN korumadaysa hemen uygular.
const durDugmeleri = document.querySelectorAll('.durseg__b[data-dur]');
for (const dugme of durDugmeleri) {
  dugme.addEventListener('click', async () => {
    if (state.busy) return;
    state.selectedDur = dugme.dataset.dur;
    selectOne(durDugmeleri, dugme);
    if (isProtected()) ui.cardProtect?.click();
  });
}

// "Yalnizca gecmisi sil" popup'tan KALDIRILDI: ayni islem
// Ayarlar > Site verileri'nde site basina duruyor. Onay akisinin 'history'
// dali da onunla birlikte gitti.

// ONAY: yikici eylem once sorar.

async function silmeyiUygula() {
  if (!state.domain || state.busy) return;
  if (isFullyProtected()) {
    hataGoster(t('popup.toastPurgeProtectedError'));
    return;
  }

  setBusy(true);
  const response = await sendToBackground(Action.PURGE_DOMAIN, { domain: state.url || state.domain });
  setBusy(false);

  const notice = cleanupNotice(response);
  if (notice && !response?.protected) {
    await loadActiveTab();
    hataGoster(notice, 7000);
    return;
  }
  if (response?.success) {
    await loadActiveTab();
  } else if (response?.protected) {
    hataGoster(t('popup.toastPurgeProtectedError'));
  } else if (response?.error === 'NO_HOST_ACCESS') {
    // Erisim panel acikken kaldirilmis olabilir.
    hataGoster(t('popup.toastPurgeNoAccess'), 5000);
    await loadActiveTab();
  } else {
    hataGoster(t('popup.toastPurgeError'));
  }
}

let confirmReturnFocus = null;

function onayiKapat() {
  bekleyenEylem = null;
  ui.confirmBox?.classList.add('hidden');
  ui.decisionBlock?.classList.remove('hidden');
  if (ui.decisionBlock) ui.decisionBlock.inert = false;
  confirmReturnFocus?.focus?.();
  confirmReturnFocus = null;
}

/** Onaylandiginda calisacak islem. Pencere tek, eylem degisken. */
let bekleyenEylem = null;

function onayiAc(tur) {
  if (!ui.confirmBox) return;
  bekleyenEylem = tur;
  confirmReturnFocus = document.activeElement;
  // Sonuc metni EKRANDAKI sayilardan kurulur: bos bir "Emin misiniz?" neyi kaybedecegini soylemez.
  const parcalar = [];
  const say = (id, anahtar) => {
    const n = Number(el(id)?.textContent || 0);
    if (n > 0) parcalar.push(`${n} ${t(anahtar)}`);
  };
  say('cookieCount', 'common.cookies');
  say('historyCount', 'common.history');
  say('downloadCount', 'common.downloads');

  const confirmHead = ui.confirmBox.querySelector('.confirm__h');
  if (confirmHead) {
    confirmHead.textContent = t(tur === 'unprotect' ? 'popup.confirmUnprotectTitle' : 'popup.confirmTitle');
  }
  if (ui.btnConfirmYes) {
    ui.btnConfirmYes.textContent = t(tur === 'unprotect' ? 'popup.confirmUnprotectYes' : 'popup.confirmYes');
  }
  if (ui.confirmText) {
    // Her eylem KENDI sonucunu anlatir.
    if (tur === 'unprotect') {
      ui.confirmText.textContent = t('popup.confirmUnprotect', { domain: state.domain });
    } else {
      ui.confirmText.textContent = parcalar.length
        ? t('popup.confirmWithData', { list: parcalar.join(', '), domain: state.domain })
        : t('popup.confirmNoData', { domain: state.domain });
    }
  }
  ui.decisionBlock?.classList.add('hidden');
  if (ui.decisionBlock) ui.decisionBlock.inert = true;
  ui.confirmBox.classList.remove('hidden');
  ui.btnConfirmNo?.focus?.();
}

ui.btnPurgeNow?.addEventListener('click', () => {
  if (!state.domain || state.busy) return;
  onayiAc('purge');
});

ui.btnConfirmNo?.addEventListener('click', onayiKapat);

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && bekleyenEylem !== null) {
    event.preventDefault();
    onayiKapat();
  }
});

ui.btnConfirmYes?.addEventListener('click', async () => {
  const tur = bekleyenEylem;
  onayiKapat();
  if (tur === 'unprotect') await removeRule();
  else if (tur === 'purge') await silmeyiUygula();
});

ui.btnLoginProtect?.addEventListener('click', async () => {
  if (!state.domain || state.busy) return;
  onayiKapat();
  await setRule('white', { subdomains: !state.isSubdomain });
});

ui.btnLoginDismiss?.addEventListener('click', async () => {
  if (!state.domain) return;
  state.loginDetected = false;
  ui.loginBanner?.classList.add('hidden');
  await sendToBackground(Action.DISMISS_LOGIN_SUGGESTION, { domain: state.domain });
});


// Canli geri sayim

// Sayilar her tikta degil iki tikta bir tazelenir: getTraceMetrics cerez,
// gecmis ve indirme sorgusu yapiyor, saniyede bir kosmasinin karsiligi yok.
const METRIK_TIK = 2;
let tikSayaci = 0;

function startCountdown() {
  if (countdownTimer) clearInterval(countdownTimer);
  countdownTimer = setInterval(() => {
    // Sayi tazelemesi geri saymanin ONUNDE: asagidaki erken donusler yalnizca
    // gecici izin sayacini ilgilendiriyor, sayilari degil.
    tikSayaci++;
    if (tikSayaci % METRIK_TIK === 0) {
      void refreshMetrics();
      void refreshPendingQueue();
    } else if (state.pendingOpen) {
      renderPendingQueue();
    }
    if (!state.enabled && state.pausedUntil) {
      if (state.pausedUntil <= Date.now()) {
        if (!state.busy && bekleyenEylem === null) void loadActiveTab();
      } else {
        renderPauseBanner();
      }
    }

    if (state.ruleType !== 'temp' || !state.rule?.expiresAt) return;
    if (state.rule.expiresAt <= Date.now()) {
      if (!state.busy && bekleyenEylem === null) void loadActiveTab();
      return;
    }
    renderStatus();
  }, 1000);
}

window.addEventListener('pagehide', () => {
  if (countdownTimer) clearInterval(countdownTimer);
  if (hataZaman) clearTimeout(hataZaman);
}, { once: true });

// Baslangic

(async function init() {
  // Tema ILK is: ceviri yuklenirken yanlis temada yanip sonmemeli.
  await watchTheme(getSettings);

  await initI18n();
  document.documentElement.lang = getLocaleTag().slice(0, 2);
  // renderStatus() segment dugmelerini zaten yaziyor ama HER yoldan gecmiyor:
  // dahili sayfa / gizli pencere / erisim kisitli durumlarinda loadActiveTab
  // erken donuyor ve dugmeler aria-pressed'siz kaliyordu (olculdu).
  initSegmented();
  await loadActiveTab();
  startCountdown();
})();
