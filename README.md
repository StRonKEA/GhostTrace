# GhostTrace — Zero-Trace Privacy Engine (Chrome MV3)

![Release](https://img.shields.io/badge/Release-v1.0.0-20c997?style=flat-square)
![Platform](https://img.shields.io/badge/Platform-Chromium%20MV3-00a8ff?style=flat-square)
![Engine](https://img.shields.io/badge/Engine-Zero--Trace%20MV3-ff9f43?style=flat-square)
![License](https://img.shields.io/badge/License-MIT-85e89d?style=flat-square)

> **Version 1.0.0** · Manifest V3 · Minimum Chrome: 119 · Zero runtime dependencies · Zero telemetry

[Türkçe](#-türkçe) · [English](#-english)

---

## Ekran Görüntüleri / Screenshots

| Kurallar / Rules | Site Verileri / Site Data |
| :---: | :---: |
| ![Kurallar](docs/store/store-rules.png) | ![Site Verileri](docs/store/store-site-data.png) |
| **Ayarlar / Settings** | **İstatistik / Statistics** |
| ![Ayarlar](docs/store/store-settings.png) | ![İstatistik](docs/store/store-stats.png) |

---

## 🇹🇷 Türkçe

**GhostTrace**, Chromium tabanlı tarayıcılar için geliştirilmiş, sıfır iz bırakan otomatik bir gizlilik ve site verisi temizleyicisidir. İzin verdiğiniz siteler (Beyaz Liste, Gri Liste, Geçici İzin) dışındaki tüm sitelerin çerezlerini, geçmişini, indirme kayıtlarını ve yerel depolama artıklarını sekme kapandığında veya siteden ayrıldığınızda otomatik olarak temizler.

### Öne Çıkan Özellikler

- **Güvenli İlk Kurulum & Karşılama Ekranı:** Eklenti ilk kez kurulduğunda mevcut oturumlarınızı kaybetmemeniz için otomatik temizlik kapalı başlar; karşılama ekranı üzerinden doğrudan **Site Verileri** sayfasına gidip korumak istediğiniz siteleri seçtikten sonra temizliği tek tıkla başlatabilirsiniz.
- **Durdur / Devam Et ve Süreli Duraklatma:** Eklentiyi tek tıkla tamamen durdurabilir, `15 dk` / `1 sa` geçici olarak duraklatabilir veya tekrar devam ettirebilirsiniz. Durdurulmuş durumda araç çubuğu simgesinde `OFF` rozeti görünür ve arka plan temizlikleri, takip korumaları, içerik script'leri ve sağ tık menüleri tamamen durur.
- **3 Kademeli Koruma Modeli:**
  - **Beyaz Liste:** Oturumlar, çerezler ve yerel veriler kalıcı olarak korunur. Site bazında seçici çerez koruma (`tümü`, `yalnızca oturum` veya `auth_*` gibi özel desenler) ayarlanabilir.
  - **Gri Liste:** Yalnızca geçerli tarayıcı oturumu boyunca korunur; tarayıcı kapanıp yeniden açıldığında veriler ve kural otomatik silinir.
  - **Geçici İzin:** Belirlediğiniz süre (15 dakika, 1 saat, 24 saat) dolduğunda ve açık sekme kalmadığında kural ile site verisi otomatik temizlenir.
  - **Varsayılan (Listede Değil):** Sekme kapandığında veya başka bir siteye geçildiğinde (0–600 sn arası ayarlanabilir gecikmeyle) otomatik temizlenir.
- **Doğru Alan Adı Kapsamı:** Gömülü gerçek Public Suffix List (eTLD+1) kullanır. `kullanici.github.io` veya `alt.ornek.com` gibi bir alt alan adını korumaya almak kardeş veya üst alan adlarını korumaya almaz.
- **Derin Temizlik Motoru:**
  - **Çerezler:** CHIPS (bölümlenmiş) çerezler dahil tek tek değerlendirilir ve silinir; beyaz listedeki üst alan adı çerezleri korunur.
  - **Geçmiş & İndirmeler:** Kapsam içi ziyaret kayıtları ve `chrome://downloads` kayıtları silinir (diskteki indirilen dosyalara dokunulmaz).
  - **Site Depolaması & Önbellek:** LocalStorage, IndexedDB, Service Worker, Cache Storage, OPFS ve HTTP disk önbelleği origin bazında temizlenir; çoklu sekme açıkken veri silinmez.
- **İstek Öncesi Takip ve Parmak İzi Korumaları:**
  - **URL Takip Parametresi Temizliği:** `utm_*`, `fbclid`, `gclid` gibi parametreler istek gönderilmeden kesilir, adres çubuğundan anında temizlenir ve kirli URL geçmişten silinir.
  - **Global Privacy Control (GPC):** İsteğe bağlı olarak `Sec-GPC: 1` HTTP başlığı ve sayfa içi `navigator.globalPrivacyControl = true` sinyali gönderir.
  - **3. Taraf Referer & Beacon Engelleme:** İsteğe bağlı olarak 3. taraf `Referer` başlığını kaldırır ve 3. taraf takip `ping` (beacon) isteklerini engeller.
- **Gizlilik Sertleştirme (İsteğe Bağlı `privacy` İzni):** Üçüncü taraf çerezleri, ağ öngörüsü, adres çubuğu arama önerileri, hata sayfası önerileri, bağlantı tıklama izleme (`<a ping>`) ve WebRTC yerel IP sızıntısını tek ekrandan kapatabilir, desteklenmeyen ayarlar otomatik gizlenir.
- **%100 Yerel ve Oturum İçi Günlükler:** Dışarı tek bir ağ isteği atılmaz. Teşhis günlükleri ve 3. taraf gözlem haritası varsayılan olarak yalnızca RAM'de (`chrome.storage.session`) tutulur.

### Kurulum (Geliştirici Modu)

1. Depoyu klonlayın veya indirin:
   ```bash
   git clone https://github.com/StRonKEA/GhostTrace.git
   ```
2. Chrome'da `chrome://extensions` adresini açın.
3. Sağ üstten **Geliştirici modu** anahtarını açın.
4. **Paketlenmemiş yükle** butonuna tıklayıp `GhostTrace` klasörünü seçin.

### Gizlilik Politikası (TR)

GhostTrace hiçbir kişisel veriyi cihaz dışına göndermez; telemetri, analitik ve reklam içermez.

- Markdown: [PRIVACY.md](PRIVACY.md)
- Canlı Sayfa (GitHub Pages): [https://stronkea.github.io/GhostTrace/privacy.html](https://stronkea.github.io/GhostTrace/privacy.html)

---

## 🇬🇧 English

**GhostTrace** is an automated, zero-trace privacy and site-data cleaner extension for Chromium browsers. When you close a tab or navigate away from an unlisted site, GhostTrace automatically removes all cookies, browsing history, download records, and local storage remnants left behind — while keeping your whitelisted logins and sessions intact.

### Features

- **Safe First-Install Onboarding:** Automatic cleaning starts disabled on a fresh install so existing browser sessions are never wiped unexpectedly. A dedicated welcome screen guides you to the **Site Data** tab to protect your preferred sites before starting automatic cleaning.
- **Stop / Resume & Timed Pause:** Completely stop the extension with one click, pause for `15m` or `1h`, or resume anytime. When stopped, the toolbar badge displays `OFF` and all automatic cleanups, tracking protections, content scripts, and context menus stay completely inactive.
- **3-Tier Protection Model:**
  - **Whitelist:** Permanently preserves logins, cookies, and local data. Supports per-site selective cookie retention (`all`, `session-only`, or custom wildcard patterns like `auth_*`).
  - **Grey List:** Preserved only for the current browser session; all data and the rule are cleared when the browser restarts.
  - **Temporary Access:** Automatically expires after a chosen duration (`15m`, `1h`, `24h`) and purges data once no tabs remain open.
  - **Default (Unlisted):** Cleaned automatically after closing the tab or navigating away (configurable 0–600s delay).
- **Accurate Domain Scoping:** Uses the embedded Public Suffix List (`eTLD+1`). Whitelisting `user.github.io` or `sub.example.com` never leaks protection to sibling or parent domains.
- **Deep Clean Engine:**
  - **Cookies:** Evaluated and deleted individually (including partitioned CHIPS cookies), protecting whitelisted parent/sibling cookies.
  - **History & Downloads:** Removes scoped browsing history entries and `chrome://downloads` records without touching downloaded files on disk.
  - **Site Storage & Cache:** Origin-based wiping of LocalStorage, IndexedDB, Service Workers, Cache Storage, OPFS, and HTTP disk cache with open-tab protection.
- **Pre-Request Tracking & Signal Protections:**
  - **URL Tracking Parameter Stripping:** Removes `utm_*`, `fbclid`, `gclid`, and analytics parameters before requests leave the browser, updates the address bar cleanly without reloading, and removes the dirty URL from history.
  - **Global Privacy Control (GPC):** Optionally sends `Sec-GPC: 1` headers and sets `navigator.globalPrivacyControl = true` in page `MAIN` world.
  - **Third-Party Referer & Beacon Blocking:** Optionally strips third-party `Referer` headers and blocks third-party tracking `ping` requests.
- **Privacy Hardening (Optional `privacy` Permission):** Controls to disable third-party cookies, network prediction, search suggestions, navigation error helpers, hyperlink auditing (`<a ping>`), and WebRTC local IP leaks.
- **100% Local & Ephemeral by Default:** Zero outbound network requests and zero telemetry. Diagnostic logs and third-party maps stay strictly in RAM (`chrome.storage.session`) unless optional Developer Diagnostics is enabled.

### Installation (Developer Mode)

1. Clone or download this repository:
   ```bash
   git clone https://github.com/StRonKEA/GhostTrace.git
   ```
2. Open Chrome/Chromium and navigate to `chrome://extensions`.
3. Enable **Developer mode** in the top-right corner.
4. Click **Load unpacked** and select the `GhostTrace` directory.

### Privacy Policy (EN)

GhostTrace sends no personal data, browsing history, or telemetry off your device.

- Markdown: [PRIVACY.md](PRIVACY.md)
- Live Page (GitHub Pages): [https://stronkea.github.io/GhostTrace/privacy.html](https://stronkea.github.io/GhostTrace/privacy.html)

---

## Development & Testing

GhostTrace has zero runtime dependencies and uses Node.js native test runner (`node:test`) with an in-memory Chrome API emulator.

```bash
# Install development tooling (ESLint)
npm install

# Run unit and integration tests
npm test

# Run code linter
npm run lint

# Run privacy, store, i18n, and UI consistency audits
npm run audit:privacy
npm run audit:store
npm run audit:i18n
npm run audit:ui

# Package extension zip for Chrome Web Store (dist/ghosttrace-1.0.0.zip)
npm run package

# Full release verification (lint + test + package + all audits)
npm run release
```

---

## License

MIT License. See [LICENSE](LICENSE) or source headers for details.
