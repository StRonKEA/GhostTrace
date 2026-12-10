// URL temizligi, ucuncu taraf gozleminden bagimsiz kaydedilir.
(() => {
  if (window !== window.top) return;
  if (window.__ghostTraceUrlCleaner) return;
  window.__ghostTraceUrlCleaner = true;
  const TRACKING_PARAM_RE = /^(?:utm_|ga_|pk_|mtm_|(?:fbclid|gclid|gbraid|wbraid|gad_source|dclid|msclkid|yclid|ttclid|twclid|li_fat_id|mc_eid|mc_cid|igshid|igsh|_hsenc|_hsmi|mkt_tok|epik|vero_id|oly_enc_id|oly_anon_id|_gl|_ga|ref_src|ref_url|spm|zanpid)$)/i;
  const SI_HOST_RE = /(?:^|\.)(?:youtube\.com|youtu\.be|spotify\.com)$/i;
  let pending = false;
  let dirty = false;

  function findTrackingKeys(url) {
    const allowSi = SI_HOST_RE.test(url.hostname);
    return [...url.searchParams.keys()].filter(key =>
      TRACKING_PARAM_RE.test(key) || (allowSi && key.toLowerCase() === 'si'));
  }

  function cleanLocation() {
    if (!location.search) return;
    let initialKeys;
    try {
      initialKeys = findTrackingKeys(new URL(location.href));
    } catch { return; }
    if (!initialKeys.length) return;

    if (pending) {
      dirty = true;
      return;
    }
    pending = true;
    try {
      chrome.runtime.sendMessage({ action: 'GET_CONTENT_SETTINGS' }, settings => {
        pending = false;
        if (!chrome.runtime.lastError && settings?.stripTrackingParams) {
          try {
            const url = new URL(location.href);
            const keys = findTrackingKeys(url);
            if (keys.length) {
              for (const key of keys) url.searchParams.delete(key);
              history.replaceState(history.state, '', url.href);
            }
          } catch { /* Sayfa gezinmis olabilir. */ }
        }
        if (dirty) {
          dirty = false;
          cleanLocation();
        }
      });
    } catch {
      pending = false;
      dirty = false;
      /* Eklenti yeniden yuklenmis olabilir. */
    }
  }
  // Navigation API, sayfanin MAIN world history metotlarini degistirmeden
  // pushState/replaceState ve geri/ileri gezinmelerini isolated world'e bildirir.
  window.navigation?.addEventListener('currententrychange', cleanLocation);
  window.addEventListener('popstate', cleanLocation);
  window.addEventListener('hashchange', cleanLocation);
  window.addEventListener('pageshow', cleanLocation);
  cleanLocation();
})();
