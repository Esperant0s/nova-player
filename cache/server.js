#!/usr/bin/env node
/* Nova home cache: runs on an always-on computer at home and makes seeking in movies and episodes
   near-instant.

   The TV asks for /v/<name>.<ext>?u=<provider link> instead of the provider's link. The cache
   downloads that file from the provider over one connection, ahead of where the TV is watching, and
   keeps it on disk. The TV's requests (including the new request every seek makes) are answered
   from disk, so a jump into a part that has already downloaded only costs a read on the home
   network. A jump past the download moves the download there.

   Most IPTV accounts allow one connection, so only one file downloads at a time, and the download
   stops when the TV calls /stop (it does when leaving the player or opening a live channel) or
   when the TV has asked nothing for a minute.

   No dependencies; needs Node.js 18 or newer.
   Settings (environment variables): PORT (8090), CACHE_DIR (~/nova-cache/data), CACHE_GB (100). */

'use strict';
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');

const PORT = Number(process.env.PORT) || 8090;
const DIR = process.env.CACHE_DIR || path.join(os.homedir(), 'nova-cache', 'data');
const MAX_BYTES = (Number(process.env.CACHE_GB) || 100) * 1e9;
const IDLE_MS = Number(process.env.IDLE_MS) || 60000;  // stop downloading after this long without a TV request
// A provider connection can get stuck at a trickle while a fresh one runs at full speed. Below this
// speed for SLOW_S seconds, the download reconnects (waiting twice as long after each one that
// didn't help, up to 2 minutes).
const SLOW_BPS = (Number(process.env.SLOW_KBPS) || 100) * 1024;
const SLOW_S = Number(process.env.SLOW_S) || 15;
const NEAR_S = 1.5;             // a request the download will reach within this many seconds waits for it instead of moving it
let speed = 1e6;                // the provider's recent download speed in bytes/s (a moving average)
let readerSeq = 0;              // orders requests: a newer one wins the download (milliseconds can tie)
const READ = 1024 * 1024;       // bytes read from disk at a time
const WAIT_MS = 30000;          // a TV request waiting this long for data gives up
const UA = 'Mozilla/5.0 (SMART-TV; Linux; Tizen 6.0) NovaPlayer/1.0';
const VIDEO_EXT = /\.(mp4|m4v|mkv|avi|mov|webm|ts|mpg|mpeg|wmv|flv)$/i;

fs.mkdirSync(DIR, { recursive: true });

const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const mb = (n) => (n / 1048576).toFixed(1) + ' MB';

/* ---------- byte ranges held on disk: sorted, non-overlapping [start, end) pairs ---------- */

function addRange(list, s, e) {
  const out = [];
  let placed = false;
  for (const [a, b] of list) {
    if (b < s) out.push([a, b]);
    else if (a > e) { if (!placed) { out.push([s, e]); placed = true; } out.push([a, b]); }
    else { s = Math.min(s, a); e = Math.max(e, b); }
  }
  if (!placed) out.push([s, e]);
  return out;
}
// End of the held range that contains pos, or pos when pos isn't held.
function heldUntil(list, pos) {
  for (const [a, b] of list) if (a <= pos && pos < b) return b;
  return pos;
}
// Start of the first held range after pos (where a download from pos can stop), or the file end.
function nextHeld(list, pos, size) {
  for (const [a] of list) if (a > pos) return a;
  return size;
}
// Where a download from pos should stop: at the next held range, skipping over small ones (a new
// request costs the provider's answer time, often more than downloading a few MB again).
function pieceEnd(list, pos, size) {
  let end = nextHeld(list, pos, size);
  while (end < size && heldUntil(list, end) - end < 4 * 1024 * 1024) end = nextHeld(list, heldUntil(list, end), size);
  return end;
}
// First byte at or after pos that isn't held, or null.
function firstGap(list, pos, size) {
  let p = pos;
  for (const [a, b] of list) if (a <= p && p < b) p = b;
  return p < size ? p : null;
}

/* ---------- one cached file ---------- */

const entries = new Map();
let active = null;   // the entry allowed to download right now

class Entry {
  constructor(url) {
    this.key = crypto.createHash('sha1').update(url).digest('hex').slice(0, 20);
    this.url = url;
    this.src = url;          // where the provider's redirect last led, so later requests skip the redirect
    this.size = null;
    this.type = 'application/octet-stream';
    this.have = [];
    this.readers = new Set();
    this.waiting = new Set();
    this.dl = null;
    this.error = null;
    this.lastUsed = Date.now();
    this.label = decodeURIComponent(new URL(url).pathname.split('/').pop());
    this.metaPath = path.join(DIR, this.key + '.json');
    this.dataPath = path.join(DIR, this.key + '.data');
    try {
      const m = JSON.parse(fs.readFileSync(this.metaPath, 'utf8'));
      if (m.url === url && fs.existsSync(this.dataPath)) Object.assign(this, { size: m.size, type: m.type, have: m.have || [] });
    } catch (e) {}
    this.fd = fs.openSync(this.dataPath, fs.existsSync(this.dataPath) ? 'r+' : 'w+');
  }

  complete() { return this.size != null && firstGap(this.have, 0, this.size) == null; }
  held() { return this.have.reduce((n, [a, b]) => n + b - a, 0); }

  save() {
    clearTimeout(this.saveTimer);
    this.saveTimer = null;
    const m = { url: this.url, size: this.size, type: this.type, have: this.have, lastUsed: this.lastUsed };
    fs.writeFile(this.metaPath, JSON.stringify(m), () => {});
  }
  saveSoon() { if (!this.saveTimer) this.saveTimer = setTimeout(() => this.save(), 5000); }

  wake() { for (const f of this.waiting) f(); this.waiting.clear(); }
  // Resolves when more data, the size or an error arrives (or after ms).
  wait(ms) {
    return new Promise((r) => {
      const t = setTimeout(() => { this.waiting.delete(f); r(); }, ms);
      const f = () => { clearTimeout(t); r(); };
      this.waiting.add(f);
    });
  }

  /* A request (reader) needs byte pos. Start the download there, unless it is already running
     just before pos, in which case the data is moments away. While a newer request is open, an
     older one waits instead: players often keep an older connection open while reading
     elsewhere, and serving both in turns would restart the provider download over and over. */
  want(pos, reader) {
    this.lastUsed = Date.now();
    if (this.size != null && pos >= this.size) return;
    if (heldUntil(this.have, pos) > pos) return;
    if (active !== this) {
      if (active) active.stop('another title started');
      active = this;
    }
    // Players often step back a little after the first read at a new spot (a seek lands just past
    // the keyframe or cluster start it needs), so a new download starts a little earlier, from
    // where the data before pos stops being held. That saves a second request to the provider.
    const back = firstGap(this.have, Math.max(0, pos - 512 * 1024), this.size || Infinity);
    const from = back != null && back < pos ? back : pos;
    const dl = this.dl;
    if (dl && !dl.stopped) {
      // Without range support a jump would only start the file over: wait for the download instead.
      if (this.noRange) return;
      // A jump that is still on its way counts as where the download is.
      const at = dl.jump != null ? dl.jump : dl.pos;
      if (at <= pos && pos <= at + Math.max(256 * 1024, speed * NEAR_S) && (dl.jump != null || dl.end == null || pos < dl.end)) return;
      // A jump would start again from where the download already is (everything between it and pos
      // is missing), so it only costs a new provider request. On a slow provider the TV asks again
      // every few seconds, and restarting each time made the download slower still.
      if (from <= at && at <= pos && (dl.jump != null || dl.end == null || pos < dl.end)) return;
      for (const r of this.readers) if (r !== reader && (!reader || r.at > reader.at)) return;
      dl.jump = from;
      dl.jumpAt = Date.now();
      if (dl.ctrl) dl.ctrl.abort();
      return;
    }
    this.dl = { pos: from, jump: null, ctrl: null, stopped: false, end: null };
    this.run(this.dl);
  }

  stop(why) {
    const dl = this.dl;
    if (!dl || dl.stopped) return;
    dl.stopped = true;
    if (dl.ctrl) dl.ctrl.abort();
    this.save();
    log('stop', this.label, '(' + why + ')', mb(this.held()), 'held');
  }

  // Where to download next once the current piece is done: what the newest TV request is waiting
  // for, then the rest of the file after pos, then anything missing before it.
  next(pos) {
    let newest = null;
    for (const r of this.readers) if (heldUntil(this.have, r.need) === r.need && r.need < this.size && (!newest || r.at > newest.at)) newest = r;
    if (newest) return newest.need;
    const g = firstGap(this.have, pos, this.size);
    return g != null ? g : firstGap(this.have, 0, this.size);
  }

  async run(dl) {
    let fails = 0;
    let slowS = SLOW_S;
    while (!dl.stopped) {
      if (dl.jump != null) { dl.pos = dl.jump; dl.jump = null; }
      if (this.size != null) {
        const p = dl.pos >= this.size || heldUntil(this.have, dl.pos) > dl.pos ? this.next(dl.pos) : dl.pos;
        if (p == null) break;
        dl.pos = p;
      }
      dl.end = this.size != null ? pieceEnd(this.have, dl.pos, this.size) : null;
      const ctrl = dl.ctrl = new AbortController();
      try {
        const range = 'bytes=' + dl.pos + '-' + (dl.end != null && dl.end < this.size ? dl.end - 1 : '');
        // A provider that doesn't answer within 8 s is asked again rather than waited on (a fetch
        // otherwise waits 10 s just to connect, and much longer for an answer).
        const slow = setTimeout(() => ctrl.abort(new Error('no answer within 8 s')), 8000);
        let res;
        try { res = await fetch(this.src, { headers: { 'User-Agent': UA, Range: range }, signal: ctrl.signal, redirect: 'follow' }); } finally { clearTimeout(slow); }
        if (res.status !== 200 && res.status !== 206) {
          res.body && res.body.cancel().catch(() => {});
          const err = new Error('provider answered ' + res.status);
          err.status = res.status;
          throw err;
        }
        if (res.url && res.url !== this.src) this.src = res.url;
        this.type = res.headers.get('content-type') || this.type;
        if (res.status === 206) {
          const m = /\/(\d+)\s*$/.exec(res.headers.get('content-range') || '');
          if (m) this.setSize(Number(m[1]));
        } else {
          // No range support: the whole file comes from the start, so it can only be read in order.
          this.setSize(Number(res.headers.get('content-length')) || null);
          if (!this.noRange) log('provider ignores ranges; downloading', this.label, 'in order from the start');
          this.noRange = true;
          dl.pos = 0;
          dl.end = this.size;
        }
        if (this.size == null) throw new Error('provider sent no file size');
        if (dl.end == null) dl.end = pieceEnd(this.have, dl.pos, this.size);
        log('download', this.label, 'from', mb(dl.pos), 'of', mb(this.size) + (dl.jumpAt ? ', provider answered in ' + (Date.now() - dl.jumpAt) + ' ms' : ''));
        dl.jumpAt = null;
        fails = 0;
        let mark = Date.now(), since = 0;
        // The watchdog runs on a timer because a stuck connection may deliver no chunk at all.
        let got = 0, winStart = Date.now();
        const watch = setInterval(() => {
          const s = (Date.now() - winStart) / 1000;
          if (s < slowS) return;
          if (got / s < SLOW_BPS) {
            log('slow provider:', this.label, Math.round(got / s / 1024) + ' KB/s for', Math.round(s) + ' s, reconnecting');
            dl.slow = true;
            slowS = Math.min(slowS * 2, 120);
            ctrl.abort();
          } else { slowS = SLOW_S; got = 0; winStart = Date.now(); }
        }, 1000);
        try {
          for await (const chunk of res.body) {
            if (dl.stopped || dl.jump != null || dl.slow) break;
            const n = Math.min(chunk.length, dl.end - dl.pos);
            since += n;
            got += n;
            if (Date.now() - mark >= 1000) {
              speed = speed * 0.7 + since / ((Date.now() - mark) / 1000) * 0.3;
              mark = Date.now();
              since = 0;
            }
            if (n > 0) {
              fs.writeSync(this.fd, chunk, 0, n, dl.pos);
              this.have = addRange(this.have, dl.pos, dl.pos + n);
              dl.pos += n;
              this.saveSoon();
              this.wake();
            }
            if (dl.pos >= dl.end) break;
          }
        } finally { clearInterval(watch); }
        ctrl.abort();   // closes the provider connection when the loop stopped early
        if (dl.slow) throw new Error('slow');
        if (dl.jump == null && dl.pos < dl.end && !dl.stopped) throw new Error('provider closed the connection');
      } catch (e) {
        if (dl.stopped) break;
        if (dl.jump != null) { dl.slow = false; continue; }
        if (dl.slow) {
          // A new connection through the original link (the redirect may lead to another server).
          dl.slow = false;
          this.src = this.url;
          await sleep(300);
          continue;
        }
        fails++;
        // A remembered redirect target may have expired: go through the original link again.
        this.src = this.url;
        const why = e.cause && (e.cause.code || e.cause.message);
        log('download problem', this.label + ':', e.message + (why ? ' (' + why + ')' : ''), 'at', mb(dl.pos) + ', try ' + fails);
        // While the TV is waiting for data, keep trying: single-connection providers often refuse
        // (403) or hang for a while after a connection closes, and then recover. Readers give up on
        // their own after WAIT_MS. Without anyone waiting, a few tries are enough.
        if (e.status === 404 || fails >= 6 && !this.readers.size) {
          this.error = e.message;
          this.wake();
          break;
        }
        // The first retry comes quickly: after a jump the provider often still counts the connection
        // that was just closed, for a moment.
        await sleep(fails === 1 ? 300 : Math.min(1000 * (fails - 1), 3000));
      }
    }
    dl.stopped = true;
    this.save();
    if (this.complete()) log('complete', this.label, mb(this.size));
    this.wake();
  }

  setSize(n) {
    if (!n || this.size === n) return;
    if (this.size != null && this.size !== n) this.have = [];   // the file changed at the provider
    this.size = n;
    fs.ftruncateSync(this.fd, n);
    evict(this);
    this.save();
  }
}

function entryFor(url) {
  const key = crypto.createHash('sha1').update(url).digest('hex').slice(0, 20);
  let e = entries.get(key);
  if (!e) { e = new Entry(url); entries.set(key, e); }
  e.error = null;
  e.lastUsed = Date.now();
  return e;
}

/* Deletes the least recently used files until the cache fits CACHE_GB, counting every file at its
   full size. The file being watched is never deleted. */
function evict(keep) {
  let files = [];
  try {
    for (const f of fs.readdirSync(DIR)) {
      if (!f.endsWith('.json')) continue;
      try {
        const m = JSON.parse(fs.readFileSync(path.join(DIR, f), 'utf8'));
        files.push({ key: f.slice(0, -5), size: m.size || 0, lastUsed: m.lastUsed || 0 });
      } catch (e) {}
    }
  } catch (e) { return; }
  if (!files.some((f) => f.key === keep.key)) files.push({ key: keep.key, size: keep.size || 0, lastUsed: Date.now() });
  let total = files.reduce((n, f) => n + f.size, 0);
  files.sort((a, b) => a.lastUsed - b.lastUsed);
  for (const f of files) {
    if (total <= MAX_BYTES) break;
    const e = entries.get(f.key);
    if (f.key === keep.key || e && (e.readers.size || e === active)) continue;
    if (e) { e.stop('deleted'); try { fs.closeSync(e.fd); } catch (x) {} entries.delete(f.key); }
    for (const ext of ['.json', '.data']) try { fs.unlinkSync(path.join(DIR, f.key + ext)); } catch (x) {}
    total -= f.size;
    log('deleted an old file to make room,', mb(f.size));
  }
}

/* ---------- answering the TV ---------- */

// Only video files on public addresses, so other devices on the network can't use the cache to
// reach the router or other machines at home.
function checkTarget(raw) {
  let u;
  try { u = new URL(raw); } catch (e) { return null; }
  if (!/^https?:$/.test(u.protocol) || !VIDEO_EXT.test(u.pathname)) return null;
  const h = u.hostname.replace(/^\[|\]$/g, '');
  if (!process.env.ALLOW_LOCAL && /^(localhost|0\.0\.0\.0|127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|::1$|f[cd][0-9a-f]{2}:|fe80:)/i.test(h)) return null;
  return u.href;
}

function drained(res) {
  return new Promise((r) => {
    const done = () => { res.off('drain', done); res.off('close', done); r(); };
    res.on('drain', done);
    res.on('close', done);
  });
}

async function serveVideo(req, res, url) {
  const e = entryFor(url);
  const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
  const reader = { need: m && m[1] ? Number(m[1]) : 0, at: ++readerSeq };
  let closed = false;
  res.on('close', () => { closed = true; });
  e.readers.add(reader);
  try {
    // The size is needed for the answer's headers. A suffix range ("the last n bytes") needs it first.
    if (e.size == null) {
      e.want(m && !m[1] ? 0 : reader.need, reader);
      const until = Date.now() + WAIT_MS;
      while (e.size == null && !e.error && !closed && Date.now() < until) await e.wait(until - Date.now());
      if (e.size == null) { if (!closed) { res.writeHead(e.error ? 502 : 504); res.end(e.error || 'timed out'); } return; }
    }
    let start = reader.need, end = e.size - 1;
    if (m) {
      if (!m[1] && m[2]) start = Math.max(0, e.size - Number(m[2]));
      else if (m[2]) end = Math.min(end, Number(m[2]));
      if (start >= e.size || start > end) { res.writeHead(416, { 'Content-Range': 'bytes */' + e.size }); return res.end(); }
    }
    reader.need = start;
    const head = { 'Content-Type': e.type, 'Accept-Ranges': 'bytes', 'Content-Length': end - start + 1, 'Cache-Control': 'no-store' };
    if (m) head['Content-Range'] = 'bytes ' + start + '-' + end + '/' + e.size;
    res.writeHead(m ? 206 : 200, head);
    if (req.method === 'HEAD') return res.end();
    const buf = Buffer.allocUnsafe(READ);
    let stalledSince = null;
    while (!closed && reader.need <= end) {
      const avail = heldUntil(e.have, reader.need);
      if (avail > reader.need) {
        stalledSince = null;
        const n = fs.readSync(e.fd, buf, 0, Math.min(READ, avail - reader.need, end + 1 - reader.need), reader.need);
        if (n <= 0) break;
        reader.need += n;
        e.lastUsed = Date.now();
        // Slice copies are needed: buf is reused for the next read while this one is still queued.
        if (!res.write(Buffer.from(buf.subarray(0, n)))) await drained(res);
        continue;
      }
      if (e.error) break;
      if (stalledSince == null) stalledSince = Date.now();
      else if (Date.now() - stalledSince > WAIT_MS) break;
      e.want(reader.need, reader);
      await e.wait(2000);
    }
    res.end();
    if (reader.need <= end && !closed) res.destroy();
  } finally {
    e.readers.delete(reader);
    e.lastUsed = Date.now();
  }
}

/* ---------- getting a far spot ready before the TV seeks there ---------- */

/* On the TV a seek blocks the whole app until the player has data at the new spot. So before a
   seek the app calls /prefetch?u=<link>&t=<seconds>&d=<duration>, and seeks once this answers:
   the data is then on this computer and the seek is quick, while the app stays responsive
   meanwhile. ffprobe (from ffmpeg) finds the exact byte the player will start reading at, using
   the file's own index, through this cache so the index is only downloaded once. Without ffprobe
   the spot is estimated from the average bitrate, which can be off by a few percent. */
let probeOk = null;
function hasProbe() {
  if (probeOk != null) return Promise.resolve(probeOk);
  return new Promise((r) => execFile('ffprobe', ['-version'], { timeout: 5000 }, (err) => {
    probeOk = !err;
    if (!probeOk) log('ffprobe not found: far seeks use an estimate. Install it with: sudo apt install -y ffmpeg');
    r(probeOk);
  }));
}

function keyframeByte(url, t, ms, signal) {
  const ext = (VIDEO_EXT.exec(new URL(url).pathname) || [''])[0];
  const local = 'http://127.0.0.1:' + PORT + '/v/probe' + ext + '?u=' + encodeURIComponent(url);
  return new Promise((r) => execFile('ffprobe', ['-v', 'error', '-read_intervals', t.toFixed(2) + '%+#1', '-select_streams', 'v:0',
    '-show_entries', 'packet=pos', '-of', 'csv=p=0', local], { timeout: Math.max(1000, Math.min(ms, 15000)), signal }, (err, out) => {
    const pos = parseInt(String(out || '').trim().split(/\s+/)[0], 10);
    r(!err && pos >= 0 ? pos : null);
  }));
}

/* warm: the TV is only showing the title's page, so this is a head start, not a seek. When it is
   done or the TV cancels it (leaving the page, or playing something), the download stops unless the
   player has started reading, so it never holds the account's connection for nothing. */
async function prefetch(req, res, url, t, d, waitMs, warm) {
  const e = entryFor(url);
  const ac = new AbortController();
  let closed = false;
  res.on('close', () => { closed = true; ac.abort(); });
  try { await prefetchSpot(e, res, url, t, d, waitMs, warm, ac.signal, () => closed); } finally {
    if (warm) setTimeout(() => { if (active === e && !e.readers.size) e.stop('warm-up ' + (res.writableEnded ? 'done' : 'cancelled')); }, 2000);
  }
}

async function prefetchSpot(e, res, url, t, d, waitMs, warm, signal, isClosed) {
  const t0 = Date.now();
  let closed = isClosed();
  signal.addEventListener('abort', () => { closed = true; });
  const reply = (o) => { if (!closed) { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); } };
  const until = t0 + waitMs;
  if (e.size == null) {
    e.want(0);
    while (e.size == null && !e.error && !closed && Date.now() < until) await e.wait(until - Date.now());
    if (e.size == null) return reply({ ready: false });
  }
  let pos = null, how = 'estimate';
  if (await hasProbe()) {
    pos = await keyframeByte(url, t, until - Date.now(), signal);
    if (closed) return log((warm ? 'warm-up ' : 'prefetch ') + e.label, 'cancelled');
    // An estimate here would say "ready" for bytes the player may not read, and its seek would
    // then wait on the provider with the app frozen. Not ready makes the TV ask again instead.
    if (pos == null) { log('prefetch', e.label, 'at', Math.round(t) + ' s: the index could not be read in time'); return reply({ ready: false, how: 'index' }); }
    how = 'index';
  } else if (d > 0) pos = Math.floor(e.size * Math.min(1, t / d));
  if (pos == null) return reply({ ready: false });
  // About 5 s of video at the average bitrate: the player's 4 s start buffer, with a little room.
  const end = Math.min(e.size, pos + Math.ceil((d > 0 ? e.size / d : 1e6) * 5) + 262144);
  const reader = { need: pos, at: ++readerSeq };
  e.readers.add(reader);
  try {
    while (!closed && !e.error && Date.now() < until) {
      const h = heldUntil(e.have, pos);
      if (h >= end) break;
      reader.need = h > pos ? h : pos;
      e.want(reader.need, reader);
      await e.wait(500);
    }
  } finally { e.readers.delete(reader); }
  const ready = heldUntil(e.have, pos) >= end;
  log(warm ? 'warm-up' : 'prefetch', e.label, 'at', Math.round(t) + ' s (' + how + '):', closed ? 'cancelled' : ready ? 'ready' : 'not ready', 'in', (Date.now() - t0) + ' ms');
  reply({ ready, how, ms: Date.now() - t0 });
}

function stopAll(why) { for (const e of entries.values()) e.stop(why); active = null; }

// The TV gave up on everything: free the provider connection (and the account's only stream).
setInterval(() => {
  if (!active || active.readers.size || !active.dl || active.dl.stopped) return;
  if (Date.now() - active.lastUsed > IDLE_MS) active.stop('the TV stopped asking');
}, 5000);

const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://cache');
  // The app checks /health and calls /stop with fetch, from the TV or a desktop browser.
  res.setHeader('Access-Control-Allow-Origin', '*');
  if (u.pathname === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ok: true, app: 'nova-cache', version: 2, downloading: active && active.dl && !active.dl.stopped ? active.label : null }));
  }
  if (u.pathname === '/stop') {
    stopAll('asked by the TV');
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end('{"ok":true}');
  }
  if (u.pathname === '/prefetch') {
    const target = checkTarget(u.searchParams.get('u'));
    if (!target) { res.writeHead(400); return res.end('not a video link'); }
    const wait = Math.min(Number(u.searchParams.get('wait')) || 20000, 60000);
    return prefetch(req, res, target, Number(u.searchParams.get('t')) || 0, Number(u.searchParams.get('d')) || 0, wait, u.searchParams.get('warm') === '1').catch((err) => {
      log('error', err.message);
      if (!res.headersSent) { res.writeHead(500); res.end(); }
    });
  }
  if (u.pathname.startsWith('/v/') && (req.method === 'GET' || req.method === 'HEAD')) {
    const target = checkTarget(u.searchParams.get('u'));
    if (!target) { res.writeHead(400); return res.end('not a video link'); }
    return serveVideo(req, res, target).catch((err) => {
      log('error', err.message);
      if (!res.headersSent) { res.writeHead(500); res.end(); } else res.destroy();
    });
  }
  res.writeHead(404);
  res.end('not found');
});
server.requestTimeout = 0;
server.listen(PORT, '0.0.0.0', () => log('Nova home cache on port', PORT + ', files in', DIR + ', up to', (MAX_BYTES / 1e9) + ' GB'));

function shutdown() { stopAll('shutting down'); setTimeout(() => process.exit(0), 200); }
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
