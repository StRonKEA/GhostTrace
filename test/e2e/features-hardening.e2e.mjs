// KADEME 9: GIZLILIK SERTLESTIRME (elle hazirlik gerektirir).
//
// Bes sertlestirme anahtari chrome.privacy uzerinden yazilir ve GERI
// OKUNARAK dogrulanir. Bunun icin opsiyonel `privacy` izni gerekli.
//
// ON KOSUL: izin verilmis olmali. chrome.permissions.request kullanici jesti
// istiyor; CDP'nin userGesture bayragi istemi ACIYOR ama headless'ta kimse
// kapatmadigi icin cagri ASILIYOR. Izin yoksa bu takim SESSIZCE GECMEZ.
//
// Elle hazirlik:
//   1) Kalici bir profille tarayiciyi acin
//   2) Eklenti Ayarlar -> Gizlilik Sertlestirme -> izin ver
//   3) GT_PROFILE=<profil-yolu> npm run test:e2e:hardening

import {
  launchChrome, attachExtension, openExtensionPage, visit, evaluate, closeTarget,
  createRunner, assertEqual, assertOk, sleep
} from './harness.mjs';
import { makeMsg, makeEval } from './features-common.mjs';

const chrome = await launchChrome({
  live: true, headless: true,
  profileDir: process.env.GT_PROFILE || null,
  // Kayitli kurulum asagida yonetim API'siyle diskten yenilenir.
  refreshExtension: false,
  registeredExtension: Boolean(process.env.GT_PROFILE),
  keepProfile: Boolean(process.env.GT_PROFILE)
});
const runner = createRunner();
let setupError = null;
let cikis = 0;

/** Kalici olanlar - Chrome bunlari kaldirmiyor. */
const KALICI = ['blockThirdPartyCookies'];
/** Uzak sunucuda iz olusmasini ONLEYENLER. */
const ONLEYICI = ['disableNetworkPrediction', 'disableSearchSuggest', 'disableAlternateErrorPages'];

try {
  const { extensionId } = await attachExtension(chrome.client);
  if (process.env.GT_PROFILE) {
    const manager = await visit(chrome.client,'chrome://extensions');
    await evaluate(chrome.client,manager.sessionId,`await chrome.developerPrivate.reload(${JSON.stringify(extensionId)}, {failQuietly:true}); return true;`);
    await attachExtension(chrome.client);
    await closeTarget(chrome.client,manager.targetId);
  }
  const page = await openExtensionPage(chrome.client, extensionId, 'options/options.html');
  const msg = makeMsg(chrome, page);
  const run = makeEval(chrome, page);

  const izin = await run(`return await chrome.permissions.contains({ permissions: ['privacy'] });`);
  if (!izin) {
    console.error([
      '',
      'OLCUM YAPILAMAZ: opsiyonel `privacy` izni verilmemis.',
      '',
      'Izin olmadan applyHardening zaten available:false donuyor (bu durum',
      'features-system 7.3 ile ZATEN test ediliyor). Anahtarlarin tarayiciya',
      'GERCEKTEN yazilip yazilmadigini olcmek icin izin sart.',
      '',
      'Hazirlik:',
      '  1) Kalici bir profille tarayiciyi acin',
      '  2) Eklenti Ayarlar -> Gizlilik Sertlestirme -> izin ver',
      '  3) GT_PROFILE=<profil-yolu> npm run test:e2e:hardening',
      ''
    ].join('\n'));
    cikis = 2;
  } else {
    console.log(`\nKADEME 9: gizlilik sertlestirme (eklenti ${extensionId})\n`);

    await runner.test('9.1 Izin varken available:true doner', async () => {
      const r = await msg({ action: 'APPLY_HARDENING', hardening: {} });
      assertOk(r.success, 'cagri basarili olmali');
      assertEqual(r.outcome.available, true, 'izin varken available true olmali');
    });

    await runner.test('9.2 KALICI anahtarlar tarayiciya GERCEKTEN yazilir', async () => {
      const acik = Object.fromEntries(KALICI.map(k => [k, true]));
      const r = await msg({ action: 'APPLY_HARDENING', hardening: acik });

      for (const anahtar of KALICI) {
        assertOk(r.outcome.applied.some(a => a.startsWith(anahtar)),
          `${anahtar} uygulanmali; applied: ${JSON.stringify(r.outcome.applied)}`);
      }
      // GERI OKUMA: iddia degil tarayicinin kendi cevabi.
      assertEqual(r.state.values.blockThirdPartyCookies, true,
        '3. taraf cerezleri gercekten engellenmis olmali');
    });

    await runner.test('9.4 ONLEYICI anahtarlar (ag/arama) uygulanir', async () => {
      const r = await msg({
        action: 'APPLY_HARDENING',
        hardening: Object.fromEntries(ONLEYICI.map(k => [k, true]))
      });
      for (const anahtar of ONLEYICI) {
        const applied = r.outcome.applied.some(a => a.startsWith(anahtar));
        const unsupported = r.outcome.unsupported.includes(anahtar);
        const locked = r.outcome.notControllable.includes(anahtar);
        assertOk(applied || unsupported || locked,
          `${anahtar} uygulanmali, desteksiz veya kontrol edilemez bildirilmeli`);
        if (applied) assertEqual(r.state.values[anahtar], true, `${anahtar} geri okunmali`);
        if (locked) {
          assertEqual(r.state.levels[anahtar], 'not_controllable', `${anahtar} tarayici kilidi dogrulanmali`);
          console.log(`      -> ${anahtar}: Chrome degisiklige izin vermiyor (not_controllable)`);
        }
      }
    });

    await runner.test('9.5 TEK YONLU: kapatinca IZIN VERICI deger YAZILMAZ', async () => {
      // Kritik: eskiden kapali anahtar icin de set() cagriliyor ve tum
      // girdiler invert oldugu icin TRUE yaziliyordu - yani kullanicinin
      // Chrome ayarlarindan actigi korumayi eklenti geri kapatiyordu.
      await msg({ action: 'APPLY_HARDENING', hardening: { blockThirdPartyCookies: true } });
      const r = await msg({ action: 'APPLY_HARDENING', hardening: { blockThirdPartyCookies: false } });

      assertOk(r.outcome.released.includes('blockThirdPartyCookies'),
        `kapali anahtar "released" olmali (clear), applied degil: ${JSON.stringify(r.outcome)}`);
      assertOk(!r.outcome.applied.some(a => a.startsWith('blockThirdPartyCookies')),
        'kapali anahtar applied listesine girmemeli');
    });

    await runner.test('9.6 DURUM okuma tarayicinin GERCEK degerini verir', async () => {
      await msg({ action: 'APPLY_HARDENING', hardening: { disableNetworkPrediction: true } });
      const r = await msg({ action: 'APPLY_HARDENING', hardening: { disableNetworkPrediction: true } });
      assertEqual(r.state.available, true, 'durum okunabilmeli');
      assertEqual(r.state.values.disableNetworkPrediction, true, 'gercek deger okunmali');
      assertOk(typeof r.state.levels.disableNetworkPrediction === 'string',
        'levelOfControl bildirilmeli - kim kontrol ediyor gorunmeli');
    });

    await runner.test('9.7 TARAYICI zaten sikiysa bu SOYLENIR, kutu sessizce geri donmez',
      async () => {
        // Tarayici bir ayari kendi uyguluyorsa kapatmak etkisiz kalir ve
        // kutu geri isaretlenir. Dogru davranis bunu SOYLEMEK: kilitle ve
        // sebebini yaz. Bu test o bildirimi bekci altina alir.
        await msg({ action: 'APPLY_HARDENING', hardening: {} });   // hepsini birak
        await sleep(800);
        const r = await msg({ action: 'APPLY_HARDENING' });        // yalnizca oku

        assertOk(Array.isArray(r.state.browserEnforced),
          'state.browserEnforced alani yok - arayuz sebebi gosteremez');

        // Hicbirimiz kontrol etmiyorken deger sertlestirilmis olan her anahtar
        // bu listede olmali. Ham API'den bagimsiz olarak dogruluyoruz.
        const beklenen = [];
        for (const k of Object.keys(r.state.values)) {
          if (r.state.values[k] && r.state.levels[k] === 'controllable_by_this_extension') {
            beklenen.push(k);
          }
        }
        console.log(`      -> tarayicinin kendi sikilastirdiklari: ` +
          `${r.state.browserEnforced.join(', ') || '(yok)'}`);
        assertEqual(r.state.browserEnforced.sort(), beklenen.sort(),
          'tarayicinin zaten uyguladigi anahtarlar eksiksiz bildirilmeli');

        // Bildirilen anahtarin arayuzde KILITLI olmasi ve sebebini YAZMASI
        // gerekir; aksi halde kullanici yine sebepsiz geri donen kutu gorur.
        if (r.state.browserEnforced.length) {
          const anahtar = r.state.browserEnforced[0];
          // Arayuzu TAZELE. Mesajlar dogrudan gonderildigi icin sayfa kendini
          // yeniden cizmedi; kilit durumunu tazelemeden olcmek eski ekrani
          // olcmek olurdu.
          await chrome.client.send('Page.navigate',
            { url: `chrome-extension://${extensionId}/options/options.html` }, page.sessionId);
          await sleep(3000);
          const ui = await run(`
            const k = document.querySelector('[data-hardening=${JSON.stringify(anahtar)}]');
            return { kapali: k?.disabled,
              not: k?.closest('.toggle-item')?.querySelector('.setting-warning')?.textContent || null };`);
          console.log(`      -> ${anahtar}: kilitli=${ui.kapali}, not="${ui.not || ''}"`);
          assertEqual(ui.kapali, true, `${anahtar} kutusu kilitlenmemis`);
          assertOk(ui.not && ui.not.length > 5, `${anahtar} icin aciklama yazilmamis`);
        } else {
          console.log('      -> bu tarayicida hicbir anahtari tarayici kendi sikilastirmamis');
        }
      });

    // Temizlik: birakilan gecersiz kilmalari kaldir.
    await msg({ action: 'APPLY_HARDENING', hardening: {} });
    await sleep(500);
  }
} catch (err) {
  console.error('\nKURULUM HATASI:', err?.stack || err?.message || err);
  setupError = err;
} finally {
  if (cikis === 0) {
    const ok = runner.summary() && !setupError;
    cikis = ok ? 0 : 1;
  }
  await chrome.close();
  process.exit(cikis);
}
