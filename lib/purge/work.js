// Silme islemleri tek kuyrukta: cakisan site/toplu temizligi birlikte calismaz.
let queue = Promise.resolve();

export function serializePurge(task) {
  const run = queue.then(task, task);
  queue = run.catch(() => {});
  return run;
}

export function isIncompleteResult(result) {
  return Boolean(result?.failed || result?.deferred || result?.remaining > 0 || result?.truncated);
}

export function cleanupStatus(result) {
  if (result.noHostAccess || result.limitedAccess) return 'access';
  if (result.deferred) return 'deferred';
  if (result.failed) return 'partial';
  if (result.truncated || result.remaining > 0) return 'pending';
  if (result.protected) return 'protected';
  if (result.storageDiscoveryLimited) return 'limited';
  return 'complete';
}
