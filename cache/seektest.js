#!/usr/bin/env node
/* Seek test against your real provider, through the running home cache. It plays a movie the way
   the TV does and times short and long seeks, forward and back, then prints a summary.

   Your login is read from ~/.config/nova/provider.json, a file only you can read:
     {"server": "http://provider.example:8080", "user": "…", "pass": "…"}
   It is only sent to your provider (and to the cache on this computer). Nothing printed contains
   it. Don't watch anything on the account while the test runs: it uses the account's connection.

   Usage: node seektest.js [movie id]   (without an id, it picks a recent movie)
   BURST=3 node seektest.js also tries quick presses: each seek is preceded by 3 dropped ones.
   Needs ffprobe (sudo apt install -y ffmpeg). */

'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { execFile } = require('child_process');

const CACHE = 'http://127.0.0.1:' + (Number(process.env.PORT) || 8090);
const CRED = path.join(os.homedir(), '.config', 'nova', 'provider.json');
const PLAN = (process.env.PLAN || '+10,-10,+30,-30,-60,+300,-120,+10,-10,-10,+600,-900,+60,-5').split(',').map(Number);

function die(msg) { console.error(msg); process.exit(1); }

let acc;
try {
  const st = fs.statSync(CRED);
  if (st.mode & 0o077) die('Only you should be able to read ' + CRED + '. Run: chmod 600 ' + CRED);
  acc = JSON.parse(fs.readFileSync(CRED, 'utf8'));
} catch (e) {
  die('Put your provider login in ' + CRED + ' first, as {"server": "…", "user": "…", "pass": "…"} (see the top of this file).');
}
const server = String(acc.server || '').replace(/\/+$/, '');
if (!/^https?:\/\//.test(server) || !acc.user || !acc.pass) die('The login file needs "server" (starting with http), "user" and "pass".');
const secret = [acc.user, acc.pass, encodeURIComponent(acc.user), encodeURIComponent(acc.pass)];
const hide = (s) => secret.reduce((t, x) => (x ? t.split(x).join('***') : t), String(s));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function getJson(url, ms) {
  return fetch(url, { signal: AbortSignal.timeout(ms || 30000), headers: { 'User-Agent': 'Mozilla/5.0 (SMART-TV; Linux; Tizen 6.0) NovaPlayer/1.0' } })
    .then((r) => { if (!r.ok) throw new Error('answer ' + r.status); return r.json(); });
}
function probe(args, ms) {
  return new Promise((r) => execFile('ffprobe', ['-v', 'error'].concat(args), { timeout: ms || 30000 }, (err, out) => r(err ? null : String(out).trim())));
}

(async () => {
  try { if (!(await getJson(CACHE + '/health', 3000)).ok) throw 0; } catch (e) { die('The cache is not running at ' + CACHE + '.'); }
  if (!(await probe(['-version']))) die('ffprobe is missing. Run: sudo apt install -y ffmpeg');

  const api = server + '/player_api.php?username=' + encodeURIComponent(acc.user) + '&password=' + encodeURIComponent(acc.pass);
  let id = process.argv[2], ext = 'mkv', name = '';
  try {
    if (!id) {
      const list = await getJson(api + '&action=get_vod_streams', 120000);
      list.sort((a, b) => (+b.added || 0) - (+a.added || 0));
      const pick = list.find((m) => /mkv|mp4/.test(m.container_extension || '')) || list[0];
      if (!pick) die('The provider listed no movies.');
      id = pick.stream_id; ext = pick.container_extension || 'mp4'; name = pick.name || '';
    } else {
      const info = await getJson(api + '&action=get_vod_info&vod_id=' + encodeURIComponent(id));
      ext = (info.movie_data && info.movie_data.container_extension) || 'mp4';
      name = (info.info && info.info.name) || (info.movie_data && info.movie_data.name) || '';
    }
  } catch (e) { die(hide('Could not read the movie list from the provider: ' + e.message)); }
  const src = server + '/movie/' + encodeURIComponent(acc.user) + '/' + encodeURIComponent(acc.pass) + '/' + id + '.' + ext;
  const link = CACHE + '/v/play.' + ext + '?u=' + encodeURIComponent(src);
  console.log('Movie ' + id + (name ? ' (' + name + ')' : '') + ', ' + ext);

  const dur = Number(await probe(['-show_entries', 'format=duration', '-of', 'csv=p=0', link], 60000)) || 0;
  if (!dur) die('Could not read the movie through the cache. See: journalctl -u nova-cache -n 30');
  console.log('Length ' + Math.round(dur / 60) + ' min');

  // The player's connection: reads ahead at most ~30 s of video, like the TV's buffer.
  let conn = null, rate = 0;
  function play(byte) {
    if (conn) conn.destroy();
    return new Promise((resolve) => {
      const t0 = Date.now(); let got = 0, done = false;
      const finish = (v) => { if (!done) { done = true; resolve(v); } };
      const req = conn = http.get(link, { headers: { Range: 'bytes=' + byte + '-' } }, (res) => {
        rate = rate || Number((res.headers['content-range'] || '').split('/')[1]) / dur || 5e5;
        res.on('data', (c) => {
          got += c.length;
          if (got >= rate * 4) finish(Date.now() - t0);
          if (got > rate * 30) { res.pause(); setTimeout(() => res.resume(), 1000); }
        });
        res.on('error', () => finish(-1));
        res.on('end', () => finish(-1));
      });
      req.on('error', () => finish(-1));
      setTimeout(() => finish(-1), 60000);
    });
  }
  const keyByte = async (t) => Number(String(await probe(['-read_intervals', t.toFixed(1) + '%+#1', '-select_streams', 'v:0',
    '-show_entries', 'packet=pos', '-of', 'csv=p=0', link], 30000) || '').split(/\s+/)[0]);
  // BURST=n: before each seek, n other spots are asked for and dropped after 0.3 s each, the way
  // the TV drops a spot still being fetched when another press comes in.
  const BURST = Number(process.env.BURST) || 0;
  async function seek(t) {
    const t0 = Date.now();
    for (let i = BURST; i > 0; i--) {
      const s = Math.max(0, Math.min(dur - 30, t + i * 30 * (i % 2 ? 1 : -1)));
      await fetch(CACHE + '/prefetch?u=' + encodeURIComponent(src) + '&t=' + Math.floor(s) + '&d=' + Math.floor(dur) + '&wait=12000',
        { signal: AbortSignal.timeout(300) }).catch(() => {});
    }
    let ready = false, tries = 0;
    while (!ready && tries++ < 3) {
      try { ready = (await getJson(CACHE + '/prefetch?u=' + encodeURIComponent(src) + '&t=' + Math.floor(t) + '&d=' + Math.floor(dur) + '&wait=12000', 20000)).ready; } catch (e) {}
    }
    const prefetch = Date.now() - t0;
    if (!ready) return { prefetch, player: null };
    return { prefetch, player: await play(await keyByte(t)) };
  }

  let pos = Math.min(dur * 0.1, 600);
  const first = await seek(pos);
  console.log('Start at ' + Math.round(pos) + ' s: ' + (first.player == null ? 'not ready' : first.prefetch + first.player + ' ms'));
  await sleep(20000);
  pos += 20;
  const rows = [];
  for (const d of PLAN) {
    pos = Math.max(0, Math.min(dur - 30, pos + d));
    const r = await seek(pos);
    const total = r.prefetch + (r.player || 0);
    const verdict = r.player == null ? 'not ready: the app would show an error and reconnect'
      : r.player < 0 ? 'FAILED: the player got no data (on the TV this freezes the app)'
      : r.player > 1500 ? 'SLOW after prefetch: the TV would freeze for ' + (r.player / 1000).toFixed(1) + ' s'
      : 'ok';
    rows.push({ d, total, verdict });
    console.log((d > 0 ? '+' : '') + d + ' s to ' + Math.floor(pos / 60) + ':' + String(Math.floor(pos % 60)).padStart(2, '0') +
      ': ' + (total / 1000).toFixed(1) + ' s (getting ready ' + (r.prefetch / 1000).toFixed(1) + ' s, player ' + (r.player == null ? '-' : (r.player / 1000).toFixed(1) + ' s') + ') ' + verdict);
    await sleep(4000);
    pos += 4;
  }
  if (conn) conn.destroy();
  await fetch(CACHE + '/stop').catch(() => {});
  const ok = rows.filter((r) => r.verdict === 'ok');
  const t = ok.map((r) => r.total).sort((a, b) => a - b);
  console.log('\n' + ok.length + ' of ' + rows.length + ' seeks ok. Median ' + ((t[Math.floor(t.length / 2)] || 0) / 1000).toFixed(1) + ' s, slowest ' + ((t[t.length - 1] || 0) / 1000).toFixed(1) + ' s.');
  process.exit(rows.some((r) => /FAILED|SLOW/.test(r.verdict)) ? 2 : 0);
})().catch((e) => die(hide('Test stopped: ' + e.message)));
