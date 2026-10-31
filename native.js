// Windows shell integration: Mica backdrop, taskbar thumbnail buttons + progress, tray icon, jump list,
// and "open with" / command-line handling. main.js wires this in with three small hooks.
const { app, BrowserWindow, Tray, Menu, nativeImage, ipcMain, dialog, systemPreferences } = require('electron');
const path = require('path');
const os = require('os');

const AUDIO_EXT = /\.(mp3|flac|m4a|aac|ogg|opus|wav|wma)$/i;
const CMDS = ['play', 'pause', 'toggle', 'next', 'prev'];

// Windows 11 22621+ is where backgroundMaterial works; older builds keep the solid background
const MICA = process.platform === 'win32' && parseInt(os.release().split('.')[2], 10) >= 22621;

let win = null;
let tray = null;
let quitting = false;

// off by default: closing the window quits. When on, closing while music plays hides the window to the tray instead.
const prefsFile = () => path.join(app.getPath('userData'), 'native.json');
let keepInTray = false;
try { keepInTray = !!JSON.parse(require('fs').readFileSync(prefsFile(), 'utf8')).keepInTray; } catch { /* first run */ }
const setKeepInTray = (v) => {
  keepInTray = !!v;
  try { require('fs').writeFileSync(prefsFile(), JSON.stringify({ keepInTray })); } catch { /* not persisted this time */ }
  paintTray();
};
let state = { playing: false, title: '', artist: '', cur: 0, dur: 0 };
let host = { byPath: () => null, addFolder: async () => {} };
let pendingOpen = null; // a command or file from argv that arrived before the window was ready

// ---------- icons (drawn at runtime so there are no extra assets to ship) ----------

const inPoly = (x, y, p) => {
  let c = false;
  for (let i = 0, j = p.length - 1; i < p.length; j = i++) {
    if ((p[i][1] > y) !== (p[j][1] > y) && x < ((p[j][0] - p[i][0]) * (y - p[i][1])) / (p[j][1] - p[i][1]) + p[i][0]) c = !c;
  }
  return c;
};

function drawIcon(shapes, size = 32) {
  const buf = Buffer.alloc(size * size * 4);
  const S = 4; // 4x4 supersampling for smooth edges
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let hit = 0;
      for (let sy = 0; sy < S; sy++) for (let sx = 0; sx < S; sx++) {
        const px = ((x + (sx + .5) / S) / size) * 24, py = ((y + (sy + .5) / S) / size) * 24;
        if (shapes.some((p) => inPoly(px, py, p))) hit++;
      }
      const a = Math.round((hit / (S * S)) * 255), o = (y * size + x) * 4;
      buf[o] = buf[o + 1] = buf[o + 2] = 255; // BGRA white
      buf[o + 3] = a;
    }
  }
  return nativeImage.createFromBitmap(buf, { width: size, height: size });
}

const rect = (x, y, w, h) => [[x, y], [x + w, y], [x + w, y + h], [x, y + h]];
const SHAPES = {
  play: [[[8, 5], [20, 12], [8, 19]]],
  pause: [rect(6.5, 5, 3.6, 14), rect(13.9, 5, 3.6, 14)],
  next: [[[4, 5.5], [14, 12], [4, 18.5]], rect(15.5, 5, 2.6, 14)],
  prev: [[[20, 5.5], [10, 12], [20, 18.5]], rect(5.9, 5, 2.6, 14)],
};
const icons = {};
const icon = (name) => (icons[name] ||= drawIcon(SHAPES[name]));

// ---------- commands to the renderer ----------

const send = (cmd) => { if (win && !win.isDestroyed()) win.webContents.send('native:cmd', cmd); };

function showWindow() {
  if (!win || win.isDestroyed()) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

// ---------- taskbar ----------

function paintTaskbar() {
  try { paintTaskbarNow(); } catch (e) { console.error('taskbar:', e.message); } // shell polish must never break the window
}

function paintTaskbarNow() {
  if (!win || win.isDestroyed()) return;
  const { playing, cur, dur } = state;
  win.setThumbarButtons([
    { tooltip: 'Previous', icon: icon('prev'), click: () => send('prev') },
    { tooltip: playing ? 'Pause' : 'Play', icon: icon(playing ? 'pause' : 'play'), click: () => send('toggle') },
    { tooltip: 'Next', icon: icon('next'), click: () => send('next') },
  ]);
  win.setProgressBar(dur > 0 && (playing || cur > 0) ? Math.min(1, cur / dur) : -1, { mode: playing ? 'normal' : 'paused' });
  win.setThumbnailToolTip(state.title ? `${state.title}${state.artist ? ' — ' + state.artist : ''}` : 'Wavelength');
}

// ---------- mini player ----------
// A small always-on-top window with the essentials. The full player keeps running (hidden) and owns the audio.

let mini = null;

function pushMini() {
  if (mini && !mini.isDestroyed() && !mini.webContents.isLoading()) mini.webContents.send('mini:state', state);
}

function openMini() {
  if (mini && !mini.isDestroyed()) { mini.show(); return; }
  const wa = require('electron').screen.getDisplayMatching(win ? win.getBounds() : { x: 0, y: 0, width: 1, height: 1 }).workArea;
  mini = new BrowserWindow({
    width: 380, height: 112, x: wa.x + wa.width - 380 - 16, y: wa.y + wa.height - 112 - 16, useContentSize: true,
    frame: false, resizable: false, maximizable: false, fullscreenable: false, alwaysOnTop: true,
    backgroundColor: '#12121a', title: 'Wavelength', icon: path.join(__dirname, 'build', 'icon.png'),
    webPreferences: { preload: path.join(__dirname, 'mini-preload.js'), contextIsolation: true, sandbox: true, backgroundThrottling: false },
  });
  mini.setMenuBarVisibility(false);
  mini.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  mini.webContents.on('will-navigate', (e) => e.preventDefault());
  mini.webContents.on('did-finish-load', pushMini);
  mini.on('closed', () => { mini = null; if (!quitting) showWindow(); }); // closing the mini player brings the full one back
  mini.loadFile(path.join(__dirname, 'renderer', 'mini.html'));
  if (win && !win.isDestroyed()) win.hide();
}

// ---------- library folder watching ----------
// Dropping files into a library folder rescans it (after a quiet 5 s, so a big copy settles first).

let watchers = [];
let watchKey = null;
let rescanTimer = null;

function armWatchers() {
  const fs = require('fs');
  let folders = [];
  try { folders = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'settings.json'), 'utf8')).folders || []; } catch { /* no settings yet */ }
  const key = folders.join('|');
  if (key === watchKey) return;
  watchKey = key;
  watchers.forEach((w) => w.close());
  watchers = [];
  for (const f of folders) {
    try {
      watchers.push(fs.watch(f, { recursive: true }, (_ev, name) => {
        if (!name || AUDIO_EXT.test(name) || !path.extname(name)) queueRescan(); // audio files, or a folder created / renamed / removed
      }).on('error', () => {}));
    } catch { /* folder missing or unwatchable: skip it */ }
  }
}

function queueRescan() {
  clearTimeout(rescanTimer);
  rescanTimer = setTimeout(() => {
    if (win && !win.isDestroyed() && win.webContents.debugger.isAttached()) win.webContents.debugger.sendCommand('Runtime.evaluate', { expression: 'window.__rescan && window.__rescan()' }).catch(() => {});
  }, 5000);
}

// ---------- tray ----------

function buildTray() {
  const img = nativeImage.createFromPath(path.join(__dirname, 'build', 'icon.png')).resize({ width: 16, height: 16 });
  tray = new Tray(img);
  tray.on('click', () => (win && win.isVisible() && !win.isMinimized() ? win.hide() : showWindow()));
  paintTray();
}

function paintTray() {
  if (!tray) return;
  tray.setToolTip(state.title ? `${state.title}${state.artist ? ' — ' + state.artist : ''}` : 'Wavelength');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: state.title || 'Nothing playing', enabled: false },
    { type: 'separator' },
    { label: state.playing ? 'Pause' : 'Play', click: () => send('toggle') },
    { label: 'Next', click: () => send('next') },
    { label: 'Previous', click: () => send('prev') },
    { type: 'separator' },
    { label: 'Mini player', click: openMini },
    { label: 'Keep playing when window is closed', type: 'checkbox', checked: keepInTray, click: (i) => setKeepInTray(i.checked) },
    { label: 'Show Wavelength', click: showWindow },
    { label: 'Quit', click: () => { quitting = true; app.quit(); } },
  ]));
}

// ---------- jump list: right-click the taskbar icon ----------

function buildJumpList() {
  if (process.platform !== 'win32' || !app.isPackaged) return; // unpackaged, the launcher is electron.exe, so the entries would run the wrong program
  const task = (title, arg) => ({ type: 'task', title, program: process.execPath, args: `--cmd=${arg}`, iconPath: process.execPath, iconIndex: 0, description: title });
  try {
    app.setJumpList([{ type: 'tasks', items: [task('Play / Pause', 'toggle'), task('Next track', 'next'), task('Previous track', 'prev')] }]);
  } catch { /* jump lists are optional */ }
}

// ---------- argv: "Open with", file associations, jump-list tasks ----------

function parseArgv(argv) {
  const out = { cmd: null, file: null };
  for (const a of argv.slice(app.isPackaged ? 1 : 2)) {
    const m = /^--cmd=(\w+)$/.exec(a);
    if (m && CMDS.includes(m[1])) out.cmd = m[1];
    else if (!a.startsWith('-') && AUDIO_EXT.test(a)) out.file = a;
  }
  return out;
}

function handleArgs(argv) {
  const { cmd, file } = parseArgv(argv);
  if (!cmd && !file) return;
  if (!win || win.isDestroyed() || win.webContents.isLoading()) pendingOpen = { cmd, file };
  else run({ cmd, file });
}

async function run({ cmd, file }) {
  if (cmd) send(cmd);
  if (!file) return;
  showWindow();
  let t = host.byPath(file);
  if (!t) {
    const folder = path.dirname(file);
    const r = await dialog.showMessageBox(win, {
      type: 'question', buttons: ['Add folder', 'Cancel'], defaultId: 0, cancelId: 1,
      message: 'That song isn’t in your library yet.',
      detail: `Add “${folder}” to your library so it can play?`,
    });
    if (r.response !== 0) return;
    await host.addFolder(folder);
    t = host.byPath(file);
    if (t) { // the renderer loaded its library at startup, so reload it to pick up the new folder
      const id = t.id;
      win.webContents.once('did-finish-load', () => win.webContents.send('native:play', id));
      win.webContents.reload();
    }
    return;
  }
  win.webContents.send('native:play', t.id);
}

// ---------- Mica ----------

// The page paints its own opaque backdrop; with Mica on, thin it out so the wallpaper tint shows through.
const MICA_CSS = `
  html, body { background: transparent !important; }
  .bg { background: radial-gradient(120% 90% at 20% 0%, rgba(var(--accent-rgb), .22), transparent 60%) !important; }
  .bg-layer.on { opacity: .5 !important; }
  .bg-shade { background: linear-gradient(180deg, rgba(5, 5, 10, .12), rgba(5, 5, 10, .34)) !important; }
`;

function accentCss() {
  try {
    const hex = systemPreferences.getAccentColor(); // RRGGBBAA
    if (!/^[0-9a-f]{8}$/i.test(hex)) return '';
    const [r, g, b] = [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16));
    // lift dark accents so they stay readable on the dark UI
    const lift = (c) => Math.round(c + (255 - c) * 0.25);
    return `:root { --accent: rgb(${lift(r)}, ${lift(g)}, ${lift(b)}); --accent-rgb: ${lift(r)}, ${lift(g)}, ${lift(b)}; }`;
  } catch { return ''; }
}

// ---------- public hooks ----------

// extra BrowserWindow options for the main window
function windowOptions() {
  return MICA ? { backgroundMaterial: 'mica', backgroundColor: '#00000000' } : {};
}

// Runs the scripts in INJECTED in the page's own world before app.js starts, on every load of the window.
const INJECTED = ['record.js', 'audiofx.js', 'shell.js'];

// ReplayGain from the file's tags, for audiofx.js. Library entries are looked up in library.json (main.js writes it
// after every scan), so no hook into main.js's own track index is needed.
let libCache = { mtime: 0, byId: new Map() };
function trackPath(id) {
  const fs = require('fs');
  const f = path.join(app.getPath('userData'), 'library.json');
  try {
    const m = fs.statSync(f).mtimeMs;
    if (m !== libCache.mtime) {
      const byId = new Map();
      for (const [p, c] of JSON.parse(fs.readFileSync(f, 'utf8'))) if (c?.track?.id) byId.set(c.track.id, p);
      libCache = { mtime: m, byId };
    }
  } catch { /* no library yet */ }
  return libCache.byId.get(id) || null;
}

let mm;
async function replayGainDb(id) {
  const p = /^[0-9a-f]{16}$/.test(id) ? trackPath(id) : null;
  if (!p) return null;
  try {
    mm ||= await import('music-metadata');
    const c = (await mm.parseFile(p, { skipCovers: true })).common;
    const g = c.replaygain_track_gain?.dB ?? c.replaygain_album_gain?.dB;
    return Number.isFinite(g) ? Math.max(-15, Math.min(12, g)) : null;
  } catch { return null; }
}

function injectPageScripts(w) {
  try {
    const fs = require('fs');
    const dbg = w.webContents.debugger;
    dbg.attach('1.3');
    // page -> main calls: window.__wlNative(json); main answers by calling window.__wlReply(obj)
    dbg.on('message', async (_e, method, params) => {
      if (method !== 'Runtime.bindingCalled' || params.name !== '__wlNative') return;
      let msg;
      try { msg = JSON.parse(params.payload); } catch { return; }
      if (msg.op === 'mini') { openMini(); return; }
      if (msg.op === 'rg') {
        const db = await replayGainDb(String(msg.id));
        const reply = JSON.stringify({ op: 'rg', id: msg.id, db });
        if (!w.isDestroyed()) dbg.sendCommand('Runtime.evaluate', { expression: `window.__wlReply && window.__wlReply(${reply})` }).catch(() => {});
      }
    });
    dbg.sendCommand('Page.enable').catch(() => {});
    dbg.sendCommand('Runtime.enable').catch(() => {}); // bindingCalled events only arrive while the domain is enabled
    dbg.sendCommand('Runtime.addBinding', { name: '__wlNative' }).catch(() => {});
    for (const name of INJECTED) {
      const source = fs.readFileSync(path.join(__dirname, 'renderer', name), 'utf8');
      dbg.sendCommand('Page.addScriptToEvaluateOnNewDocument', { source }).catch(() => {});
    }
  } catch { /* the app works without these extras */ }
}

function attach(w, hostApi) {
  win = w;
  host = { ...host, ...hostApi };
  injectPageScripts(w);
  w.webContents.on('did-finish-load', () => {
    const css = (MICA ? MICA_CSS : '') + accentCss();
    if (css) w.webContents.insertCSS(css).catch(() => {});
    paintTaskbar();
    if (pendingOpen) { const p = pendingOpen; pendingOpen = null; run(p); }
  });
  // with "keep playing" on, closing while music plays tucks the window into the tray
  w.on('close', (e) => {
    if (quitting || !keepInTray || !state.playing) return;
    e.preventDefault();
    w.hide();
  });
  w.on('session-end', () => { quitting = true; });
  w.on('closed', () => { win = null; });
  if (!tray) buildTray();
}

function init() {
  app.on('before-quit', () => { quitting = true; });
  app.on('second-instance', (_e, argv) => handleArgs(argv));
  ipcMain.on('native:state', (_e, s) => {
    const was = state;
    state = { playing: !!s.playing, title: String(s.title || ''), artist: String(s.artist || ''), cur: +s.cur || 0, dur: +s.dur || 0, art: String(s.art).startsWith('media://art/') ? s.art : '' };
    paintTaskbar();
    pushMini();
    if (was.playing !== state.playing || was.title !== state.title) paintTray();
  });
  ipcMain.on('mini:cmd', (_e, c) => { if (CMDS.includes(c) || (c && Number.isFinite(c.seek))) send(c); });
  ipcMain.on('mini:expand', () => { if (mini && !mini.isDestroyed()) mini.close(); });
  armWatchers();
  setInterval(armWatchers, 15000); // picks up folders added or removed in Settings
  buildJumpList();
  pendingOpen = null;
  const first = parseArgv(process.argv);
  if (first.cmd || first.file) pendingOpen = first;
}

module.exports = { init, attach, windowOptions, handleArgs };
