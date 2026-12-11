"""SQLite store: tracks + key/value settings. One shared connection guarded by a lock."""
import json
import sqlite3
import threading

SCHEMA = """
CREATE TABLE IF NOT EXISTS tracks (
    id            TEXT PRIMARY KEY,
    position      INTEGER,
    title         TEXT,
    channel       TEXT,
    channel_id    TEXT,
    duration      INTEGER,
    view_count    INTEGER,
    upload_ts     INTEGER,             -- approximate
    status        TEXT NOT NULL,       -- ok | deleted | private
    in_playlist   INTEGER NOT NULL DEFAULT 1,
    first_seen    INTEGER,
    added_refresh INTEGER,             -- refresh number that first saw it (1 = initial import)
    removed_at    INTEGER,
    file_path     TEXT,
    downloaded_at INTEGER,
    artist        TEXT,                -- tags written to the mp3
    track         TEXT,
    error         TEXT,                -- last download error
    play_count    INTEGER NOT NULL DEFAULT 0,  -- plays in the web player (streamed from YouTube)
    last_played   INTEGER,
    loudness      REAL,                -- integrated loudness of the MP3 (LUFS); NULL = not measured yet
    true_peak     REAL                 -- its true peak (dBTP)
);
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT);
"""

# columns added after the first release: name -> definition
MIGRATIONS = {
    'play_count': 'INTEGER NOT NULL DEFAULT 0',
    'last_played': 'INTEGER',
    'loudness': 'REAL',
    'true_peak': 'REAL',
}


class DB:
    def __init__(self, path):
        self.lock = threading.RLock()
        self.conn = sqlite3.connect(path, check_same_thread=False)
        self.conn.row_factory = sqlite3.Row
        with self.lock:
            self.conn.execute('PRAGMA journal_mode=WAL')
            self.conn.executescript(SCHEMA)
            have = {r['name'] for r in self.conn.execute('PRAGMA table_info(tracks)')}
            for col, definition in MIGRATIONS.items():
                if col not in have:
                    self.conn.execute(f'ALTER TABLE tracks ADD COLUMN {col} {definition}')

    # --- settings ---
    def get_settings(self, defaults):
        with self.lock:
            rows = self.conn.execute('SELECT key, value FROM settings').fetchall()
        s = dict(defaults)
        s.update({r['key']: json.loads(r['value']) for r in rows})
        return s

    def set_settings(self, **values):
        with self.lock, self.conn:
            self.conn.executemany(
                'INSERT INTO settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
                [(k, json.dumps(v)) for k, v in values.items()])

    # --- tracks ---
    def all_tracks(self):
        with self.lock:
            return [dict(r) for r in self.conn.execute('SELECT * FROM tracks ORDER BY in_playlist DESC, position')]

    def get_track(self, track_id):
        with self.lock:
            r = self.conn.execute('SELECT * FROM tracks WHERE id = ?', (track_id,)).fetchone()
        return dict(r) if r else None

    def update_track(self, track_id, **fields):
        cols = ', '.join(f'{k} = ?' for k in fields)
        with self.lock, self.conn:
            self.conn.execute(f'UPDATE tracks SET {cols} WHERE id = ?', (*fields.values(), track_id))

    def record_play(self, track_id, now):
        with self.lock, self.conn:
            self.conn.execute('UPDATE tracks SET play_count = play_count + 1, last_played = ? WHERE id = ?',
                              (now, track_id))

    def apply_refresh(self, entries, classify, now, refresh_no):
        """Merge a fresh flat listing. Returns (added_ids, removed_ids)."""
        added, seen = [], set()
        with self.lock, self.conn:
            known = {r['id']: dict(r) for r in self.conn.execute('SELECT * FROM tracks')}
            for pos, e in enumerate(entries, 1):
                vid = e.get('id')
                if not vid or vid in seen:
                    continue
                seen.add(vid)
                status = classify(e)
                meta = {}
                if status == 'ok':  # deleted/private entries carry placeholder metadata; keep what we knew
                    meta = {'title': e.get('title'), 'channel': e.get('channel') or e.get('uploader'),
                            'channel_id': e.get('channel_id'), 'duration': e.get('duration'),
                            'view_count': e.get('view_count')}
                    if e.get('timestamp'):
                        meta['upload_ts'] = e['timestamp']
                old = known.get(vid)
                if old is None:
                    row = {'id': vid, 'position': pos, 'status': status, 'in_playlist': 1, 'first_seen': now,
                           'added_refresh': refresh_no, 'title': e.get('title'), **meta}
                    cols = ', '.join(row)
                    self.conn.execute(f'INSERT INTO tracks({cols}) VALUES({", ".join("?" * len(row))})',
                                      tuple(row.values()))
                    added.append(vid)
                else:
                    if not old['in_playlist']:  # re-added after removal counts as new
                        meta['added_refresh'] = refresh_no
                        added.append(vid)
                    self.update_track(vid, position=pos, status=status, in_playlist=1, removed_at=None, **meta)
            removed = [vid for vid, r in known.items() if r['in_playlist'] and vid not in seen]
            for vid in removed:
                self.update_track(vid, in_playlist=0, removed_at=now)
        return added, removed

    def unmeasured_tracks(self):
        """Downloaded tracks whose loudness isn't known yet (the caller checks the file still exists)."""
        with self.lock:
            return [dict(r) for r in self.conn.execute(
                'SELECT * FROM tracks WHERE file_path IS NOT NULL AND loudness IS NULL ORDER BY position')]

    def downloadable_tracks(self):
        with self.lock:
            return [dict(r) for r in self.conn.execute(
                "SELECT * FROM tracks WHERE status = 'ok' AND in_playlist = 1 ORDER BY position")]
