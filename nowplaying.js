// Windows "now playing" bridge for live mode. Spotify, YouTube Music in a browser and most other players publish what
// they are playing to the system media controls (the same list as the volume flyout). One long-lived PowerShell reads
// that through WinRT and prints a JSON line about once a second; transport commands go back through a short-lived one.
const { spawn } = require('child_process');

const POLL_MS = 800;
const MAX_ART = 3 * 1024 * 1024; // base64 characters
const CMDS = new Set(['play', 'pause', 'toggle', 'next', 'prev', 'seek']);

const PRELUDE = `
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$asTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation\`1' })[0]
function Await($op, $type) { $t = $asTask.MakeGenericMethod($type).Invoke($null, @($op)); [void]$t.Wait(-1); $t.Result }
$MgrT = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager, Windows.Media.Control, ContentType = WindowsRuntime]
$PropsT = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionMediaProperties, Windows.Media.Control, ContentType = WindowsRuntime]
$StreamT = [Windows.Storage.Streams.IRandomAccessStreamWithContentType, Windows.Storage.Streams, ContentType = WindowsRuntime]
# the stream comes back as a bare COM object that PowerShell can't call members on, so go through reflection
$asRead = [System.IO.WindowsRuntimeStreamExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsStreamForRead' -and $_.GetParameters().Count -eq 1 } | Select-Object -First 1
$mgr = Await ($MgrT::RequestAsync()) $MgrT
# our own window registers a media session too: never report it back to ourselves
function Pick {
  $first = $null
  foreach ($s in $mgr.GetSessions()) {
    if ($s.SourceAppUserModelId -match 'wavelength') { continue }
    if ([int]$s.GetPlaybackInfo().PlaybackStatus -eq 4) { return $s }
    if ($null -eq $first) { $first = $s }
  }
  return $first
}
`;

const LOOP = `
$artKey = ''; $artTries = 0
while ($true) {
  try {
    $s = Pick
    if ($null -eq $s) { $o = @{ none = $true } }
    else {
      $p = Await ($s.TryGetMediaPropertiesAsync()) $PropsT
      $st = [int]$s.GetPlaybackInfo().PlaybackStatus
      $tl = $s.GetTimelineProperties()
      $pos = $tl.Position.TotalSeconds - $tl.StartTime.TotalSeconds
      if ($st -eq 4) { $pos += ([DateTimeOffset]::UtcNow - $tl.LastUpdatedTime).TotalSeconds }
      $dur = $tl.EndTime.TotalSeconds - $tl.StartTime.TotalSeconds
      if ($dur -lt 0) { $dur = 0 }
      if ($dur -gt 0 -and $pos -gt $dur) { $pos = $dur }
      if ($pos -lt 0) { $pos = 0 }
      # age: how long ago the player last refreshed its timeline. Some players (Chrome) only do it on play / pause / seek,
      # so right after a song change the position can still belong to the previous song.
      $age = ([DateTimeOffset]::UtcNow - $tl.LastUpdatedTime).TotalSeconds
      $o = @{ key = "$($s.SourceAppUserModelId)|$($p.Title)|$($p.Artist)|$($p.AlbumTitle)"; app = "$($s.SourceAppUserModelId)"; title = "$($p.Title)"; artist = "$($p.Artist)"; album = "$($p.AlbumTitle)"; playing = ($st -eq 4); pos = [math]::Round($pos, 1); dur = [math]::Round($dur, 1); age = [math]::Round($age, 1) }
      if ($o.key -ne $artKey) { $artKey = $o.key; $artTries = 0 }
      if ($artTries -lt 6 -and $null -ne $p.Thumbnail) {
        $artTries++
        try {
          $rs = Await ($p.Thumbnail.OpenReadAsync()) $StreamT
          $net = $asRead.Invoke($null, @($rs))
          $ms = New-Object System.IO.MemoryStream
          $net.CopyTo($ms)
          $b = $ms.ToArray()
          if ($b.Length -gt 8) {
            $mime = if ($b[0] -eq 137) { 'png' } elseif ($b[0] -eq 255 -and $b[1] -eq 216) { 'jpeg' } elseif ($b[0] -eq 71) { 'gif' } elseif ($b[0] -eq 82) { 'webp' } elseif ($b[0] -eq 66) { 'bmp' } else { '' }
            if ($mime) { $o.art = 'data:image/' + $mime + ';base64,' + [Convert]::ToBase64String($b); $artTries = 99 }
          }
        } catch { }
      }
    }
    [Console]::Out.WriteLine(($o | ConvertTo-Json -Compress))
  } catch {
    [Console]::Out.WriteLine((@{ error = "$($_.Exception.Message)" } | ConvertTo-Json -Compress))
  }
  Start-Sleep -Milliseconds ${POLL_MS}
}
`;

const COMMAND = `
$s = Pick
if ($null -ne $s) {
  $arg = [double]::Parse($env:WL_ARG, [Globalization.CultureInfo]::InvariantCulture)
  switch ($env:WL_CMD) {
    'play'   { [void](Await ($s.TryPlayAsync()) ([bool])) }
    'pause'  { [void](Await ($s.TryPauseAsync()) ([bool])) }
    'toggle' { [void](Await ($s.TryTogglePlayPauseAsync()) ([bool])) }
    'next'   { [void](Await ($s.TrySkipNextAsync()) ([bool])) }
    'prev'   { [void](Await ($s.TrySkipPreviousAsync()) ([bool])) }
    'seek'   { [void](Await ($s.TryChangePlaybackPositionAsync([long]($arg * 10000000))) ([bool])) }
  }
}
`;

const encode = (script) => Buffer.from(script, 'utf16le').toString('base64');
const ps = (script, env, opts) => spawn(
  'powershell.exe',
  ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encode(script)],
  { windowsHide: true, env: { ...process.env, ...env }, ...opts },
);

const text = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');

// "SpotifyAB.SpotifyMusic_zpdnekdrzrea0!Spotify", "chrome.exe", "MSEdge"... -> a name a person would recognise
function appName(id) {
  const s = text(id, 200);
  const known = [[/spotify/i, 'Spotify'], [/chrome/i, 'Chrome'], [/msedge|edge/i, 'Edge'], [/firefox/i, 'Firefox'], [/brave/i, 'Brave'], [/opera/i, 'Opera'], [/vlc/i, 'VLC'], [/itunes|apple/i, 'Apple Music'], [/zune|media\.?player|groove/i, 'Media Player']];
  for (const [re, name] of known) if (re.test(s)) return name;
  const last = s.split('!').pop().split('_')[0].replace(/\.exe$/i, '');
  return last.slice(0, 40);
}

// whitelist and bound everything that came out of the player before it reaches the renderer
function clean(o) {
  if (!o || typeof o !== 'object') return null;
  if (o.error) return { error: true };
  if (o.none) return { none: true };
  const num = (v) => (Number.isFinite(v) && v >= 0 && v < 86400 ? v : 0);
  const out = {
    key: text(o.key, 600), app: appName(o.app), title: text(o.title, 300), artist: text(o.artist, 300), album: text(o.album, 300),
    playing: !!o.playing, pos: num(o.pos), dur: num(o.dur), age: Number.isFinite(o.age) ? Math.max(0, o.age) : 0,
  };
  if (typeof o.art === 'string' && o.art.length < MAX_ART && /^data:image\/(png|jpeg|webp|gif|bmp);base64,[A-Za-z0-9+/=]+$/.test(o.art)) out.art = o.art;
  return out;
}

let child = null;

// onState gets { none } | { title, artist, album, playing, pos, dur, key, art? } | { error }; onExit fires if the bridge dies
function start(onState, onExit) {
  stop();
  if (process.platform !== 'win32') { onState({ error: true }); return false; }
  let buf = '';
  const c = (child = ps(PRELUDE + LOOP, {}, { stdio: ['ignore', 'pipe', 'ignore'] }));
  c.stdout.setEncoding('utf8');
  c.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      try { const s = clean(JSON.parse(line)); if (s && child === c) onState(s); } catch { /* partial or garbled line */ }
    }
  });
  c.on('error', () => { if (child === c) { child = null; onExit(); } });
  c.on('exit', () => { if (child === c) { child = null; onExit(); } });
  return true;
}

function stop() {
  const c = child;
  child = null; // before kill(), so the exit handler doesn't report a deliberate stop
  if (c) try { c.kill(); } catch { /* already gone */ }
}

function command(cmd, arg) {
  if (process.platform !== 'win32' || !CMDS.has(cmd)) return;
  const sec = Number.isFinite(arg) ? Math.max(0, arg) : 0;
  const c = ps(PRELUDE + COMMAND, { WL_CMD: cmd, WL_ARG: String(sec) }, { stdio: 'ignore' });
  c.on('error', () => {});
  setTimeout(() => { try { c.kill(); } catch { /* done already */ } }, 8000);
}

module.exports = { start, stop, command, clean };
