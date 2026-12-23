# AzTV — Azərbaycan kanalları (Hisense VIDAA)

Statik sayt (GitHub Pages): <https://sneaxx001.github.io/aztv/>

Telefona və ya yerli serverə ehtiyac yoxdur — TV yalnız internetlə işləyir.
Sayt tam statikdir: `index.html`, `hls.min.js`, `core.js`, `player.js` və JSON
məlumat faylları. Məlumatlar GitHub Actions ilə avtomatik yenilənir.

## Nə təmin olunur

- **Donma yoxdur** — pleyer cari vaxtın irəliləməsini izləyir (watchdog):
  yayım donanda əvvəlcə yumşaq bərpa (`startLoad` / media bərpası + canlı kənara
  çəkilmə), alınmasa avtomatik növbəti təsdiqlənmiş mənbəyə keçid. Mənbə
  öncədən yoxlanılır (manifest + variant + m3u8/CORS), xarab mənbə dərhal keçilir.
- **Həqiqətən canlı** — pleyer yayımı canlı kənara bağlayır və heç vaxt başdan
  başlatmır. `EXT-X-ENDLIST` / VOD pleylisti aşkarlananda nişan
  “● CANLI DEYİL · VOD / ENDLIST” olur və canlı ehtiyat mənbə varsa avtomatik
  ona keçir. Tab/fon rejimindən qayıdanda yayım yenidən canlı kənara çəkilir.
- **Saxta nişan yoxdur** — cihazın saatı `status.json` cavabının HTTP `Date`
  başlığı ilə kalibrlənir (3 ölçmə, ən kiçik RTT seçilir). Göstərilən gecikmə
  iki real dəlildən birinə əsaslanır:
  - `PDT` — mənbənin `EXT-X-PROGRAM-DATE-TIME` dəyəri + qalan seqmentlərin
    uzunluğu ilə hesablanan kənarın divar saatı; gələcəyə aid/yanlış PDT
    (məs. bəzi CDN-lər) etibarsız sayılır;
  - `axın saatı` — PDT olmayan mənbələr üçün hər yeni pleylist seqmenti
    (`endSN` dəyişməsi) server saatı ilə lövbərlənir.
  Nişan `● CANLI · canlıdan ~N san` faktiki gecikməni göstərir; Sinxron
  panelində hansı dəlilin istifadə olunduğu, seq/PDT, targetduration, minimum
  təhlükəsiz gecikmə və saat fərqi göstərilir.
- **Təmiz mənbələr** — yalnız CORS verən, video/audio axını real dekodlanan və
  pleylisti irəliləyən mənbələr saxlanılıb. Keyfiyyət variantları master
  pleylistdə birləşdirilib; köhnə/gecikmiş restreamlər, Referer saxtalaşdırma
  tələb edən mənbələr və ölü URL-lər çıxarılıb.
- **Sinxron izləmə** — divar saatına lövbərlənmiş sabit hədəf gecikmə (default
  **8 san**; 4/6/8/10/12/15/20/30 hazır dəyərlər və ±1 san). İki cihazda eyni
  hədəfi seçəndə kadrlar divar saatına görə sinxron olur. Hədəf mənbənin
  təhlükəsiz minimumundan (targetduration + ehtiyat) kiçikdirsə, panel xəbərdarlıq
  edir və faktiki gecikmə həmin minimumda sabit saxlanılır (nişan faktiki
  gecikməni göstərir). Yüksək gecikməli mənbələrdə (məs. PDT gecikməsi 20+ san
  olan rəsmi axınlar) hədəf 30 san seçməklə dəqiq sinxron mümkündür.
- **PWA / oflayn qabıq** — `sw.js` (`aztv-shell-v5`) qabığı keşləyir,
  `channels.json` / `status.json` / `epg.json` həmişə şəbəkədən (network-first)
  gəlir.

## Fayllar

- `index.html` — interfeys: kanal şəbəkəsi, pleyer, CANLI nişanı, idarəetmə
  pəncərəsi (⏱ Sinxron paneli daxil)
- `core.js` — saat kalibrləməsi, `localStorage` vəziyyəti (`targetDelay`,
  səs, son kanal), `channels.json` / `status.json` / `epg.json` yükləmə,
  `status.json` sıralaması (72 saatdan təzədirsə yalnız işlək mənbələri önə çəkir,
  heç bir mənbəni silmir), EPG, ana səhifə pultu
- `player.js` — hls.js (tənzimlənmiş ABR, `liveSyncDurationCount: 2`,
  back-buffer 0), canlı kənar modeli, watchdog, mənbə keçidi, VOD aşkarlanması,
  sinxron idarəetməsi, pult/siçan hadisələri, `AZ.getDebug()` diaqnostikası
- `channels.json` — 32 kanal / 37 canlı HLS mənbəyi (loqolar, `canlitv` səhifə
  yolu daxil)
- `status.json` — yoxlama nəticəsi: hər mənbə üçün `ok`, `ms`, `cors`,
  `codecs`, `targetDuration`, `pdtLag` (və ya `null`), `advanced`, `live`,
  `seqDelta`, `error`, `checkedAt`; `hashRefresh` hesabatı
- `epg.json` — teleproqram (bir neçə mənbədən birləşdirilmiş)
- `manifest.webmanifest`, `sw.js`, `icon.png` — PWA / oflayn qabıq
- `scripts/check_sources.py` — hər mənbəyi yoxlayır:
  1. `canlitv` səhifəsi olan kanallar üçün hash-i yeniləyir (Azərbaycan IP-dən
     əl ilə işlədildikdə): `canlitv.com<səhifə>` → `player/index.php?id=NNN` →
     `player/index.php?id=NNN&mobile=1` → `window.OY.src`; yeni hash yalnız
     köhnə URL artıq işləmədikdə `channels.json`-da yerində əvəz olunur;
  2. manifest → master varsa ən uyğun variant (≤2.5 Mbit, yoxdursa ən aşağı) →
     media pleylist; CORS hər mərhələdə yoxlanılır;
  3. ən son seqment (+ fMP4 üçün `EXT-X-MAP` init) endirilir, ffprobe ilə
     audio/video axınları, ffmpeg ilə real kadr dekodu yoxlanılır;
  4. `ENDLIST`/VOD aşkarlanır, pleylistin seqmenti irəliləyənədək sorğulanır
     (canlılıq sübutu);
  5. PDT varsa server `Date` başlığına görə kalibrlənmiş saatla `pdtLag`
     hesablanır; gələcəyə aid PDT `pdtFuture: true` ilə işarələnir.
- `scripts/build_epg.py` — operativmm.az + epg.today + epg.iptvx.one proqramlarını birləşdirir
- `.github/workflows/sources.yml` — hər 3 saatdan bir mənbələri yoxlayır və
  `status.json`-u commit/push edir. Runner ABŞ-da olduğu üçün:
  - `--no-hash` ilə işləyir: **hash yeniləməsi yalnız Azərbaycan IP-dən əl ilə
    edilir**, çünki `canlitv.com` regiona görə fərqli hash qaytarır və ABŞ-dan
    alınan hash Azərbaycanda 403 verir;
  - `--carry-geo` ilə işləyir: mənbə 401/403/451 (geo-blok) və ya şəbəkə/timeout
    xətası alsa və əvvəlki `status.json`-da həmin URL üçün 72 saatdan təzə real
    `ok` nəticə varsa, o nəticə `carried: true` ilə saxlanılır (köhnə
    `checkedAt` dəyişmir).
  Nəticədə `channels.json` avtomatik dəyişmir, `status.json` isə geo-blok
  səbəbilə yanlış mənfi nəticələrlə Azərbaycandan alınmış təzə statusu
  korlamır.
- `.github/workflows/epg.yml` — gündəlik `epg.json` yeniləyir

## Pult

- Ana səhifə: `◀ ▶ ▲ ▼` naviqasiya, `OK` kanalı açır, `1–9` sürətli kanal seçimi
- Pleyer: `▲▼` kanal, `◀▶` mənbə, `OK` tam ekran, `Back` geri (panel açıqdırsa
  əvvəlcə paneli bağlayır), `0` və ya `S` — ⏱ Sinxron paneli, `M` — səs,
  `F` — tam ekran
- Sinxron paneli: `◀ ▶` düymələr arasında, `▲ ▼` sətirlər arasında hərəkət,
  `OK` tətbiq, `Back`/`0` bağla. Siçanla da işləyir.
- Son kanal və səs səviyyəsi `localStorage`-da yadda saxlanılır.

## Əl ilə yoxlama

```bash
python3 scripts/check_sources.py                 # tam yoxlama + hash yeniləmə (AZ IP-dən)
python3 scripts/check_sources.py --no-hash --only aztv
python3 scripts/check_sources.py --no-hash --carry-geo   # GitHub Actions rejimi
python3 scripts/check_sources.py --advance-timeout 8 --workers 4
python3 scripts/build_epg.py
```

Sayt `channels.json` əlçatan deyilsə 4 saniyədən bir yenidən cəhd edir.
`status.json` 72 saatdan köhnədirsə və ya yoxdursa, sayt mənbə sırasını
dəyişmir, amma hamısını öz sırası ilə sınayır. GitHub Actions runner-ları
bəzi Azərbaycan/Türkiyə mənbələrinə görə geo-bloklu ola bilər — bu halda
status həmin mənbələri “işləmir” göstərir, lakin sayt heç birini silmir,
sadəcə təzə `ok` olanları önə çəkir və hamısını yenə sınayır.
