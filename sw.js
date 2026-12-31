/* AzTV service worker: shell is cached; channels/status/EPG are network-first
   so the TV always gets fresh data when online, and still opens offline. */
var CACHE = "aztv-shell-v10";
var SHELL = ["index.html", "hls.min.js", "core.js", "player.js", "icon.png", "manifest.webmanifest",
  "logos/aztv.png", "logos/atv.svg", "logos/ictimai.png", "logos/bakutv.png", "logos/spacetv.jpg", "logos/realtv.png", "logos/cbcsport.png", "logos/medeniyyet.png", "logos/kanals.jpg", "logos/idman.svg", "logos/arb.svg", "logos/arb24.png", "logos/azstar.png", "logos/ayaz.png", "logos/muztv.png", "logos/eltv.png", "logos/ftv.png", "logos/xezer.png", "logos/gunaz.png", "logos/showplus.jpg", "logos/vilayet.png", "logos/sonumid.jpg", "logos/dunya.png", "logos/sirvantv.png", "logos/kanal65.png", "logos/nowmusicaz.png", "logos/ulduzmusic.png", "logos/balacantv.png", "logos/zahratv.png", "logos/mtvaz.jpg", "logos/arbgunes.jpg", "logos/cbctv.jpg", "logos/tv8.png"];

self.addEventListener("install", function (event) {
  event.waitUntil(
    caches.open(CACHE).then(function (cache) { return cache.addAll(SHELL); })
      .catch(function () {})
      .then(function () { return self.skipWaiting(); })
  );
});

self.addEventListener("activate", function (event) {
  event.waitUntil(
    caches.keys().then(function (keys) {
      return Promise.all(keys.map(function (k) { return k === CACHE ? null : caches.delete(k); }));
    }).then(function () { return self.clients.claim(); })
  );
});

function isData(url) {
  return /\/(channels|status|epg)\.json/.test(url.pathname);
}

self.addEventListener("fetch", function (event) {
  var req = event.request;
  if (req.method !== "GET") return;
  var url = new URL(req.url);
  if (url.origin !== self.location.origin) return; /* streams: untouched */

  if (isData(url)) {
    event.respondWith(
      fetch(req).then(function (res) {
        if (res && res.ok) {
          var copy = res.clone();
          caches.open(CACHE).then(function (c) { c.put(req, copy); }).catch(function () {});
        }
        return res;
      }).catch(function () {
        return caches.match(req, { ignoreSearch: true });
      })
    );
    return;
  }

  if (req.mode === "navigate" || /\/(index\.html)?$/.test(url.pathname)) {
    event.respondWith(
      fetch(req).then(function (res) {
        if (res && res.ok) {
          var copy = res.clone();
          caches.open(CACHE).then(function (c) { c.put("index.html", copy); }).catch(function () {});
        }
        return res;
      }).catch(function () {
        return caches.match("index.html");
      })
    );
    return;
  }

  event.respondWith(
    caches.match(req).then(function (hit) {
      return hit || fetch(req).then(function (res) {
        if (res && res.ok && url.origin === self.location.origin) {
          var copy = res.clone();
          caches.open(CACHE).then(function (c) { c.put(req, copy); }).catch(function () {});
        }
        return res;
      });
    })
  );
});
