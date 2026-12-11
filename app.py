"""Playlist viewer + MP3 sync. Run: .venv\\Scripts\\python app.py  ->  http://127.0.0.1:8765

Flags: -d/--detach (start in background, print a message, return to the shell), --stop (quit a running
instance), --no-browser (don't open a tab), --wait-port (retry binding; used by restart)."""
import ntpath
import os
import shutil
import socket
import subprocess
import sys
import threading
import time
import webbrowser

from flask import Flask, abort, jsonify, request, send_file, send_from_directory

import yt
from db import DB
from jobs import NO_WINDOW, Runner

BASE = os.path.dirname(os.path.abspath(__file__))
# env overrides let a test instance run next to the real one
DATA = os.environ.get('PLAYLIST_DATA') or os.path.join(BASE, 'data')
HOST, PORT = '127.0.0.1', int(os.environ.get('PLAYLIST_PORT') or 8765)

DEFAULTS = {
    # editable
    'playlist_url': '',
    'output_dir': os.path.join(BASE, 'music'),
    'audio_quality': '192',
    'square_cover': True,
    'parse_artist': True,
    'filename_template': yt.DEFAULT_TEMPLATE,
    'auto_interval_hours': 0,
    'ffmpeg_location': '',
    'cookies_browser': '',  # retry failed downloads signed in, with this browser's cookies ('' = don't)
    'cookies_file': '',  # ...or with a cookies.txt (wins over the browser)
    # state
    'next_run_at': None,
    'refresh_no': 0,
    'last_refresh': None,
    'last_sync_at': None,
    'playlist_title': '',
}
EDITABLE = {'playlist_url', 'output_dir', 'audio_quality', 'square_cover', 'parse_artist',
            'filename_template', 'auto_interval_hours', 'ffmpeg_location', 'cookies_browser', 'cookies_file'}

os.makedirs(DATA, exist_ok=True)
db = DB(os.path.join(DATA, 'library.db'))


def _migrate_windows_paths():
    """A DB created on Windows holds D:\\... paths; on Linux remap them to the local music folder."""
    if os.name == 'nt':
        return
    if not ntpath.splitdrive(db.get_settings(DEFAULTS).get('output_dir') or '')[0]:
        return
    new_dir = DEFAULTS['output_dir']
    db.set_settings(output_dir=new_dir)
    with db.lock:
        rows = db.conn.execute('SELECT id, file_path FROM tracks WHERE file_path IS NOT NULL').fetchall()
        for r in rows:
            if ntpath.splitdrive(r['file_path'])[0]:
                db.conn.execute('UPDATE tracks SET file_path=? WHERE id=?',
                                (os.path.join(new_dir, ntpath.basename(r['file_path'])), r['id']))
        db.conn.commit()


def _follow_app_move():
    """If the app folder itself was moved, repoint the output folder and MP3 paths that lived inside the old one."""
    old = db.get_settings(DEFAULTS).get('app_dir')
    db.set_settings(app_dir=BASE)
    if not old or not os.path.isabs(old) or os.path.normcase(old) == os.path.normcase(BASE):
        return

    def remap(p):
        if p and os.path.normcase(p).startswith(os.path.normcase(old) + os.sep):
            return os.path.join(BASE, os.path.relpath(p, old))
        return p

    out = db.get_settings(DEFAULTS)['output_dir']
    if remap(out) != out:
        db.set_settings(output_dir=remap(out))
    with db.lock:
        rows = db.conn.execute('SELECT id, file_path FROM tracks WHERE file_path IS NOT NULL').fetchall()
        for r in rows:
            if remap(r['file_path']) != r['file_path']:
                db.conn.execute('UPDATE tracks SET file_path=? WHERE id=?', (remap(r['file_path']), r['id']))
        db.conn.commit()
    print(f'app folder moved: {old} -> {BASE}, paths updated', flush=True)


def _move_into_playlist_folder():
    """MP3s used to land directly in the output folder; move them into the playlist's subfolder."""
    s = db.get_settings(DEFAULTS)
    if not s.get('playlist_title'):
        return  # not refreshed yet: no folder name
    root = os.path.normcase(os.path.abspath(s['output_dir']))
    dest_dir = yt.playlist_folder(s['output_dir'], s['playlist_title'])
    with db.lock:
        rows = db.conn.execute('SELECT id, file_path FROM tracks WHERE file_path IS NOT NULL').fetchall()
    todo = [r for r in rows if os.path.normcase(os.path.dirname(os.path.abspath(r['file_path']))) == root
            and os.path.isfile(r['file_path'])]
    if not todo:
        return
    os.makedirs(dest_dir, exist_ok=True)
    moved = skipped = 0
    for r in todo:
        dest = os.path.join(dest_dir, os.path.basename(r['file_path']))
        if os.path.exists(dest):
            skipped += 1  # never overwrite; leave both for the user to sort out
            continue
        try:
            shutil.move(r['file_path'], dest)
        except OSError as e:
            print(f'could not move {r["file_path"]}: {e}', flush=True)
            skipped += 1
            continue
        db.update_track(r['id'], file_path=dest)
        moved += 1
    print(f'moved {moved} MP3s into {dest_dir}' + (f' ({skipped} left in place)' if skipped else ''), flush=True)


_migrate_windows_paths()
_follow_app_move()
_move_into_playlist_folder()
runner = Runner(db, DEFAULTS)
app = Flask(__name__, static_folder=None)


@app.before_request
def csrf_guard():
    # Cross-site pages can't set custom headers without a CORS preflight, which we never grant.
    if request.method == 'POST' and request.headers.get('X-App') != '1':
        abort(403)


@app.get('/')
def index():
    return send_from_directory(os.path.join(BASE, 'static'), 'index.html')


@app.get('/static/<path:name>')
def static_files(name):
    return send_from_directory(os.path.join(BASE, 'static'), name)


@app.get('/api/tracks')
def tracks():
    rows = db.all_tracks()
    for r in rows:
        r['downloaded'] = bool(r['file_path'] and os.path.exists(r['file_path']))
    return jsonify(tracks=rows, rev=runner.tracks_rev)


@app.get('/api/state')
def state():
    s = runner.settings()
    return jsonify(
        job=runner.snapshot(),
        settings={k: s[k] for k in EDITABLE},
        info={k: s[k] for k in ('next_run_at', 'refresh_no', 'last_refresh', 'last_sync_at', 'playlist_title')},
        log=runner.log.since(request.args.get('log_since', 0, type=int)),
        env={'ffmpeg': yt.find_ffmpeg(s['ffmpeg_location']), 'yt_dlp': yt.yt_dlp.version.__version__,
             'js_runtime': yt.js_runtime(),
             'quality_choices': list(yt.QUALITY_CHOICES)},
    )


@app.post('/api/settings')
def save_settings():
    data = request.get_json(force=True)
    vals = {k: v for k, v in data.items() if k in EDITABLE}
    if 'audio_quality' in vals and vals['audio_quality'] not in yt.QUALITY_CHOICES:
        return jsonify(error='bad audio_quality'), 400
    if 'filename_template' in vals and not str(vals['filename_template']).endswith('.%(ext)s'):
        return jsonify(error='filename template must end with .%(ext)s'), 400
    browser = str(vals.get('cookies_browser') or '').partition(':')[0].strip().lower()
    if browser and browser not in yt.COOKIE_BROWSERS:
        return jsonify(error=f'unknown browser for cookies: {browser}'), 400
    if vals.get('cookies_file') and not os.path.isfile(vals['cookies_file']):
        return jsonify(error='cookies file not found'), 400
    if 'output_dir' in vals and not str(vals['output_dir']).strip():
        return jsonify(error='output folder is required'), 400
    if 'auto_interval_hours' in vals:
        hours = max(0.0, float(vals['auto_interval_hours'] or 0))
        vals['auto_interval_hours'] = hours
        vals['next_run_at'] = int(time.time() + hours * 3600) if hours else None
    db.set_settings(**vals)
    return jsonify(ok=True)


@app.post('/api/job/<name>')
def job(name):
    if name == 'cancel':
        runner.cancel.set()
        return jsonify(ok=True)
    if name not in Runner.JOBS:
        abort(404)
    kwargs = {}
    if name == 'download':
        kwargs['ids'] = (request.get_json(silent=True) or {}).get('ids')
    if not runner.start(name, **kwargs):
        return jsonify(error='another job is running'), 409
    return jsonify(ok=True)


def _track_file(track_id):
    t = db.get_track(track_id)
    if not t or not t['file_path'] or not os.path.exists(t['file_path']):
        abort(404)
    return t['file_path']


@app.get('/api/audio/<track_id>')
def audio_file(track_id):
    # local MP3 for the player, used when YouTube refuses to embed a video (supports seeking via Range)
    return send_file(_track_file(track_id), mimetype='audio/mpeg', conditional=True, max_age=0)


@app.post('/api/played/<track_id>')
def played(track_id):
    if not db.get_track(track_id):
        abort(404)
    now = int(time.time())
    db.record_play(track_id, now)
    return jsonify(ok=True, last_played=now)


@app.post('/api/reveal/<track_id>')
def reveal(track_id):
    path = _track_file(track_id)
    if os.name == 'nt':
        subprocess.Popen(['explorer', '/select,', path])
    else:
        subprocess.Popen(['xdg-open', os.path.dirname(path)])
    return jsonify(ok=True)


@app.post('/api/open-folder')
def open_folder():
    path = runner.settings()['output_dir']
    os.makedirs(path, exist_ok=True)
    if os.name == 'nt':
        os.startfile(path)
    else:
        subprocess.Popen(['xdg-open', path])
    return jsonify(ok=True)


def _exit_soon():
    threading.Timer(0.5, lambda: os._exit(0)).start()


@app.post('/api/restart')
def restart():
    if runner.busy():
        return jsonify(error='a job is running'), 409
    subprocess.Popen([sys.executable, os.path.join(BASE, 'app.py'), '--no-browser', '--wait-port'],
                     cwd=BASE, creationflags=NO_WINDOW | getattr(subprocess, 'DETACHED_PROCESS', 0),
                     start_new_session=os.name != 'nt')
    _exit_soon()
    return jsonify(ok=True)


@app.post('/api/quit')
def quit_app():
    _exit_soon()
    return jsonify(ok=True)


def port_free():
    with socket.socket() as s:
        if os.name != 'nt':
            # like the server's own socket: ignore leftover TIME_WAIT connections from a just-stopped instance
            # (on Windows this option would let us bind over a live server, so not there)
            s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        try:
            s.bind((HOST, PORT))
            return True
        except OSError:
            return False


def wait_port(taken, timeout=10):
    deadline = time.time() + timeout
    while port_free() == taken and time.time() < deadline:
        time.sleep(0.2)
    return port_free() != taken


def detach():
    url = f'http://{HOST}:{PORT}/'
    if not port_free():
        print(f'Playlist Sync is already running -> {url}')
        return
    log = os.path.join(DATA, 'app.log')
    with open(log, 'a', encoding='utf-8') as out:
        p = subprocess.Popen([sys.executable, os.path.abspath(__file__), '--no-browser'], cwd=BASE,
                             stdin=subprocess.DEVNULL, stdout=out, stderr=out, start_new_session=True)
    if wait_port(taken=False) and p.poll() is None:
        print(f'✔ Playlist Sync started in background (pid {p.pid})\n  UI:   {url}\n  log:  {log}\n  stop: playlist --stop')
    else:
        print(f'✘ failed to start, see {log}', file=sys.stderr)
        sys.exit(1)


def stop():
    import urllib.request
    try:
        urllib.request.urlopen(urllib.request.Request(f'http://{HOST}:{PORT}/api/quit', data=b'', headers={'X-App': '1'}))
        print('✔ Playlist Sync stopped')
    except OSError:
        print('Playlist Sync is not running')


def main():
    if '-d' in sys.argv or '--detach' in sys.argv:
        return detach()
    if '--stop' in sys.argv:
        return stop()
    if sys.stdout is None:  # pythonw (hidden start): no console to write to
        sys.stdout = sys.stderr = open(os.path.join(DATA, 'app.log'), 'a', encoding='utf-8', buffering=1)
    if '--wait-port' in sys.argv:  # restart: old process is still exiting
        deadline = time.time() + 15
        while not port_free() and time.time() < deadline:
            time.sleep(0.5)
    elif not port_free():  # already running: just bring up the UI
        if '--no-browser' not in sys.argv:
            webbrowser.open(f'http://{HOST}:{PORT}/')
        return
    runner.start_scheduler()
    if any(os.path.exists(t['file_path']) for t in db.unmeasured_tracks()):
        runner.start('analyze')  # loudness for volume normalization: backfills existing MP3s once
    print(f'✔ Playlist Sync started -> http://{HOST}:{PORT}/', flush=True)
    if '--no-browser' not in sys.argv:
        threading.Timer(1.0, lambda: webbrowser.open(f'http://{HOST}:{PORT}/')).start()
    app.run(HOST, PORT, threaded=True)


if __name__ == '__main__':
    main()
