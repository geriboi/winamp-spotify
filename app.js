/* ==========================================================================
   Winamp-style Spotify player — UI + playback logic.
   ========================================================================== */
(() => {
  'use strict';
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

  // ------------------------------------------------------------------ state
  const DEMO_TRACKS = [
    ['Neon Arcade', 'Midnight Highway', 214], ['The Lo-Fi Owls', 'Rainy Tuesday', 187],
    ['Pixel Harbor', 'Cassette Summer', 241], ['Velvet Static', 'Echoes in Chrome', 230],
    ['Orbit Club', 'Llama Groove', 196], ['Glasswave', 'Please Wait', 255], ['Synth Collective', 'Persona', 296],
  ].map(([artist, title, s], i) => ({ uri: 'demo:' + i, artist, title, album: 'Demo', duration: s * 1000 }));

  const store = {
    get(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch { return d; } },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* ignore */ } },
  };

  const S = Object.assign({
    volume: 70, balance: 0, shuffle: false, repeat: false,
    eq: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0], preamp: 0, eqOn: true, eqAuto: false,
    showEq: true, showPl: true, scale: 0, timeRemaining: false, visMode: 0, cur: -1, tallPl: false,
  }, store.get('wa.settings', {}));
  let tracks = store.get('wa.playlist', null) || DEMO_TRACKS.slice();
  let selected = new Set();
  let order = [];
  let status = 'stopped'; // playing | paused | stopped
  let posMs = 0, durMs = 0, posStamp = 0; // position at posStamp (performance.now)
  let engine = null;
  let seekDrag = null; // ms while dragging seek bar

  const saveSettings = () => store.set('wa.settings', S);
  const savePlaylist = () => store.set('wa.playlist', tracks);

  const fmt = (ms, pad = false) => {
    const s = Math.max(0, Math.floor(ms / 1000));
    const m = Math.floor(s / 60);
    return (pad ? String(m).padStart(2, '0') : m) + ':' + String(s % 60).padStart(2, '0');
  };
  const curPos = () => (status === 'playing' ? Math.min(durMs || Infinity, posMs + (performance.now() - posStamp)) : posMs);
  const setPos = (ms) => { posMs = ms; posStamp = performance.now(); };

  // ------------------------------------------------------------------ toast
  let toastT;
  function toast(msg, ms = 3500) {
    const t = $('#toast'); t.textContent = msg; t.hidden = false;
    clearTimeout(toastT); toastT = setTimeout(() => { t.hidden = true; }, ms);
  }

  // ------------------------------------------------------------------ engines
  /** Silent simulated playback so the UI works without Spotify. */
  const DemoEngine = {
    name: 'demo',
    async play(i) { durMs = tracks[i].duration || 180000; setPos(0); status = 'playing'; },
    async pause() { setPos(curPos()); status = 'paused'; },
    async resume() { setPos(posMs); status = 'playing'; },
    async stop() { status = 'stopped'; setPos(0); },
    async seek(ms) { setPos(ms); },
    async setVolume() {},
    tick() { if (status === 'playing' && durMs && curPos() >= durMs) onEnded(); },
  };

  function makeSpotifyEngine(player, deviceId) {
    let last = null; // last state snapshot
    let ending = false;
    const eng = {
      name: 'spotify', player, deviceId,
      async play(i) {
        const pos = order.indexOf(i);
        const seq = (pos >= 0 ? order.slice(pos) : [i]).slice(0, 100)
          .map((k) => tracks[k].uri).filter((u) => u.startsWith('spotify:'));
        if (!seq.length) { toast('Ez egy demó dal, Spotify módban nem játszható le.'); return; }
        S.cur = i; durMs = tracks[i].duration; setPos(0); status = 'playing';
        await Spotify.api(`/me/player/play?device_id=${deviceId}`, { method: 'PUT', body: JSON.stringify({ uris: seq }) });
      },
      async pause() { await player.pause(); },
      async resume() { await player.resume(); },
      async stop() { status = 'stopped'; await player.pause(); await player.seek(0); setPos(0); },
      async seek(ms) { setPos(ms); await player.seek(Math.round(ms)); },
      async setVolume(v) { await player.setVolume(v); },
      tick() {},
      onState(st) {
        if (!st) return;
        const ct = st.track_window.current_track;
        const uris = [ct.uri, ct.linked_from && ct.linked_from.uri].filter(Boolean);
        const wasPlaying = last && !last.paused;
        const nearEnd = last && last.duration - (last.position + (performance.now() - last.at)) < 3000;
        if (st.paused && st.position === 0 && wasPlaying && nearEnd && !ending) {
          // Spotify reached the end of the queue we gave it — continue ourselves.
          ending = true; last = null;
          onEnded().finally(() => { ending = false; });
          return;
        }
        last = { paused: st.paused, position: st.position, duration: st.duration, at: performance.now() };
        // map the playing track back to our playlist
        if (S.cur < 0 || !tracks[S.cur] || !uris.includes(tracks[S.cur].uri)) {
          const pos = order.indexOf(S.cur);
          const seq = order.slice(Math.max(0, pos)).concat(order.slice(0, Math.max(0, pos)));
          const hit = seq.find((k) => uris.includes(tracks[k].uri));
          if (hit != null) S.cur = hit;
        }
        durMs = st.duration; setPos(st.position);
        if (status !== 'stopped' || !st.paused) status = st.paused ? 'paused' : 'playing';
        renderPlaylist(); saveSettings();
      },
    };
    return eng;
  }

  async function run(fn) {
    try { await fn(); } catch (e) { console.error(e); toast(e.message || String(e), 6000); }
  }

  // ------------------------------------------------------------------ order / transport
  function rebuildOrder(keepCurFirst = true) {
    order = tracks.map((_, i) => i);
    if (S.shuffle) {
      for (let i = order.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [order[i], order[j]] = [order[j], order[i]]; }
      if (keepCurFirst && S.cur >= 0) { order.splice(order.indexOf(S.cur), 1); order.unshift(S.cur); }
    }
  }

  async function playIndex(i) {
    if (!tracks.length) return openAddMenu();
    i = clamp(i, 0, tracks.length - 1);
    S.cur = i;
    if (engine.name === 'demo' && !tracks[i].uri.startsWith('demo:') && !playIndex.warned) {
      playIndex.warned = true; toast('Demó mód: a valódi lejátszáshoz csatlakoztasd a Spotify-t (⚡ logó).', 5000);
    }
    await run(() => engine.play(i));
    saveSettings(); renderPlaylist(); scrollToCur();
  }
  async function play() {
    if (status === 'paused') { status = 'playing'; return run(() => engine.resume()); }
    if (status === 'playing') return run(() => engine.seek(0));
    const sel = [...selected][0];
    return playIndex(sel != null ? sel : (S.cur >= 0 ? S.cur : (order[0] || 0)));
  }
  async function pause() {
    if (status === 'playing') { status = 'paused'; setPos(curPos()); return run(() => engine.pause()); }
    if (status === 'paused') { status = 'playing'; return run(() => engine.resume()); }
  }
  async function stop() { await run(() => engine.stop()); status = 'stopped'; setPos(0); }
  function step(dir) {
    if (!tracks.length) return null;
    let p = order.indexOf(S.cur) + dir;
    if (p >= order.length) { if (!S.repeat) return null; p = 0; }
    if (p < 0) p = S.repeat ? order.length - 1 : 0;
    return order[p];
  }
  async function next() { const n = step(1); if (n != null) return playIndex(n); if (S.shuffle) { rebuildOrder(false); return playIndex(order[0]); } }
  async function prev() { const n = step(-1); if (n != null) return playIndex(n); }
  async function onEnded() {
    const n = step(1);
    if (n == null) { status = 'stopped'; setPos(0); if (engine.name === 'spotify') await run(() => engine.stop()); return; }
    return playIndex(n);
  }
  async function seekTo(ms) { if (status === 'stopped') return; await run(() => engine.seek(clamp(ms, 0, durMs))); }

  // ------------------------------------------------------------------ time display (7-segment)
  const timeCtx = $('#timeCanvas').getContext('2d');
  const SEG = { a: [1, 0, 7, 2], b: [7, 1, 2, 5], c: [7, 7, 2, 5], d: [1, 11, 7, 2], e: [0, 7, 2, 5], f: [0, 1, 2, 5], g: [1, 6, 7, 1] };
  const DIG = ['abcdef', 'bc', 'abged', 'abgcd', 'fgbc', 'afgcd', 'afgedc', 'abc', 'abcdefg', 'abcdfg'];
  function drawDigit(ctx, x, d, color) {
    ctx.fillStyle = color;
    for (const s of DIG[d]) { const [sx, sy, w, h] = SEG[s]; ctx.fillRect(x + sx, sy, w, h); }
  }
  function drawTime(now) {
    const ctx = timeCtx; ctx.clearRect(0, 0, 63, 13);
    if (status === 'stopped' && seekDrag == null) return;
    if (status === 'paused' && Math.floor(now / 500) % 2) return; // blink like the original
    let ms = seekDrag != null ? seekDrag : curPos();
    const neg = S.timeRemaining && durMs;
    if (neg) ms = durMs - ms;
    const s = Math.floor(Math.max(0, ms) / 1000), m = Math.min(99, Math.floor(s / 60)), ss = s % 60;
    const col = '#00e800';
    if (neg) { ctx.fillStyle = col; ctx.fillRect(1, 6, 6, 1); }
    drawDigit(ctx, 9, Math.floor(m / 10), col); drawDigit(ctx, 21, m % 10, col);
    ctx.fillStyle = col; ctx.fillRect(33, 3, 2, 2); ctx.fillRect(33, 8, 2, 2);
    drawDigit(ctx, 39, Math.floor(ss / 10), col); drawDigit(ctx, 51, ss % 10, col);
  }
  $('#timeCanvas').addEventListener('click', () => { S.timeRemaining = !S.timeRemaining; saveSettings(); });

  // ------------------------------------------------------------------ visualizer
  // Spotify does not expose the audio signal, so the analyser is a lively
  // simulation driven by the playback clock.
  const visCtx = $('#visCanvas').getContext('2d');
  const BARS = 19;
  const bars = new Float32Array(BARS), peaks = new Float32Array(BARS), peakHold = new Float32Array(BARS);
  const rowColor = Array.from({ length: 16 }, (_, y) => `hsl(${Math.round((y / 15) * 115)} 95% ${y < 3 ? 48 : 45}%)`);
  function noise(i, t) {
    return 0.5 + 0.25 * Math.sin(t * 0.0031 * (1 + i * 0.37) + i * 1.7) + 0.25 * Math.sin(t * 0.0077 * (1 + (i % 5) * 0.21) + i * i);
  }
  function drawVis(now) {
    const ctx = visCtx; ctx.clearRect(0, 0, 76, 16);
    const playing = status === 'playing';
    const t = curPos();
    if (S.visMode === 2) return;
    if (S.visMode === 1) { // oscilloscope
      ctx.fillStyle = '#d8d8d8';
      let prevY = 8;
      for (let x = 0; x < 76; x++) {
        const y = playing ? Math.round(8 + 6.5 * Math.sin(x * 0.35 + now * 0.02) * noise(x % 7, now) * Math.sin(x * 0.09 + now * 0.003)) : 8;
        const a = Math.min(prevY, y), b = Math.max(prevY, y);
        ctx.fillStyle = rowColor[clamp(y, 0, 15)]; ctx.fillRect(x, a, 1, b - a + 1); prevY = y;
      }
      return;
    }
    const bpm = 96 + ((S.cur * 37) % 40);
    const beatPhase = ((t / 60000) * bpm) % 1;
    const kick = Math.pow(1 - beatPhase, 3);
    for (let i = 0; i < BARS; i++) {
      let target = 0;
      if (playing) {
        const tilt = 1 - i / (BARS * 1.25);
        const k = i < 5 ? kick * 0.55 : kick * 0.18;
        target = clamp((0.25 + 0.55 * noise(i, t) * tilt + k + (Math.random() - 0.5) * 0.12), 0, 1) * 16;
      }
      bars[i] = target > bars[i] ? target : Math.max(0, bars[i] - 0.9);
      if (bars[i] >= peaks[i]) { peaks[i] = bars[i]; peakHold[i] = 10; }
      else if (peakHold[i] > 0) peakHold[i]--;
      else peaks[i] = Math.max(0, peaks[i] - 0.35);
      const h = Math.round(bars[i]), x = i * 4;
      for (let y = 16 - h; y < 16; y++) { ctx.fillStyle = rowColor[y]; ctx.fillRect(x, y, 3, 1); }
      const py = Math.round(16 - peaks[i]);
      if (peaks[i] > 0.5 && py < 16) { ctx.fillStyle = '#c8c8d8'; ctx.fillRect(x, Math.max(0, py - 1), 3, 1); }
    }
  }
  function cycleVis() { S.visMode = (S.visMode + 1) % 3; saveSettings(); }
  $('#visCanvas').addEventListener('click', cycleVis);

  // ------------------------------------------------------------------ marquee
  const mq = $('#marqueeText');
  let mqText = '', mqX = 0, mqLast = 0, mqW = 0;
  function titleText() {
    const t = tracks[S.cur];
    if (!t) return engine && engine.name === 'spotify' ? 'WINAMP 2.95 - SPOTIFY EDITION  ***  Add a playlist with the ADD button' : 'WINAMP 2.95  ***  Demo mode - click the lightning logo to connect Spotify';
    return `${S.cur + 1}. ${t.artist} - ${t.title} (${fmt(t.duration)})`;
  }
  function drawMarquee(now) {
    const text = titleText();
    if (text !== mqText) {
      mqText = text; mqX = 0;
      mq.textContent = text;
      mqW = mq.offsetWidth;
      if (mqW > 152) { mq.textContent = text + '  ***  ' + text + '  ***  '; mqW = mq.offsetWidth / 2; }
      else mqW = 0;
    }
    if (mqW && now - mqLast > 55) { mqLast = now; mqX = (mqX + 1) % mqW; mq.style.transform = `translateX(${-mqX}px)`; }
    if (!mqW) mq.style.transform = '';
  }

  // ------------------------------------------------------------------ sliders
  function dragSlider(el, onMove, onEnd) {
    el.addEventListener('pointerdown', (e) => {
      e.preventDefault(); el.setPointerCapture(e.pointerId);
      const thumb = el.querySelector('.thumb');
      const r = el.getBoundingClientRect();
      const tw = thumb.getBoundingClientRect().width;
      const frac = (ev) => clamp((ev.clientX - r.left - tw / 2) / (r.width - tw), 0, 1);
      onMove(frac(e));
      const mv = (ev) => onMove(frac(ev));
      const up = (ev) => { el.removeEventListener('pointermove', mv); el.removeEventListener('pointerup', up); el.removeEventListener('pointercancel', up); onEnd && onEnd(frac(ev)); };
      el.addEventListener('pointermove', mv); el.addEventListener('pointerup', up); el.addEventListener('pointercancel', up);
    });
  }
  const placeThumb = (el, f) => { const th = el.querySelector('.thumb'); th.style.left = (f * (el.clientWidth - th.offsetWidth)) + 'px'; };

  function renderVolume() {
    const v = $('#volume'); placeThumb(v, S.volume / 100);
    v.style.background = `hsl(${120 - S.volume * 1.2} 72% ${26 + S.volume * 0.06}%)`;
    const b = $('#balance'); placeThumb(b, (S.balance + 100) / 200);
    b.style.background = `hsl(${120 - Math.abs(S.balance) * 1.2} 72% 28%)`;
  }
  let volToast;
  dragSlider($('#volume'), (f) => {
    S.volume = Math.round(f * 100); renderVolume();
    showInfo(`Volume: ${S.volume}%`);
    clearTimeout(volToast); volToast = setTimeout(() => run(() => engine.setVolume(S.volume / 100)), 60);
  }, () => { saveSettings(); clearInfo(); });
  dragSlider($('#balance'), (f) => {
    let b = Math.round(f * 200 - 100); if (Math.abs(b) < 12) b = 0; S.balance = b; renderVolume();
    showInfo(b === 0 ? 'Balance: Center' : `Balance: ${Math.abs(b)}% ${b < 0 ? 'Left' : 'Right'}`);
  }, () => { saveSettings(); clearInfo(); });
  dragSlider($('#seek'), (f) => {
    if (status === 'stopped' || !durMs) return;
    seekDrag = f * durMs; showInfo(`Seek to: ${fmt(seekDrag)}/${fmt(durMs)} (${Math.round(f * 100)}%)`);
  }, (f) => {
    if (seekDrag != null) { seekTo(f * durMs); }
    seekDrag = null; clearInfo();
  });
  // temporary message in the marquee (like Winamp does while dragging)
  let infoText = null;
  function showInfo(t) { infoText = t; mq.textContent = t; mq.style.transform = ''; mqText = '\u0000'; }
  function clearInfo() { infoText = null; mqText = ''; }

  function renderSeek(now) {
    const sk = $('#seek');
    const active = status !== 'stopped' && durMs > 0;
    sk.classList.toggle('disabled', !active);
    if (active) placeThumb(sk, clamp((seekDrag != null ? seekDrag : curPos()) / durMs, 0, 1));
  }

  // ------------------------------------------------------------------ equalizer (visual)
  const BANDS = ['70', '180', '320', '600', '1K', '3K', '6K', '12K', '14K', '16K'];
  const PRESETS = {
    Flat: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
    Classical: [0, 0, 0, 0, 0, 0, -4, -4, -4, -6],
    Club: [0, 0, 5, 3, 3, 3, 2, 0, 0, 0],
    Dance: [6, 4, 1, 0, 0, -3, -4, -4, 0, 0],
    'Full Bass': [6, 6, 6, 4, 1, -2, -5, -6, -7, -7],
    'Full Treble': [-6, -6, -6, -2, 2, 7, 10, 10, 10, 11],
    'Headphones': [3, 7, 3, -2, -1, 1, 3, 6, 8, 9],
    Live: [-3, 0, 2, 3, 3, 3, 2, 1, 1, 1],
    Party: [4, 4, 0, 0, 0, 0, 0, 0, 4, 4],
    Pop: [-1, 3, 4, 5, 3, 0, -1, -1, -1, -1],
    Reggae: [0, 0, 0, -3, 0, 4, 4, 0, 0, 0],
    Rock: [5, 3, -3, -5, -2, 2, 5, 7, 7, 7],
    Techno: [5, 3, 0, -3, -3, 0, 5, 6, 6, 5],
  };
  const sliderWrap = $('#eqSliders');
  const makeBand = (x, label, get, set) => {
    const band = document.createElement('div');
    band.className = 'eq-band'; band.style.left = x + 'px';
    band.innerHTML = `<div class="track"><div class="thumb"></div></div><label>${label}</label>`;
    sliderWrap.appendChild(band);
    const track = band.querySelector('.track');
    const paint = () => {
      const v = get(); const th = track.querySelector('.thumb');
      th.style.top = ((1 - (v + 12) / 24) * (track.clientHeight - th.offsetHeight)) + 'px';
      track.style.background = `hsl(${120 - ((v + 12) / 24) * 120} 75% 30%)`;
    };
    track.addEventListener('pointerdown', (e) => {
      e.preventDefault(); track.setPointerCapture(e.pointerId);
      const r = track.getBoundingClientRect();
      const th = track.querySelector('.thumb').getBoundingClientRect().height;
      const mv = (ev) => {
        let v = Math.round((1 - clamp((ev.clientY - r.top - th / 2) / (r.height - th), 0, 1)) * 24 - 12);
        if (Math.abs(v) <= 1) v = 0; set(v); paint(); drawEqGraph();
        showInfo(`EQ: ${label} ${v > 0 ? '+' : ''}${v}.0 dB`);
      };
      mv(e);
      const up = () => { track.removeEventListener('pointermove', mv); track.removeEventListener('pointerup', up); saveSettings(); clearInfo(); eqHint(); };
      track.addEventListener('pointermove', mv); track.addEventListener('pointerup', up);
    });
    return paint;
  };
  const painters = [makeBand(21, 'PREAMP', () => S.preamp, (v) => { S.preamp = v; })]
    .concat(BANDS.map((b, i) => makeBand(78 + i * 18, b, () => S.eq[i], (v) => { S.eq[i] = v; })));
  const paintEq = () => { painters.forEach((p) => p()); drawEqGraph(); };
  function drawEqGraph() {
    const c = $('#eqGraph').getContext('2d'); c.clearRect(0, 0, 113, 19);
    const yOf = (v) => 9 - (v / 12) * 8;
    c.fillStyle = '#4a4a5a'; c.fillRect(0, Math.round(yOf(S.preamp)), 113, 1);
    const pts = S.eq.map((v, i) => [2 + i * 12, yOf(v)]);
    let prev = null;
    for (let x = 2; x <= 110; x++) { // Catmull-Rom through band points
      const seg = clamp(Math.floor((x - 2) / 12), 0, 8), t = ((x - 2) - seg * 12) / 12;
      const p0 = pts[Math.max(0, seg - 1)][1], p1 = pts[seg][1], p2 = pts[seg + 1][1], p3 = pts[Math.min(9, seg + 2)][1];
      const y = Math.round(clamp(0.5 * ((2 * p1) + (-p0 + p2) * t + (2 * p0 - 5 * p1 + 4 * p2 - p3) * t * t + (-p0 + 3 * p1 - 3 * p2 + p3) * t * t * t), 0, 18));
      const a = prev == null ? y : Math.min(prev, y), b = prev == null ? y : Math.max(prev, y);
      for (let yy = a; yy <= b; yy++) { c.fillStyle = `hsl(${Math.round((yy / 18) * 120)} 90% 50%)`; c.fillRect(x, yy, 1, 1); }
      prev = y;
    }
  }
  let eqHinted = false;
  function eqHint() { if (!eqHinted) { eqHinted = true; toast('Megjegyzés: a Spotify nem enged hangszínszabályzást, az EQ csak kinézet.', 5000); } }
  $('#eqOn').addEventListener('click', () => { S.eqOn = !S.eqOn; renderToggles(); saveSettings(); });
  $('#eqAuto').addEventListener('click', () => { S.eqAuto = !S.eqAuto; renderToggles(); saveSettings(); });
  $('#eqPresets').addEventListener('click', (e) => showMenu(e.currentTarget, [
    ...Object.keys(PRESETS).map((name) => ({ label: name, fn: () => { S.eq = PRESETS[name].slice(); S.preamp = 0; paintEq(); saveSettings(); } })),
  ]));

  // ------------------------------------------------------------------ toggles / windows
  function renderToggles() {
    $('#eqToggle').classList.toggle('on', S.showEq);
    $('#plToggle').classList.toggle('on', S.showPl);
    $('#eqOn').classList.toggle('on', S.eqOn);
    $('#eqAuto').classList.toggle('on', S.eqAuto);
    $('#shuffleBtn').classList.toggle('on', S.shuffle);
    $('#repeatBtn').classList.toggle('on', S.repeat);
    $('#eqWin').hidden = !S.showEq;
    $('#plWin').hidden = !S.showPl;
    $('#plWin').classList.toggle('tall', !!S.tallPl);
  }
  $('#eqToggle').addEventListener('click', () => { S.showEq = !S.showEq; renderToggles(); saveSettings(); });
  $('#plToggle').addEventListener('click', () => { S.showPl = !S.showPl; renderToggles(); saveSettings(); renderPlaylist(); });
  const toggleShuffle = () => { S.shuffle = !S.shuffle; rebuildOrder(); renderToggles(); saveSettings(); showInfoBrief(S.shuffle ? 'Shuffle: ON' : 'Shuffle: OFF'); };
  const toggleRepeat = () => { S.repeat = !S.repeat; renderToggles(); saveSettings(); showInfoBrief(S.repeat ? 'Repeat: ON' : 'Repeat: OFF'); };
  $('#shuffleBtn').addEventListener('click', toggleShuffle);
  $('#repeatBtn').addEventListener('click', toggleRepeat);
  let briefT;
  function showInfoBrief(t) { showInfo(t); clearTimeout(briefT); briefT = setTimeout(clearInfo, 1200); }

  function applyScale() {
    let s = S.scale;
    if (!s) {
      const fit = (window.innerWidth - 24) / 275;
      s = fit >= 2 ? Math.min(3, Math.floor(fit)) : Math.max(1, Math.floor(fit * 10) / 10);
      if (s >= 2 && window.innerHeight < 470 * 2 && fit < 3) s = 2;
    }
    document.documentElement.style.setProperty('--scale', s);
  }
  function cycleScale() {
    const cur = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--scale')) || 1;
    S.scale = cur < 1.5 ? 2 : cur < 2.5 ? 3 : 1; applyScale(); saveSettings(); renderAllStatic();
  }
  window.addEventListener('resize', () => { if (!S.scale) applyScale(); });

  // ------------------------------------------------------------------ playlist
  const list = $('#plList');
  let lastClicked = -1;
  function lineHeight() { return 12; }
  function renderPlaylist() {
    if (!S.showPl) return;
    if (!tracks.length) {
      list.innerHTML = '<div class="pl-empty">A lista üres.<br>Nyomd meg az ADD gombot, és adj hozzá egy Spotify lejátszólistát, albumot vagy dalt.</div>';
    } else {
      const frag = document.createDocumentFragment();
      tracks.forEach((t, i) => {
        const li = document.createElement('li');
        li.dataset.i = i;
        if (selected.has(i)) li.classList.add('sel');
        if (i === S.cur) li.classList.add('cur');
        li.innerHTML = `<span class="t"></span><span class="d">${fmt(t.duration)}</span>`;
        li.firstChild.textContent = `${i + 1}. ${t.artist ? t.artist + ' - ' : ''}${t.title}`;
        frag.appendChild(li);
      });
      list.replaceChildren(frag);
    }
    const total = tracks.reduce((a, t) => a + (t.duration || 0), 0);
    const sel = [...selected].reduce((a, i) => a + ((tracks[i] && tracks[i].duration) || 0), 0);
    $('#plTotal').textContent = `${fmt(sel)}/${fmt(total)}`;
    renderScroll();
  }
  function renderScroll() {
    const sc = $('#plScroll'), th = sc.querySelector('.thumb');
    const max = list.scrollHeight - list.clientHeight;
    th.style.display = max > 0 ? '' : 'none';
    if (max > 0) th.style.top = ((list.scrollTop / max) * (sc.clientHeight - th.offsetHeight)) + 'px';
  }
  function scrollToCur() {
    const li = list.querySelector('li.cur'); if (!li) return;
    if (li.offsetTop < list.scrollTop || li.offsetTop + li.offsetHeight > list.scrollTop + list.clientHeight) {
      list.scrollTop = li.offsetTop - list.clientHeight / 2; renderScroll();
    }
  }
  list.addEventListener('wheel', (e) => { e.preventDefault(); list.scrollTop += Math.sign(e.deltaY) * lineHeight() * 3; renderScroll(); }, { passive: false });
  // scrollbar drag
  (() => {
    const sc = $('#plScroll');
    sc.addEventListener('pointerdown', (e) => {
      e.preventDefault(); sc.setPointerCapture(e.pointerId);
      const r = sc.getBoundingClientRect();
      const th = sc.querySelector('.thumb').getBoundingClientRect().height;
      const mv = (ev) => { const f = clamp((ev.clientY - r.top - th / 2) / (r.height - th), 0, 1); list.scrollTop = f * (list.scrollHeight - list.clientHeight); renderScroll(); };
      mv(e);
      const up = () => { sc.removeEventListener('pointermove', mv); sc.removeEventListener('pointerup', up); };
      sc.addEventListener('pointermove', mv); sc.addEventListener('pointerup', up);
    });
  })();

  // selection + drag reorder
  let dragFrom = null, dragMoved = false, lastTap = { i: -1, t: 0 };
  list.addEventListener('pointerdown', (e) => {
    const li = e.target.closest('li'); if (!li) return;
    const i = +li.dataset.i;
    const now = performance.now();
    if (!e.shiftKey && !e.ctrlKey && !e.metaKey && lastTap.i === i && now - lastTap.t < 400) {
      lastTap = { i: -1, t: 0 }; dragFrom = null; playIndex(i); return;
    }
    lastTap = { i, t: now };
    if (e.shiftKey && lastClicked >= 0) {
      selected = new Set(); const [a, b] = [Math.min(lastClicked, i), Math.max(lastClicked, i)];
      for (let k = a; k <= b; k++) selected.add(k);
    } else if (e.ctrlKey || e.metaKey) {
      selected.has(i) ? selected.delete(i) : selected.add(i); lastClicked = i;
    } else {
      if (!selected.has(i)) selected = new Set([i]);
      lastClicked = i; dragFrom = i; dragMoved = false;
    }
    renderPlaylist(); list.focus();
  });
  list.addEventListener('pointermove', (e) => {
    if (dragFrom == null || !(e.buttons & 1)) return;
    const li = document.elementFromPoint(e.clientX, e.clientY);
    const target = li && li.closest && li.closest('#plList li');
    if (!target) return;
    const to = +target.dataset.i;
    if (to !== dragFrom && selected.size === 1) {
      const [t] = tracks.splice(dragFrom, 1); tracks.splice(to, 0, t);
      const remap = (k) => (k === dragFrom ? to : (dragFrom < to && k > dragFrom && k <= to ? k - 1 : (dragFrom > to && k >= to && k < dragFrom ? k + 1 : k)));
      S.cur = S.cur >= 0 ? remap(S.cur) : S.cur;
      selected = new Set([to]); lastClicked = to; dragFrom = to; dragMoved = true;
      rebuildOrder(); renderPlaylist();
    }
  });
  window.addEventListener('pointerup', () => { if (dragMoved) { savePlaylist(); saveSettings(); } dragFrom = null; dragMoved = false; });

  function removeIndices(idx) {
    const del = new Set(idx);
    if (!del.size) return;
    const curUri = tracks[S.cur] && tracks[S.cur].uri;
    const removedCur = del.has(S.cur);
    let newCur = -1;
    tracks = tracks.filter((t, i) => { if (!del.has(i)) { if (i === S.cur) newCur = -2; return true; } return false; });
    S.cur = removedCur ? -1 : (curUri ? tracks.findIndex((t) => t.uri === curUri) : -1);
    if (newCur === -1 && removedCur && status !== 'stopped') { /* keep playing, just no highlight */ }
    selected = new Set(); rebuildOrder(); savePlaylist(); saveSettings(); renderPlaylist();
  }
  function addTracks(newTracks, name) {
    const start = tracks.length;
    tracks = tracks.concat(newTracks);
    rebuildOrder(); savePlaylist(); renderPlaylist();
    toast(newTracks.length === 1 && name ? `„${name}” hozzáadva` : `${name ? '„' + name + '” ' : ''}+${newTracks.length} dal hozzáadva`);
    if (status === 'stopped' && S.cur < 0) { S.cur = start; renderPlaylist(); }
  }

  // ------------------------------------------------------------------ menus
  const menu = $('#menu');
  function showMenu(anchor, items, at) {
    menu.replaceChildren(...items.map((it) => {
      if (it === '-') return document.createElement('hr');
      const d = document.createElement('div');
      d.textContent = it.label;
      if (it.checked) d.classList.add('checked');
      if (it.disabled) d.classList.add('disabled');
      d.addEventListener('click', () => { hideMenu(); it.fn && it.fn(); });
      return d;
    }));
    menu.hidden = false;
    const r = at || anchor.getBoundingClientRect();
    const mw = menu.offsetWidth, mh = menu.offsetHeight;
    let x = r.left, y = r.bottom + 2;
    if (y + mh > window.innerHeight) y = Math.max(4, r.top - mh - 2);
    if (x + mw > window.innerWidth) x = Math.max(4, window.innerWidth - mw - 4);
    menu.style.left = x + 'px'; menu.style.top = y + 'px';
  }
  function hideMenu() { menu.hidden = true; }
  document.addEventListener('pointerdown', (e) => { if (!menu.hidden && !menu.contains(e.target)) hideMenu(); }, true);

  const connected = () => engine && engine.name === 'spotify';
  function mainMenu(anchor, at) {
    showMenu(anchor, [
      connected()
        ? { label: 'Spotify: kijelentkezés', fn: () => { Spotify.logout(); location.reload(); } }
        : { label: 'Spotify csatlakoztatása…', fn: openConnect },
      { label: 'Spotify Client ID beállítása…', fn: openSetup },
      '-',
      { label: 'Equalizer', checked: S.showEq, fn: () => $('#eqToggle').click() },
      { label: 'Lejátszólista', checked: S.showPl, fn: () => $('#plToggle').click() },
      { label: 'Magas lejátszólista', checked: S.tallPl, fn: () => { S.tallPl = !S.tallPl; renderToggles(); saveSettings(); renderScroll(); } },
      { label: 'Méret váltása (1x / 2x / 3x)', fn: cycleScale },
      { label: ['Vizualizáció: spektrum', 'Vizualizáció: oszcilloszkóp', 'Vizualizáció: ki'][S.visMode], fn: cycleVis },
      '-',
      { label: 'Billentyűparancsok', fn: openHelp },
    ], at);
  }
  function openAddMenu(anchor) {
    anchor = anchor || $('[data-menu="add"]');
    showMenu(anchor, [
      { label: 'Dal keresése a Spotify-on…', fn: openSearch },
      { label: 'Spotify link / URI hozzáadása…', fn: openAddUrl },
      { label: 'Saját lejátszólistáim…', fn: openMyPlaylists, disabled: !connected() },
      { label: 'Kedvelt dalok', fn: () => loadRef({ type: 'liked' }), disabled: !connected() },
      '-',
      { label: 'Demó dalok', fn: () => addTracks(DEMO_TRACKS.slice(), 'Demó') },
    ]);
  }
  const plMenus = {
    add: openAddMenu,
    rem: (a) => showMenu(a, [
      { label: 'Kijelöltek törlése', fn: () => removeIndices([...selected]) },
      { label: 'Nem kijelöltek törlése', fn: () => removeIndices(tracks.map((_, i) => i).filter((i) => !selected.has(i))) },
      { label: 'Duplikátumok törlése', fn: () => { const seen = new Set(); removeIndices(tracks.map((t, i) => (seen.has(t.uri) ? i : (seen.add(t.uri), -1))).filter((i) => i >= 0)); } },
      '-',
      { label: 'Teljes lista törlése', fn: () => removeIndices(tracks.map((_, i) => i)) },
    ]),
    sel: (a) => showMenu(a, [
      { label: 'Összes kijelölése', fn: () => { selected = new Set(tracks.map((_, i) => i)); renderPlaylist(); } },
      { label: 'Kijelölés megszüntetése', fn: () => { selected = new Set(); renderPlaylist(); } },
      { label: 'Kijelölés megfordítása', fn: () => { selected = new Set(tracks.map((_, i) => i).filter((i) => !selected.has(i))); renderPlaylist(); } },
    ]),
    misc: (a) => showMenu(a, [
      { label: 'Rendezés cím szerint', fn: () => sortBy((t) => t.title.toLowerCase()) },
      { label: 'Rendezés előadó szerint', fn: () => sortBy((t) => (t.artist + ' ' + t.title).toLowerCase()) },
      { label: 'Rendezés album szerint', fn: () => sortBy((t) => (t.album || '').toLowerCase()) },
      { label: 'Véletlen sorrend', fn: () => sortBy(() => Math.random()) },
      { label: 'Fordított sorrend', fn: () => { const cu = tracks[S.cur]; tracks.reverse(); afterReorder(cu); } },
    ]),
    list: (a) => showMenu(a, [
      { label: 'Új lista (ürítés)', fn: () => removeIndices(tracks.map((_, i) => i)) },
      { label: 'Lista mentése fájlba…', fn: exportList },
      { label: 'Lista betöltése fájlból…', fn: importList },
    ]),
  };
  $$('.pbtn[data-menu]').forEach((b) => b.addEventListener('click', () => plMenus[b.dataset.menu](b)));
  function afterReorder(curTrack) {
    S.cur = curTrack ? tracks.indexOf(curTrack) : -1; selected = new Set();
    rebuildOrder(); savePlaylist(); saveSettings(); renderPlaylist();
  }
  function sortBy(key) {
    const cu = tracks[S.cur];
    const keyed = tracks.map((t) => [key(t), t]);
    keyed.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    tracks = keyed.map((k) => k[1]); afterReorder(cu);
  }
  function exportList() {
    const blob = new Blob([JSON.stringify({ format: 'winamp-spotify-playlist', tracks }, null, 2)], { type: 'application/json' });
    const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = 'playlist.json'; a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  }
  function importList() {
    const inp = document.createElement('input'); inp.type = 'file'; inp.accept = '.json,application/json';
    inp.onchange = async () => {
      try {
        const data = JSON.parse(await inp.files[0].text());
        const t = (data.tracks || data).filter((x) => x && x.uri && x.title);
        addTracks(t, inp.files[0].name);
      } catch { toast('Nem sikerült beolvasni a fájlt.'); }
    };
    inp.click();
  }

  // ------------------------------------------------------------------ dialogs
  const back = $('#dialogBack');
  function dialog(title, html) {
    $('#dialogTitle').textContent = title;
    const body = $('#dialogBody'); body.innerHTML = html;
    back.hidden = false;
    const inp = body.querySelector('input'); if (inp) setTimeout(() => inp.focus(), 30);
    return body;
  }
  const closeDialog = () => { back.hidden = true; };
  $('#dialogClose').addEventListener('click', closeDialog);
  back.addEventListener('pointerdown', (e) => { if (e.target === back) closeDialog(); });

  function openSetup() {
    const body = dialog('SPOTIFY BEÁLLÍTÁS', `
      <p>A lejátszáshoz egy ingyenes Spotify fejlesztői alkalmazás kell (egyszer kell beállítani) és <b>Spotify Premium</b> fiók.</p>
      <p>1. Nyisd meg: <a href="https://developer.spotify.com/dashboard" target="_blank" rel="noopener">developer.spotify.com/dashboard</a> → <i>Create app</i>.</p>
      <p>2. Redirect URI-nak add meg pontosan ezt:<br><code>${Spotify.redirectUri()}</code></p>
      <p>3. Pipáld be: <i>Web API</i> és <i>Web Playback SDK</i>, mentsd el, majd másold ide a <b>Client ID</b>-t:</p>
      <input type="text" id="cidInput" placeholder="Client ID" value="${Spotify.getClientId()}">
      <div class="row"><button class="dbtn" id="cidCancel">Mégse</button><button class="dbtn primary" id="cidSave">Mentés és bejelentkezés</button></div>`);
    body.querySelector('#cidCancel').onclick = closeDialog;
    const save = () => {
      const v = body.querySelector('#cidInput').value.trim();
      if (!/^[0-9a-f]{32}$/i.test(v)) { toast('A Client ID 32 karakteres hexa szám.'); return; }
      Spotify.setClientId(v); closeDialog(); run(Spotify.login);
    };
    body.querySelector('#cidSave').onclick = save;
    body.querySelector('#cidInput').onkeydown = (e) => { if (e.key === 'Enter') save(); };
  }
  function openConnect() {
    if (location.protocol === 'file:') {
      dialog('SPOTIFY', '<p>A Spotify bejelentkezés fájlból megnyitva nem működik. Indítsd el helyi szerverrel (lásd README), és nyisd meg: <code>http://127.0.0.1:8888/</code></p>');
      return;
    }
    if (!Spotify.getClientId()) return openSetup();
    run(Spotify.login);
  }
  function openAddUrl() {
    const body = dialog('ADD - SPOTIFY', `
      <p>Illeszd be egy Spotify <b>lejátszólista</b>, <b>album</b> vagy <b>dal</b> linkjét (Megosztás → Link másolása):</p>
      <input type="text" id="urlInput" placeholder="https://open.spotify.com/playlist/…">
      <p class="hint">Tipp: a <i>liked</i> szóval a kedvelt dalaidat töltöd be.</p>
      <div class="row"><button class="dbtn" id="urlCancel">Mégse</button><button class="dbtn primary" id="urlAdd">Hozzáadás</button></div>`);
    body.querySelector('#urlCancel').onclick = closeDialog;
    const go = () => {
      const ref = Spotify.parseRef(body.querySelector('#urlInput').value);
      if (!ref) { toast('Ezt nem ismerem fel Spotify linkként.'); return; }
      closeDialog(); loadRef(ref);
    };
    body.querySelector('#urlAdd').onclick = go;
    body.querySelector('#urlInput').onkeydown = (e) => { if (e.key === 'Enter') go(); };
  }
  function openSearch() {
    if (!connected()) { toast('A kereséshez előbb csatlakoztasd a Spotify-t (⚡ logó → Spotify csatlakoztatása).', 5000); return; }
    const body = dialog('SEARCH - SPOTIFY', `
      <div class="search-row"><input type="text" id="searchInput" placeholder="Előadó, dal címe…" autocomplete="off"><button class="dbtn primary" id="searchGo">Keresés</button></div>
      <ul class="pick-list search-list" id="searchList"><li class="empty">Írd be, mit keresel, és nyomj Entert.</li></ul>
      <p class="hint">Katt = hozzáadás a listához · Shift+katt = hozzáadás és lejátszás</p>
      <div class="row"><button class="dbtn" id="searchMore" hidden>Továbbiak</button><button class="dbtn primary" id="searchDone">Kész</button></div>`);
    const input = body.querySelector('#searchInput');
    const ul = body.querySelector('#searchList');
    const moreBtn = body.querySelector('#searchMore');
    let q = '', offset = 0, seq = 0, timer;
    const addRow = (t) => {
      const li = document.createElement('li');
      const inList = tracks.some((x) => x.uri === t.uri);
      li.innerHTML = '<span class="t"></span><span class="n"></span>';
      li.firstChild.textContent = `${t.artist} - ${t.title}`;
      li.title = t.album ? `${t.artist} - ${t.title} (${t.album})` : li.firstChild.textContent;
      li.lastChild.textContent = (inList ? '✓ ' : '') + fmt(t.duration);
      if (inList) li.classList.add('sel');
      li.onclick = (e) => {
        addTracks([t], `${t.artist} - ${t.title}`);
        li.classList.add('sel'); li.lastChild.textContent = '✓ ' + fmt(t.duration);
        if (e.shiftKey) { closeDialog(); playIndex(tracks.length - 1); }
      };
      ul.appendChild(li);
    };
    async function runSearch(reset) {
      const text = input.value.trim();
      if (!text) return;
      const ref = Spotify.parseRef(text);
      if (ref && /spotify/.test(text)) { closeDialog(); loadRef(ref); return; } // pasted a link
      if (reset) { q = text; offset = 0; ul.innerHTML = '<li class="empty">Keresés…</li>'; }
      const my = ++seq;
      try {
        const res = await Spotify.search(q, offset);
        if (my !== seq) return;
        if (reset) ul.innerHTML = '';
        if (!res.tracks.length && reset) ul.innerHTML = '<li class="empty">Nincs találat.</li>';
        res.tracks.forEach(addRow);
        offset += 10; moreBtn.hidden = !res.more;
      } catch (e) {
        if (my === seq) ul.innerHTML = '';
        toast(e.message, 6000);
      }
    }
    input.addEventListener('input', () => { clearTimeout(timer); if (input.value.trim().length >= 2) timer = setTimeout(() => runSearch(true), 450); });
    input.onkeydown = (e) => { if (e.key === 'Enter') { clearTimeout(timer); runSearch(true); } };
    body.querySelector('#searchGo').onclick = () => { clearTimeout(timer); runSearch(true); };
    moreBtn.onclick = () => runSearch(false);
    body.querySelector('#searchDone').onclick = closeDialog;
  }
  async function loadRef(ref) {
    if (!connected()) { toast('Ehhez előbb csatlakoztasd a Spotify-t (⚡ logó → Spotify csatlakoztatása).', 5000); return; }
    showInfoBrief('Loading…');
    await run(async () => {
      const res = await Spotify.load(ref);
      if (!res.tracks.length) throw new Error(`„${res.name}”: nincs lejátszható dal (vagy a Spotify nem adja ki ennek a listának a tartalmát).`);
      addTracks(res.tracks, res.name);
    });
  }
  async function openMyPlaylists() {
    const body = dialog('SAJÁT LEJÁTSZÓLISTÁK', '<p>Betöltés…</p>');
    await run(async () => {
      const pls = await Spotify.myPlaylists();
      body.innerHTML = `<p>Kattints egy listára a hozzáadáshoz (többet is választhatsz egymás után).</p>
        <ul class="pick-list">${pls.filter(Boolean).map((p) => `<li data-id="${p.id}"><span></span><span class="n">${(p.items || p.tracks || {}).total ?? ''}</span></li>`).join('')}</ul>
        <div class="row"><button class="dbtn primary" id="plDone">Kész</button></div>`;
      $$('.pick-list li', body).forEach((li, k) => {
        li.firstChild.textContent = pls.filter(Boolean)[k].name;
        li.onclick = async () => { if (li.classList.contains('sel')) return; li.classList.add('sel'); await loadRef({ type: 'playlist', id: li.dataset.id }); };
      });
      body.querySelector('#plDone').onclick = closeDialog;
    });
  }
  function openHelp() {
    dialog('SÚGÓ', `
      <p><code>Z</code> előző · <code>X</code> lejátszás · <code>C</code> szünet · <code>V</code> stop · <code>B</code> következő</p>
      <p><code>S</code> keverés · <code>R</code> ismétlés · <code>←/→</code> tekerés 5 mp · <code>↑/↓</code> hangerő</p>
      <p><code>F</code> dal keresése · <code>L</code> link hozzáadása · <code>Del</code> kijelöltek törlése · <code>Enter</code> kijelölt lejátszása · <code>Ctrl+A</code> mind kijelölése · <code>Ctrl+D</code> méret</p>
      <p>Lejátszólista: dupla katt = lejátszás, húzással átrendezhető. Az időkijelzőre kattintva eltelt/hátralévő idő, a spektrumra kattintva vizualizáció mód.</p>
      <p class="hint">A spektrum és az EQ csak kinézet: a Spotify nem ad hozzáférést a hangjelhez.</p>
      <div class="row"><button class="dbtn primary" id="helpOk">OK</button></div>`).querySelector('#helpOk').onclick = closeDialog;
  }

  // ------------------------------------------------------------------ actions / keys
  const actions = {
    play, pause, stop, next, prev,
    add: () => openAddMenu($('.eject')),
    menu: (el, e) => mainMenu(el, e && e.type === 'contextmenu' ? { left: e.clientX, right: e.clientX, top: e.clientY, bottom: e.clientY } : null),
    scale: cycleScale, vismode: cycleVis,
    closeEq: () => $('#eqToggle').click(), closePl: () => $('#plToggle').click(),
  };
  document.addEventListener('click', (e) => {
    const el = e.target.closest('[data-action]'); if (!el) return;
    const fn = actions[el.dataset.action]; if (fn) fn(el, e);
  });
  $('#mainWin').addEventListener('contextmenu', (e) => { e.preventDefault(); actions.menu($('#mainWin'), e); });

  document.addEventListener('keydown', (e) => {
    if (e.target.tagName === 'INPUT') return;
    if (!back.hidden) { if (e.key === 'Escape') closeDialog(); return; }
    if (e.key === 'Escape') return hideMenu();
    const k = e.key.toLowerCase();
    if ((e.ctrlKey || e.metaKey) && k === 'a') { e.preventDefault(); selected = new Set(tracks.map((_, i) => i)); renderPlaylist(); return; }
    if ((e.ctrlKey || e.metaKey) && k === 'd') { e.preventDefault(); cycleScale(); return; }
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const map = {
      z: prev, x: play, c: pause, v: stop, b: next, s: toggleShuffle, r: toggleRepeat, l: openAddUrl, f: openSearch, j: openSearch,
      arrowleft: () => seekTo(curPos() - 5000), arrowright: () => seekTo(curPos() + 5000),
      arrowup: () => { S.volume = clamp(S.volume + 4, 0, 100); renderVolume(); run(() => engine.setVolume(S.volume / 100)); showInfoBrief(`Volume: ${S.volume}%`); saveSettings(); },
      arrowdown: () => { S.volume = clamp(S.volume - 4, 0, 100); renderVolume(); run(() => engine.setVolume(S.volume / 100)); showInfoBrief(`Volume: ${S.volume}%`); saveSettings(); },
      delete: () => removeIndices([...selected]),
      enter: () => { const s = [...selected][0]; if (s != null) playIndex(s); },
    };
    if (map[k]) { e.preventDefault(); map[k](); }
  });

  // ------------------------------------------------------------------ main loop
  function frame(now) {
    if (engine) engine.tick();
    $('#playState').className = 'play-state ' + status;
    $('#stereoInd').classList.toggle('on', status !== 'stopped');
    $('#kbps').textContent = tracks[S.cur] ? (connected() ? '320' : '128') : '';
    $('#khz').textContent = tracks[S.cur] ? '44' : '';
    if (infoText == null) drawMarquee(now);
    drawTime(now); drawVis(now); renderSeek(now);
    $('#plTime').textContent = status === 'stopped' ? '' : fmt(curPos(), true);
    requestAnimationFrame(frame);
  }
  function renderAllStatic() { renderToggles(); renderVolume(); paintEq(); renderPlaylist(); }

  // ------------------------------------------------------------------ boot
  async function boot() {
    applyScale();
    if (S.cur >= tracks.length) S.cur = -1;
    rebuildOrder();
    engine = DemoEngine;
    await document.fonts.ready.catch(() => {});
    renderAllStatic();
    requestAnimationFrame(frame);

    try {
      await Spotify.handleRedirect();
    } catch (e) { toast(e.message, 6000); }

    if (Spotify.isLoggedIn()) {
      showInfoBrief('Connecting to Spotify…');
      try {
        const { player, deviceId } = await Spotify.createPlayer({
          onState: (st) => engine.onState && engine.onState(st),
          onError: (m) => toast(m, 6000),
        });
        engine = makeSpotifyEngine(player, deviceId);
        await player.setVolume(S.volume / 100).catch(() => {});
        // let our own playlist logic handle shuffle/repeat
        Spotify.api(`/me/player/shuffle?state=false&device_id=${deviceId}`, { method: 'PUT' }).catch(() => {});
        Spotify.api(`/me/player/repeat?state=off&device_id=${deviceId}`, { method: 'PUT' }).catch(() => {});
        if (tracks.length && tracks.every((t) => t.uri.startsWith('demo:'))) {
          tracks = []; S.cur = -1; rebuildOrder(); savePlaylist(); renderPlaylist();
        }
        mqText = '';
        toast('Spotify csatlakoztatva ✓  Adj hozzá listát az ADD gombbal.');
      } catch (e) {
        toast(e.message, 7000);
      }
    }
  }
  boot();
})();
