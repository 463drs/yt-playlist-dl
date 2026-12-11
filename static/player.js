'use strict';

// Player: downloaded tracks play from the local MP3; the rest stream via the YouTube IFrame API.
// Videos YouTube refuses to embed ("no embed") can only play once downloaded.
//
// Next track = your manual queue first, then auto picks from the current filter (or the whole playlist):
//   order   – follow the list as currently sorted
//   shuffle – random, no repeats until every track was played once (per cycle)
//   spread  – shuffle, but avoid the same channel twice in a row
//   fresh   – least recently played first (never-played tracks first, in random order)
//   random  – fully random: any track except the one playing, no memory of what was played
// Repeat: off | all (wrap / start a new shuffle cycle) | one.
// "Whole playlist" means tracks currently in the playlist (removed ones only play via an explicit filter).

window.Player = (() => {
  const AUTO_LEN = 10;
  const MODES = ['video', 'mini', 'audio'];
  const REPEAT_LABEL = { off: 'Repeat: off', all: 'Repeat: all', one: 'Repeat: one' };

  const saved = store.get('player', {});
  const prefs = {
    mode: MODES.includes(saved.mode) ? saved.mode : 'mini',
    order: saved.order || 'order',
    source: saved.source || 'view',
    repeat: saved.repeat || 'off',
    volume: saved.volume ?? 80,
  };
  let dockOpen = !!saved.dockOpen;

  let yt = null;               // YT.Player
  let ytReady = false;
  let pending = null;          // action to run once the player is ready
  let current = null;          // id of the loaded track
  let manual = store.get('queue', []).filter((x) => typeof x === 'string');
  let auto = [];               // upcoming auto picks (ids)
  const history = [];          // previously played ids, most recent last
  const cyclePlayed = new Set();
  let isPlaying = false;
  let counted = false;         // play already recorded for `current`
  let errorStreak = 0;
  let restored = false;
  let seeking = false;
  let src = 'yt';              // what plays `current`: 'file' (local MP3, preferred) or 'yt' (embed)

  const audio = new Audio();
  audio.preload = 'auto';
  audio.volume = prefs.volume / 100;

  // Loudness normalization for local MP3s: each track is gained to TARGET_LUFS from its measured loudness, so
  // one slider position sounds about as loud on every track. -14 LUFS is roughly where YouTube normalizes to,
  // so MP3s and streamed tracks match too. Boosting needs Web Audio (audio.volume stops at 1); a boost is
  // capped so the true peak stays under -1 dBTP, and at MAX_BOOST_DB for very quiet tracks.
  const TARGET_LUFS = -14;
  const MAX_BOOST_DB = 12;
  let actx = null;             // AudioContext, made on the first play (browsers need a user gesture)
  let gainNode = null;

  function trackGain(id) {
    const t = byId(id);
    if (t?.loudness == null) return 1;  // not measured yet
    let db = TARGET_LUFS - t.loudness;
    if (db > 0) db = Math.min(db, MAX_BOOST_DB, Math.max(0, -1 - (t.true_peak ?? 0)));
    return 10 ** (db / 20);
  }

  function applyVolume() {
    const g = src === 'file' && current ? trackGain(current) : 1;
    if (gainNode) gainNode.gain.value = g;
    // without Web Audio, normalization can only turn tracks down
    audio.volume = (prefs.volume / 100) * (gainNode ? 1 : Math.min(1, g));
  }

  function audioGraph() {
    if (actx) {
      if (actx.state === 'suspended') actx.resume().catch(() => {});
      return;
    }
    try {
      actx = new AudioContext();
      gainNode = actx.createGain();
      actx.createMediaElementSource(audio).connect(gainNode).connect(actx.destination);
    } catch (e) {
      console.warn('Web Audio unavailable, normalization will only attenuate', e);
      actx = gainNode = null;
    }
    applyVolume();
  }

  const byId = (id) => tracks.find((t) => t.id === id);
  const hasFile = (id) => !!byId(id)?.downloaded;
  const playableTrack = (t) => t && !t._gone && (!noEmbed.has(t.id) || t.downloaded);

  // one interface over both backends
  const eng = {
    ready: () => src === 'file' || ytReady,
    time: () => (src === 'file' ? audio.currentTime : ytReady ? yt.getCurrentTime() : 0) || 0,
    duration: () => (src === 'file' ? (Number.isFinite(audio.duration) ? audio.duration : 0)
      : ytReady ? yt.getDuration() : 0) || 0,
    seek(s) { if (src === 'file') audio.currentTime = s; else if (ytReady) yt.seekTo(s, true); },
    play() { if (src === 'file') playAudio(); else withPlayer(() => yt.playVideo()); },
    pause() { if (src === 'file') audio.pause(); else if (ytReady) yt.pauseVideo(); },
  };
  function playAudio() {
    audioGraph();
    audio.play().catch(() => {});
  }
  const pool = () => (prefs.source === 'view' ? view.filter(playableTrack)
    : tracks.filter((t) => playableTrack(t) && t.in_playlist));

  function savePrefs() { store.set('player', { ...prefs, dockOpen }); }
  function saveQueue() { store.set('queue', manual); }

  // ------------------------------------------------------------ next-track engine

  function shuffle(a) {
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
  }

  function candidates(exclude) {
    const p = pool();
    let c = p.filter((t) => !exclude.has(t.id) && !cyclePlayed.has(t.id));
    if (!c.length && prefs.repeat === 'all') {  // cycle finished: start a new one
      cyclePlayed.clear();
      if (current) cyclePlayed.add(current);
      c = p.filter((t) => !exclude.has(t.id));
    }
    if (prefs.order === 'fresh') {
      return c.map((t) => [t, (t.last_played || 0) + Math.random()]).sort((a, b) => a[1] - b[1]).map((x) => x[0]);
    }
    return shuffle(c);
  }

  // Top up `auto`. Order mode is deterministic, so it's rebuilt from the current track;
  // random modes keep already-shown picks (stable "up next") and only append.
  function refill(rebuild = false) {
    if (prefs.order === 'order') {
      const p = pool();
      const i = p.findIndex((t) => t.id === current);
      auto = [];
      for (let k = 1; auto.length < AUTO_LEN && k <= p.length; k++) {
        if (i + k >= p.length && prefs.repeat !== 'all') break;
        const id = p[(i + k) % p.length].id;
        if (id !== current) auto.push(id);
      }
      return;
    }
    if (prefs.order === 'random') {
      const p = pool();
      const inPool = new Set(p.map((t) => t.id));
      auto = rebuild ? [] : auto.filter((id) => inPool.has(id) && id !== current);
      // each pick only has to differ from the one right before it
      let prevId = auto[auto.length - 1] || current;
      while (auto.length < AUTO_LEN && p.some((t) => t.id !== prevId)) {
        const t = p[Math.floor(Math.random() * p.length)];
        if (t.id === prevId) continue;
        auto.push(t.id);
        prevId = t.id;
      }
      return;
    }
    const inPool = new Set(pool().map((t) => t.id));
    auto = rebuild ? [] : auto.filter((id) => inPool.has(id) && id !== current);
    if (auto.length >= AUTO_LEN) return;
    const c = candidates(new Set([...auto, current]));
    let prevCh = byId(auto[auto.length - 1] || current)?.channel;
    while (auto.length < AUTO_LEN && c.length) {
      let k = 0;
      if (prefs.order === 'spread') {
        k = c.findIndex((t) => t.channel !== prevCh);
        if (k < 0) k = 0;
      }
      const [t] = c.splice(k, 1);
      auto.push(t.id);
      prevCh = t.channel;
    }
  }

  // ------------------------------------------------------------ YouTube player

  function apiReady() {
    yt = new YT.Player('yt-player', {
      width: '100%',
      height: '100%',
      playerVars: { playsinline: 1, rel: 0, origin: location.origin },
      events: {
        onReady: () => {
          ytReady = true;
          yt.setVolume(prefs.volume);
          if (pending) { const p = pending; pending = null; p(); }
        },
        onStateChange: onState,
        onError: onError,
      },
    });
  }

  function withPlayer(fn) {
    if (ytReady) fn();
    else {
      pending = fn;
      if (!window.YT) flash('YouTube player is still loading (or blocked: no internet?)');
    }
  }

  function onState(e) {
    if (src !== 'yt') return;  // stale events from the embed after switching to the MP3
    if (e.data === YT.PlayerState.PLAYING) { isPlaying = true; errorStreak = 0; }
    else if (e.data === YT.PlayerState.PAUSED || e.data === YT.PlayerState.CUED) isPlaying = false;
    else if (e.data === YT.PlayerState.ENDED) {
      isPlaying = false;
      if (prefs.repeat === 'one') { yt.seekTo(0, true); yt.playVideo(); } else next();
    }
    renderControls();
  }

  function onError(e) {
    // 2 bad id, 5 html5 error, 100 removed/private, 101/150 (and 152/153) embedding not allowed
    if (src !== 'yt') return;
    const t = byId(current);
    if ([101, 150, 152, 153].includes(e.data) && current) {
      noEmbed.add(current);
      store.set('noembed', [...noEmbed]);
      render();
      if (hasFile(current)) {
        flash(`YouTube won't play "${t?.title || current}" here — playing your MP3`, 'note');
        playFile(current);
        return;
      }
    }
    flash(`Can't play "${t?.title || current}" here (YouTube error ${e.data}) — skipping`);
    if (++errorStreak >= 8) { errorStreak = 0; flash('Too many unplayable tracks in a row, stopped'); return; }
    next();
  }

  function load(id, { remember = true, start = 0, autoplay = true } = {}) {
    if (current && remember && current !== id) {
      history.push(current);
      if (history.length > 200) history.shift();
    }
    current = playingId = id;
    cyclePlayed.add(id);
    counted = false;
    if (manual.includes(id)) { manual = manual.filter((x) => x !== id); saveQueue(); }
    if (hasFile(id)) playFile(id, { start, autoplay });
    else playYt(id, { start, autoplay });
    refill();
    renderNowPlaying();
    renderQueue();
    savePosition();
  }

  function playYt(id, { start = 0, autoplay = true } = {}) {
    stopFile();
    src = 'yt';
    withPlayer(() => {
      const args = { videoId: id, startSeconds: start };
      if (autoplay) yt.loadVideoById(args); else yt.cueVideoById(args);
    });
    showArt();
  }

  function playFile(id, { start = 0, autoplay = true } = {}) {
    src = 'file';
    pending = null;  // drop a YouTube load still waiting for the API
    if (ytReady) yt.stopVideo();
    audio.src = `/api/audio/${encodeURIComponent(id)}`;
    applyVolume();
    if (start) audio.addEventListener('loadedmetadata', () => { audio.currentTime = start; }, { once: true });
    if (autoplay) playAudio();
    else { isPlaying = false; renderControls(); }
    showArt();
  }

  function stopFile() {
    if (!audio.getAttribute('src')) return;
    audio.pause();
    audio.removeAttribute('src');
    audio.load();
  }

  // in Video/Mini mode, show the cover where the video would be
  function showArt() {
    const art = $('#local-art');
    art.hidden = src !== 'file';
    if (src === 'file' && current) art.style.backgroundImage = `url("https://i.ytimg.com/vi/${current}/hqdefault.jpg")`;
  }

  audio.addEventListener('playing', () => {
    if (src !== 'file') return;
    isPlaying = true; errorStreak = 0; renderControls();
  });
  audio.addEventListener('pause', () => {
    if (src !== 'file') return;
    isPlaying = false; renderControls();
  });
  audio.addEventListener('ended', () => {
    if (src !== 'file') return;
    if (prefs.repeat === 'one') { audio.currentTime = 0; playAudio(); } else next();
  });
  audio.addEventListener('error', () => {
    if (src !== 'file' || !audio.getAttribute('src')) return;
    const title = byId(current)?.title || current;
    if (!noEmbed.has(current)) {  // file gone or broken: stream it instead
      flash(`Can't play the MP3 of "${title}" — streaming from YouTube`, 'note');
      playYt(current, { start: Math.floor(audio.currentTime || 0) });
      return;
    }
    flash(`Can't play the MP3 of "${title}" — skipping`);
    if (++errorStreak >= 8) { errorStreak = 0; flash('Too many unplayable tracks in a row, stopped'); return; }
    next();
  });

  // ------------------------------------------------------------ controls

  function next() {
    let id = manual.shift();
    if (id) saveQueue();
    else {
      if (!auto.length) refill();
      id = auto.shift();
    }
    if (!id) { flash('End of queue', 'note'); return; }
    load(id);
  }

  function prev() {
    if (eng.ready() && eng.time() > 3) { eng.seek(0); return; }
    const id = history.pop();
    if (!id) { eng.seek(0); return; }
    if (current) auto.unshift(current);  // so "next" comes back here
    load(id, { remember: false });
  }

  function toggle() {
    if (!current) { next(); return; }
    if (isPlaying) eng.pause(); else eng.play();
  }

  function playNow(id) { load(id); }

  function enqueue(id, playNext = false) {
    manual = manual.filter((x) => x !== id);
    if (playNext) manual.unshift(id); else manual.push(id);
    saveQueue();
    auto = auto.filter((x) => x !== id);
    renderQueue();
    const t = byId(id);
    flash(`${playNext ? 'Playing next' : 'Queued'}: ${t?.title || id}`, 'note');
    if (!current) next();
  }

  // ------------------------------------------------------------ rendering

  const bar = $('#pbar');

  function setMode(mode) {
    prefs.mode = mode;
    savePrefs();
    applyLayout();
  }

  function applyLayout() {
    const b = document.body.classList;
    for (const m of MODES) b.toggle(`pm-${m}`, prefs.mode === m);
    b.toggle('has-player', !!current);
    const dock = !!current && (prefs.mode === 'video' || dockOpen);
    b.toggle('dock-open', dock);
    $('#dock').hidden = !dock;
    bar.hidden = !current;
    for (const btn of bar.querySelectorAll('.seg button')) btn.classList.toggle('on', btn.dataset.mode === prefs.mode);
    $('#p-queue').hidden = prefs.mode === 'video';
    $('#p-queue').classList.toggle('on', dockOpen);
  }

  function renderNowPlaying() {
    const t = byId(current);
    if (!t) return;
    $('#np-thumb').src = `https://i.ytimg.com/vi/${t.id}/mqdefault.jpg`;
    $('#np-title').textContent = t.track || t.title;
    $('#np-title').title = t.title;
    $('#np-sub').textContent = t.artist || t.channel || '';
    document.querySelectorAll('.row-t.playing').forEach((el) => el.classList.remove('playing'));
    nodes.get(t.id)?.el.classList.add('playing');
    document.title = `▶ ${t.track || t.title}`;
    applyLayout();
  }

  function renderControls() {
    $('#p-play').textContent = isPlaying ? '⏸' : '▶';
    const r = $('#p-repeat');
    r.textContent = prefs.repeat === 'one' ? '🔂' : '🔁';
    r.title = REPEAT_LABEL[prefs.repeat];
    r.classList.toggle('on', prefs.repeat !== 'off');
    $('#p-order').value = prefs.order;
    $('#p-source').value = prefs.source;
    $('#p-vol').value = prefs.volume;
  }

  function qItem(id, kind) {
    const t = byId(id);
    if (!t) return '';
    const rm = kind === 'manual' ? '<button class="icon small" data-q="remove" title="Remove from queue" aria-label="Remove">✕</button>' : '';
    return `<li data-id="${esc(id)}" class="q-${kind}${id === current ? ' cur' : ''}">
      <img loading="lazy" alt="" src="https://i.ytimg.com/vi/${esc(id)}/default.jpg">
      <div class="q-meta"><div class="q-title">${esc(t.track || t.title)}</div>
      <div class="q-sub">${esc(t.artist || t.channel || '')}${t.duration ? ' · ' + fmtDur(t.duration) : ''}</div></div>${rm}</li>`;
  }

  function renderQueue() {
    const orderName = $('#p-order').selectedOptions[0]?.textContent || '';
    const parts = manual.map((id) => qItem(id, 'manual'));
    if (auto.length) parts.push(`<li class="q-sep">Auto · ${esc(orderName.toLowerCase())}</li>`, ...auto.map((id) => qItem(id, 'auto')));
    if (!parts.length) parts.push('<li class="q-sep">Nothing queued</li>');
    $('#queue').innerHTML = parts.join('');
    $('#history').innerHTML = history.slice(-30).reverse().map((id) => qItem(id, 'hist')).join('') ||
      '<li class="q-sep">Nothing yet</li>';
    $('#q-clear').hidden = !manual.length;
  }

  // ------------------------------------------------------------ ticking: seek bar, play counting, resume

  function tick() {
    if (!eng.ready() || !current) return;
    const cur = eng.time();
    const dur = eng.duration() || byId(current)?.duration || 0;
    if (!seeking) {
      $('#p-time').textContent = fmtDur(Math.floor(cur));
      $('#p-seek').value = dur ? Math.round((cur / dur) * 1000) : 0;
    }
    $('#p-dur').textContent = fmtDur(Math.floor(dur));
    if (!counted && isPlaying && dur && cur >= Math.min(30, dur / 2)) {
      counted = true;
      const id = current;
      api(`/api/played/${id}`, {}).then((r) => {
        const t = byId(id);
        if (t) { t.play_count = (t.play_count || 0) + 1; t.last_played = r.last_played; render(); }
      }).catch(() => {});
    }
  }

  function savePosition() {
    if (!current) return;
    const at = eng.ready() ? Math.floor(eng.time()) : 0;
    store.set('position', { id: current, at });
  }

  // ------------------------------------------------------------ wiring

  $('#p-play').onclick = toggle;
  $('#p-next').onclick = next;
  $('#p-prev').onclick = prev;
  $('#p-seek').addEventListener('input', () => {
    seeking = true;
    const dur = eng.duration();
    $('#p-time').textContent = fmtDur(Math.floor(($('#p-seek').value / 1000) * dur));
  });
  $('#p-seek').addEventListener('change', () => {
    seeking = false;
    eng.seek(($('#p-seek').value / 1000) * eng.duration());
  });
  $('#p-vol').addEventListener('input', () => {
    prefs.volume = Number($('#p-vol').value);
    applyVolume();
    if (ytReady) { yt.setVolume(prefs.volume); if (yt.isMuted()) yt.unMute(); }
    savePrefs();
  });
  $('#p-order').onchange = () => { prefs.order = $('#p-order').value; savePrefs(); refill(true); renderQueue(); };
  $('#p-source').onchange = () => { prefs.source = $('#p-source').value; savePrefs(); refill(true); renderQueue(); };
  $('#p-repeat').onclick = () => {
    prefs.repeat = { off: 'all', all: 'one', one: 'off' }[prefs.repeat];
    savePrefs(); refill(); renderControls(); renderQueue();
  };
  bar.querySelector('.seg').addEventListener('click', (e) => {
    const m = e.target.closest('[data-mode]')?.dataset.mode;
    if (m) setMode(m);
  });
  $('#p-queue').onclick = () => { dockOpen = !dockOpen; savePrefs(); applyLayout(); };
  $('#q-clear').onclick = () => { manual = []; saveQueue(); refill(); renderQueue(); };
  $('.np').onclick = () => nodes.get(current)?.el.scrollIntoView({ block: 'center', behavior: 'smooth' });
  $('.np').title = 'Show in list';

  $('#dock').addEventListener('click', (e) => {
    const li = e.target.closest('li[data-id]');
    if (!li) return;
    const id = li.dataset.id;
    if (e.target.closest('[data-q="remove"]')) {
      manual = manual.filter((x) => x !== id);
      saveQueue();
      refill();
      renderQueue();
    } else load(id);
  });

  document.addEventListener('keydown', (e) => {
    if (e.ctrlKey || e.altKey || e.metaKey) return;
    if (/^(INPUT|SELECT|TEXTAREA)$/.test(document.activeElement?.tagName)) return;
    const k = e.key.toLowerCase();
    if (k === 'k') toggle();
    else if (k === 'n') next();
    else if (k === 'p') prev();
    else return;
    e.preventDefault();
  });

  // keep layout offsets in sync with the (wrapping) bottom bar
  new ResizeObserver(([e]) => {
    document.documentElement.style.setProperty('--pbar-h', `${e.target.offsetHeight}px`);
  }).observe(bar);

  setInterval(tick, 500);
  setInterval(savePosition, 5000);
  addEventListener('pagehide', savePosition);

  window.onYouTubeIframeAPIReady = apiReady;
  if (window.YT?.Player) apiReady();

  renderControls();
  applyLayout();

  return {
    playNow,
    enqueue,
    // called by app.js after every filter/sort change and track reload
    onViewChanged() {
      if (!restored && tracks.length) {
        restored = true;
        manual = manual.filter((id) => byId(id));
        const pos = store.get('position', null);
        if (pos && byId(pos.id)) load(pos.id, { remember: false, start: pos.at, autoplay: false });
      }
      if (current) { refill(); renderQueue(); nodes.get(current)?.el.classList.add('playing'); applyVolume(); }
    },
  };
})();
