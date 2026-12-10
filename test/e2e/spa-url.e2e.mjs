import { launchChrome, attachExtension, openExtensionPage, visit, evaluate,
  waitFor, sleep, createRunner, assertEqual } from './harness.mjs';
import { makeMsg, makeEval, applySettings } from './features-common.mjs';

const chrome = await launchChrome({ live: true });
const runner = createRunner();
try {
  const { extensionId } = await attachExtension(chrome.client);
  const page = await openExtensionPage(chrome.client, extensionId, 'options/options.html');
  const msg = makeMsg(chrome, page);
  const run = makeEval(chrome, page);
  const settings = patch => applySettings(msg, run, patch);
  await settings({ enabled: true, trackThirdParty: false, stripTrackingParams: true, periodicCleanEnabled: false });
  const tab = await visit(chrome.client, 'https://example.com/?utm_source=first&keep=yes#start');
  const site = code => evaluate(chrome.client, tab.sessionId, code);
  await waitFor('sayfa yuklendi', () => site(`return document.readyState === 'complete';`));
  const cleaned = () => waitFor('takip parametresi temizligi', () => site(`return !/[?&](utm_source|fbclid)=/.test(location.href);`));

  await runner.test('ilk URL ucuncu taraf gozlemi kapaliyken temizlenir', async () => {
    await cleaned();
    assertEqual(await site('return location.search + location.hash;'), '?keep=yes#start');
  });
  await runner.test('pushState state ve gecmis uzunlugunu korur', async () => {
    await chrome.client.send('Runtime.evaluate', { expression: 'document.body.click()', userGesture: true }, tab.sessionId);
    const length = await site(`history.pushState({route:2}, '', '/two?keep=2&utm_source=spa#section'); return history.length;`);
    await cleaned();
    assertEqual(await site('return history.length;'), length);
    assertEqual(await site('return history.state.route;'), 2);
    assertEqual(await site('return location.pathname + location.search + location.hash;'), '/two?keep=2#section');
  });
  await runner.test('replaceState adresi ve sonraki pushState temizlenir', async () => {
    await site(`history.replaceState({route:3}, '', '/three?fbclid=x'); return true;`);
    await cleaned();
    await site(`history.pushState({route:4}, '', '/four?utm_source=x&keep=4'); return true;`);
    await cleaned();
    assertEqual(await site('return location.pathname + location.search;'), '/four?keep=4');
    assertEqual(await site('return history.state.route;'), 4);
  });
  await runner.test('geri ve ileri gezinme korunur', async () => {
    await site('history.back(); return true;');
    await waitFor('geri gezinme', () => site(`return location.pathname === '/three';`));
    await cleaned();
    assertEqual(await site('return history.state.route;'), 3);
    await site('history.forward(); return true;');
    await waitFor('ileri gezinme', () => site(`return location.pathname === '/four';`));
    await cleaned();
  });
  await runner.test('ayar kapatilinca acik sayfada sonraki URL degistirilmez', async () => {
    await settings({ stripTrackingParams: false });
    await site(`history.pushState({}, '', '/off?utm_source=keep'); return true;`);
    await sleep(500);
    assertEqual(await site('return location.search;'), '?utm_source=keep');
  });
  await runner.test('hizli ardisik adres degisikliklerinde son hedef ve state korunur', async () => {
    await settings({ stripTrackingParams: true });
    await site(`history.replaceState({route:5}, '', '/fast?fbclid=x'); history.pushState({route:6}, '', '/last?utm_source=x&keep=6#end'); return true;`);
    await cleaned();
    assertEqual(await site('return location.pathname + location.search + location.hash;'), '/last?keep=6#end');
    assertEqual(await site('return history.state.route;'), 6);
  });
  await runner.test('gozlemci acikken yeni sayfada SPA temizligi bagimsiz calisir', async () => {
    await settings({ trackThirdParty: true });
    const fresh = await visit(chrome.client, 'https://example.com/?utm_source=observer&keep=1');
    const read = code => evaluate(chrome.client, fresh.sessionId, code);
    await waitFor('ilk adres', () => read(`return location.search === '?keep=1';`));
    await read(`history.pushState({route:9}, '', '/observer?fbclid=x&keep=9'); return true;`);
    await waitFor('gozlemci ile SPA', () => read(`return location.search === '?keep=9';`));
    assertEqual(await read('return history.state.route;'), 9);
  });
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  runner.summary();
  await chrome.close();
}
