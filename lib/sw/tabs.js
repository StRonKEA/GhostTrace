// GhostTrace - Sekme yardimcilari

import { isInternalUrl } from '../domain.js';
import { logWarn, LogCategory } from '../logger.js';

/** Bu sekme bizim yonetim alanimizda mi? Gizli pencere HARIC. */
export function isManagedTab(tab) {
  return managedTabUrls(tab).length > 0;
}

/** Gezinme bitene kadar hem mevcut adres hem hedef veri korumasina katilir. */
export function managedTabUrls(tab) {
  if (!tab || tab.incognito === true) return [];
  return [...new Set([tab.url, tab.pendingUrl])].filter(url =>
    url && /^https?:\/\//i.test(url) && !isInternalUrl(url));
}

/** Kapsama giren ACIK bir sekme var mi? */
export async function hasOpenTabInScope(scope, excludeTabId = null, { strict = false } = {}) {
  if (!scope) return false;
  try {
    const tabs = await chrome.tabs.query({});
    return tabs.some(tab => {
      if (excludeTabId !== null && tab.id === excludeTabId) return false;
      // Gizli sekmeler normal profildeki temizligi engellemez.
      return managedTabUrls(tab).some(url => scope.matches(url));
    });
  } catch (err) {
    if (strict) throw new Error('OPEN_TABS_UNAVAILABLE', { cause: err });
    // Emin olamiyorsak veri silmemek tarafinda kaliriz.
    await logWarn(LogCategory.TAB, `Acik sekme kontrolu basarisiz: ${err.message}`);
    return true;
  }
}

/** Yalnizca http/https ve GIZLI OLMAYAN sekmeler. */
export async function openWebTabs() {
  try {
    const tabs = await chrome.tabs.query({ url: ['http://*/*', 'https://*/*'] });
    // Gizli sekmelere gozlemci enjekte etmeyiz: gizli gezinti sirasinda gorulen 3. taraflar oturum haritasina yazilir ve sonra NORMAL profilde temizlik tetikler.
    return tabs.filter(tab => tab.incognito !== true);
  } catch {
    return [];
  }
}
