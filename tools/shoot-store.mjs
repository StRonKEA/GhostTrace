#!/usr/bin/env node
/**
 * Chrome Web Store gorselleri: 1280x800 ekran goruntuleri + 440x280 promo.
 *
 * Markali Chrome 137+ `--load-extension`'i kaldirdigi icin eklenti CDP
 * `Extensions.loadUnpacked` ile yuklenir (Chrome 129+, --enable-unsafe-extension-debugging).
 * Harici bagimlilik yok; Node 22+ yerlesik WebSocket kullanilir.
 *
 * Kullanim: node tools/shoot-store.mjs [cikti-dizini]   (varsayilan: docs/store)
 *           CHROME_EXECUTABLE=... ile farkli bir Chromium verilebilir.
 */

import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const CHROME = process.env.CHROME_EXECUTABLE || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const EXT_DIR = path.resolve('.');
const OUT = path.resolve(process.argv[2] || 'docs/store');
const PORT = Number(process.env.CDP_PORT || 9340);
mkdirSync(OUT, { recursive: true });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class Cdp {
  constructor(url) { this.url = url; this.id = 1; this.pending = new Map(); }
  connect() {
    return new Promise((resolve, reject) => {
      this.ws = new WebSocket(this.url);
      this.ws.addEventListener('open', () => resolve(this));
      this.ws.addEventListener('error', () => reject(new Error('CDP baglantisi kurulamadi')));
      this.ws.addEventListener('message', (event) => {
        const msg = JSON.parse(event.data);
        const p = msg.id && this.pending.get(msg.id);
        if (!p) return;
        this.pending.delete(msg.id);
        if (msg.error) p.reject(new Error(msg.error.message));
        else p.resolve(msg.result);
      });
    });
  }
  send(method, params = {}, { timeoutMs = 30000 } = {}) {
    const id = this.id++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
      setTimeout(() => { if (this.pending.delete(id)) reject(new Error(`CDP zaman asimi: ${method}`)); }, timeoutMs);
    });
  }
  close() { try { this.ws.close(); } catch { /* kapali */ } }
}

const httpJson = async (url, method = 'GET') => {
  const res = await fetch(url, { method });
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${url}`);
  return res.json();
};

async function waitFor(label, fn, timeoutMs = 20000, intervalMs = 250) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    try { last = await fn(); if (last) return last; } catch (err) { last = err.message; }
    await sleep(intervalMs);
  }
  throw new Error(`beklenen kosul olusmadi: ${label} (son: ${JSON.stringify(last)})`);
}

const KURALLAR = {
  'claude.ai': { domain: 'claude.ai', type: 'white', subdomains: false, keepMode: 'all', addedAt: 1755000000000 },
  'chatgpt.com': { domain: 'chatgpt.com', type: 'white', subdomains: true, keepMode: 'all', addedAt: 1755000000000 },
  'accounts.google.com': { domain: 'accounts.google.com', type: 'white', subdomains: false, keepMode: 'all', addedAt: 1755000000000 },
  'r10.net': { domain: 'r10.net', type: 'grey', subdomains: false, keepMode: 'session', addedAt: 1755000000000 },
  'ornek.com': { domain: 'ornek.com', type: 'white', subdomains: false, keepMode: 'custom', keepCookies: ['sid', 'token'], addedAt: 1755000000000 }
};
const ISTATISTIK = {
  cookiesDeleted: 18432, historyDeleted: 9210, storageCleaned: 312, downloadsDeleted: 47,
  trackingParamsStripped: 1286, bytesFreed: 4278190, storageBytesFreed: 1572864,
  totalCleans: 964, lastCleanedAt: Date.now() - 1000 * 60 * 12
};

const profileDir = mkdtempSync(path.join(tmpdir(), 'gt-store-'));
const chrome = spawn(CHROME, [
  '--headless',
  `--user-data-dir=${profileDir}`,
  '--enable-unsafe-extension-debugging',
  `--remote-debugging-port=${PORT}`,
  '--no-first-run',
  '--no-default-browser-check',
  '--disable-gpu',
  '--hide-scrollbars',
  'about:blank'
], { stdio: ['ignore', 'pipe', 'pipe'] });

let pageCdp = null;
const temizle = () => {
  try { pageCdp?.close(); } catch { /* kapali */ }
  try { chrome.kill(); } catch { /* kapali */ }
  setTimeout(() => { try { rmSync(profileDir, { recursive: true, force: true }); } catch { /* kilitli */ } }, 1200);
};
process.on('exit', () => { try { chrome.kill(); } catch { /* kapali */ } });

try {
  const version = await waitFor('Chrome debug portu', () => httpJson(`http://127.0.0.1:${PORT}/json/version`), 30000, 400);
  const browser = new Cdp(version.webSocketDebuggerUrl);
  await browser.connect();
  const { id: extId } = await browser.send('Extensions.loadUnpacked', { path: EXT_DIR });
  browser.close();
  console.log('eklenti:', extId);

  const page = await httpJson(`http://127.0.0.1:${PORT}/json/new?${encodeURIComponent(`chrome-extension://${extId}/options/options.html`)}`, 'PUT')
    .catch(() => httpJson(`http://127.0.0.1:${PORT}/json/new?${encodeURIComponent(`chrome-extension://${extId}/options/options.html`)}`, 'GET'));
  pageCdp = new Cdp(page.webSocketDebuggerUrl);
  await pageCdp.connect();
  await pageCdp.send('Runtime.enable');
  await pageCdp.send('Page.enable');
  await pageCdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });

  const ev = async (expression) => {
    const r = await pageCdp.send('Runtime.evaluate', {
      expression: `(async () => { ${expression} })()`, awaitPromise: true, returnByValue: true
    }, { timeoutMs: 30000 });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  };

  await waitFor('ayarlar sayfasi', () => ev(`return !!document.querySelector('[data-tab="rules-tab"]');`), 15000, 300);
  await ev(`
    await chrome.storage.local.set({ enabled: true, onboardingPending: false, rules: ${JSON.stringify(KURALLAR)}, stats: ${JSON.stringify(ISTATISTIK)} });
    return true;
  `);

  const shoot = async (name) => {
    await pageCdp.send('Page.bringToFront');
    const { data } = await pageCdp.send('Page.captureScreenshot', { format: 'png' });
    writeFileSync(path.join(OUT, `${name}.png`), Buffer.from(data, 'base64'));
    console.log(`  ${name}.png (1280x800)`);
  };

  for (const [tab, ad] of [
    ['rules-tab', 'store-rules'],
    ['site-data-tab', 'store-site-data'],
    ['stats-tab', 'store-stats'],
    ['settings-tab', 'store-settings']
  ]) {
    await ev(`document.querySelector('[data-tab="${tab}"]').click(); return true;`);
    await sleep(1200);
    await shoot(ad);
  }

  // --- 440x280 promosu: ikon + ad + tek cumle ---
  const ikon = readFileSync(path.join(EXT_DIR, 'icons', 'icon-128.png')).toString('base64');
  const promoHtml = `<!DOCTYPE html><html lang="tr"><head><meta charset="utf-8"><style>
    html,body{margin:0;width:440px;height:280px;overflow:hidden}
    body{display:flex;align-items:center;gap:18px;padding:0 30px;box-sizing:border-box;
      font-family:"Segoe UI",system-ui,sans-serif;
      background:linear-gradient(135deg,#101826 0%,#1d2b3a 55%,#123a3a 100%);color:#f2f6fa}
    img{width:92px;height:92px;border-radius:20px;box-shadow:0 10px 30px rgba(0,0,0,.45)}
    h1{margin:0 0 6px;font-size:24px;letter-spacing:.2px}
    p{margin:0;font-size:14px;line-height:1.45;color:#b9c7d6}
  </style></head><body>
    <img src="data:image/png;base64,${ikon}" alt="">
    <div><h1>GhostTrace</h1>
    <p>Siteden ayrılınca çerez, geçmiş ve yerel veriler otomatik silinir.</p></div>
  </body></html>`;

  const promoTarget = await httpJson(`http://127.0.0.1:${PORT}/json/new?${encodeURIComponent(`data:text/html;base64,${Buffer.from(promoHtml).toString('base64')}`)}`, 'PUT')
    .catch(() => httpJson(`http://127.0.0.1:${PORT}/json/new?about:blank`, 'PUT'));
  const promoCdp = new Cdp(promoTarget.webSocketDebuggerUrl);
  await promoCdp.connect();
  await promoCdp.send('Page.enable');
  await promoCdp.send('Emulation.setDeviceMetricsOverride', { width: 440, height: 280, deviceScaleFactor: 1, mobile: false });
  if (!promoTarget.url.startsWith('data:')) {
    await promoCdp.send('Page.navigate', { url: `data:text/html;base64,${Buffer.from(promoHtml).toString('base64')}` });
  }
  await sleep(800);
  await promoCdp.send('Page.bringToFront');
  const { data: promoPng } = await promoCdp.send('Page.captureScreenshot', { format: 'png' });
  writeFileSync(path.join(OUT, 'store-promo-440x280.png'), Buffer.from(promoPng, 'base64'));
  promoCdp.close();
  console.log('  store-promo-440x280.png (440x280)');

  console.log(`\ntamam -> ${OUT}`);
} catch (err) {
  console.error('HATA:', err.message);
  process.exitCode = 1;
} finally {
  temizle();
}
