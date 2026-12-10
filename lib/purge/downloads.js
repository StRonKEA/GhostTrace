// GhostTrace - Indirme KAYITLARI temizligi

import { createDomainScope, extractOriginUrl } from '../domain.js';
import { logSuccess, logError, LogCategory } from '../logger.js';
import { createPurgeContext, chunked } from './context.js';
import { ERASE_CHUNK_SIZE } from './constants.js';

/** Indirme kaydindan (url, finalUrl, referrer, blob: dahil) kontrol edilecek URL'leri cikarir. */
export function downloadUrls(item) {
  return [item?.url, item?.finalUrl, item?.referrer]
    .map(extractOriginUrl)
    .filter(Boolean);
}

/** Verilen indirme kayitlarini parcali siler. */
export async function eraseDownloads(targets, ctx, onChunkCount = null) {
  if (!chrome.downloads?.erase) return { count: 0, failed: targets.length > 0 };
  let count = 0;
  let failed = false;
  for (const chunk of chunked(targets, ERASE_CHUNK_SIZE)) {
    await ctx?.checkpoint?.();
    const erased = await Promise.all(
      chunk.map(item => chrome.downloads.erase({ id: item.id }).then(ids => ids.includes(item.id), () => false))
    );
    const chunkCount = erased.filter(Boolean).length;
    count += chunkCount;
    onChunkCount?.(chunkCount);
    failed ||= erased.some(value => !value);
  }
  return { count, failed };
}

/** Kapsama giren indirme kayitlarini siler. */
export async function cleanDownloadsForScope(scope, ctx) {
  if (!scope || !chrome.downloads?.search) return { count: 0 };

  let count = 0;
  try {
    // `query` ON FILTRESI: Chrome terimleri url / finalUrl / dosya adi icinde arar, yani TUM indirme listesini cekmek yerine aday kumesi daraltilir.
    const items = await chrome.downloads.search({ query: [scope.base] });
    const targets = items.filter(item => {
      const urls = downloadUrls(item);
      if (urls.length === 0) return false;
      if (!urls.some(u => scope.matches(u))) return false;
      return !urls.some(u => ctx.isDownloadProtected(u));
    });

    await eraseDownloads(targets, ctx, (n) => { count += n; });

    if (count > 0) {
      await logSuccess(LogCategory.PURGE, `${count} indirme kaydi silindi`, { count }, scope.base);
    }
    return { count, failed: targets.length - count };
  } catch (err) {
    await logError(LogCategory.PURGE, `Indirme kaydi temizleme hatasi: ${err.message}`, { error: String(err) }, scope.base);
    return { count, failed: 1 };
  }
}

/** Tek alan adi icin indirme kaydi temizligi. */
export async function cleanDownloadsForDomain(hostOrUrl, contextOverrides = {}) {
  const scope = createDomainScope(hostOrUrl);
  if (!scope) return { count: 0 };
  const ctx = contextOverrides.matchFor ? contextOverrides : await createPurgeContext(contextOverrides);
  return cleanDownloadsForScope(scope, ctx);
}
