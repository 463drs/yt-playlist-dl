"""Background jobs (refresh / sync / download / analyze), activity log and auto-sync scheduler.

Only one job runs at a time; the web UI polls `snapshot()` for progress."""
import collections
import concurrent.futures
import glob
import os
import re
import subprocess
import threading
import time
import traceback

from yt_dlp.utils import DownloadError

import yt

NO_WINDOW = getattr(subprocess, 'CREATE_NO_WINDOW', 0)


class Log:
    def __init__(self, size=1500):
        self.lines = collections.deque(maxlen=size)
        self.seq = 0
        self.lock = threading.Lock()

    def add(self, level, msg):
        with self.lock:
            self.seq += 1
            self.lines.append({'seq': self.seq, 'ts': time.time(), 'level': level, 'msg': msg})

    def since(self, seq):
        with self.lock:
            return [l for l in self.lines if l['seq'] > seq]


class YtLogger:
    """yt-dlp `logger` adapter."""

    def __init__(self, log):
        self.log = log

    NOISE = re.compile(r'\[debug\] |\[download\] Downloading item \d+ of \d+')

    def debug(self, msg):
        if not self.NOISE.match(msg):
            self.log.add('info', msg)

    def info(self, msg):
        self.log.add('info', msg)

    def warning(self, msg):
        self.log.add('warn', msg)

    def error(self, msg):
        self.log.add('error', msg)


class Runner:
    JOBS = ('refresh', 'sync', 'download', 'analyze')

    def __init__(self, db, defaults):
        self.db = db
        self.defaults = defaults
        self.log = Log()
        self.ytlog = YtLogger(self.log)
        self.lock = threading.Lock()
        self.thread = None
        self.cancel = threading.Event()
        self.tracks_rev = 0  # bumped whenever track rows change, so the UI knows to refetch
        self.state = {'job': None}
        self.last = None  # {'job', 'result', 'message', 'finished_at'}

    def settings(self):
        return self.db.get_settings(self.defaults)

    def busy(self):
        return bool(self.thread and self.thread.is_alive())

    def snapshot(self):
        return {**self.state, 'busy': self.busy(), 'last': self.last, 'tracks_rev': self.tracks_rev}

    def start(self, job, **kwargs):
        if job not in self.JOBS:
            raise ValueError(job)
        with self.lock:
            if self.busy():
                return False
            self.cancel.clear()
            self.state = {'job': job, 'phase': 'starting', 'started_at': time.time(),
                          'done': 0, 'total': 0, 'current': None, 'percent': None}
            self.thread = threading.Thread(target=self._run, args=(job, kwargs), daemon=True)
            self.thread.start()
        return True

    def _run(self, job, kwargs):
        self.log.add('job', f'▶ {job} started')
        result, message = 'ok', ''
        try:
            message = getattr(self, f'_job_{job}')(**kwargs) or ''
            if self.cancel.is_set():
                result = 'cancelled'
        except Exception as e:
            result, message = 'error', str(e)
            self.log.add('error', traceback.format_exc())
        self.log.add('job', f'■ {job} {result}{": " + message if message else ""}')
        self.last = {'job': job, 'result': result, 'message': message, 'finished_at': time.time()}
        self.state = {'job': None}

    # --- jobs ---

    def _job_refresh(self):
        s = self.settings()
        self.state['phase'] = 'Fetching playlist'
        title, entries = yt.fetch_playlist(s['playlist_url'], self.ytlog)
        now = int(time.time())
        refresh_no = s['refresh_no'] + 1
        added, removed = self.db.apply_refresh(entries, yt.classify, now, refresh_no)
        summary = {'total': len(entries), 'added': len(added), 'removed': len(removed), 'at': now}
        self.db.set_settings(refresh_no=refresh_no, last_refresh=summary, playlist_title=title)
        self.tracks_rev += 1
        msg = f'{len(entries)} entries, {len(added)} new, {len(removed)} removed'
        if refresh_no == 1:
            msg = f'initial import: {len(entries)} entries'
        return msg

    def _job_sync(self):
        refresh_msg = self._job_refresh()
        if self.cancel.is_set():
            return refresh_msg
        dl_msg = self._job_download()
        if self.cancel.is_set():
            return f'{refresh_msg}; {dl_msg}'
        self.db.set_settings(last_sync_at=int(time.time()))
        msg = f'{refresh_msg}; {dl_msg}'
        if self.db.unmeasured_tracks():  # leftovers: older downloads, or a measurement that failed during download
            msg += f'; {self._job_analyze()}'
        return msg

    def _job_download(self, ids=None):
        s = self.settings()
        todo = [t for t in self.db.downloadable_tracks()
                if not (t['file_path'] and os.path.exists(t['file_path']))]
        if ids:
            wanted = set(ids)
            todo = [t for t in todo if t['id'] in wanted]
        if not todo:
            return 'nothing to download'
        folder = yt.playlist_folder(s['output_dir'], s.get('playlist_title'))
        os.makedirs(folder, exist_ok=True)
        self.state.update(phase='Downloading', total=len(todo), done=0)

        def hook(d):
            if self.cancel.is_set():
                raise yt.DownloadCancelled('cancelled by user')
            if d['status'] == 'downloading':
                total = d.get('total_bytes') or d.get('total_bytes_estimate')
                if total:
                    self.state['percent'] = round(100 * d.get('downloaded_bytes', 0) / total, 1)

        dl_settings = {**s, 'output_dir': folder}
        ydl = yt.make_downloader(dl_settings, s.get('playlist_title'), self.ytlog, hook)
        # Signed-out first; a track that fails is retried once signed in (age-restricted, bot check, ...).
        self._cookies = yt.cookie_opts(s)
        self._signed_in = None  # made on the first retry
        ok = failed = 0
        try:
            with ydl:
                for i, t in enumerate(todo):
                    if self.cancel.is_set():
                        break
                    self.state.update(done=i, current={'id': t['id'], 'title': t['title']}, percent=None)
                    try:
                        path, artist, track = self._download_with_fallback(ydl, dl_settings, hook, folder, t['id'])
                        self.db.update_track(t['id'], file_path=path, downloaded_at=int(time.time()),
                                             artist=artist, track=track, error=None,
                                             **self._measure(path, s['ffmpeg_location']))
                        ok += 1
                    except yt.DownloadCancelled:
                        self._cleanup_partial(folder, t['id'])
                        break
                    except Exception as e:  # DownloadError for unavailable/blocked videos, anything else per-track too
                        if self.cancel.is_set():
                            self._cleanup_partial(folder, t['id'])
                            break
                        if not isinstance(e, DownloadError):
                            self.log.add('error', traceback.format_exc())
                        self.db.update_track(t['id'], error=str(e).removeprefix('ERROR: '))
                        failed += 1
                    self.tracks_rev += 1
        finally:
            if self._signed_in:
                self._signed_in.close()
                self._signed_in = None
        self.state.update(done=ok + failed, current=None, percent=None)
        return f'{ok} downloaded, {failed} failed' + (f', {len(todo) - ok - failed} skipped' if self.cancel.is_set() else '')

    def _measure(self, path, ffmpeg_override):
        """{'loudness', 'true_peak'} of an MP3; both None (measured again later) if ffmpeg fails."""
        try:
            lufs, peak = yt.measure_loudness(path, yt.find_ffmpeg(ffmpeg_override))
            return {'loudness': lufs, 'true_peak': peak}
        except Exception as e:
            self.log.add('warn', f'{os.path.basename(path)}: {e}')
            return {'loudness': None, 'true_peak': None}

    def _job_analyze(self):
        """Measure the loudness of downloaded MP3s that don't have it yet (the player normalizes volume with it)."""
        s = self.settings()
        todo = [t for t in self.db.unmeasured_tracks() if os.path.exists(t['file_path'])]
        if not todo:
            return 'loudness: nothing to measure'
        self.state.update(phase='Measuring loudness', total=len(todo), done=0, current=None, percent=None)
        ok = failed = 0
        # ffmpeg does the work, so threads are enough; leave a couple of cores for playback and the UI
        with concurrent.futures.ThreadPoolExecutor(max(1, min(8, (os.cpu_count() or 2) - 2))) as pool:
            futures = {}
            for t in todo:
                futures[pool.submit(lambda p=t['file_path']: None if self.cancel.is_set()
                                    else self._measure(p, s['ffmpeg_location']))] = t
            for f in concurrent.futures.as_completed(futures):
                vals = f.result()
                if vals is None:  # skipped after cancel
                    continue
                if vals['loudness'] is None:
                    failed += 1
                else:
                    self.db.update_track(futures[f]['id'], **vals)
                    ok += 1
                self.state['done'] = ok + failed
                if self.state['done'] % 25 == 0:
                    self.tracks_rev += 1
        self.tracks_rev += 1
        msg = f'loudness measured for {ok} tracks' + (f', {failed} failed' if failed else '')
        return msg + (f', {len(todo) - ok - failed} skipped' if self.cancel.is_set() else '')

    def _download_with_fallback(self, ydl, dl_settings, hook, folder, video_id):
        """Download signed out; if that fails in a way cookies could fix, try once more signed in."""
        try:
            return yt.download_one(ydl, video_id)
        except DownloadError as e:
            if not self._cookies or self.cancel.is_set() or not yt.cookies_might_help(e):
                raise
            first = str(e).removeprefix('ERROR: ')
        signed_in = self._signed_in_downloader(dl_settings, hook)
        if not signed_in:
            raise DownloadError(first)
        self._cleanup_partial(folder, video_id)
        self.log.add('info', f'{video_id}: failed signed out, retrying with cookies')
        try:
            return yt.download_one(signed_in, video_id)
        except DownloadError as e:
            second = str(e).removeprefix('ERROR: ')
            if 'Requested format is not available' in second and not yt.js_runtime():
                # signed in, yt-dlp can only use web clients, whose formats need JS to decode
                second += ' (signed-in downloads need a JavaScript runtime: pip install -U "yt-dlp[default,deno]", then restart the app)'
            raise DownloadError(f'{first} · with cookies: {second}') from e

    def _signed_in_downloader(self, dl_settings, hook):
        """The cookie downloader, made once per job; None (and cookies off for the rest of the job) if they won't load."""
        if self._signed_in is None and self._cookies:
            ydl = yt.make_downloader(dl_settings, dl_settings.get('playlist_title'), self.ytlog,
                                     hook, cookies=self._cookies)
            try:
                ydl.cookiejar  # load now, so a locked/unreadable browser profile fails once, here
            except (yt.CookieLoadError, DownloadError):  # yt-dlp has already logged why
                ydl.close()
                self._cookies = None
                self.log.add('error', 'could not load cookies (is the browser open / signed in?), '
                                      'not retrying signed in for the rest of this run')
                return None
            self._signed_in = ydl
        return self._signed_in

    def _cleanup_partial(self, folder, video_id):
        """Remove leftovers (.part, thumbnails, unconverted audio) of an interrupted download."""
        for f in glob.glob(os.path.join(glob.escape(folder), f'*{glob.escape(f"[{video_id}]")}*')):
            if not f.endswith('.mp3'):
                try:
                    os.remove(f)
                except OSError:
                    pass

    # --- scheduler ---

    def start_scheduler(self):
        threading.Thread(target=self._scheduler_loop, daemon=True).start()

    def _scheduler_loop(self):
        while True:
            time.sleep(15)
            try:
                s = self.settings()
                hours = s['auto_interval_hours']
                if not hours or self.busy():
                    continue
                if time.time() >= (s['next_run_at'] or 0):
                    self.db.set_settings(next_run_at=int(time.time() + hours * 3600))
                    self.log.add('job', 'auto-sync triggered by schedule')
                    self.start('sync')
            except Exception:
                self.log.add('error', traceback.format_exc())
