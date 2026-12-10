// GhostTrace - Ayarlar Paneli: GIRIS NOKTASI

import { getLanguage, initI18n } from '../lib/i18n.js';
import { loadDiagnostics, loadLogs } from './tabs/logs.js';
import { renderRules, rulesUi, syncSubdomainCheckbox } from './tabs/rules.js';
import { loadSettings } from './tabs/settings.js';
import { loadSiteData } from './tabs/site-data.js';
import { renderStats } from './tabs/stats.js';
import { renderInsights } from './tabs/insights.js';
import { renderUnprotectedLogins } from './tabs/unprotected.js';
import { el, qsa } from './ui/dom.js';
import { initDisclosures } from './ui/disclosure.js';
import { initSegmented } from '../ui/segmented.js';
import { getSettings } from '../lib/storage.js';
import { watchTheme } from '../ui/apply-theme.js';
import { openSiteModal } from './tabs/cookie-modal.js';

const TAB_LOADERS = {
  'rules-tab': () => Promise.all([renderRules(), renderUnprotectedLogins()]),
  'site-data-tab': () => loadSiteData(),
  'settings-tab': () => loadSettings(),
  'stats-tab': () => Promise.all([renderStats(), renderInsights()]),
  'logs-tab': () => Promise.all([loadSettings(), loadLogs(), loadDiagnostics()]),
  'welcome-tab': () => Promise.resolve(),
  // Hakkinda sekmesi TAMAMEN DURAGAN: yuklenecek veri yok, metnin tamami ceviri anahtarlarindan geliyor.
  'about-tab': () => Promise.resolve()
};

function switchTab(tabId) {
  if (!TAB_LOADERS[tabId]) return;
  for (const item of qsa('.nav-item')) {
    const isActive = item.dataset.tab === tabId;
    item.classList.toggle('active', isActive);
    // aria-current: <nav> icindeki aktif bolum.
    if (isActive) item.setAttribute('aria-current', 'true');
    else item.removeAttribute('aria-current');
  }
  for (const panel of qsa('.tab-panel')) {
    panel.classList.toggle('active', panel.id === tabId);
  }

  // Sekme degisince kaydirmayi basa al (kisa panellerin ekran disinda kalmamasi icin).
  window.scrollTo({ top: 0, left: 0 });

  if (location.hash !== `#${tabId}` || location.search) {
    history.replaceState(null, '', `${location.pathname || ''}#${tabId}`);
  }
  void TAB_LOADERS[tabId]();
}

for (const item of qsa('.nav-item')) {
  item.addEventListener('click', () => switchTab(item.dataset.tab));
}

el('btnWelcomeContinue')?.addEventListener('click', () => switchTab('site-data-tab'));

// Baslangic

(async function init() {
  // Tema ILK is: ceviri yuklenirken sayfanin yanlis temada yanip sonmesi ("flash of wrong theme") kullaniciyi rahatsiz eder.
  await watchTheme(getSettings);

  await initI18n();
  document.documentElement.lang = getLanguage();

  initDisclosures();
  // Segment gruplarinin aria-pressed baslangici HTML'deki .active'ten uretilir.
  initSegmented();

  if (rulesUi.checkSubdomains) rulesUi.checkSubdomains.checked = false;
  syncSubdomainCheckbox();

  const surum = `v${chrome.runtime.getManifest().version}`;
  const versionBadge = el('versionBadge');
  if (versionBadge) versionBadge.textContent = surum;
  const aboutVersion = el('aboutVersion');
  if (aboutVersion) aboutVersion.textContent = surum;

  const requested = location.hash.replace('#', '');
  const ruleDomain = new URLSearchParams(location.search).get('rule');
  if (ruleDomain) {
    switchTab('rules-tab');
    await openSiteModal(ruleDomain, { existingOnly: true });
  } else if (requested && TAB_LOADERS[requested]) {
    switchTab(requested);
  } else {
    await TAB_LOADERS['rules-tab']();
  }
})();
