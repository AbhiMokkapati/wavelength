const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('api', {
  getLibrary: () => ipcRenderer.invoke('library:get'),
  scan: () => ipcRenderer.invoke('library:scan'),
  addFolder: () => ipcRenderer.invoke('folders:add'),
  removeFolder: (f) => ipcRenderer.invoke('folders:remove', f),
  setSetting: (k, v) => ipcRenderer.invoke('settings:set', k, v),
  getLiveLyrics: (meta) => ipcRenderer.invoke('lyrics:live', meta),
  liveStart: () => ipcRenderer.invoke('live:start'),
  liveStop: () => ipcRenderer.send('live:stop'),
  liveCmd: (cmd, arg) => ipcRenderer.send('live:cmd', cmd, arg),
  onLiveNow: (cb) => ipcRenderer.on('live:now', (_e, s) => cb(s)),
  getLyrics: (id) => ipcRenderer.invoke('lyrics:get', id),
  retryLyrics: (id) => ipcRenderer.invoke('lyrics:retry', id),
  searchLyrics: (title, artist) => ipcRenderer.invoke('lyrics:search', title, artist),
  pickLyrics: (id, hitId) => ipcRenderer.invoke('lyrics:pick', id, hitId),
  saveLyrics: (id, text) => ipcRenderer.invoke('lyrics:save', id, text),
  clearLyrics: (id) => ipcRenderer.invoke('lyrics:clear', id),
  lyricsFile: () => ipcRenderer.invoke('lyrics:file'),
  lyricsStatus: () => ipcRenderer.invoke('lyrics:status'),
  scanLyrics: () => ipcRenderer.invoke('lyrics:scan'),
  stopLyricsScan: () => ipcRenderer.send('lyrics:scan-stop'),
  onLyricsProgress: (cb) => ipcRenderer.on('lyrics:progress', (_e, p) => cb(p)),
  dataGet: (name) => ipcRenderer.invoke('data:get', name),
  dataSet: (name, v) => ipcRenderer.send('data:set', name, v),
  reveal: (id) => ipcRenderer.invoke('reveal', id),
  onScan: (cb) => ipcRenderer.on('scan:progress', (_e, p) => cb(p)),

  setPlaying: (on) => ipcRenderer.send('playing:set', on),
  openDisplay: () => ipcRenderer.invoke('display:open'),
  closeDisplay: () => ipcRenderer.invoke('display:close'),
  onDisplayChanged: (cb) => ipcRenderer.on('display:changed', (_e, s) => cb(s)),
  mirrorSend: (msg) => ipcRenderer.send('mirror:send', msg),
  mirrorRequest: () => ipcRenderer.send('mirror:request'),
  onMirror: (cb) => ipcRenderer.on('mirror:recv', (_e, m) => cb(m)),
  onMirrorRequest: (cb) => ipcRenderer.on('mirror:request', () => cb()),
});

// Windows shell bridge (see native.js). The isolated preload world shares the page's DOM, so it drives the existing
// transport buttons and reads playback state from the DOM instead of needing hooks inside app.js.
if (!new URLSearchParams(location.search).has('display')) {
  const $ = (s) => document.querySelector(s);
  const click = (s) => $(s)?.click();

  ipcRenderer.on('native:cmd', (_e, cmd) => {
    if (cmd && typeof cmd === 'object') { // { seek: 0..1 } from the mini player
      const seek = $('#seek');
      if (seek && Number.isFinite(cmd.seek)) { seek.value = Math.max(0, Math.min(1, cmd.seek)) * 1000; seek.dispatchEvent(new Event('input', { bubbles: true })); }
      return;
    }
    const paused = document.body.classList.contains('paused');
    if (cmd === 'next') click('#bNext');
    else if (cmd === 'prev') click('#bPrev');
    else if (cmd === 'toggle' || (cmd === 'play' && paused) || (cmd === 'pause' && !paused)) click('#bPlay');
  });

  // "Open with": show the full song list, then click the row like a person would
  ipcRenderer.on('native:play', (_e, id) => {
    const search = $('#search');
    if (search && search.value) { search.value = ''; search.dispatchEvent(new Event('input', { bubbles: true })); }
    click('[data-view="songs"]');
    let tries = 0;
    const timer = setInterval(() => {
      const row = [...document.querySelectorAll('.row')].find((r) => r.dataset.id === id);
      if (row) { clearInterval(timer); row.scrollIntoView({ block: 'center' }); row.click(); }
      else if (++tries > 40) clearInterval(timer);
    }, 250);
  });

  let last = '';
  const push = () => {
    const decks = [$('#audio'), $('#audio2')].filter(Boolean);
    const el = decks.find((a) => !a.paused) || decks.find((a) => a.currentTime > 0) || decks[0];
    const title = $('#pTitle')?.textContent || '';
    // in live mode the clock belongs to another player: the app's own time labels are the only copy of it here
    const live = document.body.classList.contains('live');
    const secs = (s) => { const m = /^(\d+):(\d{2})$/.exec(s || ''); return m ? +m[1] * 60 + +m[2] : 0; };
    const s = {
      playing: !document.body.classList.contains('paused') && !!title && title !== 'Nothing playing',
      title: title === 'Nothing playing' ? '' : title,
      artist: ($('#pSub')?.textContent || '').split(' · ')[0],
      cur: live ? secs($('#tCur')?.textContent) : Math.floor(el?.currentTime || 0),
      dur: live ? secs($('#tDur')?.textContent) : Math.floor(el?.duration || 0) || 0,
      art: !live && title && title !== 'Nothing playing' ? $('#pArt')?.src || '' : '',
    };
    const key = JSON.stringify(s);
    if (key !== last) { last = key; ipcRenderer.send('native:state', s); }
  };
  window.addEventListener('DOMContentLoaded', () => setInterval(push, 500));
}
