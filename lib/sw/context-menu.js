// GhostTrace - Sag tik menusu

import { matchDomainRule, isRuleFullyProtected, RuleType } from '../rules.js';
import { getSettings } from '../storage.js';
import { initI18n, t } from '../i18n.js';
import { logWarn, LogCategory } from '../logger.js';
import { MENU_ROOT, MENU_PURGE, MENU_CLOSE_AND_PURGE, MENU_WHITELIST } from './constants.js';
import { isManagedTab, managedTabUrls } from './tabs.js';

/** Menu ogesi olusturur ve BASARISIZLIGI YAKALAR. */
function olustur(props) {
  return new Promise((coz) => {
    // Varlik kontrolu SART: API kaybolmussa geri cagirma hic gelmez ve bu soz sonsuza kadar asili kalir (menu kurulumu da onunla birlikte).
    if (!chrome.contextMenus?.create) {
      coz(new Error('contextMenus API yok'));
      return;
    }
    chrome.contextMenus.create(props, () => {
      const hata = chrome.runtime.lastError;
      coz(hata ? new Error(hata.message) : null);
    });
  }).then((hata) => {
    if (hata) throw hata;
  });
}

/** Sag tik menusunu ayara gore kurar veya kaldirir. */
async function runContextMenuSync({ strict = false } = {}) {
  const settings = await getSettings();

  if (!chrome.contextMenus?.removeAll) {
    // Ayar KAPALIYKEN API'nin olmamasi beklenen durum; soylenecek bir sey yok.
    if (settings.contextMenuEnabled) {
      await logWarn(LogCategory.SYSTEM,
        'Sag tik menusu acik ama contextMenus izni yok; menu kurulamadi');
      if (strict) throw new Error('CONTEXT_MENU_PERMISSION_UNAVAILABLE');
    }
    return;
  }

  try {
    await chrome.contextMenus.removeAll();
    if (!settings.enabled || !settings.contextMenuEnabled) return;

    await initI18n();
    await olustur({
      id: MENU_ROOT,
      title: t('common.appName'),
      contexts: ['page']
    });
    await olustur({
      id: MENU_PURGE,
      parentId: MENU_ROOT,
      title: t('contextMenu.purgeSite'),
      contexts: ['page']
    });
    await olustur({
      id: MENU_CLOSE_AND_PURGE,
      parentId: MENU_ROOT,
      title: t('contextMenu.closeAndPurge'),
      contexts: ['page']
    });
    await olustur({
      id: MENU_WHITELIST,
      parentId: MENU_ROOT,
      title: t('contextMenu.addWhitelist'),
      contexts: ['page']
    });
  } catch (err) {
    await logWarn(LogCategory.SYSTEM, `Sag tik menusu guncellenemedi: ${err.message}`);
    if (strict) throw err;
  }
}

// Cagrilar SIRAYA girer (observer.js ile ayni gerekce): ayni ayar yazmasi bu isi iki yoldan tetikliyor ve paralel kostuklarinda biri otekinin kurdugu koku siliyordu -> "Cannot find menu item with id gt:menu:root" uyarisi.
let menuZinciri = Promise.resolve();

export function syncContextMenus(options) {
  const next = () => runContextMenuSync(options);
  menuZinciri = menuZinciri.then(next, next);
  return menuZinciri;
}

/** Menu etiketlerini aktif sekmeye gore gunceller. */
export function refreshContextMenuLabels(tab) {
  // Ayni zincir: yeniden kurulum sirasinda update cagirmak "menu ogesi yok" hatasi uretir ve etiket sessizce eski kalirdi.
  const next = () => runLabelRefresh(tab);
  menuZinciri = menuZinciri.then(next, next);
  return menuZinciri;
}

async function runLabelRefresh(tab) {
  if (!chrome.contextMenus?.update) return;
  const settings = await getSettings();
  if (!settings.enabled || !settings.contextMenuEnabled) return;
  if (!isManagedTab(tab)) {
    try {
      await initI18n();
      await chrome.contextMenus.update(MENU_WHITELIST, { title: t('contextMenu.addWhitelist'), enabled: false });
      await chrome.contextMenus.update(MENU_PURGE, { enabled: false });
      await chrome.contextMenus.update(MENU_CLOSE_AND_PURGE, { enabled: false });
    } catch {
      // Menu henuz kurulmamis olabilir; sonraki senkronizasyon duzeltir.
    }
    return;
  }

  const tabUrl = managedTabUrls(tab)[0];
  try {
    await initI18n();
    const match = matchDomainRule(tabUrl, settings.rules);
    const isWhite = match.type === RuleType.WHITE;
    await chrome.contextMenus.update(MENU_WHITELIST, {
      title: t(isWhite ? 'contextMenu.removeWhitelist' : 'contextMenu.addWhitelist'),
      enabled: true
    });
    await chrome.contextMenus.update(MENU_PURGE, {
      // TAM koruma. keepMode 'session'/'custom' olan bir sitede temizlik ARTIK CALISIYOR (bkz. lib/rules.js isRuleFullyProtected); burada isRuleProtected kalmisti ve menu, isleyen bir eylemi soluk gosteriyordu - popup'taki "Simdi Temizle" ile celisiyordu.
      enabled: !isRuleFullyProtected(match)
    });
    await chrome.contextMenus.update(MENU_CLOSE_AND_PURGE, {
      enabled: !isRuleFullyProtected(match)
    });
  } catch {
    // Menu henuz kurulmamis olabilir; sonraki senkronizasyon duzeltir.
  }
}
