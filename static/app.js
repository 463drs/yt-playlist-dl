'use strict';

const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const norm = (s) => (s || '').normalize('NFKC').toLowerCase();

async function api(path, body) {
  const opts = body === undefined ? {} : {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-App': '1' },
    body: JSON.stringify(body),
  };
  const r = await fetch(path, opts);
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || r.statusText);
  return j;
}

const store = {
  get(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* private mode etc. */ } },
};

// ---------------------------------------------------------------- formatting

const compact = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 });
const rtf = new Intl.RelativeTimeFormat('en', { numeric: 'auto' });

function fmtDur(sec) {
  if (sec == null) return '';
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  return (h ? `${h}:${String(m).padStart(2, '0')}` : `${m}`) + `:${String(s).padStart(2, '0')}`;
}

function fmtAgo(ts) {
  if (!ts) return '';
  const diff = ts - Date.now() / 1000;
  const units = [['year', 31536000], ['month', 2592000], ['week', 604800], ['day', 86400], ['hour', 3600], ['minute', 60]];
  for (const [u, s] of units) if (Math.abs(diff) >= s) return rtf.format(Math.round(diff / s), u);
  return 'just now';
}

const fmtTime = (ts) => ts ? new Date(ts * 1000).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : '—';

// ---------------------------------------------------------------- state

let tracks = [];
let tracksRev = null;
let info = {};
let job = {};
let view = [];               // filtered + sorted tracks
const nodes = new Map();     // id -> {el, sig}
let playingId = null;        // set by player.js
const noEmbed = new Set(store.get('noembed', []));  // videos whose owner disabled embedding (player.js fills it)

const F = {                  // filter controls, persisted
  q: $('#q'), status: $('#f-status'), channel: $('#f-channel'),
  dmin: $('#f-dmin'), dmax: $('#f-dmax'), from: $('#f-from'), to: $('#f-to'), sort: $('#f-sort'),
};
let sortDir = 1;

// ---------------------------------------------------------------- search

// tokens: word, "phrase", /regex/, -negated, ch:/channel:, t:/title: prefixes
function parseQuery(q) {
  const re = /(-)?(?:(ch|channel|t|title|a|artist):)?(?:"([^"]*)"?|\/(.+?)\/|(\S+))/gi;
  const terms = [];
  for (const m of q.matchAll(re)) {
    const [, neg, field, phrase, regex, word] = m;
    let test;
    if (regex != null) {
      try { const r = new RegExp(regex, 'i'); test = (s) => r.test(s); } catch { const w = norm(regex); test = (s) => s.includes(w); }
    } else {
      const w = norm(phrase ?? word);
      if (!w) continue;
      test = (s) => s.includes(w);
    }
    const key = { ch: '_ch', channel: '_ch', t: '_title', title: '_title', a: '_artist', artist: '_artist' }[(field || '').toLowerCase()] || '_hay';
    terms.push({ neg: !!neg, key, test });
  }
  return terms;
}

function prep(t) {
  t._title = norm(t.title);
  t._ch = norm(t.channel);
  t._artist = norm(`${t.artist || ''} ${t.track || ''}`);
  t._hay = `${t._title} ${t._ch} ${t._artist}`;
  t._gone = t.status !== 'ok';
}

const STATUS = {
  available: (t) => !t._gone && t.in_playlist,
  downloaded: (t) => t.downloaded,
  missing: (t) => !t._gone && t.in_playlist && !t.downloaded,
  new: (t) => t.in_playlist && info.refresh_no > 1 && t.added_refresh === info.refresh_no,
  recent: (t) => t.added_refresh > 1 && t.first_seen >= Date.now() / 1000 - 30 * 86400,
  error: (t) => !!t.error && !t.downloaded,
  gone: (t) => t._gone,
  removed: (t) => !t.in_playlist,
  unplayed: (t) => !t._gone && !t.play_count,
  noembed: (t) => noEmbed.has(t.id),
};

const SORT = {
  position: (t) => (t.in_playlist ? 0 : 1e6) + (t.position || 0),
  title: (t) => t._title,
  channel: (t) => t._ch,
  duration: (t) => t.duration ?? -1,
  views: (t) => t.view_count ?? -1,
  uploaded: (t) => t.upload_ts ?? 0,
  added: (t) => t.first_seen ?? 0,
  plays: (t) => t.play_count || 0,
  played: (t) => t.last_played ?? 0,
};

function num(input) { const v = parseFloat(input.value); return Number.isFinite(v) ? v : null; }
// <input type=date> value ("2015-03-01") -> unix time of that local day's start (or, with end, its last moment)
function day(input, end = false) {
  return input.value ? new Date(`${input.value}T${end ? '23:59:59.999' : '00:00'}`).getTime() / 1000 : null;
}

function applyFilters() {
  const terms = parseQuery(F.q.value);
  const st = STATUS[F.status.value];
  const ch = F.channel.value;
  const dmin = num(F.dmin), dmax = num(F.dmax), from = day(F.from), to = day(F.to, true);

  view = tracks.filter((t) => {
    if (st && !st(t)) return false;
    if (ch && t.channel !== ch) return false;
    if (dmin != null && !(t.duration >= dmin * 60)) return false;
    if (dmax != null && !(t.duration <= dmax * 60)) return false;
    if (from != null && !(t.upload_ts >= from)) return false;
    if (to != null && !(t.upload_ts <= to)) return false;
    for (const term of terms) if (term.test(t[term.key]) === term.neg) return false;
    return true;
  });

  const key = SORT[F.sort.value] || SORT.position;
  view.sort((a, b) => {
    const x = key(a), y = key(b);
    const c = typeof x === 'string' ? x.localeCompare(y) : x - y;
    return c * sortDir || SORT.position(a) - SORT.position(b);
  });

  render();
  saveFilters();
  window.Player?.onViewChanged();
}

let filterQueued = false;
function queueFilter() {
  if (filterQueued) return;
  filterQueued = true;
  requestAnimationFrame(() => { filterQueued = false; applyFilters(); });
}

// ---------------------------------------------------------------- rendering

// Short badge for a yt-dlp download error (the full text is the tooltip). gone: YouTube won't give it to anyone.
// After a signed-in retry ("A · with cookies: B") B is the more current reason, unless it says nothing specific.
const ERROR_REASONS = [
  [/JavaScript runtime/i, 'needs JS runtime (see ⚙)', false],
  [/confirm your age|age[- ]restrict|inappropriate for some users/i, 'age restricted', false],
  [/not a bot/i, 'bot check (needs cookies)', false],
  [/members[- ]only|join this channel|channel's members/i, 'members only', false],
  [/private video/i, 'private', true],
  [/copyright|claimed content/i, 'copyright blocked', true],
  [/in your country|geo[- ]?restrict|from your location/i, 'blocked in your country', true],
  [/removed by the uploader|has been removed|account .*terminated|no longer available/i, 'deleted', true],
  [/premieres? in|live event will begin|upcoming/i, 'not out yet', false],
  [/requested format is not available|no video formats/i, 'no audio format (update yt-dlp?)', false],
  [/http error 429|too many requests/i, 'rate limited, try later', false],
  [/video unavailable|not available/i, 'unavailable', true],
];
function errorReason(err) {
  const match = (text) => ERROR_REASONS.find(([rx]) => rx.test(text))?.slice(1);
  const [first, signedIn] = err.split(' · with cookies: ');
  const second = signedIn && match(signedIn);
  if (second && second[0] !== 'unavailable') return second;
  return match(first) || second || ['download failed', false];
}

function rowSig(t) {
  return [t.position, t.title, t.channel, t.duration, t.view_count, t.upload_ts, t.status, t.in_playlist,
    t.downloaded, t.error, t.artist, t.track, t.added_refresh, info.refresh_no, t.play_count,
    noEmbed.has(t.id)].join('\u0001');
}

function buildRow(t) {
  const el = document.createElement('div');
  el.className = 'row-t' + (t._gone || !t.in_playlist ? ' dim' : '') + (t._gone ? '' : ' playable');
  el.title = t._gone ? '' : 'Click to play';
  el.dataset.id = t.id;
  const yt = `https://www.youtube.com/watch?v=${t.id}`;
  const sub = [
    t.channel ? `<span class="ch" data-act="channel" title="Filter by this channel">${esc(t.channel)}</span>` : '',
    t.view_count != null ? `${compact.format(t.view_count)} views` : '',
    t.upload_ts ? `~${fmtAgo(t.upload_ts)}` : '',
    t.play_count ? `<span title="last played ${esc(fmtTime(t.last_played))}">played ${t.play_count}×</span>` : '',
  ].filter(Boolean).join(' · ');

  const badges = [];
  if (t.downloaded) badges.push('<span class="badge b-dl">downloaded</span>');
  if (STATUS.new(t)) badges.push('<span class="badge b-new">new</span>');
  if (t.status === 'deleted') badges.push('<span class="badge b-gone">deleted</span>');
  if (t.status === 'private') badges.push('<span class="badge b-gone">private</span>');
  if (!t.in_playlist) badges.push(`<span class="badge b-rm" title="removed ${esc(fmtTime(t.removed_at))}">removed from playlist</span>`);
  if (t.error && !t.downloaded) {
    const [label, gone] = errorReason(t.error);
    badges.push(`<span class="badge ${gone ? 'b-gone' : 'b-err'}" title="${esc(t.error)}">${esc(label)}</span>`);
  }
  if (noEmbed.has(t.id)) {
    badges.push(t.downloaded
      ? '<span class="badge b-err" title="YouTube won\'t play it in the app; the player uses your downloaded MP3">no embed · plays MP3</span>'
      : '<span class="badge b-err" title="YouTube won\'t play it in the app and it isn\'t downloaded; use the YouTube link">no embed</span>');
  }

  const tags = t.downloaded && t.artist ? `<div class="t-tags">♪ ${esc(t.artist)} — ${esc(t.track)}</div>` : '';
  const acts = [`<a class="ext" href="${yt}" target="_blank" rel="noopener" title="Open on YouTube (new tab)" aria-label="Open on YouTube">↗</a>`];
  if (!t._gone) {
    acts.push('<button data-act="queue" title="Add to queue (Shift+click: play next)" aria-label="Add to queue">＋</button>');
  }
  if (t.downloaded) {
    acts.push('<button data-act="reveal" title="Show MP3 in folder" aria-label="Show in folder">📁</button>');
  } else if (!t._gone && t.in_playlist) {
    acts.push('<button data-act="download" title="Download this track as MP3 now" aria-label="Download">⬇</button>');
  }

  el.innerHTML = `
    <div class="idx">${t.in_playlist ? t.position : '–'}</div>
    <a class="thumb" href="${yt}" target="_blank" rel="noopener">
      <img loading="lazy" alt="" src="https://i.ytimg.com/vi/${t.id}/mqdefault.jpg">
      ${t.duration != null ? `<span class="dur">${fmtDur(t.duration)}</span>` : ''}
    </a>
    <div class="meta">
      <a class="t-title" href="${yt}" target="_blank" rel="noopener" title="${esc(t.title)}">${esc(t.title)}</a>
      <div class="t-sub">${sub}</div>
      ${tags}
      ${badges.length ? `<div class="badges">${badges.join('')}</div>` : ''}
    </div>
    <div class="r-actions">${acts.join('')}</div>`;
  if (t.id === playingId) el.classList.add('playing');
  return el;
}

function render() {
  const frag = document.createDocumentFragment();
  for (const t of view) {
    const sig = rowSig(t);
    let n = nodes.get(t.id);
    if (!n || n.sig !== sig) {
      n = { el: buildRow(t), sig };
      nodes.set(t.id, n);
    }
    frag.appendChild(n.el);
  }
  $('#list').replaceChildren(frag);
  $('#empty').hidden = view.length > 0;
  $('#count').textContent = `${view.length} of ${tracks.length}`;
}

function renderStats() {
  const inPl = tracks.filter((t) => t.in_playlist);
  const avail = inPl.filter((t) => !t._gone).length;
  const dl = tracks.filter((t) => t.downloaded).length;
  const parts = [`${inPl.length} in playlist`, `${avail} available`, `${dl} downloaded`];
  const missing = inPl.filter((t) => !t._gone && !t.downloaded).length;
  if (missing) parts.push(`${missing} not downloaded`);
  $('#stats').textContent = parts.join(' · ');
}

function fillChannels() {
  const counts = new Map();
  for (const t of tracks) if (t.channel) counts.set(t.channel, (counts.get(t.channel) || 0) + 1);
  const cur = F.channel.value || store.get('filters', {}).channel || '';
  const opts = [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  F.channel.innerHTML = '<option value="">All channels</option>' +
    opts.map(([c, n]) => `<option value="${esc(c)}">${esc(c)} (${n})</option>`).join('');
  F.channel.value = counts.has(cur) ? cur : '';
}

async function loadTracks() {
  const r = await api('/api/tracks');
  tracks = r.tracks;
  tracksRev = r.rev;
  tracks.forEach(prep);
  fillChannels();
  renderStats();
  applyFilters();
}

// ---------------------------------------------------------------- filters persistence

function saveFilters() {
  const o = { dir: sortDir };
  for (const [k, el] of Object.entries(F)) o[k] = el.value;
  store.set('filters', o);
}

function restoreFilters() {
  const o = store.get('filters', {});
  for (const [k, el] of Object.entries(F)) if (o[k] != null && k !== 'channel') el.value = o[k];
  sortDir = o.dir === -1 ? -1 : 1;
  $('#f-dir').textContent = sortDir === 1 ? '↑' : '↓';
}

// ---------------------------------------------------------------- list actions

$('#list').addEventListener('click', async (e) => {
  const row = e.target.closest('.row-t');
  if (!row) return;
  const id = row.dataset.id;
  const btn = e.target.closest('[data-act]');
  if (!btn) {
    // click anywhere on the row plays it in the app; ↗ and Ctrl/Shift-click on title/thumbnail open YouTube
    const link = e.target.closest('a');
    if (link && (link.classList.contains('ext') || e.ctrlKey || e.metaKey || e.shiftKey)) return;
    if (link) e.preventDefault();
    if (getSelection().toString()) return;  // selecting text, not clicking
    const t = tracks.find((x) => x.id === id);
    if (t && !t._gone) Player.playNow(id);
    return;
  }
  const act = btn.dataset.act;
  try {
    if (act === 'queue') Player.enqueue(id, e.shiftKey);
    else if (act === 'reveal') await api(`/api/reveal/${id}`, {});
    else if (act === 'download') { await api('/api/job/download', { ids: [id] }); poll(); }
    else if (act === 'channel') {
      F.channel.value = tracks.find((t) => t.id === id)?.channel || '';
      applyFilters();
    }
  } catch (err) { flash(err.message); }
});

// ---------------------------------------------------------------- job status / polling

let logSeq = 0;
const logLines = [];
let flashMsg = null;

function flash(msg, kind = 'error') {
  flashMsg = { msg, kind, until: Date.now() + 5000 };
  renderJob();
}

function renderJob() {
  const box = $('#jobstatus');
  const busy = job.busy;
  let text, cls = '';
  if (flashMsg && flashMsg.until > Date.now()) {
    text = flashMsg.msg; cls = flashMsg.kind;
  } else if (busy) {
    cls = 'running';
    if (job.phase === 'Downloading') {
      text = `Downloading ${job.done + 1}/${job.total}` + (job.current ? ` — ${job.current.title}` : '') +
        (job.percent != null ? ` (${job.percent}%)` : '');
    } else if (job.total) text = `${job.phase} ${job.done}/${job.total}…`;
    else text = `${job.phase || job.job}…`;
  } else if (job.last) {
    const l = job.last;
    text = `Last ${l.job}: ${l.result}${l.message ? ' — ' + l.message : ''} (${fmtAgo(l.finished_at)})`;
    if (l.result === 'error') cls = 'error';
  } else {
    text = info.last_refresh ? `Idle · list refreshed ${fmtAgo(info.last_refresh.at)}` : 'Idle · click "Refresh list" to load the playlist';
  }
  box.textContent = text;
  box.title = text;
  box.className = 'jobstatus ' + cls;

  const prog = $('#progress');
  prog.hidden = !busy;
  if (busy) {
    const frac = job.total ? (job.done + (job.percent || 0) / 100) / job.total : 0.05;
    $('#progress-bar').style.width = `${Math.min(100, frac * 100)}%`;
  }
  for (const b of ['#btn-refresh', '#btn-sync', '#btn-restart']) $(b).disabled = busy;
  $('#btn-cancel').hidden = !busy;
}

function renderLog(newLines) {
  const box = $('#log');
  const verbose = $('#log-verbose').checked;
  const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 30;
  const show = (l) => verbose || l.level !== 'info';
  const html = (l) => `<div class="l-${l.level}"><span class="l-time">${new Date(l.ts * 1000).toLocaleTimeString()}</span> ${esc(l.msg)}</div>`;
  if (newLines) box.insertAdjacentHTML('beforeend', newLines.filter(show).map(html).join(''));
  else box.innerHTML = logLines.filter(show).map(html).join('');
  if (atBottom || !newLines) box.scrollTop = box.scrollHeight;
}

let settingsLoaded = false;
let pollTimer = null;

async function poll() {
  clearTimeout(pollTimer);
  let delay = 4000;
  try {
    const s = await api(`/api/state?log_since=${logSeq}`);
    job = s.job;
    info = s.info;
    $('#pl-title').textContent = info.playlist_title || 'Playlist';
    if (!playingId) document.title = info.playlist_title ? `${info.playlist_title} · Playlist Sync` : 'Playlist Sync';
    if (s.log.length) {
      logSeq = s.log[s.log.length - 1].seq;
      logLines.push(...s.log);
      if (logLines.length > 1500) logLines.splice(0, logLines.length - 1500);
      renderLog(s.log);
    }
    if (!settingsLoaded) { fillSettings(s.settings); settingsLoaded = true; }
    renderSchedule(s.settings);
    $('#env-info').textContent = `ffmpeg: ${s.env.ffmpeg || 'NOT FOUND'} · yt-dlp ${s.env.yt_dlp} · JS runtime: ${
      s.env.js_runtime || 'NONE (signed-in / age-restricted downloads will fail: run pip install -U "yt-dlp[default,deno]", then restart)'}`;
    if (job.tracks_rev !== tracksRev) await loadTracks();
    renderJob();
    if (job.busy) delay = 1000;
  } catch (e) {
    job = { busy: false };
    $('#jobstatus').textContent = 'App is not running (start it with start.bat)';
    $('#jobstatus').className = 'jobstatus error';
    delay = 3000;
  }
  pollTimer = setTimeout(poll, delay);
}

async function runJob(name) {
  try { await api(`/api/job/${name}`, {}); } catch (e) { flash(e.message); }
  poll();
}

$('#btn-refresh').onclick = () => runJob('refresh');
$('#btn-sync').onclick = () => runJob('sync');
$('#btn-cancel').onclick = () => runJob('cancel');

// ---------------------------------------------------------------- settings panel

const form = $('#settings');

function fillSettings(s) {
  for (const [k, v] of Object.entries(s)) {
    const el = form.elements[k];
    if (!el) continue;
    if (el.type === 'checkbox') el.checked = !!v;
    else {
      if (el.tagName === 'SELECT' && ![...el.options].some((o) => o.value === String(v))) {
        el.add(new Option(`${v} hours`, String(v)));
      }
      el.value = v ?? '';
    }
  }
}

function renderSchedule(s) {
  const parts = [];
  parts.push(s.auto_interval_hours ? `Next auto-sync: ${fmtTime(info.next_run_at)} (${fmtAgo(info.next_run_at)})` : 'Auto-sync is off.');
  parts.push(`Last sync: ${fmtTime(info.last_sync_at)}`);
  if (info.last_refresh) parts.push(`Last list refresh: ${fmtTime(info.last_refresh.at)}`);
  $('#sched-info').textContent = parts.join(' · ');
}

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  const body = {};
  for (const el of form.elements) {
    if (!el.name) continue;
    body[el.name] = el.type === 'checkbox' ? el.checked : el.name === 'auto_interval_hours' ? Number(el.value) : el.value.trim();
  }
  try {
    await api('/api/settings', body);
    $('#saved').textContent = 'Saved ✓';
    setTimeout(() => { $('#saved').textContent = ''; }, 2500);
    poll();
  } catch (err) { $('#saved').textContent = ''; alert(err.message); }
});

$('#btn-panel').onclick = () => { $('#panel').hidden = !$('#panel').hidden; if (!$('#panel').hidden) renderLog(); };
$('#panel-close').onclick = () => { $('#panel').hidden = true; };
$('#log-verbose').onchange = () => renderLog();
$('#btn-folder').onclick = () => api('/api/open-folder', {}).catch((e) => flash(e.message));
$('#btn-restart').onclick = async () => {
  try { await api('/api/restart', {}); flash('Restarting…', 'note'); settingsLoaded = false; } catch (e) { flash(e.message); }
};
$('#btn-quit').onclick = async () => {
  if (!confirm('Stop the app? Auto-sync will not run until it is started again.')) return;
  await api('/api/quit', {}).catch(() => {});
};

// ---------------------------------------------------------------- filter wiring

for (const el of Object.values(F)) el.addEventListener('input', queueFilter);
$('#f-dir').onclick = () => {
  sortDir = -sortDir;
  $('#f-dir').textContent = sortDir === 1 ? '↑' : '↓';
  applyFilters();
};
$('#f-reset').onclick = () => {
  for (const el of Object.values(F)) el.value = '';
  F.sort.value = 'position';
  sortDir = 1;
  $('#f-dir').textContent = '↑';
  applyFilters();
};

document.addEventListener('keydown', (e) => {
  const typing = /^(INPUT|SELECT|TEXTAREA)$/.test(document.activeElement?.tagName);
  if (e.key === '/' && !typing) { e.preventDefault(); F.q.focus(); F.q.select(); }
  else if (e.key === 'Escape') {
    if (!$('#panel').hidden) $('#panel').hidden = true;
    else if (document.activeElement === F.q) { F.q.value = ''; applyFilters(); }
  }
});

// keep the filter bar stuck right under the (wrapping) top bar
new ResizeObserver(([e]) => {
  document.documentElement.style.setProperty('--topbar-h', `${e.target.offsetHeight}px`);
}).observe($('.topbar'));

restoreFilters();
// bookmarkable searches: /?q=miku&status=downloaded&sort=views ; #settings opens the panel
for (const [k, v] of new URLSearchParams(location.search)) if (F[k]) F[k].value = v;
if (location.hash === '#settings') $('#panel').hidden = false;
poll();
