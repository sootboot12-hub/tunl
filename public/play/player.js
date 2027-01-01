// Shared by the in-page player and direct /play/<slug>/ links.
import { gameMeta, homeGames, loadPlaygamaGames, playgamaUrl, popularGames } from './playgama.mjs';
import { recordLaunch, watchBadges } from './game-badges.js';

function currentDevice() {
  if (/android/i.test(navigator.userAgent)) return 'android';
  if (/iPad|iPhone|iPod/i.test(navigator.userAgent) ||
      (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)) return 'ios';
  return 'desktop';
}

async function suggestions(clid) {
  try {
    const games = await loadPlaygamaGames();
    return popularGames(games, currentDevice()).map(g => gameMeta(g, clid)).filter(Boolean);
  } catch {
    // The four featured links stay usable if the larger directory is offline.
    const res = await fetch(new URL('./catalog.json', import.meta.url));
    const { hostedGames } = await res.json();
    return hostedGames.filter(g => g.provider === 'Playgama').map(g => ({
      ...gameMeta(g, clid), icon: g.icon, screen: g.screen,
      shareUrl: new URL(`/play/${g.slug}/`, location.origin).href,
    }));
  }
}

function gameLink(game) {
  const link = document.createElement('a');
  link.className = 'pg-tile';
  link.href = game.shareUrl;
  link.title = game.title;
  link.setAttribute('aria-label', `Play ${game.title}`);
  const img = document.createElement('img');
  img.alt = '';
  img.loading = 'lazy';
  img.decoding = 'async';
  img.addEventListener('error', () => { img.replaceWith(game.title.slice(0, 2)); }, { once: true });
  if (game.icon || game.screen) {
    img.src = game.icon || game.screen;
    link.append(img);
  } else {
    link.textContent = game.title.slice(0, 2);
  }
  return link;
}

// Only fetch the full catalog if the landing grid is shown. Add a few rows
// ahead of the scroll position instead of building thousands of links on boot.
export function mountHomeGames(grid) {
  const featured = new Set(Array.from(grid.children, link => link.dataset.game));
  const source = grid.querySelector('a[data-embed*="?clid="]');
  const clid = source ? new URL(source.dataset.embed).searchParams.get('clid') : '';
  const batchSize = 48;
  let games;
  let cursor = 0;
  const more = 'IntersectionObserver' in window && new IntersectionObserver(entries => {
    if (!entries.some(entry => entry.isIntersecting)) return;
    more.disconnect();
    appendBatch();
  }, { root: grid, rootMargin: '0px 0px 160px' });

  async function appendBatch() {
    if (!games) {
      try {
        games = homeGames(await loadPlaygamaGames(), currentDevice(), featured);
      } catch {
        // Keep the featured links usable when the catalog is offline.
        return;
      }
    }
    const chunk = document.createDocumentFragment();
    for (const item of games.slice(cursor, cursor + batchSize)) {
      const game = gameMeta(item, clid);
      if (!game) continue;
      const link = gameLink(game);
      Object.assign(link.dataset, {
        game: game.slug, embed: game.embed, title: game.title, screen: game.screen, icon: game.icon,
      });
      chunk.append(link);
    }
    grid.append(chunk);
    cursor += batchSize;
    if (cursor >= games.length) return;
    if (more) more.observe(grid.lastElementChild);
    else grid.addEventListener('scroll', onScroll, { passive: true });
  }

  function onScroll() {
    if (grid.scrollTop + grid.clientHeight + 160 < grid.scrollHeight) return;
    grid.removeEventListener('scroll', onScroll);
    appendBatch();
  }

  if (more && grid.lastElementChild) more.observe(grid.lastElementChild);
  else appendBatch();
}

export function mountDock(dock, initial, switchGame) {
  const stopBadges = watchBadges(dock);
  recordLaunch(initial);
  let current = initial;
  let previous = null;
  let timer;
  let disposed = false;
  let idleAfter = 0;
  const media = matchMedia('(prefers-reduced-motion: reduce)');
  const hover = matchMedia('(hover: hover)');
  const listeners = new AbortController();
  const options = { signal: listeners.signal, passive: true };
  const postpone = () => { idleAfter = performance.now() + 8000; };
  for (const event of ['pointerdown', 'pointerup', 'touchstart', 'touchmove', 'wheel', 'keydown']) {
    dock.addEventListener(event, postpone, options);
  }

  function tile(game) {
    const link = gameLink(game);
    link.addEventListener('click', event => {
      if (event.button !== 0 || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
      event.preventDefault();
      if (!switchGame(game)) return;
      recordLaunch(game);
      // Keep the last game in the exact slot that was tapped for a quick return.
      const returning = tile(current);
      previous = current;
      current = game;
      const keyboard = event.detail === 0;
      link.replaceWith(returning);
      if (keyboard) returning.focus({ preventScroll: true });
      postpone();
    });
    link.dataset.slug = game.slug;
    if (game.embed?.split('?')[0] === playgamaUrl(game.slug)) link.dataset.activity = game.slug;
    return link;
  }

  const source = new URL(initial.embed);
  const clid = source.origin + source.pathname === playgamaUrl(initial.slug)
    ? source.searchParams.get('clid') || '' : '';
  suggestions(clid).then(games => {
    if (disposed) return;
    const choices = games.filter(game => game.slug !== current.slug);
    dock.replaceChildren(...choices.slice(0, 32).map(tile));
    if (games.length <= dock.children.length + 1) return;
    let cursor = 0;
    let slot = 0;
    timer = setInterval(() => {
      if (document.hidden || media.matches || performance.now() < idleAfter ||
          dock.matches(':focus-visible, :active') || dock.querySelector(':focus-visible') ||
          (hover.matches && dock.matches(':hover'))) return;

      const tiles = Array.from(dock.children);
      const visible = tiles.filter(t => t.dataset.slug !== previous?.slug &&
        t.offsetLeft >= dock.scrollLeft && t.offsetLeft + t.offsetWidth <= dock.scrollLeft + dock.clientWidth);
      if (!visible.length) return;
      const used = new Set(tiles.map(t => t.dataset.slug));
      used.add(current.slug);
      for (let i = 0; i < games.length; i++) {
        const next = games[cursor++ % games.length];
        if (used.has(next.slug)) continue;
        visible[slot++ % visible.length].replaceWith(tile(next));
        break;
      }
    }, 8000);
  }).catch(() => { if (!disposed) dock.hidden = true; });

  return () => {
    disposed = true;
    stopBadges();
    clearInterval(timer);
    listeners.abort();
    dock.replaceChildren();
    dock.hidden = false;
  };
}
