Nova.router.register('settings', function () {
  var el = Nova.el('div', 'screen settings');
  var idx = 0;

  function cycle(key, values, def) {
    return function () {
      var cur = Nova.prefs.get(key, def), i = 0;
      values.forEach(function (v, j) { if (v[0] === cur) i = j; });
      Nova.prefs.set(key, values[(i + 1) % values.length][0]);
    };
  }
  function label(key, values, def) {
    var cur = Nova.prefs.get(key, def), out = values[0][1];
    values.forEach(function (v) { if (v[0] === cur) out = v[1]; });
    return out;
  }

  var LIVE_FMT = [['auto', 'Automatic'], ['ts', 'MPEG-TS'], ['m3u8', 'HLS']];
  var SUB_SIZE = [['m', 'Medium'], ['l', 'Large'], ['xl', 'Extra large'], ['s', 'Small']];
  var ON_OFF = [[true, 'On'], [false, 'Off']];
  var IDLE = [[3, 'After 3 minutes'], [5, 'After 5 minutes'], [10, 'After 10 minutes'], [0, 'Off'], [1, 'After 1 minute']];

  function items() {
    var a = Nova.api.account, info = a.info || {};
    var who = a.type === 'demo' ? 'Demo library' : a.type === 'xtream' ? a.user + ' @ ' + a.server.replace(/^https?:\/\//, '') : 'M3U playlist';
    var exp = info.expires ? 'Expires ' + new Date(info.expires).toLocaleDateString() : '';
    var scan = Nova.regions.scanState();
    var sorting = scan.waiting ? 'Provider is busy; sorting Asian movies by country resumes shortly'
      : scan.running ? 'Sorting Asian movies by country: ' + scan.done + ' of ' + scan.total : '';
    return [
      { icon: 'user', label: 'Account', value: who, sub: exp },
      { icon: 'refresh', label: 'Refresh library', value: 'Fetch the latest channels, movies and series', sub: sorting, fn: function () {
        Nova.ui.toast('Refreshing library…');
        Nova.api.refresh().then(function (ok) { if (ok) Nova.ui.toast('Library is up to date'); });
      } },
      { icon: 'live', label: 'Live stream format', value: label('liveFormat', LIVE_FMT, 'auto'), sub: 'Try HLS if channels fail to start', fn: cycle('liveFormat', LIVE_FMT, 'auto') },
      { icon: 'home', label: 'Home cache', value: Nova.homeCache.address() || 'Off',
        sub: 'Near-instant seeking through a computer at home', fn: homeCache },
      { icon: 'subtitles', label: 'Subtitle size', value: label('subSize', SUB_SIZE, 'm'), fn: function () { cycle('subSize', SUB_SIZE, 'm')(); Nova.applySubSize(); } },
      { icon: 'movie', label: 'Background art', value: Nova.artwork.enabled() ? 'TMDB' : 'Off',
        sub: 'Wide pictures from TMDB for titles your provider has none for', fn: artworkKey },
      { icon: 'series', label: 'Idle screen', value: label('idleMin', IDLE, 3), sub: 'A slideshow of suggested titles when the remote is left alone', fn: cycle('idleMin', IDLE, 3) },
      { icon: 'next', label: 'Auto-play next episode', value: label('autoNext', ON_OFF, true), fn: cycle('autoNext', ON_OFF, true) },
      { icon: 'trash', label: 'Clear watch history', value: 'Empties Continue Watching', fn: function () {
        Nova.ui.dialog({ title: 'Clear watch history?', text: 'Continue Watching, resume points and the history behind your suggestions will be removed. Your ratings stay.', buttons: [
          { label: 'Clear', fn: function () { Nova.progress.clear(); Nova.history.clear(); Nova.ui.toast('Watch history cleared'); } }, { label: 'Cancel' }] });
      } },
      { icon: 'star', label: 'Clear ratings', value: Nova.ratings.count() + ' rated', sub: 'Your star ratings shape Top Picks', fn: function () {
        if (!Nova.ratings.count()) return Nova.ui.toast('You haven’t rated anything yet');
        Nova.ui.dialog({ title: 'Clear all ratings?', text: 'Suggestions will be based on what you watch only.', buttons: [
          { label: 'Clear', fn: function () { Nova.ratings.clear(); Nova.ui.toast('Ratings cleared'); } }, { label: 'Cancel' }] });
      } },
      { icon: 'logout', label: 'Sign out', value: 'Remove this account from the TV', fn: function () {
        Nova.ui.dialog({ title: 'Sign out?', text: 'Your favourites and watch history stay on this TV.', buttons: [
          { label: 'Sign out', fn: function () { Nova.api.logout().then(function () { Nova.router.root('login'); }); } }, { label: 'Cancel' }] });
      } }
    ];
  }

  function homeCache() {
    Nova.ui.prompt({
      title: 'Home cache',
      text: 'Movies and episodes play through the Nova cache on a computer at home, which downloads ahead so skipping is near-instant. Type that computer’s address, like 192.168.1.50. Live TV always plays straight from your provider.',
      label: 'Address', value: Nova.homeCache.address(), placeholder: '192.168.1.50',
      buttons: [
        { label: 'Save', fn: function (a) {
          if (!a) return;
          Nova.ui.toast('Looking for the cache…');
          Nova.homeCache.setAddress(a).then(function (ok) {
            Nova.ui.toast(ok ? 'Home cache is on' : 'No cache answered at ' + a + '. Check that the computer is on and the address is right.', ok ? 2500 : 6000);
            render();
          });
        } },
        { label: 'Turn off', fn: function () { Nova.homeCache.setAddress(''); Nova.ui.toast('Home cache is off'); render(); } },
        { label: 'Cancel' }
      ]
    });
  }

  function artworkKey() {
    Nova.ui.prompt({
      title: 'Background art from TMDB',
      text: 'Create a free account at themoviedb.org, then copy the API key from Settings → API there. Either the short API key or the long Read Access Token works.',
      label: 'TMDB API key', value: Nova.prefs.get('tmdbKey', ''), placeholder: 'Paste or type your key',
      buttons: [
        { label: 'Save', fn: function (k) {
          if (!k) return;
          Nova.ui.toast('Checking the key with TMDB…');
          Nova.artwork.setKey(k).then(function (ok) {
            Nova.ui.toast(ok ? 'Background art is on' : 'TMDB didn’t accept that key. Check it and try again.', ok ? 2500 : 5000);
            render();
          });
        } },
        { label: 'Turn off', fn: function () { Nova.artwork.setKey(''); Nova.ui.toast('Background art is off'); render(); } },
        { label: 'Cancel' }
      ]
    });
  }

  var list = items();
  function render() {
    list = items();
    el.innerHTML = '<h1 class="page-title">Settings</h1><div class="set-list">' + list.map(function (it, i) {
      return '<div class="set-item' + (i === idx ? ' focused' : '') + '">' + Nova.icon(it.icon) +
        '<div class="set-text"><b>' + Nova.esc(it.label) + '</b>' + (it.sub ? '<small>' + Nova.esc(it.sub) + '</small>' : '') + '</div>' +
        '<span class="set-val">' + Nova.esc(it.value) + '</span></div>';
    }).join('') + '</div><p class="set-foot">Nova Player 1.0 · ' + (Nova.hasAVPlay() ? 'Samsung AVPlay engine' : 'Browser engine') +
      (Nova.artwork.enabled() ? '<br>This product uses the TMDB API but is not endorsed or certified by TMDB.' : '') + '</p>';
  }
  render();
  Nova.onClick(el, '.set-item', function (s) {
    Nova.menu.blur();
    idx = Array.prototype.indexOf.call(el.querySelectorAll('.set-item'), s);
    if (list[idx].fn) list[idx].fn();
    render();
  });

  return {
    el: el,
    menu: true,
    menuName: 'settings',
    focusIn: render,
    onKey: function (act) {
      if (act === 'up' && idx === 0) { el.querySelector('.set-item.focused').classList.remove('focused'); Nova.menu.focus(); return; }
      if (act === 'up') idx = Math.max(0, idx - 1);
      else if (act === 'down') idx = Math.min(list.length - 1, idx + 1);
      else if (act === 'ok' && list[idx].fn) list[idx].fn();
      else if (act === 'back') { el.querySelector('.set-item.focused').classList.remove('focused'); Nova.menu.focus(); return; }
      render();
    }
  };
});
