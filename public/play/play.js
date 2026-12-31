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

function relTime(ms) {
  const num = Number(ms || 0);
  if (!Number.isFinite(num) || num <= 0) return 'recently';
  const diff = Math.max(0, Math.round((Date.now() - num) / 1000));
  if (diff < 15) return 'just now';
  if (diff < 60) return `${diff}s ago`;
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  return `${Math.floor(diff / 86400)}d ago`;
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

function catClass(cat) {
  if (cat === 'Racing & Drift' || cat === 'Parkour & Rage') return 'cat-tag cyan';
  if (cat === 'Arena & PvP' || cat === 'Co-op & Party') return 'cat-tag green';
  if (cat === 'Sandbox & World' || cat === 'Shooter') return 'cat-tag amber';
  return 'cat-tag';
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
  el.textContent = msg;
  el.className = `play-toast${isError ? ' err' : ''}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), 3200);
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
    return (
      (Number(b.is_live) - Number(a.is_live)) ||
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
    txt.textContent = `${connLabel} · ${modeLabel} · ${allItems.length} playable link${allItems.length === 1 ? '' : 's'}`;
  }

  if ($('stat-total')) $('stat-total').textContent = String(allItems.length);
  if ($('stat-live')) $('stat-live').textContent = String(liveCount);
  if ($('stat-cached')) $('stat-cached').textContent = String(snapCount);
  if ($('stat-players')) $('stat-players').textContent = String(onlinePlayers);

  if ($('cnt-all')) $('cnt-all').textContent = String(allItems.length);
  if ($('cnt-live')) $('cnt-live').textContent = String(liveCount);
  if ($('cnt-cached')) $('cnt-cached').textContent = String(snapCount);
  if ($('cnt-mp')) $('cnt-mp').textContent = String(allItems.filter((i) => i.multiplayer).length);
  if ($('cnt-mine')) $('cnt-mine').textContent = String(allItems.filter((i) => i.isMine).length);
}

function roomTracking(it) {
  return it.provider ? '' : `data-play-room="${esc(it.room)}" data-play-pk="${esc(it.pk)}"`;
}

function renderCardHtml(it) {
  const shortUrl = it.provider
    ? `tunl.ac/play/${it.slug}/`
    : `tunl.ac/?room=${it.room}&pk=${it.pk.slice(0, 10)}…&mode=play`;
  const statusBadge = it.provider
    ? `<span class="badge-pill">${esc(it.provider)}</span>`
    : it.is_live
      ? `<span class="badge-pill live"><span class="live-dot ok"></span>LIVE${it.players_online > 1 ? ` · ${it.players_online}` : ''}</span>`
      : it.has_snapshot
        ? `<span class="badge-pill snap">⚡ Instant Snapshot</span>`
        : it.isMine
          ? `<span class="badge-pill mine">Your Project</span>`
          : `<span class="badge-pill">Playable Link</span>`;

  const rightBadge = it.verified
    ? `<span class="badge-pill verified" title="Cryptographically signed with room P-256 host key">✓ Verified</span>`
    : it.multiplayer
      ? `<span class="badge-pill snap">MP</span>`
      : '';

  const tagsHtml = (it.tags || []).slice(0, 4).map((t) => `<span class="tag-chip">#${esc(t)}</span>`).join('');

  const banner = it.provider
    ? `<a class="game-banner hosted-banner" href="${esc(it.playUrl)}" aria-label="Play ${esc(it.title)}">
        <img src="${esc(it.cover)}" alt="" loading="lazy" />
        <div class="banner-top">${statusBadge}${rightBadge}</div>
      </a>`
    : `<div class="game-banner" style="background:${pickBannerBg(it.room + it.category)}">
        <div class="banner-top">
          ${statusBadge}
          ${rightBadge}
        </div>
        <div class="banner-bottom">
          <span class="room-code-chip">${esc(it.room)}</span>
          ${it.version > 0 ? `<span class="room-code-chip">v${it.version}</span>` : ''}
        </div>
      </div>`;

  return `<article class="game-card${it.is_live ? ' is-live' : ''}">
    ${banner}
    <div class="game-body">
      <div class="game-meta-row">
        <span class="${catClass(it.category)}">${esc(it.category)}</span>
        <span>${esc(it.creator)}</span>
        <span>·</span>
        <span>${esc(relTime(it.updated_at_ms))}</span>
        ${it.plays > 0 ? `<span>· ${it.plays} play${it.plays === 1 ? '' : 's'}</span>` : ''}
      </div>
      <h3 class="game-title">${esc(it.title)}</h3>
      <p class="game-desc">${esc(it.description || it.summary || 'AI-connected 3D game on tunl.ac — click Play Now to jump straight into the world.')}</p>
      ${tagsHtml ? `<div class="game-tags">${tagsHtml}</div>` : ''}
      <div class="game-url-line" title="${esc(it.playUrl)}">
        <span class="game-url-text">${esc(shortUrl)}</span>
      </div>
      <div class="game-actions">
        <a class="btn-sm primary btn-play-main" href="${esc(it.playUrl)}" ${roomTracking(it)}>Play Now →</a>
        <button class="btn-sm" type="button" data-copy-url="${esc(it.playUrl)}">Copy</button>
        ${it.collectiveUrl ? `<a class="btn-sm" href="${esc(it.collectiveUrl)}" title="Open in Build Together mode">Chat</a>` : ''}
      </div>
    </div>
  </article>`;
}

function renderListRowHtml(it) {
  const statusPill = it.provider
    ? `<span class="badge-pill">${esc(it.provider)}</span>`
    : it.is_live
      ? `<span class="badge-pill live"><span class="live-dot ok"></span>LIVE${it.players_online > 1 ? ` (${it.players_online})` : ''}</span>`
      : it.has_snapshot
        ? `<span class="badge-pill snap">⚡ Cached</span>`
        : it.isMine
          ? `<span class="badge-pill mine">Mine</span>`
          : `<span class="badge-pill">Link</span>`;

  return `<div class="list-row">
    <div class="list-row-info">
      <div class="list-row-head">
        ${statusPill}
        <span class="list-row-title">${esc(it.title)}</span>
        <span class="${catClass(it.category)}">${esc(it.category)}</span>
        ${it.verified ? `<span class="badge-pill verified">✓ Verified</span>` : ''}
        ${it.multiplayer ? `<span class="badge-pill snap">MP</span>` : ''}
      </div>
      <div class="list-row-sub">${it.room ? `${esc(it.room)} · ` : ''}${esc(it.creator)} · ${esc(relTime(it.updated_at_ms))}${it.description ? ` — ${esc(it.description)}` : ''}</div>
    </div>
    <div class="list-row-url" title="${esc(it.playUrl)}">
      <a href="${esc(it.playUrl)}" ${roomTracking(it)}>${esc(it.playUrl)}</a>
    </div>
    <div class="list-row-actions">
      <a class="btn-sm primary" href="${esc(it.playUrl)}" ${roomTracking(it)}>Play →</a>
      <button class="btn-sm" type="button" data-copy-url="${esc(it.playUrl)}">Copy Link</button>
    </div>
  </div>`;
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

  document.querySelectorAll('[data-scope]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.scope === state.scope);
  });
  document.querySelectorAll('[data-cat]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.cat === state.category);
  });
  $('btn-view-grid')?.classList.toggle('active', state.view === 'grid');
  $('btn-view-list')?.classList.toggle('active', state.view === 'list');

  if (!container) return;

  if (visible.length === 0) {
    const isFiltered = state.search.trim() || state.category !== 'All' || state.scope !== 'all';
    container.className = '';
    container.innerHTML = `<div class="empty-state">
      <h3>${isFiltered ? 'No matching playable links' : 'No AI-connected projects live yet'}</h3>
      <p>${
        isFiltered
          ? 'Try clearing your search or switching back to All Playable links.'
          : 'Open the tunl.ac 3D Studio and connect any AI agent (Claude Code, Cursor, Codex, Antigravity) or API key—your project will automatically appear here as a playable link.'
      }</p>
      <div class="empty-actions">
        ${isFiltered ? '<button id="btn-reset-filters" class="btn-ghost" type="button">Reset Filters</button>' : ''}
        <a class="btn-cta" href="../">Open Studio &amp; Connect AI →</a>
      </div>
    </div>`;

    $('btn-reset-filters')?.addEventListener('click', () => {
      state.scope = 'all';
      state.category = 'All';
      state.search = '';
      if ($('search-input')) $('search-input').value = '';
      syncUrlQuery();
      render();
    });
    return;
  }

  if (state.view === 'list') {
    container.className = 'games-list';
    container.innerHTML = visible.map(renderListRowHtml).join('');
  } else {
    container.className = 'games-grid';
    container.innerHTML = visible.map(renderCardHtml).join('');
  }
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
    state.hostedGames = catalog.hostedGames
      .filter((game) => game?.provider && /^[a-z0-9-]+$/.test(game.slug || ''))
      .map((game) => {
        const added = Date.parse(game.added) || 0;
        return {
          slug: game.slug, title: game.title, creator: game.creator, provider: game.provider,
          description: game.description, cover: game.cover, category: normalizeCategory(game.category),
          multiplayer: Boolean(game.multiplayer), tags: parseTags(game.tags),
          playUrl: new URL(`/play/${game.slug}/`, location.origin).href,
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
  const catWrap = $('cat-pills');
  if (catWrap) {
    const allCats = ['All', ...PLAYABLE_CATEGORIES];
    catWrap.innerHTML = allCats
      .map((c) => `<button class="cat-pill${c === state.category ? ' active' : ''}" type="button" data-cat="${esc(c)}">${esc(c)}</button>`)
      .join('');
    catWrap.addEventListener('click', (ev) => {
      const btn = ev.target.closest('[data-cat]');
      if (!btn) return;
      state.category = btn.dataset.cat;
      syncUrlQuery();
      render();
    });
  }

  if ($('search-input')) $('search-input').value = state.search;
  if ($('sort-select')) $('sort-select').value = state.sort;

  document.querySelectorAll('[data-scope]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.scope = btn.dataset.scope;
      syncUrlQuery();
      render();
    });
  });

  $('search-input')?.addEventListener('input', (ev) => {
    state.search = ev.target.value || '';
    syncUrlQuery();
    render();
  });
  $('sort-select')?.addEventListener('change', (ev) => {
    state.sort = ev.target.value || 'live';
    syncUrlQuery();
    render();
  });

  $('btn-view-grid')?.addEventListener('click', () => {
    state.view = 'grid';
    syncUrlQuery();
    render();
  });
  $('btn-view-list')?.addEventListener('click', () => {
    state.view = 'list';
    syncUrlQuery();
    render();
  });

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
      const prev = copyBtn.textContent;
      copyBtn.textContent = ok ? 'Copied ✓' : 'Failed';
      showToast(ok ? 'Copied playable link' : 'Clipboard failed', !ok);
      setTimeout(() => { copyBtn.textContent = prev; }, 1400);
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
