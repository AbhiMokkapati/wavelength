// Turntable extras, injected into the main window before app.js runs (see native.js).
// Kept separate from app.js: it only watches the DOM, plus one hook to read bass from the app's analyser.
(() => {
  if (window.__record) return;
  window.__record = true;
  if (new URLSearchParams(location.search).has('display')) return;

  // ---- grab the app's analyser so the record can pulse with the bass ----
  const analysers = [];
  const origCreate = AudioContext.prototype.createAnalyser;
  AudioContext.prototype.createAnalyser = function () {
    const a = origCreate.apply(this, arguments);
    analysers.push(a);
    return a;
  };

  // ---- styles ----
  const css = `
.stage .record { scale: calc(1 + var(--bass, 0) * .014); cursor: grab; }
.stage .record.scratching { cursor: grabbing; animation-play-state: paused !important; }
.stage .glow { opacity: calc(.42 + var(--bass, 0) * .4); scale: calc(1 + var(--bass, 0) * .06); }
.stage .record::after { content: ""; position: absolute; inset: 0; border-radius: 50%; pointer-events: none; opacity: calc(var(--bass, 0) * .5);
  background: radial-gradient(circle, transparent 38%, rgba(var(--accent-rgb), .55) 100%); mix-blend-mode: screen; }

/* vinyl variants: picture disc is the default look; the others show the cover only on the centre label */
body[class*="vinyl-"] .record #recArt { position: absolute; inset: 0; -webkit-mask-image: radial-gradient(circle, #000 0 33%, transparent 33.6%); mask-image: radial-gradient(circle, #000 0 33%, transparent 33.6%); }
body[class*="vinyl-"] .record .grooves { background:
  repeating-radial-gradient(circle at center, rgba(255, 255, 255, 0) 0 2px, rgba(255, 255, 255, .055) 2px 3px),
  radial-gradient(circle at center, transparent 0 34%, rgba(0, 0, 0, .35) 34.4%, transparent 36%); }
body.vinyl-black .record { background: radial-gradient(circle at 50% 50%, #1b1b20, #070709 72%); }
body.vinyl-clear .record { background: radial-gradient(circle at 50% 50%, rgba(235, 245, 255, .16), rgba(180, 210, 255, .07) 70%); -webkit-backdrop-filter: blur(3px); backdrop-filter: blur(3px); }
body.vinyl-clear .record .grooves { background:
  repeating-radial-gradient(circle at center, rgba(255, 255, 255, 0) 0 2px, rgba(255, 255, 255, .12) 2px 3px),
  radial-gradient(circle at center, transparent 0 34%, rgba(0, 0, 0, .25) 34.4%, transparent 36%); }
body.vinyl-color .record { background: radial-gradient(circle at 50% 50%, rgba(var(--accent-rgb), 1), rgba(var(--accent-rgb), .55) 75%), #111; }
`;
  const style = document.createElement('style');
  style.textContent = css;
  // <html> does not exist yet when this runs at document start
  const mount = () => (document.head || document.documentElement).appendChild(style);
  if (document.documentElement) mount(); else document.addEventListener("DOMContentLoaded", mount, { once: true });

  const VINYLS = ['picture', 'black', 'clear', 'color'];
  const LABELS = { picture: 'Picture disc', black: 'Black vinyl', clear: 'Clear vinyl', color: 'Colored vinyl' };
  const $ = (s) => document.querySelector(s);
  let vinyl = 'picture';
  try { vinyl = localStorage.getItem('wl-vinyl') || 'picture'; } catch { /* storage unavailable */ }
  if (!VINYLS.includes(vinyl)) vinyl = 'picture';

  const paintVinyl = () => {
    VINYLS.forEach((v) => document.body.classList.toggle('vinyl-' + v, v === vinyl && v !== 'picture'));
  };

  let toastT = 0;
  function say(msg) {
    const t = $('#toast');
    if (!t) return;
    t.textContent = msg;
    t.hidden = false;
    clearTimeout(toastT);
    toastT = setTimeout(() => { t.hidden = true; }, 1400);
  }

  // ---- bass pulse ----
  let bass = 0, buf = null;
  function frame() {
    requestAnimationFrame(frame);
    const stage = $('#stage');
    const an = (document.body.classList.contains('live') && window.__liveAnalyser) || analysers[0]; // live mode listens on its own analyser
    if (!stage || !an || document.hidden) return;
    let v = 0;
    if (!document.body.classList.contains('paused')) {
      if (!buf || buf.length !== an.frequencyBinCount) buf = new Uint8Array(an.frequencyBinCount);
      an.getByteFrequencyData(buf);
      let s = 0;
      for (let i = 1; i < 7; i++) s += buf[i];
      v = Math.pow(s / 6 / 255, 2.2);
    }
    bass += (v - bass) * (v > bass ? 0.5 : 0.1);
    stage.style.setProperty('--bass', bass.toFixed(3));
  }

  // ---- scratch to seek, double-click to change vinyl ----
  const SEC_PER_REV = 1.8; // 33⅓ rpm
  const NOMINAL = 360 / SEC_PER_REV; // degrees per second at normal speed
  const activeDeck = () => {
    const decks = [$('#audio'), $('#audio2')].filter(Boolean);
    return decks.find((a) => !a.paused) || decks.find((a) => a.currentTime > 0) || decks[0];
  };
  let drag = null;
  let spin = 0; // accumulated manual rotation, kept after release so the record doesn't jump

  const angleOf = (e, box) => {
    const r = box.getBoundingClientRect();
    return Math.atan2(e.clientY - (r.top + r.height / 2), e.clientX - (r.left + r.width / 2));
  };

  document.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || document.body.classList.contains('live')) return; // nothing local to scratch in live mode
    const rec = e.target.closest?.('.rwrap');
    const box = $('#rbox');
    const deck = activeDeck();
    if (!rec || !box || !deck || !(deck.duration > 0)) return;
    const record = rec.querySelector('.record');
    drag = {
      id: e.pointerId, box, record, deck, rec,
      a: angleOf(e, box), t0: deck.currentTime, dt: 0, moved: 0, lastT: deck.currentTime,
      samples: [[performance.now(), 0]], total: 0,
      muted: deck.muted, rate: deck.playbackRate, raf: 0,
    };
    rec.setPointerCapture(e.pointerId);
    record.classList.add('scratching');
    e.preventDefault();
  });

  document.addEventListener('pointermove', (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    const a = angleOf(e, drag.box);
    let d = a - drag.a;
    if (d > Math.PI) d -= 2 * Math.PI;
    if (d < -Math.PI) d += 2 * Math.PI;
    drag.a = a;
    const deg = (d * 180) / Math.PI;
    drag.moved += Math.abs(deg);
    drag.total += deg;
    spin += deg;
    drag.record.style.rotate = spin + 'deg';
    const now = performance.now();
    drag.samples.push([now, drag.total]);
    while (drag.samples.length > 2 && now - drag.samples[0][0] > 90) drag.samples.shift();
    drag.dt = (drag.total / 360) * SEC_PER_REV;
    if (!drag.raf) drag.raf = requestAnimationFrame(() => { drag.raf = 0; applySeek(); });
  });

  function applySeek() {
    if (!drag) return;
    const dur = drag.deck.duration;
    const t = Math.max(0, Math.min(dur - 0.05, drag.t0 + drag.dt));
    const seek = $('#seek');
    if (seek) { // go through the app's own seek slider so its seek logic and UI stay in step
      seek.value = (t / dur) * 1000;
      seek.dispatchEvent(new Event('input', { bubbles: true }));
    } else drag.deck.currentTime = t;
  }

  // the sound follows the hand: forward speed bends the pitch, holding still or going backwards is silent
  setInterval(() => {
    if (!drag) return;
    const s = drag.samples, now = performance.now();
    const first = s[0], last = s[s.length - 1];
    const span = Math.max(now - first[0], 40) / 1000;
    const vel = (last[1] - first[1]) / span; // deg/s
    const still = now - last[0] > 90 || Math.abs(vel) < 25;
    const el = drag.deck;
    el.preservesPitch = false;
    el.muted = still || vel < 0 ? true : drag.muted;
    el.playbackRate = Math.max(0.25, Math.min(4, Math.abs(vel) / NOMINAL || 1));
  }, 40);

  const release = (e) => {
    if (!drag || (e && e.pointerId !== drag.id)) return;
    const d = drag;
    drag = null;
    cancelAnimationFrame(d.raf);
    d.record.classList.remove('scratching');
    d.deck.muted = d.muted;
    d.deck.playbackRate = d.rate;
    d.deck.preservesPitch = true;
    d.rec.releasePointerCapture?.(d.id);
    if (d.moved > 4) justScratched = performance.now();
  };
  document.addEventListener('pointerup', release);
  document.addEventListener('pointercancel', release);

  let justScratched = 0;
  document.addEventListener('dblclick', (e) => {
    if (!e.target.closest?.('.rwrap') || performance.now() - justScratched < 400) return;
    vinyl = VINYLS[(VINYLS.indexOf(vinyl) + 1) % VINYLS.length];
    try { localStorage.setItem('wl-vinyl', vinyl); } catch { /* storage unavailable */ }
    paintVinyl();
    say(LABELS[vinyl]);
  });

  // a hint for anyone hovering the record
  document.addEventListener('pointerover', (e) => {
    const box = e.target.closest?.('#rbox');
    if (box && !box.title) box.title = 'Drag to scratch · double-click to change the vinyl';
  });

  window.addEventListener('DOMContentLoaded', () => { paintVinyl(); requestAnimationFrame(frame); });
})();
