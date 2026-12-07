#!/bin/sh
# Playlist Sync installer / updater for Linux (and macOS). Safe to run again: each step skips what is already done.
#
#   From the web:     curl -fsSL https://raw.githubusercontent.com/463drs/yt-playlist-dl/main/scripts/install.sh | sh
#                     installs to ~/.local/share/yt-playlist-dl (code, data and music all live there)
#   From a download:  sh scripts/install.sh  (installs into that folder, never downloads app code)
#
# What it does, nothing else:
#   1. installs uv (Python package manager, https://docs.astral.sh/uv/) if missing, with its official installer
#   2. web run only: downloads the app code (git clone/pull, or the GitHub tarball if git is missing)
#   3. creates .venv (uv downloads Python if needed) and installs/updates requirements.txt into it
#   4. checks for ffmpeg and tells you how to install it (no sudo here)
# No root is used. Outside the app folder only uv writes (itself, its cache, Python), plus the Linux venv
# if the folder already holds a Windows one (see step 3). data/ and music/ are never touched.
set -eu

REPO=463drs/yt-playlist-dl
step() { printf '\n== %s\n' "$1"; }

# Everything is in main(), called on the last line: a piped script that got cut off runs nothing.
main() {
# Run as scripts/install.sh inside the app folder -> install there. Piped from curl ($0 = sh) -> ~/.local/share.
case $0 in
  *install.sh) here=$(cd "$(dirname "$0")/.." && pwd) ;;
  *) here= ;;
esac
if [ -n "$here" ] && [ -f "$here/app.py" ]; then
  LOCAL=1; APP=$here
else
  LOCAL=0; APP=${XDG_DATA_HOME:-$HOME/.local/share}/yt-playlist-dl
fi
echo "Installing Playlist Sync into $APP"

step uv
if ! command -v uv >/dev/null 2>&1; then
  curl -LsSf https://astral.sh/uv/install.sh | sh
  PATH=$HOME/.local/bin:$PATH  # where uv installs itself; new shells get it from your profile
else
  echo 'already installed'
fi

step 'App code'
if [ "$LOCAL" = 1 ]; then
  echo 'using this folder as it is'
elif [ -d "$APP/.git" ]; then
  git -C "$APP" pull --ff-only
elif [ ! -f "$APP/app.py" ] && command -v git >/dev/null 2>&1; then
  git clone "https://github.com/$REPO.git" "$APP"
else
  # no git: (re)download the tarball over it; data/ and music/ aren't in it, so they stay as they are
  mkdir -p "$APP"
  curl -fsSL "https://github.com/$REPO/archive/refs/heads/main.tar.gz" | tar -xz -C "$APP" --strip-components=1
fi

step 'Python packages'
VENV=$APP/.venv
# A folder shared with Windows already has a Windows .venv (Scripts\, no bin/): keep the Linux one elsewhere.
if [ -d "$VENV/Scripts" ] && [ ! -d "$VENV/bin" ]; then
  VENV=${XDG_DATA_HOME:-$HOME/.local/share}/playlist-venv
fi
if [ ! -x "$VENV/bin/python" ]; then
  uv venv --python 3.13 "$VENV"
fi
# -U: re-running this script is also how yt-dlp gets updated
uv pip install --python "$VENV/bin/python" -U -r "$APP/requirements.txt"

step ffmpeg
if command -v ffmpeg >/dev/null 2>&1; then
  echo 'already installed'
else
  echo 'ffmpeg NOT found; install it, then restart the app:'
  echo '  Debian/Ubuntu: sudo apt install ffmpeg    Fedora: sudo dnf install ffmpeg'
  echo '  Arch: sudo pacman -S ffmpeg               macOS: brew install ffmpeg'
fi

printf '\nDone. To start it:\n  "%s/bin/python" "%s/app.py"\n' "$VENV" "$APP"
echo 'Add -d to start it in the background, --stop to quit it (see the README for a short alias).'
}

main "$@"
