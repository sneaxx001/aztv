# AzTV — Azərbaycan kanalları (Hisense VIDAA)

Statik sayt (GitHub Pages): <https://sneaxx001.github.io/aztv/>

Telefona və ya yerli serverə ehtiyac yoxdur — TV yalnız internetlə işləyir.
Sayt `index.html`, `hls.min.js` və JSON məlumat fayllarından ibarətdir;
məlumatlar GitHub Actions ilə avtomatik yenilənir.

## Fayllar

- `index.html` — tətbiq (kanal şəbəkəsi, HLS oynadıcı, EPG, səs/kanal yaddaşı, PWA)
- `channels.json` — 29 kanal və 42 canlı HLS mənbəyi (loqolar daxil)
- `status.json` — mənbələrin avtomatik sağlamlıq yoxlaması nəticəsi (GitHub Actions
  xarici IP-dən yoxlayır; bəzi Azərbaycan/Türkiyə mənbələri oradan 403 verə bilər,
  ona görə sayt onları silmir, yalnız işlək görünənləri önə çəkir və hamısını yenə sınayır)
- `epg.json` — teleproqram (bir neçə mənbədən birləşdirilmiş)
- `manifest.webmanifest`, `sw.js`, `icon.png` — PWA / oflayn qabıq
- `scripts/check_sources.py` — hər mənbəyi manifest → variant → seqment sonunadək yoxlayır
- `scripts/build_epg.py` — operativmm.az + epg.today + epg.iptvx.one proqramlarını birləşdirir
- `.github/workflows/sources.yml` — həftədə 3 dəfə mənbələri yoxlayır, `status.json` yeniləyir
- `.github/workflows/epg.yml` — gündəlik `epg.json` yeniləyir

## Pult

- Ana səhifə: `◀ ▶ ▲ ▼` naviqasiya, `OK` kanalı açır, `1–9` sürətli kanal seçimi
- Oynadıcı: `▲▼` kanal dəyişir, `◀▶` mənbə dəyişir, `OK` tam ekran, `Back` geri
- Son kanal və səs səviyyəsi `localStorage`-da yadda saxlanılır

## Əl ilə yoxlama

```bash
python3 scripts/check_sources.py
python3 scripts/build_epg.py
```

Sayt `channels.json` əlçatan deyilsə 4 saniyədən bir yenidən cəhd edir.
`status.json` köhnədirsə və ya yoxdursa, sayt bütün mənbələri öz sırası ilə
yoxlayır (işlək mənbə önə çıxarılmır, amma hamısı avtomatik sınaqdan keçir).
