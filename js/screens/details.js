/* Title page for a movie or series: the picture top right, the name, plot and buttons on the left,
   and for a series a list of episodes with their descriptions, one season at a time. */

Nova.router.register('details', function (params) {
  var item = params.item, isSeries = item.type === 'series';
  var el = Nova.el('div', 'screen details' + (isSeries ? ' is-series' : ''));
  el.innerHTML = '<div class="det-bg"></div><div class="det-shade"></div>' +
    '<div class="det-info"><h1 class="bb-title">' + Nova.esc(item.name) + '</h1><div class="bb-meta"></div>' +
    '<p class="det-plot">' + Nova.ui.spinner() + '</p><p class="det-credits"></p>' +
    '<div class="det-btns"></div></div>' +
    (isSeries ? '<div class="det-epsec"><div class="det-eps-head"><h2>Episodes</h2><div class="det-season"></div></div>' +
      '<div class="det-elist"><div class="det-elist-inner"></div></div></div>' : '');
  el.querySelector('.bb-title').classList.toggle('long', item.name.length > 28);
  var art = new Nova.Backdrop(el.querySelector('.det-bg'));
  Nova.Billboard.art(art, item, Nova.api.infoNow(item));

  // Zones: 'btn', 'rate', 'season' (the season picker) and 'eps' (the episode list).
  var info = null, zone = 'btn', btnIdx = 0, starIdx = 0, seasonIdx = 0, epIdx = 0, buttons = [];
  var EP_H = 148;          // one episode row, in px
  var IMG_AHEAD = 7;       // episode pictures are kept only near the focus, to spare the TV's memory
  var epEls = [], season = null;

  function epProgress(ep) { return Nova.progress.get('ep:' + ep.id); }

  function allEpisodes() {
    var out = [];
    (info.seasons || []).forEach(function (s) { out = out.concat(s.episodes); });
    return out;
  }

  function play(ep, startAt) {
    Nova.router.push('player', { item: item, ep: ep, episodes: ep ? allEpisodes() : null, startAt: startAt || 0 });
  }

  function hasEps() { return isSeries && info && info.seasons && info.seasons.length > 0; }
  function manySeasons() { return hasEps() && info.seasons.length > 1; }

  /* Where the Play button starts (episode and position). The home cache gets a head start there
     while this page is shown (js/homecache.js), so Play starts without waiting on the provider. */
  var playTarget = null;
  function warmUp() {
    if (!playTarget || !Nova.homeCache.enabled() || Nova.router.top() !== screen) return;
    var ep = playTarget.ep;
    Nova.homeCache.warm(Nova.api.streamUrl(item, ep), playTarget.pos, (ep && ep.duration) || (info && info.duration) || 0);
  }

  function renderButtons() {
    buttons = [];
    playTarget = null;
    if (!isSeries) {
      var p = Nova.progress.get('resume:movie:' + item.id);
      playTarget = { ep: null, pos: p && p.pos > 30 ? p.pos : 0 };
      if (p && p.pos > 30) {
        buttons.push({ icon: 'play', label: 'Resume ' + Nova.fmtTime(p.pos), fn: function () { play(null, p.pos); }, progress: p.dur ? p.pos / p.dur : 0 });
        buttons.push({ icon: 'restart', label: 'Start over', fn: function () { play(null, 0); } });
      } else buttons.push({ icon: 'play', label: 'Play', fn: function () { play(null, 0); } });
    } else if (hasEps()) {
      var r = Nova.progress.get('resume:series:' + item.id), target = null, pos = 0;
      if (r && r.ep) {
        allEpisodes().forEach(function (e) { if (e.id === r.ep.id) target = e; });
        pos = r.pos || 0;
      }
      playTarget = target ? { ep: target, pos: pos > 30 ? pos : 0 } : { ep: info.seasons[0].episodes[0], pos: 0 };
      if (target) {
        buttons.push({ icon: 'play', label: (pos > 30 ? 'Resume ' : 'Play ') + 'S' + target.season + ' · E' + target.num, fn: function () { play(target, pos > 30 ? pos : 0); }, progress: r.dur ? pos / r.dur : 0 });
      } else {
        var first = info.seasons[0].episodes[0];
        buttons.push({ icon: 'play', label: 'Play S' + first.season + ' · E' + first.num, fn: function () { play(first, 0); } });
      }
    }
    var fav = Nova.favs.has(item);
    buttons.push({ icon: fav ? 'check' : 'plus', label: fav ? 'In My List' : 'My List', round: true, fn: function () {
      Nova.ui.toast(Nova.favs.toggle(item) ? 'Added to My List' : 'Removed from My List');
      renderButtons();
    } });
    var box = el.querySelector('.det-btns');
    box.innerHTML = buttons.map(function (b, i) {
      return '<div class="btn' + (i === 0 && !b.round ? ' primary' : '') + (b.round ? ' square' : '') + '" data-i="' + i + '"' + (b.round ? ' title="' + Nova.esc(b.label) + '"' : '') + '>' +
        Nova.icon(b.icon) + (b.round ? '' : '<span>' + Nova.esc(b.label) + '</span>') +
        (b.progress ? '<i class="btn-prog"><b style="width:' + Math.round(b.progress * 100) + '%"></b></i>' : '') + '</div>';
    }).join('') + '<div class="det-rate"><span class="rate-label"></span>' +
      [1, 2, 3, 4, 5].map(function (n) { return '<i class="rate-star" data-s="' + n + '"></i>'; }).join('') + '</div>';
    btnIdx = Math.min(btnIdx, buttons.length - 1);
    mark();
    warmUp();
  }

  /* ---------- Episodes ---------- */

  function epRow(ep, i) {
    var p = epProgress(ep), pct = p ? (p.done ? 1 : p.dur ? p.pos / p.dur : 0) : 0;
    var left = p && !p.done && p.dur && p.pos > 30 ? Nova.fmtDuration(p.dur - p.pos) + ' left' : ep.duration ? Nova.fmtDuration(ep.duration) : '';
    var row = Nova.el('div', 'ep',
      '<div class="ep-num">' + ep.num + '</div>' +
      '<div class="ep-thumb"><div class="ep-ph"></div>' + (pct ? '<i class="ep-prog"><b style="width:' + Math.round(pct * 100) + '%"></b></i>' : '') + '</div>' +
      '<div class="ep-text"><div class="ep-line"><b>' + Nova.esc(Nova.epTitle(item, ep)) + '</b><span>' + Nova.esc(left) + '</span></div>' +
      '<p>' + Nova.esc(ep.plot || '') + '</p></div>');
    row.style.top = i * EP_H + 'px';
    row._i = i;
    return row;
  }

  function renderSeason() {
    season = info.seasons[seasonIdx];
    var pick = el.querySelector('.det-season');
    pick.innerHTML = manySeasons() ? '<span>' + Nova.esc(season.name) + '</span>' + Nova.icon('chevD') : '';
    pick.style.display = manySeasons() ? '' : 'none';
    var inner = el.querySelector('.det-elist-inner');
    inner.innerHTML = '';
    epEls = season.episodes.map(function (ep, i) { var r = epRow(ep, i); inner.appendChild(r); return r; });
    epIdx = Math.min(epIdx, season.episodes.length - 1);
    renderEps();
  }

  function renderEps() {
    if (!season) return;
    var lo = epIdx - 2, hi = epIdx + IMG_AHEAD;
    epEls.forEach(function (r, i) {
      r.classList.toggle('focused', zone === 'eps' && i === epIdx);
      var box = r.querySelector('.ep-thumb'), img = box.querySelector('img');
      if (i >= lo && i <= hi) {
        if (!img) {
          var ep = season.episodes[i];
          img = Nova.ui.img(ep.img || (info && info.backdrop) || item.backdrop || item.img, 'ep-img');
          if (img) box.insertBefore(img, box.firstChild.nextSibling);
        }
      } else if (img) box.removeChild(img);
    });
    // The focused row sits second from the top, so the one before it stays in view.
    var max = Math.max(0, epEls.length * EP_H - (zone === 'eps' ? 830 : 400));
    var y = Math.min(max, Math.max(0, (epIdx - 1) * EP_H));
    el.querySelector('.det-elist-inner').style.transform = 'translate3d(0,' + (-y) + 'px,0)';
  }

  function pickSeason() {
    Nova.ui.panel({
      title: 'Seasons',
      items: info.seasons.map(function (s, i) { return { label: s.name, sub: s.episodes.length + (s.episodes.length === 1 ? ' episode' : ' episodes'), checked: i === seasonIdx }; }),
      onSelect: function (i) {
        if (i !== seasonIdx) { seasonIdx = i; epIdx = 0; renderSeason(); }
        zone = 'eps';
        mark();
      }
    });
  }

  function playEp(i) {
    var ep = season.episodes[i], p = epProgress(ep);
    play(ep, p && !p.done && p.pos > 30 ? p.pos : 0);
  }

  // Stars after the buttons. While focused they preview the rating OK would give.
  function renderRating() {
    var box = el.querySelector('.det-rate'), stars = Nova.ratings.get(item), on = zone === 'rate';
    var shown = on ? starIdx + 1 : stars;
    box.classList.toggle('focused', on);
    box.querySelector('.rate-label').textContent = shown ? Nova.ratings.LABELS[shown] : 'Rate this';
    Array.prototype.forEach.call(box.querySelectorAll('.rate-star'), function (s, i) {
      s.innerHTML = Nova.icon(i < shown ? 'starFill' : 'star');
      s.classList.toggle('on', i < shown);
      s.classList.toggle('cur', on && i === starIdx);
    });
  }

  function rate(n) {
    var was = Nova.ratings.get(item);
    if (n === was) n = 0;
    Nova.ratings.set(item, n);
    Nova.ui.toast(!n ? 'Rating removed' : n >= 4 ? Nova.ratings.LABELS[n] + ': you’ll see more like this'
      : n <= 2 ? Nova.ratings.LABELS[n] + ': you’ll see fewer like this' : 'Rated: ' + Nova.ratings.LABELS[n]);
    renderRating();
  }

  function mark() {
    Array.prototype.forEach.call(el.querySelectorAll('.det-btns .btn'), function (b, i) { b.classList.toggle('focused', zone === 'btn' && i === btnIdx); });
    renderRating();
    if (isSeries) {
      el.querySelector('.det-season').classList.toggle('focused', zone === 'season');
      // In the episode list the info moves out of the way and the list grows to fill the screen.
      el.classList.toggle('eps-focus', zone === 'season' || zone === 'eps');
      renderEps();
    }
  }

  // Down from the buttons: the season picker when there are several seasons, else the episodes.
  function downFromTop() {
    if (!hasEps()) return;
    zone = manySeasons() ? 'season' : 'eps';
    mark();
  }

  Nova.onClick(el, '.det-btns .btn', function (b) { zone = 'btn'; btnIdx = +b.getAttribute('data-i'); mark(); buttons[btnIdx].fn(); });
  Nova.onClick(el, '.det-rate .rate-star', function (s) { zone = 'rate'; starIdx = +s.getAttribute('data-s') - 1; mark(); rate(starIdx + 1); });
  if (isSeries) {
    Nova.onClick(el, '.det-season', function () { zone = 'season'; mark(); pickSeason(); });
    Nova.onClick(el, '.ep', function (r) { zone = 'eps'; epIdx = r._i; mark(); playEp(epIdx); });
    Nova.onWheel(el.querySelector('.det-elist'), function (dir) {
      if (!season || (dir !== 'up' && dir !== 'down')) return;
      zone = 'eps';
      epIdx = Nova.clamp(epIdx + (dir === 'up' ? -1 : 1), 0, epEls.length - 1);
      mark();
    });
  }

  renderButtons();
  Nova.api.info(item).then(function (i) {
    info = i;
    el.querySelector('.bb-meta').innerHTML = Nova.Billboard.meta(item, info);
    el.querySelector('.det-plot').textContent = info.plot || item.plot || '';
    var credits = [];
    if (info.cast) credits.push('<b>Cast:</b> ' + Nova.esc(String(info.cast).split(',').slice(0, 4).join(', ')));
    if (info.director) credits.push('<b>Director:</b> ' + Nova.esc(info.director));
    el.querySelector('.det-credits').innerHTML = credits.join('<br>');
    Nova.Billboard.art(art, item, info);
    if (isSeries) {
      if (!info.seasons.length) { el.querySelector('.det-plot').textContent = 'No episodes are available for this series yet.'; }
      else {
        // Open on the season and episode you are up to.
        var r = Nova.progress.get('resume:series:' + item.id);
        if (r && r.ep) info.seasons.forEach(function (s, si) {
          if (s.num !== r.ep.season) return;
          seasonIdx = si;
          s.episodes.forEach(function (e, ei) { if (e.id === r.ep.id) epIdx = ei; });
        });
        renderSeason();
      }
    }
    renderButtons();
  }, function (e) {
    Nova.Billboard.art(art, item, {});
    el.querySelector('.det-plot').textContent = 'Could not load details: ' + e.message;
  });

  var screen = {
    el: el,
    show: function (fresh) {
      if (fresh) return warmUp();
      // Returning from the player: progress has changed.
      renderButtons();
      if (hasEps()) renderSeason();
    },
    hide: function () { Nova.homeCache.cancelWarm(); },
    destroy: function () { Nova.homeCache.cancelWarm(); },
    onKey: function (act, e) {
      if (act === 'back') {
        if (zone === 'eps' || zone === 'season') { zone = 'btn'; mark(); return; }
        Nova.router.back();
        return;
      }
      if (act === 'yellow') { buttons[buttons.length - 1].fn(); return; }
      // Number keys rate directly: 1 to 5 stars, 0 removes the rating.
      if (act === 'digit' && e.digit <= 5) { rate(e.digit); return; }
      if (zone === 'btn') {
        if (act === 'left' && btnIdx > 0) btnIdx--;
        else if (act === 'right' && btnIdx < buttons.length - 1) btnIdx++;
        else if (act === 'right') { zone = 'rate'; starIdx = Math.max(0, Nova.ratings.get(item) - 1); }
        else if (act === 'down') return downFromTop();
        else if (act === 'ok' || act === 'play' || act === 'playpause') buttons[btnIdx].fn();
        mark();
      } else if (zone === 'rate') {
        if (act === 'left' && starIdx > 0) starIdx--;
        else if (act === 'left') zone = 'btn';
        else if (act === 'right') starIdx = Math.min(4, starIdx + 1);
        else if (act === 'down') return downFromTop();
        else if (act === 'ok') { rate(starIdx + 1); return; }
        mark();
      } else if (zone === 'season') {
        if (act === 'up') zone = 'btn';
        else if (act === 'down') zone = 'eps';
        else if (act === 'ok') return pickSeason();
        mark();
      } else if (zone === 'eps') {
        if (act === 'up' && epIdx > 0) epIdx--;
        else if (act === 'up') zone = manySeasons() ? 'season' : 'btn';
        else if (act === 'down') epIdx = Math.min(epEls.length - 1, epIdx + 1);
        else if (act === 'chup') epIdx = Math.max(0, epIdx - 5);
        else if (act === 'chdown') epIdx = Math.min(epEls.length - 1, epIdx + 5);
        else if (act === 'ok' || act === 'play' || act === 'playpause') return playEp(epIdx);
        mark();
      }
    }
  };
  return screen;
});
