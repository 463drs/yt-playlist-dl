# Playlist Sync

Local web app: fast searchable view of a YouTube playlist + scheduled MP3 downloads (yt-dlp + ffmpeg).

![Playlist Sync: searchable track list with the player bar](docs/screenshot.png)

## Install

The install scripts set up [uv](https://docs.astral.sh/uv/), Python, the Python packages and ffmpeg.
Running one again updates the app and yt-dlp. They don't use admin/root rights.
Read them first: [scripts/install.ps1](scripts/install.ps1) · [scripts/install.sh](scripts/install.sh).

**Windows** (PowerShell): installs to `%LOCALAPPDATA%\yt-playlist-dl`

    irm https://raw.githubusercontent.com/463drs/yt-playlist-dl/main/scripts/install.ps1 | iex

**Linux / macOS**: installs to `~/.local/share/yt-playlist-dl`

    curl -fsSL https://raw.githubusercontent.com/463drs/yt-playlist-dl/main/scripts/install.sh | sh

To use a copy you downloaded or cloned instead, run `scripts\install.bat` (Windows) or
`sh scripts/install.sh` (Linux / macOS). The app then stays in that folder.

On Linux, ffmpeg isn't installed for you. The script prints the command for your distro.

## Run

**Windows**: double-click `start_browser.vbs` in the app folder. Use `start.bat` instead to see the console.
To start it at login: press `Win+R`, type `shell:startup`, and put a shortcut to `start_hidden.vbs` there.

**Linux / macOS**:

    ~/.local/share/yt-playlist-dl/.venv/bin/python ~/.local/share/yt-playlist-dl/app.py

To get a short `playlist` command, add this to `~/.bashrc` (or `~/.zshrc`):

    alias playlist='~/.local/share/yt-playlist-dl/.venv/bin/python ~/.local/share/yt-playlist-dl/app.py'

Then use `playlist` to start, `playlist -d` to start in the background and `playlist --stop` to quit.

Then open http://127.0.0.1:8765, click **⚙**, paste your playlist URL and click **Refresh list**.
Starting it again while it's running just opens the page. To stop it, use **⚙ → Quit app**.

## Use

- **Refresh list** fetches the playlist listing (~5 s). **Sync now** = refresh + download every track not yet downloaded. **⬇** on a row downloads just that one.
- **⚙** → auto-sync interval, output folder, MP3 quality, cover/tag options, activity log.
- **Age-restricted videos**: ⚙ → *Age-restricted videos* → pick a browser you're signed in to YouTube with (Firefox works best on Windows) or a cookies.txt. Downloads still run signed out; only tracks that fail are retried once with those cookies (copyright/country blocks aren't retried). Signed-in downloads need a JavaScript runtime (Deno), which the install script puts into `.venv`; ⚙ shows whether one was found.
- **Player** (downloaded tracks play from the local MP3; the rest stream from YouTube via the official embed): click a row to play it, ＋ to queue (Shift+＋ = play next), ↗ (or Ctrl+click the title/thumbnail) opens it on YouTube.
  Modes: **Video** (side panel + queue), **Mini** (floating video), **Audio** (bar only). Keys: `K` play/pause, `N` next, `P` previous.
  After your queue, the next track comes from the current filter (or whole playlist) by: list order · shuffle (no repeats per cycle) · shuffle spreading channels · fully random (anything but the current track) · least recently played. "Whole playlist" excludes tracks removed from the playlist. Repeat off/all/one.
  Plays count after 30 s; sort by *Most / Last played*, filter *Never played*. Videos YouTube won't embed are marked "no embed": they play from your MP3 if downloaded, otherwise they are skipped.
- Search: words are AND-ed; `-word` excludes; `"exact phrase"`; `/regex/`; `ch:name` / `t:word` / `a:artist` limit to channel / title / tags.
  Filters for status, channel, duration and upload date (approximate: YouTube only says e.g. "3 years ago").
  Bookmarkable: `http://127.0.0.1:8765/?q=teto&status=missing&sort=views&from=2020-01-01`. `/` focuses search, `Esc` clears.

## Update

Run the install command again. It updates the app code (web install only) and yt-dlp, which YouTube changes
tend to break every few weeks. Then restart the app (**⚙ → Restart app**).

## Files

- `app.py` web server + API · `jobs.py` background jobs + scheduler · `yt.py` yt-dlp/ffmpeg logic · `db.py` SQLite
- `static/` the page · `scripts/` install scripts · `docs/` README images
- `data/library.db` track list, settings, play counts · `music/` default MP3 folder (both stay out of git)
