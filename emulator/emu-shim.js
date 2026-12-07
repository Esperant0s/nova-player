/* Emulator shim: runs the app on the demo library, a saved copy of your own library (made by
   tools/library-snapshot.js), or, when the emulator is served by emulator/server.js, your real
   provider through that server. Also takes remote keys from the surrounding page.
   Only in this emulator, not in the app. */
(function () {
  var CODES = { left: 37, up: 38, right: 39, down: 40, ok: 13, back: 8, playpause: 32, yellow: 70, info: 73, ff: 221, rw: 219 };
  window.addEventListener('message', function (e) {
    var d = e.data || {};
    if (d.novaKey == null) return;
    var code = CODES[d.novaKey] || (/^\d$/.test(d.novaKey) ? 48 + (+d.novaKey) : 0);
    if (!code) return;
    var ev = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: d.novaKey });
    Object.defineProperty(ev, 'keyCode', { get: function () { return code; } });
    Object.defineProperty(ev, 'which', { get: function () { return code; } });
    (document.activeElement || document).dispatchEvent(ev);
  });

  // The surrounding page holds the saved library, if one was picked.
  var snap = null, live = false;
  try {
    if (window.parent !== window) {
      snap = window.parent.novaSnapshot || null;
      live = window.parent.novaLib === 'live';
    }
  } catch (e) {}
  if (live) snap = null;

  function pic(ref) { return ref && ref.charAt(0) === '#' ? (snap.img[ref] || '') : ''; }
  function copy(o, extra) { var r = {}, k; for (k in o) r[k] = o[k]; for (k in extra) r[k] = extra[k]; return r; }

  function Saved() {}
  Saved.prototype.login = function () { return Promise.resolve({}); };
  Saved.prototype.library = function () {
    var out = {};
    ['live', 'movie', 'series'].forEach(function (t) {
      var sec = snap.lib[t] || { cats: [], items: [] };
      out[t] = { cats: sec.cats.slice(), items: sec.items.map(function (it) { return copy(it, { img: pic(it.img), backdrop: pic(it.backdrop) }); }) };
    });
    return Promise.resolve(out);
  };
  Saved.prototype.vodInfo = function (item) {
    var i = snap.info['movie:' + item.id];
    return Promise.resolve(i ? copy(i, { backdrop: pic(i.backdrop) }) : { year: item.year, rating: item.rating });
  };
  Saved.prototype.seriesInfo = function (item) {
    var i = snap.info['series:' + item.id];
    return Promise.resolve(i ? copy(i, { backdrop: pic(i.backdrop) }) : { plot: item.plot, genre: item.genre, year: item.year, rating: item.rating, backdrop: item.backdrop, seasons: [] });
  };
  Saved.prototype.epg = function () { return Promise.resolve([]); };
  Saved.prototype.streamUrl = function () { return ''; };

  var make = Nova.api.make;
  Nova.api.make = function (acc) { return acc && acc.type === 'saved' && snap ? new Saved() : make.apply(this, arguments); };

  var acc = Nova.prefs.get('account', null);
  if (live) {
    // emulator/server.js answers as an Xtream server at /xt and puts the real login in itself.
    var server = location.origin + '/xt';
    Nova.useProxy = false;   // there is no dev-server here, and /xt is on this same server
    if (!acc || acc.type !== 'xtream' || acc.server !== server) Nova.prefs.set('account', { type: 'xtream', server: server, user: 'nova', pass: 'nova', info: {} });
  } else if (snap) {
    // The date in the account keeps each saved copy's cached library apart.
    var want = 'saved:' + snap.made;
    if (!acc || acc.type !== 'saved' || acc.url !== want) Nova.prefs.set('account', { type: 'saved', url: want, info: {} });
  } else if (!acc || acc.type !== 'demo') {
    Nova.prefs.set('account', { type: 'demo', info: {} });
  }

  // The demo gets a few provider-style categories so Home looks like a real account.
  if (!snap && !live) {
    var load = Nova.api.load;
    Nova.api.load = function () {
      return load.apply(this, arguments).then(function (r) {
        var L = Nova.api.lib, mv = L.movie.items, sr = L.series.items;
        if (!L.movie.cats.some(function (c) { return c.id === 'emu0'; })) {
          ['ARABIC MOVIES 2025', 'EN | MARVEL COLLECTION 4K', 'NETFLIX MOVIES', 'ACTION ▶ VOD', 'TURKISH MOVIES', 'KIDS | ANIMATION', 'INDIAN MOVIES (HINDI)', '|AR| أفلام كوميدية']
            .forEach(function (n, i) { L.movie.cats.push({ id: 'emu' + i, name: n, items: mv.slice(i * 7).concat(mv.slice(0, i * 7)) }); });
          ['NETFLIX SERIES', 'ARABIC SERIES RAMADAN 2025', 'TURKISH SERIES (ARABIC DUB)', 'KOREAN DRAMA', 'EN | HBO SERIES FHD', 'ANIME (ANM)', 'KIDS SERIES', 'DOCUMENTARIES']
            .forEach(function (n, i) { L.series.cats.push({ id: 'emus' + i, name: n, items: i % 2 ? sr.slice().reverse() : sr }); });
        }
        return r;
      });
    };
  }
})();
