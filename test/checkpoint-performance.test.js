import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installChromeStub } from './helpers/chrome-stub.js';
installChromeStub();
const storage = await import('../lib/storage.js');
const { createPurgeContext, guardPurgeContext } = await import('../lib/purge/context.js');

test('imza onbellegi istatistik yazmasina izin verirken yeni korumayi durdurur', async () => {
  installChromeStub();
  storage.__resetCacheForTests();
  await storage.updateSettings({ ...storage.DEFAULT_SETTINGS });
  const ctx = await guardPurgeContext(await createPurgeContext());
  for (let i = 0; i < 100; i++) await ctx.checkpoint();
  await storage.incrementStats({ cookies: 1 });
  await ctx.checkpoint();
  await storage.updateSettings({ rules: { 'example.com': { type: 'white' } } });
  await assert.rejects(ctx.checkpoint(), /CLEANUP_STATE_CHANGED/);
  assert.equal(ctx.deferred, true);
});
