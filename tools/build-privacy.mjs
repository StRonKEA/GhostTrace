#!/usr/bin/env node
/**
 * PRIVACY.md -> docs/privacy.html
 *
 * Chrome Web Store, hassas veri kategorisinde YAYIMLANMIS bir gizlilik
 * politikasi URL'si ister. Bu betik tek kaynaktan (PRIVACY.md) bagimsiz,
 * stilize bir HTML uretir; GitHub Pages'te /docs kaynagiyla yayimlanabilir.
 *
 * Kullanim: npm run docs:privacy
 */

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';

const KAYNAK = 'PRIVACY.md';
const HEDEF = 'docs/privacy.html';

const escapeHtml = (metin) => metin
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;');

const inline = (metin) => escapeHtml(metin)
  .replace(/`([^`]+)`/g, '<code>$1</code>')
  .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');

const slug = (metin) => metin
  .toLowerCase()
  .replace(/[çğıöşü]/g, (c) => ({ ç: 'c', ğ: 'g', ı: 'i', ö: 'o', ş: 's', ü: 'u' }[c]))
  .replace(/[^a-z0-9]+/g, '-')
  .replace(/^-|-$/g, '');

const satirlar = readFileSync(KAYNAK, 'utf8').replace(/\r\n/g, '\n').split('\n');
const cikti = [];
let i = 0;

const tabloBaslangici = (idx) => satirlar[idx]?.trim().startsWith('|')
  && /^\|[\s:|-]+\|$/.test(satirlar[idx + 1]?.trim() || '');

while (i < satirlar.length) {
  const satir = satirlar[i];
  const kirp = satir.trim();

  if (!kirp) { i++; continue; }

  // Basliklar
  const baslik = /^(#{1,3})\s+(.*)$/.exec(kirp);
  if (baslik) {
    const seviye = baslik[1].length;
    cikti.push(`<h${seviye} id="${slug(baslik[2])}">${inline(baslik[2])}</h${seviye}>`);
    i++;
    continue;
  }

  // Yatay cizgi
  if (/^---+$/.test(kirp)) { cikti.push('<hr>'); i++; continue; }

  // Tablo
  if (tabloBaslangici(i)) {
    const hucreler = (s) => s.trim().replace(/^\||\|$/g, '').split('|').map((h) => h.trim());
    const basliklar = hucreler(satirlar[i]);
    i += 2;
    const govde = [];
    while (i < satirlar.length && satirlar[i].trim().startsWith('|')) {
      govde.push(hucreler(satirlar[i]));
      i++;
    }
    cikti.push('<table><thead><tr>'
      + basliklar.map((h) => `<th>${inline(h)}</th>`).join('')
      + '</tr></thead><tbody>'
      + govde.map((satirHucre) => `<tr>${satirHucre.map((h) => `<td>${inline(h)}</td>`).join('')}</tr>`).join('')
      + '</tbody></table>');
    continue;
  }

  // Alinti
  if (kirp.startsWith('>')) {
    const blok = [];
    while (i < satirlar.length && satirlar[i].trim().startsWith('>')) {
      blok.push(satirlar[i].trim().replace(/^>\s?/, ''));
      i++;
    }
    cikti.push(`<blockquote>${blok.map((s) => inline(s)).join(' ')}</blockquote>`);
    continue;
  }

  // Liste (girintili devam satirlari onceki maddeye eklenir)
  if (/^[-*]\s+/.test(kirp)) {
    const maddeler = [];
    while (i < satirlar.length) {
      const s = satirlar[i];
      const t = s.trim();
      if (/^[-*]\s+/.test(t)) { maddeler.push(t.replace(/^[-*]\s+/, '')); i++; continue; }
      if (t && /^\s{2,}\S/.test(s) && maddeler.length) { maddeler[maddeler.length - 1] += ` ${t}`; i++; continue; }
      break;
    }
    cikti.push(`<ul>${maddeler.map((m) => `<li>${inline(m)}</li>`).join('')}</ul>`);
    continue;
  }

  // Paragraf (ardisik satirlar birlestirilir)
  const paragraf = [kirp];
  i++;
  while (i < satirlar.length) {
    const t = satirlar[i].trim();
    if (!t || /^(#{1,3}\s|[-*]\s|>|\||---+$)/.test(t)) break;
    paragraf.push(t);
    i++;
  }
  cikti.push(`<p>${inline(paragraf.join(' '))}</p>`);
}

const html = `<!DOCTYPE html>
<html lang="tr">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>GhostTrace — Gizlilik Politikası / Privacy Policy</title>
<style>
  :root { color-scheme: light dark; }
  body { max-width: 760px; margin: 0 auto; padding: 32px 20px 64px;
    font: 16px/1.65 -apple-system, "Segoe UI", Roboto, sans-serif;
    color: #1d2330; background: #fbfcfe; }
  h1 { font-size: 1.7rem; line-height: 1.25; margin: 0 0 8px; }
  h2 { font-size: 1.25rem; margin: 2em 0 .5em; }
  h3 { font-size: 1.05rem; margin: 1.5em 0 .4em; }
  p, li { max-width: 72ch; }
  table { border-collapse: collapse; width: 100%; margin: 1em 0; font-size: .95rem; }
  th, td { border: 1px solid #d7dce4; padding: 8px 10px; text-align: left; vertical-align: top; }
  code { background: #eef1f6; color: #1d2330; padding: 1px 5px; border-radius: 4px; font-size: .9em; }
  blockquote { margin: 1em 0; padding: .6em 1em; border-left: 3px solid #3b82f6; background: rgba(59,130,246,.08); }
  hr { border: 0; border-top: 1px solid #d7dce4; margin: 2em 0; }
  @media (prefers-color-scheme: dark) {
    body { color: #e6e9ef; background: #14171d; }
    a { color: #7cc4ff; }
    code { background: #232833; color: #e6e9ef; }
    th, td { border-color: #333a46; }
    hr { border-top-color: #333a46; }
  }
</style>
</head>
<body>
${cikti.join('\n')}
</body>
</html>
`;

mkdirSync('docs', { recursive: true });
writeFileSync(HEDEF, html);
console.log(`yazildi: ${HEDEF} (${(html.length / 1024).toFixed(1)} KB)`);
