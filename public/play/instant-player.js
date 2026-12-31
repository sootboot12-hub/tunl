// Instant in-page Playgama player for tunl.ac (homepage + /play/ catalog).
// Eliminates full-page navigation so 1 tap opens the live game iframe immediately.
(() => {
  if (typeof HTMLDialogElement === 'undefined' || !HTMLDialogElement.prototype.showModal) return;

  const ALLOW = [
    'fullscreen',
    'autoplay',
    'gamepad',
    'accelerometer',
    'gyroscope',
    'clipboard-read',
    'clipboard-write',
    'encrypted-media',
    'picture-in-picture',
    'screen-wake-lock',
    'pointer-lock',
  ].join('; ');

  const PRECONNECT_ORIGINS = [
    'https://playgama.com',
    'https://static.playgama.com',
    'https://games.playgama.net',
  ];

  let warmed = false;
  function warmConnections() {
    if (warmed) return;
    warmed = true;
    for (const origin of PRECONNECT_ORIGINS) {
      if (document.head.querySelector(`link[rel="preconnect"][href="${origin}"]`)) continue;
      const link = document.createElement('link');
      link.rel = 'preconnect';
      link.href = origin;
      link.crossOrigin = '';
      document.head.append(link);
    }
  }

  let dialog = null;
  let stage = null;
  let backdrop = null;
  let iconEl = null;
  let titleEl = null;
  let extEl = null;
  let fsBtn = null;
  let activeSlug = null;
  let pushedHistory = false;

  function ensureDialog() {
    if (dialog) return dialog;
    dialog = document.createElement('dialog');
    dialog.id = 'pg-instant-player';
    dialog.setAttribute('aria-labelledby', 'pg-instant-title');
    dialog.innerHTML = `
      <div class="pg-bar">
        <button type="button" class="pg-btn" id="pg-close" aria-label="Back">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 12H4m7-7-7 7 7 7"/></svg>
        </button>
        <div class="pg-brand">
          <img id="pg-icon" alt="" width="26" height="26" hidden />
          <span class="pg-title" id="pg-instant-title"></span>
        </div>
        <a class="pg-btn" id="pg-open-ext" target="_blank" rel="noopener" aria-label="Open on Playgama">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M13 4h7v7M10 14 20 4M10 5H4v15h15v-6"/></svg>
        </a>
        <button type="button" class="pg-btn pg-fs" id="pg-fs" aria-label="Full screen" hidden>
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9V4h5m6 0h5v5M4 15v5h5m6 0h5v-5"/></svg>
        </button>
      </div>
      <div class="pg-stage" id="pg-stage">
        <div class="pg-backdrop" id="pg-backdrop" aria-hidden="true"></div>
        <button type="button" class="pg-btn pg-exit-fs" id="pg-exit-fs" aria-label="Exit full screen">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 4v5H4m16 0h-5V4M9 20v-5H4m16 0h-5v5"/></svg>
        </button>
      </div>
    `;
    document.body.append(dialog);

    stage = dialog.querySelector('#pg-stage');
    backdrop = dialog.querySelector('#pg-backdrop');
    iconEl = dialog.querySelector('#pg-icon');
    titleEl = dialog.querySelector('#pg-instant-title');
    extEl = dialog.querySelector('#pg-open-ext');
    fsBtn = dialog.querySelector('#pg-fs');

    dialog.querySelector('#pg-close').addEventListener('click', () => closePlayer(true));
    dialog.addEventListener('cancel', (ev) => {
      ev.preventDefault();
      closePlayer(true);
    });

    if (document.fullscreenEnabled && stage.requestFullscreen) {
      fsBtn.hidden = false;
      fsBtn.addEventListener('click', async () => {
        try { await stage.requestFullscreen(); }
        catch { fsBtn.hidden = true; }
      });
    }
    dialog.querySelector('#pg-exit-fs').addEventListener('click', () => {
      if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    });

    return dialog;
  }

  function unmountFrame() {
    stage?.querySelector('iframe')?.remove();
    stage?.classList.remove('is-loading');
    activeSlug = null;
  }

  function closePlayer(popHistory) {
    if (!dialog || !dialog.open) return;
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    unmountFrame();
    document.body.classList.remove('pg-playing');
    dialog.close();
    if (popHistory && pushedHistory && history.state?.pgInstant) {
      pushedHistory = false;
      history.back();
    } else {
      pushedHistory = false;
    }
  }

  function resolveMeta(link) {
    const host = link.closest('[data-game]') || link;
    const slug = link.dataset.game || host.dataset.game || '';
    if (!slug || !/^[a-z0-9-]+$/.test(slug)) return null;
    const embed = link.dataset.embed || '';
    if (!embed.startsWith('https://playgama.com/export/game/')) return null;

    const title = link.dataset.title
      || (link.getAttribute('aria-label') || '').replace(/^Play\s+/i, '').split(',')[0].trim()
      || slug;
    const img = link.querySelector('img.cover-icon') || link.querySelector('img');
    const icon = link.dataset.icon || img?.getAttribute('src') || '';
    const screen = link.dataset.screen || link.querySelector('img.shot')?.getAttribute('src') || icon;
    const playgama = link.dataset.playgama || `https://playgama.com/game/${slug}`;
    return { slug, embed, playgama, title, icon, screen, href: link.href };
  }

  function openGame(meta) {
    warmConnections();
    const dlg = ensureDialog();
    unmountFrame();
    activeSlug = meta.slug;

    titleEl.textContent = meta.title;
    if (meta.icon) {
      iconEl.src = meta.icon;
      iconEl.hidden = false;
    } else {
      iconEl.hidden = true;
    }
    backdrop.style.backgroundImage = meta.screen ? `url("${meta.screen.replaceAll('"', '%22')}")` : '';
    extEl.href = meta.playgama;

    const frame = document.createElement('iframe');
    frame.title = `${meta.title} on Playgama`;
    frame.allow = ALLOW;
    frame.allowFullscreen = true;
    frame.referrerPolicy = 'origin';
    frame.setAttribute('fetchpriority', 'high');
    stage.classList.add('is-loading');
    frame.addEventListener('load', () => {
      if (frame.isConnected) stage.classList.remove('is-loading');
    }, { once: true });
    frame.src = meta.embed;
    stage.append(frame);

    document.body.classList.add('pg-playing');
    if (!dlg.open) dlg.showModal();

    try {
      if (location.protocol !== 'file:') {
        if (pushedHistory && history.state?.pgInstant) {
          history.replaceState({ pgInstant: meta.slug }, '');
        } else {
          history.pushState({ pgInstant: meta.slug }, '');
          pushedHistory = true;
        }
      }
    } catch { /* History push is optional. */ }
  }

  // Warm TLS sockets as soon as a pointer approaches or touches any game tile.
  for (const evt of ['pointerenter', 'touchstart']) {
    document.addEventListener(evt, (ev) => {
      const link = ev.target?.closest?.('a[data-embed]');
      if (link) warmConnections();
    }, { capture: true, passive: true });
  }

  document.addEventListener('click', (ev) => {
    if (ev.defaultPrevented || ev.button !== 0 || ev.ctrlKey || ev.metaKey || ev.shiftKey || ev.altKey) return;
    const link = ev.target?.closest?.('a[data-embed]');
    if (!link) return;
    const meta = resolveMeta(link);
    if (!meta) return;
    ev.preventDefault();
    openGame(meta);
  });

  window.addEventListener('popstate', () => {
    if (dialog?.open && !history.state?.pgInstant) {
      closePlayer(false);
    }
  });
})();
