// GhostTrace - Cerez Katmani.

import { hostFromCookieDomain } from './domain.js';

const encoder = new TextEncoder();

/** Cerezin depoda kapladigi yaklasik ama OLCULEN bayt buyuklugu. */
export function estimateCookieBytes(cookie) {
  if (!cookie) return 0;
  const parts = [
    cookie.name || '',
    cookie.value || '',
    cookie.domain || '',
    cookie.path || '',
    cookie.sameSite || ''
  ].join('');
  // Sabit ek: expiration/flags gibi kayit ustyapisi
  return encoder.encode(parts).length + 48;
}

/** Cerezi tekilleştirmek icin kullanilan kimlik. */
function cookieKey(cookie) {
  const partition = cookie.partitionKey ? JSON.stringify(cookie.partitionKey) : '';
  return `${cookie.name}\0${cookie.domain}\0${cookie.path}\0${cookie.storeId || ''}\0${partition}`;
}

/** Cerezin silinmesi icin gerekli tek hedef URL'yi uretir. */
export function cookieRemovalUrl(cookie, { forceScheme = null } = {}) {
  const host = hostFromCookieDomain(cookie.domain);
  if (!host) return '';
  const scheme = forceScheme || (cookie.secure ? 'https' : 'http');
  const path = cookie.path && cookie.path.startsWith('/') ? cookie.path : '/';
  return `${scheme}://${host.includes(':') ? `[${host}]` : host}${path}`;
}

/** Iki cerez kaydi ayni cerez mi? */
function sameCookie(a, b) {
  const store = (v) => (v === undefined || v === null || v === '' ? '0' : String(v));
  const part = (v) => JSON.stringify(v || null);
  return a.name === b.name
    && a.domain === b.domain
    && (a.path || '/') === (b.path || '/')
    && store(a.storeId) === store(b.storeId)
    && part(a.partitionKey) === part(b.partitionKey);
}


/** Tekil cerez siler. */
const cookieQueues = new Map();
export function removeCookie(cookie, options = {}) {
  const key = `${cookie?.storeId || '0'}:${cookie?.name || ''}`;
  const task = (cookieQueues.get(key) || Promise.resolve()).then(() => removeCookieChecked(cookie, options));
  const tail = task.catch(() => {});
  cookieQueues.set(key, tail);
  void tail.then(() => { if (cookieQueues.get(key) === tail) cookieQueues.delete(key); });
  return task;
}

async function removeCookieChecked(cookie, { shouldPreserve = null, checkpoint = null } = {}) {
  try { await checkpoint?.(); } catch {
    return { removed: false, bytes: 0, failure: { reason: 'CLEANUP_STATE_CHANGED' } };
  }
  // Adi BOS olan cerez gecerlidir ve silinebilir.
  if (cookie?.name === undefined || cookie?.name === null || !cookie?.domain) {
    return { removed: false, bytes: 0, collateral: 0 };
  }

  let sonHata = null;
  let anyAbsent = false;
  const attempts = [cookieRemovalUrl(cookie)];
  // Secure bayragi ile gercek sema uyusmazsa (nadir) diger semayi da dene.
  const alternate = cookieRemovalUrl(cookie, { forceScheme: cookie.secure ? 'http' : 'https' });
  if (alternate && alternate !== attempts[0]) attempts.push(alternate);

  for (const url of attempts) {
    if (!url) continue;
    const details = { url, name: cookie.name };
    if (cookie.storeId) details.storeId = cookie.storeId;
    if (cookie.partitionKey) details.partitionKey = cookie.partitionKey;

    const filter = {
      url,
      name: cookie.name,
      ...(cookie.storeId ? { storeId: cookie.storeId } : {}),
      ...(cookie.partitionKey ? { partitionKey: cookie.partitionKey } : {})
    };

    // Yalnizca KORUNMASI GEREKENLER geri konur; korumasizi geri koymak paralel silmede "silindi denir, diskte kalir" uretir.
    let korunacak = [];
    let gorunenler = null;
    const taramaGerekli = Boolean(shouldPreserve);
    if (taramaGerekli) {
      try {
        gorunenler = await chrome.cookies.getAll(filter);
        korunacak = (gorunenler || [])
          .filter(other => !sameCookie(other, cookie))
          .filter(other => shouldPreserve(other));
      } catch {
        return { removed: false, bytes: 0, collateral: 0,
          failure: { domain: cookie.domain, name: cookie.name, reason: 'PRESERVATION_READ_FAILED' } };
      }
    }

    // Chrome remove domain/path kimligi kabul etmez. Korumali eslesen cerez
    // varsa onu silip geri koymayi denemek yerine bu belirsiz hedefi atla.
    if (korunacak.length) {
      return { removed: false, bytes: 0, collateral: 0,
        failure: { domain: cookie.domain, name: cookie.name, reason: 'AMBIGUOUS_PROTECTED_COOKIE' } };
    }

    try {
      const before = gorunenler || await chrome.cookies.getAll(filter);
      if (!before.some(candidate => sameCookie(candidate, cookie))) {
        anyAbsent = true;
        continue;
      }
      await checkpoint?.();
      const result = await chrome.cookies.remove(details);
      // remove() basarisizlikta hata atmaz; null doner ve sebebi lastError'a yazar.
      if (!result && chrome.runtime?.lastError) {
        sonHata = chrome.runtime.lastError.message || String(chrome.runtime.lastError);
      }
      if (result) {
        const after = await chrome.cookies.getAll(filter);
        if (after.some(candidate => sameCookie(candidate, cookie))) {
          sonHata = 'TARGET_COOKIE_REMAINS';
          continue;
        }
        const removed = before.filter(candidate => !after.some(other => sameCookie(candidate, other)));
        return { removed: true, count: removed.length, bytes: removed.reduce((sum, candidate) => sum + estimateCookieBytes(candidate), 0), collateral: 0, restored: 0, failedRestores: [] };
      }
    } catch (err) {
      if (err?.message?.startsWith('CLEANUP_STATE_CHANGED')) {
        return { removed: false, bytes: 0, collateral: 0, failure: { reason: 'CLEANUP_STATE_CHANGED' } };
      }
      sonHata = err?.message || String(err);
      // Sonraki adaya gec
    }
  }

  if (!sonHata && anyAbsent) {
    return { removed: false, bytes: 0, collateral: 0, absent: true };
  }

  // Basarisizlikta KIM oldugunu ve NEDEN oldugunu tasi.
  return {
    removed: false,
    bytes: 0,
    collateral: 0,
    failure: {
      name: cookie.name,
      domain: cookie.domain,
      path: cookie.path || '/',
      secure: Boolean(cookie.secure),
      hostOnly: Boolean(cookie.hostOnly),
      partitioned: Boolean(cookie.partitionKey),
      reason: sonHata || 'sebep bildirilmedi'
    }
  };
}

/** Paralel cerez silme parca boyu: 3000 cerezlik profilde Promise.all bir anda 3000-6000 IPC kuyruga koyuyordu. */
const COOKIE_CHUNK_SIZE = 200;

/** Cerez listesini parcali siler ve sonuclari toplar. */
export async function removeCookies(cookies, { shouldPreserve = null, checkpoint = null } = {}) {
  const out = { count: 0, bytes: 0, failed: 0, failures: [], failedRestores: [] };

  for (let offset = 0; offset < cookies.length; offset += COOKIE_CHUNK_SIZE) {
    if (checkpoint) {
      try { await checkpoint(); } catch {
        out.failed += cookies.length - offset;
        return out;
      }
    }
    const chunk = cookies.slice(offset, offset + COOKIE_CHUNK_SIZE);
    const results = await Promise.all(
      chunk.map(cookie => removeCookie(cookie, { shouldPreserve, checkpoint }))
    );
    for (const result of results) {
      if (result.removed) {
        out.count += result.count || 1;
        out.bytes += result.bytes;
      } else if (!result.absent) {
        out.failed++;
        if (result.failure) out.failures.push(result.failure);
      }
      if (result.failedRestores?.length) out.failedRestores.push(...result.failedRestores);
    }
  }

  out.ambiguousOnly = out.failed > 0
    && out.failedRestores.length === 0
    && out.failures.length === out.failed
    && out.failures.every(f => f.reason === 'AMBIGUOUS_PROTECTED_COOKIE');

  return out;
}

/** Cerezleri getirir ve tekilleştirir. `domain` verilirse Chrome zaten alt alan adlarini da dondurur, bu yuzden eski koddaki "host + .host" ikili sorgusu gereksizdir. */
export async function fetchCookies({ domain = null } = {}) {
  const baseFilter = domain ? { domain } : {};
  const queries = [chrome.cookies.getAll(baseFilter)];

  // Bolumlenmis (CHIPS) cerezler icin ikinci sorgu. partitionKey:{} teorik olarak ikisini de doner ama Chrome 122-128'de regresyon yasandi; tek ek cagri, kacirilan cerezden ucuz. cookieKey ile tekillestirilir.
  queries.push(chrome.cookies.getAll({ ...baseFilter, partitionKey: {} }));

  const results = await Promise.all(queries);
  const unique = new Map();
  for (const list of results) {
    if (!Array.isArray(list)) continue;
    for (const cookie of list) {
      if (cookie?.domain) unique.set(cookieKey(cookie), cookie);
    }
  }
  return [...unique.values()];
}

// Siniflandirma

// Bilinen oturum/kimlik cerez adlari (birebir eslesme)
const AUTH_COOKIE_NAMES = new Set([
  'sid', 'hsid', 'ssid', 'apisid', 'sapisid', 'sidcc', 'osid', 'login_info',
  '__secure-1psid', '__secure-1papisid', '__secure-1psidcc',
  'user_session', '__host-user_session',
  'auth_token', 'ct0', 'remember_me', 'sessionid', 'phpsessid', 'jsessionid',
  'asp.net_sessionid', 'connect.sid', 'csrftoken', 'xsrf-token', 'csrf_token',
  'cf_clearance', 'access_token', 'refresh_token', 'id_token'
]);

// Ad icinde aranan oturum ipuclari.
const SESSION_HINTS = ['session', 'sess_', '_sess', 'auth', 'token', 'login', 'logged', 'jwt', 'sso', 'oauth', 'credential'];

// Birebir eslesmesi gereken izleyici adlari
const TRACKER_COOKIE_NAMES = new Set([
  'fr', 'sb', 'datr', 'ide', 'anj', 'uuid2', 'test_cookie',
  'muc_ads', 'guest_id', 'guest_id_marketing', 'guest_id_ads',
  'personalization_id', 'gdpr', 'euconsent-v2',
  '__secure-enid', '__secure-yec', '__secure-rollout_token',
  '__secure-3psid', '__secure-3papisid', '__secure-3psidcc'
]);

// Izleyici on ekleri
const TRACKER_PREFIXES = [
  '_ga', '_gid', '_gat', '_gcl', '__utm', '_fbp', '_fbc', '_hj', '_clck', '_clsk',
  '_tt_', '_ttp', '_pin_', '_uetsid', '_uetvid', 'amplitude_', 'mp_', 'ajs_',
  'hubspotutk', '__hstc', '__hssrc', '__hssc', 'intercom-', 'mixpanel',
  '_scid', '_rdt_', 'yandexuid', '_ym_'
];

/** Cerez izleyici/analitik gorunumlu mu? */
export function isLikelyTrackingCookie(cookie) {
  const name = cookie?.name?.toLowerCase();
  if (!name) return false;
  if (TRACKER_COOKIE_NAMES.has(name)) return true;
  return TRACKER_PREFIXES.some(prefix => name.startsWith(prefix));
}

/** Cerez oturum/kimlik dogrulama gorunumlu mu? */
export function isLikelySessionCookie(cookie) {
  const name = cookie?.name?.toLowerCase();
  if (!name) return false;
  if (isLikelyTrackingCookie(cookie)) return false;
  if (AUTH_COOKIE_NAMES.has(name)) return true;
  if (name.startsWith('__secure-') || name.startsWith('__host-')) return true;
  if (name.startsWith('wordpress_logged_in')) return true;
  return SESSION_HINTS.some(hint => name.includes(hint));
}

/** 'session' | 'tracker' | 'other' */
export function classifyCookie(cookie) {
  if (isLikelyTrackingCookie(cookie)) return 'tracker';
  if (isLikelySessionCookie(cookie)) return 'session';
  return 'other';
}

// Koruma kaliplari

const patternCache = new Map();

/** Regex ozel karakterlerini kacirir (joker * haric). */
function escapeForPattern(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Kullanici kalibini guvenli bir esitleyiciye cevirir. */
export function compileKeepPattern(pattern) {
  const clean = String(pattern || '').trim().toLowerCase();
  if (!clean) return null;
  if (patternCache.has(clean)) return patternCache.get(clean);

  let matcher;
  if (clean.includes('*')) {
    const source = `^${clean.split('*').map(escapeForPattern).join('.*')}$`;
    try {
      const regex = new RegExp(source, 'i');
      matcher = (name) => regex.test(name);
    } catch {
      matcher = (name) => name === clean;
    }
  } else {
    matcher = (name) => name === clean;
  }

  patternCache.set(clean, matcher);
  return matcher;
}

/** Cerez adi verilen kaliplardan herhangi birine uyuyor mu? */
export function matchesKeepPatterns(cookieName, patterns) {
  const name = String(cookieName || '').toLowerCase();
  if (!name || !Array.isArray(patterns)) return false;
  return patterns.some(pattern => {
    const matcher = compileKeepPattern(pattern);
    return matcher ? matcher(name) : false;
  });
}

/** Kurala gore cerez korunacak mi? keepMode: 'all' (hepsi) | 'session' (yalnizca oturum cerezleri) | 'custom' (kalip) */
export function shouldKeepCookie(cookie, rule) {
  if (!rule) return false;
  const keepMode = rule.keepMode || 'all';

  if (keepMode === 'session') return isLikelySessionCookie(cookie);
  if (keepMode === 'custom') {
    const patterns = Array.isArray(rule.keepCookies) ? rule.keepCookies : [];
    if (patterns.length === 0) return false;
    return matchesKeepPatterns(cookie?.name, patterns);
  }
  return true;
}

/** Testler icin kalip onbellegini bosaltir. */
export function __clearPatternCacheForTests() {
  patternCache.clear();
}
