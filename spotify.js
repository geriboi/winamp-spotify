/* ==========================================================================
   Spotify glue: PKCE auth, Web API helpers, Web Playback SDK device.
   No server needed — everything runs in the browser.
   ========================================================================== */
const Spotify = (() => {
  const SCOPES = [
    'streaming', 'user-read-email', 'user-read-private',
    'user-read-playback-state', 'user-modify-playback-state',
    'playlist-read-private', 'playlist-read-collaborative', 'user-library-read',
  ].join(' ');
  const LS = {
    clientId: 'wa.clientId', token: 'wa.token', verifier: 'wa.verifier', state: 'wa.oauthState',
  };

  const redirectUri = () => location.origin + location.pathname;
  const getClientId = () => localStorage.getItem(LS.clientId) || (window.WINAMP_CONFIG && window.WINAMP_CONFIG.clientId) || '';
  const setClientId = (id) => localStorage.setItem(LS.clientId, id.trim());

  function readToken() {
    try { return JSON.parse(localStorage.getItem(LS.token) || 'null'); } catch { return null; }
  }
  function saveToken(t) {
    const prev = readToken() || {};
    const tok = {
      access_token: t.access_token,
      refresh_token: t.refresh_token || prev.refresh_token,
      expires_at: Date.now() + (t.expires_in - 60) * 1000,
    };
    localStorage.setItem(LS.token, JSON.stringify(tok));
    return tok;
  }
  const isLoggedIn = () => !!(readToken() && readToken().refresh_token);
  function logout() { localStorage.removeItem(LS.token); }

  const b64url = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)))
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  function randomString(len = 64) {
    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
    const v = crypto.getRandomValues(new Uint8Array(len));
    return Array.from(v, (x) => chars[x % chars.length]).join('');
  }

  async function login() {
    const clientId = getClientId();
    if (!clientId) throw new Error('Nincs Spotify Client ID beállítva.');
    const verifier = randomString(64);
    const challenge = b64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
    const state = randomString(16);
    localStorage.setItem(LS.verifier, verifier);
    localStorage.setItem(LS.state, state);
    const params = new URLSearchParams({
      response_type: 'code', client_id: clientId, scope: SCOPES,
      redirect_uri: redirectUri(), code_challenge_method: 'S256',
      code_challenge: challenge, state,
    });
    location.href = 'https://accounts.spotify.com/authorize?' + params;
  }

  /** Call once on page load. Finishes the OAuth redirect if there is one. */
  async function handleRedirect() {
    const q = new URLSearchParams(location.search);
    if (!q.has('code') && !q.has('error')) return false;
    history.replaceState(null, '', redirectUri());
    if (q.get('error')) throw new Error('Spotify bejelentkezés megszakítva: ' + q.get('error'));
    if (q.get('state') !== localStorage.getItem(LS.state)) throw new Error('Érvénytelen OAuth state.');
    const body = new URLSearchParams({
      grant_type: 'authorization_code', code: q.get('code'), redirect_uri: redirectUri(),
      client_id: getClientId(), code_verifier: localStorage.getItem(LS.verifier) || '',
    });
    const r = await fetch('https://accounts.spotify.com/api/token', {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body,
    });
    if (!r.ok) throw new Error('Token csere sikertelen (' + r.status + ')');
    saveToken(await r.json());
    localStorage.removeItem(LS.verifier);
    localStorage.removeItem(LS.state);
    return true;
  }

  let refreshing = null;
  async function refresh() {
    if (refreshing) return refreshing;
    refreshing = (async () => {
      const t = readToken();
      if (!t || !t.refresh_token) throw new Error('Nincs bejelentkezve.');
      const r = await fetch('https://accounts.spotify.com/api/token', {
        method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: t.refresh_token, client_id: getClientId() }),
      });
      if (!r.ok) { logout(); throw new Error('A Spotify munkamenet lejárt, jelentkezz be újra.'); }
      return saveToken(await r.json());
    })();
    try { return await refreshing; } finally { refreshing = null; }
  }
  async function accessToken() {
    let t = readToken();
    if (!t) throw new Error('Nincs bejelentkezve.');
    if (Date.now() > t.expires_at) t = await refresh();
    return t.access_token;
  }

  async function api(path, opts = {}, retry = true) {
    const url = path.startsWith('http') ? path : 'https://api.spotify.com/v1' + path;
    const r = await fetch(url, {
      ...opts,
      headers: { Authorization: 'Bearer ' + (await accessToken()), 'Content-Type': 'application/json', ...(opts.headers || {}) },
    });
    if (r.status === 401 && retry) { await refresh(); return api(path, opts, false); }
    if (r.status === 429 && retry) {
      await new Promise((res) => setTimeout(res, (Number(r.headers.get('Retry-After')) || 1) * 1000));
      return api(path, opts, false);
    }
    if (r.status === 204 || r.status === 202) return null;
    const text = await r.text();
    let data = null; try { data = text ? JSON.parse(text) : null; } catch { data = text; }
    if (!r.ok) {
      const msg = (data && data.error && (data.error.message || data.error)) || r.statusText;
      const err = new Error(`Spotify API ${r.status}: ${msg}`); err.status = r.status; throw err;
    }
    return data;
  }

  /** Fetch every page of a paged endpoint. */
  async function all(path, max = 2000) {
    const out = [];
    let next = path;
    while (next && out.length < max) {
      const page = await api(next);
      out.push(...(page.items || []));
      next = page.next;
    }
    return out;
  }

  // ---------- parsing / loading of things the user can add ----------
  function parseRef(input) {
    const s = input.trim();
    let m = s.match(/^spotify:(playlist|album|track):([A-Za-z0-9]+)$/);
    if (m) return { type: m[1], id: m[2] };
    m = s.match(/open\.spotify\.com\/(?:intl-[a-z-]+\/)?(?:user\/[^/]+\/)?(playlist|album|track)\/([A-Za-z0-9]+)/);
    if (m) return { type: m[1], id: m[2] };
    if (/^[A-Za-z0-9]{22}$/.test(s)) return { type: 'playlist', id: s };
    if (/^liked$/i.test(s)) return { type: 'liked' };
    return null;
  }

  const toTrack = (t, album) => (t && t.uri && !t.is_local ? {
    uri: t.uri,
    title: t.name,
    artist: (t.artists || []).map((a) => a.name).join(', ') || (t.show && t.show.name) || '',
    album: (album && album.name) || (t.album && t.album.name) || '',
    duration: t.duration_ms || 0,
  } : null);

  async function playlistTracks(id) {
    let items;
    try {
      items = await all(`/playlists/${id}/items?limit=50`);
    } catch (e) {
      if (e.status !== 404 && e.status !== 400) throw e;
      items = await all(`/playlists/${id}/tracks?limit=50`); // older API path
    }
    return items.map((it) => toTrack(it.item || it.track)).filter(Boolean);
  }

  async function load(ref) {
    if (ref.type === 'playlist') {
      const meta = await api(`/playlists/${ref.id}?fields=name,owner(display_name)`).catch(() => ({ name: 'Playlist' }));
      return { name: meta.name, tracks: await playlistTracks(ref.id) };
    }
    if (ref.type === 'album') {
      const album = await api(`/albums/${ref.id}`);
      const items = await all(`/albums/${ref.id}/tracks?limit=50`);
      return { name: album.name, tracks: items.map((t) => toTrack(t, album)).filter(Boolean) };
    }
    if (ref.type === 'track') {
      const t = await api(`/tracks/${ref.id}`);
      return { name: t.name, tracks: [toTrack(t)].filter(Boolean) };
    }
    if (ref.type === 'liked') {
      const items = await all('/me/tracks?limit=50', 1000);
      return { name: 'Liked Songs', tracks: items.map((it) => toTrack(it.track)).filter(Boolean) };
    }
    throw new Error('Ismeretlen hivatkozás');
  }

  const myPlaylists = () => all('/me/playlists?limit=50', 500);

  /** Track search. Pages of 10 (the cap for apps in development mode). */
  async function search(q, offset = 0) {
    const res = await api(`/search?${new URLSearchParams({ q, type: 'track', limit: '10', offset: String(offset) })}`);
    const page = (res && res.tracks) || { items: [] };
    return { tracks: (page.items || []).map((t) => toTrack(t)).filter(Boolean), more: !!page.next };
  }

  // ---------- Web Playback SDK ----------
  let sdkReady = null;
  function loadSdk() {
    if (sdkReady) return sdkReady;
    sdkReady = new Promise((resolve, reject) => {
      window.onSpotifyWebPlaybackSDKReady = () => resolve(window.Spotify);
      const s = document.createElement('script');
      s.src = 'https://sdk.scdn.co/spotify-player.js';
      s.onerror = () => reject(new Error('A Spotify lejátszó SDK nem töltődött be.'));
      document.head.appendChild(s);
    });
    return sdkReady;
  }

  /**
   * Creates the in-browser Spotify Connect device.
   * handlers: { onState(state|null), onError(msg) }
   */
  async function createPlayer(handlers) {
    const SDK = await loadSdk();
    const player = new SDK.Player({
      name: 'Winamp (web)',
      getOAuthToken: (cb) => accessToken().then(cb).catch((e) => handlers.onError(e.message)),
      volume: 0.7,
    });
    const deviceId = await new Promise((resolve, reject) => {
      player.addListener('ready', ({ device_id }) => resolve(device_id));
      player.addListener('not_ready', () => handlers.onError('A lejátszó eszköz offline lett.'));
      player.addListener('initialization_error', ({ message }) => reject(new Error('Böngésző nem támogatott: ' + message)));
      player.addListener('authentication_error', ({ message }) => reject(new Error('Hitelesítési hiba: ' + message)));
      player.addListener('account_error', () => reject(new Error('A lejátszáshoz Spotify Premium fiók kell.')));
      player.addListener('playback_error', ({ message }) => handlers.onError('Lejátszási hiba: ' + message));
      player.addListener('player_state_changed', (st) => handlers.onState(st));
      player.connect().then((ok) => { if (!ok) reject(new Error('Nem sikerült csatlakozni a Spotify-hoz.')); });
    });
    return { player, deviceId };
  }

  return {
    getClientId, setClientId, redirectUri, isLoggedIn, login, logout, handleRedirect,
    api, parseRef, load, myPlaylists, search, createPlayer,
  };
})();
