// Recommended playlists built only from your own library: tag metadata plus what you actually play and skip.
// Tracks inside a mix are ordered so neighbours sound alike (same genre, close in era, similar tempo when known),
// which is what makes them blend well with crossfade on.
window.Mixes = (() => {
  const hash = (s) => { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return h >>> 0; };
  const rng = (seed) => () => { seed |= 0; seed = (seed + 0x6D2B79F5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const norm = (s) => (s || '').trim().toLowerCase();
  const DAY = 864e5;

  function build(tracks, stats, now = Date.now()) {
    if (tracks.length < 12) return [];
    const rand = rng(Math.floor(now / DAY));
    const st = (t) => stats[t.id] || {};
    const plays = (t) => st(t).plays || 0;
    const skips = (t) => st(t).skips || 0;
    const artistOf = (t) => norm(t.albumArtist || t.artist) || '?';

    // taste profile: how much you play (and don't skip) each artist, genre and decade
    const aff = { artist: new Map(), genre: new Map(), decade: new Map() };
    const bump = (m, k, v) => { if (k) m.set(k, (m.get(k) || 0) + v); };
    const decade = (t) => (t.year ? Math.floor(t.year / 10) * 10 : 0);
    for (const t of tracks) {
      const v = plays(t) - skips(t) * 1.5;
      if (!v) continue;
      bump(aff.artist, artistOf(t), v); bump(aff.genre, norm(t.genre), v); bump(aff.decade, decade(t), v);
    }
    const hasHistory = [...aff.artist.values()].some((v) => v > 0);
    const top = (m, n) => [...m.entries()].filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]).slice(0, n).map(([k]) => k);
    const norm01 = (m) => { const mx = Math.max(1, ...m.values()); return (k) => Math.max(0, (m.get(k) || 0) / mx); };
    const aA = norm01(aff.artist), aG = norm01(aff.genre), aD = norm01(aff.decade);
    const taste = (t) => aA(artistOf(t)) * 0.5 + aG(norm(t.genre)) * 0.3 + aD(decade(t)) * 0.2;

    // distance between two songs for ordering
    const dist = (a, b) => {
      let d = 0;
      if (norm(a.genre) !== norm(b.genre)) d += 0.8;
      if (a.year && b.year) d += Math.min(Math.abs(a.year - b.year), 30) / 30;
      else d += 0.3;
      if (a.bpm && b.bpm) d += Math.min(Math.abs(a.bpm - b.bpm), 60) / 60;
      if (artistOf(a) === artistOf(b)) d += 0.4;
      return d;
    };
    // greedy nearest-neighbour walk, never three of the same artist in a row
    function flow(list) {
      if (list.length < 3) return list;
      const rest = list.slice();
      const out = [rest.splice(Math.floor(rand() * rest.length), 1)[0]];
      while (rest.length) {
        const last = out[out.length - 1], prev = out[out.length - 2];
        let best = 0, bd = Infinity;
        for (let i = 0; i < rest.length; i++) {
          let d = dist(last, rest[i]) + rand() * 0.35;
          if (prev && artistOf(prev) === artistOf(last) && artistOf(last) === artistOf(rest[i])) d += 5;
          if (d < bd) { bd = d; best = i; }
        }
        out.push(rest.splice(best, 1)[0]);
      }
      return out;
    }
    // cap songs per artist so one big discography can't swallow a mix
    function capArtists(list, per) {
      const n = new Map();
      return list.filter((t) => { const k = artistOf(t); const c = (n.get(k) || 0) + 1; n.set(k, c); return c <= per; });
    }
    const shuffled = (a) => { a = a.slice(); for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };
    const jitter = (t) => rand() * 0.25;

    const mixes = [];
    const add = (id, title, sub, list, flowIt = true) => {
      if (list.length < 8) return;
      const picked = list.slice(0, 40);
      const ordered = flowIt ? flow(picked) : picked;
      const keys = [...new Set(ordered.map((t) => t.artKey))].slice(0, 4);
      mixes.push({ id, title, sub, tracks: ordered, artKeys: keys });
    };

    // 1. your mix: what the profile says you'd like right now, played less recently first
    const now0 = now;
    const stale = (t) => { const l = st(t).last; return l ? Math.min(1, (now0 - l) / (14 * DAY)) : 1; };
    if (hasHistory) {
      const scored = tracks.map((t) => ({ t, s: taste(t) * 0.7 + stale(t) * 0.3 + jitter(t) - skips(t) * 0.15 })).sort((a, b) => b.s - a.s).map((x) => x.t);
      add('mine', 'Your Mix', 'Built from what you play most', capArtists(scored, 3));
    } else {
      add('mine', 'Your Mix', 'A spread across your library', capArtists(shuffled(tracks), 2));
    }

    // 2. heavy rotation
    const played = tracks.filter((t) => plays(t) > 0);
    if (played.length >= 8) {
      add('heavy', 'Heavy Rotation', 'The songs you keep coming back to', played.sort((a, b) => plays(b) - plays(a) || stale(a) - stale(b)), false);
    }

    // 3. more like your top artists
    const topArtists = hasHistory ? top(aff.artist, 3) : [];
    for (const key of topArtists) {
      const mine = tracks.filter((t) => artistOf(t) === key);
      if (!mine.length) continue;
      const name = mine[0].albumArtist || mine[0].artist;
      const genres = new Set(mine.map((t) => norm(t.genre)).filter(Boolean));
      const years = mine.map((t) => t.year).filter(Boolean);
      const yr = years.length ? years.reduce((a, b) => a + b, 0) / years.length : 0;
      const like = tracks.filter((t) => artistOf(t) !== key && ((genres.size && genres.has(norm(t.genre))) || (yr && t.year && Math.abs(t.year - yr) <= 3)))
        .sort((a, b) => (genres.has(norm(b.genre)) ? 1 : 0) - (genres.has(norm(a.genre)) ? 1 : 0) + (rand() - 0.5) * 0.8);
      const list = [...shuffled(mine).slice(0, 14), ...capArtists(like, 2).slice(0, 26)];
      add('artist:' + key, `More like ${name}`, `${name} and artists that sit next to them`, list);
    }

    // 4. rediscover: songs you haven't touched, from artists/genres you play
    if (hasHistory) {
      const fresh = tracks.filter((t) => plays(t) === 0 && taste(t) > 0.15).sort((a, b) => taste(b) - taste(a) + (rand() - 0.5) * 0.3);
      add('rediscover', 'Rediscover', 'Never played, but right up your street', capArtists(fresh, 2));
    }

    // 5. genres
    const byGenre = new Map();
    for (const t of tracks) { const g = norm(t.genre); if (g) (byGenre.get(g) || byGenre.set(g, []).get(g)).push(t); }
    const genreOrder = [...byGenre.entries()].filter(([, l]) => l.length >= 12)
      .sort((a, b) => (aff.genre.get(b[0]) || 0) - (aff.genre.get(a[0]) || 0) || b[1].length - a[1].length).slice(0, 3);
    for (const [g, list] of genreOrder) {
      const label = list[0].genre.replace(/\b\w/g, (c) => c.toUpperCase());
      add('genre:' + g, `${label} Mix`, `${list.length} ${label.toLowerCase()} songs, blended`, capArtists(shuffled(list), 3));
    }

    // 6. decades
    const byDec = new Map();
    for (const t of tracks) { const d = decade(t); if (d) (byDec.get(d) || byDec.set(d, []).get(d)).push(t); }
    const decOrder = [...byDec.entries()].filter(([, l]) => l.length >= 20)
      .sort((a, b) => (aff.decade.get(b[0]) || 0) - (aff.decade.get(a[0]) || 0) || b[1].length - a[1].length).slice(0, 2);
    for (const [d, list] of decOrder) add('decade:' + d, `The ${d}s`, 'Songs from the era, in an easy order', capArtists(shuffled(list), 3));

    // 7. recently added
    const newest = tracks.slice().sort((a, b) => b.added - a.added).slice(0, 80);
    add('new', 'Fresh Additions', 'The newest files in your folders', capArtists(newest, 4));

    return mixes;
  }

  // Next-best-fit list for a single song: walks outward from the seed, each step picking the closest unplayed song
  // (genre, era, tempo, artist variety, plus your own taste), never three of one artist in a row.
  function similar(seed, tracks, stats, exclude, n = 25) {
    const st = (t) => stats[t.id] || {};
    const artistOf = (t) => norm(t.albumArtist || t.artist) || '?';
    const liked = new Map();
    for (const t of tracks) { const v = (st(t).plays || 0) - (st(t).skips || 0) * 1.5; if (v) liked.set(artistOf(t), (liked.get(artistOf(t)) || 0) + v); }
    const mx = Math.max(1, ...liked.values());
    const dist = (a, b) => {
      let d = norm(a.genre) && norm(a.genre) === norm(b.genre) ? 0 : 0.8;
      d += a.year && b.year ? Math.min(Math.abs(a.year - b.year), 30) / 30 : 0.3;
      if (a.bpm && b.bpm) d += Math.min(Math.abs(a.bpm - b.bpm), 60) / 60;
      return d;
    };
    const rest = tracks.filter((t) => t.id !== seed.id && !exclude.has(t.id));
    const out = [];
    let last = seed, prev = null;
    while (out.length < n && rest.length) {
      let best = -1, bd = Infinity;
      for (let i = 0; i < rest.length; i++) {
        const c = rest[i];
        let d = dist(last, c) + dist(seed, c) * 0.5 + Math.random() * 0.3;
        d -= Math.max(0, (liked.get(artistOf(c)) || 0) / mx) * 0.4;
        d += Math.min(3, (st(c).skips || 0)) * 0.15;
        if (artistOf(c) === artistOf(last)) d += prev && artistOf(prev) === artistOf(last) ? 5 : 0.35;
        if (d < bd) { bd = d; best = i; }
      }
      const pick = rest.splice(best, 1)[0];
      out.push(pick); prev = last; last = pick;
    }
    return out;
  }

  return { build, similar };
})();
