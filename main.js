const { app, BrowserWindow, ipcMain, dialog, protocol, net, shell, screen, powerSaveBlocker, session, webContents: electronWebContents } = require('electron');

// keep audio and track-advance timers alive when the window is hidden or the PC is locked
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-background-timer-throttling');
const path = require('path');
const fs = require('fs');
const APP_NAME = 'Wavelength';
// the app used to be called Spindle: keep its data folder so the library cache, settings and playlists carry over
app.setPath('userData', process.env.AV_DATA || path.join(app.getPath('appData'), 'Spindle'));
const fsp = fs.promises;
const crypto = require('crypto');
const { Readable } = require('stream');
const { writeAtomicSync, writeAtomic, isArtKey } = require('./safe');
const native = require('./native');
const nowPlaying = require('./nowplaying');

protocol.registerSchemesAsPrivileged([
  { scheme: 'media', privileges: { standard: true, secure: true, stream: true, supportFetchAPI: true, corsEnabled: true, bypassCSP: true } },
]);

const AUDIO_EXT = new Set(['.mp3', '.flac', '.m4a', '.aac', '.ogg', '.opus', '.wav', '.wma']);
const TRACK_V = 2; // bump when readTrack gains fields so cached entries get re-read
const sha = (s) => crypto.createHash('sha1').update(s).digest('hex');

let mm; // music-metadata is ESM-only
let win;
let dataDir;
let settings = { folders: [], onlineLyrics: true, edgeLights: false, edgeColor: 'art' };
let cache = new Map(); // path -> { mtime, size, track }
let tracks = [];
const byId = new Map();
const artSource = new Map(); // artKey -> file path to pull embedded art from

const file = (name) => path.join(dataDir, name);
const readJson = async (name, fallback) => {
  try { return JSON.parse(await fsp.readFile(file(name), 'utf8')); } catch { return fallback; }
};
const writeJson = (name, data) => writeAtomic(file(name), JSON.stringify(data));

function rebuildIndex() {
  tracks = [...cache.values()].map((c) => c.track);
  byId.clear();
  artSource.clear();
  for (const t of tracks) {
    byId.set(t.id, t);
    if (!artSource.has(t.artKey)) artSource.set(t.artKey, t.path);
  }
}

// ---------- library scan ----------

async function* walk(dir) {
  let entries;
  try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    if (e.name.startsWith('.') || e.name.startsWith('$')) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) yield* walk(p);
    else if (AUDIO_EXT.has(path.extname(e.name).toLowerCase())) yield p;
  }
}

async function readTrack(p, st) {
  const id = sha(p).slice(0, 16);
  const base = { id, path: p, added: st.mtimeMs };
  const fallbackTitle = path.basename(p, path.extname(p));
  try {
    const md = await mm.parseFile(p, { duration: true, skipCovers: true });
    const c = md.common;
    const artist = c.artist || c.albumartist || '';
    const albumArtist = c.albumartist || c.artist || '';
    const album = c.album || '';
    return {
      ...base,
      title: c.title || fallbackTitle,
      artist, albumArtist, album,
      artKey: album ? sha((albumArtist + '|' + album).toLowerCase()).slice(0, 16) : id,
      no: c.track?.no || 0,
      disc: c.disk?.no || 1,
      year: c.year || 0,
      genre: (c.genre && c.genre[0]) || '',
      bpm: c.bpm || 0,
      duration: md.format.duration || 0,
      v: TRACK_V,
    };
  } catch {
    return { ...base, title: fallbackTitle, artist: '', albumArtist: '', album: '', artKey: id, no: 0, disc: 1, year: 0, genre: '', bpm: 0, duration: 0, v: TRACK_V };
  }
}

let scanning = null;
function scanLibrary(sender) {
  if (scanning) return scanning;
  scanning = (async () => {
    const seen = new Set();
    for (const f of settings.folders) for await (const p of walk(f)) seen.add(p);
    const queue = [...seen];
    const total = queue.length;
    const next = new Map();
    let done = 0;
    const worker = async () => {
      while (queue.length) {
        const p = queue.pop();
        try {
          const st = await fsp.stat(p);
          const hit = cache.get(p);
          const track = hit && hit.mtime === st.mtimeMs && hit.size === st.size && hit.track.v === TRACK_V ? hit.track : await readTrack(p, st);
          next.set(p, { mtime: st.mtimeMs, size: st.size, track });
        } catch { /* unreadable file: skip */ }
        done++;
        if (done % 20 === 0 || done === total) sender.send('scan:progress', { done, total });
      }
    };
    await Promise.all(Array.from({ length: 8 }, worker));
    cache = next;
    rebuildIndex();
    await writeJson('library.json', [...cache.entries()]);
    return tracks;
  })().finally(() => { scanning = null; });
  return scanning;
}

// ---------- album art ----------

function sniffMime(buf) {
  if (buf[0] === 0x89 && buf[1] === 0x50) return 'image/png';
  if (buf[0] === 0x47 && buf[1] === 0x49) return 'image/gif';
  if (buf[0] === 0x52 && buf[1] === 0x49) return 'image/webp';
  return 'image/jpeg';
}

const artInflight = new Map();
function getArt(artKey) {
  if (!artInflight.has(artKey)) {
    artInflight.set(artKey, loadArt(artKey).finally(() => artInflight.delete(artKey)));
  }
  return artInflight.get(artKey);
}

async function folderArtFile(folder) {
  for (const name of ['cover', 'folder', 'front', 'album', 'albumart']) {
    for (const ext of ['.jpg', '.jpeg', '.png']) {
      const p = path.join(folder, name + ext);
      try { return { p, m: (await fsp.stat(p)).mtimeMs }; } catch { /* next */ }
    }
  }
  return null;
}

// A cached cover (.bin) or "no cover" marker (.none) is only trusted while it is newer than the audio file and any
// folder art next to it, so retagging a song or dropping in a cover.jpg shows up without clearing the cache by hand.
async function loadArt(artKey) {
  const dir = path.join(dataDir, 'art');
  const bin = path.join(dir, artKey + '.bin');
  const none = path.join(dir, artKey + '.none');
  const [hasBin, hasNone] = await Promise.all([fsp.stat(bin).catch(() => null), fsp.stat(none).catch(() => null)]);
  const src = artSource.get(artKey);
  if (!src) return hasBin ? fsp.readFile(bin).catch(() => null) : null;
  const [st, folderArt] = await Promise.all([fsp.stat(src).catch(() => null), folderArtFile(path.dirname(src))]);
  const newest = Math.max(st?.mtimeMs || 0, folderArt?.m || 0);
  const cachedAt = (hasBin || hasNone)?.mtimeMs;
  if (cachedAt != null && cachedAt >= newest) return hasBin ? fsp.readFile(bin).catch(() => null) : null;
  let buf = null;
  try {
    const md = await mm.parseFile(src, { skipCovers: false });
    const pic = mm.selectCover(md.common.picture);
    if (pic) buf = Buffer.from(pic.data);
  } catch { /* fall through to folder art */ }
  if (!buf && folderArt) buf = await fsp.readFile(folderArt.p).catch(() => null);
  await fsp.mkdir(dir, { recursive: true });
  if (buf) { await fsp.writeFile(bin, buf); await fsp.rm(none, { force: true }); }
  else { await fsp.writeFile(none, ''); await fsp.rm(bin, { force: true }); }
  return buf;
}

// ---------- lyrics ----------

function parseLrc(text) {
  const out = [];
  for (const line of text.split(/\r?\n/)) {
    const re = /\[(\d+):(\d+(?:[.:]\d+)?)\]/g;
    const stamps = [];
    let m, last = 0;
    while ((m = re.exec(line))) {
      stamps.push(parseInt(m[1], 10) * 60 + parseFloat(m[2].replace(':', '.')));
      last = re.lastIndex;
    }
    const txt = line.slice(last).replace(/<\d+:\d+(?:[.:]\d+)?>/g, '').trim();
    for (const t of stamps) out.push({ t, text: txt });
  }
  return out.sort((a, b) => a.t - b.t);
}

const fromLrcText = (text, source) => {
  const synced = parseLrc(text);
  if (synced.length > 2) return { synced, plain: null, source };
  return text.trim() ? { synced: null, plain: text.trim(), source } : null;
};

// Tags are often messy ("01 - Song (2011 Remaster) [feat. X]"), and LRCLIB matches on exact names,
// so the lookup retries with progressively cleaned-up title and artist.
const NOISE = /\b(re-?master(ed)?|radio (edit|version|mix)|single (version|edit)|album version|mono|stereo|bonus track|deluxe|explicit|clean|live|acoustic|\d{4} (mix|version))\b/i;
function cleanTitle(s) {
  let t = String(s || '').replace(/^\s*\d{1,3}\s*[-.–]\s+(?=\D)/, '');
  t = t.replace(/[(\[]([^)\]]*)[)\]]/g, (m, inner) => (/^\s*(feat|ft|featuring|with)\b/i.test(inner) || NOISE.test(inner) ? '' : m));
  t = t.replace(/\s+[-–—]\s+(.*)$/, (m, rest) => (NOISE.test(rest) || /^\s*(feat|ft)\b/i.test(rest) ? '' : m));
  t = t.replace(/\s+(feat\.?|ft\.?|featuring)\s+.*$/i, '');
  return t.replace(/\s{2,}/g, ' ').trim();
}
const firstArtist = (s) => String(s || '').split(/\s*(?:,|;|\/|&|\bfeat\.?\s|\bft\.?\s|\bfeaturing\b|\bwith\b|\sx\s)\s*/i)[0].trim();

// some tags are UTF-8 that was read as Latin-1 ("BeyoncÃ©"); undo that when it round-trips cleanly
const unmojibake = (s) => {
  if (!/[ÃÂ][-¿]/.test(s) || [...s].some((c) => c.charCodeAt(0) > 255)) return s;
  const d = Buffer.from(s, 'latin1').toString('utf8');
  return d.includes('�') ? s : d;
};

function lyricQueries(t, over) {
  const title = unmojibake(over?.title ?? t.title);
  const artist = unmojibake(over?.artist ?? (t.artist || t.albumArtist || ''));
  const ct = cleanTitle(title), ca = firstArtist(artist);
  const seen = new Set(), out = [];
  const add = (title, artist, album) => {
    const k = [title, artist, album].join('|').toLowerCase();
    if (title && !seen.has(k)) { seen.add(k); out.push({ title, artist, album: album || '' }); }
  };
  add(title, artist, over ? '' : t.album);
  add(ct, artist);
  add(ct, ca);
  const m = /^(.+?)\s+[-–—]\s+(.+)$/.exec(ct); // ripped files are often named "Artist - Title"
  if (m) { add(m[2], artist); add(m[2], firstArtist(m[1])); }
  if (!over && t.albumArtist && t.albumArtist !== artist) add(ct, firstArtist(t.albumArtist));
  return out;
}

async function lrclibJson(pathAndQuery, retried = false) {
  const r = await net.fetch((process.env.AV_LRCLIB || 'https://lrclib.net/api/') + pathAndQuery, { headers: { 'User-Agent': APP_NAME + '/' + app.getVersion() + ' (local music player)' }, signal: AbortSignal.timeout(8000) });
  if (r.status === 404) return null; // "no match"
  if (r.status >= 500 && !retried) return lrclibJson(pathAndQuery, true);
  if (!r.ok) throw new Error('lrclib ' + r.status); // 5xx / rate limit: the lookup could not run, so it must not be cached as a miss
  return r.json();
}

const candidates = new Map(); // lrclib id -> hit, so a picked search result can be saved without sending the text over IPC
const rememberHits = (list) => {
  if (candidates.size > 300) candidates.clear();
  for (const h of list) candidates.set(h.id, h);
  return list;
};

function pickBest(list, dur) {
  const ok = list.filter((x) => (x.syncedLyrics || x.plainLyrics || x.instrumental) && (!dur || !x.duration || Math.abs(x.duration - dur) <= 6));
  ok.sort((a, b) => (!!b.syncedLyrics - !!a.syncedLyrics) || ((Math.abs(a.duration - dur) || 0) - (Math.abs(b.duration - dur) || 0)));
  return ok[0] || null;
}

const hitToResult = (hit, source = 'LRCLIB') => {
  if (hit.instrumental && !hit.syncedLyrics && !hit.plainLyrics) return { instrumental: true };
  if (hit.syncedLyrics) { const r = fromLrcText(hit.syncedLyrics, source); if (r) return r; }
  return hit.plainLyrics ? { synced: null, plain: hit.plainLyrics.trim(), source } : null;
};

async function fetchLrclib(t) {
  const qs = lyricQueries(t);
  const dur = t.duration ? Math.round(t.duration) : 0;
  for (const q of qs) {
    if (!q.artist) continue; // /get needs both names; the searches below cope without an artist
    const p = new URLSearchParams({ track_name: q.title, artist_name: q.artist });
    if (q.album) p.set('album_name', q.album);
    if (dur) p.set('duration', String(dur));
    const hit = await lrclibJson('get?' + p);
    if (hit && (hit.syncedLyrics || hit.plainLyrics || hit.instrumental)) return hitToResult(hit);
  }
  for (const q of qs) {
    const p = new URLSearchParams({ track_name: q.title });
    if (q.artist) p.set('artist_name', q.artist);
    const hit = pickBest(rememberHits((await lrclibJson('search?' + p)) || []), dur);
    if (hit) return hitToResult(hit);
  }
  const last = qs[qs.length - 1];
  const hit = pickBest(rememberHits((await lrclibJson('search?' + new URLSearchParams({ q: `${last.artist} ${last.title}`.trim() }))) || []), dur);
  return hit ? hitToResult(hit) : null;
}

async function searchLrclib(title, artist) {
  const p = new URLSearchParams({ track_name: title });
  if (artist) p.set('artist_name', artist);
  const lists = [
    (await lrclibJson('search?' + p)) || [],
    (await lrclibJson('search?' + new URLSearchParams({ q: `${artist} ${title}`.trim() }))) || [],
  ];
  const seen = new Set();
  const all = lists.flat().filter((h) => (h.syncedLyrics || h.plainLyrics) && !seen.has(h.id) && seen.add(h.id)).slice(0, 25);
  rememberHits(all);
  const snip = (h) => (h.plainLyrics || h.syncedLyrics.replace(/\[[^\]]*\]/g, '')).split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(0, 2).join(' / ');
  return all.map((h) => ({ id: h.id, title: h.trackName, artist: h.artistName, album: h.albumName, duration: h.duration, synced: !!h.syncedLyrics, snip: snip(h) }));
}

const userFile = (id) => path.join('lyrics-user', id + '.json');
const cacheFile = (id) => path.join('lyrics', id + '.json');

async function saveUserLyrics(id, result) {
  await fsp.mkdir(path.join(dataDir, 'lyrics-user'), { recursive: true });
  await writeJson(userFile(id), { result });
}

async function localLyrics(t) {
  const base = t.path.replace(/\.[^.]+$/, '');
  for (const ext of ['.lrc', '.LRC']) {
    try {
      const r = fromLrcText(await fsp.readFile(base + ext, 'utf8'), '.lrc file');
      if (r) return r;
    } catch { /* no sidecar */ }
  }
  try {
    const md = await mm.parseFile(t.path, { skipCovers: true });
    const l = md.common.lyrics?.[0];
    if (l?.syncText?.length) {
      const synced = l.syncText.filter((x) => x.timestamp != null).map((x) => ({ t: x.timestamp / 1000, text: x.text.trim() }));
      if (synced.length) return { synced, plain: null, source: 'embedded' };
    }
    if (l?.text) {
      const r = fromLrcText(l.text, 'embedded');
      if (r) return r;
    }
  } catch { /* unreadable tags */ }
  return null;
}

// -> { result } (result may be null for a confirmed miss) or { error } when the lookup could not run
async function onlineLyrics(t, force) {
  const cached = force ? null : await readJson(cacheFile(t.id), null);
  if (cached && (!cached.miss || Date.now() - cached.at < 7 * 864e5)) return { result: cached.miss ? null : cached.result };
  try {
    const result = await fetchLrclib(t);
    await fsp.mkdir(path.join(dataDir, 'lyrics'), { recursive: true });
    await writeJson(cacheFile(t.id), result ? { result } : { miss: true, at: Date.now() });
    return { result };
  } catch {
    // LRCLIB down or unreachable: fall back to plain (unsynced) lyrics, and don't cache anything so it retries later
    try {
      const result = await fetchOvh(t);
      if (result) return { result };
    } catch { /* fall through */ }
    return { error: 'network' };
  }
}

async function fetchOvh(t) {
  const title = cleanTitle(unmojibake(t.title)), artist = firstArtist(unmojibake(t.artist || t.albumArtist || ''));
  if (!title || !artist) return null;
  const r = await net.fetch(`https://api.lyrics.ovh/v1/${encodeURIComponent(artist)}/${encodeURIComponent(title)}`, { headers: { 'User-Agent': APP_NAME + '/' + app.getVersion() + ' (local music player)' }, signal: AbortSignal.timeout(8000) });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error('ovh ' + r.status);
  const txt = String((await r.json()).lyrics || '').replace(/\r/g, '').trim();
  return txt ? { synced: null, plain: txt, source: 'lyrics.ovh' } : null;
}

// null when there is nothing; { none, reason?, instrumental? } says why, so the panel can offer the right next step
async function getLyrics(id, force = false) {
  const t = byId.get(id);
  if (!t) return null;
  const mine = await readJson(userFile(id), null);
  if (mine?.result) return { ...mine.result, user: true };
  const local = await localLyrics(t);
  if (local) return local;
  if (!settings.onlineLyrics) return { none: true, reason: 'off' };
  const r = await onlineLyrics(t, force);
  if (r.error) return { none: true, reason: r.error };
  if (r.result?.instrumental) return { none: true, instrumental: true };
  return r.result;
}

// Live mode: a song that is playing somewhere else, known only by what its player reports. Same lookup and cache as a
// library song, keyed on artist + title; a video's length often differs from the album cut, so a miss is retried
// without the duration filter.
async function getLiveLyrics(meta) {
  const m = meta && typeof meta === 'object' ? meta : {};
  const str = (v) => (typeof v === 'string' ? v.slice(0, 300).trim() : '');
  const title = str(m.title), artist = str(m.artist);
  if (!title) return { none: true };
  if (!settings.onlineLyrics) return { none: true, reason: 'off' };
  const dur = Number.isFinite(m.duration) && m.duration > 0 && m.duration < 86400 ? m.duration : 0;
  const t = { id: 'live-' + sha(`${artist}|${title}`.toLowerCase()).slice(0, 16), title, artist, albumArtist: '', album: str(m.album), duration: dur };
  let r = await onlineLyrics(t, false);
  if (!r.error && !r.result && dur) {
    try {
      const result = await fetchLrclib({ ...t, duration: 0 });
      if (result) {
        await writeJson(cacheFile(t.id), { result });
        r = { result };
      }
    } catch { /* keep the miss */ }
  }
  if (r.error) return { none: true, reason: r.error };
  if (r.result?.instrumental) return { none: true, instrumental: true };
  return r.result || { none: true };
}

// Library-wide search: every song with no lyrics source yet (or a past miss) gets looked up, a few at a time.
let lyScan = null;
async function scanLyrics(sender) {
  if (lyScan) return;
  const job = (lyScan = { stop: false, done: 0, found: 0, total: 0 });
  const send = (extra = {}) => { if (!sender.isDestroyed()) sender.send('lyrics:progress', { running: true, done: job.done, total: job.total, found: job.found, ...extra }); };
  try {
    const have = new Set((await fsp.readdir(file('lyrics-user')).catch(() => [])).map((n) => n.replace(/\.json$/, '')));
    const todo = [];
    for (const t of tracks) {
      if (have.has(t.id)) continue;
      const c = await readJson(cacheFile(t.id), null);
      if (c && !c.miss) continue;
      todo.push(t);
    }
    job.total = todo.length;
    send();
    let i = 0, fails = 0, error = null;
    const worker = async () => {
      while (!job.stop && !error) {
        const t = todo[i++];
        if (!t) return;
        if (await localLyrics(t)) { job.done++; send(); continue; }
        const r = await onlineLyrics(t, true);
        if (r.error) { if (++fails >= 5) error = 'network'; } else { fails = 0; if (r.result) job.found++; }
        job.done++;
        send();
        await new Promise((res) => setTimeout(res, 120));
      }
    };
    await Promise.all([worker(), worker(), worker()]);
    send({ running: false, stopped: job.stop, error });
  } catch (e) {
    send({ running: false, error: String((e && e.message) || e) });
  } finally {
    lyScan = null;
  }
}

async function lyricsStatus() {
  const none = [], plain = [];
  let names = [];
  try { names = await fsp.readdir(file('lyrics')); } catch { /* nothing cached yet */ }
  for (const n of names) {
    const id = n.replace(/\.json$/, '');
    if (!byId.has(id)) continue;
    const c = await readJson(path.join('lyrics', n), null);
    if (!c) continue;
    if (c.miss) none.push(id);
    else if (c.result?.plain && !c.result.synced) plain.push(id);
  }
  return { none, plain, scanning: !!lyScan };
}

// ---------- audio streaming ----------
// Seeking needs real HTTP range support. Fetching file:// ignores Range and returns the whole file as a 200,
// which makes the media element throw away the seek and restart from 0, so serve the byte ranges ourselves.
const MIME = { '.mp3': 'audio/mpeg', '.flac': 'audio/flac', '.m4a': 'audio/mp4', '.aac': 'audio/aac', '.ogg': 'audio/ogg', '.opus': 'audio/ogg', '.wav': 'audio/wav', '.wma': 'audio/x-ms-wma' };

async function serveAudio(p, range) {
  const base = { 'Access-Control-Allow-Origin': '*', 'Accept-Ranges': 'bytes', 'Content-Type': MIME[path.extname(p).toLowerCase()] || 'application/octet-stream' };
  let size;
  try { size = (await fsp.stat(p)).size; } catch { return new Response('', { status: 404, headers: base }); }
  if (size === 0) return new Response('', { status: 200, headers: { ...base, 'Content-Length': '0' } }); // createReadStream throws on end < start
  let start = 0, end = size - 1, status = 200;
  const m = /^bytes=(\d*)-(\d*)$/.exec(range || '');
  if (m && (m[1] || m[2])) {
    if (m[1]) { start = parseInt(m[1], 10); if (m[2]) end = Math.min(parseInt(m[2], 10), size - 1); }
    else { start = Math.max(0, size - parseInt(m[2], 10)); } // suffix range: last N bytes
    if (start > end || start >= size) return new Response('', { status: 416, headers: { ...base, 'Content-Range': `bytes */${size}` } });
    status = 206;
  }
  const body = Readable.toWeb(fs.createReadStream(p, { start, end }));
  const headers = { ...base, 'Content-Length': String(end - start + 1) };
  if (status === 206) headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
  return new Response(body, { status, headers });
}

// ---------- window + IPC ----------

const webPreferences = () => ({
  preload: path.join(__dirname, 'preload.js'),
  autoplayPolicy: 'no-user-gesture-required',
  backgroundThrottling: false, // keep playing (and advancing tracks) while minimised or locked
  contextIsolation: true,
  sandbox: true,
});

// only restore saved bounds if they still land on a connected screen (monitor unplugged, resolution changed...)
function visibleBounds(b) {
  if (!b) return null;
  const hit = screen.getAllDisplays().some((d) => {
    const w = d.workArea;
    return b.x < w.x + w.width - 80 && b.x + b.width > w.x + 80 && b.y < w.y + w.height - 80 && b.y + b.height > w.y + 40;
  });
  return hit ? b : null;
}

function createWindow() {
  const saved = visibleBounds(settings.bounds);
  win = new BrowserWindow({
    width: 1280, height: 820, minWidth: 980, minHeight: 640, ...(saved || {}),
    backgroundColor: '#07070b',
    title: APP_NAME,
    icon: path.join(__dirname, 'build', 'icon.png'),
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: '#00000000', symbolColor: '#ffffff', height: 48 },
    ...native.windowOptions(),
    webPreferences: webPreferences(),
  });
  if (settings.maximized) win.maximize();
  win.setMenuBarVisibility(false);
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  lockDown(win.webContents);
  native.attach(win, {
    byPath: (p) => tracks.find((t) => t.path.toLowerCase() === path.resolve(p).toLowerCase()),
    addFolder: async (f) => {
      settings.folders = [...new Set([...settings.folders, f])];
      await saveSettings();
      await scanLibrary(win.webContents);
    },
  });
  win.on('close', () => {
    settings.maximized = win.isMaximized();
    if (!win.isMaximized() && !win.isMinimized() && !win.isFullScreen()) settings.bounds = win.getBounds();
    try { writeAtomicSync(file('settings.json'), JSON.stringify(settings)); } catch { /* next launch keeps the previous settings */ }
  });
  win.on('closed', () => { win = null; nowPlaying.stop(); displayWin?.close(); });
  win.webContents.on('did-start-navigation', (e) => { if (e.isMainFrame && !e.isSameDocument) nowPlaying.stop(); }); // a reload drops live mode, so stop the bridge with it
  win.webContents.on('did-finish-load', () => {
    notifyDisplay();
    if (settings.autoDisplay) openDisplay();
  });
  if (process.env.AV_HOOK) require(process.env.AV_HOOK)(win);
}

// ---------- second screen ----------
// A fullscreen, audio-less copy of Now Playing on another monitor. The main window owns the <audio> element and
// streams track/lyrics/time/visualizer state to it, so the two never drift and only one decoder runs.
let displayWin = null;

function secondScreen() {
  const here = win ? screen.getDisplayMatching(win.getBounds()) : screen.getPrimaryDisplay();
  return screen.getAllDisplays().find((d) => d.id !== here.id) || null;
}

function notifyDisplay() {
  win?.webContents.send('display:changed', { open: !!displayWin, screens: screen.getAllDisplays().length });
}

function openDisplay() {
  if (displayWin) return { ok: true };
  const target = secondScreen();
  if (!target) return { ok: false, reason: 'no-second-screen' };
  const b = target.bounds;
  displayWin = new BrowserWindow({
    x: b.x, y: b.y, width: b.width, height: b.height,
    frame: false, fullscreen: true, backgroundColor: '#07070b', title: APP_NAME + ' — Now Playing', icon: path.join(__dirname, 'build', 'icon.png'),
    webPreferences: webPreferences(),
  });
  lockDown(displayWin.webContents);
  displayWin.setMenuBarVisibility(false);
  displayWin.loadFile(path.join(__dirname, 'renderer', 'index.html'), { query: { display: '1' } });
  displayWin.on('closed', () => { displayWin = null; notifyDisplay(); });
  notifyDisplay();
  return { ok: true };
}

function closeDisplay() { displayWin?.close(); }

let blocker = null;
function setPlaying(on) {
  if (on && blocker === null) blocker = powerSaveBlocker.start('prevent-app-suspension');
  else if (!on && blocker !== null) { powerSaveBlocker.stop(blocker); blocker = null; }
}

// playlists, play stats and track analysis live in small JSON files the renderer reads and writes whole
const DATA_FILES = new Set(['playlists', 'stats', 'analysis']);
const dataTimers = new Map();
const dataPending = new Map();
function saveData(name, value) {
  dataPending.set(name, value);
  clearTimeout(dataTimers.get(name));
  dataTimers.set(name, setTimeout(flushData, 400, name));
}
function flushData(name) {
  if (!dataPending.has(name)) return;
  const v = dataPending.get(name);
  dataPending.delete(name);
  try { writeAtomicSync(file(name + '.json'), JSON.stringify(v)); } catch { /* disk full / locked: next write retries */ }
}

async function saveSettings() { await writeJson('settings.json', settings); }

// `npm run shortcut`: when run from source, pinning the window to the taskbar pins electron.exe, which opens Electron's
// default page. A shortcut that launches this folder, with the app's name, icon and taskbar identity, pins properly.
const makeShortcut = process.argv.includes('--make-shortcut');
function writeDevShortcut() {
  const lnk = path.join(app.getPath('appData'), 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Wavelength (dev).lnk');
  const ok = process.platform === 'win32' && shell.writeShortcutLink(lnk, 'create', {
    target: process.execPath, args: `"${app.getAppPath()}"`, cwd: app.getAppPath(), description: APP_NAME,
    icon: path.join(__dirname, 'build', 'icon.ico'), iconIndex: 0, appUserModelId: 'com.wavelength.player',
  });
  console.log(ok ? `Created ${lnk}\nFind "Wavelength (dev)" in the Start menu, right-click it and choose Pin to taskbar.` : 'Could not create the shortcut.');
}

// two instances would share one data folder (library.json, settings.json) and fight over the Chromium profile lock
const gotLock = makeShortcut || process.env.AV_DATA ? true : app.requestSingleInstanceLock(); // AV_DATA = throwaway test profile: may run beside the real app
if (!gotLock) app.quit();
app.on('second-instance', () => {
  if (!win) return;
  if (win.isMinimized()) win.restore();
  win.focus();
});

// the renderer only ever shows our own local page: no navigation away from it, and no permission prompts
function lockDown(wc) {
  wc.setWindowOpenHandler(({ url }) => {
    if (/^https?:/.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  wc.on('will-navigate', (e) => e.preventDefault());
  wc.on('will-attach-webview', (e) => e.preventDefault());
}

app.whenReady().then(async () => {
  if (!gotLock) return;
  if (makeShortcut) { writeDevShortcut(); app.quit(); return; }
  // the one thing the player may ask for is system audio (live mode), and only from the main window
  const mainWindowOnly = (wc) => !!win && wc === win.webContents;
  session.defaultSession.setPermissionRequestHandler((wc, perm, cb) => cb(perm === 'display-capture' && mainWindowOnly(wc)));
  session.defaultSession.setPermissionCheckHandler((wc, perm) => perm === 'display-capture' && mainWindowOnly(wc));
  // live mode listens to whatever the PC plays: system loopback audio. getDisplayMedia insists on a video track, so it
  // gets our own page as the picture and the renderer stops that track straight away.
  session.defaultSession.setDisplayMediaRequestHandler((request, cb) => {
    const ok = !!win && !!request.frame && electronWebContents.fromFrame(request.frame) === win.webContents;
    cb(ok && request.audioRequested ? { video: request.frame, audio: 'loopback' } : null);
  });
  app.setAppUserModelId('com.wavelength.player');
  mm = await import('music-metadata');
  dataDir = app.getPath('userData');
  await fsp.mkdir(dataDir, { recursive: true });
  settings = { ...settings, ...(await readJson('settings.json', null) ?? { folders: [app.getPath('music')] }) };
  cache = new Map(await readJson('library.json', []));
  rebuildIndex();

  protocol.handle('media', async (req) => {
    const u = new URL(req.url);
    const cors = { 'Access-Control-Allow-Origin': '*' };
    if (u.hostname === 'track') {
      const t = byId.get(u.pathname.slice(1));
      if (!t) return new Response('', { status: 404, headers: cors });
      return serveAudio(t.path, req.headers.get('range'));
    }
    if (u.hostname === 'art') {
      const key = u.pathname.slice(1);
      const buf = isArtKey(key) ? await getArt(key) : null;
      if (!buf) return new Response('', { status: 404, headers: cors });
      const etag = '"' + sha(buf.toString('latin1', 0, 4096) + buf.length).slice(0, 16) + '"';
      const h = { ...cors, 'Cache-Control': 'no-cache', ETag: etag }; // revalidate, so changed art isn't stuck in the HTTP cache
      if (req.headers.get('if-none-match') === etag) return new Response(null, { status: 304, headers: h });
      return new Response(buf, { headers: { ...h, 'Content-Type': sniffMime(buf) } });
    }
    return new Response('', { status: 404 });
  });

  ipcMain.handle('library:get', () => ({ tracks, settings }));
  ipcMain.handle('library:scan', (e) => scanLibrary(e.sender));
  ipcMain.handle('folders:add', async () => {
    const r = await dialog.showOpenDialog(win, { properties: ['openDirectory', 'multiSelections'] });
    if (r.canceled) return settings;
    settings.folders = [...new Set([...settings.folders, ...r.filePaths])];
    await saveSettings();
    return settings;
  });
  ipcMain.handle('folders:remove', async (_e, f) => {
    settings.folders = settings.folders.filter((x) => x !== f);
    await saveSettings();
    return settings;
  });
  ipcMain.handle('settings:set', async (_e, key, value) => {
    if (key === 'onlineLyrics') settings.onlineLyrics = !!value;
    if (key === 'autoDisplay') settings.autoDisplay = !!value;
    if (key === 'edgeLights') settings.edgeLights = !!value;
    if (key === 'edgeColor') settings.edgeColor = value === 'rainbow' ? 'rainbow' : 'art';
    await saveSettings();
    return settings;
  });
  ipcMain.handle('data:get', (_e, name) => (DATA_FILES.has(name) ? (dataPending.has(name) ? dataPending.get(name) : readJson(name + '.json', null)) : null));
  ipcMain.on('data:set', (_e, name, value) => { if (DATA_FILES.has(name)) saveData(name, value); });
  ipcMain.handle('display:open', () => openDisplay());
  ipcMain.handle('display:close', closeDisplay);
  ipcMain.on('mirror:send', (_e, msg) => displayWin?.webContents.send('mirror:recv', msg));
  ipcMain.on('mirror:request', () => win?.webContents.send('mirror:request'));
  ipcMain.on('playing:set', (_e, on) => setPlaying(!!on));
  screen.on('display-removed', () => { if (displayWin && !secondScreen()) closeDisplay(); else notifyDisplay(); });
  screen.on('display-added', () => { if (settings.autoDisplay) openDisplay(); else notifyDisplay(); });
  ipcMain.handle('lyrics:live', (_e, meta) => getLiveLyrics(meta));
  ipcMain.handle('live:start', (e) => {
    const sender = e.sender;
    const send = (s) => { if (!sender.isDestroyed()) sender.send('live:now', s); };
    return nowPlaying.start(send, () => send({ error: true }));
  });
  ipcMain.on('live:stop', () => nowPlaying.stop());
  ipcMain.on('live:cmd', (_e, cmd, arg) => nowPlaying.command(String(cmd), +arg));
  ipcMain.handle('lyrics:get', (_e, id) => getLyrics(id));
  ipcMain.handle('lyrics:retry', (_e, id) => getLyrics(id, true));
  ipcMain.handle('lyrics:search', async (_e, title, artist) => {
    try { return { list: await searchLrclib(String(title || '').trim(), String(artist || '').trim()) }; } catch { return { error: 'network' }; }
  });
  ipcMain.handle('lyrics:pick', async (_e, id, hitId) => {
    const hit = candidates.get(hitId);
    const result = hit && byId.has(id) ? hitToResult(hit, 'LRCLIB (your pick)') : null;
    if (!result || result.instrumental) return null;
    await saveUserLyrics(id, result);
    return { ...result, user: true };
  });
  ipcMain.handle('lyrics:save', async (_e, id, text) => {
    if (!byId.has(id)) return null;
    const result = fromLrcText(String(text || ''), 'Added by you');
    if (!result) return null;
    await saveUserLyrics(id, result);
    return { ...result, user: true };
  });
  ipcMain.handle('lyrics:clear', async (_e, id) => {
    await fsp.rm(file(userFile(id)), { force: true });
    return getLyrics(id);
  });
  ipcMain.handle('lyrics:file', async () => {
    const r = await dialog.showOpenDialog(win, { properties: ['openFile'], filters: [{ name: 'Lyrics', extensions: ['lrc', 'txt'] }] });
    if (r.canceled || !r.filePaths[0]) return null;
    try { return (await fsp.readFile(r.filePaths[0], 'utf8')).replace(/^\uFEFF/, ''); } catch { return null; }
  });
  ipcMain.handle('lyrics:status', lyricsStatus);
  ipcMain.handle('lyrics:scan', (e) => { scanLyrics(e.sender); return true; });
  ipcMain.on('lyrics:scan-stop', () => { if (lyScan) lyScan.stop = true; });
  ipcMain.handle('reveal', (_e, id) => { const t = byId.get(id); if (t) shell.showItemInFolder(t.path); });

  native.init();
  createWindow();
  app.on('activate', () => { if (!BrowserWindow.getAllWindows().length) createWindow(); });
});

app.on('before-quit', () => { nowPlaying.stop(); for (const n of [...dataPending.keys()]) flushData(n); });
app.on('window-all-closed', () => app.quit());
