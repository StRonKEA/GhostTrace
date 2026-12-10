// GhostTrace - Oturum Durumu.

import { recordStatsHistory } from './storage.js';
import { getRootDomain, normalizeDomain } from './domain.js';

const KEY_ORIGINS = 'gt_origins';
const KEY_CLEANUP_RESULTS = 'gt_cleanupResults';
const KEY_LOGIN_SUGGESTIONS = 'gt_loginSuggestions';
const KEY_LOGIN_DISMISSED = 'gt_loginDismissed';

export function recordOrigins(urls) {
  const origins = [];
  for (const raw of urls || []) {
    try {
      const parsed = new URL(raw);
      if (parsed.protocol === 'https:' || parsed.protocol === 'http:') origins.push(parsed.origin);
    } catch { /* gecersiz URL */ }
  }
  if (origins.length === 0) return Promise.resolve();
  return enqueueSession(async () => {
    const map = await read(KEY_ORIGINS, {});
    const now = Date.now();
    let changed = false;
    const keys = Object.keys(map);
    for (const origin of origins) {
      if (Object.hasOwn(map, origin) && now - map[origin] < 60_000 && keys.length <= 2000) continue;
      map[origin] = now;
      changed = true;
    }
    if (!changed) return;
    const next = Object.keys(map).length >= 2000
      ? Object.fromEntries(Object.entries(map).sort((a, b) => b[1] - a[1]).slice(0, 2000))
      : map;
    await write(KEY_ORIGINS, next);
  });
}

export function recordOrigin(url) {
  return recordOrigins([url]);
}

export async function getKnownOrigins() {
  return Object.keys(await read(KEY_ORIGINS, {}));
}

export function recordCleanupResult(host, result) {
  return enqueueSession(async () => {
    const map = await read(KEY_CLEANUP_RESULTS, {});
    map[normalizeDomain(host) || '*'] = { status: result.status, at: Date.now(),
      cookies: result.cookies || 0, history: result.history || 0,
      downloads: result.downloads || 0, storage: result.storage || 0 };
    return write(KEY_CLEANUP_RESULTS, Object.fromEntries(Object.entries(map)
      .sort((a, b) => b[1].at - a[1].at).slice(0, 300)));
  });
}

export async function getCleanupResult(host) {
  const clean = normalizeDomain(host);
  const map = await read(KEY_CLEANUP_RESULTS, {});
  if (!clean) return map['*'] || null;
  if (map[clean]) return map[clean];
  const root = getRootDomain(clean);
  return (root && root !== clean ? map[root] : null) || null;
}

const KEY_TAB_MAP = 'gt_tabMap';
const KEY_THIRD_PARTY = 'gt_thirdParty';
// Karsilasma sayimi gt_thirdParty'den AYRI ve budanmaz: "neyi temizlemeliyim" ile "bu oturumda neyle karsilastim" farkli sorular.
const KEY_THIRD_PARTY_SEEN = 'gt_thirdPartySeen';
// Ziyaret edilen ana siteler.
const KEY_VISITED_ROOTS = 'gt_visitedRoots';
const KEY_LAST_SWEEP = 'gt_lastSweep';
const KEY_STORAGE_ESTIMATES = 'gt_storageEstimates';
const KEY_BOOTSTRAPPED = 'gt_bootstrapped';
const KEY_REMOVAL_POLICY = 'gt_removalPolicy';

export const MAX_THIRD_PARTY_HOSTS = 400;
export const MAX_PARENTS_PER_HOST = 5;

/** Oturum deposu. local'e YEDEK YOK ve bu bilincli: yedek, gezinti izini diske yazardi. */
function area() {
  return chrome.storage.session || null;
}

async function read(key, fallback) {
  if (!area()) throw new Error('SESSION_STORAGE_UNAVAILABLE');
    const data = await area().get(key);
    return data[key] === undefined ? fallback : data[key];
}

/** Birden cok anahtari TEK cagrida okur (her biri icin ayri get atmaz). */
async function readMany(keys) {
  if (!area()) throw new Error('SESSION_STORAGE_UNAVAILABLE');
    const data = await area().get(keys);
    return Object.fromEntries(keys.map(key => [key, data[key] === undefined ? {} : data[key]]));
}

const MAX_SEEN_SITES_PER_HOST = 50;

/** Birden cok anahtari TEK cagrida yazar. */
async function writeMany(values) {
  if (!area()) return false;
  try {
    await area().set(values);
    return true;
  } catch (err) {
    console.warn('[GhostTrace] Oturum durumu yazilamadi:', err);
    return false;
  }
}

async function write(key, value) {
  if (!area()) return false;
  try {
    await area().set({ [key]: value });
    return true;
  } catch (err) {
    console.warn(`[GhostTrace] Oturum durumu yazilamadi (${key}):`, err);
    return false;
  }
}

// Sekme haritasi

let tabQueue = Promise.resolve();

/** Sekme haritasi uzerinde atomik okuma/yazma yapar. */
export function withTabMap(mutator, { strict = false } = {}) {
  const run = tabQueue.then(async () => {
    const tabMap = await read(KEY_TAB_MAP, {});
    const result = await mutator(tabMap);
    if (result && result.map) {
      const written = await write(KEY_TAB_MAP, result.map);
      if (strict && written !== true) throw new Error('TAB_MAP_WRITE_FAILED');
    }
    return result?.value;
  });
  tabQueue = run.then(() => undefined, () => undefined);
  return run;
}

export async function getTabMap() {
  return read(KEY_TAB_MAP, {});
}

/** Sekmenin URL'sini kaydeder; onceki URL'yi dondurur. */
export async function setTabUrl(tabId, url) {
  await recordOrigin(url);
  return withTabMap(map => {
    const previous = map[tabId] || '';
    if (previous === url) return { value: previous };
    map[tabId] = url;
    return { map, value: previous };
  });
}

/** Sekme kaydini siler; silinen URL'yi dondurur. */
export async function removeTab(tabId) {
  return withTabMap(map => {
    const previous = map[tabId] || '';
    if (!(tabId in map)) return { value: '' };
    delete map[tabId];
    return { map, value: previous };
  });
}

/** Gercek sekme listesinden haritayi yeniden kurar. */
export async function reconcileTabMap(isInternalUrl, { strict = false } = {}) {
  try {
    const tabs = await chrome.tabs.query({});
    const map = {};
    for (const tab of tabs) {
      if (tab?.incognito === true) continue;
      const url = tab?.url || tab?.pendingUrl || '';
      if (tab?.id !== undefined && url && !isInternalUrl(url)) {
        map[tab.id] = url;
      }
    }
    await withTabMap(() => ({ map, value: map }), { strict });
    await recordOrigins(Object.values(map));
    return map;
  } catch (err) {
    console.warn('[GhostTrace] Sekme haritasi eslenemedi:', err);
    if (strict) throw err;
    return {};
  }
}

/** Bu tarayici oturumunda bir kez calismasi gereken agir isler icin bayrak. */
let bootstrapRunning = false;
export async function claimBootstrap() {
  return enqueueSession(async () => {
    const done = await read(KEY_BOOTSTRAPPED, false);
    if ((bootstrapRunning && done?.state === 'running') || done === true || done?.state === 'complete') return false;
    if (!await write(KEY_BOOTSTRAPPED, { state: 'running', at: Date.now() })) throw new Error('BOOTSTRAP_STATE_UNAVAILABLE');
    bootstrapRunning = true;
    return true;
  });
}

export async function completeBootstrap() {
  return enqueueSession(async () => {
    if (!await write(KEY_BOOTSTRAPPED, { state: 'complete', at: Date.now() })) throw new Error('BOOTSTRAP_STATE_UNAVAILABLE');
    bootstrapRunning = false;
  });
}

export async function releaseBootstrap() {
  return enqueueSession(async () => { bootstrapRunning = false; return write(KEY_BOOTSTRAPPED, false); });
}

// 3. taraf izleyici haritasi

/** Icerik script'inden gelen 3. taraf host raporlarini birikitirir. hosts: kok alan adina indirgenmis host listesi. */
/** Oturum haritalari icin SERI yazma kuyrugu: birden cok sekmeden gelen raporlar oku-degistir-yaz yarisinda birbirini eziyordu. */
let sessionQueue = Promise.resolve();
export async function drainSessionWrites() {
  await tabQueue;
  await sessionQueue;
}
function enqueueSession(task) {
  const run = sessionQueue.then(task, task);
  sessionQueue = run.then(() => undefined, () => undefined);
  return run;
}

export async function recordThirdParty(parentHost, hosts) {
  if (!parentHost || !Array.isArray(hosts) || hosts.length === 0) return;
  // Kalici gecmis ayari acikSA diske de yazilir (varsayilan kapali).
  const written = await enqueueSession(() => recordThirdPartyUnsafe(parentHost, hosts));
  // Oturum yazmasi taahhut edildikten sonra istatistik arizasi ACK'i geri
  // cevirmemeli; aksi halde icerik script'inin tekrari cift sayar.
  if (written === true) {
    try { await recordStatsHistory('thirdParty', hosts.filter(h => h && h !== parentHost)); }
    catch (error) { console.warn('[GhostTrace] Gozlem istatistigi kaydedilemedi:', error); }
  }
  return written;
}

function trimLru(map, max, getTime) {
  const keys = Object.keys(map);
  if (keys.length <= max) return;
  keys.sort((a, b) => getTime(map[a]) - getTime(map[b]))
    .slice(0, keys.length - max)
    .forEach(key => delete map[key]);
}

async function recordThirdPartyUnsafe(parentHost, hosts) {
  // UC harita TEK get / TEK set ile.
  const { [KEY_THIRD_PARTY]: map, [KEY_THIRD_PARTY_SEEN]: seen, [KEY_VISITED_ROOTS]: ziyaret } =
    await readMany([KEY_THIRD_PARTY, KEY_THIRD_PARTY_SEEN, KEY_VISITED_ROOTS]);
  const now = Date.now();

  // Bildirimi GONDEREN sayfa, kullanicinin actigi sitedir.
  ziyaret[parentHost] = now;

  for (const host of hosts) {
    if (!host || host === parentHost) continue;
    const entry = map[host] || { count: 0, parents: [], lastSeen: 0 };
    entry.count++;
    entry.lastSeen = now;

    // KAYAN PENCERE: sabit ilk-N olsaydi populer bir CDN icin liste erken dolar, sonraki ana siteler hic girmez ve acik sayfanin altindan veri cekilirdi.
    if (!entry.parents.includes(parentHost)) {
      entry.parents.push(parentHost);
      if (entry.parents.length > MAX_PARENTS_PER_HOST) {
        entry.parents = entry.parents.slice(-MAX_PARENTS_PER_HOST);
      }
    }
    map[host] = entry;

    // Karsilasma sayimi: kac FARKLI ana sitede gorulduyse o anlamli buyukluk.
    const kayit = seen[host] || { count: 0, sites: [], lastSeen: 0 };
    kayit.count++;
    kayit.lastSeen = now;
    if (!kayit.sites.includes(parentHost)) {
      kayit.sites.push(parentHost);
      if (kayit.sites.length > MAX_SEEN_SITES_PER_HOST) {
        kayit.sites = kayit.sites.slice(-MAX_SEEN_SITES_PER_HOST);
      }
    }
    seen[host] = kayit;
  }

  // Kapasite asilirsa en eski kayitlari at (LRU).
  trimLru(seen, MAX_THIRD_PARTY_HOSTS, entry => entry.lastSeen || 0);
  trimLru(ziyaret, MAX_THIRD_PARTY_HOSTS, ts => ts);
  trimLru(map, MAX_THIRD_PARTY_HOSTS, entry => entry.lastSeen || 0);

  return writeMany({
    [KEY_THIRD_PARTY]: map,
    [KEY_THIRD_PARTY_SEEN]: seen,
    [KEY_VISITED_ROOTS]: ziyaret
  });
}

export async function getThirdPartyMap() {
  return read(KEY_THIRD_PARTY, {});
}

/**
 * Bir ana sitenin altinda oturum boyunca gorulen 3. taraf alan adi sayisi.
 * `gt_thirdParty` temizlikte budandigi icin buradan (`gt_thirdPartySeen`) okunur.
 * @param {(host: string) => boolean} matchesParent Kapsam esleyici (createDomainScope().matches)
 */
export async function countThirdPartyUnder(matchesParent) {
  if (typeof matchesParent !== 'function') return 0;
  const seen = await read(KEY_THIRD_PARTY_SEEN, {});
  let count = 0;
  for (const info of Object.values(seen)) {
    if ((info?.sites || []).some(site => matchesParent(site))) count++;
  }
  return count;
}

/** Oturumda ana site olarak gorulen root alan adlari (host -> zaman). */
export async function getVisitedRoots() {
  return read(KEY_VISITED_ROOTS, {});
}

/** Oturumda karsilasilan 3. taraflarin sayimi. */
export async function getThirdPartySeen() {
  return read(KEY_THIRD_PARTY_SEEN, {});
}

/** Eslesen host'un 3. taraf temizlik kaydini siler. */
export async function pruneThirdParty(matches) {
  // KUYRUGA GIRER.
  return enqueueSession(async () => {
    const map = await read(KEY_THIRD_PARTY, {});
    let changed = false;

    for (const host of Object.keys(map)) {
      if (matches(host)) {
        delete map[host];
        changed = true;
      }
    }

    if (changed) return write(KEY_THIRD_PARTY, map);
    return true;
  });
}

/** Ziyaret edilen kok kaydini siler. Onceden silme yolu HIC YOKTU. */
export async function clearVisitedRoots() {
  return enqueueSession(() => write(KEY_VISITED_ROOTS, {}));
}

export async function clearThirdPartySeen() {
  return enqueueSession(() => write(KEY_THIRD_PARTY_SEEN, {}));
}

export async function clearThirdParty() {
  return enqueueSession(() => write(KEY_THIRD_PARTY, {}));
}

// Depolama olcumleri (yalnizca RAPORLAMA).

const MAX_STORAGE_ESTIMATES = 300;

/** Bir origin icin tarayicinin bildirdigi kullanim degerini saklar. */
export async function recordStorageEstimate(host, usage) {
  if (!host || !Number.isFinite(usage) || usage <= 0) return;
  return enqueueSession(() => recordStorageEstimateUnsafe(host, usage));
}

async function recordStorageEstimateUnsafe(host, usage) {
  const map = await read(KEY_STORAGE_ESTIMATES, {});
  map[host] = { usage: Math.round(usage), at: Date.now() };
  trimLru(map, MAX_STORAGE_ESTIMATES, entry => entry.at || 0);
  return write(KEY_STORAGE_ESTIMATES, map);
}

export async function getStorageEstimates() {
  return read(KEY_STORAGE_ESTIMATES, {});
}

/** Eslesen origin'lerin olcumlerini toplar ve kayitlari SILER. */
export async function consumeStorageEstimates(matches) {
  // recordStorageEstimate ile AYNI kuyrukta: tuketme sirasinda gelen yeni bir olcum eskiden kaybolabiliyordu (oku-degistir-yaz yarisi).
  return enqueueSession(async () => {
    const map = await read(KEY_STORAGE_ESTIMATES, {});
    let total = 0;
    let changed = false;

    for (const [host, entry] of Object.entries(map)) {
      if (!matches(host)) continue;
      total += entry.usage || 0;
      delete map[host];
      changed = true;
    }

    if (changed && await write(KEY_STORAGE_ESTIMATES, map) !== true) throw new Error('STORAGE_ESTIMATE_WRITE_FAILED');
    return total;
  });
}

// Supurme kisitlamasi

/** Yetim domain taramasi pahalidir. */
/** Kurumsal politika durumu: oturum basi bir kez okunur, oturumla gider - kalici depoda eskimis politika kalmaz. */
export async function setRemovalPolicy(policy) {
  try {
    await chrome.storage.session.set({ [KEY_REMOVAL_POLICY]: policy });
  } catch {
    // Oturum deposu yoksa politika bilgisi yalnizca loglarda kalir.
  }
}

/** Doner: { history: boolean, downloads: boolean } | null (bilinmiyor) */
export async function getRemovalPolicy() {
  try {
    const data = await chrome.storage.session.get(KEY_REMOVAL_POLICY);
    return data?.[KEY_REMOVAL_POLICY] || null;
  } catch {
    return null;
  }
}

export async function claimSweepSlot(minIntervalMs) {
  const last = Number(await read(KEY_LAST_SWEEP, 0)) || 0;
  const now = Date.now();
  if (now - last < minIntervalMs) return false;
  await write(KEY_LAST_SWEEP, now);
  return true;
}

/** Kisitlamayi sifirlar (kullanici elle tetikledi). */
export async function resetSweepThrottle() {
  return write(KEY_LAST_SWEEP, 0);
}

// Akilli oturum algilama (yalnizca oturum belleginde - diske yazilmaz)

const MAX_LOGIN_SUGGESTIONS = 100;
const MAX_LOGIN_DISMISSED = 200;

export async function recordLoginSuggestion(host) {
  const clean = normalizeDomain(host);
  if (!clean) return false;
  const root = getRootDomain(clean) || clean;
  return enqueueSession(async () => {
    const { [KEY_LOGIN_SUGGESTIONS]: suggestions, [KEY_LOGIN_DISMISSED]: dismissed } =
      await readMany([KEY_LOGIN_SUGGESTIONS, KEY_LOGIN_DISMISSED]);
    if (Object.hasOwn(dismissed, clean) || Object.hasOwn(dismissed, root)) return false;
    if (Object.hasOwn(suggestions, clean)) return false;
    suggestions[clean] = Date.now();
    trimLru(suggestions, MAX_LOGIN_SUGGESTIONS, ts => ts || 0);
    await write(KEY_LOGIN_SUGGESTIONS, suggestions);
    return true;
  });
}

export async function hasLoginSuggestion(host) {
  const clean = normalizeDomain(host);
  if (!clean) return false;
  const root = getRootDomain(clean) || clean;
  const { [KEY_LOGIN_SUGGESTIONS]: suggestions, [KEY_LOGIN_DISMISSED]: dismissed } =
    await readMany([KEY_LOGIN_SUGGESTIONS, KEY_LOGIN_DISMISSED]);
  if (Object.hasOwn(dismissed, clean) || Object.hasOwn(dismissed, root)) return false;
  return Object.hasOwn(suggestions, clean) || Object.hasOwn(suggestions, root);
}

export async function dismissLoginSuggestion(host) {
  const clean = normalizeDomain(host);
  if (!clean) return;
  const root = getRootDomain(clean) || clean;
  return enqueueSession(async () => {
    const { [KEY_LOGIN_SUGGESTIONS]: suggestions, [KEY_LOGIN_DISMISSED]: dismissed } =
      await readMany([KEY_LOGIN_SUGGESTIONS, KEY_LOGIN_DISMISSED]);
    const now = Date.now();
    const hadRoot = Object.hasOwn(suggestions, root);
    delete suggestions[clean];
    delete suggestions[root];
    dismissed[clean] = now;
    if (hadRoot && root !== clean) dismissed[root] = now;
    trimLru(dismissed, MAX_LOGIN_DISMISSED, ts => ts || 0);
    await writeMany({
      [KEY_LOGIN_SUGGESTIONS]: suggestions,
      [KEY_LOGIN_DISMISSED]: dismissed
    });
  });
}

export async function clearLoginSuggestion(host) {
  const clean = normalizeDomain(host);
  if (!clean) return;
  const root = getRootDomain(clean) || clean;
  return enqueueSession(async () => {
    const suggestions = await read(KEY_LOGIN_SUGGESTIONS, {});
    if (!Object.hasOwn(suggestions, clean) && !Object.hasOwn(suggestions, root)) return;
    delete suggestions[clean];
    delete suggestions[root];
    await write(KEY_LOGIN_SUGGESTIONS, suggestions);
  });
}
