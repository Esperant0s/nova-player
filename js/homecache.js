/* Home cache: an optional small service on an always-on computer at home (see cache/README.md).
   Movies and episodes play through it, so seeking is answered from its disk instead of the
   provider. When it isn't set up or can't be reached, everything plays straight from the provider. */

Nova.homeCache = (function () {
  var okUntil = 0, downUntil = 0;
  // Whether the cache may be holding the provider connection. Unknown when the app starts.
  var holding = true;
  // The head start for the title page being shown (see warm), and its timer.
  var warmXhr = null, warmTimer = null, warmGen = 0, warmKey = '';

  // "192.168.1.50", "192.168.1.50:8090" or "http://…" all work; the port defaults to 8090.
  function base() {
    var a = String(Nova.prefs.get('homeCache', '') || '').trim().replace(/\/+$/, '');
    if (!a) return '';
    if (!/^https?:\/\//i.test(a)) a = 'http://' + a;
    if (!/:\d+$/.test(a.replace(/^https?:\/\//i, ''))) a += ':8090';
    return a;
  }

  function get(path, timeout, root) {
    return new Promise(function (resolve, reject) {
      var x = new XMLHttpRequest();
      x.open('GET', (root || base()) + path, true);
      x.timeout = timeout;
      x.onload = function () {
        try { resolve(JSON.parse(x.responseText)); } catch (e) { var err = new Error('bad answer'); err.status = x.status; reject(err); }
      };
      x.onerror = x.ontimeout = function () { reject(new Error('unreachable')); };
      x.send();
    });
  }

  return {
    address: function () { return Nova.prefs.get('homeCache', ''); },
    enabled: function () { return !!base(); },

    // Saves the address once the cache answers there. Resolves true or false.
    setAddress: function (a) {
      if (!a) { Nova.prefs.remove('homeCache'); okUntil = downUntil = 0; return Promise.resolve(true); }
      var old = Nova.prefs.get('homeCache', '');
      Nova.prefs.set('homeCache', a);
      var root = base();
      return get('/health', 4000, root).then(function (r) {
        if (!r || r.app !== 'nova-cache') throw new Error('not the cache');
        okUntil = Date.now() + 60000;
        downUntil = 0;
        return true;
      }).catch(function () {
        if (old) Nova.prefs.set('homeCache', old); else Nova.prefs.remove('homeCache');
        return false;
      });
    },

    /* Resolves with the link to play: through the cache when it answers (checked at most once a
       minute), otherwise the provider's own link. Live channels never go through it. */
    link: function (url, live) {
      var root = base();
      // Only whole video files: an HLS stream is already split into small pieces.
      var ext = (/\.(mp4|m4v|mkv|avi|mov|webm|ts|mpg|mpeg|wmv|flv)(?:\?|$)/i.exec(url) || [])[1];
      if (live || !root || !ext || Date.now() < downUntil) return Promise.resolve(url);
      var via = root + '/v/play.' + ext + '?u=' + encodeURIComponent(url);
      if (Date.now() < okUntil) { holding = true; return Promise.resolve(via); }
      return get('/health', 1500).then(function () {
        okUntil = Date.now() + 60000;
        holding = true;
        return via;
      }, function () {
        downUntil = Date.now() + 60000;
        return url;
      });
    },

    // A stream through the cache failed. The retry checks the cache again: while it answers, the
    // problem was the provider's and the cache keeps serving; when it doesn't, the retry plays
    // straight from the provider.
    failed: function () { okUntil = 0; },

    /* Before a seek on the TV, which blocks the app until the player has data there: asks the cache
       to get the spot ready. Resolves with the cache's answer ({ready: true} once the spot is
       there, {ready: false} after 12 s without it), or null when the cache didn't answer. */
    prefetch: function (link, sec, dur) {
      var root = base();
      if (!root || link.indexOf(root + '/v/') !== 0) return Promise.resolve({ ready: true });
      var u = /[?&]u=([^&]+)/.exec(link);
      if (!u) return Promise.resolve({ ready: true });
      return get('/prefetch?u=' + u[1] + '&t=' + Math.floor(sec) + '&d=' + Math.floor(dur || 0) + '&wait=12000', 20000)
        .catch(function (e) {
          // A cache from before /prefetch answers "not found": seek as that version did.
          return e.status === 404 ? { ready: true } : null;
        });
    },

    /* Frees the account's connection to the provider, which the cache holds while it downloads.
       Called before a live channel starts and when leaving the player. Resolves either way, after
       at most a second. */
    stop: function () {
      if (!base() || !holding || Date.now() < downUntil) return Promise.resolve();
      holding = false;
      return get('/stop', 1000).catch(function () { downUntil = Date.now() + 60000; });
    },

    /* A head start while a title's page is shown: after a moment, so scrolling past a title costs
       nothing, the cache fetches the file's index and the first seconds from where Play would
       start (url and sec: the provider link and position Play would use). Pressing Play then starts
       from the computer at home instead of waiting on the provider. Only one at a time. The cache
       stops downloading when this finishes or is cancelled, so it never holds the account's single
       connection for longer than that. */
    warm: function (url, sec, dur) {
      var key = url + '#' + Math.floor(sec || 0);
      if (key === warmKey && (warmTimer || warmXhr)) return;   // already on its way (the page redrew)
      this.cancelWarm();
      warmKey = key;
      var root = base(), gen = warmGen;
      if (!root || !/\.(mp4|m4v|mkv|avi|mov|webm|ts|mpg|mpeg|wmv|flv)(?:\?|$)/i.test(url)) return;
      warmTimer = setTimeout(function () {
        warmTimer = null;
        Nova.homeCache.link(url, false).then(function (link) {
          if (link === url || gen !== warmGen) return;   // the cache didn't answer, or it was cancelled
          holding = true;
          var x = warmXhr = new XMLHttpRequest();
          x.open('GET', root + '/prefetch?u=' + encodeURIComponent(url) + '&t=' + Math.floor(sec || 0) + '&d=' + Math.floor(dur || 0) + '&warm=1&wait=30000', true);
          x.timeout = 35000;
          x.onloadend = function () { if (warmXhr === x) warmXhr = null; };
          x.send();
        });
      }, 1500);
    },

    // Leaving the page or starting playback: the cache stops the head start.
    cancelWarm: function () {
      clearTimeout(warmTimer);
      warmTimer = null;
      warmGen++;
      warmKey = '';
      if (warmXhr) { var x = warmXhr; warmXhr = null; try { x.abort(); } catch (e) {} }
    }
  };
})();
