/* Home cache: an optional small service on an always-on computer at home (see cache/README.md).
   Movies and episodes play through it, so seeking is answered from its disk instead of the
   provider. When it isn't set up or can't be reached, everything plays straight from the provider. */

Nova.homeCache = (function () {
  var okUntil = 0, downUntil = 0;
  // Whether the cache may be holding the provider connection. Unknown when the app starts.
  var holding = true;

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
        try { resolve(JSON.parse(x.responseText)); } catch (e) { reject(new Error('bad answer')); }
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

    // A stream through the cache failed: play straight from the provider for the next minute. The
    // cache is told to let go of the provider first, in case it is still downloading.
    failed: function () {
      okUntil = 0;
      if (Date.now() >= downUntil) get('/stop', 1000).catch(function () {});
      holding = false;
      downUntil = Date.now() + 60000;
    },

    /* Frees the account's connection to the provider, which the cache holds while it downloads.
       Called before a live channel starts and when leaving the player. Resolves either way, after
       at most a second. */
    stop: function () {
      if (!base() || !holding || Date.now() < downUntil) return Promise.resolve();
      holding = false;
      return get('/stop', 1000).catch(function () { downUntil = Date.now() + 60000; });
    }
  };
})();
