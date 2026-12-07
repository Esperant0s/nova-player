#!/usr/bin/env node
/* The TV emulator, served from a computer at home so it can show your real provider library and
   play its movies. Open http://<this computer's address>:8091 in a browser on the home network.

   It shows two versions of the app side by side, built from this repository's branches
   (NEW_REF, default ui-phase-1+home-cache, and CURRENT_REF, default main). "a+b" means branch a
   with branch b merged in. They are fetched from GitHub and rebuilt each time the server starts.

   Movies and episodes go through the home cache on this computer (cache/, port 8090) when it is
   running, so seeking doesn't open a new provider connection each time. Without it they come
   straight from the provider.

   Your login is read from ~/.config/nova/provider.json, a file only you can read:
     {"server": "http://provider.example:8080", "user": "…", "pass": "…"}
   The browser never sees it. The app talks to /xt here as user "nova", and this server swaps in the
   real login before asking your provider. Links in the answers (posters, streams) are encrypted
   with a key kept next to the login, and anything else naming the provider or the login is blanked.

   Only computers on the home network may connect.
   Usage: node emulator/server.js   (PORT=8091 by default) */

'use strict';
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { Readable } = require('stream');
const { execFileSync } = require('child_process');

const PORT = Number(process.env.PORT) || 8091;
const HERE = __dirname;
const REPO = path.dirname(HERE);
const CONF = path.join(os.homedir(), '.config', 'nova');
const CRED = path.join(CONF, 'provider.json');
const BUILDS = path.join(os.homedir(), '.cache', 'nova-emulator');
const REFS = { after: process.env.NEW_REF || 'ui-phase-1+home-cache', before: process.env.CURRENT_REF || 'main' };
const UA = 'Mozilla/5.0 (SMART-TV; Linux; Tizen 6.0) NovaPlayer/1.0';
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.png': 'image/png', '.svg': 'image/svg+xml', '.json': 'application/json', '.xml': 'text/xml', '.woff2': 'font/woff2'
};

function die(msg) { console.error(msg); process.exit(1); }

/* ---------- The login ---------- */

let acc = null;
function readLogin() {
  try {
    const st = fs.statSync(CRED);
    if (st.mode & 0o077) { console.error('Only you should be able to read ' + CRED + '. Run: chmod 600 ' + CRED); return null; }
    const a = JSON.parse(fs.readFileSync(CRED, 'utf8'));
    const server = String(a.server || '').replace(/\/+$/, '');
    if (!/^https?:\/\//.test(server) || !a.user || !a.pass) { console.error(CRED + ' needs "server" (starting with http), "user" and "pass".'); return null; }
    return { server, user: String(a.user), pass: String(a.pass), host: new URL(server).hostname };
  } catch (e) {
    console.error('No provider login in ' + CRED + '. Only the demo library will work.');
    return null;
  }
}
acc = readLogin();

/* Everything that could reveal the provider or the login. Replaced by *** wherever it appears in
   text this server sends to the browser. */
function secrets() {
  if (!acc) return [];
  const s = [acc.pass, encodeURIComponent(acc.pass), acc.user, encodeURIComponent(acc.user), acc.host, acc.server];
  return s.filter((x, i) => x && x.length >= 4 && s.indexOf(x) === i).sort((a, b) => b.length - a.length);
}
function blank(text) {
  let t = String(text);
  for (const s of secrets()) t = t.split(s).join('***');
  return t;
}

/* Links are handed to the browser encrypted, as /xt/r/<token>. The same link always gives the same
   token, so the library the app caches keeps working after a restart. */
const KEY_FILE = path.join(CONF, 'emulator-key');
let key;
try { key = fs.readFileSync(KEY_FILE); if (key.length !== 64) throw 0; } catch (e) {
  key = crypto.randomBytes(64);
  try { fs.mkdirSync(CONF, { recursive: true, mode: 0o700 }); fs.writeFileSync(KEY_FILE, key, { mode: 0o600 }); } catch (err) { /* this run only */ }
}
const encKey = key.subarray(0, 32), ivKey = key.subarray(32);
function seal(url) {
  const iv = crypto.createHmac('sha256', ivKey).update(url).digest().subarray(0, 12);
  const c = crypto.createCipheriv('aes-256-gcm', encKey, iv);
  const body = Buffer.concat([c.update(url, 'utf8'), c.final()]);
  return '/xt/r/' + Buffer.concat([iv, c.getAuthTag(), body]).toString('base64url');
}
function unseal(token) {
  try {
    const b = Buffer.from(token, 'base64url');
    const d = crypto.createDecipheriv('aes-256-gcm', encKey, b.subarray(0, 12));
    d.setAuthTag(b.subarray(12, 28));
    return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8');
  } catch (e) { return null; }
}

/* Every text value in a provider answer: links are sealed, everything else loses the secrets. */
function clean(v) {
  if (typeof v === 'string') return /^https?:\/\//i.test(v.trim()) ? seal(v.trim()) : blank(v);
  if (Array.isArray(v)) return v.map(clean);
  if (v && typeof v === 'object') { const o = {}; for (const k in v) o[k] = clean(v[k]); return o; }
  return v;
}

/* ---------- The two app versions ---------- */

function git(args) { return execFileSync('git', ['-C', REPO].concat(args), { stdio: ['ignore', 'pipe', 'pipe'] }); }

function commitOf(ref) {
  try { git(['fetch', '-q', 'origin', ref]); } catch (e) { console.error('Could not fetch ' + ref + ' from GitHub; using the copy already here.'); }
  for (const r of ['origin/' + ref, ref]) {
    try { return git(['rev-parse', '--verify', r + '^{commit}']).toString().trim(); } catch (e) { /* next */ }
  }
  console.error('Branch ' + ref + ' not found.');
  return null;
}

/* "a+b+c": branch a with the others merged in, without touching any checkout. A branch that
   doesn't merge cleanly is left out, and the log says so. */
function build(name, spec) {
  const dir = path.join(BUILDS, name);
  const refs = spec.split('+');
  let rev = commitOf(refs[0]);
  if (!rev) return null;
  let label = rev.slice(0, 7);
  for (const ref of refs.slice(1)) {
    const other = commitOf(ref);
    if (!other) continue;
    try {
      rev = git(['merge-tree', '--write-tree', rev, other]).toString().split('\n')[0].trim();
      label += '+' + other.slice(0, 7);
    } catch (e) {
      console.error(ref + ' does not merge cleanly into ' + refs[0] + ', so "' + name + '" is built without it.');
    }
  }
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const tar = git(['archive', '--format=tar', rev, 'index.html', 'css', 'js', 'icon.png']);
  execFileSync('tar', ['-x', '-C', dir], { input: tar });
  // The TV-only script tags have nothing to load here; the shim goes in just before the app starts.
  const page = path.join(dir, 'index.html');
  const html = fs.readFileSync(page, 'utf8')
    .replace(/\s*<script src="\$WEBAPIS[^"]*"><\/script>/, '')
    .replace(/\s*<script src="js\/local-config\.js"><\/script>/, '')
    .replace('<script src="js/app.js"></script>', '<script src="js/emu-shim.js"></script>\n<script src="js/app.js"></script>');
  fs.writeFileSync(page, html);
  fs.copyFileSync(path.join(HERE, 'emu-shim.js'), path.join(dir, 'js', 'emu-shim.js'));
  console.log('Built "' + name + '" from ' + spec + ' (' + label + ').');
  return label;
}

const built = {};
for (const name in REFS) built[name] = build(name, REFS[name]);

/* ---------- Talking to the provider ---------- */

async function api(req, res, u) {
  if (!acc) { res.writeHead(503, { 'Content-Type': 'application/json' }); return res.end('{"user_info":{"auth":0}}'); }
  const q = new URLSearchParams(u.search);
  q.set('username', acc.user);
  q.set('password', acc.pass);
  let up;
  try {
    up = await fetch(acc.server + '/player_api.php?' + q, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(90000) });
  } catch (e) {
    res.writeHead(502); return res.end('Could not reach your provider.');
  }
  const text = await up.text().catch(() => '');
  let out;
  try { out = JSON.stringify(clean(JSON.parse(text))); } catch (e) { out = 'null'; }
  res.writeHead(up.status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(out);
}

/* HLS playlists list their segments as links, which are sealed like any other link. */
function rewritePlaylist(text, base) {
  return text.split(/\r?\n/).map((line) => {
    const t = line.trim();
    if (!t) return line;
    if (t[0] === '#') return blank(line.replace(/URI="([^"]+)"/g, (m, x) => 'URI="' + seal(new URL(x, base).href) + '"'));
    return seal(new URL(t, base).href);
  }).join('\n');
}

async function relay(req, res, target, cacheable) {
  let url;
  try { url = new URL(target); } catch (e) { res.writeHead(400); return res.end(); }
  if (!/^https?:$/.test(url.protocol)) { res.writeHead(400); return res.end(); }
  const ctl = new AbortController();
  req.on('close', () => ctl.abort());
  try {
    const headers = { 'User-Agent': UA };
    if (req.headers.range) headers.Range = req.headers.range;
    const up = await fetch(url, { headers, redirect: 'follow', signal: ctl.signal });
    const type = up.headers.get('content-type') || '';
    const out = { 'Cache-Control': cacheable ? 'public, max-age=86400' : 'no-store' };
    if (/mpegurl/i.test(type) || /\.m3u8($|\?)/i.test(up.url)) {
      const body = await up.text();
      out['Content-Type'] = 'application/vnd.apple.mpegurl';
      res.writeHead(up.status, out);
      return res.end(rewritePlaylist(body, up.url));
    }
    const packed = !!up.headers.get('content-encoding');
    for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges']) {
      if (h === 'content-length' && packed) continue;
      const v = up.headers.get(h);
      if (v) out[h] = v;
    }
    res.writeHead(up.status, out);
    if (!up.body) return res.end();
    const stream = Readable.fromWeb(up.body);
    stream.on('error', () => res.destroy());
    req.on('close', () => stream.destroy());
    stream.pipe(res);
  } catch (e) {
    if (!res.headersSent) { res.writeHead(502); res.end(); } else res.destroy();
  }
}

/* The home cache (cache/server.js) on this computer, if it runs. It keeps one provider connection
   per movie and answers every seek from it, which a one-connection account needs. */
const CACHE = 'http://127.0.0.1:' + (Number(process.env.CACHE_PORT) || 8090);
let cacheSeen = { at: 0, ok: false };
async function cacheUp() {
  if (Date.now() - cacheSeen.at < 10000) return cacheSeen.ok;
  let ok = false;
  try { ok = !!(await (await fetch(CACHE + '/health', { signal: AbortSignal.timeout(1000) })).json()).ok; } catch (e) { /* not running */ }
  cacheSeen = { at: Date.now(), ok };
  return ok;
}

/* /xt/{live|movie|series}/nova/nova/<id>.<ext>: the app's own stream links, with the real login put in. */
async function stream(req, res, m) {
  if (!acc) { res.writeHead(503); return res.end(); }
  const auth = encodeURIComponent(acc.user) + '/' + encodeURIComponent(acc.pass) + '/';
  const real = acc.server + '/' + m[1] + '/' + auth + m[2];
  const up = await cacheUp();
  if (m[1] === 'live') {
    // A channel needs the account's connection, so the cache lets go of any movie it is fetching.
    if (up) await fetch(CACHE + '/stop', { signal: AbortSignal.timeout(2000) }).catch(() => {});
    return relay(req, res, real, false);
  }
  if (up) {
    const ext = (/\.[A-Za-z0-9]+$/.exec(m[2]) || ['.mp4'])[0];
    return relay(req, res, CACHE + '/v/play' + ext + '?u=' + encodeURIComponent(real), false);
  }
  relay(req, res, real, false);
}

/* ---------- Who may connect ---------- */

/* Only this computer and the home network (private addresses). The Host check stops a website from
   pointing its own name at this computer to read the answers (DNS rebinding), and the Sec-Fetch-Site
   check stops other sites from embedding the streams. */
function isPrivate(ip) {
  ip = String(ip || '').replace(/^::ffff:/, '');
  return ip === '::1' || /^127\./.test(ip) || /^10\./.test(ip) || /^192\.168\./.test(ip) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(ip) || /^169\.254\./.test(ip) || /^f[cd]/i.test(ip) || /^fe80:/i.test(ip);
}
const NAMES = [os.hostname().toLowerCase(), os.hostname().toLowerCase() + '.local', 'localhost'];
function allowed(req) {
  if (!isPrivate(req.socket.remoteAddress)) return false;
  const host = String(req.headers.host || '').toLowerCase().replace(/:\d+$/, '').replace(/^\[|\]$/g, '');
  if (!(NAMES.includes(host) || /^[\d.]+$/.test(host) || host.includes(':'))) return false;
  const site = req.headers['sec-fetch-site'];
  return !site || site === 'same-origin' || site === 'none';
}

/* ---------- Pages ---------- */

function file(res, root, rel) {
  const f = path.join(root, path.normalize(rel));
  if (!f.startsWith(root + path.sep)) { res.writeHead(403); return res.end(); }
  fs.readFile(f, (err, data) => {
    if (err) { res.writeHead(404); return res.end('not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(f)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(data);
  });
}

function wrapper(res) {
  const info = { live: !!acc, builds: built, refs: REFS };
  const html = fs.readFileSync(path.join(HERE, 'index.html'), 'utf8')
    .replace('<script>', '<script>window.novaServer = ' + JSON.stringify(info).replace(/</g, '\\u003c') + ';</script>\n<script>');
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
  res.end(html);
}

http.createServer((req, res) => {
  if (!allowed(req)) { res.writeHead(403); return res.end('forbidden'); }
  let u, p;
  try { u = new URL(req.url, 'http://x'); p = decodeURIComponent(u.pathname); } catch (e) { res.writeHead(400); return res.end(); }
  if (p === '/' || p === '/index.html') return wrapper(res);
  if (p === '/xt/player_api.php') return api(req, res, u);
  if (p.startsWith('/xt/r/')) {
    const target = unseal(u.pathname.slice(6));
    if (!target) { res.writeHead(404); return res.end(); }
    return relay(req, res, target, !/\/(live|movie|series)\//.test(target) && !/m3u8|\.ts(\?|$)/.test(target));
  }
  const m = /^\/xt\/(live|movie|series)\/nova\/nova\/([\w.-]+)$/.exec(p);
  if (m) return stream(req, res, m);
  const b = /^\/(after|before)(\/.*)$/.exec(p);
  if (b) return file(res, path.join(BUILDS, b[1]), b[2] === '/' ? '/index.html' : b[2]);
  res.writeHead(404); res.end('not found');
}).listen(PORT, '0.0.0.0', () => {
  const ips = Object.values(os.networkInterfaces()).flat().filter((i) => i && i.family === 'IPv4' && !i.internal).map((i) => i.address);
  console.log('Nova TV emulator: ' + (ips.length ? ips.map((ip) => 'http://' + ip + ':' + PORT).join('  ') : 'http://localhost:' + PORT));
  console.log(acc ? 'Using your provider login.' : 'No provider login, so only the demo library.');
});
