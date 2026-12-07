/* Home, Movies, Series and My List: the focused title's picture fills the screen, with its name and
   plot above one row of cards at a time. */

Nova.Billboard = function (root) {
  root.innerHTML = '<div class="bb-bg"></div><div class="bb-shade"></div>' +
    '<div class="bb-info"><div class="bb-kicker"></div><h1 class="bb-title"></h1><div class="bb-meta"></div><p class="bb-plot"></p></div>';
  this.bg = root.querySelector('.bb-bg');
  this.kicker = root.querySelector('.bb-kicker');
  this.title = root.querySelector('.bb-title');
  this.meta = root.querySelector('.bb-meta');
  this.plot = root.querySelector('.bb-plot');
  this.bd = new Nova.Backdrop(this.bg);
  this.item = null;
  this.artTimer = null;
};

// The text follows focus at once; the big picture waits until focus rests this long, so moving
// along a row doesn't decode and cross-fade a full-screen image every few steps.
Nova.Billboard.ART_DELAY = 450;

/* Picks the background art: a real backdrop when there is one (the provider's, or one found on
   TMDB earlier), otherwise the uncropped poster (or channel logo). Movies only get their backdrop
   from the info request, so until it arrives the background stays empty instead of flashing a
   stretched poster. Once info confirms the provider has none, TMDB is asked and its picture
   replaces the poster when it arrives. */
Nova.Billboard.art = function (bd, item, info) {
  var backdrop = (info && info.backdrop) || item.backdrop || Nova.artwork.now(item);
  bd.item = item;
  if (backdrop) bd.show(backdrop, 'wide');
  else if (item.type === 'live') bd.show(item.img, 'logo');
  else if (info || item.type !== 'movie') bd.show(item.img || (info && info.poster), 'poster');
  else bd.clear();
  if (!backdrop && info && item.type !== 'live') {
    Nova.artwork.find(item, info).then(function (url) { if (url && bd.item === item) bd.show(url, 'wide'); });
  }
};

Nova.Billboard.meta = function (item, info) {
  info = info || {};
  var parts = [];
  var year = info.year || item.year, rating = info.rating || item.rating, genre = info.genre || item.genre;
  if (item.type === 'live') parts.push('<span class="pill">LIVE</span>', 'Channel ' + item.num);
  if (year) parts.push(Nova.esc(year));
  if (rating) parts.push('<span class="star">★</span> ' + (Math.round(rating * 10) / 10));
  if (info.duration) parts.push(Nova.fmtDuration(info.duration));
  if (info.seasons) parts.push(info.seasons.length + (info.seasons.length === 1 ? ' Season' : ' Seasons'));
  if (genre) parts.push(Nova.esc(String(genre).split(/[,\/]/).slice(0, 2).join(', ')));
  return parts.join('<i class="dot"></i>');
};

Nova.Billboard.prototype = {
  set: function (item, info, extra) {
    info = info || Nova.api.infoNow(item);
    var kick = { movie: 'Movie', series: 'Series', live: 'Live TV' }[item.type] || '';
    this.kicker.textContent = extra && extra.kicker ? extra.kicker : kick;
    this.title.textContent = item.name;
    this.title.classList.toggle('long', item.name.length > 28);
    this.meta.innerHTML = Nova.Billboard.meta(item, info);
    this.plot.textContent = (extra && extra.plot) || (info && info.plot) || item.plot || '';
    var self = this;
    this.info = info;
    if (item !== this.item) {
      this.item = item;
      clearTimeout(this.artTimer);
      // The first picture on a screen shows straight away.
      var wait = this.bd.key ? Nova.Billboard.ART_DELAY : 0;
      this.artTimer = setTimeout(function () { self.artTimer = null; Nova.Billboard.art(self.bd, self.item, self.info); }, wait);
    } else if (!this.artTimer) {
      // More info arrived for the title already showing (a backdrop, say).
      Nova.Billboard.art(this.bd, item, info);
    }
  },
  destroy: function () { clearTimeout(this.artTimer); }
};

// Builds a "Continue Watching" row from saved progress.
Nova.continueRow = function () {
  var entries = Nova.progress.continueList(), items = [], meta = {};
  entries.forEach(function (p) {
    var it = Nova.api.get(p.type, p.id);
    if (!it) return;
    items.push(it);
    meta[p.type + ':' + p.id] = p;
  });
  return {
    title: 'Continue Watching', shape: 'portrait', items: items,
    opts: function (it) {
      var p = meta[it.type + ':' + it.id];
      return { progress: p.dur ? p.pos / p.dur : 0, badge: p.ep ? 'S' + p.ep.season + ':E' + p.ep.num : null };
    }
  };
};

Nova.openItem = function (item, list) {
  if (item.type === 'live') {
    Nova.router.push('player', { item: item, list: list || [item] });
  } else {
    Nova.router.push('details', { item: item });
  }
};

Nova.router.register('browse', function (params) {
  var section = params.section || 'home';
  var el = Nova.el('div', 'screen browse');
  el.innerHTML = '<div class="billboard"></div><div class="browse-rows"></div><div class="empty"></div>';
  var bb = new Nova.Billboard(el.querySelector('.billboard'));
  var api = Nova.api, lib = api.lib;
  var infoTimer = null;

  function favItems(type) {
    return Nova.favs.list(type).map(function (f) { return api.get(f.type, f.id); }).filter(Boolean);
  }

  function catRows(type, max) {
    return lib[type].cats.slice(0, max || 1000).map(function (c) {
      return { title: Nova.catName(c.name), shape: type === 'live' ? 'landscape' : 'portrait', items: c.items };
    });
  }

  // The categories the viewer watches most (from watch history), for the end of Home.
  // With no history yet, the first movie and series categories stand in.
  function watchedCats(n) {
    var score = {}, hist = Nova.history._load(), k;
    for (k in hist) {
      var it = api.get(hist[k].type, hist[k].id);
      if (it && it.cat && (it.type === 'movie' || it.type === 'series')) score[it.type + ':' + it.cat] = (score[it.type + ':' + it.cat] || 0) + 1;
    }
    var all = [];
    ['movie', 'series'].forEach(function (type) {
      lib[type].cats.forEach(function (c, i) {
        if (c.items.length) all.push({ key: type + ':' + c.id, s: score[type + ':' + c.id] || 0, i: i, row: { title: Nova.catName(c.name), shape: 'portrait', items: c.items } });
      });
    });
    var watched = all.filter(function (c) { return c.s > 0; }).sort(function (a, b) { return b.s - a.s || a.i - b.i; });
    if (!watched.length) watched = all.filter(function (c) { return c.i === 0; });
    return watched.slice(0, n).map(function (c) { return c.row; });
  }

  function liveOpts(it) { return { img: it.img, label: it.num + '  ' + it.name }; }

  function buildRows() {
    lib = api.lib;
    var rows = [];
    if (section === 'home') {
      // Home is for picks, not the catalogue: about nine rows. Every category stays on Movies and Series.
      var because = Nova.recommend.becauseRows(1);
      rows.push(Nova.continueRow());
      rows.push({ title: 'My List', shape: 'portrait', items: favItems('movie').concat(favItems('series')) });
      rows.push({ title: 'Top Picks for You', shape: 'portrait', items: Nova.recommend.picks() });
      if (because[0]) rows.push(because[0]);
      rows.push({ title: 'Recently Added Movies', shape: 'portrait', items: api.recent('movie') });
      rows.push({ title: 'New in Series', shape: 'portrait', items: api.recent('series') });
      rows.push({ title: 'Favourite Channels', shape: 'landscape', items: favItems('live'), opts: liveOpts });
      rows = rows.concat(watchedCats(2));
    } else if (section === 'mylist') {
      rows.push({ title: 'Movies', shape: 'portrait', items: favItems('movie') });
      rows.push({ title: 'Series', shape: 'portrait', items: favItems('series') });
      rows.push({ title: 'Channels', shape: 'landscape', items: favItems('live'), opts: liveOpts });
    } else if (chips && chips.value !== 'all') {
      rows.push({ title: 'Top Picks · ' + Nova.regions.label(chips.value), shape: 'portrait', items: Nova.recommend.picks(section, chips.value) });
      rows = rows.concat(Nova.regions.rows(section, chips.value));
    } else {
      // Movies and Series only suggest their own kind.
      var like = Nova.recommend.becauseRows(2, section);
      rows.push({ title: 'Top Picks for You', shape: 'portrait', items: Nova.recommend.picks(section) });
      if (like[0]) rows.push(like[0]);
      rows.push({ title: 'Recently Added', shape: 'portrait', items: api.recent(section) });
      if (like[1]) rows.push(like[1]);
      rows = rows.concat(catRows(section));
    }
    rows = rows.filter(function (r) { return r.items.length; });
    var empty = el.querySelector('.empty');
    var scanning = chips && /^(korean|japanese|chinese|asian)$/.test(chips.value) && Nova.regions.scanState().running;
    empty.innerHTML = rows.length ? '' : '<h2>Nothing here yet</h2><p>' +
      (section === 'mylist' ? 'Add movies, series and channels to My List from their pages, or press the yellow button on a channel.'
        : scanning ? 'Still sorting Asian movies by country. Titles appear here as they are found.'
        : 'Your provider has no content in this section.') + '</p>';
    return rows;
  }

  // Region/topic filter for Movies and Series.
  var chips = null, chipsFocused = false;
  if (section === 'movie' || section === 'series') {
    el.classList.add('has-chips');
    chips = new Nova.Chips(el, {
      items: Nova.regions.chips(section),
      value: Nova.prefs.get('region.' + section, 'all'),
      onChange: function (id) {
        Nova.prefs.set('region.' + section, id);
        rows.setRows(buildRows());
        showFocused();
      },
      onExit: function (dir) {
        chipsFocused = false;
        chips.blur();
        if (dir === 'up' || dir === 'back') Nova.menu.focus();
        else if (rows.rows.length) rows.focusIn();
        else chipsFocused = true, chips.focus();
      }
    });
    if (section === 'movie') Nova.regions.startScan();
  }

  function focusChips() {
    rows.blur();
    chipsFocused = true;
    chips.focus();
  }

  // Sorting progress for Asian movies is shown in Settings, not over the page.
  function updateChips() {
    if (chips) chips.setItems(Nova.regions.chips(section));
  }
  updateChips();

  function showFocused() {
    var it = rows.current();
    if (!it) return;
    // No kicker here: it would only repeat the row title just below.
    var extra = null;
    bb.set(it, null, extra);
    clearTimeout(infoTimer);
    if (it.type === 'live') {
      infoTimer = setTimeout(function () {
        api.epg(it).then(function (epg) {
          if (rows.current() !== it || !epg.length) return;
          bb.plot.textContent = 'Now: ' + epg[0].title + (epg[1] ? '   ·   Next: ' + epg[1].title : '');
        });
      }, 400);
    } else if (!api.infoNow(it) && (it.type === 'movie' || (it.type === 'series' && (!it.plot || !it.backdrop)))) {
      // Plot and backdrop need a request per title; only fetch once the user settles on it.
      infoTimer = setTimeout(function () {
        api.info(it).then(function (info) { if (rows.current() === it) bb.set(it, info, extra); }, function () {
          // No info at all: fall back to the poster rather than an empty background.
          if (rows.current() === it) bb.set(it, {}, extra);
        });
      }, 300);
    }
  }
  var showFocusedSoon = Nova.debounce(showFocused, 120);

  var rows = new Nova.Rows(el.querySelector('.browse-rows'), {
    rows: buildRows(),
    width: 1720,
    onFocus: showFocusedSoon,
    onSelect: function (item, row) { Nova.openItem(item, row.items); },
    onEdge: function (dir) {
      if (dir === 'up' && chips) focusChips();
      else if (dir === 'up') { rows.blur(); Nova.menu.focus(); }
      return true;
    },
    onPointer: function () { if (chipsFocused) { chipsFocused = false; chips.blur(); } }
  });
  if (rows.rows.length || !chips) rows.focusIn(); else focusChips();
  showFocused();

  function refresh() {
    updateChips();
    rows.setRows(buildRows(), true);
    if (rows.isActive()) rows.focusIn();
    showFocused();
  }
  Nova.bus.on('library', refresh);
  // My List and Home show favourites, which the yellow button changes on this very screen.
  var watchFavs = section === 'mylist' || section === 'home';
  if (watchFavs) Nova.bus.on('favs', refresh);

  // Country lookups for Asian movies arrive in batches; refresh counts, and rows when an Asian filter is showing.
  function onRegions() {
    updateChips();
    if (chips && /^(korean|japanese|chinese|asian)$/.test(chips.value)) {
      rows.setRows(buildRows(), true);
      if (rows.isActive()) rows.focusIn();
    }
  }
  if (chips) Nova.bus.on('regions', onRegions);

  return {
    el: el,
    menu: true,
    menuName: section,
    show: function (fresh) { if (!fresh) refresh(); },
    focusIn: function () { if (chipsFocused) chips.focus(); else rows.focusIn(); },
    destroy: function () {
      Nova.bus.off('library', refresh);
      Nova.bus.off('favs', refresh);
      Nova.bus.off('regions', onRegions);
      clearTimeout(infoTimer);
      showFocusedSoon.cancel();
      bb.destroy();
      if (chips) chips.applySoon.cancel();
    },
    onKey: function (act) {
      if (chipsFocused) { chips.onKey(act); return; }
      // Nothing to move between (an empty My List, say): Left and Up lead out, like Back.
      if (!rows.rows.length) {
        if (act === 'up' && chips) focusChips();
        else if (act === 'up' || act === 'back') { rows.blur(); Nova.menu.focus(); }
        return;
      }
      if (act === 'back') {
        if (rows.row > 0) { rows.row = 0; rows.render(); showFocused(); }
        else { rows.blur(); Nova.menu.focus(); }
        return;
      }
      if (act === 'yellow') {
        var it = rows.current();
        if (it) Nova.ui.toast(Nova.favs.toggle(it) ? 'Added to My List' : 'Removed from My List');
        return;
      }
      rows.onKey(act);
    }
  };
});
