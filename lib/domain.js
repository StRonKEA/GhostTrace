// GhostTrace - Alan Adi Katmani (Domain Layer)

import { pslLiteral, pslWildcard, pslException, PSL_MAX_LABELS, PSL_VERSION } from './psl.js';
import { isTrackingParamForHost } from './tracking-params.js';

export { PSL_VERSION };

const IPV4_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const SUBDOMAIN_LABEL_RE = /^[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?$/;

// Web disi / tarayici ici semalar: bu adreslerde temizlenecek site verisi yoktur.
const INTERNAL_SCHEMES = [
  'chrome:', 'chrome-extension:', 'chrome-search:', 'chrome-untrusted:',
  'edge:', 'brave:', 'opera:', 'vivaldi:', 'moz-extension:', 'about:',
  'devtools:', 'view-source:', 'data:', 'blob:', 'filesystem:', 'file:',
  'javascript:', 'mailto:', 'tel:', 'ftp:'
];

/** Tarayici ici / web disi bir adres mi? Bos deger de "temizlenemez" sayilir. */
export function isInternalUrl(url) {
  if (!url) return true;
  const value = String(url).trim().toLowerCase();
  if (INTERNAL_SCHEMES.some(scheme => value.startsWith(scheme))) return true;
  // Ciplak host:port girdileri URL semasi degildir (localhost:8080 dahil).
  if (/^[^:/?#]+:\d+(?:[/?#]|$)/.test(value)) return false;
  const scheme = value.match(/^([a-z][a-z0-9+.-]*):/);
  return Boolean(scheme && !['http', 'https'].includes(scheme[1]));
}

/** Ham IPv4 adresi mi? */
function isIpv4Host(host) {
  if (!IPV4_RE.test(host)) return false;
  return host.split('.').every(part => Number(part) <= 255);
}

/** IP (v4/v6) veya baska sekilde kayit edilemeyen bir host mu? */
export function isIpHost(host) {
  return isIpv4Host(host) || host.includes(':');
}

/** URL ya da cıplak alan adi dizesinden normalize edilmis hostname cikarir. */
export function extractHostname(urlOrHost) {
  if (!urlOrHost) return '';
  const raw = String(urlOrHost).trim();
  // Ic katmanlar IPv6'yi parantezsiz tutar; yeniden normalize etmek kaybettirmemeli.
  if (/^[0-9a-f:.]+$/i.test(raw) && (raw.match(/:/g) || []).length >= 2) {
    try { return new URL(`http://[${raw}]`).hostname.slice(1, -1).toLowerCase(); }
    catch { return ''; }
  }
  if (!raw || isInternalUrl(raw)) return '';

  const candidate = raw.replace(/^\*\./, '');
  if (!candidate) return '';

  let host;
  try {
    const withScheme = candidate.includes('://') ? candidate : `http://${candidate}`;
    host = new URL(withScheme).hostname.toLowerCase();
  } catch {
    return '';
  }
  if (!host) return '';

  // IPv6 koseli parantezli gelir: [::1]
  if (host.startsWith('[') && host.endsWith(']')) return host.slice(1, -1);
  if (isIpHost(host)) return host;

  // Sondaki nokta kanonik degildir (example.com. === example.com)
  if (host.endsWith('.')) host = host.slice(0, -1);
  if (!host) return '';

  const labels = host.split('.');
  const lastIndex = labels.length - 1;
  if (!labels.every((label, index) => (index < lastIndex ? SUBDOMAIN_LABEL_RE : LABEL_RE).test(label))) return '';
  return host;
}

/** blob:https://... gibi sarilmis URL'den gercek http/https URL'sini cikarir. */
export function extractOriginUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return '';
  const trimmed = rawUrl.trim();
  if (trimmed.startsWith('blob:http://') || trimmed.startsWith('blob:https://')) {
    return trimmed.slice(5);
  }
  return trimmed;
}

/** Hostname'i kanonik forma indirir (bastaki www. yalnizca gercek alt alan/kok ise atilir). */
export function normalizeDomain(urlOrHost) {
  let host = extractHostname(urlOrHost);
  if (!host) return '';
  if (isIpHost(host)) return host;
  while (host.startsWith('www.')) {
    const rest = host.slice(4);
    const labels = rest.split('.');
    if (labels.length > publicSuffixLabelCount(labels)) host = rest;
    else break;
  }
  return host;
}

/** Cerezin domain alanindan ("...example.com") host cikarir. */
export function hostFromCookieDomain(cookieDomain) {
  if (!cookieDomain) return '';
  const raw = String(cookieDomain).startsWith('.') ? String(cookieDomain).slice(1) : String(cookieDomain);
  return extractHostname(raw);
}

/** Public Suffix List algoritmasi: verilen etiket dizisinin kac etiketi "public suffix"tir? (co.uk -> 2, github.io -> 2, com -> 1) */
function publicSuffixLabelCount(labels) {
  const n = labels.length;
  const maxLen = Math.min(n, PSL_MAX_LABELS);

  // 1. Istisna kurallari en yuksek onceliklidir (!city.kawasaki.jp)
  for (let len = maxLen; len >= 2; len--) {
    if (pslException().has(labels.slice(n - len).join('.'))) return len - 1;
  }

  // 2. En uzun eslesen birebir veya joker kural kazanir
  for (let len = maxLen; len >= 2; len--) {
    const candidate = labels.slice(n - len).join('.');
    if (pslLiteral().has(candidate)) return len;
    // *.bd kurali: "bd" joker anahtaridir, onunden gelen tek etiket suffixe dahildir
    if (pslWildcard().has(labels.slice(n - len + 1).join('.'))) return len;
  }

  // 3. Bilinmeyen TLD: tek etiketli public suffix varsayilir
  return 1;
}

/** Hostname'in public suffix kismini doner (kayit edilemeyen ust bolum). */
export function getPublicSuffix(urlOrHost) {
  const host = extractHostname(urlOrHost);
  if (!host || isIpHost(host) || !host.includes('.')) return '';
  const labels = host.split('.');
  return labels.slice(labels.length - publicSuffixLabelCount(labels)).join('.');
}

/** Kayit edilebilir kok alan adi (registrable domain / eTLD+1). */
export function getRootDomain(urlOrHost) {
  const host = extractHostname(urlOrHost);
  if (!host) return '';
  if (isIpHost(host)) return host;

  const clean = normalizeDomain(host);
  const labels = clean.split('.');
  if (labels.length === 1) return clean;

  const suffixLen = publicSuffixLabelCount(labels);
  // Host'un kendisi public suffix ise (ornek: "github.io") daha fazla indirgeyemeyiz.
  if (labels.length <= suffixLen) return clean;
  return labels.slice(labels.length - suffixLen - 1).join('.');
}

/** Verilen hostlar icin http/https origin varyasyonlarini uretir. */
export function buildOrigins(hosts) {
  const origins = new Set();
  for (const raw of hosts) {
    try {
      const url = new URL(raw);
      if (url.protocol === 'http:' || url.protocol === 'https:') origins.add(url.origin);
    } catch { /* Ciplak hostlar asagida genisletilir. */ }
    const host = extractHostname(raw);
    if (!host) continue;
    const authority = host.includes(':') ? `[${host}]` : host;
    origins.add(`https://${authority}`);
    origins.add(`http://${authority}`);
    if (!isIpHost(host) && !host.startsWith('www.')) {
      origins.add(`https://www.${host}`);
      origins.add(`http://www.${host}`);
    }
  }
  return [...origins];
}

/** Bir temizlik isleminin kapsamini tanimlar. */
export function createDomainScope(urlOrHost) {
  const host = extractHostname(urlOrHost);
  if (!host) return null;

  const clean = normalizeDomain(host);
  const root = getRootDomain(clean);
  const isRoot = clean === root;
  const base = isRoot ? root : clean;
  const ip = isIpHost(base);
  const baseLabels = base.split('.');
  const isBarePublicSuffix = !ip && baseLabels.length <= publicSuffixLabelCount(baseLabels);

  const matches = (candidateUrlOrHost) => {
    const candidate = normalizeDomain(candidateUrlOrHost);
    if (!candidate) return false;
    if (candidate === base) return true;
    if (ip || isBarePublicSuffix) return false;
    return candidate.endsWith(`.${base}`);
  };

  return {
    /** Kapsamin cipa aldigi alan adi (kok kural icin kok, alt kural icin alt) */
    base,
    /** Girdinin www.'suz hali */
    host: clean,
    /** Girdinin kayit edilebilir kok alan adi */
    root,
    /** Girdi kok alan adinin kendisi mi? */
    isRoot,
    isIp: ip,
    matches,
    /** Bir cerezin bu kapsama girip girmedigini soyler */
    matchesCookie: (cookie) => matches(hostFromCookieDomain(cookie?.domain)),
    /** chrome.cookies.getAll icin en dar filtre (alt alan adlari dahil doner) */
    cookieFilterDomain: base,
    /** chrome.history.search icin metin filtresi */
    searchText: base,
    /** Kapsamdaki bilinen hostlardan browsingData origin listesi uretir */
    originsFor(extraHosts = []) {
      return buildOrigins([base, ...extraHosts].filter(h => !h || matches(h) || h === base));
    }
  };
}

/**
 * URL'den bilinen pazarlama ve takip parametrelerini temizler ve temizlenen sayiyi doner.
 */
export function stripTrackingParamsDetailed(rawUrl) {
  if (!rawUrl || isInternalUrl(rawUrl)) return { url: rawUrl, removed: 0 };
  try {
    const url = new URL(rawUrl);
    if (!url.search) return { url: rawUrl, removed: 0 };

    const toRemove = [];
    for (const key of url.searchParams.keys()) {
      if (isTrackingParamForHost(key, url.hostname)) {
        toRemove.push(key);
      }
    }

    if (toRemove.length === 0) return { url: rawUrl, removed: 0 };

    for (const key of toRemove) {
      url.searchParams.delete(key);
    }

    return { url: url.toString(), removed: toRemove.length };
  } catch {
    return { url: rawUrl, removed: 0 };
  }
}

/**
 * URL'den bilinen pazarlama ve takip parametrelerini temizler.
 * Takip parametresi yoksa veya gecersiz URL ise girdiyi degistirmeden doner.
 */
export function stripTrackingParams(rawUrl) {
  return stripTrackingParamsDetailed(rawUrl).url;
}
