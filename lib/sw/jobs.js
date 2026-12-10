// Devam isinin amaci alarm adinda korunur; URL yolu/sorgusu saklanmaz.
import { createDomainScope } from '../domain.js';
import { CONTINUATION_DELAY_MS } from './constants.js';

const JOB_PREFIX = 'gt:job:';
const RETRIES_KEY = 'gt_jobRetries';

export function jobName(target, kind = 'site') {
  let scope = createDomainScope(target)?.base;
  try { scope = new URL(target).origin; } catch { /* Host girdisi */ }
  return `${JOB_PREFIX}${kind}:${encodeURIComponent(scope || '*')}`;
}

export function parseJob(name) {
  if (!name.startsWith(JOB_PREFIX)) return null;
  const [kind, encoded] = name.slice(JOB_PREFIX.length).split(':');
  if (!['site', 'history', 'bulk'].includes(kind)) return null;
  try { return { kind, target: decodeURIComponent(encoded) }; } catch { return null; }
}

let retryQueue = Promise.resolve();
export async function drainRetryWrites() { await retryQueue; }

export function scheduleRetry(name, result, { counterKey = name, keepAlarm = false } = {}) {
  const task = retryQueue.then(() => updateRetry(name, result, counterKey, keepAlarm));
  retryQueue = task.catch(() => {});
  return task;
}

async function updateRetry(name, result, counterKey, keepAlarm) {
  if (!chrome.storage.session) throw new Error('RETRY_STORAGE_UNAVAILABLE');
  const retryableFailure = Boolean(result.failed && !result.nonRetryable);
  if (!(retryableFailure || result.deferred || result.truncated || result.remaining > 0)) {
    if (!keepAlarm) await chrome.alarms.clear(name);
    const data = await chrome.storage.session.get(RETRIES_KEY);
    const retries = data[RETRIES_KEY] || {};
    delete retries[counterKey];
    await chrome.storage.session.set({ [RETRIES_KEY]: retries });
    return false;
  }
  const data = await chrome.storage.session.get(RETRIES_KEY);
  const retries = data[RETRIES_KEY] || {};
  const progress = (result.cookies || 0) + (result.history || 0) + (result.downloads || 0);
  // Acik sekme/koruma nedeniyle erteleme hata denemesi sayilmaz.
  if (!result.deferred && progress === 0 && retries[counterKey] >= 7) {
    await chrome.alarms.clear(name);
    delete retries[counterKey];
    await chrome.storage.session.set({ [RETRIES_KEY]: retries });
    return false;
  }
  const attempt = progress > 0 ? 0 : result.deferred
    ? (retries[counterKey] || 0) : Math.min((retries[counterKey] || 0) + 1, 7);
  retries[counterKey] = attempt;
  await chrome.storage.session.set({ [RETRIES_KEY]: Object.fromEntries(Object.entries(retries).slice(-500)) });
  await chrome.alarms.create(name, {
    when: Date.now() + Math.min(CONTINUATION_DELAY_MS * 2 ** Math.max(0, attempt - 1), 60 * 60 * 1000)
  });
  return true;
}
