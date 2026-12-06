#!/usr/bin/env node
/* Saves a copy of your provider library for the browser TV emulator: categories, titles,
   years, ratings, plots, episode lists, and small copies of posters and channel logos.

   It never saves your server address, username, password or any stream link, so the file is
   safe to keep or share. Nothing is sent anywhere: the file is written next to where you run it.

   Usage (Node.js 18 or newer):
     node tools/library-snapshot.js                 asks for your login
     node tools/library-snapshot.js out.json        same, writing to out.json
   You can paste either your M3U link (http://server/get.php?username=…&password=…) or the
   server, username and password one by one.

   With ffmpeg installed, posters are shrunk to 200 px wide and a few big backgrounds are kept
   at 960 px, which fits far more titles in the file. Without it, only posters that are already
   small are kept. */

const fs = require('fs');
const path = require('path');
const readline = require('readline');
const { spawn, execFileSync } = require('child_process');

const OUT = path.resolve(process.argv[2] || 'nova-library.json');
const IMG_BUDGET = 28 * 1024 * 1024;        // total bytes of pictures in the file
const POSTERS_PER_CAT = 24;                  // a row's first screens
const INFO_MOVIES = 250, INFO_SERIES = 120;  // titles whose details page gets plot, cast and episodes
const BACKDROPS = 80;
const GAP_MS = 250;                          // between detail requests, to stay polite to the provider

// One reader for all questions. Lines typed (or pasted) ahead are kept for the next question.
let rl = null, muted = false;
const lines = [], waiting = [];
function ask(q, hidden) {
  if (!rl) {
    rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: !!process.stdin.isTTY });
    const write = rl._writeToOutput;
    // The password shows as stars while typed.
    rl._writeToOutput = function (s) { if (muted && !/[\r\n]/.test(s)) rl.output.write(s ? '*' : ''); else write.call(rl, s); };
    rl.on('line', (l) => { muted = false; if (waiting.length) waiting.shift()(l.trim()); else lines.push(l.trim()); });
    rl.on('close', () => { while (waiting.length) waiting.shift()(''); });
  }
  process.stdout.write(q);
  if (lines.length) { process.stdout.write(hidden ? '\n' : lines[0] + '\n'); return Promise.resolve(lines.shift()); }
  muted = !!hidden;
  return new Promise((resolve) => waiting.push(resolve));
}

async function login() {
  const first = await ask('M3U link, or server address: ');
  const m = /^(https?:\/\/[^/]+)\/get\.php\?(.*)$/i.exec(first);
  if (m) {
    const q = new URLSearchParams(m[2]);
    return { server: m[1], user: q.get('username'), pass: q.get('password') };
  }
  const server = (/^https?:\/\//i.test(first) ? first : 'http://' + first).replace(/\/+$/, '');
  const user = await ask('Username: ');
  const pass = await ask('Password: ', true);
  return { server, user, pass };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const num = (v) => { const n = parseFloat(v); return isNaN(n) ? 0 : n; };
const yearOf = (s) => { const m = /\b(19[2-9]\d|20[0-4]\d)\b/.exec(s || ''); return m ? m[1] : ''; };

async function getJson(url, timeout) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeout || 90000);
  try {
    const r = await fetch(url, { signal: ctl.signal, headers: { 'User-Agent': 'Mozilla/5.0 (SMART-TV; Linux; Tizen 6.0)' } });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return await r.json();
  } finally { clearTimeout(t); }
}

let hasFfmpeg = false;
try { execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' }); hasFfmpeg = true; } catch (e) {}

// Shrinks a picture with ffmpeg (JPEG out), or returns null.
function shrink(buf, width) {
  return new Promise((resolve) => {
    const p = spawn('ffmpeg', ['-v', 'error', '-i', 'pipe:0', '-vf', `scale='min(${width},iw)':-2`, '-q:v', '7', '-f', 'mjpeg', 'pipe:1']);
    const out = [];
    p.stdout.on('data', (d) => out.push(d));
    p.on('error', () => resolve(null));
    p.on('close', (code) => resolve(code === 0 && out.length ? Buffer.concat(out) : null));
    p.stdin.on('error', () => {});
    p.stdin.end(buf);
  });
}

async function picture(url, width, maxRaw) {
  if (!url || !/^https?:\/\//i.test(url)) return null;
  try {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), 15000);
    const r = await fetch(url, { signal: ctl.signal });
    clearTimeout(t);
    if (!r.ok) return null;
    const type = (r.headers.get('content-type') || '').split(';')[0];
    const buf = Buffer.from(await r.arrayBuffer());
    if (hasFfmpeg) {
      const small = await shrink(buf, width);
      if (small) return 'data:image/jpeg;base64,' + small.toString('base64');
    }
    if (buf.length > maxRaw || !/^image\/(jpeg|png|webp|gif)$/.test(type)) return null;
    return 'data:' + type + ';base64,' + buf.toString('base64');
  } catch (e) { return null; }
}

(async () => {
  console.log('Nova library snapshot. Your login is used only on this computer and is not saved.\n');
  const acc = await login();
  if (rl) rl.close();
  if (!acc.user || !acc.pass) { console.log('A username and password are needed.'); process.exit(1); }
  const api = (action, extra) => acc.server + '/player_api.php?username=' + encodeURIComponent(acc.user) +
    '&password=' + encodeURIComponent(acc.pass) + (action ? '&action=' + action : '') + (extra || '');

  const who = await getJson(api(''), 20000).catch((e) => { console.log('Could not reach the provider: ' + e.message); process.exit(1); });
  if (!who || !who.user_info || String(who.user_info.auth) !== '1') { console.log('Wrong username or password.'); process.exit(1); }

  console.log('Fetching the library lists…');
  const r = await Promise.all(['get_live_categories', 'get_live_streams', 'get_vod_categories', 'get_vod_streams', 'get_series_categories', 'get_series']
    .map((a) => getJson(api(a)).catch(() => [])));
  const cats = (list) => (Array.isArray(list) ? list : []).map((c) => ({ id: String(c.category_id), name: String(c.category_name || '') }));
  const arr = (x) => (Array.isArray(x) ? x : []);
  // Only the fields the app shows. Provider picture links are kept here for now and replaced below.
  const lib = {
    live: { cats: cats(r[0]), items: arr(r[1]).map((s) => ({ type: 'live', id: String(s.stream_id), name: s.name || '', img: s.stream_icon || '', cat: String(s.category_id), num: num(s.num), epg: '' })) },
    movie: { cats: cats(r[2]), items: arr(r[3]).map((s) => ({ type: 'movie', id: String(s.stream_id), name: s.name || '', img: s.stream_icon || '', cat: String(s.category_id), added: num(s.added), rating: num(s.rating), year: s.year || yearOf(s.name) })) },
    series: { cats: cats(r[4]), items: arr(r[5]).map((s) => ({
      type: 'series', id: String(s.series_id), name: s.name || '', img: s.cover || '', cat: String(s.category_id),
      added: num(s.last_modified), rating: num(s.rating), plot: s.plot || '', genre: s.genre || '', cast: String(s.cast || '').slice(0, 160),
      backdrop: (s.backdrop_path && s.backdrop_path[0]) || '', year: yearOf(s.releaseDate || s.release_date || s.name) })) }
  };
  console.log(`  ${lib.live.items.length} channels, ${lib.movie.items.length} movies, ${lib.series.items.length} series`);

  // Titles the emulator will show first: newest, then the start of every category.
  const newest = (type, n) => lib[type].items.slice().sort((a, b) => b.added - a.added).slice(0, n);
  const byCat = (type, n) => {
    const seen = {}, out = [];
    lib[type].items.forEach((it) => { seen[it.cat] = (seen[it.cat] || 0) + 1; if (seen[it.cat] <= n) out.push(it); });
    return out;
  };

  // Details pages: plot, cast, backdrop, and episode lists without their links.
  const info = {};
  const infoFor = newest('movie', 60).concat(byCat('movie', 3)).slice(0, INFO_MOVIES);
  const seriesFor = newest('series', 40).concat(byCat('series', 2)).slice(0, INFO_SERIES);
  let n = 0;
  for (const it of infoFor) {
    if (info['movie:' + it.id]) continue;
    const j = await getJson(api('get_vod_info', '&vod_id=' + it.id), 20000).catch(() => null);
    const i = (j && j.info) || {};
    info['movie:' + it.id] = { plot: i.plot || i.description || '', cast: i.cast || i.actors || '', director: i.director || '', genre: i.genre || '',
      year: yearOf(i.releasedate || i.release_date) || it.year, duration: num(i.duration_secs), rating: num(i.rating) || it.rating,
      backdrop: (i.backdrop_path && i.backdrop_path[0]) || '' };
    process.stdout.write(`\r  Movie details ${++n}/${infoFor.length}   `);
    await sleep(GAP_MS);
  }
  n = 0;
  for (const it of seriesFor) {
    if (info['series:' + it.id]) continue;
    const j = await getJson(api('get_series_info', '&series_id=' + it.id), 20000).catch(() => null) || {};
    const si = j.info || {}, eps = j.episodes || {};
    let flat = [];
    if (Array.isArray(eps)) eps.forEach((a) => { flat = flat.concat(Array.isArray(a) ? a : [a]); });
    else for (const k in eps) flat = flat.concat(eps[k] || []);
    const bySeason = {};
    flat.forEach((e) => {
      const s = num(e.season) || 1, ei = e.info || {};
      (bySeason[s] = bySeason[s] || []).push({ id: String(e.id), season: s, num: num(e.episode_num), title: e.title || '', plot: ei.plot || '', img: '', duration: num(ei.duration_secs) });
    });
    const seasons = Object.keys(bySeason).map(Number).sort((a, b) => a - b)
      .map((s) => ({ num: s, name: 'Season ' + s, episodes: bySeason[s].sort((a, b) => a.num - b.num) }));
    info['series:' + it.id] = { plot: si.plot || it.plot || '', cast: si.cast || '', director: si.director || '', genre: si.genre || it.genre || '',
      year: yearOf(si.releaseDate || si.release_date) || it.year, rating: num(si.rating) || it.rating,
      backdrop: (si.backdrop_path && si.backdrop_path[0]) || it.backdrop || '', seasons };
    process.stdout.write(`\r  Series details ${++n}/${seriesFor.length}   `);
    await sleep(GAP_MS);
  }
  console.log('');

  // Pictures, most visible first, until the budget is used. Each is stored once and referenced by key.
  const img = {};
  let bytes = 0, got = 0, skipped = 0;
  const want = [];
  const addPoster = (it) => want.push({ it, field: 'img', width: it.type === 'live' ? 160 : 200, maxRaw: 60000 });
  newest('movie', 60).forEach(addPoster);
  newest('series', 60).forEach(addPoster);
  byCat('movie', POSTERS_PER_CAT).forEach(addPoster);
  byCat('series', POSTERS_PER_CAT).forEach(addPoster);
  lib.live.items.slice(0, 300).forEach(addPoster);
  if (hasFfmpeg) {
    infoFor.slice(0, BACKDROPS / 2).concat(seriesFor.slice(0, BACKDROPS / 2)).forEach((it) => {
      const k = it.type + ':' + it.id;
      if (info[k] && info[k].backdrop) want.push({ info: info[k], field: 'backdrop', width: 960, maxRaw: 0 });
    });
  }
  const byUrl = {};   // the same picture used by several titles is stored once
  for (const w of want) {
    if (bytes > IMG_BUDGET) break;
    const target = w.info || w.it, url = target[w.field];
    if (!url || url.startsWith('#')) continue;
    if (byUrl[url + '|' + w.width]) { target[w.field] = byUrl[url + '|' + w.width]; continue; }
    const key = '#' + (++got);
    const data = await picture(url, w.width, w.maxRaw);
    if (data) byUrl[url + '|' + w.width] = key;
    if (data) { img[key] = data; bytes += data.length; target[w.field] = key; } else skipped++;
    if (got % 25 === 0) process.stdout.write(`\r  Pictures ${got}/${want.length}, ${(bytes / 1048576).toFixed(1)} MB   `);
  }
  console.log(`\r  Pictures kept: ${Object.keys(img).length}${hasFfmpeg ? '' : ' (install ffmpeg to keep many more)'}   `);

  // Drop every remaining outside link: pictures that weren't kept, and anything else.
  const strip = (o) => { for (const k of ['img', 'backdrop']) if (o[k] && !String(o[k]).startsWith('#')) o[k] = ''; };
  ['live', 'movie', 'series'].forEach((t) => lib[t].items.forEach(strip));
  Object.values(info).forEach(strip);

  const snap = { nova: 'library-snapshot', version: 1, made: new Date().toISOString(), lib, info, img };
  const text = JSON.stringify(snap);
  // A last check that no part of the login slipped into the file.
  for (const secret of [acc.pass, acc.server.replace(/^https?:\/\//, '')]) {
    if (secret && secret.length >= 4 && text.includes(secret)) { console.log('Stopped: the login appeared in the data, so nothing was saved.'); process.exit(1); }
  }
  fs.writeFileSync(OUT, text);
  console.log(`\nSaved ${OUT} (${(text.length / 1048576).toFixed(1)} MB).`);
  console.log('Open the Nova TV emulator, choose "My library", and pick this file.');
})();
