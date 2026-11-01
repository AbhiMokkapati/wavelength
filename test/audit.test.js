const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const { writeAtomicSync, writeAtomic, isArtKey } = require('../safe');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'wl-'));

test('atomic write replaces the file and leaves no temp file', async () => {
  const d = tmp(), f = path.join(d, 'playlists.json');
  writeAtomicSync(f, '[1]');
  writeAtomicSync(f, '[1,2]');
  await writeAtomic(f, '[1,2,3]');
  assert.equal(fs.readFileSync(f, 'utf8'), '[1,2,3]');
  assert.deepEqual(fs.readdirSync(d), ['playlists.json']);
});

test('a write that fails midway keeps the previous file intact', () => {
  const d = tmp(), f = path.join(d, 'settings.json');
  writeAtomicSync(f, '{"ok":1}');
  fs.mkdirSync(f + '.tmp'); // temp path unusable -> the write throws before touching the real file
  assert.throws(() => writeAtomicSync(f, '{"ok":2}'));
  assert.equal(fs.readFileSync(f, 'utf8'), '{"ok":1}');
});

test('isArtKey only accepts 16 hex chars (no path traversal into path.join)', () => {
  assert.ok(isArtKey('0123456789abcdef'));
  for (const bad of ['', '..', '..\..\settings', '../x', '0123456789ABCDEF', '0123456789abcde', undefined, null, 5])
    assert.equal(isArtKey(bad), false, String(bad));
});

// Mixes is a browser global; load it the same way the page does
function loadMixes() {
  const win = {};
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../renderer/mixes.js'), 'utf8'), { window: win, Math, Date, Set, Map });
  return win.Mixes;
}
const lib = (n) => Array.from({ length: n }, (_, i) => ({
  id: 'id' + i, title: 't' + i, artist: 'A' + (i % 7), albumArtist: 'A' + (i % 7), album: 'Al' + (i % 5),
  genre: i % 2 ? 'Rock' : 'Pop', year: 1990 + (i % 20), bpm: 0, added: i, artKey: 'k' + (i % 5),
}));

test('Mixes: small library yields none, same day gives same mixes, ids exist in the library', () => {
  const M = loadMixes();
  assert.deepEqual(M.build(lib(5), {}), []);
  const tracks = lib(120), now = Date.UTC(2026, 0, 5);
  const a = M.build(tracks, {}, now), b = M.build(tracks, {}, now);
  assert.ok(a.length > 0);
  assert.deepEqual(a.map((m) => m.tracks.map((t) => t.id)), b.map((m) => m.tracks.map((t) => t.id)));
  const ids = new Set(tracks.map((t) => t.id));
  for (const m of a) for (const t of m.tracks) assert.ok(ids.has(t.id));
});

test('Mixes: skips and plays do not produce NaN taste or crash', () => {
  const M = loadMixes();
  const tracks = lib(60), stats = { id1: { plays: 5, last: 1 }, id2: { skips: 9 } };
  assert.doesNotThrow(() => M.build(tracks, stats, Date.UTC(2026, 0, 5)));
});

test('now-playing bridge: only whitelisted, bounded fields reach the renderer', () => {
  const { clean } = require('../nowplaying');
  assert.deepEqual(clean({ none: true }), { none: true });
  assert.deepEqual(clean({ error: 'boom' }), { error: true });
  assert.equal(clean('nope'), null);
  const ok = clean({ key: 'k', app: 'Chrome', title: 'T', artist: 'A', album: 'B', playing: 1, pos: 12.5, dur: 200, age: 3, extra: 'dropped', art: 'data:image/png;base64,AAAA' });
  assert.equal(ok.extra, undefined);
  assert.equal(ok.playing, true);
  assert.equal(ok.art, 'data:image/png;base64,AAAA');
  // art that is not a plain base64 image, a hostile string, and absurd numbers are all dropped or zeroed
  assert.equal(clean({ title: 'x', art: 'https://evil.example/x.png' }).art, undefined);
  assert.equal(clean({ title: 'x', art: 'data:text/html;base64,AAAA' }).art, undefined);
  const odd = clean({ title: 'x'.repeat(5000), pos: -4, dur: 1e12, age: -1 });
  assert.equal(odd.title.length, 300);
  assert.equal(odd.pos, 0);
  assert.equal(odd.dur, 0);
  assert.equal(odd.age, 0);
});

test('now-playing bridge: player ids become names a person would recognise', () => {
  const { clean } = require('../nowplaying');
  const name = (app) => clean({ title: 't', app }).app;
  assert.equal(name('SpotifyAB.SpotifyMusic_zpdnekdrzrea0!Spotify'), 'Spotify');
  assert.equal(name('Spotify.exe'), 'Spotify');
  assert.equal(name('Chrome'), 'Chrome');
  assert.equal(name('MSEdge'), 'Edge');
  assert.equal(name('SomePlayer.exe'), 'SomePlayer');
});

test('now-playing bridge: commands are limited to a fixed set', () => {
  const cp = require('child_process');
  const real = cp.spawn;
  const calls = [];
  cp.spawn = (...a) => { calls.push(a); return { on() {}, kill() {} }; };
  try {
    delete require.cache[require.resolve('../nowplaying')];
    const np = require('../nowplaying');
    np.command('format-disk', 0);
    np.command('toggle', 0);
    if (process.platform === 'win32') assert.equal(calls.length, 1);
    else assert.equal(calls.length, 0);
  } finally { cp.spawn = real; delete require.cache[require.resolve('../nowplaying')]; }
});
