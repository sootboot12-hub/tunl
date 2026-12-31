// tunl.ac/play/ — Automatic Playable Links Directory
// Every AI-connected project on tunl.ac automatically appears here with zero manual publishing.
// Merges:
//   1. Real-time live AI-connected projects on wss://tunl.ac/ws (`realtime:live:DIRECTORY`)
//   2. Persistent directory + cached live snapshots (`GET /v1/playable` on Rust tunl-relay or Supabase)
//   3. Curated catalog (`./catalog.json`)
//   4. User's own recent browser Studio projects (public `?mode=play` URLs only — NEVER private keys!)

import {
  resolveRuntimeConfig,
  getRuntimeConfig,
  onRuntimeConfigUpgrade,
} from '../live/runtime-config.js';
import { cleanRoomCode } from '../live/shared.js';
import {
  PLAYABLE_CATEGORIES,
  buildPlayableUrls,
  cleanText,
  fetchPlayableDirectory,
  isValidP256PublicKey,
  loadRecentStudioRooms,
  loadSavedPlayableLinks,
  normalizeCategory,
  parseTags,
  recordPlayClick,
  PlayableDirectoryWatcher,
} from '../live/playable-directory.js';

const $ = (id) => document.getElementById(id);

const BANNER_PALETTES = [
  'radial-gradient(240px 140px at 18% 15%, rgba(145, 71, 255, 0.55), transparent 72%), radial-gradient(220px 140px at 85% 90%, rgba(56, 189, 248, 0.42), transparent 72%), linear-gradient(135deg, #121026, #0a0c17)',
  'radial-gradient(240px 140px at 20% 20%, rgba(52, 211, 153, 0.48), transparent 72%), radial-gradient(220px 140px at 85% 85%, rgba(56, 189, 248, 0.38), transparent 72%), linear-gradient(135deg, #0b1c1c, #0a0c17)',
  'radial-gradient(240px 140px at 20% 15%, rgba(244, 63, 94, 0.48), transparent 72%), radial-gradient(220px 140px at 82% 88%, rgba(168, 85, 247, 0.42), transparent 72%), linear-gradient(135deg, #1d0e1a, #0a0c17)',
  'radial-gradient(240px 140px at 22% 18%, rgba(251, 191, 36, 0.42), transparent 72%), radial-gradient(220px 140px at 84% 88%, rgba(249, 115, 22, 0.36), transparent 72%), linear-gradient(135deg, #1f160c, #0a0c17)',
  'radial-gradient(240px 140px at 18% 18%, rgba(56, 189, 248, 0.5), transparent 72%), radial-gradient(220px 140px at 84% 88%, rgba(99, 102, 241, 0.44), transparent 72%), linear-gradient(135deg, #0c172a, #090b14)',
];

function pickBannerBg(seed) {
  let h = 0;
  const s = String(seed || 'tunl');
  for (let i = 0; i < s.length; i++) h = ((h << 5) - h + s.charCodeAt(i)) | 0;
  return BANNER_PALETTES[Math.abs(h) % BANNER_PALETTES.length];
}

function esc(str) {
  return String(str ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

const CATEGORY_ICONS = {
  All: 'game',
  'Arena & PvP': 'swords',
  'Parkour & Rage': 'run',
  'Racing & Drift': 'car',
  'Sandbox & World': 'world',
  Shooter: 'aim',
  Puzzle: 'puzzle',
  'Co-op & Party': 'party',
  'Showcase & 3D': 'cube',
};

function icon(id) {
  return `<svg aria-hidden="true"><use href="../icons/play.svg#${id}"/></svg>`;
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      ta.remove();
      return Boolean(ok);
    } catch {
      return false;
    }
  }
}

// ---------- State ----------

const initParams = new URLSearchParams(location.search);

const state = {
  apiItems: [],
  liveItems: [],
  catalogItems: [],
  hostedGames: [],
  savedItems: loadSavedPlayableLinks(),
  recentRooms: loadRecentStudioRooms(),
  wsStatus: 'connecting',
  networkPlayers: 0,
  scope: ['all', 'live', 'cached', 'multiplayer', 'mine'].includes(initParams.get('scope'))
    ? initParams.get('scope')
    : 'all',
  category: initParams.get('cat') || 'All',
  search: initParams.get('q') || '',
  sort: ['live', 'updated', 'plays', 'newest'].includes(initParams.get('sort'))
    ? initParams.get('sort')
    : 'live',
  view: initParams.get('view') === 'list' ? 'list' : 'grid',
};

let toastTimer = null;
function showToast(msg, isError = false) {
  const el = $('play-toast');
  if (!el) return;
  el.innerHTML = `${icon(isError ? 'x' : 'check')}<span class="a11y-only">${esc(msg)}</span>`;
  el.className = `play-toast${isError ? ' err' : ''}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), 1500);
}

function syncUrlQuery() {
  try {
    const qp = new URLSearchParams();
    if (state.scope !== 'all') qp.set('scope', state.scope);
    if (state.category !== 'All') qp.set('cat', state.category);
    if (state.search.trim()) qp.set('q', state.search.trim());
    if (state.sort !== 'live') qp.set('sort', state.sort);
    if (state.view === 'list') qp.set('view', 'list');
    const qs = qp.toString();
    const next = qs ? `${location.pathname}?${qs}` : location.pathname;
    history.replaceState(null, '', next);
  } catch {}
}

function getOwnRoomKeySet() {
  const set = new Set();
  for (const r of state.recentRooms) {
    set.add(`${r.room}::${r.pk}`);
  }
  return set;
}

function getMergedItems() {
  const map = new Map();
  const ownKeys = getOwnRoomKeySet();

  const upsert = (raw, sourceTag) => {
    const room = cleanRoomCode(raw?.room || raw?.room_code);
    const pk = String(raw?.pk || '').trim();
    if (!room || !isValidP256PublicKey(pk)) return;
    const key = `${room}::${pk}`;
    const urls = buildPlayableUrls(room, pk);
    const prev = map.get(key);

    const isLive = Boolean(prev?.is_live || raw.is_live || sourceTag === 'live');
    const hasSnapshot = Boolean(prev?.has_snapshot || raw.has_snapshot);
    const verified = Boolean(prev?.verified || raw.verified);
    const isMine = ownKeys.has(key);

    const incomingUpdated = Number(raw.updated_at_ms || raw.updatedAt || 0);
    const prevUpdated = Number(prev?.updated_at_ms || 0);
    const preferIncomingMeta =
      !prev ||
      (sourceTag === 'live' && (raw.verified || !prev.verified)) ||
      (sourceTag === 'api' && !prev.is_live) ||
      (incomingUpdated > prevUpdated && sourceTag !== 'recent');

    const next = {
      key,
      room,
      pk,
      playUrl: urls.playUrl,
      collectiveUrl: urls.collectiveUrl,
      title: (preferIncomingMeta && cleanText(raw.title, 80)) || prev?.title || `AI 3D Project (${room})`,
      description: (preferIncomingMeta && cleanText(raw.description, 280)) || prev?.description || '',
      category: normalizeCategory((preferIncomingMeta && raw.category) || prev?.category || 'Showcase & 3D'),
      tags: (preferIncomingMeta && parseTags(raw.tags).length) ? parseTags(raw.tags) : (prev?.tags || parseTags(raw.tags)),
      creator: (preferIncomingMeta && cleanText(raw.creator, 32)) || prev?.creator || (isMine ? 'You' : 'AI'),
      version: Math.max(Number(prev?.version || 0), Number(raw.version || 0)),
      summary: (preferIncomingMeta && cleanText(raw.summary, 160)) || prev?.summary || '',
      multiplayer: Boolean(prev?.multiplayer || raw.multiplayer),
      verified,
      is_live: isLive,
      has_snapshot: hasSnapshot,
      players_online: Math.max(Number(prev?.players_online || 0), Number(raw.players_online || 0)),
      plays: Math.max(Number(prev?.plays || 0), Number(raw.plays || 0)),
      created_at_ms: Math.min(prev?.created_at_ms || Infinity, Number(raw.created_at_ms || incomingUpdated || Date.now())),
      updated_at_ms: Math.max(prevUpdated, incomingUpdated || Date.now()),
      isMine,
    };
    map.set(key, next);
  };

  for (const it of state.catalogItems) upsert(it, 'catalog');
  for (const it of state.apiItems) upsert(it, 'api');
  for (const it of state.liveItems) upsert(it, 'live');
  for (const it of state.savedItems) upsert(it, 'saved');
  for (const r of state.recentRooms) {
    // Only surface browser-local recent rooms that had AI activity or already exist in saved/live/api
    if (map.has(`${r.room}::${r.pk}`)) continue;
    upsert({
      room: r.room,
      pk: r.pk,
      title: `AI 3D Project (${r.room})`,
      description: 'Recent Studio project from this browser.',
      category: 'Showcase & 3D',
      creator: 'You',
      updated_at_ms: r.updatedAt,
    }, 'recent');
  }

  // Only the local catalog can supply hosted games. Room feeds still require a public key.
  return [...map.values(), ...state.hostedGames];
}

function getFilteredItems(allItems) {
  const q = state.search.trim().toLowerCase();
  const cat = state.category;

  const filtered = allItems.filter((it) => {
    if (state.scope === 'live' && !it.is_live) return false;
    if (state.scope === 'cached' && !it.has_snapshot) return false;
    if (state.scope === 'multiplayer' && !it.multiplayer) return false;
    if (state.scope === 'mine' && !it.isMine) return false;
    if (cat !== 'All' && it.category !== cat) return false;
    if (q) {
      const hay = `${it.title} ${it.provider || it.room} ${it.description} ${it.creator} ${it.summary} ${it.category} ${it.tags.join(' ')} ${it.playUrl}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  // A relay refresh should preserve the current order of rotating game tiles.
  const tileOrder = new Map(Array.from(
    document.querySelectorAll('#games-container[data-game-row=""] > [data-game]'),
    (tile, index) => [tile.dataset.game, index],
  ));
  filtered.sort((a, b) => {
    if (state.sort === 'plays') {
      return (b.plays - a.plays) || (Number(b.is_live) - Number(a.is_live)) || (b.updated_at_ms - a.updated_at_ms);
    }
    if (state.sort === 'newest') {
      return (b.created_at_ms - a.created_at_ms);
    }
    if (state.sort === 'updated') {
      return (b.updated_at_ms - a.updated_at_ms);
    }
    if (tileOrder.has(a.slug) && tileOrder.has(b.slug)) {
      return tileOrder.get(a.slug) - tileOrder.get(b.slug);
    }
    return (
      (Number(b.is_live) - Number(a.is_live)) ||
      (Number(Boolean(b.screen)) - Number(Boolean(a.screen))) ||
      (Number(b.has_snapshot) - Number(a.has_snapshot)) ||
      (Number(b.verified) - Number(a.verified)) ||
      (b.players_online - a.players_online) ||
      (b.updated_at_ms - a.updated_at_ms)
    );
  });

  return filtered;
}

// ---------- Rendering ----------

function renderRelayBanner(allItems) {
  const dot = $('relay-dot');
  const txt = $('relay-status-text');
  const liveCount = allItems.filter((i) => i.is_live).length;
  const snapCount = allItems.filter((i) => i.has_snapshot).length;
  const onlinePlayers = Math.max(
    state.networkPlayers,
    allItems.reduce((acc, i) => acc + (i.players_online || 0), 0),
  );

  if (dot) {
    dot.className = `live-dot ${state.wsStatus === 'connected' ? 'ok' : state.wsStatus === 'error' ? 'err' : ''}`;
  }
  if (txt) {
    const connLabel = state.wsStatus === 'connected' ? 'Live Directory Connected' : 'Connecting to Relay...';
    const modeLabel = getRuntimeConfig().vpsActive ? 'VPS Relay' : 'Global Relay';
    txt.textContent = `${connLabel} · ${modeLabel} · ${allItems.length} playable links · ${liveCount} live · ${snapCount} snapshots · ${onlinePlayers} players online`;
  }
}

// The full screenshot is a play target. Room links retain their original tracking and chat.
function renderGame(it) {
  const title = esc(it.title);
  const url = esc(it.playUrl);
  const tracking = it.provider ? '' : `data-play-room="${esc(it.room)}" data-play-pk="${esc(it.pk)}"`;
  const context = it.provider ? `${it.creator} on ${it.provider}` : `${it.room} by ${it.creator}`;
  const badges = [
    it.is_live && 'live', it.has_snapshot && 'bolt', it.verified && 'verified',
    it.multiplayer && !it.provider && 'group', it.isMine && 'user',
  ].filter(Boolean).map(icon).join('');
  const image = it.provider
    ? `<img class="shot" src="${esc(it.screen)}" alt="" loading="lazy">
       <img class="cover-icon" src="${esc(it.icon)}" alt="" loading="lazy">`
    : icon(CATEGORY_ICONS[it.category] || 'cube');

  const game = it.provider ? `data-game="${esc(it.slug)}"` : '';
  const instantAttrs = it.embedUrl
    ? ` data-embed="${esc(it.embedUrl)}" data-playgama="${esc(it.playgamaUrl || '')}" data-title="${title}" data-icon="${esc(it.icon || '')}" data-screen="${esc(it.screen || '')}"`
    : '';
  return `<article ${game} class="game-card${it.is_live ? ' is-live' : ''}" aria-label="${title}">
    <a class="game-banner${it.provider ? ' hosted-banner' : ''}" href="${url}" ${tracking}${instantAttrs}
        aria-label="Play ${title}, ${esc(context)}" style="background:${pickBannerBg(it.slug || it.room)}">
      ${image}
      <span class="badges">${badges}</span>
      <span class="play-mark">${icon('play')}</span>
    </a>
    <button type="button" data-copy-url="${url}" aria-label="Copy link to ${title}">${icon('copy')}</button>
    ${it.collectiveUrl ? `<a class="chat" href="${esc(it.collectiveUrl)}" aria-label="Open ${title} in Build Together">${icon('rooms')}</a>` : ''}
  </article>`;
}

function resetFilters() {
  state.scope = 'all';
  state.category = 'All';
  state.search = '';
  state.sort = 'live';
  $('search-input').value = '';
  syncUrlQuery();
  render();
}

let lastVisibleItems = [];

function render() {
  const allItems = getMergedItems();
  renderRelayBanner(allItems);

  const visible = getFilteredItems(allItems);
  lastVisibleItems = visible;

  const container = $('games-container');
  const countLabel = $('visible-count-label');
  if (countLabel) {
    countLabel.textContent = `Showing ${visible.length} of ${allItems.length} playable link${allItems.length === 1 ? '' : 's'}`;
  }

  for (const [attr, value] of [['scope', state.scope], ['cat', state.category], ['sort', state.sort]]) {
    document.querySelectorAll(`[data-${attr}]`).forEach(btn => {
      btn.setAttribute('aria-pressed', String(btn.dataset[attr] === value));
    });
  }
  $('btn-view-grid').setAttribute('aria-pressed', String(state.view === 'grid'));
  $('btn-view-list').setAttribute('aria-pressed', String(state.view === 'list'));
  const filtered = state.category !== 'All' || state.scope !== 'all';
  $('filters-toggle').classList.toggle('has-filter', filtered || state.sort !== 'live');
  $('search-toggle').classList.toggle('has-filter', $('search').hidden && Boolean(state.search));
  // Keep explicit sort orders and filtered results stable.
  container.dataset.gameRow = filtered || state.search || state.sort !== 'live' ? 'fixed' : '';
  if (!visible.length) {
    const reset = filtered || state.search.trim();
    container.className = 'empty-state';
    container.innerHTML = `${icon(reset ? 'search' : 'game')}
      <span class="a11y-only">${reset ? 'No matching games' : 'No games available'}</span>
      <div>
        ${reset ? `<button type="button" id="btn-reset-filters" aria-label="Reset filters">${icon('reset')}</button>` : ''}
        <a href="../" aria-label="Return to studio">${icon('back')}</a>
      </div>`;
    $('btn-reset-filters')?.addEventListener('click', resetFilters);
    return;
  }
  container.className = state.view === 'list' ? 'games-list' : 'games-grid';
  container.innerHTML = visible.map(renderGame).join('');
}

// ---------- Data Loading & Realtime Watcher ----------

const watcher = new PlayableDirectoryWatcher({
  onStatus(st) {
    state.wsStatus = st;
    renderRelayBanner(getMergedItems());
  },
  onChange(items) {
    state.liveItems = items;
    render();
  },
});

async function loadCatalog() {
  const catalog = await fetch('./catalog.json', { cache: 'no-cache' })
    .then((r) => r.ok ? r.json() : null).catch(() => null);
  if (!catalog) return;
  if (Array.isArray(catalog.items)) state.catalogItems = catalog.items;
  if (Array.isArray(catalog.hostedGames)) {
    const clid = String(catalog.playgamaClid || '').trim();
    const qs = clid ? `?clid=${encodeURIComponent(clid)}` : '';
    state.hostedGames = catalog.hostedGames
      .filter((game) => game?.provider && /^[a-z0-9-]+$/.test(game.slug || ''))
      .map((game) => {
        const added = Date.parse(game.added) || 0;
        const embedUrl = game.provider === 'Playgama'
          ? `https://playgama.com/export/game/${game.slug}${qs}`
          : '';
        const playgamaUrl = game.provider === 'Playgama'
          ? `https://playgama.com/game/${game.slug}${qs}`
          : '';
        return {
          slug: game.slug, title: game.title, creator: game.creator, provider: game.provider,
          description: game.description, category: normalizeCategory(game.category),
          screen: game.screen || game.cover, icon: game.icon || game.cover,
          multiplayer: Boolean(game.multiplayer), tags: parseTags(game.tags),
          playUrl: new URL(`/play/${game.slug}/`, location.origin).href,
          embedUrl, playgamaUrl,
          is_live: false, verified: false, has_snapshot: false, isMine: false,
          players_online: 0, plays: 0, created_at_ms: added, updated_at_ms: added,
        };
      });
  }
  render();
}

async function refreshApiSources() {
  // Render the local catalog without waiting for the relay.
  const [dirRes, mpStatsRes] = await Promise.all([
    fetchPlayableDirectory(),
    fetch('/mp/v1/stats', { cache: 'no-store' }).then((r) => (r.ok ? r.json() : null)).catch(() => null),
    loadCatalog(),
  ]);

  if (dirRes.ok) {
    state.apiItems = dirRes.items;
  }
  if (mpStatsRes && mpStatsRes.ok) {
    state.networkPlayers = Number(mpStatsRes.active_players || 0);
  }
  state.savedItems = loadSavedPlayableLinks();
  state.recentRooms = loadRecentStudioRooms();
  render();
}

// ---------- Wire UI Events ----------

function wireUi() {
  $('cat-pills').innerHTML = ['All', ...PLAYABLE_CATEGORIES].map(category =>
    `<button type="button" data-cat="${esc(category)}" aria-label="${esc(category)}">
      ${icon(CATEGORY_ICONS[category] || 'cube')}</button>`
  ).join('');

  function setPanel(id, open) {
    $(id).hidden = !open;
    $(id + '-toggle').setAttribute('aria-expanded', String(open));
    if (id === 'search') $('search-toggle').classList.toggle('has-filter', !open && Boolean(state.search));
  }
  for (const id of ['search', 'filters']) {
    const trigger = $(id + '-toggle');
    trigger.addEventListener('click', () => {
      setPanel(id, $(id).hidden);
      if (id === 'search' && !$('search').hidden) $('search-input').focus();
    });
  }
  $('search-input').value = state.search;
  setPanel('search', Boolean(state.search));
  $('search-input').addEventListener('input', ev => {
    state.search = ev.target.value;
    syncUrlQuery();
    render();
  });
  $('close-search').addEventListener('click', () => {
    $('search-input').value = state.search = '';
    setPanel('search', false);
    $('search-toggle').focus();
    syncUrlQuery();
    render();
  });
  $('filters').addEventListener('click', ev => {
    const button = ev.target.closest('[data-cat],[data-scope],[data-sort]');
    if (!button) return;
    if (button.dataset.cat) state.category = button.dataset.cat;
    if (button.dataset.scope) state.scope = button.dataset.scope;
    if (button.dataset.sort) state.sort = button.dataset.sort;
    syncUrlQuery();
    render();
  });
  $('clear-filters').addEventListener('click', resetFilters);
  for (const view of ['grid', 'list']) {
    $('btn-view-' + view).addEventListener('click', () => {
      state.view = view;
      syncUrlQuery();
      render();
    });
  }

  $('btn-copy-all-links')?.addEventListener('click', async () => {
    if (!lastVisibleItems.length) {
      showToast('No playable links visible to copy', true);
      return;
    }
    const text = lastVisibleItems
      .map((it) => `${it.title} — ${it.playUrl}`)
      .join('\n');
    const ok = await copyText(text);
    showToast(ok ? `Copied ${lastVisibleItems.length} playable link${lastVisibleItems.length === 1 ? '' : 's'}` : 'Could not copy', !ok);
  });

  $('btn-refresh-list')?.addEventListener('click', async () => {
    await refreshApiSources();
    showToast('Refreshed playable directory');
  });

  $('games-container')?.addEventListener('click', async (ev) => {
    const copyBtn = ev.target.closest('[data-copy-url]');
    if (copyBtn) {
      const ok = await copyText(copyBtn.dataset.copyUrl);
      showToast(ok ? 'Copied playable link' : 'Clipboard failed', !ok);
      return;
    }

    const playLink = ev.target.closest('[data-play-room]');
    if (playLink) {
      recordPlayClick(playLink.dataset.playRoom, playLink.dataset.playPk);
    }
  });
}

// ---------- Boot ----------

wireUi();
render();
watcher.connect();
refreshApiSources();

resolveRuntimeConfig().then(() => {
  watcher.connect();
  refreshApiSources();
});

onRuntimeConfigUpgrade(() => {
  watcher.connect();
  refreshApiSources();
});

window.addEventListener('beforeunload', () => watcher.disconnect());
