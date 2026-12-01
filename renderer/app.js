(() => {
  const api = window.api;
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fmt = (s) => { if (!isFinite(s)) return '0:00'; s = Math.floor(s); return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0'); };
  const icon = (n) => `<svg class="ic"><use href="#i-${n}"/></svg>`;
  const artUrl = (t) => (!t ? '' : t.live ? t.artSrc || '' : `media://art/${t.artKey}`);
  const APP = 'Wavelength';
  // the storage key keeps the app's old name so saved volume / shuffle / last song survive the rename
  const store = {
    get() { try { return JSON.parse(localStorage.getItem('spindle') || '{}'); } catch { return {}; } },
    set(p) { try { localStorage.setItem('spindle', JSON.stringify({ ...this.get(), ...p })); } catch { /* storage unavailable */ } },
  };

  const S = {
    tracks: [], byId: new Map(), albums: [], artists: [],
    settings: { folders: [], onlineLyrics: true }, screens: 1,
    view: { type: 'songs' }, q: '', sort: 'title',
    orig: [], queue: [], qi: -1, cur: null,
    shuffle: false, repeat: 'off', playing: false,
    lyrics: null, lyricIdx: -1, viewList: [],
    scanning: false, vizOn: true, tab: 'lyrics',
    lyStat: null, lyScan: null, playlists: [], stats: {}, analysis: {}, mixes: null, mixBump: 0, xfade: 6, autocue: true, smartNext: true, single: false, auto: false, counted: false,
  };

  // The second-screen window loads this same page with ?display=1: no audio, it mirrors the main window's state.
  const DISPLAY = new URLSearchParams(location.search).has('display');
  if (DISPLAY) document.body.classList.add('display');
  const mirror = { t: 0, at: 0, playing: false, bars: null, on: false };
  const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  const send = (msg) => { if (mirror.on && !DISPLAY) api.mirrorSend(msg); };
  // Live mode (see startLive): the app visualises whatever the PC is playing and the song's own player keeps the sound
  // and the clock, so position and length come from that player instead of the <audio> element.
  const LIVE = { on: false, stream: null, src: null, an: null, np: null, at: 0, key: '', timer: 0, loud: 0, quiet: 0, prev: null, off: 0, changedAt: 0, untrusted: false, app: '' };
  const lyOffset = () => (LIVE.on ? LIVE.off : 0); // the listener's own correction to the lyrics timing
  const livePos = () => {
    const n = LIVE.np;
    if (!n || n.none) return 0;
    const p = n.pos + (S.playing ? (performance.now() - LIVE.at) / 1000 : 0);
    return n.dur > 0 ? Math.min(p, n.dur) : p;
  };
  const clock = () => (LIVE.on ? livePos() : audio.currentTime);
  const durNow = () => (LIVE.on ? S.cur?.duration || 0 : audio.duration || 0);
  const curTime = () => (DISPLAY ? mirror.t + (mirror.playing ? (performance.now() - mirror.at) / 1000 : 0) : clock());

  // two decks so one song can fade into the next; `audio` always points at the one the listener is hearing
  const decks = [{ el: $('#audio'), tid: null }, { el: $('#audio2'), tid: null }];
  let audio = decks[0].el;
  const deckOf = (el) => decks.find((d) => d.el === el);
  const idleDeck = () => decks.find((d) => d.el !== audio);
  const main = $('#main');
  document.body.classList.add('paused');

  // art that fails to load (no embedded cover, no folder.jpg) becomes a placeholder
  document.addEventListener('error', (e) => {
    const im = e.target;
    if (im.tagName !== 'IMG') return;
    if (im.id === 'pArt') { im.style.visibility = 'hidden'; return; }
    const ph = document.createElement('div');
    ph.className = 'ph';
    ph.innerHTML = icon(im.dataset.ph || 'songs');
    im.replaceWith(ph);
  }, true);

  // ---------- library index ----------
  function buildIndex() {
    S.byId = new Map();
    const albums = new Map();
    const artists = new Map();
    for (const t of S.tracks) {
      S.byId.set(t.id, t);
      if (t.album) {
        const k = t.album.trim().toLowerCase().replace(/\s+/g, ' '); // same name = same album, whoever the album artist is
        let a = albums.get(k);
        if (!a) albums.set(k, (a = { id: albums.size, name: t.album, artist: t.albumArtist || t.artist, artKey: t.artKey, year: t.year, tracks: [] }));
        a.tracks.push(t);
      }
      const an = t.albumArtist || t.artist || 'Unknown Artist';
      let r = artists.get(an.toLowerCase());
      if (!r) artists.set(an.toLowerCase(), (r = { id: artists.size, name: an, artKey: t.artKey, tracks: [], albums: new Set() }));
      r.tracks.push(t);
      if (t.album) r.albums.add(t.artKey);
    }
    const byDisc = (a, b) => a.disc - b.disc || a.no - b.no || a.title.localeCompare(b.title);
    S.albums = [...albums.values()].sort((a, b) => a.name.localeCompare(b.name));
    S.albums.forEach((a, i) => {
      a.id = i; a.tracks.sort(byDisc);
      const n = new Map();
      for (const t of a.tracks) { const v = t.albumArtist || t.artist; if (v) n.set(v, (n.get(v) || 0) + 1); }
      a.artist = [...n].sort((x, y) => y[1] - x[1])[0]?.[0] || a.artist;
      a.year = a.year || Math.max(0, ...a.tracks.map((t) => t.year || 0));
    });
    S.artists = [...artists.values()].sort((a, b) => a.name.localeCompare(b.name));
    S.artists.forEach((a, i) => { a.id = i; });
  }

  const matches = (t) => {
    if (!S.q) return true;
    const q = S.q.toLowerCase();
    return t.title.toLowerCase().includes(q) || t.artist.toLowerCase().includes(q) || t.album.toLowerCase().includes(q);
  };
  const sorters = {
    title: (a, b) => a.title.localeCompare(b.title),
    artist: (a, b) => (a.artist || '~').localeCompare(b.artist || '~') || a.album.localeCompare(b.album) || a.disc - b.disc || a.no - b.no,
    album: (a, b) => (a.album || '~').localeCompare(b.album || '~') || a.disc - b.disc || a.no - b.no,
    added: (a, b) => b.added - a.added,
  };

  // ---------- views ----------
  function thumb(key, cls = '') {
    return `<img src="media://art/${key}" loading="lazy" decoding="async" alt="" data-ph="songs">`;
  }

  function rowHtml(t, i, showThumb = true, num = null) {
    return `<div class="row${showThumb ? '' : ' no-thumb'}${S.cur?.id === t.id ? ' playing' : ''}" data-id="${t.id}" data-i="${i}" tabindex="0">
      <div class="idx"><span class="idx-n">${num ?? i + 1}</span><span class="eq"><i></i><i></i><i></i></span></div>
      ${showThumb ? `<div class="thumb">${thumb(t.artKey)}</div>` : ''}
      <div class="t"><b>${esc(t.title)}</b><span>${esc(t.artist || 'Unknown Artist')}</span></div>
      <span class="alb">${esc(t.album)}</span>
      <span class="dur">${fmt(t.duration)}</span>
      <button class="more" data-act="menu" title="More (or right-click)" aria-label="More options for ${esc(t.title)}" aria-haspopup="menu">${icon('more')}</button></div>`;
  }

  function emptyLibrary() {
    return `<div class="empty glass"><h2>${S.scanning ? 'Scanning your music…' : 'No music yet'}</h2>
      <p>${S.scanning ? 'Songs appear here as soon as the first scan finishes.' : 'Add the folder where your audio files live.'}</p>
      ${S.scanning ? '' : `<button class="chip glass accent" data-act="add-folder">${icon('folder-plus')}Add music folder</button>`}</div>`;
  }

  function songsView() {
    const list = S.tracks.filter(matches).sort(sorters[S.sort]);
    S.viewList = list;
    if (!S.tracks.length) return emptyLibrary();
    return `<div class="page-h"><h1>Songs</h1><span class="count">${list.length.toLocaleString()} ${S.q ? 'matches' : 'tracks'}</span><span class="spacer"></span>
      <select class="chip glass" id="sort"><option value="title">Sort: Title</option><option value="artist">Sort: Artist</option><option value="album">Sort: Album</option><option value="added">Sort: Recently added</option></select>
      <button class="chip glass accent" data-act="play-all">${icon('play')}Play</button>
      <button class="chip glass" data-act="shuffle-all">${icon('shuffle')}Shuffle</button></div>
      ${store.get().hintSeen ? '' : `<div class="hint-bar glass"><span>Click a song to play it. Right-click or use ⋯ for more options. Press ? for keyboard shortcuts.</span><button class="chip glass sm" data-act="hint-dismiss">Got it</button></div>`}
      <div class="list">${list.map((t, i) => rowHtml(t, i)).join('')}</div>`;
  }

  function albumCard(a) {
    return `<div class="card" data-album="${a.id}" tabindex="0" role="link" aria-label="${esc(a.name)}"><div class="cover">${thumb(a.artKey)}<div class="play" data-act="play-album" data-album="${a.id}">${icon('play')}</div></div>
      <div class="nm">${esc(a.name)}</div><div class="sb">${esc(a.artist || 'Unknown Artist')}${a.year ? ' · ' + a.year : ''}</div></div>`;
  }

  function albumsView() {
    const q = S.q.toLowerCase();
    const list = S.albums.filter((a) => !q || a.name.toLowerCase().includes(q) || a.artist.toLowerCase().includes(q));
    if (!S.tracks.length) return emptyLibrary();
    return `<div class="page-h"><h1>Albums</h1><span class="count">${list.length.toLocaleString()}</span></div><div class="grid">${list.map(albumCard).join('')}</div>`;
  }

  function artistsView() {
    const q = S.q.toLowerCase();
    const list = S.artists.filter((a) => !q || a.name.toLowerCase().includes(q));
    if (!S.tracks.length) return emptyLibrary();
    return `<div class="page-h"><h1>Artists</h1><span class="count">${list.length.toLocaleString()}</span></div><div class="grid">${list.map((a) =>
      `<div class="card round" data-artist="${a.id}" tabindex="0" role="link" aria-label="${esc(a.name)}"><div class="cover">${thumb(a.artKey)}</div><div class="nm">${esc(a.name)}</div><div class="sb">${a.tracks.length} songs</div></div>`).join('')}</div>`;
  }

  function albumView(a) {
    S.viewList = a.tracks;
    const total = a.tracks.reduce((n, t) => n + t.duration, 0);
    return `<a class="back" data-view="albums" tabindex="0" role="link">‹ Albums</a>
      <div class="detail-h"><div class="cover">${thumb(a.artKey)}</div><div><h1>${esc(a.name)}</h1>
      <div class="meta">${esc(a.artist)}${a.year ? ' · ' + a.year : ''} · ${a.tracks.length} songs · ${Math.round(total / 60)} min</div>
      <div class="btns"><button class="chip glass accent" data-act="play-all">${icon('play')}Play</button><button class="chip glass" data-act="shuffle-all">${icon('shuffle')}Shuffle</button></div></div></div>
      <div class="list">${a.tracks.map((t, i) => rowHtml(t, i, false, t.no || i + 1)).join('')}</div>`;
  }

  function artistView(r) {
    const albums = S.albums.filter((a) => a.tracks.some((t) => (t.albumArtist || t.artist || 'Unknown Artist').toLowerCase() === r.name.toLowerCase()));
    S.viewList = r.tracks.slice().sort(sorters.album);
    return `<a class="back" data-view="artists" tabindex="0" role="link">‹ Artists</a>
      <div class="detail-h round"><div class="cover">${thumb(r.artKey)}</div><div><h1>${esc(r.name)}</h1>
      <div class="meta">${r.tracks.length} songs · ${albums.length} albums</div>
      <div class="btns"><button class="chip glass accent" data-act="play-all">${icon('play')}Play</button><button class="chip glass" data-act="shuffle-all">${icon('shuffle')}Shuffle</button></div></div></div>
      ${albums.length ? `<div class="section-t">Albums</div><div class="grid">${albums.map(albumCard).join('')}</div>` : ''}
      <div class="section-t">Songs</div><div class="list">${S.viewList.map((t, i) => rowHtml(t, i)).join('')}</div>`;
  }

  function mosaic(keys) {
    if (!keys.length) return `<div class="ph">${icon('list')}</div>`;
    if (keys.length < 4) return thumb(keys[0]);
    return `<div class="mosaic">${keys.slice(0, 4).map((k) => thumb(k)).join('')}</div>`;
  }
  const plKeys = (p) => [...new Set(p.ids.map((id) => S.byId.get(id)?.artKey).filter(Boolean))].slice(0, 4);
  const plTracks = (p) => p.ids.map((id) => S.byId.get(id)).filter(Boolean);

  function foryouView() {
    if (!S.tracks.length) return emptyLibrary();
    if (!S.mixes) S.mixes = window.Mixes.build(S.tracks, S.stats, Date.now() + S.mixBump * 864e5);
    const head = `<div class="page-h"><h1>For You</h1><span class="count">Mixes made from your own library</span><span class="spacer"></span>
      <button class="chip glass" data-act="remix">${icon('spark')}Refresh</button></div>`;
    if (!S.mixes.length) return head + `<div class="empty glass"><h2>Not enough music yet</h2><p>Add a few more songs and your mixes will show up here.</p></div>`;
    return head + `<div class="grid">${S.mixes.map((m, i) => `<div class="card" data-mix="${i}" tabindex="0" role="link" aria-label="${esc(m.title)}"><div class="cover">${mosaic(m.artKeys)}<div class="play" data-act="play-mix" data-mix="${i}">${icon('play')}</div></div>
      <div class="nm">${esc(m.title)}</div><div class="sb">${esc(m.sub)}</div></div>`).join('')}</div>`;
  }

  function mixView(m) {
    S.viewList = m.tracks;
    const total = m.tracks.reduce((n, t) => n + t.duration, 0);
    return `<a class="back" data-view="foryou" tabindex="0" role="link">‹ For You</a>
      <div class="detail-h"><div class="cover">${mosaic(m.artKeys)}</div><div><h1>${esc(m.title)}</h1>
      <div class="meta">${esc(m.sub)} · ${m.tracks.length} songs · ${Math.round(total / 60)} min</div>
      <div class="btns"><button class="chip glass accent" data-act="play-all">${icon('play')}Play</button><button class="chip glass" data-act="shuffle-all">${icon('shuffle')}Shuffle</button>
      <button class="chip glass" data-act="save-mix">${icon('plus')}Save as playlist</button></div></div></div>
      <div class="list">${m.tracks.map((t, i) => rowHtml(t, i)).join('')}</div>`;
  }

  function playlistsView() {
    const cards = S.playlists.map((p) => `<div class="card" data-playlist="${p.id}" tabindex="0" role="link" aria-label="${esc(p.name)}"><div class="cover">${mosaic(plKeys(p))}<div class="play" data-act="play-playlist" data-playlist="${p.id}">${icon('play')}</div></div>
      <div class="nm">${esc(p.name)}</div><div class="sb">${plTracks(p).length} songs</div></div>`).join('');
    return `<div class="page-h"><h1>Playlists</h1><span class="count">${S.playlists.length}</span><span class="spacer"></span>
      <button class="chip glass accent" data-act="new-playlist">${icon('plus')}New playlist</button></div>
      ${cards ? `<div class="grid">${cards}</div>` : `<div class="empty glass"><h2>No playlists yet</h2><p>Make one here, or use the “⋯” button on any song to add it to a playlist. Your For You mixes can be saved as playlists too.</p></div>`}`;
  }

  function playlistView(p) {
    const list = plTracks(p);
    S.viewList = list;
    const total = list.reduce((n, t) => n + t.duration, 0);
    return `<a class="back" data-view="playlists" tabindex="0" role="link">‹ Playlists</a>
      <div class="detail-h"><div class="cover">${mosaic(plKeys(p))}</div><div><h1>${esc(p.name)}</h1>
      <div class="meta">${list.length} songs · ${Math.round(total / 60)} min</div>
      <div class="btns"><button class="chip glass accent" data-act="play-all">${icon('play')}Play</button><button class="chip glass" data-act="shuffle-all">${icon('shuffle')}Shuffle</button>
      <button class="chip glass" data-act="rename-playlist">Rename</button><button class="chip glass" data-act="delete-playlist">Delete</button></div></div></div>
      ${list.length ? `<div class="list">${list.map((t, i) => rowHtml(t, i)).join('')}</div>` : `<div class="empty glass"><h2>This playlist is empty</h2><p>Use the “⋯” button on any song and pick “${esc(p.name)}”.</p></div>`}`;
  }

  function nowView() {
    return `<div class="now"><section class="np-left">
        <div class="live-bar glass pill" id="liveBar" hidden></div>
        <div class="stage" id="stage">
          <div class="sleeve" id="sleeve"><div id="sleeveArt"></div></div>
          <div class="glow" id="glow"></div>
          <div class="deck glass"></div>
          <canvas id="viz"></canvas>
          <div class="rbox" id="rbox"><div class="platter"></div>
            <div class="rwrap" id="rwrap"><div class="record"><div id="recArt"></div><div class="grooves"></div><div class="spindle"></div></div><div class="sheen"></div></div>
            <div class="pin"></div>
            <div class="tonearm" id="arm"><div class="bar"></div><div class="head"></div><div class="pivot"></div></div></div></div>
        <div class="np-meta" id="npMeta"></div></section>
      <section class="np-side"><div class="tabs glass"><button data-tab="lyrics">Lyrics</button><button data-tab="queue">Up next</button></div>
        <div class="panel" id="lyrics"></div><div class="panel" id="queue" hidden></div><div class="ly-tools" id="lyTools" hidden></div></section></div>`;
  }

  function render() {
    const v = DISPLAY ? { type: 'now' } : S.view;
    main.classList.toggle('now-mode', v.type === 'now');
    const scroll = main.scrollTop;
    if (v.type === 'now') main.innerHTML = nowView();
    else if (v.type === 'songs') main.innerHTML = songsView();
    else if (v.type === 'albums') main.innerHTML = albumsView();
    else if (v.type === 'artists') main.innerHTML = artistsView();
    else if (v.type === 'album') main.innerHTML = albumView(S.albums[v.id]);
    else if (v.type === 'artist') main.innerHTML = artistView(S.artists[v.id]);
    else if (v.type === 'foryou') main.innerHTML = foryouView();
    else if (v.type === 'mix') main.innerHTML = mixView(S.mixes[v.id]);
    else if (v.type === 'playlists') main.innerHTML = playlistsView();
    else if (v.type === 'playlist') main.innerHTML = playlistView(S.playlists.find((x) => x.id === v.id));
    else if (v.type === 'nolyrics') main.innerHTML = noLyricsView();
    const sort = $('#sort');
    if (sort) sort.value = S.sort;
    const base = { album: 'albums', artist: 'artists', mix: 'foryou', playlist: 'playlists', nolyrics: 'songs' }[v.type] || v.type;
    $$('#nav button').forEach((b) => { const on = b.dataset.view === base; b.classList.toggle('on', on); if (on) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current'); });
    $('#bViz').hidden = v.type !== 'now';
    // opening Now Playing slides the record out of its sleeve onto the platter
    if (v.type === 'now') { vizSetup(); paintNow(!!S.cur, true); } else if (v.keepScroll) main.scrollTop = scroll;
  }

  function go(view) {
    const inMain = main.contains(document.activeElement);
    S.view = view;
    main.scrollTop = 0;
    render();
    if (inMain) main.focus({ preventScroll: true }); // the clicked element was replaced: keep keyboard focus in the page
  }

  // ---------- playback ----------
  let ctx, analyser, freq;
  function ensureGraph() {
    if (ctx) return;
    ctx = new AudioContext();
    analyser = ctx.createAnalyser();
    analyser.fftSize = 512;
    analyser.smoothingTimeConstant = 0.8;
    for (const d of decks) {
      d.gain = ctx.createGain();
      d.gain.gain.value = d.el === audio ? 1 : 0;
      ctx.createMediaElementSource(d.el).connect(d.gain);
      d.gain.connect(analyser);
    }
    analyser.connect(ctx.destination);
    freq = new Uint8Array(analyser.frequencyBinCount);
  }
  const setGain = (d, v) => {
    if (!d.gain) return;
    d.gain.gain.cancelScheduledValues(0);
    d.gain.gain.setValueAtTime(v, ctx.currentTime);
  };

  const shuffleArr = (a) => { for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };
  const trackUrl = (t) => `media://track/${t.id}`;

  function buildQueue(curId) {
    const ids = S.orig.slice();
    if (S.shuffle) {
      const rest = shuffleArr(ids.filter((i) => i !== curId));
      S.queue = curId ? [curId, ...rest] : rest;
      S.qi = curId ? 0 : -1;
    } else {
      S.queue = ids;
      S.qi = ids.indexOf(curId);
    }
  }

  function playList(list, startId, { shuffle } = {}) {
    if (!list.length) return;
    if (shuffle != null) { S.shuffle = shuffle; syncModes(); }
    S.single = false; S.auto = false;
    S.orig = list.map((t) => t.id);
    const first = startId || (S.shuffle ? S.orig[Math.floor(Math.random() * S.orig.length)] : S.orig[0]);
    buildQueue(first);
    loadAt(S.queue.indexOf(first), true);
  }

  // ---- play stats (feed the For You mixes) ----
  function noteStat(t, key) {
    const e = S.stats[t.id] || (S.stats[t.id] = {});
    e[key] = (e[key] || 0) + 1;
    if (key === 'plays') e.last = Date.now();
    api.dataSet('stats', S.stats);
  }

  // ---- autocue: skip silent intros/outros once a track has been analysed ----
  // Consecutive tracks of one album (live sets, concept albums) stay gapless: no trimming, no crossfade.
  const seamless = (a, b) => !!(a && b && a.album && a.album === b.album && a.disc === b.disc && b.no === a.no + 1);
  const analysed = (t) => { const a = S.analysis[t.id]; return a && !a.err ? a : null; };
  function cueIn(t, prev) {
    const a = analysed(t);
    return S.autocue && a && !seamless(prev, t) && a.in > 0.3 && a.in <= 12 ? a.in : 0;
  }
  function cueOut(t, next, dur) {
    const a = analysed(t);
    return S.autocue && a && !seamless(t, next) && a.out > dur * 0.5 && a.out < dur ? a.out : dur;
  }

  const aq = new Set();
  const aFailed = new Set(); // not in S.analysis: that object is saved whole, and a saved failure would never be retried
  let aBusy = false;
  function wantAnalysis(t) {
    if (!t || S.analysis[t.id] || aFailed.has(t.id) || aq.has(t.id)) return;
    aq.add(t.id);
    pumpAnalysis();
  }
  async function pumpAnalysis() {
    if (aBusy) return;
    aBusy = true;
    while (aq.size) {
      const id = aq.values().next().value;
      aq.delete(id);
      const t = S.byId.get(id);
      if (!t) continue;
      try {
        // very long files (DJ sets, audiobooks) aren't worth decoding in full
        S.analysis[id] = t.duration > 900 ? { in: 0, out: t.duration, dur: t.duration } : await window.Analysis.analyze(trackUrl(t));
        api.dataSet('analysis', S.analysis);
      } catch { aFailed.add(id); } // memory only, so a later session retries
    }
    aBusy = false;
  }

  let errStreak = 0;
  function loadAt(i, play) {
    const t = S.byId.get(S.queue[i]);
    if (!t) return;
    const prev = S.cur;
    cancelMix();
    S.qi = i;
    S.cur = t;
    deckOf(audio).tid = t.id;
    audio.src = trackUrl(t);
    const cue = cueIn(t, prev);
    if (cue) audio.currentTime = cue;
    if (play) start();
    onTrackChange();
  }

  function start() {
    if (LIVE.on) return api.liveCmd('play');
    ensureGraph();
    ctx.resume();
    audio.play().catch(() => {});
  }
  const pauseNow = () => { if (LIVE.on) return api.liveCmd('pause'); cancelMix(); audio.pause(); };
  const toggle = () => { if (LIVE.on) return api.liveCmd('toggle'); if (!S.cur) return; if (audio.paused) start(); else pauseNow(); };
  function seekTo(sec) {
    if (LIVE.on) { // the other player does the seeking; move our clock now so the bar doesn't wait for its next report
      if (LIVE.np && !LIVE.np.none && LIVE.np.dur > 0) {
        LIVE.np = { ...LIVE.np, pos: sec }; LIVE.at = performance.now();
        clearTimeout(LIVE.seekT); // a drag fires this many times a second, and each command is a process launch
        LIVE.seekT = setTimeout(() => api.liveCmd('seek', sec), 250);
      }
      return;
    }
    if (mix && !mix.swapped) cancelMix(); // dragging back into the outgoing song cancels the blend
    audio.currentTime = sec;
  }

  // Single song with "keep going" on: scan the library for the best-fitting songs and queue them after it.
  function canCurate() { return S.smartNext && (S.single || S.auto) && S.cur && S.tracks.length > 1; }
  function curateMore() {
    const seed = S.byId.get(S.queue[S.queue.length - 1]) || S.cur;
    const picks = window.Mixes.similar(seed, S.tracks, S.stats, new Set(S.queue));
    if (!picks.length) { S.single = S.auto = false; return false; } // library exhausted: stop asking
    for (const t of picks) { S.queue.push(t.id); S.orig.push(t.id); }
    S.single = false; S.auto = true;
    paintQueue();
    return true;
  }
  function playOnly(id) {
    S.single = true; S.auto = false;
    S.orig = [id]; S.queue = [id]; S.qi = 0;
    loadAt(0, true);
    toast(S.smartNext ? 'Playing this song, then similar ones from your library' : 'Playing this song only');
  }

  function nextIndex() {
    if (!S.queue.length) return -1;
    if (S.qi + 1 >= S.queue.length ? canCurate() : S.auto && S.smartNext && S.qi + 3 >= S.queue.length) curateMore(); // keep the curated list topped up
    if (S.qi + 1 < S.queue.length) return S.qi + 1;
    return S.repeat === 'all' && !S.shuffle ? 0 : -1;
  }

  function next(auto = false) {
    if (LIVE.on) { if (!auto) api.liveCmd('next'); return; }
    if (!S.queue.length) return;
    if (auto && S.repeat === 'one') { audio.currentTime = 0; start(); return; }
    if (!auto && S.cur && !S.counted && audio.currentTime < 20) noteStat(S.cur, 'skips');
    if (S.qi + 1 >= S.queue.length && canCurate()) curateMore();
    if (S.qi + 1 < S.queue.length) return loadAt(S.qi + 1, true);
    if (S.repeat === 'all') { if (S.shuffle) buildQueue(null); return loadAt(0, true); }
    if (auto) { audio.pause(); audio.currentTime = 0; }
  }
  function prev() {
    if (LIVE.on) return api.liveCmd('prev');
    if (!S.queue.length) return;
    if (audio.currentTime > 3 || S.qi === 0) { seekTo(0); return; }
    loadAt(S.qi - 1, !audio.paused || S.playing);
  }

  // ---- crossfade between the two decks ----
  let mix = null;
  function prepareNext(ni) {
    const t = S.byId.get(S.queue[ni]);
    const d = idleDeck();
    if (!t || d.tid === t.id) return;
    d.tid = t.id;
    d.err = false;
    d.el.src = trackUrl(t);
  }

  const seekDeck = (el, t) => new Promise((res) => {
    const done = () => { el.removeEventListener('seeked', done); clearTimeout(to); res(); };
    const to = setTimeout(done, 900);
    el.addEventListener('seeked', done);
    el.currentTime = t;
  });
  const EQ_N = 64;
  const upCurve = new Float32Array(EQ_N), downCurve = new Float32Array(EQ_N);
  for (let i = 0; i < EQ_N; i++) { const x = (i / (EQ_N - 1)) * Math.PI / 2; upCurve[i] = Math.sin(x); downCurve[i] = Math.cos(x); } // equal power

  // The incoming deck is cued and already playing (silent) before the fade is scheduled, so the fade-in starts on real
  // audio instead of on whatever the decoder happened to be doing; length is measured against the song's real end.
  async function startMix(ni, xf, lead = 0.05) {
    const t = S.byId.get(S.queue[ni]);
    const to = idleDeck(), from = deckOf(audio);
    if (!t || to.err) return;
    if (to.tid !== t.id) { prepareNext(ni); return; }
    if (to.el.readyState < 2) return; // still buffering: the timer tries again shortly
    ensureGraph();
    ctx.resume();
    const cue = cueIn(t, S.cur);
    const m = mix = { from, to, ni, swapped: false };
    if (xf < 0.1) { // gapless hand-over: no time for a silent pre-roll
      if (cue && Math.abs(to.el.currentTime - cue) > 0.3) to.el.currentTime = cue;
      to.el.volume = audio.volume;
      scheduleFade(m, ctx.currentTime + lead, xf);
      to.el.play().catch(() => {});
      return;
    }
    if (cue && Math.abs(to.el.currentTime - cue) > 0.3) await seekDeck(to.el, cue);
    if (mix !== m) return;
    setGain(to, 0);
    to.el.volume = audio.volume;
    try { await to.el.play(); } catch { if (mix === m) cancelMix(); return; }
    if (mix !== m) { to.el.pause(); return; }
    const rest = cueOut(S.cur, t, audio.duration) - audio.currentTime;
    scheduleFade(m, ctx.currentTime + 0.02, Math.max(1, Math.min(xf, rest)));
  }
  function scheduleFade(m, at, len) {
    for (const [d, curve] of [[m.to, upCurve], [m.from, downCurve]]) {
      d.gain.gain.cancelScheduledValues(0);
      d.gain.gain.setValueAtTime(curve[0], at);
      d.gain.gain.setValueCurveAtTime(curve, at + 0.001, len);
    }
    m.t1 = setTimeout(swapDecks, len * 500); // the UI switches to the new song at the midpoint of the blend
    m.t2 = setTimeout(endMix, len * 1000 + 150);
  }

  function swapDecks() {
    if (!mix || mix.swapped) return;
    mix.swapped = true;
    audio = mix.to.el;
    S.qi = mix.ni;
    S.cur = S.byId.get(S.queue[mix.ni]);
    errStreak = 0;
    onTrackChange();
  }
  function endMix() {
    if (!mix) return;
    swapDecks();
    const { from, to } = mix;
    clearTimeout(mix.t1); clearTimeout(mix.t2);
    mix = null;
    from.el.pause(); from.tid = null;
    setGain(from, 0); setGain(to, 1);
  }
  // abandon a blend in progress and keep whichever deck is currently the audible one
  function cancelMix() {
    clearTimeout(seamTimer); seamTimer = 0;
    if (!mix) return;
    clearTimeout(mix.t1); clearTimeout(mix.t2);
    const keep = deckOf(audio), drop = mix.from === keep ? mix.to : mix.from;
    mix = null;
    drop.el.pause(); drop.tid = null;
    setGain(drop, 0); setGain(keep, 1);
  }

  // runs on a timer, not requestAnimationFrame, so blends still happen with the window minimised or the PC locked
  function mixerTick() {
    if (!S.cur || audio.paused || !S.playing) return;
    const dur = audio.duration;
    if (!isFinite(dur) || !dur) return;
    const cur = audio.currentTime;
    if (!S.counted && cur > Math.min(30, dur * 0.5)) { S.counted = true; noteStat(S.cur, 'plays'); }
    wantAnalysis(S.cur);
    const ni = nextIndex();
    const nt = ni >= 0 ? S.byId.get(S.queue[ni]) : null;
    wantAnalysis(nt);
    if (mix || seeking || !nt || S.repeat === 'one') return;
    const out = cueOut(S.cur, nt, dur);
    const remain = out - cur;
    const xf = seamless(S.cur, nt) ? 0 : Math.min(S.xfade, dur * 0.4);
    if (remain <= xf + 12) prepareNext(ni);
    if (xf > 0) {
      if (remain <= xf + 0.12 && remain > 0.3) startMix(ni, Math.max(1, Math.min(xf, remain)));
    } else {
      if (remain <= 0.6) armGapless(ni);
      if (remain <= 0 && out < dur - 0.8) next(true); // fallback if the pre-loaded deck never became ready
    }
  }

  // Back-to-back tracks (album runs, or crossfade off): the 250 ms tick is too coarse to hand over cleanly, so a
  // timer set for the exact end starts the pre-loaded deck with a ~30 ms blend instead of reloading a deck on 'ended'.
  let seamTimer = 0;
  function armGapless(ni) {
    if (seamTimer) return;
    const nt = S.byId.get(S.queue[ni]);
    const left = cueOut(S.cur, nt, audio.duration) - audio.currentTime;
    seamTimer = setTimeout(() => {
      seamTimer = 0;
      if (mix || audio.paused || nextIndex() !== ni) return;
      const rest = cueOut(S.cur, nt, audio.duration) - audio.currentTime;
      if (rest > 0.15) return; // user seeked: the next tick re-arms
      startMix(ni, 0.03, 0.005);
    }, Math.max(0, left - 0.03) * 1000);
  }
  setInterval(mixerTick, 100);

  // events only count for the deck you are hearing; the other one is fading in or out
  const onActive = (ev, fn) => decks.forEach((d) => d.el.addEventListener(ev, (e) => { if (e.target === audio) fn(e); }));
  onActive('play', () => { S.playing = true; errStreak = 0; setPlayingUi(); kick(); });
  onActive('pause', () => { S.playing = false; setPlayingUi(); kick(); });
  onActive('ended', () => { if (!mix) next(true); }); // a blend already under way finishes the hand-over itself
  onActive('loadedmetadata', () => { $('#tDur').textContent = fmt(audio.duration); tick(); });
  onActive('seeked', () => { tick(); });
  decks.forEach((d) => d.el.addEventListener('error', () => {
    if (d.el !== audio) { d.err = true; return; }
    if (!S.cur) return;
    toast(`Can't play “${S.cur.title}”`);
    if (++errStreak < 4) setTimeout(() => next(true), 700);
  }));

  function setPlayingUi() {
    document.body.classList.toggle('paused', !S.playing);
    $('#playUse').setAttribute('href', S.playing ? '#i-pause' : '#i-play');
    api.setPlaying(S.playing); // main process blocks app suspension while a song plays
    // tell the second screen right away: the throttled time stream stops once playback does, so it would never hear about a pause
    send({ type: 'state', playing: S.playing, t: clock() + lyOffset() });
    if ('mediaSession' in navigator) navigator.mediaSession.playbackState = LIVE.on ? 'none' : S.playing ? 'playing' : 'paused'; // live: the other player keeps the media keys
  }

  function syncModes() {
    $('#bShuffle').classList.toggle('on', S.shuffle);
    $('#bShuffle').setAttribute('aria-pressed', S.shuffle);
    const r = $('#bRepeat');
    r.classList.toggle('on', S.repeat !== 'off');
    r.classList.toggle('one', S.repeat === 'one');
    if (!LIVE.on) { const l = 'Repeat: ' + { off: 'off', all: 'all songs', one: 'this song' }[S.repeat]; r.title = l; r.setAttribute('aria-label', l); }
    store.set({ shuffle: S.shuffle, repeat: S.repeat });
  }

  // ---------- track change: UI, colors, lyrics ----------
  const colorCache = new Map();
  function extractColor(url) {
    if (!colorCache.has(url)) {
      colorCache.set(url, new Promise((res) => {
        const im = new Image();
        im.crossOrigin = 'anonymous';
        im.onload = () => {
          const c = document.createElement('canvas');
          c.width = c.height = 24;
          const g = c.getContext('2d', { willReadFrequently: true });
          g.drawImage(im, 0, 0, 24, 24);
          const d = g.getImageData(0, 0, 24, 24).data;
          let r = 0, gr = 0, b = 0, w = 0;
          for (let i = 0; i < d.length; i += 4) {
            const mx = Math.max(d[i], d[i + 1], d[i + 2]), mn = Math.min(d[i], d[i + 1], d[i + 2]);
            const sat = (mx - mn) / (mx || 1);
            const wt = 0.05 + sat * sat * 4 + (mx > 40 ? 0.1 : 0);
            r += d[i] * wt; gr += d[i + 1] * wt; b += d[i + 2] * wt; w += wt;
          }
          res(toAccent(r / w, gr / w, b / w));
        };
        im.onerror = () => res(null);
        im.src = url;
      }));
    }
    return colorCache.get(url);
  }
  function toAccent(r, g, b) {
    r /= 255; g /= 255; b /= 255;
    const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
    let h = 0; const d = mx - mn;
    if (d) h = mx === r ? ((g - b) / d) % 6 : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
    h = (h * 60 + 360) % 360;
    const s = Math.max(0.55, Math.min(0.9, d / (1 - Math.abs(mx + mn - 1) || 1)));
    const l = 0.66;
    const f = (n) => { const k = (n + h / 30) % 12; return Math.round(255 * (l - s * Math.min(l, 1 - l) * Math.max(-1, Math.min(k - 3, 9 - k, 1)))); };
    return [f(0), f(8), f(4)];
  }

  let bgFlip = false;
  function setBackground(url) {
    const on = bgFlip ? $('#bgB') : $('#bgA');
    const off = bgFlip ? $('#bgA') : $('#bgB');
    bgFlip = !bgFlip;
    if (url) on.style.backgroundImage = `url("${url}")`;
    on.classList.toggle('on', !!url);
    off.classList.remove('on');
  }

  let artBlobUrl = null;
  async function onTrackChange() {
    const t = S.cur;
    const id = t.id;
    $('#pTitle').textContent = t.title;
    $('#pSub').textContent = [t.artist, t.album].filter(Boolean).join(' · ') || 'Unknown Artist';
    const pa = $('#pArt');
    pa.style.visibility = '';
    pa.src = artUrl(t);
    document.title = `${t.title} · ${t.artist || APP}`;
    if (!t.live) store.set({ lastId: id });
    S.counted = false;
    $('#tCur').textContent = '0:00';
    $('#tDur').textContent = t.live && !t.duration ? 'Live' : fmt(t.duration);

    setBackground(artUrl(t));
    S.accent = null;
    extractColor(artUrl(t)).then((c) => {
      if (S.cur?.id !== id) return;
      setAccent(c || [255, 154, 92]);
      send({ type: 'accent', accent: S.accent });
    });

    if ('mediaSession' in navigator && !t.live) { // in live mode the real player owns the system media controls
      const meta = { title: t.title, artist: t.artist, album: t.album };
      navigator.mediaSession.metadata = new MediaMetadata(meta);
      // media session only accepts blob/http/data artwork, so hand it a blob of the cover
      fetch(artUrl(t)).then((r) => (r.ok ? r.blob() : null)).then((b) => {
        if (!b || S.cur?.id !== id) return;
        if (artBlobUrl) URL.revokeObjectURL(artBlobUrl);
        artBlobUrl = URL.createObjectURL(b);
        navigator.mediaSession.metadata = new MediaMetadata({ ...meta, artwork: [{ src: artBlobUrl, sizes: '512x512', type: b.type }] });
      }).catch(() => {});
    }

    S.lyrics = null;
    S.lyricIdx = -1;
    paintNow(true, false);
    markPlaying();
    send({ type: 'track', track: t, lyrics: null });
    const lookup = !t.live ? api.getLyrics(id)
      : t.unknown ? Promise.resolve({ none: true })
      : api.getLiveLyrics({ title: t.title, artist: t.artist, album: t.album, duration: t.duration });
    lookup.then((ly) => {
      if (S.cur?.id !== id) return;
      S.lyrics = ly || { none: true };
      paintLyrics();
      send({ type: 'lyrics', lyrics: S.lyrics });
      watchLyrics(id);
    }).catch(() => {
      if (S.cur?.id !== id) return;
      S.lyrics = { none: true, reason: 'network' };
      paintLyrics();
      watchLyrics(id);
    });
  }

  // LRCLIB is the only source with timing. When it was down and the panel shows untimed fallback text (or nothing),
  // keep trying quietly so the lyrics turn into scrolling, highlighted ones as soon as it is back.
  const degraded = (ly) => !!ly && (ly.reason === 'network' || (!ly.synced && !ly.none && ly.source === 'lyrics.ovh'));
  let lyRetry = 0;
  function watchLyrics(id, tries = 0) {
    clearTimeout(lyRetry);
    if (!degraded(S.lyrics) || tries >= 6 || S.cur?.id !== id) return;
    lyRetry = setTimeout(async () => {
      if (S.cur?.id !== id || !degraded(S.lyrics)) return;
      const t = S.cur;
      let r = null;
      try { r = t.live ? await api.getLiveLyrics({ title: t.title, artist: t.artist, album: t.album, duration: t.duration }) : await api.retryLyrics(id); } catch { /* still offline */ }
      if (S.cur?.id !== id) return;
      if (r && !degraded(r)) setLyrics(id, r);
      else watchLyrics(id, tries + 1);
    }, 15000);
  }

  function setAccent(rgb) {
    S.accent = rgb;
    document.documentElement.style.setProperty('--accent', `rgb(${rgb})`);
    document.documentElement.style.setProperty('--accent-rgb', rgb.join(','));
  }

  function markPlaying() {
    $$('.row').forEach((r) => r.classList.toggle('playing', r.dataset.id === S.cur?.id));
  }

  // ---------- now playing view ----------
  function paintDisc() {
    const t = S.cur;
    $('#recArt').innerHTML = t ? `<img src="${artUrl(t)}" alt="" crossorigin="anonymous" data-ph="albums">` : `<div class="ph">${icon('albums')}</div>`;
    $('#sleeveArt').innerHTML = t ? `<img src="${artUrl(t)}" alt="" crossorigin="anonymous" data-ph="albums">` : '';
  }

  // Record insertion: lift the tonearm, slide the old record back into its sleeve, swap, then slide the new one out
  // across the deck, let it settle onto the spindle and lower the arm. `eject` is false on a fresh view (nothing to remove).
  let swapTok = 0;
  async function swapRecord(eject) {
    const w = $('#rwrap'), stage = $('#stage'), box = $('#rbox');
    if (!w) return;
    const tok = ++swapTok;
    const alive = () => tok === swapTok && $('#rwrap') === w;
    w.getAnimations().forEach((a) => a.cancel());
    stage.classList.add('loading');
    const away = `translateX(${-box.clientWidth * 0.88}px) scale(.96)`;
    if (eject) {
      await w.animate([{ transform: 'none', opacity: 1 }, { transform: away, opacity: 1 }], { duration: 520, easing: 'cubic-bezier(.55,0,.8,.45)', fill: 'forwards' }).finished.catch(() => {});
      if (!alive()) return;
    }
    paintDisc();
    const slide = w.animate([{ transform: away }, { transform: 'translateX(0) scale(1.05)' }], { duration: 950, easing: 'cubic-bezier(.25,.7,.25,1)', fill: 'both' });
    await slide.finished.catch(() => {});
    if (!alive()) return;
    await w.animate([{ transform: 'scale(1.05)' }, { transform: 'none' }], { duration: 240, easing: 'ease-in', fill: 'both' }).finished.catch(() => {});
    if (!alive()) return;
    w.getAnimations().forEach((a) => a.cancel());
    stage.classList.remove('loading');
  }

  function paintNow(animate, fresh) {
    if ((DISPLAY ? 'now' : S.view.type) !== 'now') return;
    const t = S.cur;
    if (animate && t) swapRecord(!fresh); else paintDisc();
    $('#npMeta').innerHTML = t
      ? `<h2>${esc(t.title)}</h2><p>${t.live ? esc(t.artist || '') : `<a data-goto-artist="${esc(t.albumArtist || t.artist)}">${esc(t.artist || 'Unknown Artist')}</a>`}${t.album ? (t.artist ? ' — ' : '') + esc(t.album) : ''}</p>`
      : '<div class="np-empty"><h2>Nothing playing</h2><p>Choose a song from your library.</p></div>';
    setTab(S.tab);
    paintLyrics();
    paintQueue();
    paintLiveBar();
    sizeViz();
  }

  function setTab(tab) {
    S.tab = tab;
    $$('.tabs button').forEach((b) => b.classList.toggle('on', b.dataset.tab === tab));
    const ly = $('#lyrics'), q = $('#queue');
    if (ly) ly.hidden = tab !== 'lyrics';
    if (q) q.hidden = tab !== 'queue';
    if (tab === 'lyrics') centerLyric(true);
    paintLyTools();
  }

  function paintLyrics() {
    const el = $('#lyrics');
    if (!el) return;
    const ly = S.lyrics;
    paintLyTools();
    if (!S.cur) { el.innerHTML = '<div class="ly-msg"><b>Lyrics</b>Play something to see lyrics here.</div>'; return; }
    if (!ly) { el.innerHTML = '<div class="ly-msg">Looking for lyrics…</div>'; return; }
    if (ly.none) {
      const why = DISPLAY ? '' : ly.reason === 'network' ? '<span>Couldn’t reach the lyrics database</span>' : ly.reason === 'off' ? '<span>Online lookup is turned off</span>' : '';
      el.innerHTML = `<div class="ly-msg"><div class="ly-eq"><i></i><i></i><i></i><i></i><i></i></div><b>${ly.instrumental ? 'Instrumental' : 'No lyrics found'}</b>${why}</div>`;
      return;
    }
    if (ly.synced) {
      el.innerHTML = `<div class="ly">${ly.synced.map((l, i) => `<p data-i="${i}" data-t="${l.t}" tabindex="0" class="${l.text ? '' : 'gap'}">${l.text ? esc(l.text) : '···'}</p>`).join('')}</div><div class="ly-src">${esc(ly.source)}</div>`;
      S.lyricIdx = -1;
      updateLyrics(true);
    } else {
      el.innerHTML = `<div class="ly plain">${ly.plain.split(/\r?\n/).map((l) => `<p>${esc(l) || '&nbsp;'}</p>`).join('')}</div><div class="ly-src">Not timed · ${esc(ly.source)}</div>`;
      el.scrollTop = 0;
    }
  }

  let userScrollUntil = 0;
  function centerLyric(instant) {
    const el = $('#lyrics');
    const p = el && $('.d0', el);
    if (!p || el.hidden || (!instant && performance.now() < userScrollUntil)) return;
    el.scrollTo({ top: p.offsetTop - el.clientHeight * 0.42 + p.offsetHeight / 2, behavior: instant ? 'auto' : 'smooth' });
  }

  // Lyrics with no timing: follow the song's progress with a gentle scroll, so the part being sung is roughly on screen.
  // Verses start after an intro and end before the outro, so the middle ~90% of the song maps onto the whole text.
  let plainScrollAt = 0;
  function followPlain() {
    const el = $('#lyrics');
    const dur = DISPLAY ? S.cur?.duration : durNow();
    if (!el || el.hidden || !S.playing || !dur || performance.now() < userScrollUntil || performance.now() - plainScrollAt < 1500) return;
    const f = Math.max(0, Math.min(1, (curTime() - dur * 0.05) / (dur * 0.88)));
    const top = f * Math.max(0, el.scrollHeight - el.clientHeight);
    if (Math.abs(top - el.scrollTop) < 30) return;
    plainScrollAt = performance.now();
    el.scrollTo({ top, behavior: 'smooth' });
  }

  function updateLyrics(force) {
    const ly = S.lyrics;
    if (ly && !ly.synced && !ly.none && !force) followPlain();
    if (!ly?.synced) return;
    const lines = ly.synced;
    const cur = curTime() + 0.2 + lyOffset();
    let lo = 0, hi = lines.length - 1, idx = -1;
    while (lo <= hi) { const m = (lo + hi) >> 1; if (lines[m].t <= cur) { idx = m; lo = m + 1; } else hi = m - 1; }
    if (idx === S.lyricIdx && !force) return;
    S.lyricIdx = idx;
    const ps = $$('#lyrics .ly p');
    ps.forEach((p, i) => {
      const d = Math.abs(i - idx);
      p.classList.toggle('d0', d === 0);
      p.classList.toggle('d1', d === 1);
    });
    centerLyric(force);
  }

  function paintQueue() {
    const el = $('#queue');
    if (!el) return;
    if (LIVE.on) { el.innerHTML = '<div class="ly-msg"><b>Live audio</b>What plays next is up to the player.</div>'; return; }
    const upcoming = S.queue.slice(S.qi + 1, S.qi + 201).map((id) => S.byId.get(id)).filter(Boolean);
    el.innerHTML = upcoming.length
      ? `<div class="q-head"><button class="chip glass sm" data-act="q-clear">Clear queue</button></div><div class="qlist list">${upcoming.map((t, i) => rowHtml(t, S.qi + 1 + i, true, i + 1).replace('class="row', 'data-q="1" class="row')).join('')}</div>`
      : '<div class="ly-msg"><b>Queue is empty</b>Songs you play next will show up here.</div>';
  }

  // ---------- visualizer + render loop ----------
  let viz, vctx, bars = new Float32Array(72), raf = 0, bass = 0, bassHi = 0, bassLo = 1;
  function vizSetup() {
    viz = $('#viz');
    vctx = viz ? viz.getContext('2d') : null;
    sizeViz();
  }
  function sizeViz() {
    if (!viz) return;
    const dpr = window.devicePixelRatio || 1;
    const w = viz.clientWidth;
    viz.width = Math.round(w * dpr);
    viz.height = Math.round(w * dpr);
  }
  window.addEventListener('resize', () => { sizeViz(); });

  function drawViz() {
    if (!vctx) return false;
    const W = viz.width;
    vctx.clearRect(0, 0, W, W);
    const an = LIVE.on ? LIVE.an : analyser; // live mode listens on its own analyser, which never reaches the speakers
    const live = S.playing && S.vizOn && (DISPLAY ? !!mirror.bars : !!an);
    if (live && !DISPLAY) an.getByteFrequencyData(freq);
    const N = bars.length;
    let energy = 0, bsum = 0;
    for (let i = 0; i < N; i++) {
      const k = i < N / 2 ? i : N - 1 - i;
      const bin = 1 + Math.floor(Math.pow(k / (N / 2), 1.5) * 90);
      const v = !live ? 0 : DISPLAY ? mirror.bars[i] : Math.pow(freq[bin] / 255, 1.35);
      bars[i] += (v - bars[i]) * (v > bars[i] ? 0.5 : 0.12);
      energy += bars[i];
      if (k < 5) bsum += bars[i];
    }
    const rawBass = bsum / 10;
    // normalise against recent loudness so dense, loud masters still pump instead of sitting near the ceiling
    bassHi = Math.max(rawBass, bassHi * 0.995); bassLo = Math.min(rawBass, bassLo + (rawBass - bassLo) * 0.01 + 0.0005);
    const norm = bassHi - bassLo > 0.04 ? Math.max(0, Math.min(1, (rawBass - bassLo) / (bassHi - bassLo))) : rawBass;
    bass += (norm - bass) * (norm > bass ? 0.6 : 0.15);
    const rec = $('#rwrap');
    const dpr = W / viz.clientWidth;
    const r0 = (rec.clientWidth / 2 + 14) * dpr;
    const maxLen = rec.clientWidth * 0.2 * dpr;
    vctx.lineCap = 'round';
    vctx.lineWidth = Math.max(3, rec.clientWidth * 0.011) * dpr;
    const rgb = getComputedStyle(document.documentElement).getPropertyValue('--accent-rgb').trim() || '255,154,92';
    for (let i = 0; i < N; i++) {
      const a = (i / N) * Math.PI * 2 - Math.PI / 2;
      const len = 3 * dpr + bars[i] * maxLen;
      const c = Math.cos(a), s = Math.sin(a);
      vctx.strokeStyle = `rgba(${rgb},${0.35 + bars[i] * 0.65})`;
      vctx.beginPath();
      vctx.moveTo(W / 2 + c * r0, W / 2 + s * r0);
      vctx.lineTo(W / 2 + c * (r0 + len), W / 2 + s * (r0 + len));
      vctx.stroke();
    }
    const glow = $('#glow');
    if (glow) { glow.style.transform = `scale(${0.9 + bass * 0.7})`; glow.style.opacity = 0.2 + bass * 0.8; }
    return energy > 0.02;
  }

  // ---------- edge lights (second screen only) ----------
  // A ring of soft lights around the screen border. Brightness follows the spectrum (bass at the bottom, treble at the
  // top), every detected beat flashes the whole ring and sends a bright pulse racing around it.
  const edge = { on: false, color: 'art', x: null, flash: 0, hue: 0, avg: 0, last: 0, wave: 0, wv: 0, lit: new Float32Array(120), lvl: 0, hi: 0, lo: 1 };
  function sizeEdge() {
    const c = $('#edge');
    if (!c) return;
    c.width = Math.max(2, Math.round(innerWidth / 2)); // half resolution: the glow is soft anyway
    c.height = Math.max(2, Math.round(innerHeight / 2));
    edge.x = c.getContext('2d');
  }
  function setEdge(on, color) {
    edge.on = !!on;
    edge.color = color === 'rainbow' ? 'rainbow' : 'art';
    const c = $('#edge');
    if (c) { c.hidden = !edge.on; if (edge.on) sizeEdge(); }
    kick();
  }
  window.addEventListener('resize', () => { if (edge.on) sizeEdge(); });

  function drawEdge() {
    if (!DISPLAY || !edge.on || !edge.x) return false;
    const g = edge.x, W = g.canvas.width, H = g.canvas.height, P = 2 * (W + H), L = edge.lit.length;
    const bars = mirror.bars;
    const live = !!(S.playing && bars);
    let b = 0;
    if (live) { for (let i = 0; i < 6; i++) b += bars[i]; b /= 6; }
    edge.hi = Math.max(b, (edge.hi || 0) * 0.995); edge.lo = Math.min(b, (edge.lo ?? 1) + (b - (edge.lo ?? 1)) * 0.01 + 0.0005);
    const span = edge.hi - edge.lo;
    const lvl = live ? (span > 0.04 ? Math.max(0, Math.min(1, (b - edge.lo) / span)) : b) : 0; // 0..1 relative to recent bass range
    edge.lvl += (lvl - edge.lvl) * (lvl > edge.lvl ? 0.7 : 0.15);
    edge.avg += (b - edge.avg) * 0.04;
    const now = performance.now();
    if (live && (b > edge.avg * 1.3 + 0.07 || (lvl > 0.85 && edge.lvl < lvl)) && now - edge.last > 170) {
      edge.last = now; edge.flash = 1; edge.hue = (edge.hue + 53) % 360;
      edge.wv = (Math.random() < 0.5 ? -1 : 1) * (0.5 + Math.random() * 0.6); // laps per second
    }
    edge.flash *= 0.9; edge.wv *= 0.985;
    edge.wave = (edge.wave + edge.wv / 60 + 1) % 1;
    const accent = (getComputedStyle(document.documentElement).getPropertyValue('--accent-rgb').trim() || '255,154,92').split(',').map(Number);
    g.globalCompositeOperation = 'source-over';
    g.clearRect(0, 0, W, H);
    g.globalCompositeOperation = 'lighter';
    const half = bars ? bars.length / 2 : 36;
    let peak = 0;
    for (let j = 0; j < L; j++) {
      const p = (j + 0.5) / L;
      const q = p < 0.5 ? p * 2 : (1 - p) * 2;
      const v = live ? bars[Math.min(half - 1, Math.floor(q * (half - 1)))] : 0;
      const d = Math.min(Math.abs(p - edge.wave), 1 - Math.abs(p - edge.wave));
      const pulse = Math.abs(edge.wv) > 0.02 ? Math.exp(-(d * d) / 0.003) * Math.min(1, Math.abs(edge.wv) * 2) : 0;
      const target = live ? (0.05 + v * 0.55 + edge.flash * 0.4 + pulse * 0.6) * (0.45 + edge.lvl * 0.9) : 0;
      edge.lit[j] += (target - edge.lit[j]) * (target > edge.lit[j] ? 0.6 : 0.14);
      const lit = Math.min(1, edge.lit[j]);
      peak = Math.max(peak, lit);
      if (lit < 0.015) continue;
      let s = (p * P + W / 2) % P, px, py;
      if (s < W) { px = s; py = H; } else if ((s -= W) < H) { px = W; py = H - s; } else if ((s -= H) < W) { px = W - s; py = 0; } else { px = 0; py = s - W; }
      const rgb = edge.color === 'rainbow'
        ? hslToRgb(((edge.hue + p * 360) % 360) / 360, 1, 0.58)
        : accent.map((c) => Math.round(c + (255 - c) * Math.min(0.22, edge.flash * 0.18 + pulse * 0.2)));
      const r = (P / L) * 1.1 + lit * H * (0.04 + edge.lvl * 0.06);
      const grad = g.createRadialGradient(px, py, 0, px, py, r);
      grad.addColorStop(0, `rgba(${rgb[0]},${rgb[1]},${rgb[2]},${lit * 0.8})`);
      grad.addColorStop(0.45, `rgba(${rgb[0]},${rgb[1]},${rgb[2]},${lit * 0.22})`);
      grad.addColorStop(1, `rgba(${rgb[0]},${rgb[1]},${rgb[2]},0)`);
      g.fillStyle = grad;
      g.fillRect(px - r, py - r, r * 2, r * 2);
    }
    return peak > 0.02;
  }
  function hslToRgb(h, s, l) {
    const f = (n) => { const k = (n + h * 12) % 12; return Math.round(255 * (l - s * Math.min(l, 1 - l) * Math.max(-1, Math.min(k - 3, 9 - k, 1)))); };
    return [f(0), f(8), f(4)];
  }
  function pushEdge() { send({ type: 'edge', on: !!S.settings.edgeLights, color: S.settings.edgeColor }); }
  async function toggleEdge() {
    S.settings = await api.setSetting('edgeLights', !S.settings.edgeLights);
    pushEdge();
    if (S.settings.edgeLights && !mirror.on) toast('Edge lights appear on your second screen');
  }

  function tick() {
    const dur = LIVE.on ? durNow() : audio.duration || S.cur?.duration || 0;
    const cur = curTime() || 0;
    if (mirror.on && !DISPLAY && performance.now() - (mirror.lastSend || 0) > 45) {
      mirror.lastSend = performance.now();
      send({ type: 'time', t: clock() + lyOffset(), playing: S.playing, bars: Array.from(bars, (b) => Math.round(b * 100) / 100) });
    }
    const seek = $('#seek');
    if (!seeking && dur) {
      seek.value = (cur / dur) * 1000;
      seek.style.setProperty('--p', (cur / dur) * 100 + '%');
    }
    $('#tCur').textContent = fmt(cur);
    let animating = false;
    if (S.view.type === 'now') {
      updateLyrics(false);
      animating = drawViz();
      if (dur) $('#arm')?.style.setProperty('--arm-play', (-26 - (cur / dur) * 7).toFixed(2) + 'deg');
    }
    if (DISPLAY && drawEdge()) animating = true;
    return animating;
  }
  function loop() {
    raf = 0;
    const animating = tick();
    if (S.playing || animating) raf = requestAnimationFrame(loop);
  }
  function kick() { if (!raf) raf = requestAnimationFrame(loop); }

  // ---------- live mode ----------
  // Listens to the PC's own audio output (Spotify, YouTube Music in a browser, anything) and reads what is playing from
  // the Windows media controls. The sound keeps coming from that player: the captured audio only feeds the visualizer,
  // it is never routed back out, which would echo.
  const liveTrack = (np) => (np.none || !np.title
    ? { id: 'live:none', live: true, unknown: true, title: 'System audio', artist: '', album: '', albumArtist: '', artSrc: '', duration: 0 }
    : { id: 'live:' + np.key, live: true, title: np.title, artist: np.artist, album: np.album, albumArtist: np.artist, artSrc: np.art || '', duration: np.dur });

  function setLivePlaying(p) {
    if (p === S.playing) return;
    S.playing = p;
    setPlayingUi();
    kick();
  }

  // the cover can arrive a poll or two after the title
  function liveArt(t) {
    const id = t.id, url = artUrl(t);
    const pa = $('#pArt');
    if (pa) { pa.style.visibility = ''; pa.src = url; }
    setBackground(url);
    extractColor(url).then((c) => {
      if (S.cur?.id !== id) return;
      setAccent(c || [255, 154, 92]);
      send({ type: 'accent', accent: S.accent });
    });
    if (S.view.type === 'now') paintDisc();
    send({ type: 'track', track: t, lyrics: S.lyrics });
  }

  function onLiveNow(np) {
    if (!LIVE.on) return;
    if (np.error) {
      if (!LIVE.warned) { LIVE.warned = true; toast('Can’t read what’s playing, so there are no lyrics, only the visualizer'); }
      np = { none: true };
    }
    const now = performance.now();
    LIVE.at = now;
    const key = np.none || !np.title ? 'none' : np.key;
    const changed = key !== LIVE.key;
    if (key === LIVE.key && !np.art && LIVE.np?.art) np = { ...np, art: LIVE.np.art }; // the player sends the cover once per song
    if (changed) {
      // a song change seen while listening: the player's timeline may still describe the previous song for a while
      LIVE.untrusted = key !== 'none' && LIVE.key !== '' && LIVE.key !== 'none';
      LIVE.changedAt = now;
      LIVE.off = 0;
    }
    if (LIVE.untrusted && !np.none) {
      const since = (now - LIVE.changedAt) / 1000;
      if (np.age <= since + 1.5) LIVE.untrusted = false; // refreshed around the change: believe it from now on
      else np = { ...np, pos: since }; // otherwise assume the song just started and count from there
    }
    LIVE.np = np;
    LIVE.app = np.app || '';
    if (changed) {
      LIVE.key = key;
      S.cur = liveTrack(np);
      onTrackChange();
      paintLiveBar();
      if (key === 'none') setLivePlaying(LIVE.loud >= 2);
    } else if (!S.cur.unknown) {
      const t = S.cur;
      if (np.art && t.artSrc !== np.art) { t.artSrc = np.art; liveArt(t); }
      if (np.dur !== t.duration) { t.duration = np.dur; $('#tDur').textContent = np.dur ? fmt(np.dur) : 'Live'; }
    }
    if (key !== 'none') setLivePlaying(!!np.playing);
  }

  // with nothing reporting, loudness decides whether the record spins: quiet for ~3 s means stopped
  const liveBuf = new Uint8Array(256);
  function liveLevel() {
    if (!LIVE.an) return;
    LIVE.an.getByteFrequencyData(liveBuf);
    let s = 0;
    for (let i = 0; i < liveBuf.length; i++) s += liveBuf[i];
    if (s / liveBuf.length > 4) { LIVE.loud++; LIVE.quiet = 0; } else { LIVE.quiet++; LIVE.loud = 0; }
    if (LIVE.key !== 'none') return;
    if (LIVE.loud >= 2) setLivePlaying(true);
    else if (LIVE.quiet >= 10) setLivePlaying(false);
  }

  // "LIVE · Spotify" strip above the record, so it is obvious the sound is coming from somewhere else, with a way out
  function paintLiveBar() {
    const el = $('#liveBar');
    if (!el) return;
    el.hidden = !LIVE.on;
    if (!LIVE.on) return;
    const from = S.cur?.unknown ? 'Listening to your PC’s sound' : `Listening to ${esc(LIVE.app || 'another app')}`;
    el.innerHTML = `<span class="live-dot"></span><b>LIVE</b><span>${from}</span><button class="chip glass sm" data-act="live-stop">Stop</button>`;
  }

  // lyrics that sit a little early or late: click the line you are hearing, or nudge
  function syncLiveTo(t) {
    LIVE.off = Math.max(-90, Math.min(90, t + 0.2 - livePos()));
    S.lyricIdx = -1;
    updateLyrics(true);
    paintLyTools();
    toast('Lyrics synced to that line');
  }
  function nudgeLive(d) {
    LIVE.off = d === 0 ? 0 : Math.max(-90, Math.min(90, Math.round((LIVE.off + d) * 10) / 10));
    S.lyricIdx = -1;
    updateLyrics(true);
    paintLyTools();
  }

  async function startLive() {
    if (LIVE.on || DISPLAY) return;
    let stream;
    try {
      stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true });
    } catch { toast('Couldn’t listen to the PC’s audio'); return; }
    stream.getVideoTracks().forEach((t) => { t.stop(); stream.removeTrack(t); }); // only the sound was wanted
    const track = stream.getAudioTracks()[0];
    if (!track) { stream.getTracks().forEach((t) => t.stop()); toast('No system audio to listen to'); return; }
    if (!(await api.liveStart())) { stream.getTracks().forEach((t) => t.stop()); toast('Live audio needs Windows'); return; }
    if (!audio.paused || mix) pauseNow(); // park the local player; its song comes back when live mode ends
    ensureGraph();
    ctx.resume();
    LIVE.stream = stream;
    LIVE.src = ctx.createMediaStreamSource(stream);
    LIVE.an = ctx.createAnalyser();
    LIVE.an.fftSize = 512;
    LIVE.an.smoothingTimeConstant = 0.8;
    LIVE.src.connect(LIVE.an); // deliberately not connected to the destination
    window.__liveAnalyser = LIVE.an; // record.js reads its bass pulse from here
    track.addEventListener('ended', stopLive);
    LIVE.prev = S.cur;
    LIVE.on = true;
    LIVE.np = null; LIVE.warned = false; LIVE.loud = LIVE.quiet = 0; LIVE.off = 0; LIVE.untrusted = false; LIVE.app = '';
    LIVE.timer = setInterval(liveLevel, 300);
    document.body.classList.add('live');
    $('#bLive').classList.add('on');
    $('#bLive').setAttribute('aria-pressed', 'true');
    paintLiveLocks(true);
    if ('mediaSession' in navigator) navigator.mediaSession.metadata = null;
    S.playing = false;
    LIVE.key = 'none';
    S.cur = liveTrack({ none: true });
    onTrackChange();
    setPlayingUi();
    go({ type: 'now' });
    paintLiveBar();
  }

  function stopLive() {
    if (!LIVE.on) return;
    LIVE.on = false;
    clearInterval(LIVE.timer);
    clearTimeout(LIVE.seekT);
    api.liveStop();
    LIVE.stream?.getTracks().forEach((t) => t.stop());
    try { LIVE.src?.disconnect(); } catch { /* already gone */ }
    LIVE.stream = LIVE.src = LIVE.an = LIVE.np = null;
    window.__liveAnalyser = null;
    LIVE.key = '';
    LIVE.off = 0;
    document.body.classList.remove('live');
    $('#bLive').classList.remove('on');
    $('#bLive').setAttribute('aria-pressed', 'false');
    paintLiveLocks(false);
    paintLiveBar();
    S.playing = false;
    const back = LIVE.prev;
    LIVE.prev = null;
    S.lyrics = null;
    if (back && S.byId.has(back.id)) {
      S.cur = back;
      onTrackChange();
    } else {
      S.cur = null;
      $('#pTitle').textContent = 'Nothing playing';
      $('#pSub').textContent = 'Pick a song to start';
      $('#pArt').removeAttribute('src');
      $('#tCur').textContent = '0:00';
      $('#tDur').textContent = '0:00';
      document.title = APP;
      setBackground('');
      paintNow(false, true);
      send({ type: 'track', track: null, lyrics: null });
    }
    setPlayingUi();
    kick();
  }

  const LIVE_MSG = 'The other app controls this while Live is on';
  function paintLiveLocks(on) {
    for (const [id, label] of [['bShuffle', 'Shuffle'], ['bRepeat', 'Repeat'], ['bMute', 'Mute (M)'], ['vol', 'Volume']]) {
      const b = $('#' + id);
      b.title = on ? LIVE_MSG : label;
      b.setAttribute('aria-disabled', on);
    }
    if (!on) syncModes();
  }
  $('#bLive').addEventListener('click', () => { if (LIVE.on) stopLive(); else startLive(); });
  if (!DISPLAY) api.onLiveNow(onLiveNow);

  // ---------- controls ----------
  let seeking = false;
  const seek = $('#seek');
  seek.addEventListener('pointerdown', () => { seeking = true; });
  seek.addEventListener('input', () => {
    const dur = durNow();
    seek.style.setProperty('--p', seek.value / 10 + '%');
    if (dur) seekTo((seek.value / 1000) * dur);
    $('#tCur').textContent = fmt(clock());
  });
  seek.addEventListener('change', () => { seeking = false; });

  const vol = $('#vol');
  function setVolume(v) {
    decks.forEach((d) => { d.el.volume = Math.max(0, Math.min(1, v)); });
    vol.value = audio.volume;
    vol.style.setProperty('--p', audio.volume * 100 + '%');
    $('#volUse').setAttribute('href', audio.volume === 0 ? '#i-mute' : '#i-volume');
    store.set({ volume: audio.volume });
  }
  vol.addEventListener('input', () => { if (LIVE.on) { vol.value = audio.volume; return toast(LIVE_MSG); } setVolume(+vol.value); });
  let lastVol = 0.8;
  $('#bMute').addEventListener('click', () => { if (LIVE.on) return toast(LIVE_MSG); if (audio.volume > 0) { lastVol = audio.volume; setVolume(0); } else setVolume(lastVol || 0.8); });

  $('#bPlay').addEventListener('click', () => { if (!S.cur) playList(S.tracks.slice().sort(sorters.title), null, { shuffle: true }); else toggle(); });
  $('#bNext').addEventListener('click', () => next(false));
  $('#bPrev').addEventListener('click', prev);
  $('#bShuffle').addEventListener('click', () => {
    if (LIVE.on) return toast(LIVE_MSG);
    S.shuffle = !S.shuffle;
    if (S.queue.length) buildQueue(S.cur?.id);
    syncModes(); paintQueue();
  });
  $('#bRepeat').addEventListener('click', () => { if (LIVE.on) return toast(LIVE_MSG); S.repeat = { off: 'all', all: 'one', one: 'off' }[S.repeat]; syncModes(); });
  $('#bViz').addEventListener('click', () => { S.vizOn = !S.vizOn; $('#bViz').classList.toggle('on', S.vizOn); $('#bViz').setAttribute('aria-pressed', S.vizOn); store.set({ vizOn: S.vizOn }); kick(); });

  if ('mediaSession' in navigator) {
    const ms = navigator.mediaSession;
    ms.setActionHandler('play', start);
    ms.setActionHandler('pause', pauseNow);
    ms.setActionHandler('previoustrack', prev);
    ms.setActionHandler('nexttrack', () => next(false));
    ms.setActionHandler('seekto', (d) => { if (d.seekTime != null) seekTo(d.seekTime); });
  }

  // ---------- navigation + events ----------
  main.addEventListener('click', (e) => {
    const el = e.target;
    const act = el.closest('[data-act]');
    if (act) {
      const a = act.dataset.act;
      e.stopPropagation();
      if (a === 'play-all') playList(S.viewList, null, { shuffle: false });
      else if (a === 'shuffle-all') playList(S.viewList, null, { shuffle: true });
      else if (a === 'add-folder') addFolder();
      else if (a === 'play-album') playList(S.albums[+act.dataset.album].tracks, null, { shuffle: false });
      else if (a === 'play-mix') playList(S.mixes[+act.dataset.mix].tracks, null, { shuffle: false });
      else if (a === 'play-playlist') playList(plTracks(S.playlists.find((x) => x.id === act.dataset.playlist)), null, { shuffle: false });
      else if (a === 'menu') { const r = act.getBoundingClientRect(), row = act.closest('.row'); openMenu(row.dataset.id, r.left, r.bottom, row.hasAttribute('data-q') ? +row.dataset.i : null, act); }
      else if (a === 'new-playlist') newPlaylist();
      else if (a === 'rename-playlist') renamePlaylist();
      else if (a === 'delete-playlist') deletePlaylist();
      else if (a === 'save-mix') saveMix();
      else if (a === 'remix') { S.mixBump++; S.mixes = null; render(); }
      else if (a === 'ly-scan') scanLyrics();
      else if (a === 'ly-stop') api.stopLyricsScan();
      else if (a === 'live-stop') stopLive();
      else if (a === 'q-clear') queueClear();
      else if (a === 'hint-dismiss') { store.set({ hintSeen: true }); render(); }
      return;
    }
    const row = el.closest('.row');
    if (row) {
      if (row.hasAttribute('data-q')) {
        const i = S.queue.indexOf(row.dataset.id, S.qi + 1);
        loadAt(i, true);
      } else {
        S.single = false; S.auto = false;
        S.orig = S.viewList.map((t) => t.id);
        buildQueue(row.dataset.id);
        loadAt(S.qi, true);
      }
      return;
    }
    const mixCard = el.closest('[data-mix]');
    if (mixCard) return go({ type: 'mix', id: +mixCard.dataset.mix });
    const plCard = el.closest('[data-playlist]');
    if (plCard) return go({ type: 'playlist', id: plCard.dataset.playlist });
    const album = el.closest('[data-album]');
    if (album) return go({ type: 'album', id: +album.dataset.album });
    const artist = el.closest('[data-artist]');
    if (artist) return go({ type: 'artist', id: +artist.dataset.artist });
    const back = el.closest('.back');
    if (back) return go({ type: back.dataset.view });
    const goto = el.closest('[data-goto-artist]');
    if (goto) {
      const r = S.artists.find((x) => x.name.toLowerCase() === goto.dataset.gotoArtist.toLowerCase());
      if (r) go({ type: 'artist', id: r.id });
      return;
    }
    const tab = el.closest('[data-tab]');
    if (tab) return setTab(tab.dataset.tab);
    const line = el.closest('.ly:not(.plain) p');
    if (line && !DISPLAY) {
      userScrollUntil = 0;
      if (LIVE.on) return syncLiveTo(+line.dataset.t); // not our song to seek: tell the lyrics where we are instead
      seekTo(+line.dataset.t);
      if (audio.paused) start();
    }
  });
  main.addEventListener('contextmenu', (e) => {
    const row = e.target.closest('.row');
    if (!row) return;
    e.preventDefault();
    openMenu(row.dataset.id, e.clientX, e.clientY, row.hasAttribute('data-q') ? +row.dataset.i : null, row);
  });
  main.addEventListener('change', (e) => { if (e.target.id === 'sort') { S.sort = e.target.value; store.set({ sort: S.sort }); render(); } });
  main.addEventListener('wheel', (e) => { if (e.target.closest('#lyrics')) userScrollUntil = performance.now() + 3500; }, { passive: true });
  document.addEventListener('pointermove', (e) => {
    const g = e.target.closest?.('.glass');
    if (g) { const r = g.getBoundingClientRect(); g.style.setProperty('--mx', e.clientX - r.left + 'px'); g.style.setProperty('--my', e.clientY - r.top + 'px'); }
  }, { passive: true });

  $('#nav').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) go({ type: b.dataset.view }); });

  let searchTimer;
  $('#search').addEventListener('input', (e) => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      S.q = e.target.value.trim();
      if (['now', 'album', 'artist', 'foryou', 'mix', 'playlists', 'playlist', 'nolyrics'].includes(S.view.type)) S.view = { type: 'songs' };
      render();
    }, 90);
    $('#searchClear').hidden = !e.target.value;
  });
  $('#searchClear').addEventListener('click', () => {
    const s = $('#search');
    s.value = '';
    s.dispatchEvent(new Event('input', { bubbles: true }));
    s.focus();
  });

  document.addEventListener('keydown', (e) => {
    if (DISPLAY) { if (e.key === 'Escape') api.closeDisplay(); return; }
    if (!$('#lySync').hidden) return syncKey(e);
    const tg = e.target;
    const typing = tg.matches('input[type=text], textarea');
    const modalOpen = $$('.modal:not([hidden])').pop();
    if (e.key === 'Tab' && modalOpen) { // keep Tab inside the open dialog
      const f = $$('button:not([disabled]):not([tabindex="-1"]), input:not([disabled]), textarea, select, [tabindex="0"]', modalOpen).filter((x) => x.offsetParent !== null);
      const i = f.indexOf(document.activeElement);
      if (f.length && (i < 0 || (e.shiftKey && i === 0) || (!e.shiftKey && i === f.length - 1))) { e.preventDefault(); f[e.shiftKey ? f.length - 1 : 0].focus(); }
      return;
    }
    if (e.key === 'Escape') {
      if (!$('#keysDlg').hidden) closeKeys();
      else if (!$('#lyFix').hidden) $('#lyFixClose').click();
      else if (!$('#lyEd').hidden) $('#lyEdCancel').click();
      else if (!$('#dlg').hidden) $('#dlgCancel').click();
      else if (!$('#menu').hidden) closeMenu();
      else if (!$('#modal').hidden) closeSettings();
      else if (typing) e.target.blur();
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.key === 'f') { e.preventDefault(); $('#search').focus(); return; }
    if (typing || modalOpen) return;
    // keyboard activation of the click-only items (rows, cards, back links, lyric lines)
    const item = tg.closest?.('.row, .card, .back, [data-goto-artist], .ly:not(.plain) p');
    if (item && !tg.closest('button') && (e.key === 'Enter' || (e.key === ' ' && !item.matches('.row')))) { e.preventDefault(); item.click(); return; }
    const native = tg.closest?.('button, select, summary, a[href], input[type=checkbox]');
    const range = tg.matches?.('input[type=range]');
    if (e.key === ' ') { if (native) return; e.preventDefault(); toggle(); }
    else if (e.key.startsWith('Arrow') && (range || tg.matches?.('select'))) return; // the focused control handles its own arrows
    else if (e.key === 'ArrowRight') seekTo(Math.min(durNow(), clock() + 5));
    else if (e.key === 'ArrowLeft') seekTo(Math.max(0, clock() - 5));
    else if (e.key === 'ArrowUp') { e.preventDefault(); if (!LIVE.on) setVolume(audio.volume + 0.05); }
    else if (e.key === 'ArrowDown') { e.preventDefault(); if (!LIVE.on) setVolume(audio.volume - 0.05); }
    else if (e.key === 'n') next(false);
    else if (e.key === 'p') prev();
    else if (e.key === 'm') $('#bMute').click();
    else if (e.key === '/') { e.preventDefault(); $('#search').focus(); }
    else if (e.key === '?') openKeys();
  });
  const openKeys = () => { $('#keysDlg').hidden = false; $('#closeKeys').focus(); };
  const closeKeys = () => { $('#keysDlg').hidden = true; };
  $('#openKeys').addEventListener('click', openKeys);
  $('#closeKeys').addEventListener('click', closeKeys);
  $('#keysDlg').addEventListener('mousedown', (e) => { if (e.target.id === 'keysDlg') closeKeys(); });

  // dialogs: remember what had focus, move focus in on open, hand it back on close
  let lastOutside = null;
  document.addEventListener('focusin', (e) => { if (!e.target.closest('.modal')) lastOutside = e.target; });
  $$('.modal').forEach((m) => new MutationObserver(() => {
    if (!m.hidden) {
      m._from = lastOutside;
      if (!m.contains(document.activeElement)) (m.querySelector('input:not([type=checkbox]), textarea, button.accent, button') || m).focus();
    } else if (m._from && m._from.isConnected) { m._from.focus(); m._from = null; }
  }).observe(m, { attributes: true, attributeFilter: ['hidden'] }));

  // ---------- playlists, queue actions, context menu ----------
  const savePlaylists = () => api.dataSet('playlists', S.playlists);
  const curPlaylist = () => S.playlists.find((p) => p.id === S.view.id);

  function askName(title, initial = '') {
    return new Promise((resolve) => {
      const dlg = $('#dlg'), input = $('#dlgInput');
      $('#dlgTitle').textContent = title;
      input.value = initial;
      dlg.hidden = false;
      input.focus(); input.select();
      const done = (v) => { dlg.hidden = true; $('#dlgForm').onsubmit = $('#dlgCancel').onclick = dlg.onmousedown = null; resolve(v); };
      $('#dlgForm').onsubmit = (e) => { e.preventDefault(); done(input.value.trim() || null); };
      $('#dlgCancel').onclick = () => done(null);
      dlg.onmousedown = (e) => { if (e.target === dlg) done(null); };
    });
  }

  async function newPlaylist(ids = [], suggested) {
    const name = await askName('New playlist', suggested || `Playlist ${S.playlists.length + 1}`);
    if (!name) return null;
    const p = { id: uid(), name, ids: [...new Set(ids)], created: Date.now() };
    S.playlists.push(p);
    savePlaylists();
    if (S.view.type === 'playlists') render();
    return p;
  }
  async function renamePlaylist() {
    const p = curPlaylist();
    const name = p && await askName('Rename playlist', p.name);
    if (!name) return;
    p.name = name;
    savePlaylists();
    render();
  }
  async function deletePlaylist() {
    const p = curPlaylist();
    if (!p) return;
    if (!confirm(`Delete the playlist “${p.name}”? The songs stay in your library.`)) return;
    S.playlists = S.playlists.filter((x) => x.id !== p.id);
    savePlaylists();
    go({ type: 'playlists' });
  }
  async function saveMix() {
    const m = S.mixes?.[S.view.id];
    if (!m) return;
    const p = await newPlaylist(m.tracks.map((t) => t.id), m.title);
    if (p) toast(`Saved “${p.name}” to Playlists`);
  }

  function enqueue(id, where) {
    const t = S.byId.get(id);
    if (!t) return;
    if (!S.queue.length) { S.orig = [id]; buildQueue(id); return loadAt(0, true); }
    if (where === 'next') {
      S.queue.splice(S.qi + 1, 0, id);
      S.orig.splice(Math.max(0, S.orig.indexOf(S.cur?.id)) + 1, 0, id);
    } else { S.queue.push(id); S.orig.push(id); }
    paintQueue();
    toast(where === 'next' ? `“${t.title}” plays next` : `Added “${t.title}” to the queue`);
  }

  const menuEl = $('#menu');
  const closeMenu = () => {
    if (menuEl.hidden) return;
    menuEl.hidden = true;
    if (menuEl.contains(document.activeElement) && menuOpener?.isConnected) menuOpener.focus(); // keyboard users land back where they were
  };
  let menuOpener = null;
  function openMenu(id, x, y, qi = null, opener = null) {
    if (!S.byId.get(id)) return;
    const inPl = S.view.type === 'playlist';
    const mi = (m, label, extra = '') => `<button role="menuitem" data-m="${m}" ${extra}>${label}</button>`;
    menuEl.innerHTML = [
      mi('only', 'Play this, then similar songs'), mi('next', 'Play next'), mi('queue', 'Add to queue'),
      qi != null ? `<div class="m-sep"></div>${mi('qup', 'Move up in queue')}${mi('qdown', 'Move down in queue')}${mi('qremove', 'Remove from queue')}` : '',
      '<div class="m-sep"></div>', '<div class="m-h">Add to playlist</div>',
      ...S.playlists.map((p) => mi('pl', `<span class="m-ck">${p.ids.includes(id) ? '✓' : ''}</span>${esc(p.name)}`, `data-pl="${p.id}"`)),
      mi('newpl', 'New playlist…'),
      inPl ? `<div class="m-sep"></div>${mi('plup', 'Move up in playlist')}${mi('pldown', 'Move down in playlist')}${mi('remove', 'Remove from this playlist')}` : '',
      '<div class="m-sep"></div>', mi('reveal', 'Show in folder'),
      mi('ly-toggle', 'Lyrics <span aria-hidden="true">›</span>', 'aria-expanded="false"'),
      `<div class="m-sub" hidden>${mi('ly-retry', 'Search for lyrics again')}${mi('ly-fix', 'Choose a match…')}${mi('ly-edit', 'Add or edit lyrics…')}</div>`,
    ].join('');
    menuEl.dataset.id = id;
    menuEl.dataset.qi = qi ?? '';
    menuOpener = opener;
    menuEl.hidden = false;
    menuEl.querySelector('button')?.focus();
    const w = menuEl.offsetWidth, h = menuEl.offsetHeight;
    menuEl.style.left = Math.max(8, Math.min(x, innerWidth - w - 8)) + 'px';
    menuEl.style.top = Math.max(8, y + h > innerHeight - 8 ? y - h : y) + 'px';
  }
  document.addEventListener('pointerdown', (e) => { if (!menuEl.hidden && !e.target.closest('#menu')) closeMenu(); }, true);
  window.addEventListener('blur', closeMenu);
  menuEl.addEventListener('keydown', (e) => { // arrows move through the items
    const i = e.key === 'ArrowDown' ? 1 : e.key === 'ArrowUp' ? -1 : 0;
    if (!i) return;
    e.preventDefault();
    const items = $$('button', menuEl).filter((b) => b.offsetParent !== null);
    items[(items.indexOf(document.activeElement) + i + items.length) % items.length]?.focus();
  });

  function queueClear() {
    if (mix) return toast('Wait for the fade to finish');
    S.queue.length = S.qi + 1;
    S.orig = S.queue.slice();
    S.single = S.auto = false;
    paintQueue();
    toast('Cleared what was up next');
  }
  function queueEdit(op, qi) {
    if (mix) return toast('Wait for the fade to finish');
    const id = S.queue[qi];
    if (id == null || qi <= S.qi) return;
    if (op === 'remove') {
      S.queue.splice(qi, 1);
      const o = S.orig.indexOf(id);
      if (o >= 0) S.orig.splice(o, 1);
    } else {
      const j = op === 'up' ? qi - 1 : qi + 1;
      if (j <= S.qi || j >= S.queue.length) return;
      [S.queue[qi], S.queue[j]] = [S.queue[j], S.queue[qi]];
    }
    paintQueue();
  }
  function movePlaylistItem(id, d) {
    const p = curPlaylist();
    const i = p ? p.ids.indexOf(id) : -1;
    if (i < 0 || i + d < 0 || i + d >= p.ids.length) return;
    [p.ids[i], p.ids[i + d]] = [p.ids[i + d], p.ids[i]];
    savePlaylists();
    S.view.keepScroll = true;
    render();
  }

  menuEl.addEventListener('click', async (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    const id = menuEl.dataset.id;
    const m = b.dataset.m;
    if (m === 'ly-toggle') { // opens the lyrics group without closing the menu
      const sub = $('.m-sub', menuEl);
      sub.hidden = !sub.hidden;
      b.setAttribute('aria-expanded', String(!sub.hidden));
      return;
    }
    const qi = menuEl.dataset.qi === '' ? null : +menuEl.dataset.qi;
    closeMenu();
    if (m === 'qup' || m === 'qdown' || m === 'qremove') return queueEdit(m.slice(1), qi);
    if (m === 'plup') return movePlaylistItem(id, -1);
    if (m === 'pldown') return movePlaylistItem(id, 1);
    if (m === 'only') playOnly(id);
    else if (m === 'next' || m === 'queue') enqueue(id, m);
    else if (m === 'reveal') api.reveal(id);
    else if (m === 'ly-retry') retryLyrics(id);
    else if (m === 'ly-fix') openFix(id);
    else if (m === 'ly-edit') openLyEditor(id);
    else if (m === 'newpl') { const p = await newPlaylist([id]); if (p) toast(`Added to “${p.name}”`); }
    else if (m === 'pl') {
      const p = S.playlists.find((x) => x.id === b.dataset.pl);
      if (!p) return;
      const at = p.ids.indexOf(id);
      if (at >= 0) { p.ids.splice(at, 1); toast(`Removed from “${p.name}”`); } else { p.ids.push(id); toast(`Added to “${p.name}”`); }
      savePlaylists();
    } else if (m === 'remove') {
      const p = curPlaylist();
      if (!p) return;
      p.ids = p.ids.filter((x) => x !== id);
      savePlaylists();
      render();
    }
  });

  // ---------- missing lyrics: retry, choose, add, time ----------
  const stamp = (t) => { const cs = Math.round(t * 100), m = Math.floor(cs / 6000); return `${String(m).padStart(2, '0')}:${((cs % 6000) / 100).toFixed(2).padStart(5, '0')}`; };
  const stripStamps = (l) => l.replace(/^\s*(?:\[[^\]]*\]\s*)+/, '').replace(/<\d+:\d+(?:[.:]\d+)?>/g, '').trim();
  const toLrcText = (ly) => (ly?.synced ? ly.synced.map((l) => `[${stamp(l.t)}]${l.text}`).join('\n') : ly?.plain || '');

  function setLyrics(id, ly) {
    if (S.cur?.id !== id) return;
    S.lyrics = ly || { none: true };
    paintLyrics();
    send({ type: 'lyrics', lyrics: S.lyrics });
  }

  async function retryLyrics(id) {
    if (id === S.cur?.id) { S.lyrics = null; paintLyrics(); }
    const ly = await api.retryLyrics(id);
    setLyrics(id, ly);
    if (S.view.type === 'nolyrics') loadLyStat();
    toast(ly && !ly.none ? 'Found lyrics' : ly?.reason === 'off' ? 'Online lookup is turned off in Settings' : ly?.reason === 'network' ? 'Couldn’t reach the lyrics database' : 'Still no lyrics for that song');
  }

  function paintLyTools() {
    const el = $('#lyTools');
    if (!el) return;
    const ly = S.lyrics;
    if (DISPLAY || !S.cur || !ly || S.tab !== 'lyrics') { el.hidden = true; el.innerHTML = ''; return; }
    const b = (k, label) => `<button class="chip glass sm" data-ly="${k}">${label}</button>`;
    if (S.cur.live) { // someone else's song: no editing, just a way to line the words up with what is heard
      if (!ly.synced) { el.hidden = true; el.innerHTML = ''; return; }
      const off = LIVE.off ? ` ${LIVE.off > 0 ? '+' : '−'}${Math.abs(LIVE.off).toFixed(1)}s` : '';
      el.innerHTML = `<span class="ly-hint">Words off? Click the line you hear.</span>${b('nudge-', '−0.5s')}${b('nudge+', '+0.5s')}${LIVE.off ? b('nudge0', `Reset${off}`) : ''}`;
      el.hidden = false;
      return;
    }
    const out = [];
    if (ly.none) {
      if (ly.reason === 'off') out.push(b('enable', 'Turn on online lookup'));
      else if (!ly.instrumental) out.push(b('retry', 'Search again'));
      out.push(b('fix', 'Choose a match…'), b('edit', 'Add lyrics…'));
    } else {
      if (!ly.synced) out.push(b('sync', 'Tap along to time'));
      out.push(b('fix', 'Choose a match…'), b('edit', 'Edit…'));
      if (ly.user) out.push(b('reset', 'Use original'));
    }
    el.innerHTML = out.join('');
    el.hidden = false;
  }
  main.addEventListener('click', async (e) => {
    const b = e.target.closest('[data-ly]');
    if (!b || !S.cur) return;
    const id = S.cur.id, k = b.dataset.ly;
    if (k === 'nudge-') return nudgeLive(-0.5);
    if (k === 'nudge+') return nudgeLive(0.5);
    if (k === 'nudge0') return nudgeLive(0);
    if (k === 'retry') retryLyrics(id);
    else if (k === 'fix') openFix(id);
    else if (k === 'edit') openLyEditor(id);
    else if (k === 'sync') startSync(id, toLrcText(S.lyrics));
    else if (k === 'enable') { S.settings = await api.setSetting('onlineLyrics', true); retryLyrics(id); }
    else if (k === 'reset') { setLyrics(id, await api.clearLyrics(id)); toast('Went back to the original lyrics'); }
  });

  // editor: paste, import a file, or type lyrics (plain text or [mm:ss.xx] lines)
  const lyEd = { id: null };
  function openLyEditor(id) {
    const t = S.byId.get(id);
    if (!t) return;
    lyEd.id = id;
    const here = id === S.cur?.id;
    $('#lyEdSong').textContent = `${t.title} — ${t.artist || 'Unknown Artist'}`;
    $('#lyEdText').value = here && S.lyrics && !S.lyrics.none ? toLrcText(S.lyrics) : '';
    $('#lyEdSync').disabled = !here;
    $('#lyEdSync').title = here ? 'Play the song and tap along to time each line' : 'Play this song first to time its lyrics';
    $('#lyEd').hidden = false;
    $('#lyEdText').focus();
  }
  const closeLyEditor = () => { $('#lyEd').hidden = true; lyEd.id = null; };
  $('#lyEdCancel').addEventListener('click', closeLyEditor);
  $('#lyEd').addEventListener('mousedown', (e) => { if (e.target.id === 'lyEd') closeLyEditor(); });
  $('#lyEdFile').addEventListener('click', async () => {
    const text = await api.lyricsFile();
    if (text != null) $('#lyEdText').value = text;
  });
  $('#lyEdForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const id = lyEd.id;
    const ly = await api.saveLyrics(id, $('#lyEdText').value);
    if (!ly) return toast('Add some lyrics first');
    closeLyEditor();
    setLyrics(id, ly);
    toast('Lyrics saved');
    if (S.view.type === 'nolyrics') loadLyStat();
  });
  $('#lyEdSync').addEventListener('click', () => { const id = lyEd.id, text = $('#lyEdText').value; closeLyEditor(); startSync(id, text); });

  // tap along: press Space as each line starts and the timestamps are built from the playback position
  const sync = { id: null, lines: [], stamps: [], timer: 0 };
  function startSync(id, text) {
    const lines = text.split(/\r?\n/).map(stripStamps).filter(Boolean);
    if (lines.length < 3) return toast('Add a few lines of lyrics first');
    if (S.cur?.id !== id) return toast('Play the song first, then time its lyrics');
    Object.assign(sync, { id, lines, stamps: [] });
    $('#lySync').hidden = false;
    $('#lySyncBox').focus();
    seekTo(0);
    if (audio.paused) start();
    paintSync();
    clearInterval(sync.timer);
    sync.timer = setInterval(() => {
      if (S.cur?.id !== sync.id) { endSync(); toast('Timing stopped because the song changed'); return; }
      $('#lySyncTime').textContent = fmt(audio.currentTime);
    }, 200);
  }
  function paintSync() {
    const i = sync.stamps.length, L = sync.lines;
    $('#lySyncLines').innerHTML = [i - 1, i, i + 1, i + 2].map((k, n) => `<p class="${n === 1 ? 'cur' : n === 0 ? 'prev' : ''}">${esc(L[k] ?? '')}</p>`).join('');
    $('#lySyncCount').textContent = `Line ${Math.min(i + 1, L.length)} of ${L.length}`;
    $('#lySyncUndo').disabled = !i;
  }
  function syncTap() {
    const i = sync.stamps.length;
    sync.stamps.push(Math.max(sync.stamps[i - 1] ?? 0, audio.currentTime - 0.2)); // allow for reaction time
    if (sync.stamps.length === sync.lines.length) return finishSync();
    paintSync();
  }
  function syncUndo() {
    const t = sync.stamps.pop();
    if (t == null) return;
    seekTo(Math.max(0, t - 3));
    paintSync();
  }
  async function finishSync() {
    const id = sync.id;
    const lrc = sync.lines.map((l, i) => `[${stamp(sync.stamps[i])}]${l}`).join('\n');
    endSync();
    const ly = await api.saveLyrics(id, lrc);
    if (ly) { setLyrics(id, ly); toast('Timed lyrics saved'); }
  }
  function endSync() { clearInterval(sync.timer); sync.id = null; $('#lySync').hidden = true; }
  function syncKey(e) {
    if (e.key === 'Escape') endSync();
    else if (e.key === ' ' || e.key === 'Enter') { e.preventDefault(); if (!e.repeat) syncTap(); }
    else if (e.key === 'Backspace') { e.preventDefault(); syncUndo(); }
  }
  $('#lySyncTap').addEventListener('click', syncTap);
  $('#lySyncUndo').addEventListener('click', syncUndo);
  $('#lySyncPlay').addEventListener('click', toggle);
  $('#lySyncCancel').addEventListener('click', endSync);

  // choose a match: search the lyrics database by hand and pick the right version
  const lyFix = { id: null };
  function openFix(id) {
    const t = S.byId.get(id);
    if (!t) return;
    lyFix.id = id;
    $('#lyFixTitle').value = t.title;
    $('#lyFixArtist').value = t.artist || t.albumArtist || '';
    $('#lyFix').hidden = false;
    runFix();
  }
  async function runFix() {
    const id = lyFix.id, box = $('#lyFixList'), dur = S.byId.get(id)?.duration || 0;
    box.innerHTML = '<div class="fix-msg">Searching…</div>';
    const r = await api.searchLyrics($('#lyFixTitle').value, $('#lyFixArtist').value);
    if (lyFix.id !== id) return;
    if (r.error) { box.innerHTML = '<div class="fix-msg">Couldn’t reach the lyrics database. Check your connection and try again.</div>'; return; }
    if (!r.list.length) { box.innerHTML = '<div class="fix-msg">Nothing found. Try a shorter title, or just the first artist.</div>'; return; }
    const off = (h) => Math.abs((h.duration || 0) - dur) - (h.synced ? 3 : 0);
    box.innerHTML = r.list.sort((a, b) => off(a) - off(b)).map((h) => {
      const d = dur && h.duration ? Math.round(h.duration - dur) : 0;
      return `<button class="fix-row" data-hit="${h.id}"><span class="fx-t"><b>${esc(h.title)}</b><i class="badge ${h.synced ? 'on' : ''}">${h.synced ? 'Synced' : 'Plain'}</i></span>
        <span class="fx-s">${esc(h.artist)}${h.album ? ' · ' + esc(h.album) : ''} · ${fmt(h.duration)}${Math.abs(d) > 3 ? ` (${d > 0 ? '+' : '−'}${Math.abs(d)}s)` : ''}</span>
        <small>${esc(h.snip)}</small></button>`;
    }).join('');
  }
  $('#lyFixForm').addEventListener('submit', (e) => { e.preventDefault(); runFix(); });
  $('#lyFixClose').addEventListener('click', () => { $('#lyFix').hidden = true; lyFix.id = null; });
  $('#lyFix').addEventListener('mousedown', (e) => { if (e.target.id === 'lyFix') $('#lyFixClose').click(); });
  $('#lyFixList').addEventListener('click', async (e) => {
    const b = e.target.closest('[data-hit]');
    if (!b) return;
    const id = lyFix.id;
    const ly = await api.pickLyrics(id, +b.dataset.hit);
    $('#lyFixClose').click();
    if (!ly) return toast('Couldn’t use that one');
    setLyrics(id, ly);
    toast('Lyrics updated');
    if (S.view.type === 'nolyrics') loadLyStat();
  });

  // whole-library search + the list of songs that still have nothing
  const lyScanLabel = () => {
    const p = S.lyScan;
    if (p?.running) return `Searching… ${p.done.toLocaleString()} / ${p.total.toLocaleString()} checked · ${p.found.toLocaleString()} found`;
    return 'Look up every song that has not been checked yet, with the same smart matching. Sends titles, artists and lengths to lrclib.net.';
  };
  function scanLyrics() {
    if (!S.settings.onlineLyrics) return toast('Turn on online lyrics lookup in Settings first');
    S.lyScan = { running: true, done: 0, total: 0, found: 0 };
    api.scanLyrics();
    if (S.view.type === 'nolyrics') render();
    if (!$('#modal').hidden) renderSettings();
  }
  api.onLyricsProgress((p) => {
    S.lyScan = p;
    const bar = $('#scan');
    if (p.running) {
      bar.hidden = false;
      $('#scanTxt').textContent = `Finding lyrics ${p.done.toLocaleString()} / ${p.total.toLocaleString()} · ${p.found.toLocaleString()} found`;
      $('#scanBar').style.width = (p.total ? (p.done / p.total) * 100 : 0) + '%';
      const prog = $('#lyProg');
      if (prog) prog.textContent = lyScanLabel();
      const lab = $('#lyScanLabel');
      if (lab) lab.textContent = lyScanLabel();
      return;
    }
    if (!S.scanning) bar.hidden = true;
    toast(p.error ? 'Lyrics search stopped: couldn’t reach the lyrics database' : `${p.stopped ? 'Stopped' : 'Done'}: found lyrics for ${p.found.toLocaleString()} songs`);
    if (!$('#modal').hidden) renderSettings();
    if (S.view.type === 'nolyrics') { loadLyStat(); render(); }
    if (S.cur) api.getLyrics(S.cur.id).then((ly) => { if (S.lyrics?.none && ly && !ly.none) setLyrics(S.cur.id, ly); });
  });

  async function loadLyStat() {
    S.lyStat = await api.lyricsStatus();
    if (S.view.type === 'nolyrics') { S.view.keepScroll = true; render(); }
  }
  function openMissing() {
    closeSettings();
    S.lyStat = null;
    go({ type: 'nolyrics' });
    loadLyStat();
  }
  function noLyricsView() {
    const st = S.lyStat;
    const pick = (ids) => ids.map((id) => S.byId.get(id)).filter(Boolean);
    const none = st ? pick(st.none) : [], plain = st ? pick(st.plain) : [];
    S.viewList = [...none, ...plain];
    const run = S.lyScan?.running;
    const section = (title, list, off) => (list.length ? `<div class="section-t">${title}</div><div class="list">${list.map((t, i) => rowHtml(t, off + i)).join('')}</div>` : '');
    return `<a class="back" data-view="songs" tabindex="0" role="link">‹ Songs</a>
      <div class="page-h"><h1>Missing lyrics</h1><span class="count">${st ? (none.length + plain.length).toLocaleString() : ''}</span><span class="spacer"></span>
      <button class="chip glass accent" data-act="${run ? 'ly-stop' : 'ly-scan'}">${run ? 'Stop' : 'Search all'}</button></div>
      <p class="hint" id="lyProg">${run ? lyScanLabel() : 'Songs that were looked up without a match, and songs that only have plain, untimed lyrics. “Search all” checks everything that has not been looked up yet. Use the ⋯ button on a song to choose a match, paste lyrics, or time them yourself.'}</p>
      ${!st ? '<p class="hint">Loading…</p>' : (none.length || plain.length) ? section('No lyrics found', none, 0) + section('Plain text only (not timed)', plain, none.length) : '<div class="empty glass"><h2>Nothing missing that we know of</h2><p>Songs show up here after they are looked up without a match. Press “Search all” to check the whole library.</p></div>'}`;
  }

  // ---------- settings, scanning, toast ----------
  let toastTimer;
  function toast(msg) {
    const t = $('#toast');
    t.textContent = msg; t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { t.hidden = true; }, 3200);
  }

  const xfLabel = () => (S.xfade ? `Songs overlap for ${S.xfade} seconds` : 'Off: songs play back to back');
  function renderSettings() {
    const secondOpen = $('#setSecond') ? $('#setSecond').open : S.screens > 1;
    $('#settingsBody').innerHTML = `
      <div class="set-h">Music folders</div>
      ${S.settings.folders.map((f) => `<div class="folder"><span title="${esc(f)}">${esc(f)}</span><button class="icon-btn" data-rm="${esc(f)}" title="Remove">${icon('x')}</button></div>`).join('') || '<div class="folder"><span>No folders yet</span></div>'}
      <div style="display:flex;gap:8px;margin-top:10px"><button class="chip glass accent" id="setAdd">${icon('folder-plus')}Add folder</button><button class="chip glass" id="setScan">Rescan now</button></div>
      <div class="set-h">Lyrics</div>
      <div class="toggle"><div>Look up lyrics online<small>Sends the song title, artist, album and length to lrclib.net when a song has no .lrc file or embedded lyrics. Results are cached locally.</small></div><button class="switch ${S.settings.onlineLyrics ? 'on' : ''}" role="switch" aria-checked="${!!(S.settings.onlineLyrics)}" id="setLy" aria-label="Toggle online lyrics"></button></div>
      <div class="toggle"><div>Songs without lyrics<small id="lyScanLabel">${lyScanLabel()}</small></div><div class="btn-pair"><button class="chip glass" id="setLyList">Review list</button><button class="chip glass" id="setLyScan">${S.lyScan?.running ? 'Stop' : 'Search all'}</button></div></div>
      <div class="set-h">Playback</div>
      <div class="toggle"><div>Crossfade<small id="xfLabel">${xfLabel()}</small></div><input type="range" id="setXf" min="0" max="12" step="1" value="${S.xfade}" style="--p:${(S.xfade / 12) * 100}%"></div>
      <div class="toggle"><div>Keep playing similar songs<small>After you pick “Play this, then similar songs” from a song's menu, the app builds the rest of the list from your library. Off: it stops after that song.</small></div><button class="switch ${S.smartNext ? 'on' : ''}" role="switch" aria-checked="${!!(S.smartNext)}" id="setSmart" aria-label="Toggle keep playing similar songs"></button></div>
      <div class="toggle"><div>Skip silent intros and outros<small>Songs start and blend where the music does. Each song is analysed the first time it is about to play, then remembered. Albums that run track to track stay gapless.</small></div><button class="switch ${S.autocue ? 'on' : ''}" role="switch" aria-checked="${!!(S.autocue)}" id="setCue" aria-label="Toggle autocue"></button></div>
      <details class="set-d" id="setSecond" ${secondOpen ? 'open' : ''}><summary class="set-h">Second screen${S.screens > 1 ? '' : ' (no second monitor found)'}</summary>
      <div class="toggle"><div>Open Now Playing on another monitor automatically<small>A fullscreen record and lyrics view on your other display whenever one is connected. Press Esc on it to close.</small></div><button class="switch ${S.settings.autoDisplay ? 'on' : ''}" role="switch" aria-checked="${!!(S.settings.autoDisplay)}" id="setAuto" aria-label="Toggle automatic second screen"></button></div>
      <div class="toggle"><div>Screen-edge lights<small>Lights that flash around the border of the second screen with the beat.</small></div><button class="switch ${S.settings.edgeLights ? 'on' : ''}" role="switch" aria-checked="${!!(S.settings.edgeLights)}" id="setEdge" aria-label="Toggle screen-edge lights"></button></div>
      <div class="toggle"><div>Light colour<small>Match the album art, or cycle through the rainbow on every beat.</small></div><select class="chip glass" id="setEdgeCol"><option value="art" ${S.settings.edgeColor !== 'rainbow' ? 'selected' : ''}>Match album art</option><option value="rainbow" ${S.settings.edgeColor === 'rainbow' ? 'selected' : ''}>Rainbow</option></select></div></details>
      <div class="set-h">Library</div><div style="color:var(--text-dim)">${S.tracks.length.toLocaleString()} songs · ${S.albums.length.toLocaleString()} albums · ${S.artists.length.toLocaleString()} artists</div>`;
  }
  const openSettings = () => { renderSettings(); $('#modal').hidden = false; };
  const closeSettings = () => { $('#modal').hidden = true; };
  $('#openSettings').addEventListener('click', openSettings);
  $('#closeSettings').addEventListener('click', closeSettings);
  $('#modal').addEventListener('click', async (e) => {
    if (e.target.id === 'modal') return closeSettings();
    const rm = e.target.closest('[data-rm]');
    if (rm) { S.settings = await api.removeFolder(rm.dataset.rm); renderSettings(); return rescan(); }
    if (e.target.closest('#setAdd')) return addFolder();
    if (e.target.closest('#setScan')) { closeSettings(); return rescan(); }
    if (e.target.closest('#setAuto')) { S.settings = await api.setSetting('autoDisplay', !S.settings.autoDisplay); renderSettings(); if (S.settings.autoDisplay) api.openDisplay(); return; }
    if (e.target.closest('#setSmart')) { S.smartNext = !S.smartNext; store.set({ smartNext: S.smartNext }); renderSettings(); return; }
    if (e.target.closest('#setCue')) { S.autocue = !S.autocue; store.set({ autocue: S.autocue }); renderSettings(); return; }
    if (e.target.closest('#setEdge')) { await toggleEdge(); renderSettings(); return; }
    if (e.target.closest('#setLyList')) return openMissing();
    if (e.target.closest('#setLyScan')) { if (S.lyScan?.running) api.stopLyricsScan(); else scanLyrics(); return; }
    if (e.target.closest('#setLy')) { S.settings = await api.setSetting('onlineLyrics', !S.settings.onlineLyrics); renderSettings(); }
  });

  $('#modal').addEventListener('input', (e) => {
    if (e.target.id !== 'setXf') return;
    S.xfade = +e.target.value;
    e.target.style.setProperty('--p', (S.xfade / 12) * 100 + '%');
    $('#xfLabel').textContent = xfLabel();
    store.set({ xfade: S.xfade });
  });
  $('#modal').addEventListener('change', async (e) => {
    if (e.target.id !== 'setEdgeCol') return;
    S.settings = await api.setSetting('edgeColor', e.target.value);
    pushEdge();
  });

  async function addFolder() {
    const before = S.settings.folders.length;
    S.settings = await api.addFolder();
    if (!$('#modal').hidden) renderSettings();
    if (S.settings.folders.length !== before) rescan();
  }

  api.onScan(({ done, total }) => {
    if (!S.scanning) return; // a progress event that lands after the scan finished must not bring the bar back
    $('#scan').hidden = false;
    $('#scanTxt').textContent = `Scanning ${done.toLocaleString()} / ${total.toLocaleString()}`;
    $('#scanBar').style.width = (total ? (done / total) * 100 : 0) + '%';
  });

  window.__rescan = () => rescan(); // called by native.js when the library folders change on disk
  async function rescan() {
    S.scanning = true;
    $('#scan').hidden = false;
    $('#scanTxt').textContent = 'Scanning…';
    if (!S.tracks.length) render();
    const tracks = await api.scan();
    S.scanning = false;
    $('#scan').hidden = true;
    // the main process finishes files in whatever order its workers do, so compare as a set and include the tags:
    // an order-only difference isn't a change, and a retagged file (same id, new title) is
    const old = new Map(S.tracks.map((t) => [t.id, JSON.stringify(t)]));
    const changed = tracks.length !== old.size || tracks.some((t) => old.get(t.id) !== JSON.stringify(t));
    if (changed) {
      S.tracks = tracks;
      S.mixes = null;
      buildIndex();
      if (S.view.type === 'album' || S.view.type === 'artist') S.view = { type: 'songs' };
      else if (S.view.type === 'mix') S.view = { type: 'foryou' }; // S.mixes was just cleared; mixView(undefined) would throw
      if (S.view.type !== 'now') render();
    }
    if (!$('#modal').hidden) renderSettings();
  }

  // ---------- boot ----------
  // ---------- second screen ----------
  function onMirror(m) {
    if (m.type === 'track') {
      if (!m.track) { S.cur = null; S.lyrics = null; document.title = APP; setBackground(''); paintNow(false, true); return; } // live mode ended with nothing to go back to
      const first = !S.cur;
      S.cur = m.track; S.lyrics = m.lyrics; S.lyricIdx = -1;
      document.title = `${S.cur.title} · ${APP}`;
      setBackground(artUrl(S.cur));
      paintNow(true, first);
    } else if (m.type === 'lyrics') {
      S.lyrics = m.lyrics; paintLyrics();
    } else if (m.type === 'accent') {
      setAccent(m.accent);
    } else if (m.type === 'time') {
      mirror.t = m.t; mirror.at = performance.now(); mirror.bars = m.bars; mirror.playing = m.playing;
      S.playing = m.playing;
      document.body.classList.toggle('paused', !m.playing);
      kick();
    } else if (m.type === 'state') {
      // play/pause arrives on its own channel so the record on this screen stops the instant the music does
      mirror.t = m.t; mirror.at = performance.now(); mirror.playing = m.playing;
      S.playing = m.playing;
      document.body.classList.toggle('paused', !m.playing);
      tick();
      kick();
    } else if (m.type === 'edge') {
      setEdge(m.on, m.color);
    }
  }

  api.onDisplayChanged(({ open, screens }) => {
    mirror.on = open && !DISPLAY;
    S.screens = screens;
    if (!$('#modal').hidden) renderSettings();
    $('#bDisplay').classList.toggle('on', mirror.on);
    $('#bDisplay').setAttribute('aria-pressed', mirror.on);
  });
  api.onMirrorRequest(() => {
    pushEdge();
    if (!S.cur) return;
    send({ type: 'track', track: S.cur, lyrics: S.lyrics });
    if (S.accent) send({ type: 'accent', accent: S.accent });
    mirror.lastSend = 0;
    kick();
  });
  $('#bDisplay').addEventListener('click', async () => {
    if (mirror.on) return api.closeDisplay();
    const r = await api.openDisplay();
    if (!r.ok) toast('Connect a second monitor to use Display mode');
  });

  (async function init() {
    if (DISPLAY) {
      S.view = { type: 'now' };
      S.vizOn = true;
      render();
      api.onMirror(onMirror);
      api.mirrorRequest();
      return;
    }
    const saved = store.get();
    S.sort = saved.sort || 'title';
    S.shuffle = !!saved.shuffle;
    S.repeat = saved.repeat || 'off';
    S.vizOn = saved.vizOn !== false;
    $('#bViz').classList.toggle('on', S.vizOn);
    $('#bViz').setAttribute('aria-pressed', S.vizOn);
    setVolume(saved.volume ?? 0.8);
    S.xfade = Math.max(0, Math.min(12, saved.xfade ?? 6));
    S.autocue = saved.autocue !== false;
    S.smartNext = saved.smartNext !== false;
    syncModes();
    const [pls, stats, analysis] = await Promise.all([api.dataGet('playlists'), api.dataGet('stats'), api.dataGet('analysis')]);
    S.playlists = Array.isArray(pls) ? pls : [];
    S.stats = stats || {};
    S.analysis = analysis || {};

    const lib = await api.getLibrary();
    S.settings = lib.settings;
    S.tracks = lib.tracks;
    buildIndex();
    render();

    // restore the last song, paused, so the record is on the platter at launch
    const last = saved.lastId && S.byId.get(saved.lastId);
    if (last) {
      S.orig = S.tracks.slice().sort(sorters.title).map((t) => t.id);
      buildQueue(last.id);
      S.cur = last;
      audio.src = `media://track/${last.id}`;
      onTrackChange();
    }
    rescan();
  })();
})();
