import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cleanupNotice } from '../lib/cleanup-feedback.js';
import { t } from '../lib/i18n.js';

test('success true olsa bile yarim kalan is tamamlandi mesaji almaz', () => {
  assert.equal(cleanupNotice({ success: true, remaining: 3 }), t('popup.cleanup_pending'));
  assert.equal(cleanupNotice({ success: true, deferred: true }), t('popup.cleanup_deferred'));
  assert.equal(cleanupNotice({ success: true, storageDiscoveryLimited: true }), t('popup.cleanup_limited'));
});

test('basarisiz sonuc genel basariya dusmez ve yeniden deneme vaat etmez', () => {
  assert.equal(cleanupNotice({ success: false, error: 'CLEANUP_INCOMPLETE' }), t('popup.cleanup_partial'));
  assert.equal(cleanupNotice({ failed: true, remaining: 2 }), t('popup.cleanup_partial'));
});

test('tamamlanmis sonuc normal basari sunumuna birakilir', () => {
  assert.equal(cleanupNotice({ success: true, complete: true }), '');
  assert.equal(cleanupNotice(null), '');
});
