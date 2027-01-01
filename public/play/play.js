// tunl.ac/play/ — Automatic Playable Links Directory
// Every AI-connected project on tunl.ac automatically appears here with zero manual publishing.
// Merges:
//   1. Real-time live AI-connected projects on wss://tunl.ac/ws (`realtime:live:DIRECTORY`)
//   2. Persistent directory + cached live snapshots (`GET /v1/playable` on Rust tunl-relay or Supabase)
//   3. Curated catalog and the Playgama import
//   4. User's own recent browser Studio projects (public `?mode=play` URLs only — NEVER private keys!)

import { gameMeta, loadPlaygamaGames, playgamaUrl } from './playgama.mjs';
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

const GH_STORAGE_KEY = 'tunl.ghGames';
const GH_HOST_RE = /^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?\.github\.io$/i;
const GH_SHORTHAND_RE = /^([a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?)\/([a-z0-9._-]+)(?:\/(.*))?$/i;

function normalizeGhUrl(raw) {
  if (window.tunlInstantPlayer?.normalizeGitHubPagesUrl) {
    return window.tunlInstantPlayer.normalizeGitHubPagesUrl(raw);
  }
  let input = String(raw || '').trim();
  if (!input) return null;
  const shortMatch = !input.includes('://') && !input.includes('.github.io') && GH_SHORTHAND_RE.exec(input);
  if (shortMatch) {
    const rest = shortMatch[3] ? shortMatch[3].replace(/^\/+/, '') : '';
    input = `https://${shortMatch[1].toLowerCase()}.github.io/${shortMatch[2]}/${rest}`;
  } else if (/^[a-z0-9-]+\.github\.io(?:\/|$)/i.test(input) || /^github\.com\//i.test(input)) {
    input = `https://${input}`;
  }
  let u;
  try { u = new URL(input); } catch { return null; }
  if (u.protocol === 'http:') u.protocol = 'https:';
  if (u.protocol !== 'https:' || u.username || u.password || u.port) return null;
  if (u.hostname.toLowerCase() === 'github.com' || u.hostname.toLowerCase() === 'www.github.com') {
    const parts = u.pathname.split('/').filter(Boolean);
    if (parts.length < 2) return null;
    const [owner, repo] = parts;
    if (!/^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$/i.test(owner) || !/^[a-z0-9._-]+$/i.test(repo)) return null;
    const isRoot = repo.toLowerCase() === `${owner.toLowerCase()}.github.io`;
    u = new URL(isRoot ? `https://${owner.toLowerCase()}.github.io/` : `https://${owner.toLowerCase()}.github.io/${repo}/`);
  }
  return GH_HOST_RE.test(u.hostname) ? u.href : null;
}

function makeGhEntry(ghUrl, customTitle) {
  const u = new URL(ghUrl);
  const owner = u.hostname.replace(/\.github\.io$/i, '');
  const seg = u.pathname.split('/').filter(Boolean)[0] || owner;
  const title = cleanText(customTitle || seg.replace(/[-_]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()), 80);
  const now = Date.now();
  return {
    slug: `gh-${owner}-${seg}`.toLowerCase().replace(/[^a-z0-9-]+/g, '-').slice(0, 60),
    title,
    creator: owner,
    provider: 'GitHub Pages',
    description: `GitHub Pages game hosted at ${u.hostname}`,
    category: 'Showcase & 3D',
    screen: '',
    icon: '',
    multiplayer: false,
    tags: ['github-pages', owner],
    playUrl: new URL(`/play/gh/?url=${encodeURIComponent(ghUrl)}`, location.origin).href,
    embedUrl: ghUrl,
    externalUrl: ghUrl,
    userGh: true,
    is_live: false,
    verified: false,
    has_snapshot: false,
    isMine: true,
    players_online: 0,
    plays: 0,
    created_at_ms: now,
    updated_at_ms: now,
  };
}

function loadSavedGhGames() {
  try {
    const raw = JSON.parse(localStorage.getItem(GH_STORAGE_KEY) || '[]');
    if (!Array.isArray(raw)) return [];
    const seen = new Set();
    const out = [];
    for (const item of raw) {
      const url = normalizeGhUrl(item?.url || item);
      if (!url || seen.has(url)) continue;
      seen.add(url);
      const entry = makeGhEntry(url, item?.title);
      if (item?.addedAt) entry.created_at_ms = entry.updated_at_ms = Number(item.addedAt) || entry.updated_at_ms;
      out.push(entry);
    }
    return out;
  } catch {
    return [];
  }
}

function saveGhGame(ghUrl, title) {
  const list = loadSavedGhGames().filter((g) => g.embedUrl !== ghUrl);
  const entry = makeGhEntry(ghUrl, title);
  list.unshift(entry);
  try {
    localStorage.setItem(GH_STORAGE_KEY, JSON.stringify(
      list.slice(0, 24).map((g) => ({ url: g.embedUrl, title: g.title, addedAt: g.created_at_ms })),
    ));
  } catch {}
  state.savedGhGames = list.slice(0, 24);
  return entry;
}

function removeSavedGhGame(ghUrl) {
  const next = state.savedGhGames.filter((g) => g.embedUrl !== ghUrl);
  state.savedGhGames = next;
  try {
    localStorage.setItem(GH_STORAGE_KEY, JSON.stringify(
      next.map((g) => ({ url: g.embedUrl, title: g.title, addedAt: g.created_at_ms })),
    ));
  } catch {}
}

// ---------- State ----------

const initParams = new URLSearchParams(location.search);
const PAGE_SIZE = 24;

const state = {
  apiItems: [],
  liveItems: [],
  catalogItems: [],
  hostedGames: [],
  library: [],
  page: Math.max(1, Math.floor(Number(initParams.get('page'))) || 1),
  savedGhGames: loadSavedGhGames(),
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
    if (state.page > 1) qp.set('page', state.page);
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

  // Merge catalog hosted games + user's saved GitHub Pages games (deduped by embedUrl).
  const hostedEmbeds = new Set(state.hostedGames.map((g) => g.embedUrl).filter(Boolean));
  const extraGh = state.savedGhGames.filter((g) => !hostedEmbeds.has(g.embedUrl));
  return [...map.values(), ...state.hostedGames, ...extraGh, ...state.library];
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
      const hay = it.searchText || `${it.title} ${it.provider || it.room} ${it.description} ${it.creator} ${it.summary} ${it.category} ${it.tags.join(' ')} ${it.playUrl}`.toLowerCase();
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
    // Keep the bulk import below Tunl projects, saved GitHub links and featured games.
    if (a.imported || b.imported) return Number(!!a.imported) - Number(!!b.imported);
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
  const context = it.imported ? 'Playgama' : it.provider ? `${it.creator} on ${it.provider}` : `${it.room} by ${it.creator}`;
  const badges = [
    it.is_live && 'live', it.has_snapshot && 'bolt', it.verified && 'verified',
    it.multiplayer && !it.provider && 'group', it.isMine && 'user',
  ].filter(Boolean).map(icon).join('');
  const image = it.provider && it.screen
    ? `<img class="shot" src="${esc(it.screen)}" alt="" loading="lazy">
       ${it.icon ? `<img class="cover-icon" src="${esc(it.icon)}" alt="" loading="lazy">` : ''}`
    : `${icon(it.provider === 'GitHub Pages' ? 'links' : (CATEGORY_ICONS[it.category] || 'cube'))}${it.provider ? `<span class="gh-label">${title}</span>` : ''}`;

  const game = it.provider && !it.userGh && !it.imported ? `data-game="${esc(it.slug)}"` : '';
  const activity = it.provider === 'Playgama' ? `data-activity="${esc(it.slug)}"` : '';
  const instantAttrs = it.embedUrl
    ? ` data-slug="${esc(it.slug)}" data-embed="${esc(it.embedUrl)}" data-external="${esc(it.externalUrl || it.playgamaUrl || it.embedUrl)}" data-share="${url}" data-title="${title}" data-icon="${esc(it.icon || '')}" data-screen="${esc(it.screen || '')}"`
    : '';
  return `<article ${game} ${activity} class="game-card${it.is_live ? ' is-live' : ''}" aria-label="${title}">
    <a class="game-banner${it.provider ? ' hosted-banner' : ''}" href="${url}" ${tracking}${instantAttrs}
        aria-label="Play ${title}, ${esc(context)}" style="background:${pickBannerBg(it.slug || it.room)}">
      ${image}
      <span class="badges">${badges}</span>
      <span class="play-mark">${icon('play')}</span>
    </a>
    <button type="button" data-copy-url="${url}" aria-label="Copy link to ${title}">${icon('copy')}</button>
    ${it.userGh ? `<button type="button" class="remove-gh" data-remove-gh="${esc(it.embedUrl)}" aria-label="Remove ${title}">${icon('x')}</button>` : ''}
    ${it.collectiveUrl ? `<a class="chat" href="${esc(it.collectiveUrl)}" aria-label="Open ${title} in Build Together">${icon('rooms')}</a>` : ''}
  </article>`;
}

function resetFilters() {
  state.page = 1;
  state.scope = 'all';
  state.category = 'All';
  state.search = '';
  state.sort = 'live';
  $('search-input').value = '';
  syncUrlQuery();
  render();
}

let lastVisibleItems = [];

function renderPagination(total) {
  const pages = Math.ceil(total / PAGE_SIZE);
  const page = Math.min(state.page, pages || 1);
  for (const nav of document.querySelectorAll('.game-pages')) {
    nav.hidden = pages <= 1;
    if (nav.hidden) continue;
    const picker = nav.querySelector('select');
    if (picker.dataset.total !== String(total)) {
      picker.dataset.total = total;
      picker.replaceChildren(...Array.from({ length: pages }, (_, i) => {
        const start = i * PAGE_SIZE + 1;
        const end = Math.min(total, (i + 1) * PAGE_SIZE);
        return new Option(`${start}–${end} of ${total.toLocaleString()}`, String(i + 1));
      }));
    }
    picker.value = String(page);
    nav.querySelector('[data-prev]').disabled = page === 1;
    nav.querySelector('[data-next]').disabled = page === pages;
  }
  return (page - 1) * PAGE_SIZE;
}

function render() {
  const allItems = getMergedItems();
  renderRelayBanner(allItems);

  const filteredItems = getFilteredItems(allItems);
  const start = renderPagination(filteredItems.length);
  const visible = filteredItems.slice(start, start + PAGE_SIZE);
  lastVisibleItems = visible;

  const container = $('games-container');
  const countLabel = $('visible-count-label');
  if (countLabel) {
    countLabel.textContent = visible.length ? `Showing ${start + 1}–${start + visible.length} of ${filteredItems.length} games` : 'No games found';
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

const genres = [
  ['Shooter', ['shooting', 'gun', 'first-person-shooter', 'sniper']],
  ['Racing & Drift', ['racing', 'driving', 'car', 'drifting']],
  ['Parkour & Rage', ['obby', 'parkour', 'runner', 'running', 'platform']],
  ['Puzzle', ['puzzle', 'matching', 'logic', 'merge', 'brain', 'match-3']],
  ['Arena & PvP', ['fighting', 'pvp', 'arena', 'battle-royale']],
  ['Co-op & Party', ['multiplayer', 'two-player', 'co-op', 'party']],
  ['Sandbox & World', ['sandbox', 'simulation', 'crafting', 'tycoon']],
];

function directoryGame(game, clid) {
  const meta = gameMeta(game, clid);
  if (!meta || !Array.isArray(game.tags)) return null;
  const { slug, title, tags } = game;
  const category = genres.find(([, names]) => names.some(name => tags.includes(name)))?.[0] || 'Showcase & 3D';
  return {
    slug, title, tags, category, provider: 'Playgama', imported: true,
    screen: meta.screen, icon: meta.icon, embedUrl: meta.embed, externalUrl: meta.externalUrl,
    playUrl: meta.shareUrl,
    multiplayer: tags.some(tag => ['multiplayer', 'two-player', 'pvp', 'co-op'].includes(tag)),
    searchText: `${title} ${slug} Playgama ${category} ${tags.join(' ')} ${meta.shareUrl}`.toLowerCase(),
    is_live: false, verified: false, has_snapshot: false, isMine: false,
    players_online: 0, plays: 0, created_at_ms: 0, updated_at_ms: 0,
  };
}

const HACKATHON_SUBMISSIONS_URL = 'https://raw.githubusercontent.com/sootboot12-hub/tunl-hack/main/submissions.json';

async function loadCatalog(refresh = false) {
  const library = loadPlaygamaGames(refresh).catch(() => null);
  const hackPromise = fetch(HACKATHON_SUBMISSIONS_URL, { cache: 'no-cache' })
    .then((r) => r.ok ? r.json() : null).catch(() => null);
  const catalog = await fetch('./catalog.json', { cache: 'no-cache' })
    .then((r) => r.ok ? r.json() : null).catch(() => null);
  const clid = String(catalog?.playgamaClid || '').trim();
  if (Array.isArray(catalog?.items)) state.catalogItems = catalog.items;
  if (Array.isArray(catalog?.hostedGames)) {
    const qs = clid ? `?clid=${encodeURIComponent(clid)}` : '';
    state.hostedGames = catalog.hostedGames
      .filter((game) => game?.provider && /^[a-z0-9-]+$/.test(game.slug || ''))
      .map((game) => {
        const added = Date.parse(game.added) || 0;
        let embedUrl = '';
        let externalUrl = '';
        if (game.provider === 'Playgama') {
          const base = playgamaUrl(game.slug);
          if (!base) return null;
          embedUrl = base + qs;
          externalUrl = `https://playgama.com/game/${game.slug}${qs}`;
        } else if (game.provider === 'GitHub Pages') {
          embedUrl = normalizeGhUrl(game.url || game.embedUrl || '') || '';
          externalUrl = game.sourceUrl || embedUrl;
        }
        if (!embedUrl) return null;
        return {
          slug: game.slug, title: game.title, creator: game.creator, provider: game.provider,
          description: game.description, category: normalizeCategory(game.category),
          screen: game.screen || game.cover || '', icon: game.icon || game.cover || '',
          multiplayer: Boolean(game.multiplayer), tags: parseTags(game.tags),
          playUrl: new URL(`/play/${game.slug}/`, location.origin).href,
          embedUrl, externalUrl,
          is_live: false, verified: false, has_snapshot: false, isMine: false,
          players_online: 0, plays: 0, created_at_ms: added, updated_at_ms: added,
        };
      })
      .filter(Boolean);
  }
  const hackData = await hackPromise;
  if (Array.isArray(hackData?.games)) {
    const seenSlugs = new Set(state.hostedGames.map((g) => g.slug));
    const seenEmbeds = new Set(state.hostedGames.map((g) => g.embedUrl));
    for (const game of hackData.games) {
      const slug = String(game?.slug || '').trim().toLowerCase();
      const embedUrl = normalizeGhUrl(game?.url || '') || '';
      if (!/^[a-z0-9-]+$/.test(slug) || !embedUrl || seenSlugs.has(slug) || seenEmbeds.has(embedUrl)) continue;
      const added = Date.parse(game.submittedAt) || 0;
      const externalUrl = /^https:\/\/github\.com\//i.test(game?.sourceUrl || '') ? game.sourceUrl : embedUrl;
      state.hostedGames.push({
        slug,
        title: cleanText(game.title || slug, 80),
        creator: cleanText(game.creator || 'Creator', 40),
        provider: 'GitHub Pages',
        description: cleanText(game.description || '', 240),
        category: normalizeCategory(game.category),
        screen: /^https:\/\//i.test(game.screen || '') ? game.screen : '',
        icon: /^https:\/\//i.test(game.icon || '') ? game.icon : '',
        multiplayer: Boolean(game.multiplayer),
        tags: parseTags([...(Array.isArray(game.tags) ? game.tags : []), 'hackathon']),
        playUrl: new URL(`/play/gh/?url=${encodeURIComponent(embedUrl)}`, location.origin).href,
        embedUrl,
        externalUrl,
        is_live: false, verified: false, has_snapshot: false, isMine: false,
        players_online: 0, plays: 0, created_at_ms: added, updated_at_ms: added,
      });
      seenSlugs.add(slug);
      seenEmbeds.add(embedUrl);
    }
  }
  render();
  const games = await library;
  if (games) {
    const featured = new Set(state.hostedGames.map(g => g.slug));
    state.library = games.filter(g => !featured.has(g.slug)).map(g => directoryGame(g, clid)).filter(Boolean);
    render();
  }
  $('library-status').textContent = games ? '' : 'Could not refresh the game library. Try Refresh games in Filters.';
}

function launchSharedGame() {
  const slug = initParams.get('game');
  if (!slug || initParams.has('gh') || document.querySelector('#pg-instant-player[open]')) return;
  const game = [...state.hostedGames, ...state.library].find(g => g.slug === slug && (g.provider === 'Playgama' || g.provider === 'GitHub Pages'));
  if (!game) {
    $('library-status').textContent = 'This game is unavailable. Choose another game below.';
    return;
  }
  // Restore the directory URL beneath the player for browser Back or Escape.
  syncUrlQuery();
  window.tunlInstantPlayer.openGame({
    slug, title: game.title, icon: game.icon, screen: game.screen,
    embed: game.embedUrl, shareUrl: game.playUrl, externalUrl: game.externalUrl,
  });
}

async function refreshApiSources() {
  const [dirRes, mpStatsRes] = await Promise.all([
    fetchPlayableDirectory(),
    fetch('/mp/v1/stats', { cache: 'no-store' }).then((r) => (r.ok ? r.json() : null)).catch(() => null),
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
  const pages = document.querySelector('.game-pages');
  $('games-container').after(pages.cloneNode(true));
  for (const nav of document.querySelectorAll('.game-pages')) {
    const picker = nav.querySelector('select');
    const go = page => {
      state.page = page;
      syncUrlQuery();
      render();
      window.scrollTo({ top: 0, behavior: 'instant' });
      pages.querySelector('select').focus({ preventScroll: true });
    };
    picker.addEventListener('change', () => go(Number(picker.value)));
    nav.querySelector('[data-prev]').addEventListener('click', () => go(Number(picker.value) - 1));
    nav.querySelector('[data-next]').addEventListener('click', () => go(Number(picker.value) + 1));
  }
  $('cat-pills').innerHTML = ['All', ...PLAYABLE_CATEGORIES].map(category =>
    `<button type="button" data-cat="${esc(category)}" aria-label="${esc(category)}">
      ${icon(CATEGORY_ICONS[category] || 'cube')}</button>`
  ).join('');

  function setPanel(id, open) {
    const el = $(id);
    const btn = $(id === 'gh-bar' ? 'gh-toggle' : `${id}-toggle`);
    if (!el || !btn) return;
    el.hidden = !open;
    btn.setAttribute('aria-expanded', String(open));
    if (id === 'search') $('search-toggle').classList.toggle('has-filter', !open && Boolean(state.search));
  }
  for (const id of ['gh-bar', 'search', 'filters']) {
    const trigger = $(id === 'gh-bar' ? 'gh-toggle' : `${id}-toggle`);
    trigger?.addEventListener('click', () => {
      setPanel(id, $(id).hidden);
      if (id === 'search' && !$('search').hidden) $('search-input').focus();
      if (id === 'gh-bar' && !$('gh-bar').hidden) $('gh-input').focus();
    });
  }
  $('close-gh')?.addEventListener('click', () => {
    $('gh-input').value = '';
    setPanel('gh-bar', false);
    $('gh-toggle').focus();
  });
  $('gh-bar')?.addEventListener('submit', (ev) => {
    ev.preventDefault();
    const ghUrl = normalizeGhUrl($('gh-input').value);
    if (!ghUrl) {
      showToast('Enter a valid https://user.github.io/... link or user/repo', true);
      return;
    }
    const entry = saveGhGame(ghUrl);
    $('gh-input').value = '';
    setPanel('gh-bar', false);
    render();
    if (window.tunlInstantPlayer?.openGame) {
      window.tunlInstantPlayer.openGame({
        slug: entry.slug,
        embed: entry.embedUrl,
        externalUrl: entry.externalUrl,
        shareUrl: entry.playUrl,
        title: entry.title,
      });
    } else {
      location.href = entry.playUrl;
    }
  });
  $('search-input').value = state.search;
  setPanel('search', Boolean(state.search));
  $('search-input').addEventListener('input', ev => {
    state.page = 1;
    state.search = ev.target.value;
    syncUrlQuery();
    render();
  });
  $('close-search').addEventListener('click', () => {
    state.page = 1;
    $('search-input').value = state.search = '';
    setPanel('search', false);
    $('search-toggle').focus();
    syncUrlQuery();
    render();
  });
  $('filters').addEventListener('click', ev => {
    const button = ev.target.closest('[data-cat],[data-scope],[data-sort]');
    if (!button) return;
    state.page = 1;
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
    await Promise.all([refreshApiSources(), loadCatalog(true)]);
    if (!$('library-status').textContent) showToast('Refreshed playable directory');
  });

  $('games-container')?.addEventListener('click', async (ev) => {
    const removeBtn = ev.target.closest('[data-remove-gh]');
    if (removeBtn) {
      removeSavedGhGame(removeBtn.dataset.removeGh);
      render();
      showToast('Removed GitHub Pages game');
      return;
    }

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
// Don't flash the directory behind an incoming game link while resolving its slug.
const directory = document.querySelector('main');
if (initParams.has('game')) directory.hidden = true;
loadCatalog().then(launchSharedGame).finally(() => { directory.hidden = false; });
watcher.connect();
refreshApiSources();

const directGh = normalizeGhUrl(initParams.get('gh') || '');
if (directGh) {
  const entry = saveGhGame(directGh, initParams.get('title') || '');
  render();
  const launchDirect = () => {
    if (window.tunlInstantPlayer?.openGame) {
      window.tunlInstantPlayer.openGame({
        slug: entry.slug,
        embed: entry.embedUrl,
        externalUrl: entry.externalUrl,
        shareUrl: entry.playUrl,
        title: entry.title,
      });
    } else {
      location.href = entry.playUrl;
    }
  };
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', launchDirect, { once: true });
  } else {
    launchDirect();
  }
}

resolveRuntimeConfig().then(() => {
  watcher.connect();
  refreshApiSources();
});

onRuntimeConfigUpgrade(() => {
  watcher.connect();
  refreshApiSources();
});

window.addEventListener('beforeunload', () => watcher.disconnect());
