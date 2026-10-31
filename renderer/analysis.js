// Autocue: find where a track really starts and ends (skipping silent intros and tails) by decoding it once and
// measuring loudness in 50 ms windows. Results are cached by the caller, so each track is decoded at most once.
window.Analysis = (() => {
  const WIN = 0.05;
  let ctx;

  async function analyze(url) {
    const res = await fetch(url);
    if (!res.ok) throw new Error('fetch ' + res.status);
    ctx = ctx || new OfflineAudioContext(1, 1, 44100);
    const buf = await ctx.decodeAudioData(await res.arrayBuffer());
    const sr = buf.sampleRate;
    const n = Math.floor(buf.duration / WIN);
    const per = Math.floor(sr * WIN);
    const rms = new Float32Array(n);
    for (let c = 0; c < buf.numberOfChannels; c++) {
      const d = buf.getChannelData(c);
      for (let w = 0; w < n; w++) {
        let sum = 0;
        const end = (w + 1) * per;
        for (let i = w * per; i < end; i += 4) sum += d[i] * d[i]; // every 4th sample is plenty for loudness
        rms[w] += sum / (per / 4);
      }
    }
    for (let w = 0; w < n; w++) rms[w] = Math.sqrt(rms[w] / buf.numberOfChannels);

    // loudness reference: the 90th percentile window, so one loud spike doesn't raise the bar
    const sorted = Array.from(rms).sort((a, b) => a - b);
    const ref = sorted[Math.floor(n * 0.9)] || 0;
    const thr = Math.max(ref * 0.06, 0.002); // about -24 dB under the typical loud part
    let first = 0, last = n - 1;
    while (first < n && rms[first] < thr) first++;
    while (last > first && rms[last] < thr) last--;
    const dur = buf.duration;
    let tin = first * WIN;
    let tout = (last + 1) * WIN;
    // only trust trims that look like silence, not a deliberately quiet intro
    if (tin > 12) tin = 0;
    if (dur - tout > 30) tout = dur;
    // back off a hair so a soft attack isn't clipped
    tin = Math.max(0, tin - 0.15);
    tout = Math.min(dur, tout + 0.2);
    return { in: +tin.toFixed(2), out: +tout.toFixed(2), dur: +dur.toFixed(2) };
  }

  return { analyze };
})();
