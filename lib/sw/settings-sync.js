import { getSettings } from '../storage.js';
import { applyHardening, hardeningApplied } from '../privacy.js';
import { ensurePeriodicAlarm } from './alarms.js';
import { syncContentScriptRegistration } from './observer.js';
import { syncContextMenus } from './context-menu.js';
import { syncTrackingParamRules } from './dnr.js';

/** Butun adimlar denenir; kaydedilmis tercih uygulama hatasinda geri alinmaz. */
export async function syncSettings() {
  const errors = [];
  const attempt = async (component, task) => {
    try { await task(); } catch (error) { errors.push({ component, error: String(error?.message || error) }); }
  };
  await attempt('alarms', ensurePeriodicAlarm);
  await attempt('scripts', () => syncContentScriptRegistration({ strict: true }));
  await attempt('dnr', () => syncTrackingParamRules({ strict: true }));
  await attempt('menus', () => syncContextMenus({ strict: true }));
  let hardening;
  await attempt('hardening', async () => {
    let requested;
    hardening = await applyHardening(async () => {
      requested = (await getSettings()).hardening;
      return requested;
    });
    if (!hardeningApplied(hardening, requested)) throw new Error('HARDENING_NOT_APPLIED');
  });
  return { success: errors.length === 0, saved: true, applied: errors.length === 0, errors, hardening };
}
