import { visit, evaluate, closeTarget } from './harness.mjs';

/** Chrome'un yonetim arayuzunun kullandigi API; yalnizca gecici test profili. */
export async function withholdHostAccess(client, extensionId, { temporaryProfile }) {
  if (!temporaryProfile) throw new Error('Izin hazirligi yalnizca gecici profilde calisir');
  const page = await visit(client, `chrome://extensions/?id=${extensionId}`);
  try {
    await evaluate(client, page.sessionId, `
      await chrome.developerPrivate.updateExtensionConfiguration({
        extensionId: ${JSON.stringify(extensionId)},
        hostAccess: chrome.developerPrivate.HostAccess.ON_CLICK
      });
      const info = await chrome.developerPrivate.getExtensionInfo(${JSON.stringify(extensionId)});
      if (info.permissions.runtimeHostPermissions.hostAccess !== 'ON_CLICK') {
        throw new Error('Chrome site erisimini daraltmadi');
      }
      return true;
    `);
  } finally {
    await closeTarget(client, page.targetId);
  }
}
