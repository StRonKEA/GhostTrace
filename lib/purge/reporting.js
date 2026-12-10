import { logError, LogCategory } from '../logger.js';

export async function reportCleanup(result, task) {
  try {
    if (await task() === false) throw new Error('REPORT_WRITE_FAILED');
  } catch (error) {
    const message = String(error?.message || error);
    (result.reportingErrors ||= []).push(message);
    console.warn('[GhostTrace] Temizlik sonucu kaydi basarisiz:', error);
    try { await logError(LogCategory.SYSTEM, 'Temizlik sonucu kaydi basarisiz', { error: message }); }
    catch { /* Raporlama hatasi gercek silme sonucunu degistirmez. */ }
  }
}
