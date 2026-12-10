# GhostTrace — Gizlilik Politikası

**Yürürlük tarihi:** 10 Aralık 2026
**Sürüm:** 1.0.0

> Bu belge, Chrome Web Store'un hassas veri işleyen eklentiler için zorunlu
> tuttuğu gizlilik politikasıdır. Yayımlanmış bir adrese konulmalı ve o adres
> Geliştirici Panosu'na girilmelidir.

---

## Özet

**GhostTrace hiçbir veriyi cihazınızın dışına göndermez. Site ve üçüncü taraf
istatistik geçmişi varsayılan olarak kapalıdır; yalnızca siz açarsanız cihazınızda tutulur.**

Eklenti tarayıcınızdan dışarıya tek bir ağ isteği bile atmaz. Sunucumuz yoktur,
hesap yoktur, analitik yoktur, telemetri yoktur, reklam kodu yoktur. Eklentinin
temel işlevi, sizin belirlediğiniz kurallara göre **verinizi kendi
cihazınızda silmektir**. İsteğe bağlı yerel istatistikler aşağıda açıklanmıştır.

---

## 1. Eriştiğimiz veriler ve nedeni

GhostTrace'in işi veri silmek olduğu için, silmesi gereken veriye erişmesi
gerekir. Veriler temizlik, koruma kuralları ve yerel durum/istatistik gösterimi için işlenir:

| Veri | Neden erişiliyor |
| :--- | :--- |
| Çerezler | İzin verilmeyen sitelerin çerezlerini bulup silmek için |
| Tarayıcı geçmişi | İzin verilmeyen sitelerin adreslerini geçmişten silmek için |
| İndirme kayıtları | `chrome://downloads` listesindeki kayıtları silmek için — **diskteki dosyalarınıza dokunulmaz** |
| Site depolaması | localStorage, IndexedDB, Service Worker, Cache Storage ve OPFS artıklarını silmek için |
| Açık sekmeler | Hangi sekmenin kapandığını ve aynı siteden başka sekme kalıp kalmadığını anlamak için |

Bu verilerin hiçbiri **okunup bir yere gönderilmez**. Örneğin çerezlerin
**değeri** hiçbir zaman arayüze bile çıkarılmaz; yalnızca adı, alan adı ve
uzunluğu gösterilir.

## 2. Cihazınızda saklananlar

**Varsayılan olarak diske yazılanlar** (`chrome.storage.local`):

- Beyaz liste kurallarınız ve ayarlarınız
- Toplam sayaçlar (kaç çerez silindi gibi)

**Yalnızca siz açarsanız saklanan istatistik geçmişi** (aynı yerel depoda):

- Site geçmişi: alan adı, veri silinen temizlik işlemi sayacı ve son kayıt zamanı
- Üçüncü taraf geçmişi: alan adı, görülme sayacı ve son kayıt zamanı

Bu iki seçenek varsayılan olarak kapalıdır. Bu kayıtlarda tam URL, sayfa yolu,
sayfa içeriği, çerez değeri veya şifre tutulmaz. Üçüncü tarafın hangi sitede
görüldüğü istatistik geçmişine yazılmaz. Kayıtlar seçtiğiniz saklama süresine
göre tutulur; istatistik geçmişini arayüzden temizleyebilirsiniz.

**Diske YAZILMAYANLAR** (`chrome.storage.session` — tarayıcıyı kapattığınızda
silinir):

- Teşhis günlükleri
- Hangi sitede hangi üçüncü tarafla karşılaşıldığının haritası
- Açık sekme haritası, keşfedilmiş origin'ler (protokol, host ve port) ve son görülme zamanları
- Depolama kullanım tahminleri, son temizlik sonuçları ve yeniden deneme sayaçları

**İsteğe bağlı geliştirici teşhisi:** Varsayılan olarak kapalıdır. Açılırsa günlüklerin
bir kopyası yerel eklenti deposunda tarayıcı yeniden başlatmalarından sonra da saklanır:
en fazla 5.000 kayıt, 2 MiB ve 7 gün. Site adları ve işlem ayrıntıları içerebilir.
Kapatılması kalıcı kopyayı siler; günlük temizleme ve dışa aktarma bu kayıtları da kapsar.

Bekleyen temizlik hedefleri ayrıca `chrome.alarms` adlarında tutulur. Manuel devam işlerinde URL yolu ve sorgusu saklanmaz; hedef host veya origin saklanır. İstatistik geçmişini temizlemek bekleyen temizlik işlerini ve bütün oturum kayıtlarını silmez.

Bu ayrım bilinçlidir ve kodda zorlanır: oturum deposu bir şekilde
kullanılamazsa eklenti bu bilgileri **diske yazmak yerine tutmaktan
vazgeçer**. Bu oturum verileri, yukarıdaki isteğe bağlı istatistik geçmişinden ayrıdır.

Hiçbir veri cihazınızdan çıkmaz — senkronizasyon (`chrome.storage.sync`) dahi
kullanılmaz.

## 3. Ağ iletişimi

**Yoktur.** Eklenti çalışma zamanında hiçbir adrese bağlanmaz. Alan adı
çözümlemesi için gereken Public Suffix List verisi paketin içine gömülüdür,
indirilmez. Uzaktan kod çalıştırılmaz; tüm kod paketin içindedir ve
incelenebilir.

## 4. Veri paylaşımı

### Korumanın sınırları

GhostTrace yerel tarayıcı izlerini azaltır; anonimlik veya güvenli disk silme garantisi vermez. Sunucu kayıtlarını, IP adresini, hesap etkinliğini ve tarayıcı parmak izini ortadan kaldırmaz. URL parametresi temizliği sayfa açıldıktan sonra yapılır; ilk istekte gönderilmiş bilgiyi geri alamaz. Keşfedilemeyen site depolamaları kalabilir. Korunan/açık siteler temizlik kurallarına göre atlanır. İndirilen dosyalar silinmez. Gösterilen alan kazancı tahminidir.

GhostTrace hiçbir veriyi:

- satmaz,
- üçüncü taraflara aktarmaz,
- eklentinin tek amacı dışında kullanmaz,
- kredi değerlendirmesi veya borç verme amacıyla kullanmaz.

İsteğe bağlı istatistik geçmişi dahil tüm veriler cihazınızda kalır.

## 5. İsteğe bağlı izinler

Aşağıdaki izinler **varsayılan olarak istenmez**; yalnızca ilgili özelliği siz
açarsanız sorulur ve istediğiniz zaman geri alabilirsiniz:

- `privacy` — Gizlilik Sertleştirme bölümü (üçüncü taraf çerezleri, ağ tahmini,
  arama önerileri, bağlantı tıklama izleme ve WebRTC IP politikası gibi tarayıcı
  ayarlarını kapatmak için)
- `contextMenus` — sağ tık menüsü girdileri

## 6. Çocukların gizliliği

GhostTrace çocuklar dahil hiçbir kullanıcının verisini cihaz dışına göndermez.
Yukarıdaki yerel saklama tercihleri tüm kullanıcılar için geçerlidir.

## 7. Değişiklikler

Bu politika değişirse yürürlük tarihi güncellenir ve değişiklik eklenti
deposunda yayımlanır. Veri işleme davranışını değiştiren bir güncelleme
yapılırsa, sürüm notlarında açıkça belirtilir.

## 8. İletişim

Sorularınız ve bildirimleriniz için: [GitHub Issues](https://github.com/StRonKEA/GhostTrace/issues)

---

# GhostTrace — Privacy Policy

**Effective date:** 10 December 2026
**Version:** 1.0.0

## Summary

**GhostTrace sends no data off your device. Site and third-party statistics
history are disabled by default and stored locally only if you enable them.**

The extension makes no outbound network requests whatsoever. There is no
server, no account, no remote analytics, no telemetry, and no advertising code.
Its main function is to **delete your data on your own device**, according to
rules you define. Optional local statistics are described below.

## 1. Data we access, and why

Because the extension's job is deletion, it must reach the data it deletes.
Data is processed for cleanup, protection rules, and local status/statistics displays:

| Data | Why it is accessed |
| :--- | :--- |
| Cookies | To find and delete cookies belonging to sites not on your whitelist |
| Browsing history | To remove URLs of non-whitelisted sites from history |
| Download records | To clear entries in `chrome://downloads` — **files on your disk are never touched** |
| Site storage | To clear localStorage, IndexedDB, Service Workers, Cache Storage and OPFS remnants |
| Open tabs | To detect when a tab closes and whether another tab for the same site remains |

None of this is read and transmitted anywhere. Cookie **values**, for
instance, are never even shown in the interface — only name, domain and
length.

## 2. What is stored on your device

**Written to disk by default** (`chrome.storage.local`):

- Your whitelist rules and settings
- Aggregate counters (such as how many cookies were deleted)

**Statistics history stored only if you enable it** (in the same local storage):

- Site history: domain name, count of cleanup operations that deleted data, and last record time
- Third-party history: domain name, observation count, and last record time

Both options are disabled by default. These records contain no full URLs,
page paths, page contents, cookie values, or passwords. Third-party statistics
history does not record which site a third party appeared on. Records follow
your selected retention period; you can clear statistics history in the interface.

**Never written to disk** (`chrome.storage.session` — cleared when you close
the browser):

- Diagnostic logs in the default mode
- Open-tab maps, discovered origins (scheme, host and port) and last-seen times
- Storage estimates, recent cleanup results and retry counters

Pending cleanup targets are also stored in `chrome.alarms` names. Manual continuation jobs retain the host or origin, not URL paths or queries. Clearing statistics does not cancel pending cleanup jobs or erase all session records.
- The map of which third parties were seen on which sites

This separation is deliberate and enforced in code: if session storage is
somehow unavailable, the extension **stops keeping this information rather
than writing it to disk**. This session data is separate from the optional
statistics history described above.

**Optional developer diagnostics:** the Logs page has an off-by-default
developer switch. When enabled, all diagnostic levels are also saved to local
extension storage across browser restarts (up to 5,000 entries, 2 MiB and seven
days). Entries can include site names, timestamps, pending alarm targets and
operation/error details. Retention is applied on writes, reads and worker
bootstrap; an inactive browser cannot run expiration cleanup. Turning the mode
off removes the persistent archive. Clear Logs removes both copies; exporting
logs includes the retained archive. Abrupt termination can lose the most recent
buffered entries. This mode records API results, not forensic proof of disk erasure.

No data leaves your device — not even browser sync (`chrome.storage.sync`) is
used.

## 3. Network communication

GhostTrace reduces local browser traces; it does not guarantee anonymity or secure disk erasure. Server logs, IP addresses, account activity and browser fingerprints are outside its cleanup scope. URL cleanup cannot undo data sent in the initial request. On browsers supporting the Navigation API, the top-frame URL cleaner also handles same-document history changes, preserving history state and non-tracking parameters. It updates the current history entry, not every past browser-history record. Undiscovered storage may remain, protected/open sites follow cleanup rules, downloaded files remain on disk, and space savings are estimates.

**None.** The extension connects to no address at runtime. The Public Suffix
List data needed for domain resolution is bundled inside the package, not
downloaded. No remote code is executed; all code ships in the package and can
be inspected.

## 4. Data sharing

GhostTrace does not sell, transfer to third parties, use for purposes
unrelated to its single purpose, or use for creditworthiness or lending
purposes — any data. All data, including optional statistics history, stays on your device.

## 5. Optional permissions

These are **not requested by default**; they are requested only if you enable
the corresponding feature, and you may revoke them at any time:

- `privacy` — the Privacy Hardening section (to turn off browser settings such
  as third-party cookies, network prediction, search suggestions, hyperlink
  auditing, and WebRTC IP handling)
- `contextMenus` — right-click menu entries

## 6. Children's privacy

GhostTrace sends no user's data off the device, including children's data.
The local storage preferences described above apply to all users.

## 7. Changes

If this policy changes, the effective date is updated and the change is
published in the extension's repository. Any update that changes data-handling
behaviour will be stated explicitly in the release notes.

## 8. Contact

Questions and support: [GitHub Issues](https://github.com/StRonKEA/GhostTrace/issues)
