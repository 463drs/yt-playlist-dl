"""yt-dlp layer: playlist fetching, MP3 downloading, cover/tag post-processing."""
import functools
import glob
import os
import re
import shutil
import subprocess

import yt_dlp
from yt_dlp.cookies import CookieLoadError
from yt_dlp.postprocessor import FFmpegThumbnailsConvertorPP, PostProcessor
from yt_dlp.utils import DownloadCancelled, replace_extension

# yt-dlp needs a JS runtime for YouTube; deno is its default, node is what this machine has.
# yt-dlp[deno] (requirements.txt) puts deno.exe in .venv\Scripts, which yt-dlp checks first.
JS_RUNTIMES = {'deno': {}, 'node': {}}


@functools.cache
def js_runtime():
    """'deno 2.x.y' for the first usable JS runtime yt-dlp would pick, or None. Found once per app run."""
    from yt_dlp.globals import supported_js_runtimes
    for name in JS_RUNTIMES:
        cls = supported_js_runtimes.value.get(name)
        info = cls().info if cls else None
        if info and info.supported:
            return f'{info.name} {info.version}'
    return None

QUALITY_CHOICES = {'128': '128', '192': '192', '256': '256', '320': '320', 'V0': '0', 'V2': '2'}


def find_ffmpeg(override=''):
    """Directory containing ffmpeg.exe, or None."""
    if override and os.path.exists(override):
        return override
    exe = shutil.which('ffmpeg')
    if exe:
        return os.path.dirname(exe)
    # winget installs aren't on PATH until a new shell / reboot
    pattern = os.path.expandvars(r'%LOCALAPPDATA%\Microsoft\WinGet\Packages\Gyan.FFmpeg*\*\bin\ffmpeg.exe')
    hits = sorted(glob.glob(pattern))
    return os.path.dirname(hits[-1]) if hits else None


def classify(entry):
    title = entry.get('title') or ''
    if title == '[Deleted video]':
        return 'deleted'
    if title == '[Private video]':
        return 'private'
    return 'ok'


def fetch_playlist(url, logger=None):
    """Flat playlist listing (~5s for 700 entries). Returns (playlist_title, entries)."""
    opts = {
        'extract_flat': 'in_playlist',
        'skip_download': True,
        'quiet': True,
        'logger': logger,
        'js_runtimes': JS_RUNTIMES,
        # approximate upload dates parsed from "3 years ago" texts
        'extractor_args': {'youtubetab': {'approximate_date': ['']}},
    }
    with yt_dlp.YoutubeDL(opts) as ydl:
        info = ydl.extract_info(url, download=False)
    return info.get('title') or '', list(info.get('entries') or [])


# --- tag guessing -------------------------------------------------------------

_JUNK = (
    # 【...】 is practically always a tag in JP titles (【MV】, 【公式】, 【SynthV cover】); song names use 「」『』
    re.compile(r'【[^】]*】'),
    re.compile(r'[(\[](?=[^)\]]*?\b(?:official|music\s*video|lyrics?|audio|visuali[sz]er|mv|m/v|pv|hd|hq|4k|'
               r'1080p|720p|\w*sub)\b)[^)\]]*[)\]]', re.I),
    re.compile(r'\s*(?:official\s+)?(?:music\s+video|lyric\s+video|mv|pv)\s*$', re.I),
)
_DASH = re.compile(r'\s+[-–—]\s+')
_SLASH = re.compile(r'\s+[/／]\s*|\s*[/／]\s+')  # whitespace on at least one side, so "AC/DC" survives
_QUOTED = re.compile(r'^(.+?)\s*[「『](.+?)[」』]$')  # アーティスト「曲名」
_CHANNEL_SUFFIX = re.compile(r'\s*(?:[-–]\s*topic|official\s+channel|official|公式チャンネル|公式|vevo)$', re.I)


def clean_title(title):
    t = title
    for rx in _JUNK:
        t = rx.sub(' ', t)
    return re.sub(r'\s+', ' ', t).strip() or title


def _unquote(s):
    if len(s) > 2 and (s[0], s[-1]) in (('「', '」'), ('『', '』'), ('"', '"'), ("'", "'")):
        return s[1:-1]
    return s


def clean_channel(channel):
    return _CHANNEL_SUFFIX.sub('', channel).strip() or channel


def guess_tags(info, parse_title=True):
    """(artist, title) for the MP3 tags."""
    channel = info.get('channel') or info.get('uploader') or ''
    title = info.get('title') or ''
    artists = info.get('artists') or ([info['artist']] if info.get('artist') else [])
    if info.get('track') and artists:  # YouTube Music metadata
        return ', '.join(artists), info['track']
    if channel.endswith(' - Topic'):
        return channel[:-len(' - Topic')], title
    if parse_title:
        t = clean_title(title)
        parts = _DASH.split(t, maxsplit=1)
        if len(parts) == 2 and all(parts):
            return parts[0], _unquote(parts[1])  # "Artist - Song"
        parts = _SLASH.split(t, maxsplit=1)
        if len(parts) == 2 and all(parts):
            return parts[1], _unquote(parts[0])  # "Song / Artist" (vocaloid convention)
        if m := _QUOTED.match(t):
            return m[1], m[2]
        return clean_channel(channel), t
    return channel, title


class TagsPP(PostProcessor):
    """Sets meta_* fields: they override FFmpegMetadata's tags and feed the filename template."""

    def __init__(self, parse_title, album):
        super().__init__()
        self.parse_title = parse_title
        self.album = album

    def run(self, info):
        artist, title = guess_tags(info, self.parse_title)
        info['meta_artist'] = artist or 'Unknown'
        info['meta_title'] = title or info.get('id')
        if not info.get('album') and self.album:
            info['meta_album'] = self.album
            info['meta_album_artist'] = 'Various Artists'
        info['meta_genre'] = ''  # yt tags/categories make junk genres
        info['meta_synopsis'] = ''  # duplicate of description
        return [], info


class CoverPP(FFmpegThumbnailsConvertorPP):
    """Thumbnail -> JPG cover, optionally center-cropped to a square.

    Unlike the stock convertor, this always re-encodes, so JPG thumbnails get cropped too."""

    def __init__(self, downloader, square):
        super().__init__(downloader)
        self.square = square

    def run(self, info):
        files_to_delete = []
        for idx, thumb in enumerate(info.get('thumbnails') or []):
            if not thumb.get('filepath'):
                continue
            self.fixup_webp(info, idx)
            src = thumb['filepath']
            dst = replace_extension(src, 'cover.jpg')
            vf = "scale='min(1280,iw)':-2"
            if self.square:
                vf = "crop='min(iw,ih)':'min(iw,ih)'," + "scale='min(720,iw)':-2"
            self.real_run_ffmpeg(
                [(src, ['-f', 'image2', '-pattern_type', 'none'])],
                [(dst, ['-update', '1', '-vf', vf, '-q:v', '2'])])
            thumb['filepath'] = dst
            files_to_delete.append(src)
            info['__files_to_move'][dst] = replace_extension(info['__files_to_move'][src], 'cover.jpg')
        return files_to_delete, info


# --- downloading ----------------------------------------------------------------

_BAD_CHARS = re.compile(r'[<>:"/\\|?*\x00-\x1f]')
_RESERVED = re.compile(r'^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$', re.I)


def playlist_folder(output_dir, playlist_title):
    """Subfolder of output_dir for one playlist, named so it is valid on Windows too (the drive is shared)."""
    name = _BAD_CHARS.sub('_', playlist_title or '').strip().rstrip('. ')[:100].rstrip('. ') or 'Playlist'
    if _RESERVED.match(name):
        name += '_'
    return os.path.join(output_dir, name)


DEFAULT_TEMPLATE = '%(meta_artist)s - %(meta_title)s [%(id)s].%(ext)s'

# Linux filesystems cap a name at 255 *bytes* (a CJK char is 3), Windows at 255 chars with ~260 for the whole path.
# The byte cap leaves room for suffixes added later (.webm.part, .cover.jpg, .temp.mp3, ...).
MAX_STEM_CHARS, MAX_STEM_BYTES = 150, 220


def fit_filename(path, video_id):
    """Shorten the file name's stem to fit those limits, keeping its " [id]" tail and extension.

    Depends only on the stem, so every file of one download (audio, thumbnail, cover, mp3) gets the same stem."""
    head, base = os.path.split(path)
    stem, dot, ext = base.rpartition('.')
    if not dot:
        stem, ext = base, ''
    tail = f' [{video_id}]' if video_id and stem.endswith(f' [{video_id}]') else ''
    body = stem[:len(stem) - len(tail)]
    if len(stem) <= MAX_STEM_CHARS and len(stem.encode()) <= MAX_STEM_BYTES:
        return path
    while body and (len(body + tail) > MAX_STEM_CHARS or len((body + tail).encode()) > MAX_STEM_BYTES):
        body = body[:-1]
    return os.path.join(head, body.rstrip(' .') + tail + dot + ext)


class _YoutubeDL(yt_dlp.YoutubeDL):
    def prepare_filename(self, info_dict, *args, **kwargs):
        name = super().prepare_filename(info_dict, *args, **kwargs)
        return fit_filename(name, info_dict.get('id')) if name else name


COOKIE_BROWSERS = ('firefox', 'chrome', 'edge', 'brave', 'opera', 'vivaldi', 'chromium', 'whale', 'safari')

# Failures that signing in can't fix: no point sending the account's cookies for these.
_COOKIES_WONT_HELP = re.compile(
    r'copyright|claimed content|not available in your country|has been removed|account associated with this video'
    r'|video has been terminated', re.I)


def cookie_opts(settings):
    """yt-dlp options that sign in from the configured cookies, or None if none are configured.

    cookies_file (a Netscape cookies.txt) wins over cookies_browser ("firefox", or "firefox:profile")."""
    path = (settings.get('cookies_file') or '').strip()
    if path:
        return {'cookiefile': path}
    browser, _, profile = (settings.get('cookies_browser') or '').strip().partition(':')
    if browser:
        return {'cookiesfrombrowser': (browser.lower(), profile or None)}
    return None


def cookies_might_help(error):
    return not _COOKIES_WONT_HELP.search(str(error))


def make_downloader(settings, album, logger, progress_hook, cookies=None):
    """cookies: the cookie_opts() to sign in with; None downloads signed out."""
    ffmpeg = find_ffmpeg(settings.get('ffmpeg_location', ''))
    if not ffmpeg:
        raise RuntimeError('ffmpeg not found (install it or set its folder in settings)')
    quality = QUALITY_CHOICES.get(settings.get('audio_quality'), '192')
    opts = {
        'format': 'bestaudio/best',
        'paths': {'home': settings['output_dir']},
        'outtmpl': {'default': settings.get('filename_template') or DEFAULT_TEMPLATE},
        'windowsfilenames': True,  # names are shortened by _YoutubeDL instead of trim_file_name (chars, not bytes)
        'writethumbnail': True,
        'ffmpeg_location': ffmpeg,
        'js_runtimes': JS_RUNTIMES,
        'logger': logger,
        'noprogress': True,
        'progress_hooks': [progress_hook],
        'postprocessors': [
            {'key': 'FFmpegExtractAudio', 'preferredcodec': 'mp3', 'preferredquality': quality},
            {'key': 'FFmpegMetadata', 'add_metadata': True, 'add_chapters': False},
            # writes ID3v2.3 (+ v1) for mp3, which Windows Explorer / old players read
            {'key': 'EmbedThumbnail', 'already_have_thumbnail': False},
        ],
    }
    if cookies:
        opts.update(cookies)
    ydl = _YoutubeDL(opts)
    ydl.add_post_processor(TagsPP(settings.get('parse_artist', True), album), when='pre_process')
    ydl.add_post_processor(CoverPP(ydl, settings.get('square_cover', True)), when='before_dl')
    return ydl


_LUFS = re.compile(r'Integrated loudness:\s*I:\s*(-?[\d.]+|-inf) LUFS')
_PEAK = re.compile(r'True peak:\s*Peak:\s*(-?[\d.]+|-inf) dBFS')


def measure_loudness(path, ffmpeg_dir):
    """(integrated loudness in LUFS, true peak in dBTP) of an audio file, by EBU R128 (~2 s for a 4-min track).

    Silence reports -70 LUFS and a -inf peak; both are floored at -70 so they stay valid JSON."""
    exe = os.path.join(ffmpeg_dir, 'ffmpeg') if ffmpeg_dir else 'ffmpeg'
    p = subprocess.run(
        [exe, '-hide_banner', '-nostats', '-i', path, '-map', '0:a:0',  # skip the embedded cover "video" stream
         '-af', 'ebur128=peak=true:framelog=quiet', '-f', 'null', '-'],
        capture_output=True, text=True, encoding='utf-8', errors='replace',
        creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0), timeout=300)
    summary = p.stderr[p.stderr.rfind('Summary:'):]
    lufs, peak = _LUFS.search(summary), _PEAK.search(summary)
    if p.returncode or not lufs or not peak:
        raise RuntimeError(f'loudness measurement failed: {p.stderr.strip().splitlines()[-1:] or p.returncode}')
    return max(-70.0, float(lufs[1])), max(-70.0, float(peak[1]))


def download_one(ydl, video_id):
    """Download + convert one video. Returns (final_mp3_path, artist, title)."""
    info = ydl.extract_info(f'https://www.youtube.com/watch?v={video_id}', download=True)
    path = (info.get('requested_downloads') or [{}])[0].get('filepath') or info.get('filepath')
    return path, info.get('meta_artist'), info.get('meta_title')


__all__ = ['DownloadCancelled', 'CookieLoadError', 'fetch_playlist', 'make_downloader', 'download_one', 'classify',
           'cookie_opts', 'cookies_might_help', 'COOKIE_BROWSERS', 'js_runtime', 'find_ffmpeg', 'guess_tags', 'playlist_folder',
           'measure_loudness',
           'QUALITY_CHOICES', 'DEFAULT_TEMPLATE']
