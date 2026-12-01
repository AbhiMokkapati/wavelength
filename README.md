# Wavelength

A Windows music player for the music files already on your PC. It shows your library as a spinning record with synced lyrics, an audio-reactive visualizer and a liquid-glass interface.

![Now Playing: a spinning record with synced lyrics](docs/now-playing.jpg)

![Albums view](docs/albums.jpg)

## Features

- **Local library**: scans your Music folder (or any folders you add) for MP3, FLAC, M4A, AAC, OGG, OPUS, WAV and WMA files, and groups them by album and artist.
- **Synced lyrics**: looks lyrics up online ([LRCLIB](https://lrclib.net), with [lyrics.ovh](https://lyrics.ovh) as a fallback) and highlights each line as it plays. If the timing is off, nudge it or tap along to re-sync it. You can turn online lookups off in Settings.
- **Visualizer**: a bass-reactive visualizer and glow that follow the music, with optional edge lights.
- **Live mode**: shows lyrics and the visualizer for whatever your PC is playing elsewhere (Spotify, YouTube Music in a browser, and so on).
- **For You mixes and auto-queue**: builds mixes from what you play and skip, and queues similar songs when the queue runs out.
- **Playlists, queue, shuffle and repeat**, plus a mini player and a full-screen view for a second monitor.
- **Keyboard-friendly**: press `?` in the app to see all shortcuts.

| Key | Action |
|---|---|
| `Space` | Play / pause |
| `N` / `P` | Next / previous |
| `←` / `→` | Seek 5 seconds |
| `↑` / `↓` | Volume |
| `M` | Mute |
| `/` or `Ctrl+F` | Search |

## Install

Windows 10 or 11 only.

1. Download `Wavelength Setup x.y.z.exe` from the [latest release](https://github.com/AbhiMokkapati/wavelength/releases/latest).
2. Run it. The installer isn't code-signed, so Windows SmartScreen may say "Windows protected your PC". Click **More info**, then **Run anyway**.

Your library cache, playlists and settings are stored in `%APPDATA%\Wavelength`. Your music files are never modified.

## Build from source

Requires [Node.js](https://nodejs.org) 20 or later.

```powershell
npm install
npm start          # run the app
npm test           # run the tests
npm run dist       # build the Windows installer into dist/
```

## Privacy

Wavelength has no accounts and no analytics. The only network requests it makes are lyrics lookups (artist, title, album and duration of the current song), which you can turn off in Settings.

## License

[MIT](LICENSE)
