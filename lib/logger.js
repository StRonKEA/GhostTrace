// GhostTrace - Teshis Loglari

import { getSettings, LOG_LEVELS } from './storage.js';

// UI modulu yalnizca bicimlendirme/okuma icin import eder. Yazici worker'dir.
const isWriter = typeof document === 'undefined';

export const LOGS_STORAGE_KEY = 'gt_logs';
const MAX_LOG_ENTRIES = 500;
export const DEVELOPER_LOGS_KEY = 'gt_developerLogs';
const MAX_DEVELOPER_ENTRIES = 5000;
const MAX_DEVELOPER_BYTES = 2 * 1024 * 1024;
const MAX_DEVELOPER_AGE = 7 * 24 * 60 * 60 * 1000;
const encoder = new TextEncoder();

function boundedArchive(entries) {
  let bytes = 2;
  const result = [];
  for (const entry of entries) {
    if (!entry || entry.timestamp < Date.now() - MAX_DEVELOPER_AGE) continue;
    const size = encoder.encode(JSON.stringify(entry)).length + 1;
    if (size > MAX_DEVELOPER_BYTES - 2) continue;
    if (bytes + size > MAX_DEVELOPER_BYTES || result.length >= MAX_DEVELOPER_ENTRIES) break;
    bytes += size;
    result.push(entry);
  }
  return result;
}

export async function syncDeveloperLogs() {
  if (!isWriter) return;
  const task = async () => {
    if ((await getSettings()).developerLogging === true) {
      const data = await chrome.storage.local.get(DEVELOPER_LOGS_KEY);
      await chrome.storage.local.set({ [DEVELOPER_LOGS_KEY]: boundedArchive(data[DEVELOPER_LOGS_KEY] || []) });
    } else {
      await chrome.storage.local.remove(DEVELOPER_LOGS_KEY);
    }
  };
  const run = flushChain.then(task, task);
  flushChain = run.catch(() => {});
  return run;
}

const FLUSH_DELAY_MS = 250;
const FLUSH_THRESHOLD = 25;

// DEBUG seviyesi BILINCLI olarak yok.
export const LogLevel = Object.freeze({
  ERROR: 'ERROR',
  WARN: 'WARN',
  SUCCESS: 'SUCCESS',
  INFO: 'INFO'
});

export const LogCategory = Object.freeze({
  PURGE: 'PURGE',
  COOKIE: 'COOKIE',
  TAB: 'TAB',
  ALARM: 'ALARM',
  STORAGE: 'STORAGE',
  RULE: 'RULE',
  SYSTEM: 'SYSTEM'
});

// Hangi ayar seviyesi hangi kayitlari gecirir
const LEVEL_RANK = { off: 0, error: 1, info: 2 };
const ENTRY_RANK = {
  [LogLevel.ERROR]: 1,
  [LogLevel.WARN]: 1,
  [LogLevel.SUCCESS]: 2,
  [LogLevel.INFO]: 2
};

let buffer = [];
let flushTimer = null;
let flushChain = Promise.resolve();

let cachedLevel = null;
async function activeLevel() {
  try {
    const settings = await getSettings();
    if (settings.developerLogging === true) return 'info';
    if (cachedLevel !== null) return cachedLevel;
    cachedLevel = LOG_LEVELS.includes(settings.logLevel) ? settings.logLevel : 'info';
  } catch {
    cachedLevel = 'info';
  }
  return cachedLevel;
}

if (typeof chrome !== 'undefined' && chrome.storage?.onChanged) {
  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName === 'local' && 'logLevel' in changes) cachedLevel = null;
    if (isWriter && areaName === 'local' && (changes.developerLogging?.newValue === true || changes.developerLogging?.oldValue === true)) {
      void syncDeveloperLogs().catch(err => console.warn('[GhostTrace] Teshis deposu guncellenemedi:', err));
    }
  });
}

function scheduleFlush() {
  if (buffer.length >= FLUSH_THRESHOLD) {
    void flushLogs();
    return;
  }
  if (flushTimer) return;
  flushTimer = setTimeout(() => {
    flushTimer = null;
    void flushLogs();
  }, FLUSH_DELAY_MS);
}

/** Tamponu oturum depolamasina yazar. */
export async function flushLogs() {
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  if (buffer.length === 0) return flushChain;

  const pending = buffer;
  buffer = [];

  const writePending = async () => {
    try {
      // Varsayilan kayit oturumluk; kalici kopya yalnizca acik gelistirici modunda.
      const area = chrome.storage.session;
      if (!area) return;
      const stored = await area.get(LOGS_STORAGE_KEY);
      const existing = Array.isArray(stored[LOGS_STORAGE_KEY]) ? stored[LOGS_STORAGE_KEY] : [];
      const merged = [...pending.reverse(), ...existing].slice(0, MAX_LOG_ENTRIES);
      await area.set({ [LOGS_STORAGE_KEY]: merged });
      if ((await getSettings()).developerLogging === true) {
        const data = await chrome.storage.local.get(DEVELOPER_LOGS_KEY);
        try {
          await chrome.storage.local.set({
            [DEVELOPER_LOGS_KEY]: boundedArchive([...pending, ...(data[DEVELOPER_LOGS_KEY] || [])])
          });
        } catch (err) {
          const failure = buildEntry(LogLevel.ERROR, LogCategory.SYSTEM, 'Kalici teshis kaydi yazilamadi', { error: String(err) });
          await area.set({ [LOGS_STORAGE_KEY]: [failure, ...merged].slice(0, MAX_LOG_ENTRIES) });
        }
      }
    } catch (err) {
      console.warn('[GhostTrace] Log yazilamadi:', err);
    }
  };
  flushChain = flushChain.then(writePending, writePending);

  return flushChain;
}

function buildEntry(level, category, message, details, domain) {
  let safeDetails = null;
  if (details !== null && details !== undefined) {
    try {
      safeDetails = typeof details === 'object' ? structuredClone(details) : String(details);
    } catch {
      safeDetails = String(details);
    }
  }
  return {
    id: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`,
    timestamp: Date.now(),
    level,
    category,
    domain: domain || null,
    message: String(message ?? ''),
    details: safeDetails
  };
}

/** Log kaydi ekler (seviye filtresine tabi). */
async function addLog(level, category, message, details = null, domain = null) {
  if (!isWriter) return null;
  const configured = await activeLevel();
  if (configured === 'off') return null;
  if ((ENTRY_RANK[level] || 2) > (LEVEL_RANK[configured] ?? 2)) return null;

  const entry = buildEntry(level, category, message, details, domain);
  buffer.push(entry);

  if (level === LogLevel.ERROR) {
    await flushLogs();
  } else {
    scheduleFlush();
  }
  return entry;
}

export const logInfo = (category, message, details, domain) => addLog(LogLevel.INFO, category, message, details, domain);
export const logSuccess = (category, message, details, domain) => addLog(LogLevel.SUCCESS, category, message, details, domain);
export const logWarn = (category, message, details, domain) => addLog(LogLevel.WARN, category, message, details, domain);
export const logError = (category, message, details, domain) => addLog(LogLevel.ERROR, category, message, details, domain);
/** Kayitli loglari getirir (once tamponu bosaltir). */
export async function getLogs(limit = null) {
  await flushLogs();
  try {
    if ((await getSettings()).developerLogging === true) {
      const data = await chrome.storage.local.get(DEVELOPER_LOGS_KEY);
      const sessionArea = chrome.storage.session;
      const session = sessionArea ? await sessionArea.get(LOGS_STORAGE_KEY) : {};
      const unique = new Map([...(data[DEVELOPER_LOGS_KEY] || []), ...(session[LOGS_STORAGE_KEY] || [])].map(entry => [entry.id, entry]));
      return boundedArchive([...unique.values()].sort((a, b) => b.timestamp - a.timestamp)).slice(0, limit ?? MAX_DEVELOPER_ENTRIES);
    }
    const area = chrome.storage.session;
    if (!area) return [];
    const stored = await area.get(LOGS_STORAGE_KEY);
    const logs = Array.isArray(stored[LOGS_STORAGE_KEY]) ? stored[LOGS_STORAGE_KEY] : [];
    return logs.slice(0, limit ?? MAX_LOG_ENTRIES);
  } catch (err) {
    console.warn('[GhostTrace] Log okunamadi:', err);
    return [];
  }
}

/** Tum loglari siler. */
export async function clearLogs() {
  if (!isWriter) return false;
  buffer = [];
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  const task = async () => {
  try {
    await chrome.storage.local.remove(DEVELOPER_LOGS_KEY);
    const area = chrome.storage.session;
    if (!area) return true;
    await area.set({ [LOGS_STORAGE_KEY]: [] });
    return true;
  } catch (err) {
    console.error('[GhostTrace] Loglar silinemedi:', err);
    return false;
  }
  };
  const result = flushChain.then(task, task);
  flushChain = result.then(() => {});
  return result;
}

/** Tamamlanmis bir temizlik ozeti mi? (Istatistik listeleri ve secici silme ayni yuklemi paylasir.) */
export function isCleanupSummary(entry) {
  const d = entry?.details;
  if (!entry?.domain || !d || entry.level !== LogLevel.SUCCESS) return false;
  if (!((d.cookies || 0) > 0 || (d.history || 0) > 0 || (d.downloads || 0) > 0)) return false;
  return typeof d.downloads === 'number'
    && (typeof d.cookies === 'number' || typeof d.history === 'number');
}

/** Yalnizca temizlik ozetlerini siler; diger teshis kayitlari korunur. */
export async function clearCleanupSummaries() {
  if (!isWriter) return false;
  buffer = buffer.filter(entry => !isCleanupSummary(entry));
  const task = async () => {
  try {
    const archive = await chrome.storage.local.get(DEVELOPER_LOGS_KEY);
    if (archive[DEVELOPER_LOGS_KEY]) {
      await chrome.storage.local.set({ [DEVELOPER_LOGS_KEY]: archive[DEVELOPER_LOGS_KEY].filter(entry => !isCleanupSummary(entry)) });
    }
    const area = chrome.storage.session;
    if (!area) return true;
    const stored = await area.get(LOGS_STORAGE_KEY);
    const existing = Array.isArray(stored[LOGS_STORAGE_KEY]) ? stored[LOGS_STORAGE_KEY] : [];
    await area.set({ [LOGS_STORAGE_KEY]: existing.filter(entry => !isCleanupSummary(entry)) });
    return true;
  } catch (err) {
    console.error('[GhostTrace] Temizlik ozetleri silinemedi:', err);
    return false;
  }
  };
  const result = flushChain.then(task, task);
  flushChain = result.then(() => {});
  return result;
}

/** Kayit zamanini yerelleştirilmis saat dizesine cevirir. */
export function formatLogTime(entry, locale = 'tr-TR') {
  const date = new Date(entry?.timestamp || Date.now());
  return date.toLocaleTimeString(locale, {
    hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit', fractionalSecondDigits: 3
  });
}

/** Loglari duz metne cevirir. Basliklar cagiran tarafindan yerelleştirilir. */
export function formatLogsAsText(logs, { title = 'GhostTrace diagnostics', locale = 'tr-TR' } = {}) {
  const line = '='.repeat(78);
  const header = [
    line,
    title,
    `${new Date().toLocaleString(locale)}  |  ${logs.length} kayit / entries`,
    line,
    ''
  ].join('\n');

  const rows = logs.map(entry => {
    const time = formatLogTime(entry, locale);
    const level = (entry.level || 'INFO').padEnd(7);
    const category = (entry.category || 'SYSTEM').padEnd(8);
    const domain = entry.domain ? `[${entry.domain}] ` : '';
    let text = `[${time}] [${level}] [${category}] ${domain}${entry.message}`;
    text += ` (${new Date(entry.timestamp).toISOString()})`;
    if (entry.details) {
      const detail = typeof entry.details === 'object'
        ? JSON.stringify(entry.details, null, 2)
        : String(entry.details);
      text += `\n    ${detail.replace(/\n/g, '\n    ')}`;
    }
    return text;
  });

  return header + rows.join('\n') + '\n';
}

/** Loglari JSON'a cevirir. */
export function formatLogsAsJSON(logs) {
  return JSON.stringify({
    app: 'GhostTrace',
    exportedAt: new Date().toISOString(),
    totalEntries: logs.length,
    logs
  }, null, 2);
}

/** Testler icin dahili durumu sifirlar. */
export function __resetLoggerForTests() {
  buffer = [];
  cachedLevel = null;
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
}
