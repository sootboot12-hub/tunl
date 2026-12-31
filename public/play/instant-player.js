// Instant in-page game player for tunl.ac (homepage + /play/ catalog).
// Supports Playgama embeds and GitHub Pages (*.github.io) game links with 1-tap launch.
(() => {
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

  // Omitting allow-top-navigation prevents embedded third-party GitHub Pages games from hijacking tunl.ac.
  const GH_SANDBOX = [
    'allow-scripts',
    'allow-same-origin',
    'allow-pointer-lock',
    'allow-forms',
    'allow-popups',
    'allow-popups-to-escape-sandbox',
    'allow-modals',
    'allow-downloads',
  ].join(' ');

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
  let stage = null;
  let backdrop = null;
  let iconEl = null;
  let titleEl = null;
  let shareBtn = null;
  let extEl = null;
  let fsBtn = null;
  let currentShareUrl = '';
  let pushedHistory = false;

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
        document.body.append(ta);
        ta.select();
        const ok = document.execCommand('copy');
        ta.remove();
        return Boolean(ok);
      } catch {
        return false;
      }
    }
  }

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
        <button type="button" class="pg-btn" id="pg-share" aria-label="Copy tunl play link" hidden>
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 9h12v12H9ZM5 15H3V3h12v2"/></svg>
        </button>
        <a class="pg-btn" id="pg-open-ext" target="_blank" rel="noopener" aria-label="Open original page">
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
    shareBtn = dialog.querySelector('#pg-share');
    extEl = dialog.querySelector('#pg-open-ext');
    fsBtn = dialog.querySelector('#pg-fs');

    dialog.querySelector('#pg-close').addEventListener('click', () => closePlayer(true));
    dialog.addEventListener('cancel', (ev) => {
      ev.preventDefault();
      closePlayer(true);
    });

    shareBtn.addEventListener('click', async () => {
      if (!currentShareUrl) return;
      const ok = await copyText(currentShareUrl);
      shareBtn.classList.toggle('pg-copied', ok);
      setTimeout(() => shareBtn.classList.remove('pg-copied'), 1200);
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

  function openGame(meta) {
    const info = classifyEmbed(meta?.embed || '');
    if (!info) return false;
    if (!supportsDialog) {
      location.href = info.kind === 'github' ? buildGhShareUrl(info.url) : (meta.shareUrl || info.url);
      return true;
    }

    warmForEmbed(info.url);
    const dlg = ensureDialog();
    unmountFrame();

    const title = meta.title || (info.kind === 'github' ? titleFromGitHubUrl(info.url) : (meta.slug || 'Game'));
    titleEl.textContent = title;
    if (meta.icon) {
      iconEl.src = meta.icon;
      iconEl.hidden = false;
    } else {
      iconEl.removeAttribute('src');
      iconEl.hidden = true;
    }
    backdrop.style.backgroundImage = meta.screen ? `url("${meta.screen.replaceAll('"', '%22')}")` : '';
    extEl.href = meta.externalUrl || info.url;
    extEl.setAttribute('aria-label', info.kind === 'github' ? `Open ${title} on GitHub Pages` : `Open ${title} on Playgama`);

    currentShareUrl = meta.shareUrl || (info.kind === 'github' ? buildGhShareUrl(info.url) : '');
    shareBtn.hidden = !currentShareUrl;

    const frame = document.createElement('iframe');
    frame.title = info.kind === 'github' ? `${title} on GitHub Pages` : `${title} on Playgama`;
    frame.allow = ALLOW;
    frame.allowFullscreen = true;
    frame.setAttribute('fetchpriority', 'high');
    if (info.kind === 'github') {
      frame.referrerPolicy = 'no-referrer';
      frame.setAttribute('sandbox', GH_SANDBOX);
    } else {
      frame.referrerPolicy = 'origin';
    }
    stage.classList.add('is-loading');
    frame.addEventListener('load', () => {
      if (frame.isConnected) stage.classList.remove('is-loading');
    }, { once: true });
    frame.src = info.url;
    stage.append(frame);

    document.body.classList.add('pg-playing');
    if (!dlg.open) dlg.showModal();

    try {
      if (location.protocol !== 'file:') {
        if (pushedHistory && history.state?.pgInstant) {
          history.replaceState({ pgInstant: meta.slug || info.url }, '');
        } else {
          history.pushState({ pgInstant: meta.slug || info.url }, '');
          pushedHistory = true;
        }
      }
    } catch { /* History push is optional. */ }
    return true;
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
    if (dialog?.open && !history.state?.pgInstant) {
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
