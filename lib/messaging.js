// GhostTrace - Mesaj Sozlesmesi (Messaging Contract)

export const Action = Object.freeze({
  // Okuma
  GET_ACTIVE_TAB_INFO: 'GET_ACTIVE_TAB_INFO',
  GET_DOMAIN_COOKIES: 'GET_DOMAIN_COOKIES',
  GET_ALL_STORED_DOMAINS: 'GET_ALL_STORED_DOMAINS',
  CLEAR_STATS_HISTORY: 'CLEAR_STATS_HISTORY',
  RESET_STATS: 'RESET_STATS',
  FACTORY_RESET: 'FACTORY_RESET',
  CLEAR_INSIGHT_LISTS: 'CLEAR_INSIGHT_LISTS',
  GET_LOGS: 'GET_LOGS',
  GET_DIAGNOSTICS: 'GET_DIAGNOSTICS',

  // Kural mutasyonlari (yalnizca service worker uygular)
  SET_RULE: 'SET_RULE',
  DELETE_RULE: 'DELETE_RULE',
  SET_RULE_SCOPE: 'SET_RULE_SCOPE',
  IMPORT_RULES: 'IMPORT_RULES',
  RESET_RULES: 'RESET_RULES',

  // Temizlik
  PURGE_DOMAIN: 'PURGE_DOMAIN',
  PURGE_DOMAIN_HISTORY_ONLY: 'PURGE_DOMAIN_HISTORY_ONLY',
  PURGE_SELECTED_DOMAINS: 'PURGE_SELECTED_DOMAINS',
  PURGE_ALL_NON_WHITELIST: 'PURGE_ALL_NON_WHITELIST',
  DELETE_SINGLE_COOKIE: 'DELETE_SINGLE_COOKIE',

  // Ayarlar / sistem
  SET_AUTOMATIC_CLEANING_ENABLED: 'SET_AUTOMATIC_CLEANING_ENABLED',
  PAUSE_CLEANING: 'PAUSE_CLEANING',
  GET_PENDING_PURGES: 'GET_PENDING_PURGES',
  RUN_PENDING_PURGE_NOW: 'RUN_PENDING_PURGE_NOW',
  CANCEL_PENDING_PURGE: 'CANCEL_PENDING_PURGE',
  SETTINGS_CHANGED: 'SETTINGS_CHANGED',
  UPDATE_SETTINGS: 'UPDATE_SETTINGS',
  RESET_SETTINGS: 'RESET_SETTINGS',
  CLEAR_LOGS: 'CLEAR_LOGS',
  EXPORT_LOGS: 'EXPORT_LOGS',
  APPLY_HARDENING: 'APPLY_HARDENING',
  DISMISS_LOGIN_SUGGESTION: 'DISMISS_LOGIN_SUGGESTION',

  // Icerik script'i ile iki yonlu
  GET_CONTENT_SETTINGS: 'GET_CONTENT_SETTINGS',
  REPORT_THIRD_PARTY: 'REPORT_THIRD_PARTY',
  REPORT_STORAGE_ESTIMATE: 'REPORT_STORAGE_ESTIMATE',
  STOP_THIRD_PARTY_OBSERVER: 'STOP_THIRD_PARTY_OBSERVER'
});

/** Service worker'a mesaj gonderir. chrome.runtime.sendMessage MV3'te promise doner ama alici yoksa reject eder; arayuzun cokmemesi icin burada normalize edilir. */
export async function sendToBackground(action, payload = {}) {
  try {
    const response = await chrome.runtime.sendMessage({ action, ...payload });
    if (response === undefined) {
      return { success: false, error: 'NO_RESPONSE' };
    }
    return response;
  } catch (err) {
    const message = err?.message || String(err);
    console.warn(`[GhostTrace] ${action} mesaji basarisiz:`, message);
    return { success: false, error: message };
  }
}
