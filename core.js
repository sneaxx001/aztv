"use strict";
/* AzTV nüvəsi: kanal siyahısı, status.json, EPG, divar saatı (HTTP Date ilə
   kalibrlənmiş) və sinxron hədəf ayarı. Pleer player.js-dədir. */
(function () {
  var AZ = window.AZ = window.AZ || {};

  var CHANNELS = [];
  var statusByChannel = {};
  var statusAt = 0;
  var grid = document.getElementById("grid");
  var loadMsg = document.getElementById("load-msg");
  var cards = [];
  var epgEls = [];
  var focusIdx = 0;

  var LS_KEY = "aztv.state.v1";
  var DEFAULT_DELAY = 8;
  var MIN_DELAY = 2;
  var MAX_DELAY = 60;
  var PRESETS = [4, 6, 8, 10, 12, 15, 20, 30];
  AZ.PRESETS = PRESETS;

  function loadState() {
    try { return JSON.parse(localStorage.getItem(LS_KEY) || "{}") || {}; } catch (e) { return {}; }
  }
  function saveState(patch) {
    try {
      var st = loadState();
      for (var k in patch) if (Object.prototype.hasOwnProperty.call(patch, k)) st[k] = patch[k];
      localStorage.setItem(LS_KEY, JSON.stringify(st));
    } catch (e) {}
  }
  AZ.loadState = loadState;
  AZ.saveState = saveState;

  function getSavedVolume() {
    var v = loadState().volume;
    v = typeof v === "number" ? v : parseFloat(v);
    if (!isFinite(v) || v <= 0) return 1;
    return Math.max(0.05, Math.min(1, v));
  }
  AZ.getSavedVolume = getSavedVolume;

  function clampDelay(v) {
    v = Math.round(Number(v));
    if (!isFinite(v)) return DEFAULT_DELAY;
    return Math.max(MIN_DELAY, Math.min(MAX_DELAY, v));
  }
  function getTargetDelay() {
    var v = loadState().targetDelay;
    if (v === undefined || v === null || v === "") return DEFAULT_DELAY;
    return clampDelay(v);
  }
  function setTargetDelay(v) {
    v = clampDelay(v);
    saveState({ targetDelay: v });
    try { window.dispatchEvent(new CustomEvent("aztv:targetdelay", { detail: { targetDelay: v } })); } catch (e) {}
    return v;
  }
  AZ.clampDelay = clampDelay;
  AZ.getTargetDelay = getTargetDelay;
  AZ.setTargetDelay = setTargetDelay;

  /* ---------------- Divar saatı: HTTP Date ilə kalibrləmə ----------------
     status.json eyni mənşəlidir; cavabın Date başlığı serverin UTC vaxtıdır
     (1 saniyə dəqiqliklə). 3 nümunədən ən kiçik RTT-li seçilir. Date başlığı
     saniyənin əvvəlinə yuvarlaqlaşdığı üçün +500 ms götürülür. */
  var clock = { offset: 0, rtt: null, ok: false, calibratedAt: 0, samples: 0 };
  function nowCal() { return Date.now() + clock.offset; }
  AZ.nowCal = nowCal;
  AZ.clock = clock;

  function clockSample(seq) {
    return new Promise(function (resolve) {
      var url = "status.json?clock=" + Date.now() + "-" + seq;
      var t0 = Date.now();
      var ctrl = null, timer = null;
      try { ctrl = new AbortController(); } catch (e) {}
      timer = setTimeout(function () { try { if (ctrl) ctrl.abort(); } catch (e) {} resolve(null); }, 6000);
      fetch(url, { method: "HEAD", cache: "no-store", signal: ctrl ? ctrl.signal : undefined }).then(function (res) {
        var t1 = Date.now();
        clearTimeout(timer);
        var h = res.headers.get("date");
        if (!h) { resolve(null); return; }
        var s = Date.parse(h);
        if (!isFinite(s)) { resolve(null); return; }
        var rtt = Math.max(0, t1 - t0);
        resolve({ rtt: rtt, offset: s + 500 - (t0 + t1) / 2, serverDate: s });
      }).catch(function () { clearTimeout(timer); resolve(null); });
    });
  }

  var calibrating = false;
  function calibrateClock(done) {
    if (calibrating) { if (done) setTimeout(done, 200); return; }
    calibrating = true;
    var seq = 0, samples = [];
    function next() {
      if (seq >= 3) { finish(); return; }
      clockSample(seq++).then(function (r) {
        if (r) samples.push(r);
        setTimeout(next, seq === 1 ? 60 : 180);
      });
    }
    function finish() {
      calibrating = false;
      var oldOffset = clock.offset;
      if (samples.length) {
        samples.sort(function (a, b) { return a.rtt - b.rtt; });
        var best = samples[0];
        clock.offset = best.offset;
        clock.rtt = best.rtt;
        clock.ok = true;
        clock.calibratedAt = Date.now();
        clock.samples = samples.length;
      } else {
        clock.ok = false;
        clock.calibratedAt = Date.now();
      }
      var delta = clock.offset - oldOffset;
      try {
        window.dispatchEvent(new CustomEvent("aztv:clock", { detail: { deltaMs: delta, clock: clock } }));
      } catch (e) {}
      if (done) { try { done(); } catch (e) {} }
    }
    next();
  }
  AZ.calibrateClock = calibrateClock;

  function initialsOf(name) {
    var parts = name.replace(/TV/gi, "").trim().split(/\s+/).filter(Boolean);
    var s = parts.map(function (w) { return w.charAt(0); }).join("");
    return (s || name).slice(0, 3).toUpperCase();
  }
  function channelStatus(name) { return statusByChannel[name] || null; }

  function applyStatusOrder() {
    var now = Date.now();
    if (!statusAt || now - statusAt > 72 * 3600 * 1000) return; /* köhnə status sıranı dəyişmir */
    CHANNELS.forEach(function (ch) {
      var st = channelStatus(ch.name);
      if (!st || !st.sources) return;
      var ok = [], bad = [];
      ch.sources.forEach(function (u, idx) {
        var r = st.sources[u];
        if (r && r.ok) {
          /* 0: normal / aşağı gecikməli; 1: yüksək gecikməli PDT (rəsmi
             atv.az ~30 san); 2: səssiz audiolu mənbə (məs. GunAz tv.gunaz.tv).
             Eyni sinifdə curator sırası saxlanılır. */
          var cls = (r.audioSilent || r.audioMissing) ? 2 :
            ((r.pdtFuture || typeof r.pdtLag !== "number" || r.pdtLag <= 12) ? 0 : 1);
          ok.push({ u: u, cls: cls, idx: idx });
        } else bad.push({ u: u });
      });
      ok.sort(function (a, b) { return (a.cls - b.cls) || (a.idx - b.idx); });
      var ordered = ok.concat(bad).map(function (x) { return x.u; });
      if (ordered.length === ch.sources.length) ch.sources = ordered;
    });
  }

  function sourceLine(ch) {
    var st = channelStatus(ch.name);
    var fresh = statusAt && Date.now() - statusAt <= 72 * 3600 * 1000;
    if (st && fresh && st.working > 0) {
      var silent = 0;
      if (st.sources) for (var u in st.sources) {
        var r = st.sources[u];
        if (r && r.ok && (r.audioSilent || r.audioMissing)) silent++;
      }
      return st.working + "/" + st.total + " mənbə təsdiqlənib" + (silent ? " · " + silent + " səssiz" : "");
    }
    if (ch.sources && ch.sources.length > 1) return ch.sources.length + " mənbə (avtomatik keçid)";
    return "canlı mənbə";
  }

  function buildCards() {
    grid.innerHTML = "";
    cards = [];
    epgEls = [];
    CHANNELS.forEach(function (ch, i) {
      var card = document.createElement("div");
      card.className = "card" + (ch.logo ? "" : " no-logo");
      card.setAttribute("tabindex", "-1");
      var wrap = document.createElement("div");
      wrap.className = "logo-wrap";
      var init = document.createElement("div");
      init.className = "initials";
      init.textContent = initialsOf(ch.name);
      wrap.appendChild(init);
      if (ch.logo) {
        var img = document.createElement("img");
        img.src = ch.logo;
        img.alt = ch.name;
        img.loading = "lazy";
        img.onerror = function () { card.classList.add("no-logo"); };
        wrap.appendChild(img);
      }
      var nm = document.createElement("div");
      nm.className = "name"; nm.textContent = ch.name;
      var sc = document.createElement("div");
      sc.className = "src-count"; sc.textContent = sourceLine(ch);
      var epgEl = document.createElement("div");
      epgEl.className = "epg-line";
      card.appendChild(wrap); card.appendChild(nm); card.appendChild(sc); card.appendChild(epgEl);
      epgEls.push(epgEl);
      card.addEventListener("click", function () { if (AZ.openChannel) AZ.openChannel(i); });
      card.addEventListener("mouseover", function () { setFocus(i); });
      grid.appendChild(card);
      cards.push(card);
    });
  }

  function gridCols() {
    if (!cards.length) return 1;
    var w = cards[0].getBoundingClientRect().width + 18;
    return Math.max(1, Math.floor(grid.getBoundingClientRect().width / w));
  }
  function setFocus(i) {
    if (!CHANNELS.length || !cards.length) return;
    focusIdx = Math.max(0, Math.min(CHANNELS.length - 1, i));
    cards.forEach(function (c, j) { c.classList.toggle("focused", j === focusIdx); });
    if (cards[focusIdx]) cards[focusIdx].scrollIntoView({ block: "nearest" });
  }
  AZ.setFocus = setFocus;
  AZ.getChannels = function () { return CHANNELS; };

  /* ---------------- Statik JSON faylları ---------------- */
  function fetchJson(url, cb) {
    var xhr;
    try { xhr = new XMLHttpRequest(); } catch (e) { cb(e); return; }
    var sep = url.indexOf("?") >= 0 ? "&" : "?";
    xhr.open("GET", url + sep + "t=" + Date.now(), true);
    xhr.timeout = 9000;
    xhr.onreadystatechange = function () {
      if (xhr.readyState !== 4) return;
      if (xhr.status >= 200 && xhr.status < 300) {
        try { cb(null, JSON.parse(xhr.responseText)); } catch (e) { cb(e); }
      } else cb(new Error("HTTP " + xhr.status));
    };
    xhr.onerror = function () { cb(new Error("network")); };
    xhr.ontimeout = function () { cb(new Error("timeout")); };
    try { xhr.send(); } catch (e) { cb(e); }
  }
  AZ.fetchJson = fetchJson;

  var channelsRetry = null;
  function loadChannels() {
    loadMsg.style.display = "block";
    loadMsg.textContent = "Kanallar yüklənir…";
    fetchJson("channels.json", function (err, data) {
      if (err || !data || !data.channels || !data.channels.length) {
        loadMsg.textContent = "Kanallar yüklənmədi. İnternet bağlantısı yoxlanılır, yenidən cəhd edilir…";
        clearTimeout(channelsRetry);
        channelsRetry = setTimeout(loadChannels, 4000);
        return;
      }
      CHANNELS = data.channels;
      if (Object.keys(statusByChannel).length) applyStatusOrder();
      loadMsg.style.display = "none";
      buildCards();
      var idx = 0, st = loadState();
      if (st.lastId) {
        for (var i = 0; i < CHANNELS.length; i++) {
          if (CHANNELS[i].id === st.lastId) { idx = i; break; }
        }
      }
      setFocus(idx);
      renderEpg();
    });
  }

  var statusRetry = null;
  function loadStatus() {
    fetchJson("status.json", function (err, data) {
      if (err || !data || !data.channels) {
        clearTimeout(statusRetry);
        statusRetry = setTimeout(loadStatus, 30000);
        return;
      }
      var t = Date.parse(data.updatedAt || "");
      if (!isFinite(t) || Date.now() - t > 72 * 3600 * 1000) {
        /* köhnə status: mənbə sırası dəyişdirilmir, amma yenə sorğu edilir */
        clearTimeout(statusRetry);
        statusRetry = setTimeout(loadStatus, 60000);
        return;
      }
      statusAt = t;
      statusByChannel = data.channels;
      applyStatusOrder();
      if (CHANNELS.length && !AZ.playerActive) {
        var keep = focusIdx;
        buildCards();
        setFocus(keep);
      }
      renderEpg();
    });
  }

  /* ---------------- EPG ---------------- */
  var EPG = null;
  function fmtTime(ms) { var d = new Date(ms); var h = d.getHours(), m = d.getMinutes(); return (h < 10 ? "0" : "") + h + ":" + (m < 10 ? "0" : "") + m; }
  function epgNowNext(name) {
    if (!EPG || !EPG.channels || !EPG.channels[name]) return null;
    if (EPG.validUntil && Date.now() > Date.parse(EPG.validUntil)) return null;
    var list = EPG.channels[name], now = Date.now(), i, p;
    for (i = 0; i < list.length; i++) {
      p = list[i];
      if (p.s <= now && now < p.e) return { nowP: p, nextP: list[i + 1] || null };
      if (p.s > now) return { nowP: null, nextP: p };
    }
    return null;
  }
  function renderEpg() {
    CHANNELS.forEach(function (ch, i) {
      var el = epgEls[i]; if (!el) return;
      var info = epgNowNext(ch.name);
      if (info && info.nowP) { el.textContent = "İndi: " + info.nowP.t + " · " + fmtTime(info.nowP.s) + "–" + fmtTime(info.nowP.e); el.style.display = "block"; }
      else el.style.display = "none";
    });
    if (AZ.playerActive && AZ.renderPlayerEpg) AZ.renderPlayerEpg();
  }
  AZ.renderPlayerEpg = AZ.renderPlayerEpg || null;
  AZ.epgNowNext = epgNowNext;
  AZ.fmtTime = fmtTime;
  function loadEpg() {
    fetchJson("epg.json", function (err, data) {
      if (!err && data) { EPG = data; renderEpg(); }
    });
  }

  /* ---------------- Ana səhifədə pult ---------------- */
  function isBackKey(e) {
    return e.key === "Escape" || e.key === "BrowserBack" || e.key === "GoBack" ||
      e.key === "Backspace" || e.keyCode === 8 || e.keyCode === 27 ||
      e.keyCode === 461 || e.keyCode === 10009 || e.keyCode === 403;
  }
  AZ.isBackKey = isBackKey;

  document.addEventListener("keydown", function (e) {
    if (AZ.playerActive) return;
    var k = e.key;
    if (k >= "1" && k <= "9" && k.length === 1) {
      var n0 = parseInt(k, 10) - 1;
      if (n0 < CHANNELS.length) {
        e.preventDefault(); e.__aztvHandled = true;
        if (AZ.openChannel) AZ.openChannel(n0);
      }
      return;
    }
    if (k === "ArrowRight") { e.preventDefault(); setFocus(focusIdx + 1); }
    else if (k === "ArrowLeft") { e.preventDefault(); setFocus(focusIdx - 1); }
    else if (k === "ArrowDown") { e.preventDefault(); setFocus(focusIdx + gridCols()); }
    else if (k === "ArrowUp") { e.preventDefault(); setFocus(focusIdx - gridCols()); }
    else if (k === "Enter" || k === " " || k === "Spacebar") {
      e.preventDefault(); e.__aztvHandled = true;
      if (CHANNELS.length && AZ.openChannel) AZ.openChannel(focusIdx);
    }
  });

  /* ---------------- Başlanğıc ---------------- */
  setTimeout(function () {
    loadChannels();
    loadStatus();
    loadEpg();
    calibrateClock(function () {});
  }, 0);
  setInterval(renderEpg, 60000);
  /* Saatı dövri olaraq yenidən kalibrlə (server saatı sürüşməsinə qarşı) */
  setInterval(function () { calibrateClock(function () {}); }, 10 * 60 * 1000);

  if ("serviceWorker" in navigator) {
    try { navigator.serviceWorker.register("sw.js").catch(function () {}); } catch (e) {}
  }
})();
