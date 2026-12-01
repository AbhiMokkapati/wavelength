const $ = (s) => document.querySelector(s);
const PLAY = '<path fill="currentColor" d="M8 5.2v13.6a1 1 0 0 0 1.5.85l11-6.8a1 1 0 0 0 0-1.7l-11-6.8A1 1 0 0 0 8 5.2z"/>';
const PAUSE = '<path fill="currentColor" d="M7 5h3.5v14H7zM13.5 5H17v14h-3.5z"/>';

let frac = 0;
mini.onState((s) => {
  $('#t').textContent = s.title || 'Nothing playing';
  $('#a').textContent = s.artist || ' ';
  $('#art').style.backgroundImage = s.art ? `url("${s.art}")` : 'none';
  $('#pi').innerHTML = s.playing ? PAUSE : PLAY;
  const pct = s.dur > 0 ? Math.min(100, (s.cur / s.dur) * 100) : 0;
  frac = pct / 100;
  $('#fill').style.width = pct + '%';
  $('#bar').setAttribute('aria-valuenow', Math.round(pct));
});

$('#prev').addEventListener('click', () => mini.cmd('prev'));
$('#next').addEventListener('click', () => mini.cmd('next'));
$('#play').addEventListener('click', () => mini.cmd('toggle'));
$('#expand').addEventListener('click', () => mini.expand());
$('#bar').addEventListener('click', (e) => mini.cmd({ seek: e.clientX / window.innerWidth }));
$('#bar').addEventListener('keydown', (e) => {
  const d = e.key === 'ArrowRight' ? 0.05 : e.key === 'ArrowLeft' ? -0.05 : 0;
  if (d) { e.preventDefault(); mini.cmd({ seek: Math.max(0, Math.min(1, frac + d)) }); }
});
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') mini.expand(); });
