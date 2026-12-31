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
  təhlükəsiz gecikmə və saat fərqi göstərilir. Kanal/mənbə dəyişəndə nişan
  görünür və **7 saniyədən sonra** yumşaq şəkildə gizlədilir (ekrandan
  silinmir); pult/siçan hərəkəti və ya Sinxron paneli açılanda qısa müddət
  yenidən görünür. Xəbərdarlıqlar (`CANLI DEYİL · VOD`, yüklənmə, bərpa/xəta)
  həmişə açıq qalır.
- **Yerli logolar** — bütün 33 kanalın loqosu repo içindədir (`logos/`,
  eyni mənşəli fayllar) və service worker qabığı ilə birlikdə keşlənir. Xarici
  hostlardan (Wikimedia, Imgur və s.) gələn loqolar TV brauzerində blok/429/404
  səbəbindən görünmürdü; indi internet və ya xarici host problemi loqolara
  təsir etmir. Loqosu açıq mənbədə tapılmayan 5 kanal (Kanal 65 Music, Now
  Music AZ, Ulduz Music AZ, Balacan TV, Zahra TV) üçün brend adlı yerli
  nişanlar yaradılıb.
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
- **Uyğunlaşan təhlükəsizlik** — minimum marja real ən uzun seqmentdən
  (`maxFrag`) və targetduration-dan hesablanır: `baseSafety = segDur + marja`
  (`marja = 1.3–2.6 san`). Qısa donma (buffer boşalması >0.8 san) və ya watchdog
  bərpası baş verəndə həmin mənbə üçün əlavə marja +1.0…+1.5 san artır və
  `localStorage`-da (`aztv.stability.v1`, 12 saat, saatda 0.2 san azalır, maks
  +7 san) saxlanılır. Beləliklə yavaş CDN-li mənbə sonrakı dövrdə daha çox
  buffer saxlayıb donmur, digər kanallar isə aşağı gecikmədə qalır.
  Sıçrayış (snap) yalnız hədəf buffer-də kifayət qədər qabaqcadan
  (`min(6 san, 0.55×segDur)`) olduqda edilir; sürət düzəlişi yalnız buffer
  kifayət edəndə işə düşür (`0.93–1.15×`). Watchdog limitləri də seqment
  uzunluğuna görə miqyaslanır.
- **İlkin bufer qapısı** — avtomatik başlatma (`autoTryPlay`) video yalnız
  qarşıda kifayət qədər bufer (seqmentin ~45%-i, 1.6–3.0 san; 2.8 san
  gözləmədən sonra hər halda) yığılanda oynayır. İlk seqmenti qısa olan
  mənbələrdə (Son Ümid TV, Zahra TV) ilk saniyələrdəki donmaların qarşısı
  alınır. `timeupdate` canlı başlanğıc nöqtəsinə seek zamanı gələndə
  (video hələ pauzada) “oynadı” sayılmır.
- **EL TV edge seçimi** — `live.eltv.az` kök pleylisti hər sorğuda təsadüfi
  edge (`chunklist_wN.m3u8`) qaytarır və edge-lərin sürəti geniş dəyişir.
  Pleyer 6 paralel kök sorğusu ilə müxtəlif edge-ləri toplayır, hər birinin
  son seqmentinin ilk 256 KB-ını `Range` ilə endirib ən sürətlisini seçir
  (4 san ümumi limit; alınmasa kök URL istifadə olunur).
- **PWA / oflayn qabıq** — `sw.js` (`aztv-shell-v10`) qabığı keşləyir,
  `channels.json` / `status.json` / `epg.json` həmişə şəbəkədən (network-first)
  gəlir.

## Problemli kanallar (Faza 2 nəticələri)

| Kanal | Mənbə | Vəziyyət |
|---|---|---|
| ATV (Azad TV) | `lives.atv.az` (PDT) | Stabil, donma/sıçrayış yoxdur; gecikmə ~26 san mənbənin öz PDT gecikməsi (~23 san) səbəbindən |
| İdman TV | `yodaplayer.yodacdn.net` (rəsmi) + `canlitv` ehtiyat | Rəsmi yoda tokeni brauzerdə hər istifadəçi IP-si üçün alınır; ilk mənbə, ~8–9 san, stabil |
| AzStar TV | `live.livestreamtv.ca` (PDT) | Stabil, 0 sıçrayış; ~14 san (PDT özü ~7–9 san + 6 san seqment) |
| Ayaz TV | `janya-ayaztv.vgcdn.net` | Virtual anchor, ~9–11 san; CDN bəzən yeni seqmenti gec verir, uyğunlaşan marja + watchdog bərpa edir |
| EL TV | `live.eltv.az` | TD şişirdilib (20 san), real seqmentlər 6–16 san və pəncərə cəmi 3 seqmentdir; `segDur = max(maxFrag, TD/2)`, ilkin sinxron real `maxFrag` ilə hesablanır və edge-probe ən sürətli edge-i seçir. Tək variant 640x360 @ ~3.9 Mbit-dir, server seqmenti təxminən real vaxt sürətində (~3–5 Mbit) verir, ona görə pəncərə kiçik olanda gecikmə ~24–32 san və yavaş dövrdə nadir donma mümkündür; alternativ keyfiyyət axını yoxdur |
| Muz TV (MTV AZ) | `canlitv /live/mtv.stream` | Köhnə “VIP” xətası IPTV reseller cihaz limiti idi; rəsmi RTMP ölüdür; yeni mənbə real MTV AZ 1080p, səs normal, ~8 san. Muz TV canlitv səhifəsi (`/mtv-azerbaijan`, `canlitv` sahəsi) əlavə olundu, hash avtomatik yenilənir |
| GunAz TV | `canlitv /live/gunaztv.stream` | `tv.gunaz.tv` ölü (404); canlitv mənbəyi səsli və stabil, ~9 san |
| Kanal 65 Music, Now Music AZ, Ulduz Music AZ, Balacan TV | `v2.catcast.tv` | Brauzerdə işləyir (0 donma, 4/4 OK); 10 san seqmentlər → ~13–17 san gecikmə. Enkoder seqmenti bəzən GOP ortasında kəsir (ilk kadrlar PPS-siz), brauzer hls.js onu ötürür; checker bu halda `-err_detect ignore_err` və əvvəlki seqmentə keçidlə yoxlayır |
| Son Ümid TV | `cdn-sonumidtv.yayin.com.tr/chunklist.m3u8` | Master pleylistdə ayrı audio rendition (`ses-fmp4.m3u8`) var; checker audio rendition-u da yoxlayır, brauzerdə səs real dekodlanır (əvvəl səhvən `audioMissing` sayılırdı). 6 san seqment + PDT ~3 san → ~15 san |
| Zahra TV | `ak.imamhussein.live/.../alzahra.smil/playlist.m3u8` | Stabil (0 donma), amma mənbənin PDT kənarı divar saatından ~9 san geridir + təhlükəsizlik marjası → ~19–22 san gecikmə |
| Dünya TV, Show Plus TV | `stream.dunyatv.az` / `rtmp.showplus.tv` | İşləyir; ilk saniyələrdə hədəfə çəkilmə zamanı bir dəfə ~6 san sıçrayış ola bilər, sonra 0 donma |

## Fayllar

- `index.html` — interfeys: kanal şəbəkəsi, pleyer, CANLI nişanı, idarəetmə
  pəncərəsi (⏱ Sinxron paneli daxil)
- `core.js` — saat kalibrləməsi, `localStorage` vəziyyəti (`targetDelay`,
  səs, son kanal), `channels.json` / `status.json` / `epg.json` yükləmə,
  `status.json` sıralaması (72 saatdan təzədirsə işlək mənbələri önə çəkir:
  əvvəl normal/aşağı gecikməli, sonra yüksək gecikməli PDT, sonra səssiz/səssiz
  audio mənbələri; heç bir mənbəni silmir), EPG, ana səhifə pultu
- `player.js` — hls.js (tənzimlənmiş ABR, ilkin sinxron `liveSyncDuration`
  saniyə ilə, `backBufferLength: 15`, dinamik `maxBufferLength`), canlı kənar
  modeli, uyğunlaşan təhlükəsizlik, watchdog, mənbə keçidi, yoda resolver,
  VOD aşkarlanması, sinxron idarəetməsi, 7 san nişan gizlətmə və fəaliyyətdə
  göstərmə, pult/siçan hadisələri, `AZ.getDebug()` diaqnostikası
- `channels.json` — 33 kanal / 38 canlı HLS mənbəyi (loqolar, `canlitv` səhifə
  yolu daxil; TV8 Türkiyə rəsmi tv8.com.tr loqosu və `canlitv /tv8-izle-4`
  səhifəsi ilə əlavə olunub — `tv-8.stream` canlitv axını; Muz TV və MTV
  Azərbaycan eyni rəsmi MTV AZ axınını paylaşır, ona görə unikal URL sayı
  37-dir; Muz TV əvvəl `canlitv` səhifəsi olmadığı üçün hash-i avtomatik
  yenilənmirdi — indi `/mtv-azerbaijan` səhifəsinə bağlıdır)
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
     audio/video axınları, ffmpeg ilə real kadr dekodu yoxlanılır. Bəzi canlı
     enkoderlər (məs. catcast) seqmenti GOP ortasında kəsir və ilk kadrlar
     SPS/PPS-siz olur; belə halda yoxlama `-err_detect ignore_err
     -fflags +discardcorrupt` ilə təkrarlanır; ffmpeg zədəli paketlərə görə
     `rc=69` qaytarsa da ən azı 1 KB real kadr çıxıbsa mənbə işlək sayılır,
     heç bir kadr çıxmazsa xətalı sayılır;
  4. `ENDLIST`/VOD aşkarlanır, pleylistin seqmenti irəliləyənədək sorğulanır
     (canlılıq sübutu);
  5. PDT varsa server `Date` başlığına görə kalibrlənmiş saatla `pdtLag`
     hesablanır; gələcəyə aid PDT `pdtFuture: true` ilə işarələnir;
  6. seqmentin audio axını `ffmpeg volumedetect` ilə yoxlanılır: audio yoxdursa
     `audioMissing`, maks. səs səviyyəsi ≤ -70 dB olarsa `audioSilent` işarəsi
     qoyulur və mənbə sıralamada geriyə keçir. Master pleylistdə ayrı audio
     rendition varsa (məs. Son Ümid TV: `#EXT-X-MEDIA:TYPE=AUDIO ... URI`),
     həmin audio pleylist/seqment də endirilib yoxlanılır və `audioRendition`
     qeyd olunur (səssiz audio ilə səhvən `audioMissing` verilmir);
  7. `yodaplayer.yodacdn.net` səhifələri (`idman`, `azertv`, `medeniyyet`)
     HTML-dən `data-token` çıxarılıb `str2.yodacdn.net/<kanal>/index.m3u8?token=…`
     birbaşa URL kimi yoxlanılır (token IP-yə bağlıdır, brauzerdə ayrıca alınır).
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
