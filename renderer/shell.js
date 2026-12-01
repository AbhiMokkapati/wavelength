// Adds the mini-player button to the player bar (injected by native.js).
(() => {
  if (new URLSearchParams(location.search).has('display')) return;
  window.addEventListener('DOMContentLoaded', () => {
    const mute = document.querySelector('#bMute');
    if (!mute) return;
    const b = document.createElement('button');
    b.className = 'icon-btn';
    b.id = 'bMini';
    b.title = 'Mini player';
    b.setAttribute('aria-label', 'Mini player');
    b.innerHTML = '<svg class="ic" viewBox="0 0 24 24"><g fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="5" width="18" height="14" rx="3"/><rect x="12" y="11" width="7" height="6" rx="1.5" fill="currentColor"/></g></svg>';
    b.addEventListener('click', () => window.__wlNative && window.__wlNative(JSON.stringify({ op: 'mini' })));
    mute.before(b);
  });
})();
