// Decorative counters for game shortcuts. These never feed play counts or sorting.
(() => {
  const group = document.querySelector('[data-game-row]');
  if (!group) return;

  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  const hover = matchMedia('(hover: hover)');
  const rotationMs = 8000;
  let rotateAfter = performance.now() + rotationMs;
  let start = Date.now();
  try {
    const key = 'tunl.gameBadgeStart';
    start = Number(sessionStorage.getItem(key)) || start;
    sessionStorage.setItem(key, String(start));
  } catch { /* Storage is optional for the local gallery. */ }

  // Each slug has its own starting number and pace, even after a filter or page change.
  function update() {
    if (document.hidden || document.querySelector('dialog[open]')) return;
    const elapsed = Math.max(0, Date.now() - start);
    for (const tile of document.querySelectorAll('[data-game]')) {
      let dot = tile.querySelector('.t-badge-dot');
      const fresh = !dot;
      if (fresh) {
        const badge = document.createElement('span');
        badge.className = 't-badge';
        badge.setAttribute('aria-hidden', 'true');
        dot = document.createElement('span');
        dot.className = 't-badge-dot';
        badge.append(dot);
        tile.append(badge);
        badge.dataset.open = 'true';
      }
      const seed = [...tile.dataset.game].reduce((sum, ch) => sum + ch.charCodeAt(0), 0);
      const value = 1 + seed % 10 + Math.floor(elapsed / (2200 + seed % 7 * 340));
      const label = String(value);
      if (dot.textContent === label) continue;
      dot.textContent = label;
      dot.classList.toggle('compact', label.length > 3);
      if (!fresh && !reduced.matches) {
        dot.animate([{ transform: 'scale(.78)' }, { transform: 'scale(1)' }], {
          duration: 400, easing: 'cubic-bezier(.34, 1.36, .64, 1)',
        });
      }
    }
  }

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
  document.addEventListener('visibilitychange', () => { postpone(); update(); });
  // Directory results can be replaced by search, filters, or a relay refresh.
  new MutationObserver(update).observe(group, { childList: true });
  update();
  setInterval(update, 1000);
  setInterval(rotate, 1000);
})();
