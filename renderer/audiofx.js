// 10-band equalizer and loudness levelling, injected into the main window before app.js runs (see native.js).
// The app builds  deck gain -> analyser -> destination.  We intercept that last connect() and put our chain in
// the middle:  analyser -> 10 EQ filters -> headroom -> loudness gain -> limiter -> destination.
// The visualizer keeps reading the analyser, so it still shows the untouched signal.
(() => {
  if (window.__audiofx) return;
  window.__audiofx = { state: () => ({ built: !!chain, db: currentDb, info, activeId, gain: chain ? chain.level.gain.value : null, band0: chain ? chain.filters[0].gain.value : null }) };
  if (new URLSearchParams(location.search).has('display')) return;

  const $ = (s) => document.querySelector(s);
  const load = (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } };
  const save = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* storage unavailable */ } };

  const FREQS = [31, 62, 125, 250, 500, 1000, 2000, 4000, 8000, 16000];
  const FREQ_LABELS = ['31', '62', '125', '250', '500', '1k', '2k', '4k', '8k', '16k'];
  const PRESETS = {
    Flat: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
    'Bass boost': [6, 5, 4, 2, 0, 0, 0, 0, 0, 0],
    'Treble boost': [0, 0, 0, 0, 0, 1, 2, 4, 5, 6],
    Vocal: [-2, -2, -1, 1, 3, 3, 2, 1, 0, -1],
    Rock: [4, 3, 2, 0, -1, -1, 1, 3, 4, 4],
    Electronic: [5, 4, 1, 0, -2, 2, 1, 3, 4, 5],
    Acoustic: [3, 3, 2, 1, 1, 1, 2, 2, 3, 2],
    Loudness: [5, 3, 0, 0, -1, 0, 0, -1, 3, 4],
    'Late night': [-4, -2, 0, 1, 2, 2, 1, 0, -2, -4],
  };
  const TARGET_DB = -14; // RMS level that tracks without ReplayGain tags are levelled towards

  let cfg = { on: true, bands: PRESETS.Flat.slice(), preset: 'Flat', level: true, ...load('wl-eq', {}) };
  if (!Array.isArray(cfg.bands) || cfg.bands.length !== 10) cfg.bands = PRESETS.Flat.slice();
  const persist = () => save('wl-eq', cfg);

  // ---- audio graph ----
  const analysers = new WeakSet();
  const origCreate = AudioContext.prototype.createAnalyser;
  AudioContext.prototype.createAnalyser = function () {
    const a = origCreate.apply(this, arguments);
    analysers.add(a);
    return a;
  };

  let chain = null; // { ctx, filters, pre, level, analyser }
  const origConnect = AudioNode.prototype.connect;
  AudioNode.prototype.connect = function (dest) {
    if (!chain && analysers.has(this) && dest === this.context.destination) {
      try {
        chain = build(this);
        origConnect.call(this, chain.filters[0]);
        origConnect.call(chain.limiter, dest);
        applyEq();
        applyLevel(currentDb, true);
        return dest;
      } catch { chain = null; /* fall through to the plain connection */ }
    }
    return origConnect.apply(this, arguments);
  };

  function build(analyser) {
    const ctx = analyser.context;
    const filters = FREQS.map((f, i) => {
      const b = ctx.createBiquadFilter();
      b.type = i === 0 ? 'lowshelf' : i === FREQS.length - 1 ? 'highshelf' : 'peaking';
      b.frequency.value = f;
      b.Q.value = 1.1;
      return b;
    });
    const pre = ctx.createGain();
    const level = ctx.createGain();
    const limiter = ctx.createDynamicsCompressor(); // catches peaks pushed over 0 dBFS by boosts or loudness gain
    limiter.threshold.value = -2; limiter.knee.value = 0; limiter.ratio.value = 20; limiter.attack.value = 0.003; limiter.release.value = 0.12;
    filters.forEach((f, i) => { if (i) origConnect.call(filters[i - 1], f); });
    origConnect.call(filters[filters.length - 1], pre);
    origConnect.call(pre, level);
    origConnect.call(level, limiter);
    return { ctx, filters, pre, level, limiter, analyser };
  }

  function applyEq() {
    if (!chain) return;
    const t = chain.ctx.currentTime;
    const gains = cfg.on ? cfg.bands : cfg.bands.map(() => 0);
    gains.forEach((g, i) => chain.filters[i].gain.setTargetAtTime(g, t, 0.03));
    // headroom: pull the whole signal down by part of the biggest boost so boosts don't clip
    const head = cfg.on ? -Math.max(0, ...cfg.bands) * 0.6 : 0;
    chain.pre.gain.setTargetAtTime(Math.pow(10, head / 20), t, 0.05);
  }

  // ---- loudness levelling ----
  // Tag first (ReplayGain, read by the main process); otherwise measure the track while it plays and remember the result.
  let currentDb = 0;
  let activeId = null;
  const learned = load('wl-rg', {}); // id -> dB
  const tags = {};                   // id -> dB | null (null = no tag)
  const asked = new Set();
  let info = { src: '', db: 0 };

  function applyLevel(db, instant) {
    currentDb = db;
    if (!chain) return;
    const t = chain.ctx.currentTime;
    const g = cfg.level ? Math.pow(10, db / 20) : 1;
    if (instant) chain.level.gain.setValueAtTime(g, t);
    else chain.level.gain.setTargetAtTime(g, t, 1.2);
    paintInfo();
  }

  const trackId = (el) => (/media:\/\/track\/([^/?#]+)/.exec(el.currentSrc || el.src || '') || [])[1] || null;
  const decks = () => [$('#audio'), $('#audio2')].filter(Boolean);

  function activeDeck() {
    const playing = decks().filter((a) => !a.paused && !a.ended);
    if (playing.length > 1) return playing.sort((a, b) => a.currentTime - b.currentTime)[0]; // newer track mid-crossfade
    return playing[0] || null;
  }

  function dbFor(id) {
    if (tags[id] != null) { info = { src: 'ReplayGain tag', db: tags[id] }; return tags[id]; }
    if (learned[id] != null) { info = { src: 'measured', db: learned[id] }; return learned[id]; }
    info = { src: tags[id] === null ? 'measuring…' : '', db: 0 };
    return 0;
  }

  let meas = { id: null, sum: 0, n: 0, lastSave: 0 };
  function onTrack(id) {
    activeId = id;
    meas = { id, sum: 0, n: 0, lastSave: 0 };
    applyLevel(id ? dbFor(id) : 0);
    if (id && !asked.has(id) && window.__wlNative) {
      asked.add(id);
      window.__wlNative(JSON.stringify({ op: 'rg', id }));
    }
  }

  window.__wlReply = (msg) => {
    if (!msg || msg.op !== 'rg') return;
    tags[msg.id] = typeof msg.db === 'number' ? msg.db : null;
    if (msg.id === activeId) applyLevel(dbFor(msg.id));
  };

  const buf = new Float32Array(2048);
  function measure() {
    const el = activeDeck();
    if (!chain || !el || !cfg.level || activeId == null || tags[activeId] != null) return;
    if (decks().filter((a) => !a.paused).length > 1 || el.muted || el.playbackRate !== 1) return; // skip crossfades and scratching
    chain.analyser.getFloatTimeDomainData(buf);
    let s = 0;
    for (let i = 0; i < buf.length; i++) s += buf[i] * buf[i];
    let ms = s / buf.length;
    const vol = Math.max(el.volume, 0.02); // element volume is applied before the analyser: undo it
    ms /= vol * vol;
    if (ms < 1e-7) return; // silence between phrases or tracks would drag the average down
    meas.sum += ms; meas.n++;
    if (meas.n >= 32 && meas.n % 8 === 0) { // after ~8 s, then every ~2 s
      const db = Math.max(-12, Math.min(6, TARGET_DB - 10 * Math.log10(meas.sum / meas.n)));
      learned[activeId] = Math.round(db * 10) / 10;
      applyLevel(learned[activeId]);
      info = { src: 'measured', db: learned[activeId] };
      if (performance.now() - meas.lastSave > 10000) {
        meas.lastSave = performance.now();
        const keys = Object.keys(learned);
        if (keys.length > 6000) delete learned[keys[0]];
        save('wl-rg', learned);
      }
    }
  }

  setInterval(() => {
    const el = activeDeck();
    if (el) { const id = trackId(el); if (id !== activeId) onTrack(id); }
    measure();
  }, 250);

  // ---- panel ----
  const css = `
#bEq.on { color: var(--accent); filter: brightness(1.4); }
.eq-panel { position: fixed; right: 18px; bottom: calc(var(--player-h, 96px) + 14px); z-index: 25; width: min(520px, calc(100vw - 36px)); padding: 16px 18px 14px; --r: 24px;
  background: linear-gradient(135deg, rgba(44, 44, 58, .86), rgba(22, 22, 30, .8)); user-select: none; }
.eq-panel[hidden] { display: none; }
.eq-top { display: flex; align-items: center; gap: 10px; margin-bottom: 10px; }
.eq-top h3 { margin: 0; font-size: 15px; flex: 1; }
.eq-top .chip { height: 30px; padding: 0 12px; font-size: 13px; }
.eq-bands { display: grid; grid-template-columns: repeat(10, 1fr); gap: 4px; align-items: end; }
.eq-band { display: flex; flex-direction: column; align-items: center; gap: 4px; }
.eq-band output { font-size: 11px; color: var(--text-dim); font-variant-numeric: tabular-nums; height: 14px; }
.eq-band label { font-size: 11px; color: var(--text-faint); }
.eq-panel input.eqs { writing-mode: vertical-lr; direction: rtl; width: 22px; height: 130px; }
.eq-panel input.eqs::-webkit-slider-runnable-track { width: 5px; height: auto; background: linear-gradient(to bottom, rgba(255,255,255,.28), rgba(255,255,255,.28)); }
.eq-panel input.eqs::-webkit-slider-thumb { opacity: 1; transform: none; margin-top: 0; margin-left: -4.5px; background: var(--accent); }
.eq-panel.off .eq-bands { opacity: .4; }
.eq-foot { display: flex; align-items: center; gap: 12px; margin-top: 12px; font-size: 13px; color: var(--text-dim); }
.eq-foot .grow { flex: 1; }
.eq-foot input[type=checkbox], .eq-top input[type=checkbox] { accent-color: var(--accent); width: 15px; height: 15px; margin: 0 6px 0 0; vertical-align: -3px; }
.eq-foot label, .eq-top label { cursor: pointer; display: inline-flex; align-items: center; }
`;
  const style = document.createElement('style');
  style.textContent = css;
  // <html> does not exist yet when this runs at document start
  const mount = () => (document.head || document.documentElement).appendChild(style);
  if (document.documentElement) mount(); else document.addEventListener("DOMContentLoaded", mount, { once: true });

  let panel, infoEl;
  const fmtDb = (v) => (v > 0 ? '+' : v < 0 ? '−' : '') + Math.abs(v).toFixed(v % 1 ? 1 : 0);

  function paintInfo() {
    if (!infoEl) return;
    infoEl.textContent = !cfg.level ? 'Loudness levelling off' : info.src ? `${fmtDb(Math.round(info.db * 10) / 10)} dB · ${info.src}` : 'Levelling: waiting for a track';
  }

  function sync() {
    if (!panel) return;
    panel.classList.toggle('off', !cfg.on);
    panel.querySelectorAll('input.eqs').forEach((r, i) => { r.value = cfg.bands[i]; panel.querySelectorAll('.eq-band output')[i].textContent = fmtDb(cfg.bands[i]); });
    panel.querySelector('#eqOn').checked = cfg.on;
    panel.querySelector('#eqLevel').checked = cfg.level;
    const sel = panel.querySelector('#eqPreset');
    sel.value = PRESETS[cfg.preset] && PRESETS[cfg.preset].every((v, i) => v === cfg.bands[i]) ? cfg.preset : 'Custom';
    $('#bEq')?.classList.toggle('on', cfg.on && cfg.bands.some((v) => v !== 0));
    paintInfo();
  }

  function buildPanel() {
    panel = document.createElement('div');
    panel.className = 'eq-panel glass';
    panel.id = 'eqPanel';
    panel.hidden = true;
    panel.innerHTML = `
      <div class="eq-top"><h3>Equalizer</h3>
        <label><input type="checkbox" id="eqOn">On</label>
        <select class="chip glass" id="eqPreset">${Object.keys(PRESETS).map((p) => `<option>${p}</option>`).join('')}<option value="Custom">Custom</option></select>
      </div>
      <div class="eq-bands">${FREQ_LABELS.map((l, i) => `<div class="eq-band"><output></output><input class="eqs" type="range" min="-12" max="12" step="0.5" value="0" data-i="${i}" aria-label="${l} Hz"><label>${l}</label></div>`).join('')}</div>
      <div class="eq-foot"><label><input type="checkbox" id="eqLevel">Even out loudness</label><span id="eqInfo"></span><span class="grow"></span><button class="chip glass" id="eqReset">Reset</button></div>`;
    document.body.appendChild(panel);
    infoEl = panel.querySelector('#eqInfo');
    panel.addEventListener('input', (e) => {
      const r = e.target.closest('input.eqs');
      if (!r) return;
      cfg.bands[+r.dataset.i] = +r.value;
      cfg.preset = 'Custom';
      applyEq(); persist(); sync();
    });
    panel.querySelector('#eqOn').addEventListener('change', (e) => { cfg.on = e.target.checked; applyEq(); persist(); sync(); });
    panel.querySelector('#eqLevel').addEventListener('change', (e) => { cfg.level = e.target.checked; applyLevel(activeId ? dbFor(activeId) : 0); persist(); sync(); });
    panel.querySelector('#eqPreset').addEventListener('change', (e) => {
      const p = PRESETS[e.target.value];
      if (!p) return;
      cfg.bands = p.slice(); cfg.preset = e.target.value; cfg.on = true;
      applyEq(); persist(); sync();
    });
    panel.querySelector('#eqReset').addEventListener('click', () => {
      cfg.bands = PRESETS.Flat.slice(); cfg.preset = 'Flat'; cfg.on = true;
      applyEq(); persist(); sync();
    });
    // click outside closes it
    document.addEventListener('pointerdown', (e) => {
      if (!panel.hidden && !e.target.closest('#eqPanel, #bEq')) panel.hidden = true;
    }, true);
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !panel.hidden) panel.hidden = true; });
    sync();
  }

  window.addEventListener('DOMContentLoaded', () => {
    const mute = $('#bMute');
    if (!mute) return;
    const b = document.createElement('button');
    b.className = 'icon-btn';
    b.id = 'bEq';
    b.title = 'Equalizer';
    b.setAttribute('aria-label', 'Equalizer');
    b.innerHTML = '<svg class="ic" viewBox="0 0 24 24"><g fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M5 4v16M12 4v16M19 4v16"/><circle cx="5" cy="14" r="2" fill="currentColor"/><circle cx="12" cy="8" r="2" fill="currentColor"/><circle cx="19" cy="15" r="2" fill="currentColor"/></g></svg>';
    mute.before(b);
    buildPanel();
    b.addEventListener('click', () => { panel.hidden = !panel.hidden; sync(); });
  });
})();
