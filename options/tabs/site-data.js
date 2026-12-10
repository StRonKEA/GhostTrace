// GhostTrace - Site verileri sekmesi

import { extractHostname } from '../../lib/domain.js';
import { t } from '../../lib/i18n.js';
import { cleanupNotice } from '../../lib/cleanup-feedback.js';
import { Action, sendToBackground } from '../../lib/messaging.js';
import { RuleType } from '../../lib/rules.js';
import { getSettings } from '../../lib/storage.js';
import { badge, el, h, icon, qsa } from '../ui/dom.js';
import { formatBytes, formatRemaining } from '../ui/format.js';
import { refreshViews, registerView } from '../ui/refresh.js';
import { openConfirm, showToast, showToastWithUndo } from '../ui/toast.js';
import { bindSearchInput } from '../ui/util.js';
import { openSiteModal } from './cookie-modal.js';
import { selectOne } from '../../ui/segmented.js';

// Site verileri sekmesi

export const siteUi = {
  onboardingBanner: el('onboardingBanner'),
  onboardingBannerText: el('onboardingBannerText'),
  onboardingBannerBtnText: el('onboardingBannerBtnText'),
  btnCompleteOnboarding: el('btnCompleteOnboarding'),
  tableBody: el('siteDataTableBody'),
  emptyState: el('emptySiteDataState'),
  truncatedNote: el('siteDataTruncatedNote'),
  btnRefresh: el('btnRefreshSiteData'),
  btnPurgeSelected: el('btnPurgeSelected'),
  txtPurgeSelected: el('txtPurgeSelected'),
  btnProtectSelected: el('btnProtectSelected'),
  txtProtectSelected: el('txtProtectSelected'),
  btnPurgeThirdParty: el('btnPurgeThirdParty'),
  btnPurgeAll: el('btnPurgeAllNonWhitelisted'),
  search: el('inputSearchSiteData'),
  clearSearch: el('btnClearSearchSiteData'),
  selectAll: el('checkSelectAllSites'),
  counts: {
    all: el('countSiteAll'),
    direct: el('countSiteDirect'),
    third_party: el('countSiteThirdParty'),
    default: el('countSiteDefault'),
    white: el('countSiteWhite'),
    grey: el('countSiteGrey'),
    temp: el('countSiteTemp')
  }
};

export const siteState = {
  list: [], selected: new Set(), filter: 'all', query: '', columns: 8,
  sortBy: 'totalTraces', sortDir: 'desc',
  // Liste HIC yuklenmedi mi, yoksa yuklendi ve BOS mu?
  loaded: false,
  extensionEnabled: true,
  onboardingPending: false
};

export function filteredSites() {
  const { filter, query, sortBy, sortDir } = siteState;
  const dir = sortDir === 'asc' ? 1 : -1;
  const cleanQuery = query.trim().toLowerCase();
  const punyQuery = cleanQuery ? extractHostname(cleanQuery) : '';
  return siteState.list
    .filter(item => {
      if (filter === 'all') return true;
      if (filter === 'direct' || filter === 'third_party') return item.category === filter;
      return item.ruleType === filter;
    })
    .filter(item => !cleanQuery
      || item.domain.includes(cleanQuery)
      || (punyQuery && item.domain.includes(punyQuery)))
    .sort((a, b) => {
      if (sortBy === 'domain' || sortBy === 'ruleType') {
        return dir * String(a[sortBy] || '').localeCompare(String(b[sortBy] || ''));
      }
      const valA = sortBy === 'requestCount' ? (a.downloadCount || a.requestCount || 0) : (a[sortBy] || 0);
      const valB = sortBy === 'requestCount' ? (b.downloadCount || b.requestCount || 0) : (b[sortBy] || 0);
      return dir * (valA - valB) || (b.totalTraces - a.totalTraces);
    });
}

export function updateSelectionUi() {
  const count = siteState.selected.size;
  if (siteUi.txtPurgeSelected) siteUi.txtPurgeSelected.textContent = t('options.btnPurgeSelected', { count });
  // IPUCU da parametre ister: data-i18n-title gecemez, ham {count} gosterirdi.
  if (siteUi.btnPurgeSelected) siteUi.btnPurgeSelected.title = t('options.btnPurgeSelected', { count });
  if (siteUi.btnPurgeSelected) siteUi.btnPurgeSelected.disabled = count === 0;
  if (siteUi.txtProtectSelected) siteUi.txtProtectSelected.textContent = t('options.btnProtectSelected', { count });
  if (siteUi.btnProtectSelected) {
    siteUi.btnProtectSelected.title = t('options.btnProtectSelected', { count });
    siteUi.btnProtectSelected.disabled = count === 0;
  }

  const visible = filteredSites();
  if (siteUi.selectAll) {
    siteUi.selectAll.checked = visible.length > 0 && visible.every(item => siteState.selected.has(item.domain));
  }
}

export function traceCell(value, unitKey = null, extraClass = 'trace-active') {
  if (!value) return h('td', { class: 'cell-center' }, h('span', { class: 'trace-empty', text: '—' }));
  const label = unitKey ? `${value} ${t(unitKey)}` : String(value);
  return h('td', { class: 'cell-center' },
    h('span', { class: `trace-count-badge ${extraClass}`, text: label, title: label }));
}

/** "~1,2 KB" eki; bayt olculmediyse bos dize. */
function sizeSuffix(bytes) {
  return bytes > 0 ? `, ~${formatBytes(bytes)}` : '';
}

/** Temizlik sonrasi listeyi ve istatistigi tazeler. */
async function afterPurge() {
  await Promise.all([loadSiteData(), refreshViews('stats', 'insights')]);
}

const RULE_BADGES = {
  white: ['tag-white', 'options.badgeWhiteRule'],
  grey: ['tag-grey', 'options.badgeGreyRule'],
  temp: ['tag-temp', 'options.tagTemp'],
  default: ['tag-default', 'options.badgeDefaultRule']
};

function selectionCell(item) {
  const checkbox = h('input', {
    type: 'checkbox',
    class: 'site-checkbox item-checkbox',
    checked: siteState.selected.has(item.domain),
    attrs: { 'aria-label': item.domain },
    on: {
      change: () => {
        if (checkbox.checked) siteState.selected.add(item.domain);
        else siteState.selected.delete(item.domain);
        updateSelectionUi();
      }
    }
  });
  return h('td', { class: 'cell-center' }, checkbox);
}

/** Kaynak ipucunda kac ana site YAZIYLA gosterilir. */
const GORUNEN_KAYNAK_SAYISI = 2;

function domainCell(item) {
  // Sutun darsa ad KESILIR (bkz. .domain-code); tam hali ipucunda kalmali.
  const cell = h('td', {}, h('button', {
    type: 'button',
    class: 'domain-code domain-link',
    text: item.domain,
    title: item.domain,
    on: { click: () => openSiteModal(item.domain) }
  }));
  if (item.category === 'third_party' && item.parentSites?.length) {
    const hepsi = item.parentSites;
    const gorunen = hepsi.slice(0, GORUNEN_KAYNAK_SAYISI);
    const kalan = hepsi.length - gorunen.length;
    cell.append(h('div', {
      class: 'parent-site-hint',
      // Tam liste her zaman ipucunda: kirpma bilgi kaybettirmemeli.
      title: t('options.sourceHint', { sources: hepsi.join(', ') }),
      text: kalan > 0
        ? t('options.sourceHintMore', { sources: gorunen.join(', '), count: kalan })
        : t('options.sourceHint', { sources: gorunen.join(', ') })
    }));
  }
  if (item.storageBytes > 0) {
    cell.append(h('div', {
      class: 'parent-site-hint',
      text: t('options.storageSizeHint', { size: formatBytes(item.storageBytes) })
    }));
  }
  return cell;
}

function categoryCell(item) {
  const third = item.category === 'third_party';
  return h('td', {}, badge(
    third ? 'tag-tracker' : 'tag-direct',
    t(third ? 'options.badgeTracker' : 'options.badgeDirect'),
    t(third ? 'options.badgeTrackerTooltip' : 'options.badgeDirectTooltip')
  ));
}

/** Yalnizca gecmisi temizle (beyaz listedeki site icin). */
function purgeHistoryButton(item) {
  return h('button', {
    class: 'btn-warning-sm btn-purge-history',
    title: t('options.purgeHistoryOnlyTooltip'),
    on: {
      click: () => openConfirm({
        titleKey: 'options.modalPurgeHistoryTitle',
        descKey: 'options.modalPurgeHistoryDesc',
        confirmKey: 'options.modalPurgeHistoryConfirm',
        params: { domain: item.domain },
        onConfirm: async () => {
          const res = await sendToBackground(Action.PURGE_DOMAIN_HISTORY_ONLY, { domain: item.domain });
          if (await showIncompleteCleanup(res)) return;
          if (!res?.success) return showToast(purgeErrorText(res, item.domain), 5000);
          showToast(t('options.toastHistoryPurged', {
            domain: item.domain, count: res.history, size: sizeSuffix(res.bytes)
          }));
          await afterPurge();
        }
      })
    }
  }, [icon('clock'), h('span', { text: t('options.purgeHistoryOnlyBtn') })]);
}

/** Siteyi tamamen temizle. */
function purgeSiteButton(item) {
  return h('button', {
    class: 'btn-danger-sm btn-purge-site',
    title: t('options.purgeSiteTooltip'),
    on: {
      click: () => openConfirm({
        titleKey: 'options.modalPurgeDomainTitle',
        descKey: 'options.modalPurgeDomainDesc',
        confirmKey: 'options.modalPurgeDomainConfirm',
        params: { domain: item.domain },
        onConfirm: async () => {
          const res = await sendToBackground(Action.PURGE_DOMAIN, { domain: item.domain });
          if (await showIncompleteCleanup(res)) return;
          if (!res?.success) return showToast(purgeErrorText(res, item.domain), 5000);
          showToast(t('options.toastDomainPurged', {
            domain: item.domain, cookies: res.cookies, history: res.history,
            size: sizeSuffix(res.bytes)
          }));
          siteState.selected.delete(item.domain);
          await afterPurge();
        }
      })
    }
  }, [icon('trash'), h('span', { text: t('options.purgeSiteBtn') })]);
}

/** Basarisiz temizligin sebebini soyler. */
async function showIncompleteCleanup(result) {
  const notice = cleanupNotice(result);
  if (!notice) return false;
  showToast(notice, 7000);
  await afterPurge();
  updateSelectionUi();
  return true;
}

function purgeErrorText(res, domain) {
  return res?.error === 'NO_HOST_ACCESS'
    ? t('options.toastPurgeNoAccess', { domain: domain || res.domain || '' })
    : t('options.toastPurgeError');
}

/** Beyaz listeye ekle / listeden cikar. */
function whitelistToggleButton(item, isWhite) {
  const targetDomain = isWhite ? (item.matchedDomain || item.domain) : item.domain;
  return h('button', {
    class: isWhite ? 'btn-danger-sm btn-toggle-whitelist-site' : 'btn-success-sm btn-toggle-whitelist-site',
    on: {
      click: () => {
        // purgeAfter:false BILINCLI.
        const uygula = async () => {
          const prevRule = !isWhite && item.rule ? { ...item.rule } : null;
          const res = isWhite
            ? await sendToBackground(Action.DELETE_RULE, { domain: targetDomain, purgeAfter: false })
            : await sendToBackground(Action.SET_RULE, {
              domain: item.domain, type: RuleType.WHITE,
              options: { subdomains: false }
            });
          if (!res?.success) {
            showToast(t('options.toastPurgeError'));
          } else if (isWhite) {
            showToast(t('options.toastWhitelistRemoved', { domain: targetDomain }));
          } else {
            // EKLEME onay istemiyor ama GERI ALINABILIR olmali: onceki gri/gecici kural varsa onu geri yukle.
            showToastWithUndo(
              t('options.toastWhitelistAdded', { domain: item.domain }),
              async () => {
                if (prevRule && prevRule.domain === item.domain && prevRule.type) {
                  await sendToBackground(Action.SET_RULE, {
                    domain: item.domain,
                    type: prevRule.type,
                    options: {
                      subdomains: prevRule.subdomains === true,
                      durationMinutes: prevRule.durationMinutes,
                      expiresAt: prevRule.expiresAt
                    }
                  });
                } else {
                  await sendToBackground(Action.DELETE_RULE,
                    { domain: item.domain, purgeAfter: false, expectedRule: res.rule });
                }
                await Promise.all([refreshViews('rules', 'unprotected'), loadSiteData()]);
              });
          }
          await Promise.all([refreshViews('rules', 'unprotected'), loadSiteData()]);
        };

        // KORUMAYI KALDIRMAK onay ister; EKLEMEK istemez.
        if (!isWhite) { void uygula(); return; }
        openConfirm({
          titleKey: 'options.modalUnprotectTitle',
          descKey: 'options.modalUnprotectDesc',
          params: { domain: targetDomain },
          confirmKey: 'common.remove',
          onConfirm: uygula
        });
      }
    }
  }, [
    icon(isWhite ? 'close' : 'shieldCheck'),
    h('span', { text: t(isWhite ? 'options.toggleWhitelistRemove' : 'options.toggleWhitelistAdd') })
  ]);
}

export function buildSiteRow(item) {
  const row = h('tr');
  row.append(selectionCell(item));
  row.append(domainCell(item));
  row.append(categoryCell(item));
  row.append(traceCell(item.cookieCount));
  row.append(traceCell(item.historyCount));
  row.append(item.downloadCount > 0
    ? traceCell(item.downloadCount, 'common.downloads')
    : traceCell(item.requestCount, 'common.requests', 'trace-req'));

  const [ruleClass, ruleKey] = RULE_BADGES[item.ruleType] || RULE_BADGES.default;
  row.append(h('td', {}, badge(ruleClass, t(ruleKey))));

  const isWhite = item.ruleType === RuleType.WHITE;
  const isProtected = item.fullyProtected ?? (item.ruleType !== RuleType.DEFAULT);
  const actions = h('div', { class: 'btn-action-group' });

  // UC SABIT YUVA: 1) gecmis 2) temizle-veya-korumali 3) beyaz liste.
  if (isWhite && item.historyCount > 0) actions.append(purgeHistoryButton(item));
  else actions.append(h('span', { class: 'act-slot-empty' }));
  if (isProtected) {
    actions.append(badge('tag-protected', t('options.badgeProtectedRule'), t('options.badgeProtectedTooltip')));
  } else {
    actions.append(purgeSiteButton(item));
  }
  actions.append(whitelistToggleButton(item, isWhite));

  row.append(h('td', { class: 'text-right' }, actions));
  return row;
}

export function renderSiteData() {
  // HIC yuklenmediyse cizilecek bir sey yok (ornek: dil degisiminde ayarlar sekmesi tum gorunumleri tazeler ama bu sekme hic acilmamis olabilir).
  if (!siteState.loaded) return;
  if (!siteUi.tableBody) return;

  const counts = {
    all: siteState.list.length,
    direct: siteState.list.filter(item => item.category === 'direct').length,
    third_party: siteState.list.filter(item => item.category === 'third_party').length,
    default: siteState.list.filter(item => item.ruleType === RuleType.DEFAULT).length,
    white: siteState.list.filter(item => item.ruleType === RuleType.WHITE).length,
    grey: siteState.list.filter(item => item.ruleType === RuleType.GREY).length,
    temp: siteState.list.filter(item => item.ruleType === RuleType.TEMP).length
  };
  for (const [key, node] of Object.entries(siteUi.counts)) {
    if (node) node.textContent = String(counts[key] ?? 0);
  }

  const visible = filteredSites();
  siteUi.tableBody.replaceChildren();

  if (visible.length === 0) {
    siteUi.emptyState?.classList.remove('hidden');
    updateSelectionUi();
    return;
  }
  siteUi.emptyState?.classList.add('hidden');

  const fragment = document.createDocumentFragment();
  for (const item of visible) fragment.append(buildSiteRow(item));
  siteUi.tableBody.append(fragment);
  updateSelectionUi();
}

export function showTableMessage(body, message, isError = false) {
  if (!body) return;
  const cell = h('td', { class: 'cell-center', text: message, attrs: { colspan: String(siteState.columns) } });
  if (isError) cell.style.color = 'var(--danger)';
  body.replaceChildren(h('tr', {}, cell));
}

let siteDataRequestId = 0;

async function syncOnboardingBanner() {
  if (!siteUi.onboardingBanner) return;
  try {
    const settings = await getSettings();
    const enabled = settings.enabled !== false;
    const onboarding = Boolean(settings.onboardingPending && !enabled);
    siteState.extensionEnabled = enabled;
    siteState.onboardingPending = onboarding;
    siteUi.onboardingBanner.classList.remove('hidden');

    if (onboarding) {
      if (siteUi.onboardingBannerText) {
        siteUi.onboardingBannerText.className = 'note';
        siteUi.onboardingBannerText.textContent = t('options.onboardingBannerText');
      }
      if (siteUi.btnCompleteOnboarding) siteUi.btnCompleteOnboarding.className = 'btn btn--primary';
      if (siteUi.onboardingBannerBtnText) siteUi.onboardingBannerBtnText.textContent = t('options.onboardingStartBtn');
      return;
    }

    if (!enabled) {
      const remaining = settings.pausedUntil ? settings.pausedUntil - Date.now() : 0;
      if (siteUi.onboardingBannerText) {
        siteUi.onboardingBannerText.className = 'note note--warn';
        siteUi.onboardingBannerText.textContent = remaining > 0
          ? t('options.pausedUntilNote', { time: formatRemaining(remaining) })
          : t('options.stoppedNote');
      }
      if (siteUi.btnCompleteOnboarding) siteUi.btnCompleteOnboarding.className = 'btn btn--primary';
      if (siteUi.onboardingBannerBtnText) siteUi.onboardingBannerBtnText.textContent = t('popup.resumeBtn');
      return;
    }

    if (siteUi.onboardingBannerText) {
      siteUi.onboardingBannerText.className = 'note';
      siteUi.onboardingBannerText.textContent = t('options.autoCleanActiveNote');
    }
    if (siteUi.btnCompleteOnboarding) siteUi.btnCompleteOnboarding.className = 'btn btn--danger';
    if (siteUi.onboardingBannerBtnText) siteUi.onboardingBannerBtnText.textContent = t('popup.stopBtn');
  } catch { /* gosterilmez */ }
}

export async function loadSiteData() {
  const requestId = ++siteDataRequestId;
  void syncOnboardingBanner();
  showTableMessage(siteUi.tableBody, t('options.scanningSiteData'));
  siteUi.emptyState?.classList.add('hidden');

  const response = await sendToBackground(Action.GET_ALL_STORED_DOMAINS);
  if (requestId !== siteDataRequestId) return false;
  if (!response?.success) {
    showTableMessage(siteUi.tableBody, t('options.siteDataError'), true);
    return false;
  }

  siteState.list = response.domains || [];
  siteState.loaded = true;
  const present = new Set(siteState.list.map(item => item.domain));
  for (const domain of [...siteState.selected]) {
    if (!present.has(domain)) siteState.selected.delete(domain);
  }
  siteUi.truncatedNote?.classList.toggle('hidden', !response.truncated);
  renderSiteData();
  return true;
}

siteUi.btnRefresh?.addEventListener('click', async () => {
  const ok = await loadSiteData();
  showToast(t(ok ? 'options.toastSiteDataRefreshed' : 'options.siteDataError'));
});

siteUi.btnCompleteOnboarding?.addEventListener('click', async () => {
  const nextEnabled = !siteState.extensionEnabled;
  const wasOnboarding = siteState.onboardingPending;
  siteUi.btnCompleteOnboarding.disabled = true;
  try {
    const res = await sendToBackground(Action.SET_AUTOMATIC_CLEANING_ENABLED, { enabled: nextEnabled });
    if (!res?.success) {
      showToast(t(res?.saved ? 'options.settingsApplyFailed' : 'options.toastSaveFailed'), 5000);
      return;
    }
    await syncOnboardingBanner();
    const toastKey = nextEnabled
      ? (wasOnboarding ? 'options.onboardingStartedToast' : 'options.autoCleanResumedToast')
      : 'options.autoCleanStoppedToast';
    showToast(t(toastKey));
    await Promise.all([refreshViews('rules', 'unprotected', 'settings'), loadSiteData()]);
  } finally {
    siteUi.btnCompleteOnboarding.disabled = false;
  }
});

bindSearchInput(siteUi.search, siteUi.clearSearch, (query) => {
  siteState.query = query;
  renderSiteData();
});

for (const pill of qsa('#site-data-tab [data-site-filter]')) {
  pill.addEventListener('click', () => {
    selectOne(qsa('#site-data-tab [data-site-filter]'), pill);
    siteState.filter = pill.dataset.siteFilter || 'all';
    renderSiteData();
  });
}

for (const btn of qsa('#site-data-tab [data-sort]')) {
  btn.addEventListener('click', () => {
    const key = btn.dataset.sort;
    if (!key) return;
    if (siteState.sortBy === key) {
      siteState.sortDir = siteState.sortDir === 'asc' ? 'desc' : 'asc';
    } else {
      siteState.sortBy = key;
      siteState.sortDir = key === 'domain' || key === 'ruleType' ? 'asc' : 'desc';
    }
    for (const other of qsa('#site-data-tab [data-sort]')) {
      other.classList.toggle('is-asc', other === btn && siteState.sortDir === 'asc');
      other.classList.toggle('is-desc', other === btn && siteState.sortDir === 'desc');
    }
    renderSiteData();
  });
}

siteUi.selectAll?.addEventListener('change', () => {
  const visible = filteredSites();
  for (const item of visible) {
    if (siteUi.selectAll.checked) siteState.selected.add(item.domain);
    else siteState.selected.delete(item.domain);
  }
  renderSiteData();
});

siteUi.btnPurgeSelected?.addEventListener('click', () => {
  const domains = [...siteState.selected];
  if (domains.length === 0) return;

  openConfirm({
    titleKey: 'options.modalPurgeSelectedTitle',
    descKey: 'options.modalPurgeSelectedDesc',
    confirmKey: 'options.modalPurgeSelectedConfirm',
    params: { count: domains.length },
    onConfirm: async () => {
      siteUi.btnPurgeSelected.disabled = true;
      if (siteUi.txtPurgeSelected) siteUi.txtPurgeSelected.textContent = t('common.loading');

      try {
        const response = await sendToBackground(Action.PURGE_SELECTED_DOMAINS, { domains });
        if (await showIncompleteCleanup(response)) return;
        if (response?.success) {
          const size = response.bytes > 0 ? ` (~${formatBytes(response.bytes)})` : '';
          const skipped = response.skippedProtected > 0
            ? ` · ${t('options.badgeProtectedRule')}: ${response.skippedProtected}`
            : '';
          showToast(t('options.toastSelectedPurged', {
            count: response.count, cookies: response.cookies, history: response.history, skipped, size
          }));
          siteState.selected.clear();
          await Promise.all([loadSiteData(), refreshViews('stats', 'insights')]);
        } else {
          showToast(t('options.toastPurgeError'));
        }
      } finally {
        updateSelectionUi();
      }
    }
  });
});

siteUi.btnProtectSelected?.addEventListener('click', async () => {
  const byDomain = new Map(siteState.list.map(item => [item.domain, item]));
  const domains = [...siteState.selected].filter(domain => byDomain.get(domain)?.ruleType !== RuleType.WHITE);
  if (domains.length === 0) {
    siteState.selected.clear();
    renderSiteData();
    return;
  }
  siteUi.btnProtectSelected.disabled = true;
  let added = 0;
  for (const domain of domains) {
    const res = await sendToBackground(Action.SET_RULE, {
      domain, type: RuleType.WHITE, options: { subdomains: false }
    });
    if (res?.success) added++;
  }
  siteState.selected.clear();
  if (added > 0) showToast(t('options.toastSelectedProtected', { count: added }));
  else showToast(t('options.toastPurgeError'));
  await Promise.all([refreshViews('rules', 'unprotected'), loadSiteData()]);
});

siteUi.btnPurgeThirdParty?.addEventListener('click', () => {
  const domains = siteState.list
    .filter(item => item.category === 'third_party' && !item.fullyProtected)
    .map(item => item.domain);
  if (domains.length === 0) {
    showToast(t('options.toastNoThirdParty'));
    return;
  }
  openConfirm({
    titleKey: 'options.modalPurgeThirdPartyTitle',
    descKey: 'options.modalPurgeThirdPartyDesc',
    confirmKey: 'options.modalPurgeThirdPartyConfirm',
    params: { count: domains.length },
    onConfirm: async () => {
      siteUi.btnPurgeThirdParty.disabled = true;
      const response = await sendToBackground(Action.PURGE_SELECTED_DOMAINS, { domains });
      siteUi.btnPurgeThirdParty.disabled = false;
      if (await showIncompleteCleanup(response)) return;
      if (response?.success) {
        const size = response.bytes > 0 ? ` (~${formatBytes(response.bytes)})` : '';
        showToast(t('options.toastSelectedPurged', {
          count: response.count, cookies: response.cookies, history: response.history, skipped: '', size
        }));
        siteState.selected.clear();
        await Promise.all([loadSiteData(), refreshViews('stats', 'insights')]);
      } else {
        showToast(t('options.toastPurgeError'));
      }
    }
  });
});

siteUi.btnPurgeAll?.addEventListener('click', () => {
  openConfirm({
    titleKey: 'options.modalPurgeAllTitle',
    descKey: 'options.modalPurgeAllDesc',
    confirmKey: 'options.modalPurgeAllConfirm',
    onConfirm: async () => {
      const labelNode = siteUi.btnPurgeAll.querySelector('span');
      const originalLabel = labelNode?.textContent;
      siteUi.btnPurgeAll.disabled = true;
      if (labelNode) labelNode.textContent = t('common.loading');

      const response = await sendToBackground(Action.PURGE_ALL_NON_WHITELIST);

      siteUi.btnPurgeAll.disabled = false;
      if (labelNode && originalLabel) labelNode.textContent = originalLabel;
      if (await showIncompleteCleanup(response)) return;

      if (response?.success) {
        const size = response.bytes > 0 ? ` (~${formatBytes(response.bytes)})` : '';
        // Acik sekmeli siteler atlandi; SESSIZ kalmak "her sey temizlendi" izlenimi verir.
        const skipped = response.skippedOpen > 0
          ? t('options.toastPurgeSkippedOpen', { count: response.skippedOpen })
          : '';
        showToast(t('options.toastAllPurged', {
          cookies: response.cookies, history: response.history, size, skipped
        }), skipped ? 7000 : undefined);
        siteState.selected.clear();
        await Promise.all([loadSiteData(), refreshViews('stats', 'insights')]);
      } else {
        showToast(t('options.toastPurgeError'));
      }
    }
  });
});

// Diger sekmeler bu gorunumu ADIYLA tazeler (bkz. ui/refresh.js).
registerView('siteData', () => {
  renderSiteData();
  void syncOnboardingBanner();
});
window.addEventListener('gt:site-data-dirty', () => {
  if (siteState.loaded) void loadSiteData();
});
