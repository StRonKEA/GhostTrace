import { t } from './i18n.js';

/** Eksik sonuclar basari mesaji olarak sunulmaz. */
export function cleanupNotice(result) {
  if (!result) return '';
  if (result.protected || result.status === 'protected') return t('popup.cleanup_protected');
  if (result.noHostAccess || result.limitedAccess || result.status === 'access') return t('popup.cleanup_access');
  if (result.deferred || result.status === 'deferred') return t('popup.cleanup_deferred');
  if (result.failed || result.status === 'partial' || result.error === 'CLEANUP_INCOMPLETE') return t('popup.cleanup_partial');
  if (result.truncated || result.remaining > 0 || result.status === 'pending') return t('popup.cleanup_pending');
  if (result.storageDiscoveryLimited || result.status === 'limited') return t('popup.cleanup_limited');
  if (result.reportingErrors?.length) return t('popup.cleanup_reporting');
  return '';
}
