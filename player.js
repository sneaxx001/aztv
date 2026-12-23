"use strict";
/* AzTV pleeri: hls.js, canlı kənarın divar saatı modeli, hədəf gecikmə ilə
   sinxron izləmə, donma nəzarəti (watchdog), soft bərpa və mənbə failover. */
(function () {
  var AZ = window.AZ;
  if (!AZ) return;

  var video = document.getElementById("video");
  var playerView = document.getElementById("player-view");
  var overlay = document.getElementById("overlay");
  var ovTitle = document.getElementById("ov-title");
  var ovStatus = document.getElementById("ov-status");
  var ovEpg = document.getElementById("ov-epg");
  var spinner = document.getElementById("spinner");
  var badge = document.getElementById("live-badge");
  var badgeText = document.getElementById("badge-text");
  var syncPanel = document.getElementById("sync-panel");
  var spTarget = document.getElementById("sp-target");
  var spActual = document.getElementById("sp-actual");
  var spStats = document.getElementById("sp-stats");
  var spPresets = document.getElementById("sp-presets");
  var homeView = document.getElementById("home-view");
  var ovButtons = Array.prototype.slice.call(document.querySelectorAll(".ov-btn"));

  var playerActive = false;
  var curChannel = 0;
  var curSource = 0;
  var loadToken = 0;
  var session = null;
  var hls = null;
  var overlayTimer = null;
  var playRetryTimer = null;
  var failoverTimer = null;
  var overlayFocus = 0;
  var soundMutedByPolicy = false;
  var syncOpen = false;
  var spFocus = 0;
  var spButtons = [];
  var syncingTarget = false;

  /* Mənbə sağlamlığı: qara siyahı (ms vaxt) və canlı olmayan mənbələr */
  var blacklist = {};
  var vodMap = {};

  var FAIL_SOFT_MS = 4300;
  var FAIL_HARD_MS = 9000;
  var START_TIMEOUT_MS = 14000;
  var CLOCK_REFRESH_MS = 600000;
  var lastClockRefresh = 0;

  /* ---------------- Kiçik köməkçilər ---------------- */
  function hostOf(url) {
    try { return new URL(url).hostname.replace(/^www\./, ""); } catch (e) { return ""; }
  }
  function setBadge(kind, text, title) {
    badge.className = kind || "loading";
    badgeText.textContent = text;
    badge.title = title || text;
  }
  function saveState(patch) { AZ.saveState(patch); }
  function rangesOf(buf, max) {
    var out = [];
    if (!buf) return out;
    for (var i = 0; i < buf.length && i < (max || 4); i++) out.push([Math.round(buf.start(i) * 100) / 100, Math.round(buf.end(i) * 100) / 100]);
    return out;
  }

  /* ---------------- Şəbəkə ön yoxlaması (CORS + m3u8) ---------------- */
  function firstVariantUrl(text, base) {
    var lines = text.split(/\r?\n/), expect = false, i, line;
    for (i = 0; i < lines.length; i++) {
      line = lines[i].trim();
      if (!line) continue;
      if (line.indexOf("#EXT-X-STREAM-INF") === 0) { expect = true; continue; }
      if (line.charAt(0) === "#") continue;
      if (expect) { try { return new URL(line, base).href; } catch (e) { return null; } }
    }
    return null;
  }
  function preflight(url) {
    return new Promise(function (resolve) {
      var ctrl = null, timer = null, done = false;
      function finish(res) { if (done) return; done = true; clearTimeout(timer); resolve(res); }
      try { ctrl = new AbortController(); } catch (e) {}
      timer = setTimeout(function () { try { if (ctrl) ctrl.abort(); } catch (e) {} finish({ ok: false, error: "timeout" }); }, 7500);
      var opts = { cache: "no-store", redirect: "follow", signal: ctrl ? ctrl.signal : undefined };
      fetch(url, opts).then(function (res) {
        if (!res.ok) throw new Error("HTTP " + res.status);
        return res.text();
      }).then(function (text) {
        if (text.indexOf("#EXTM3U") < 0) throw new Error("m3u8 deyil");
        if (text.indexOf("#EXT-X-STREAM-INF") >= 0) {
          var v = firstVariantUrl(text, url);
          if (!v) throw new Error("variant yoxdur");
          return fetch(v, opts).then(function (r2) {
            if (!r2.ok) throw new Error("variant HTTP " + r2.status);
            return r2.text().then(function (t2) {
              if (t2.indexOf("#EXTM3U") < 0) throw new Error("variant m3u8 deyil");
              return { ok: true };
            });
          });
        }
        return { ok: true };
      }).then(finish).catch(function (err) {
        var msg = err && err.name === "AbortError" ? "timeout" : String((err && err.message) || err).slice(0, 120);
        finish({ ok: false, error: msg });
      });
    });
  }

  /* ---------------- Sessiya ---------------- */
  function makeSession(token, url, idx, total, ch) {
    return {
      token: token, url: url, idx: idx, total: total, channelId: ch.id || "",
      stopped: false, advancing: false, failing: false, createdAt: Date.now(),
      preflightOk: false, native: false, hls: null, details: null,
      kind: "unknown", edgeWall: 0, virtualEdgeWall: 0, lastEndSN: null,
      lastLevelAt: 0, lastLevelCal: 0, everPlayed: false, snapped: false,
      softCount: 0, lastSoftAt: 0, netRetries: 0, mediaRetries: 0,
      lastProgressAt: Date.now(), lastTime: -1, lastSeekAt: 0, pausedAt: 0,
      vod: false, vodHandled: false, vodReason: "", live: null, baseStatus: ""
    };
  }

  function pickInitialSource() {
    var ch = window.AZ.getChannels()[curChannel];
    if (!ch || !ch.sources || !ch.sources.length) return 0;
    var now = Date.now();
    for (var i = 0; i < ch.sources.length; i++) {
      var u = ch.sources[i];
      if (!(blacklist[u] > now) && !(vodMap[u] > now)) return i;
    }
    return 0;
  }

  function destroyHls() {
    if (hls) {
      var h = hls; hls = null;
      try { h.destroy(); } catch (e) {}
    }
  }
  function resetAudio() {
    soundMutedByPolicy = false;
    try { video.muted = false; video.volume = AZ.getSavedVolume(); video.playbackRate = 1; } catch (e) {}
  }
  function unmuteNow() {
    if (!soundMutedByPolicy) return;
    soundMutedByPolicy = false;
    try { if (video.muted) video.muted = false; video.volume = AZ.getSavedVolume(); } catch (e) {}
    if (session && session.baseStatus && session.baseStatus.indexOf("Səssiz") >= 0) {
      session.baseStatus = "";
      renderPlayerUI(session);
    }
  }
  function schedulePlayRetry() {
    clearTimeout(playRetryTimer);
    playRetryTimer = setTimeout(function () {
      if (playerActive && session && session.preflightOk && video.paused && !session.vod) tryPlay();
    }, 800);
  }
  function tryPlay() {
    if (!playerActive || !session) return;
    soundMutedByPolicy = false;
    try { video.muted = false; video.volume = AZ.getSavedVolume(); } catch (e) {}
    var p;
    try { p = video.play(); } catch (e) { schedulePlayRetry(); return; }
    if (p && p.catch) {
      p.catch(function (err) {
        if (!playerActive || !session) return;
        var name = err && err.name;
        if (name === "AbortError") { schedulePlayRetry(); return; }
        if (!soundMutedByPolicy) {
          /* Səsli avtomatik başlatma qadağandır: səssiz başlat, ilk düymə səsi açır */
          soundMutedByPolicy = true;
          try { video.muted = true; } catch (e) {}
          var p2;
          try { p2 = video.play(); } catch (e2) { schedulePlayRetry(); return; }
          if (p2 && p2.catch) p2.catch(function () { schedulePlayRetry(); });
          if (session) {
            session.baseStatus = "Səssiz başladı — səs üçün pultdan istənilən düyməyə basın";
            renderPlayerUI(session);
          }
        } else schedulePlayRetry();
      });
    }
  }

  /* ---------------- Divar saatı əsaslı canlı model ---------------- */
  function derivePdtEdgeWall(details) {
    var frags = details.fragments || [];
    for (var i = frags.length - 1; i >= 0; i--) {
      var f = frags[i];
      if (!f) continue;
      var pdt = Number(f.programDateTime);
      if (isFinite(pdt) && pdt > 0) {
        return pdt + (details.edge - f.start) * 1000;
      }
    }
    return null;
  }

  function updateLiveInfo(s, details, nowC) {
    if (!details || details.live === false || !s.edgeWall) { s.live = null; return null; }
    var edge = Number(details.edge);
    if (!(edge > 0) || !isFinite(edge)) { s.live = null; return null; }
    var frs = details.fragments || [];
    var targetdur = details.targetduration || 4;
    var lastDur = frs.length ? (Number(frs[frs.length - 1].duration) || targetdur) : targetdur;
    var segDur = Math.max(Number(lastDur) || 0, Number(targetdur) || 0, 0.5);
    var edgeStart = frs.length ? Number(frs[0].start) : Math.max(0, edge - (details.totalduration || 0));
    var windowDur = Number(details.totalduration) || (edge - edgeStart) || segDur;
    /* Təhlükəsiz gecikmə: hls.js pleylisti təxminən targetduration (və ya
       sonuncu seqmentin uzunluğu) qədər fasilə ilə yeniləyir. Bu müddətdə
       latency 1x sürətlə azalır; ona görə canlı kənardan ən azı
       targetduration + 0.8 san aralıda qalmalıyıq ki, donma olmasın.
       - PDT mənbələrində L (serverin öz gecikməsi) sabitdir: latency həmişə
         bu hədddən aşağı olmamalıdır.
       - Virtual lövbərdə L yeni seqmentlə sıfırlanır; D >= hədd olduqda
         latency = D - L düşünülür və yalnız kiçik D üçün hədd işə düşür. */
    var safety = Math.max(2.0, (Number(targetdur) || 4) + 0.8);
    var maxLat = Math.max(0.8, windowDur - 1.5);
    var D = AZ.getTargetDelay();
    var L = Math.max(0, (nowC - s.edgeWall) / 1000);
    var want = D - L;
    var rawDesired;
    if (s.kind === "pdt") {
      /* L = mənbənin öz gecikməsi; latency ən azı safety olmalıdır:
         faktiki gecikmə = max(D, L + safety). */
      rawDesired = Math.max(want, safety);
    } else {
      /* Virtual lövbər: hədəf D təhlükəsiz minimumdan kiçikdirsə, faktiki
         gecikmə safety səviyyəsində SABİT saxlanılır (V - L), beləliklə
         həm donma olmur, həm də iki cihaz eyni kadrda qalır. */
      var V = Math.max(D, safety);
      rawDesired = V - L;
    }
    var desiredLatency = Math.min(maxLat, Math.max(0.8, rawDesired));
    var latency = edge - video.currentTime;
    var viewerLag = Math.max(0, L + latency);
    var frameWall = nowC - viewerLag * 1000;
    var info = {
      live: true, kind: s.kind, L: L, edge: edge, edgeStart: edgeStart,
      latency: latency, viewerLag: viewerLag, frameWall: frameWall,
      desiredLatency: desiredLatency, desiredViewerLag: L + desiredLatency,
      segDur: segDur, minMargin: safety, maxLat: maxLat, windowDur: windowDur,
      target: D, clamped: want > maxLat + 0.05, tooSmall: D < safety,
      endSN: details.endSN, levelCal: s.lastLevelCal
    };
    s.live = info;
    return info;
  }

  function nativeInfo(s) {
    if (s.vod) { s.live = null; return null; }
    var sk = video.seekable;
    if (!sk || !sk.length) { s.live = null; return null; }
    var st = sk.start(0), en = sk.end(sk.length - 1);
    if (!(en > st + 0.5)) { s.live = null; return null; }
    var D = AZ.getTargetDelay();
    var segDur = 2.0, minMargin = Math.max(3.0, D), windowDur = en - st;
    var maxLat = Math.max(3.0, windowDur - 1.0);
    var want = D;
    var desiredLatency = Math.min(maxLat, Math.max(minMargin, want));
    var latency = en - video.currentTime;
    var viewerLag = Math.max(0, latency);
    var nowC = AZ.nowCal();
    var info = {
      live: true, kind: "native", L: 0, edge: en, edgeStart: st,
      latency: latency, viewerLag: viewerLag, frameWall: nowC - viewerLag * 1000,
      desiredLatency: desiredLatency, desiredViewerLag: desiredLatency,
      segDur: segDur, minMargin: minMargin, maxLat: maxLat, windowDur: windowDur,
      target: D, clamped: want > maxLat + 0.05, tooSmall: false, endSN: 0, levelCal: 0
    };
    s.live = info;
    return info;
  }

  function refreshLive(s) {
    if (!s) return null;
    if (s.native) return nativeInfo(s);
    if (s.details) return updateLiveInfo(s, s.details, AZ.nowCal());
    return s.vod ? null : s.live;
  }

  /* ---------------- Status / nişan / panel çəkilməsi ---------------- */
  function statusLine(s) {
    var parts = [];
    if (s.baseStatus) parts.push(s.baseStatus);
    var host = hostOf(s.url);
    parts.push("Mənbə " + (s.idx + 1) + "/" + s.total + (host ? " · " + host : ""));
    var info = s.live;
    if (s.vod) {
      parts.push("canlı deyil (VOD/ENDLIST)");
    } else if (info && info.live && (s.everPlayed || s.snapped)) {
      parts.push("canlıdan ~" + Math.max(0, Math.round(info.viewerLag)) + " san");
      if (info.kind === "pdt") parts.push("dəlil: PDT (mənbənin öz gecikməsi " + Math.round(info.L) + " san)");
      else if (info.kind === "virtual") parts.push("dəlil: axın saatı (seq " + info.endSN + ", server saatı ilə lövbər)");
      else parts.push("dəlil: native canlı kənar");
      if (info.clamped) parts.push("hədəf " + info.target + " san pəncərəyə sığmır");
    } else if (!s.everPlayed) {
      parts.push("yayım hazırlanır…");
    }
    return parts.join(" · ");
  }

  function renderBadge(s) {
    if (!s) { setBadge("loading", "● YÜKLƏNİR…"); return; }
    if (s.vod) {
      setBadge("vod", "● CANLI DEYİL · " + (s.vodReason || "VOD / ENDLIST"), "Bu mənbə canlı yayım deyil");
      return;
    }
    var info = s.live;
    if (info && info.live && (s.everPlayed || s.snapped)) {
      var sec = Math.max(0, Math.round(info.viewerLag));
      var title = "Faktiki gecikmə: canlıdan ~" + sec + " san · hədəf " + info.target + " san · " +
        (info.kind === "pdt" ? "PDT" : info.kind === "virtual" ? "axın saatı (lövbər)" : "native");
      setBadge("live", "● CANLI · canlıdan ~" + sec + " san", title);
    } else {
      setBadge("loading", "● YÜKLƏNİR…");
    }
  }

  function renderPlayerUI(s) {
    if (!s || s !== session) return;
    renderBadge(s);
    ovStatus.textContent = statusLine(s);
    if (syncOpen) renderSyncPanel();
  }

  function liveActualText(s) {
    if (!s) return "—";
    if (s.vod) return "canlı deyil";
    var info = refreshLive(s);
    if (info && info.live && (s.everPlayed || s.snapped)) return "canlıdan ~" + Math.max(0, Math.round(info.viewerLag)) + " san";
    return "—";
  }

  function renderSyncPanel() {
    var D = AZ.getTargetDelay();
    var s = session;
    var info = s ? refreshLive(s) : null;
    spTarget.textContent = D + " san";
    spActual.textContent = liveActualText(s);
    var lines = [];
    if (s && s.vod) {
      lines.push('<span class="warn">Bu mənbə canlı deyil (VOD/ENDLIST). Canlı mənbə tapılmadı.</span>');
    } else if (info && info.live && (s.everPlayed || s.snapped)) {
      var sec = Math.max(0, Math.round(info.viewerLag));
      lines.push("Faktiki gecikmə: <b>canlıdan ~" + sec + " san</b> · hədəf: <b>" + D + " san</b>");
      if (info.kind === "pdt") {
        lines.push("Dəlil: <b>EXT-X-PROGRAM-DATE-TIME</b> · mənbənin serverə nisbətən öz gecikməsi ~" + Math.round(info.L) + " san");
      } else if (info.kind === "virtual") {
        lines.push("Dəlil: <b>axın saatı</b> — sonuncu seq <b>" + info.endSN + "</b> server saatı ilə lövbərlənib (PDT yoxdur); cari axın gecikməsi ~" + info.L.toFixed(1) + " san");
      } else {
        lines.push("Dəlil: native HLS canlı kənarı");
      }
      lines.push("Segment ~" + info.segDur.toFixed(1) + " san · minimum təhlükəsiz gecikmə " + info.minMargin.toFixed(1) + " san · pəncərə ~" + info.windowDur.toFixed(1) + " san");
      if (info.tooSmall) {
        lines.push('<span class="warn">Hədəf ' + D + " san bu mənbə üçün təhlükəsiz minimumdan (" + info.minMargin.toFixed(1) + " san = targetduration + ehtiyat) kiçikdir; faktiki gecikmə bu həddən aşağı düşmür.</span>");
      }
      if (info.kind === "pdt" && info.L + 0.5 > D) {
        lines.push('<span class="warn">Mənbə özü serverdən ~' + Math.round(info.L) + " san geridən gəlir (PDT); buna görə faktiki gecikmə hədəfdən böyükdür.</span>");
      }
      if (info.clamped) {
        lines.push('<span class="warn">Hədəf ' + D + " san mənbənin ~" + info.windowDur.toFixed(0) + " sanlıq pəncərəsinə sığmır; faktiki ~" + sec + " san.</span>");
      }
    } else if (s) {
      lines.push("Yayım hazırlanır…");
    } else {
      lines.push("Kanal seçilməyib.");
    }
    if (AZ.clock && AZ.clock.ok) {
      var off = AZ.clock.offset / 1000;
      lines.push('Saat: <span class="ok">server saatı ilə sinxron</span> (fərq ' + (off >= 0 ? "+" : "") + off.toFixed(1) + " san, RTT " + (AZ.clock.rtt != null ? AZ.clock.rtt : 0) + " ms)");
    } else {
      lines.push('Saat: <span class="warn">server saatına hələ kalibrlənməyib</span> — yerli saat istifadə olunur');
    }
    if (s && s.preflightOk === false && !s.vod) lines.push("Mənbə ön yoxlaması aparılır…");
    lines.push('<span style="color:#8fa6c4">Hədəf dəyişəndə yayım dərhal yenidən hədəfə çəkilir. İki cihazda eyni hədəf = sinxron kadr.</span>');
    spStats.innerHTML = lines.join("<br>");
    spButtons.forEach(function (b, i) {
      var d = b.getAttribute("data-delay");
      b.classList.toggle("active", d != null && parseInt(d, 10) === D);
      b.classList.toggle("sfocused", i === spFocus);
    });
  }

  /* ---------------- Mənbə yükləmə / failover ---------------- */
  function blacklistUrl(url, ms) { blacklist[url] = Date.now() + (ms || 75000); }

  function advanceSource(reason) {
    if (!playerActive || !session) return;
    var s = session;
    if (s.advancing) return;
    var ch = AZ.getChannels()[curChannel];
    if (!ch || !ch.sources || !ch.sources.length) return;
    var n = ch.sources.length, nextIdx = curSource, found = false, now = Date.now();
    for (var i = 1; i <= n; i++) {
      var j = (curSource + i) % n, u = ch.sources[j];
      if (!(blacklist[u] > now) && !(vodMap[u] > now)) { nextIdx = j; found = true; break; }
    }
    if (!found) {
      for (var k = 0; k < n; k++) delete blacklist[ch.sources[k]];
      nextIdx = n > 1 ? (curSource + 1) % n : curSource;
    }
    var same = nextIdx === curSource;
    var delay = same ? 1500 : 300;
    s.advancing = true;
    curSource = nextIdx;
    clearTimeout(failoverTimer);
    failoverTimer = setTimeout(function () {
      failoverTimer = null;
      if (playerActive && session === s) loadSource();
    }, delay);
    if (reason) renderPlayerUI(s);
  }

  function failover(reason, cooldown) {
    if (!playerActive || !session || session.stopped || session.failing) return;
    var s = session;
    s.failing = true;
    blacklistUrl(s.url, cooldown || 75000);
    s.baseStatus = reason || "Mənbə işləmir — növbəti mənbə yoxlanılır…";
    spinner.style.display = "block";
    setBadge("loading", "● YÜKLƏNİR…");
    advanceSource(reason);
    renderPlayerUI(s);
  }

  function handleNonLive(s) {
    if (s.vodHandled || s.stopped) return;
    s.vodHandled = true;
    var ch = AZ.getChannels()[curChannel];
    var hasOther = false, now = Date.now();
    if (ch && ch.sources) {
      for (var i = 0; i < ch.sources.length; i++) {
        var u = ch.sources[i];
        if (u === s.url) continue;
        if (!(vodMap[u] > now) && !(blacklist[u] > now)) { hasOther = true; break; }
      }
    }
    if (hasOther) {
      vodMap[s.url] = now + 6 * 3600 * 1000;
      blacklistUrl(s.url, 600000);
      s.failing = true;
      s.baseStatus = "Bu mənbə canlı deyil (VOD/ENDLIST) — canlı mənbəyə keçilir…";
      spinner.style.display = "block";
      setBadge("vod", "● CANLI DEYİL · VOD / ENDLIST");
      advanceSource(s.baseStatus);
      renderPlayerUI(s);
      return;
    }
    s.vod = true;
    s.live = null;
    s.vodReason = "VOD / ENDLIST";
    s.baseStatus = "CANLI DEYİL — bu mənbə VOD/ENDLIST yayımıdır (canlı mənbə tapılmadı)";
    s.softCount = 0;
    spinner.style.display = "none";
    renderPlayerUI(s);
  }

  function onLevelUpdated(s, details) {
    if (!playerActive || s !== session || s.stopped || s.failing) return;
    var nowC = AZ.nowCal(), nowM = Date.now();
    s.lastLevelAt = nowM;
    s.lastLevelCal = nowC;
    s.netRetries = 0;
    if (!details) return;
    s.details = details;
    if (details.live === false) {
      handleNonLive(s);
      return;
    }
    var pdtWall = derivePdtEdgeWall(details);
    /* Bəzi CDN-lər (məs. Ayaz/VG) gələcəyə aid/yanlış PDT verir; belə halda
       PDT-yə etibar etmirik və axın saatı lövbərinə keçirik. */
    if (pdtWall !== null && pdtWall > nowC + 1200) pdtWall = null;
    if (pdtWall !== null) {
      s.kind = "pdt";
      s.edgeWall = pdtWall;
      s.lastEndSN = details.endSN;
    } else {
      if (s.kind !== "virtual" || !s.virtualEdgeWall || s.lastEndSN === null || s.lastEndSN !== details.endSN) {
        s.virtualEdgeWall = nowC;
        s.edgeWall = nowC;
      }
      s.kind = "virtual";
      s.lastEndSN = details.endSN;
    }
    updateLiveInfo(s, details, nowC);
    renderPlayerUI(s);
  }

  function softRecover(s, msg) {
    s.softCount++;
    s.lastSoftAt = Date.now();
    s.lastProgressAt = Date.now() - 500; /* növbəti yoxlamaya qədər kiçik güzəşt */
    s.baseStatus = msg;
    renderPlayerUI(s);
    try { if (s.hls && s.hls === hls) hls.startLoad(); } catch (e) {}
    if (s.softCount >= 2) {
      try { if (hls && hls.recoverMediaError) hls.recoverMediaError(); } catch (e) {}
    }
    if (s.everPlayed) {
      setTimeout(function () {
        if (playerActive && session === s && !s.failing) { snapToLive(s, true); tryPlay(); }
      }, 450);
    }
  }

  function startHls(s) {
    if (!playerActive || s !== session) return;
    if (window.Hls && Hls.isSupported()) {
      var inst = new Hls({
        enableWorker: true,
        lowLatencyMode: false,
        backBufferLength: 0,
        maxBufferLength: 18,
        maxMaxBufferLength: 40,
        liveSyncDurationCount: 2,
        liveMaxLatencyDurationCount: 24,
        maxLiveSyncPlaybackRate: 1,
        manifestLoadingTimeOut: 8000,
        manifestLoadingMaxRetry: 1,
        levelLoadingTimeOut: 8000,
        levelLoadingMaxRetry: 2,
        fragLoadingTimeOut: 12000,
        fragLoadingMaxRetry: 2,
        abrEwmaDefaultEstimate: 2000000
      });
      hls = inst;
      s.hls = inst;
      inst.on(Hls.Events.MANIFEST_PARSED, function () {
        if (hls !== inst || session !== s || !playerActive || s.failing) return;
        s.baseStatus = "";
        try { resetAudio(); } catch (e) {}
        tryPlay();
        renderPlayerUI(s);
      });
      inst.on(Hls.Events.LEVEL_UPDATED, function (evt, data) {
        if (hls !== inst || session !== s) return;
        onLevelUpdated(s, data && data.details);
      });
      inst.on(Hls.Events.ERROR, function (evt, data) {
        if (hls !== inst || session !== s || !playerActive || !data) return;
        if (!data.fatal) return;
        if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
          if (s.netRetries < 1) {
            s.netRetries++;
            s.baseStatus = "Şəbəkə xətası, yenidən cəhd olunur…";
            renderPlayerUI(s);
            setTimeout(function () {
              if (playerActive && session === s && hls === inst && !s.failing) {
                try { inst.startLoad(); } catch (e) {}
              }
            }, 1000);
            return;
          }
          failover("Şəbəkə xətası — növbəti mənbə yoxlanılır…");
        } else if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
          if (s.mediaRetries < 2) {
            s.mediaRetries++;
            s.baseStatus = "Media xətası bərpa olunur…";
            renderPlayerUI(s);
            try {
              if (s.mediaRetries === 2 && inst.swapAudioCodec) inst.swapAudioCodec();
              inst.recoverMediaError();
            } catch (e) {}
            return;
          }
          failover("Media xətası — növbəti mənbə yoxlanılır…");
        } else {
          failover("Yayım xətası (" + (data.details || data.type || "naməlum") + ") — növbəti mənbə…");
        }
      });
      try {
        inst.loadSource(s.url);
        inst.attachMedia(video);
      } catch (e) {
        failover("Pleer başladılmadı — növbəti mənbə…");
      }
    } else if (video.canPlayType("application/vnd.apple.mpegurl")) {
      s.native = true;
      try { video.src = s.url; video.load(); } catch (e) {}
      tryPlay();
    } else {
      failover("Bu brauzer HLS dəstəkləmir");
    }
  }

  function loadSource(opts) {
    opts = opts || {};
    clearTimeout(playRetryTimer); playRetryTimer = null;
    clearTimeout(failoverTimer); failoverTimer = null;
    var token = ++loadToken;
    if (session) session.stopped = true;
    destroyHls();
    try { video.pause(); } catch (e) {}
    video.removeAttribute("src");
    try { video.load(); } catch (e) {}
    resetAudio();
    spinner.style.display = "block";
    setBadge("loading", "● YÜKLƏNİR…");
    var channels = AZ.getChannels();
    var ch = channels[curChannel];
    if (!ch || !ch.sources || !ch.sources.length) {
      spinner.style.display = "none";
      session = null;
      ovTitle.textContent = ch ? ch.name : "Kanal";
      ovStatus.textContent = "Bu kanal üçün mənbə yoxdur.";
      return;
    }
    if (curSource < 0 || curSource >= ch.sources.length) curSource = 0;
    var url = ch.sources[curSource];
    var s = makeSession(token, url, curSource, ch.sources.length, ch);
    session = s;
    ovTitle.textContent = ch.name;
    s.baseStatus = opts.notice || ("Mənbə " + (curSource + 1) + "/" + ch.sources.length + " yoxlanılır…");
    renderPlayerUI(s);
    renderEpgPlayer();
    preflight(url).then(function (res) {
      if (token !== loadToken || s !== session || !playerActive || s.stopped) return;
      if (!res.ok) {
        blacklistUrl(url, 90000);
        s.failing = true;
        s.baseStatus = "Mənbə əlçatan deyil (" + res.error + ") — növbəti yoxlanılır…";
        renderPlayerUI(s);
        advanceSource();
        return;
      }
      s.preflightOk = true;
      s.createdAt = Date.now();
      s.lastProgressAt = Date.now();
      s.baseStatus = "";
      renderPlayerUI(s);
      startHls(s);
    });
  }

  /* ---------------- Sinxron idarəetmə ---------------- */
  function setRateRaw(r) {
    try { if (Math.abs(video.playbackRate - r) > 0.002) video.playbackRate = r; } catch (e) {}
  }
  function setRateFromErr(err) {
    if (document.hidden || video.seeking) { setRateRaw(1); return; }
    var dead = 0.35, r = 1;
    if (err > dead) r = Math.min(1.15, 1 + (err - dead) * 0.09);
    else if (err < -dead) r = Math.max(0.93, 1 + (err + dead) * 0.09);
    r = Math.round(r * 1000) / 1000;
    setRateRaw(r);
  }
  function snapToLive(s, force) {
    if (!s || s !== session || !playerActive || !s.everPlayed) return false;
    var info = refreshLive(s);
    if (!info || !info.live) return false;
    if (video.readyState < 1) return false;
    var target = info.edge - info.desiredLatency;
    var lo = (info.edgeStart || 0) + 0.15, hi = info.edge - 1.0;
    target = Math.max(lo, Math.min(hi, target));
    s.snapped = true;
    if (force || Math.abs(video.currentTime - target) > 0.25) {
      try {
        video.currentTime = target;
        s.lastSeekAt = Date.now();
        setRateRaw(1);
        return true;
      } catch (e) { return false; }
    }
    return false;
  }

  function controlTick() {
    if (!playerActive || !session) return;
    var s = session;
    if (document.hidden) { setRateRaw(1); return; }
    if (s.failing || s.stopped || s !== session) return;
    var info = refreshLive(s);
    if (s.vod || !info) {
      if (s.native && s.vod) renderPlayerUI(s);
      return;
    }
    if (!s.everPlayed) {
      if (video.readyState >= 2 && video.paused) tryPlay();
      renderPlayerUI(s);
      return;
    }
    if (!video.paused && !video.seeking && video.readyState >= 2) {
      if (!s.snapped) {
        snapToLive(s, true);
      } else {
        var err = info.latency - info.desiredLatency;
        /* Böyük sapma (məs. yeni segmentlə canlı kənarın sıçrayışı) dərhal hədəfə
           çəkilir; kiçik sapmaları playbackRate ±15% daxilində hamarlayırıq. */
        var hard = Math.max(1.9, info.segDur * 0.35);
        if (Math.abs(err) > hard && Date.now() - s.lastSeekAt > 1200) snapToLive(s, false);
        else setRateFromErr(err);
      }
    } else if (video.seeking || video.paused) {
      setRateRaw(1);
    }
    renderPlayerUI(s);
  }

  function watchdogTick() {
    if (!playerActive || !session || document.hidden) return;
    var s = session, now = Date.now();
    if (s.failing || s.stopped) return;
    if (s.vod) {
      if (video.paused && !video.ended) tryPlay();
      return;
    }
    if (video.seeking) return;
    if (video.paused) {
      if (s.pausedAt && now - s.pausedAt > 2500) tryPlay();
      else if (!s.everPlayed && s.preflightOk && now - s.createdAt > 2500) tryPlay();
      return;
    }
    if (!s.everPlayed) {
      if (s.preflightOk && now - s.createdAt > START_TIMEOUT_MS) {
        failover("Yayım başlamadı — növbəti mənbə yoxlanılır…");
      }
      return;
    }
    var stalled = now - s.lastProgressAt;
    if (stalled > FAIL_SOFT_MS) {
      if (stalled > FAIL_HARD_MS || s.softCount >= 2) {
        failover("Yayım dondu — növbəti mənbə yoxlanılır…");
        return;
      }
      softRecover(s, "Yayım gecikir, bərpa olunur…");
      return;
    }
    if (!s.native && s.lastLevelAt) {
      var td = (s.details && s.details.targetduration) || 4;
      var staleLimit = Math.max(15000, 4.2 * td * 1000);
      if (now - s.lastLevelAt > staleLimit) {
        if (s.softCount >= 2) failover("Pleylist yenilənmir — növbəti mənbə yoxlanılır…");
        else softRecover(s, "Pleylist yenilənmir, yenidən yüklənir…");
      }
    }
  }

  /* ---------------- Video hadisələri ---------------- */
  video.addEventListener("volumechange", function () {
    if (video.muted) return;
    if (video.volume > 0) saveState({ volume: Math.round(video.volume * 100) / 100 });
  });
  video.addEventListener("playing", function () {
    if (!playerActive || !session) return;
    var s = session;
    if (s.failing || s.stopped) return;
    s.everPlayed = true;
    s.pausedAt = 0;
    s.lastProgressAt = Date.now();
    s.lastTime = video.currentTime;
    spinner.style.display = "none";
    /* Səssiz başlatma qərarı tryPlay-dədir; burada yalnız normal səsi bərpa et */
    if (!soundMutedByPolicy) { try { video.muted = false; video.volume = AZ.getSavedVolume(); } catch (e) {} }
    if (s.baseStatus && s.baseStatus.indexOf("Səssiz") < 0) s.baseStatus = "";
    refreshLive(s);
    if (!s.snapped) snapToLive(s, true);
    renderPlayerUI(s);
    showOverlay();
  });
  video.addEventListener("canplay", function () {
    if (!playerActive || !session) return;
    if (video.paused && !session.vod) tryPlay();
  });
  video.addEventListener("timeupdate", function () {
    if (!playerActive || !session) return;
    var s = session, ct = video.currentTime;
    if (Math.abs(ct - s.lastTime) > 0.03) {
      s.lastTime = ct;
      s.lastProgressAt = Date.now();
      if (!s.everPlayed) s.everPlayed = true;
      if (s.softCount > 0 && Date.now() - s.lastSoftAt > 20000) {
        s.softCount = 0;
        s.netRetries = 0;
        s.mediaRetries = 0;
      }
    }
  });
  video.addEventListener("waiting", function () {
    if (playerActive && session && !session.vod) setRateRaw(1);
  });
  video.addEventListener("pause", function () {
    if (session && !session.vod) session.pausedAt = Date.now();
  });
  video.addEventListener("ended", function () {
    if (!playerActive || !session) return;
    var s = session;
    if (s.vod) { s.baseStatus = "VOD yayım bitdi (canlı deyil)"; renderPlayerUI(s); return; }
    if (s.failing) return;
    failover("Yayım kəsildi (ended) — növbəti mənbə yoxlanılır…");
  });
  video.addEventListener("loadedmetadata", function () {
    if (!playerActive || !session) return;
    var s = session;
    if (s.native) {
      if (isFinite(video.duration) && video.duration > 0) handleNonLive(s);
      else tryPlay();
    }
  });
  video.addEventListener("error", function () {
    if (!playerActive || !session) return;
    var s = session;
    if (s.failing || s.stopped) return;
    if (s.hls && !s.native) return; /* hls.js xətaları ERROR hadisəsi ilə idarə olunur */
    failover("Video xətası — növbəti mənbə yoxlanılır…");
  });

  /* ---------------- Pəncərə hadisələri ---------------- */
  function toggleFullscreen() {
    var el = playerView;
    try {
      if (document.fullscreenElement) { document.exitFullscreen(); return; }
      if (el.requestFullscreen) el.requestFullscreen().catch(function () {});
      else if (el.webkitRequestFullscreen) el.webkitRequestFullscreen();
      else if (video.webkitEnterFullscreen) video.webkitEnterFullscreen();
    } catch (e) {}
  }
  function tryFullscreen() { toggleFullscreen(); }

  function showOverlay() {
    overlay.classList.remove("hidden");
    clearTimeout(overlayTimer);
    if (syncOpen) return;
    overlayTimer = setTimeout(function () {
      if (playerActive && !syncOpen && !video.paused) overlay.classList.add("hidden");
    }, 4500);
  }
  function markOverlayFocus(i) {
    overlayFocus = (i + ovButtons.length) % ovButtons.length;
    ovButtons.forEach(function (b, j) { b.classList.toggle("focused", j === overlayFocus); });
  }

  /* ---------------- Sinxron panel ---------------- */
  function focusSyncButton(i) {
    if (!spButtons.length) return;
    spFocus = ((i % spButtons.length) + spButtons.length) % spButtons.length;
    renderSyncPanel();
    try { spButtons[spFocus].scrollIntoView({ block: "nearest" }); } catch (e) {}
  }
  function spMove(dir) {
    var cur = spButtons[spFocus];
    if (!cur) return;
    var r = cur.getBoundingClientRect(), best = -1, bestD = 1e12;
    spButtons.forEach(function (b, i) {
      if (i === spFocus) return;
      var br = b.getBoundingClientRect();
      var dy = br.top - r.top;
      if (dir > 0 ? dy > 4 : dy < -4) {
        var cx = (br.left + br.width / 2), ccx = (r.left + r.width / 2);
        var d = Math.abs(dy) * 1000 + Math.abs(cx - ccx);
        if (d < bestD) { bestD = d; best = i; }
      }
    });
    if (best >= 0) focusSyncButton(best);
  }
  function activateSpButton(b) {
    if (!b) return;
    var d = b.getAttribute("data-delay");
    if (d != null) { AZ.setTargetDelay(parseInt(d, 10)); renderSyncPanel(); return; }
    var act = b.getAttribute("data-act");
    if (act === "minus") { AZ.setTargetDelay(AZ.getTargetDelay() - 1); renderSyncPanel(); }
    else if (act === "plus") { AZ.setTargetDelay(AZ.getTargetDelay() + 1); renderSyncPanel(); }
    else if (act === "close") closeSyncPanel();
  }
  function buildSyncButtons() {
    AZ.PRESETS.forEach(function (sec) {
      var b = document.createElement("button");
      b.type = "button";
      b.className = "sp-btn";
      b.setAttribute("data-delay", String(sec));
      b.textContent = sec + " san";
      b.addEventListener("click", function (e) { e.stopPropagation(); focusSyncButton(spButtons.indexOf(b)); activateSpButton(b); });
      b.addEventListener("mouseover", function () { focusSyncButton(spButtons.indexOf(b)); });
      spPresets.appendChild(b);
    });
    spButtons = Array.prototype.slice.call(syncPanel.querySelectorAll(".sp-btn"));
    spButtons.forEach(function (b, i) {
      if (b.getAttribute("data-delay") != null) return;
      b.addEventListener("click", function (e) { e.stopPropagation(); focusSyncButton(i); activateSpButton(b); });
      b.addEventListener("mouseover", function () { focusSyncButton(i); });
    });
  }
  function openSyncPanel() {
    if (syncOpen) return;
    syncOpen = true;
    syncPanel.classList.remove("hidden");
    spinner.style.display = spinner.style.display || "none";
    clearTimeout(overlayTimer);
    overlay.classList.remove("hidden");
    var D = AZ.getTargetDelay();
    var idx = AZ.PRESETS.indexOf(D);
    spFocus = idx >= 0 ? idx : Math.min(2, spButtons.length - 1);
    focusSyncButton(spFocus);
  }
  function closeSyncPanel() {
    if (!syncOpen) return;
    syncOpen = false;
    syncPanel.classList.add("hidden");
    showOverlay();
  }
  function toggleSyncPanel() { if (syncOpen) closeSyncPanel(); else openSyncPanel(); }

  /* ---------------- Kanal aç / bağla / dəyiş ---------------- */
  function openChannel(i) {
    var channels = AZ.getChannels();
    if (!channels.length || i < 0 || i >= channels.length) return;
    curChannel = i;
    curSource = pickInitialSource();
    playerActive = true;
    AZ.playerActive = true;
    saveState({ lastId: channels[i].id || "", lastIndex: i });
    syncOpen = false;
    syncPanel.classList.add("hidden");
    overlay.classList.remove("hidden");
    markOverlayFocus(0);
    homeView.style.display = "none";
    playerView.classList.add("active");
    document.body.style.overflow = "hidden";
    spinner.style.display = "block";
    renderEpgPlayer();
    showOverlay();
    loadSource();
    setTimeout(tryFullscreen, 350);
    if (!lastClockRefresh || Date.now() - lastClockRefresh > CLOCK_REFRESH_MS) {
      lastClockRefresh = Date.now();
      AZ.calibrateClock(function () {});
    }
  }
  function closePlayer() {
    if (!playerActive) return;
    playerActive = false;
    AZ.playerActive = false;
    loadToken++;
    clearTimeout(failoverTimer); failoverTimer = null;
    clearTimeout(playRetryTimer); playRetryTimer = null;
    clearTimeout(overlayTimer); overlayTimer = null;
    if (session) { session.stopped = true; session = null; }
    destroyHls();
    syncOpen = false;
    syncPanel.classList.add("hidden");
    overlay.classList.remove("hidden");
    spinner.style.display = "none";
    try { video.pause(); } catch (e) {}
    video.removeAttribute("src");
    try { video.load(); } catch (e) {}
    playerView.classList.remove("active");
    document.body.style.overflow = "";
    homeView.style.display = "";
    setBadge("loading", "● YÜKLƏNİR…");
    if (document.fullscreenElement) { try { document.exitFullscreen(); } catch (e) {} }
    if (AZ.setFocus) AZ.setFocus(curChannel);
  }
  function switchChannel(dir) {
    if (!playerActive) return;
    var channels = AZ.getChannels();
    if (!channels.length) return;
    curChannel = (curChannel + dir + channels.length) % channels.length;
    curSource = pickInitialSource();
    saveState({ lastId: channels[curChannel].id || "", lastIndex: curChannel });
    syncOpen = false;
    syncPanel.classList.add("hidden");
    showOverlay();
    loadSource();
  }
  function switchSource(dir) {
    if (!playerActive) return;
    var ch = AZ.getChannels()[curChannel];
    if (!ch || !ch.sources || !ch.sources.length) return;
    var n = ch.sources.length;
    syncOpen = false;
    syncPanel.classList.add("hidden");
    if (n <= 1) {
      delete blacklist[ch.sources[0]];
      delete vodMap[ch.sources[0]];
      showOverlay();
      loadSource({ notice: "Mənbə yenidən yüklənir…" });
      return;
    }
    var target = (curSource + dir + n) % n;
    delete blacklist[ch.sources[target]];
    delete vodMap[ch.sources[target]];
    curSource = target;
    showOverlay();
    loadSource();
  }

  function renderEpgPlayer() {
    if (!playerActive || !AZ.epgNowNext) { ovEpg.style.display = "none"; return; }
    var ch = AZ.getChannels()[curChannel];
    if (!ch) return;
    var cur = AZ.epgNowNext(ch.name);
    if (cur && cur.nowP) {
      ovEpg.textContent = "EPG İndi: " + cur.nowP.t + " (" + AZ.fmtTime(cur.nowP.s) + "–" + AZ.fmtTime(cur.nowP.e) + ")" +
        (cur.nextP ? " · Sonra: " + cur.nextP.t + " (" + AZ.fmtTime(cur.nextP.s) + ")" : "");
      ovEpg.style.display = "block";
    } else ovEpg.style.display = "none";
  }
  AZ.renderPlayerEpg = renderEpgPlayer;

  /* ---------------- Pult ---------------- */
  document.addEventListener("keydown", function (e) {
    if (!playerActive || e.__aztvHandled) return;
    var k = e.key;
    unmuteNow();
    if (session && video.paused && !session.vod) tryPlay();

    if (k === "0" || k === "s" || k === "S") {
      e.preventDefault();
      toggleSyncPanel();
      return;
    }
    if (syncOpen) {
      if (AZ.isBackKey(e)) { e.preventDefault(); closeSyncPanel(); return; }
      if (k === "ArrowLeft") { e.preventDefault(); focusSyncButton(spFocus - 1); return; }
      if (k === "ArrowRight") { e.preventDefault(); focusSyncButton(spFocus + 1); return; }
      if (k === "ArrowUp") { e.preventDefault(); spMove(-1); return; }
      if (k === "ArrowDown") { e.preventDefault(); spMove(1); return; }
      if (k === "Enter" || k === " " || k === "Spacebar") {
        e.preventDefault(); activateSpButton(spButtons[spFocus]); return;
      }
      e.preventDefault();
      return;
    }
    if (AZ.isBackKey(e)) { e.preventDefault(); closePlayer(); return; }
    if (k >= "1" && k <= "9" && k.length === 1) {
      var n1 = parseInt(k, 10) - 1;
      if (n1 < AZ.getChannels().length) { e.preventDefault(); openChannel(n1); }
      return;
    }
    var overlayHidden = overlay.classList.contains("hidden");
    if (overlayHidden && (k === "ArrowDown" || k === "ArrowUp" || k === "ArrowLeft" || k === "ArrowRight" || k === "Enter")) {
      showOverlay();
      if (k === "ArrowDown") { e.preventDefault(); switchChannel(1); }
      else if (k === "ArrowUp") { e.preventDefault(); switchChannel(-1); }
      else if (k === "ArrowRight") { e.preventDefault(); switchSource(1); }
      else if (k === "ArrowLeft") { e.preventDefault(); switchSource(-1); }
      return;
    }
    if (k === "ArrowDown") { e.preventDefault(); switchChannel(1); showOverlay(); }
    else if (k === "ArrowUp") { e.preventDefault(); switchChannel(-1); showOverlay(); }
    else if (k === "ArrowRight") { e.preventDefault(); switchSource(1); showOverlay(); }
    else if (k === "ArrowLeft") { e.preventDefault(); switchSource(-1); showOverlay(); }
    else if (k === "Enter" || k === " " || k === "Spacebar") { e.preventDefault(); toggleFullscreen(); }
    else if (k === "f" || k === "F") { toggleFullscreen(); }
    else if (k === "m" || k === "M") { try { video.muted = !video.muted; } catch (err) {} }
    showOverlay();
  });

  /* ---------------- Düymələr və siçan ---------------- */
  function btn(id, fn) {
    var el = document.getElementById(id);
    if (el) el.addEventListener("click", function (e) { e.stopPropagation(); fn(); });
  }
  function ovClick(id, fn) {
    var el = document.getElementById(id);
    if (el) el.addEventListener("mouseover", function () {
      var idx = ovButtons.indexOf(el); if (idx >= 0) markOverlayFocus(idx);
    });
    btn(id, fn);
  }
  ovClick("btn-full", toggleFullscreen);
  ovClick("btn-sync", toggleSyncPanel);
  ovClick("btn-src", function () { switchSource(1); });
  ovClick("btn-prev", function () { switchChannel(-1); });
  ovClick("btn-next", function () { switchChannel(1); });
  ovClick("btn-back", closePlayer);
  overlay.addEventListener("click", function () { unmuteNow(); if (session) tryPlay(); showOverlay(); });
  syncPanel.addEventListener("click", function (e) { e.stopPropagation(); });
  document.addEventListener("touchstart", function () { unmuteNow(); }, true);

  /* ---------------- Saat / hədəf hadisələri ---------------- */
  window.addEventListener("aztv:clock", function (ev) {
    lastClockRefresh = Date.now();
    var d = ev.detail || {};
    if (!playerActive || !session) return;
    var s = session;
    if (s.kind === "virtual" && s.virtualEdgeWall && d.deltaMs) {
      /* Virtual lövbər köhnə saatla qoyulubsa, saat dəyişməsi qədər sürüşdür */
      s.virtualEdgeWall += d.deltaMs;
      s.edgeWall = s.virtualEdgeWall;
    }
    refreshLive(s);
    renderPlayerUI(s);
  });
  window.addEventListener("aztv:targetdelay", function () {
    if (!playerActive || !session) return;
    var s = session;
    refreshLive(s);
    renderPlayerUI(s);
    if (syncingTarget) return;
    syncingTarget = true;
    setTimeout(function () {
      syncingTarget = false;
      if (playerActive && session === s && s.everPlayed) snapToLive(s, true);
    }, 40);
  });
  document.addEventListener("visibilitychange", function () {
    if (!playerActive || !session) return;
    if (document.hidden) {
      setRateRaw(1);
      return;
    }
    var s = session;
    if (!s.vod && s.preflightOk) {
      if (s.hls) { try { s.hls.startLoad(); } catch (e) {} }
      setTimeout(function () {
        if (playerActive && session === s && s.everPlayed) { snapToLive(s, true); tryPlay(); }
      }, 350);
    }
    if (Date.now() - lastClockRefresh > 120000) {
      lastClockRefresh = Date.now();
      AZ.calibrateClock(function () {});
    }
  });

  buildSyncButtons();
  setInterval(controlTick, 250);
  setInterval(watchdogTick, 1000);

  /* ---------------- Xarici API / diaqnostika ---------------- */
  AZ.openChannel = openChannel;
  AZ.closePlayer = closePlayer;
  AZ.getDebug = function () {
    var s = session, info = s ? s.live : null, ch = AZ.getChannels()[curChannel];
    return {
      active: playerActive, channel: ch && ch.name, channelId: ch && ch.id,
      sourceIndex: curSource, sourceUrl: s && s.url, badge: badgeText.textContent,
      badgeClass: badge.className, badgeTitle: badge.title, status: ovStatus.textContent,
      syncOpen: syncOpen, targetDelay: AZ.getTargetDelay(),
      clock: { offset: AZ.clock.offset, rtt: AZ.clock.rtt, ok: AZ.clock.ok, calibratedAt: AZ.clock.calibratedAt },
      video: {
        ct: video.currentTime, readyState: video.readyState, paused: video.paused,
        rate: video.playbackRate, duration: video.duration, seeking: video.seeking,
        buffered: rangesOf(video.buffered), seekable: rangesOf(video.seekable)
      },
      channel: s ? { id: (AZ.getChannels()[curChannel] || {}).id || "", index: curChannel, sourceIndex: s.idx, sources: s.total } : null,
      session: s ? {
        kind: s.kind, everPlayed: s.everPlayed, snapped: s.snapped, softCount: s.softCount,
        vod: s.vod, failing: s.failing, preflightOk: s.preflightOk, edgeWall: s.edgeWall,
        virtualEdgeWall: s.virtualEdgeWall, lastLevelAgo: s.lastLevelAt ? Date.now() - s.lastLevelAt : -1,
        baseStatus: s.baseStatus, hlsLatency: hls ? hls.latency : null,
        hlsTargetLatency: hls ? hls.targetLatency : null
      } : null,
      live: info ? {
        live: info.live, kind: info.kind, L: info.L, edge: info.edge, edgeStart: info.edgeStart,
        latency: info.latency, viewerLag: info.viewerLag, desiredLatency: info.desiredLatency,
        desiredViewerLag: info.desiredViewerLag, maxLat: info.maxLat, minMargin: info.minMargin,
        windowDur: info.windowDur, segDur: info.segDur, target: info.target,
        clamped: info.clamped, endSN: info.endSN, frameWall: info.frameWall
      } : null
    };
  };
})();
