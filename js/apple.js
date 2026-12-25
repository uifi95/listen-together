// ListenTogether: Apple Music half.
// Evaluated in the music.apple.com web player that the app hosts in a
// WKWebView. Drives the page's own MusicKit instance.
(() => {
  const VERSION = 7;
  // Changes whenever the page (and so the player's volume) was reloaded.
  const BRIDGE = Math.random().toString(36).slice(2);
  if (window.__lt && window.__lt.version === VERSION) return 'already installed';

  const mk = () => {
    try { return window.MusicKit && window.MusicKit.getInstance(); } catch (e) { return null; }
  };
  const need = () => {
    const i = mk();
    if (!i) throw new Error('Apple Music player is still loading');
    return i;
  };

  const song = (x) => {
    const a = x.attributes || {};
    return {
      id: String(x.id),
      title: a.name || x.title || '',
      artist: a.artistName || x.artistName || '',
      album: a.albumName || x.albumName || '',
      isrc: a.isrc || x.isrc || null,
      durationMs: a.durationInMillis || x.playbackDuration || 0,
    };
  };

  const toTrack = (item) => {
    const track = song(item);
    // Library items carry the catalog id in their play params.
    const pp = item.playParams || (item.attributes && item.attributes.playParams) || {};
    if (pp.catalogId) track.id = String(pp.catalogId);
    return track;
  };

  // The play queue, for the shared queue: MusicKit keeps the same item
  // objects when songs are added and makes new ones when the queue is
  // replaced, so each object gets a key. Autoplay suggestions (∞) are left
  // out: nobody queued them.
  const keys = new WeakMap();
  let nextKey = 0;
  const keyOf = (x) => { if (!keys.has(x)) keys.set(x, 'a' + (++nextKey)); return keys.get(x); };
  // How each item was added (true = Play Next, false = Add to Queue). The
  // order alone can't tell: shared songs start as a one-song queue, where
  // Play Next also lands at the end, and Add to Queue goes in before the
  // autoplay songs, so it looks inserted.
  const addedAs = new Map();
  let queueVersion = 0;
  let listeningTo = null;
  const wrap = (i, name, playNext) => {
    const orig = i[name];
    if (typeof orig !== 'function' || orig.__lt === VERSION) return;
    const wrapped = async function (...args) {
      const before = new Set(i.queue.items.map(keyOf));
      const result = await orig.apply(this, args);
      for (const x of i.queue.items) {
        const key = keyOf(x);
        if (!before.has(key)) addedAs.set(key, playNext);
      }
      queueVersion++;
      return result;
    };
    wrapped.__lt = VERSION;
    i[name] = wrapped;
  };
  const listen = (i) => {
    if (listeningTo === i) return;
    listeningTo = i;
    i.addEventListener('queueItemsDidChange', () => { queueVersion++; });
    i.addEventListener('queuePositionDidChange', () => { queueVersion++; });
    wrap(i, 'playNext', true);
    wrap(i, 'playLater', false);
    queueVersion++;
  };
  const userItems = (q) => q.userAddedItems || q.items;
  // keys: every queued song (for spotting additions); upcoming: the ones
  // still to play, in order; current: what is playing now.
  const queueState = () => {
    const q = need().queue;
    const all = q.items;
    const user = userItems(q);
    const cur = all[q.position];
    return {
      keys: user.map(keyOf),
      upcoming: user.filter((x) => all.indexOf(x) > q.position).map(keyOf),
      current: cur ? keyOf(cur) : null,
    };
  };

  // The room's queue, copied into this player's own queue.
  const addToQueue = async ({ ids, next }) => {
    const i = need();
    if (!i.queue.items.length || i.queue.position < 0) return { ok: false, error: 'nothing is playing' };
    const before = new Set(i.queue.items.map(keyOf));
    const songs = (ids || []).map(String);
    if (next) await i.playNext({ songs }); else await i.playLater({ songs });
    const added = i.queue.items.filter((x) => !before.has(keyOf(x)));
    return { ok: true, added: added.map((x) => ({ key: keyOf(x), id: toTrack(x).id })) };
  };
  const removeFromQueue = (wanted) => {
    const q = need().queue;
    if (typeof q.removeQueueItems !== 'function') return { ok: false };
    const set = new Set(wanted || []);
    const pos = q.position;
    q.removeQueueItems((qi, idx) => idx > pos && !!qi && set.has(keyOf(qi.item)));
    queueVersion++;
    return { ok: true };
  };
  const playQueued = async (key) => {
    const i = need();
    const idx = i.queue.items.findIndex((x) => keyOf(x) === key);
    if (idx < 0) return { ok: false };
    await i.changeToMediaAtIndex(idx);
    return { ok: true };
  };
  const next = async () => { await need().skipToNextItem(); return { ok: true }; };
  const queueTracks = (wanted) => {
    const q = need().queue;
    const all = q.items;
    const byKey = new Map(userItems(q).map((x) => [keyOf(x), x]));
    const out = {};
    for (const key of wanted || []) {
      const x = byKey.get(key);
      // Gone, or already playing (the web app's "Play" is Play Next + skip).
      if (!x || all.indexOf(x) <= q.position) continue;
      const t = toTrack(x);
      if (t.title && addedAs.has(key)) t.playNext = addedAs.get(key);
      out[key] = t.title ? t : null;
    }
    return out;
  };

  const state = () => {
    const i = mk();
    if (!i) return { ready: false, authorized: false, track: null, playing: false, positionMs: 0 };
    listen(i);
    const item = i.nowPlayingItem;
    let track = null;
    if (item) {
      track = toTrack(item);
      if (!track.durationMs && i.currentPlaybackDuration) track.durationMs = Math.round(i.currentPlaybackDuration * 1000);
    }
    return {
      ready: true,
      authorized: !!i.isAuthorized,
      track,
      playing: !!i.isPlaying,
      positionMs: Math.round((i.currentPlaybackTime || 0) * 1000),
      volume: typeof i.volume === 'number' ? i.volume : null,
      bridge: BRIDGE,
      queueVersion,
      // 1 = loading, 8 = waiting, 9 = stalled (MusicKit.PlaybackStates)
      loading: [1, 8, 9].includes(i.playbackState),
    };
  };

  const search = async ({ query, isrc, limit }) => {
    const i = need();
    const sf = i.storefrontId || 'us';
    const out = [];
    if (isrc) {
      const r = await i.api.music(`/v1/catalog/${sf}/songs`, { 'filter[isrc]': isrc });
      out.push(...((r.data && r.data.data) || []).map(song));
    }
    if (query) {
      const r = await i.api.music(`/v1/catalog/${sf}/search`, { term: query, types: 'songs', limit: limit || 10 });
      const songs = r.data && r.data.results && r.data.results.songs;
      out.push(...((songs && songs.data) || []).map(song));
    }
    return out;
  };

  const waitFor = async (test, ms) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (test()) return true;
      await new Promise((r) => setTimeout(r, 100));
    }
    return false;
  };

  // MusicKit leaves the player empty (no song, no duration) until the queue
  // is played, so a paused song is started silently and paused right away:
  // then it shows up, holds its position, and Play continues from there.
  const loadPaused = async (i) => {
    const volume = i.volume;
    i.volume = 0;
    try {
      await i.play();
      await waitFor(() => i.isPlaying && i.currentPlaybackDuration > 0, 8000);
      await i.pause();
    } finally {
      // Unless it was changed meanwhile.
      if (i.volume === 0) i.volume = volume;
    }
  };

  const playSong = async ({ id, positionMs, play }) => {
    const i = need();
    await i.setQueue({ song: String(id), startPlaying: !!play });
    if (!play) {
      await loadPaused(i);
      // Not past the end (a preview is shorter than the song), which would
      // empty the player again.
      const last = Math.max(0, (i.currentPlaybackDuration || 0) - 1);
      await i.seekToTime(Math.min(Math.max(0, positionMs) / 1000, last));
      return { ok: true };
    }
    if (positionMs > 1000) {
      // Seeking before the item has loaded is ignored, so wait for it.
      await waitFor(() => i.currentPlaybackDuration > 0, 8000);
      await i.seekToTime(positionMs / 1000);
    }
    if (!i.isPlaying) await i.play();
    return { ok: true };
  };

  const play = async () => { const i = need(); if (!i.isPlaying) await i.play(); return { ok: true }; };
  const pause = async () => { const i = need(); if (i.isPlaying) await i.pause(); return { ok: true }; };
  const seek = async (ms) => { await need().seekToTime(Math.max(0, ms) / 1000); return { ok: true }; };
  // The audio plays in WebKit's shared helper process, not this app's, so
  // per-app volume tools can't reach it; this is the player's own volume.
  const setVolume = (v) => {
    const i = need();
    i.volume = Math.min(1, Math.max(0, Number(v) || 0));
    return { ok: true, volume: i.volume };
  };
  const authorize = async () => { await need().authorize(); return { ok: true }; };

  window.__lt = { version: VERSION, state, search, playSong, play, pause, seek, setVolume, authorize, queueState, queueTracks, addToQueue, removeFromQueue, playQueued, next };
  return 'installed';
})();
