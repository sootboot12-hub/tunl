import { GAME_ALLOW, GAME_SANDBOX } from './game-frame.mjs';
import { isPartnerExport } from './playgama.mjs';
import { mountDock, mountHomeGames } from './player.js';

// Instant in-page game player for tunl.ac (homepage + /play/ catalog).
// Supports Playgama embeds and GitHub Pages (*.github.io) game links with 1-tap launch.
(() => {
  const GH_HOST_RE = /^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?\.github\.io$/i;
  const GH_SHORTHAND_RE = /^([a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?)\/([a-z0-9._-]+)(?:\/(.*))?$/i;

  function normalizeGitHubPagesUrl(raw) {
    let input = String(raw || '').trim();
    if (!input) return null;

    // Support "owner/repo" shorthand
    const shortMatch = !input.includes('://') && !input.includes('.github.io') && GH_SHORTHAND_RE.exec(input);
    if (shortMatch) {
      const owner = shortMatch[1].toLowerCase();
      const repo = shortMatch[2];
      const rest = shortMatch[3] ? shortMatch[3].replace(/^\/+/, '') : '';
      input = `https://${owner}.github.io/${repo}/${rest}`;
    } else if (/^[a-z0-9-]+\.github\.io(?:\/|$)/i.test(input) || /^github\.com\//i.test(input)) {
      input = `https://${input}`;
    }

    let u;
    try { u = new URL(input); } catch { return null; }
    if (u.protocol === 'http:') u.protocol = 'https:';
    if (u.protocol !== 'https:' || u.username || u.password || u.port) return null;

    // Convert https://github.com/owner/repo -> https://owner.github.io/repo/
    if (u.hostname.toLowerCase() === 'github.com' || u.hostname.toLowerCase() === 'www.github.com') {
      const parts = u.pathname.split('/').filter(Boolean);
      if (parts.length < 2) return null;
      const [owner, repo] = parts;
      if (!/^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$/i.test(owner) || !/^[a-z0-9._-]+$/i.test(repo)) return null;
      const isRootPages = repo.toLowerCase() === `${owner.toLowerCase()}.github.io`;
      u = new URL(isRootPages ? `https://${owner.toLowerCase()}.github.io/` : `https://${owner.toLowerCase()}.github.io/${repo}/`);
    }

    if (!GH_HOST_RE.test(u.hostname)) return null;
    return u.href;
  }

  function classifyEmbed(raw) {
    if (!raw) return null;
    if (raw.startsWith('https://playgama.com/export/game/')) {
      return { kind: 'playgama', url: raw };
    }
    if (isPartnerExport(raw)) return { kind: 'partner', url: raw };
    const gh = normalizeGitHubPagesUrl(raw);
    if (gh) return { kind: 'github', url: gh };
    return null;
  }

  function titleFromGitHubUrl(url) {
    try {
      const u = new URL(url);
      const owner = u.hostname.replace(/\.github\.io$/i, '');
      const segs = u.pathname.split('/').filter(Boolean);
      const raw = (segs[0] || owner).replace(/[-_]+/g, ' ').trim();
      return raw ? raw.replace(/\b\w/g, (c) => c.toUpperCase()) : owner;
    } catch {
      return 'GitHub Pages Game';
    }
  }

  function buildGhShareUrl(ghUrl) {
    try {
      return new URL(`/play/gh/?url=${encodeURIComponent(ghUrl)}`, location.origin).href;
    } catch {
      return `/play/gh/?url=${encodeURIComponent(ghUrl)}`;
    }
  }

  const warmedOrigins = new Set();
  function warmOrigin(origin) {
    if (!origin || warmedOrigins.has(origin)) return;
    warmedOrigins.add(origin);
    if (document.head.querySelector(`link[rel="preconnect"][href="${origin}"]`)) return;
    const link = document.createElement('link');
    link.rel = 'preconnect';
    link.href = origin;
    link.crossOrigin = '';
    document.head.append(link);
  }

  function warmForEmbed(rawUrl) {
    const info = classifyEmbed(rawUrl);
    if (!info) return;
    if (info.kind === 'playgama') {
      warmOrigin('https://playgama.com');
      warmOrigin('https://static.playgama.com');
      warmOrigin('https://games.playgama.net');
    } else {
      try { warmOrigin(new URL(info.url).origin); } catch {}
    }
  }

  const supportsDialog = typeof HTMLDialogElement !== 'undefined' && Boolean(HTMLDialogElement.prototype.showModal);
  let dialog = null;
  let unmountDock;
  let pushedHistory = false;
  const originalTitle = document.title;

  function ensureDialog() {
    if (dialog) return dialog;
    dialog = document.createElement(supportsDialog ? 'dialog' : 'div');
    if (!supportsDialog) {
      dialog.setAttribute('role', 'dialog');
      dialog.setAttribute('aria-modal', 'true');
      window.addEventListener('keydown', event => {
        if (event.key === 'Escape') closePlayer(true);
      });
    }
    dialog.id = 'pg-instant-player';
    dialog.className = 'pg-player';
    dialog.innerHTML = `
      <div class="pg-stage"><div class="pg-backdrop" aria-hidden="true"></div></div>
      <nav class="pg-dock" aria-label="Switch games"></nav>`;
    document.body.append(dialog);
    dialog.addEventListener('cancel', event => {
      event.preventDefault();
      closePlayer(true);
    });
    return dialog;
  }

  function closePlayer(popHistory) {
    if (!dialog?.hasAttribute('open')) return;
    unmountDock?.();
    dialog.querySelector('iframe')?.remove();
    document.body.classList.remove('pg-playing');
    document.title = originalTitle;
    if (supportsDialog) dialog.close();
    else dialog.removeAttribute('open');
    if (popHistory && pushedHistory && history.state?.pgInstant) history.back();
    pushedHistory = false;
  }

  function resolveMeta(link) {
    const host = link.closest('[data-game]') || link;
    const slug = link.dataset.slug || link.dataset.game || host.dataset.game || '';
    const embedInfo = classifyEmbed(link.dataset.embed || '');
    if (!embedInfo) return null;

    const title = link.dataset.title
      || (link.getAttribute('aria-label') || '').replace(/^Play\s+/i, '').split(',')[0].trim()
      || (embedInfo.kind === 'github' ? titleFromGitHubUrl(embedInfo.url) : slug);
    const img = link.querySelector('img.cover-icon') || link.querySelector('img');
    const icon = link.dataset.icon || img?.getAttribute('src') || '';
    const screen = link.dataset.screen || link.querySelector('img.shot')?.getAttribute('src') || icon;
    const externalUrl = link.dataset.external
      || link.dataset.playgama
      || (embedInfo.kind === 'playgama' && slug ? `https://playgama.com/game/${slug}` : embedInfo.url);
    const shareUrl = link.dataset.share
      || (embedInfo.kind === 'github' ? buildGhShareUrl(embedInfo.url) : link.href);
    return {
      slug: slug || 'gh',
      kind: embedInfo.kind,
      embed: embedInfo.url,
      externalUrl,
      shareUrl,
      title,
      icon,
      screen,
    };
  }

  function mountFrame(player, meta) {
    const info = classifyEmbed(meta.embed);
    if (!info) return false;
    warmForEmbed(info.url);
    const stage = player.querySelector('.pg-stage');
    const backdrop = stage.querySelector('.pg-backdrop');
    const title = meta.title || meta.slug || 'Game';
    player.setAttribute('aria-label', title);
    document.title = `${title} | tunl.ac`;
    backdrop.style.backgroundImage = meta.screen ? `url("${meta.screen.replaceAll('"', '%22')}")` : '';
    const frame = document.createElement('iframe');
    frame.title = title;
    frame.allow = GAME_ALLOW;
    frame.allowFullscreen = true;
    frame.setAttribute('fetchpriority', 'high');
    frame.referrerPolicy = info.kind === 'github' ? 'no-referrer' : 'origin';
    frame.setAttribute('sandbox', GAME_SANDBOX);
    frame.src = info.url;
    // Unload the previous game, including its sound, before starting the next.
    stage.querySelector('iframe')?.remove();
    stage.append(frame);
    return true;
  }

  function attachDock(player, initial) {
    const standalone = player.id === 'pg-standalone';
    unmountDock?.();
    unmountDock = mountDock(player.querySelector('.pg-dock'), initial, game => {
      if (!mountFrame(player, game)) return false;
      try {
        // Never stack one browser history entry per switch. On the homepage
        // keep the original path so relative Studio assets still resolve.
        if (standalone) history.replaceState(null, '', game.shareUrl);
        else if (pushedHistory) history.replaceState({ pgInstant: game.slug }, '',
          location.pathname === '/play/' ? game.shareUrl : location.href);
      } catch { /* History may be unavailable in local previews. */ }
      return true;
    });
  }

  function openGame(meta) {
    const info = classifyEmbed(meta?.embed || '');
    if (!info) return false;
    const dlg = ensureDialog();
    mountFrame(dlg, meta);
    attachDock(dlg, meta);
    document.body.classList.add('pg-playing');
    if (!supportsDialog) dlg.setAttribute('open', '');
    else if (!dlg.open) dlg.showModal();

    try {
      if (location.protocol !== 'file:') {
        const url = location.pathname === '/play/' && info.kind !== 'github'
          ? `/play/?game=${encodeURIComponent(meta.slug)}` : location.href;
        const state = { pgInstant: meta.slug || info.url };
        if (pushedHistory && history.state?.pgInstant) history.replaceState(state, '', url);
        else history.pushState(state, '', url);
        pushedHistory = true;
      }
    } catch { /* History is optional. */ }
    return true;
  }

  const homeGrid = document.querySelector('#onboarding-gate .more-games');
  if (homeGrid) {
    mountHomeGames(homeGrid);
    // The map currently listens for window resizes. Entering Studio removes
    // the grid and enlarges the map without resizing the browser window.
    const map = document.getElementById('world-stage');
    if (map && 'ResizeObserver' in window) {
      new ResizeObserver(() => {
        const canvas = map.querySelector('canvas');
        if (canvas && canvas.clientHeight !== map.clientHeight) window.dispatchEvent(new Event('resize'));
      }).observe(map);
    }
  }

  // Generated featured pages start the initial iframe in HTML, before JS loads.
  const standalone = document.getElementById('pg-standalone');
  if (standalone) {
    attachDock(standalone, {
      ...standalone.dataset,
      embed: standalone.querySelector('iframe').src,
      shareUrl: location.href,
    });
  }

  for (const evt of ['pointerenter', 'touchstart']) {
    document.addEventListener(evt, (ev) => {
      const link = ev.target?.closest?.('a[data-embed]');
      if (link) warmForEmbed(link.dataset.embed);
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
    if (dialog?.hasAttribute('open') && !history.state?.pgInstant) {
      closePlayer(false);
    }
  });

  window.tunlInstantPlayer = {
    openGame,
    closePlayer: () => closePlayer(true),
    normalizeGitHubPagesUrl,
    titleFromGitHubUrl,
    buildGhShareUrl,
  };
})();
