// Shared by the in-page player and direct /play/<slug>/ links.
import { gameMeta, loadPlaygamaGames, playgamaUrl, popularGames } from './playgama.mjs';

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

export function mountDock(dock, initial, switchGame) {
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
    link.addEventListener('click', event => {
      if (event.button !== 0 || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
      event.preventDefault();
      if (!switchGame(game)) return;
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
    clearInterval(timer);
    listeners.abort();
    dock.replaceChildren();
    dock.hidden = false;
  };
}
