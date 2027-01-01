import { playgamaUrl } from './playgama.mjs';
import { launchLabel, newLaunch, summarizeActivity } from './game-activity.mjs';

// GitHub Pages and the relay deploy independently. Only send launches once
// the production relay advertises this feature. The Node preview has its own API.
async function activityUrl() {
  if (location.hostname !== 'tunl.ac') return '/a2a/v1/game-activity';
  const { DEFAULT_COORD_API_BASE } = await import('../live/runtime-config.js');
  const res = await fetch(`${DEFAULT_COORD_API_BASE}/v1/health`, {
    credentials: 'omit', referrerPolicy: 'no-referrer', signal: AbortSignal.timeout?.(6000),
  });
  if (!res.ok || !(await res.json()).features?.includes('game-activity')) return null;
  return `${DEFAULT_COORD_API_BASE}/v1/game-activity`;
}
const activityReady = activityUrl().catch(() => null);

const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
let totals = new Map();
let day = '';
let lastUpdate = 0;
let requestNumber = 0;
let applied = 0;

function paintBadges() {
  for (const tile of document.querySelectorAll('a[data-game], [data-activity]')) {
    const slug = tile.dataset.activity || tile.dataset.game;
    if (!tile.dataset.activity && tile.dataset.embed?.split('?')[0] !== playgamaUrl(slug)) continue;
    const link = tile.matches('a') ? tile : tile.querySelector('a.game-banner');
    if (!link) continue;
    const item = totals.get(slug);
    let badge = tile.querySelector(':scope > .t-badge');
    if (!item) {
      if (badge) {
        badge.remove();
        link.removeAttribute('aria-description');
        link.title = link.dataset.badgeTitle || '';
      }
      continue;
    }
    const marker = item.leader ? '#1' : item.trending ? '🔥' : '';
    const previous = Number(badge?.dataset.count);
    if (previous === item.count && badge.dataset.marker === marker) continue;
    if (!badge) {
      badge = document.createElement('span');
      badge.className = 't-badge';
      badge.setAttribute('aria-hidden', 'true');
      badge.innerHTML = '<span class="t-badge-dot"></span><span class="t-badge-mark"></span>';
      tile.append(badge);
      link.dataset.badgeTitle = link.title;
    }
    badge.dataset.count = String(item.count);
    badge.dataset.marker = marker;
    const dot = badge.firstElementChild;
    dot.textContent = launchLabel(item.count);
    dot.classList.toggle('compact', dot.textContent.length > 3);
    badge.lastElementChild.textContent = marker;
    const note = item.leader ? ' · Most launched today' : item.trending ? ' · Trending' : '';
    const description = `${item.count.toLocaleString()} ${item.count === 1 ? 'launch' : 'launches'} today on Tunl (UTC)${note}`;
    link.setAttribute('aria-description', description);
    link.title = [link.dataset.badgeTitle, description].filter(Boolean).join(' · ');
    if (item.count > previous && !reducedMotion.matches) {
      dot.animate?.([{ transform: 'scale(.86)' }, { transform: 'scale(1.12)' }, { transform: 'scale(1)' }], { duration: 260 });
    }
  }
}

export function watchBadges(group) {
  const observer = new MutationObserver(paintBadges);
  observer.observe(group, { childList: true });
  paintBadges();
  return () => observer.disconnect();
}

async function updateActivity(slug) {
  const request = ++requestNumber;
  try {
    const endpoint = await activityReady;
    if (!endpoint) return;
    const launch = slug && newLaunch(slug);
    if (slug && !launch) return;
    const response = await fetch(endpoint, {
      cache: 'no-store',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      signal: AbortSignal.timeout?.(10000),
      ...(launch && {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(launch), keepalive: true,
      }),
    });
    if (!response.ok) return;
    const snapshot = await response.json();
    if (request < applied || !snapshot?.counts || !/^\d{4}-\d{2}-\d{2}$/.test(snapshot.day)) return;
    applied = request;
    day = snapshot.day;
    lastUpdate = Date.now();
    totals = summarizeActivity(snapshot);
    paintBadges();
  } catch { /* Launching a game never depends on analytics. */ }
}

export function recordLaunch(meta) {
  const base = playgamaUrl(meta.slug);
  if (!base || meta.embed?.split('?')[0] !== base || !crypto.randomUUID) return;
  updateActivity(meta.slug);
}

function refresh() {
  if (document.hidden) return;
  if (day !== new Date().toISOString().slice(0, 10) || Date.now() - lastUpdate > 120000) {
    totals.clear();
    paintBadges();
  }
  updateActivity();
}

const row = document.querySelector('[data-game-row]');
if (row) watchBadges(row);
document.addEventListener('visibilitychange', refresh);
setInterval(refresh, 60000);
refresh();

(() => {
  const group = row;
  if (!group) return;
  const reduced = reducedMotion;
  const hover = matchMedia('(hover: hover)');
  const rotationMs = 8000;
  let rotateAfter = performance.now() + rotationMs;
  function rotate() {
    if (document.hidden || reduced.matches || group.dataset.gameRow === 'fixed' ||
        performance.now() < rotateAfter || group.matches(':focus-within, :active') ||
        (hover.matches && group.matches(':hover')) || document.querySelector('dialog[open]')) return;
    const tiles = [...group.querySelectorAll(':scope > [data-game]:not([hidden])')];
    if (tiles.length < 2 || !group.getClientRects().length) return;

    // Move the actual links, so the badge, image, URL and keyboard order stay together.
    const before = tiles.map(tile => tile.getBoundingClientRect());
    if (before[0].bottom <= 0 || before[0].top >= innerHeight) return;
    rotateAfter = performance.now() + rotationMs;
    const first = tiles[0];
    const square = tiles.length === 4 && before[0].top === before[1].top &&
      before[0].left === before[2].left;
    if (square) {
      // A two-by-two grid can move clockwise without tiles crossing paths.
      first.before(tiles[2]);
      tiles[3].after(tiles[1]);
    } else {
      tiles.at(-1).after(first);
    }
    const after = tiles.map(tile => tile.getBoundingClientRect());
    tiles.forEach((tile, i) => {
      const dx = before[i].left - after[i].left;
      const dy = before[i].top - after[i].top;
      const from = !square && tile === first
        ? { transform: 'scale(.9)', opacity: 0 }
        : { transform: `translate(${dx}px, ${dy}px)`, opacity: 1 };
      tile.animate([from, { transform: 'none', opacity: 1 }], {
        duration: 360, easing: 'cubic-bezier(.22, 1, .36, 1)',
      });
    });
  }

  function postpone() { rotateAfter = performance.now() + rotationMs; }
  for (const event of ['pointerdown', 'focusin', 'scroll']) {
    document.addEventListener(event, postpone, { capture: true, passive: true });
  }
  document.addEventListener('visibilitychange', postpone);
  setInterval(rotate, 1000);
})();
