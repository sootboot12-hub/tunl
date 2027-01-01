const HACK_REPO = 'sootboot12-hub/tunl-hack';
const SUBMISSIONS_URL = `https://raw.githubusercontent.com/${HACK_REPO}/main/submissions.json`;
const GH_HOST_RE = /^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?\.github\.io$/i;
const GH_SHORTHAND_RE = /^([a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?)\/([a-z0-9._-]+)(?:\/(.*))?$/i;
const SLUG_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;

const BANNER_PALETTES = [
  'radial-gradient(240px 140px at 18% 15%, rgba(145, 71, 255, 0.58), transparent 72%), radial-gradient(220px 140px at 85% 90%, rgba(56, 189, 248, 0.42), transparent 72%), linear-gradient(135deg, #121026, #0a0c17)',
  'radial-gradient(240px 140px at 20% 20%, rgba(251, 191, 36, 0.46), transparent 72%), radial-gradient(220px 140px at 85% 85%, rgba(145, 71, 255, 0.42), transparent 72%), linear-gradient(135deg, #1d150c, #0a0c17)',
  'radial-gradient(240px 140px at 20% 15%, rgba(52, 211, 153, 0.48), transparent 72%), radial-gradient(220px 140px at 82% 88%, rgba(56, 189, 248, 0.38), transparent 72%), linear-gradient(135deg, #0b1c1c, #0a0c17)',
  'radial-gradient(240px 140px at 22% 18%, rgba(244, 63, 94, 0.48), transparent 72%), radial-gradient(220px 140px at 84% 88%, rgba(168, 85, 247, 0.42), transparent 72%), linear-gradient(135deg, #1d0e1a, #0a0c17)',
];

const $ = (id) => document.getElementById(id);

function esc(str) {
  return String(str ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function pickBg(seed) {
  let h = 0;
  const s = String(seed || 'tunl');
  for (let i = 0; i < s.length; i++) h = ((h << 5) - h + s.charCodeAt(i)) | 0;
  return BANNER_PALETTES[Math.abs(h) % BANNER_PALETTES.length];
}

function slugify(str) {
  return String(str || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
}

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

function inferRepoFromPages(ghUrl) {
  try {
    const u = new URL(ghUrl);
    const owner = u.hostname.replace(/\.github\.io$/i, '');
    const seg = u.pathname.split('/').filter(Boolean)[0];
    const repo = seg || `${owner}.github.io`;
    return {
      owner,
      repo,
      sourceUrl: `https://github.com/${owner}/${repo}`,
      suggestedTitle: (seg || owner).replace(/[-_]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()),
      suggestedSlug: slugify(seg || owner),
    };
  } catch {
    return null;
  }
}

let toastTimer = null;
function showToast(msg) {
  const el = $('hack-toast');
  if (!el) return;
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), 2400);
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

// ---------- Submissions Showcase ----------

const state = {
  games: [],
  category: 'All',
  search: '',
  loaded: false,
  error: '',
};

function sanitizeGame(raw) {
  const url = normalizeGhUrl(raw?.url || raw?.embedUrl || '');
  const slug = slugify(raw?.slug || '');
  const title = String(raw?.title || '').trim().slice(0, 80);
  if (!url || !slug || !title) return null;
  const info = inferRepoFromPages(url);
  const shareUrl = raw?.hasDedicatedPage
    ? new URL(`/play/${slug}/`, location.origin).href
    : new URL(`/play/gh/?url=${encodeURIComponent(url)}`, location.origin).href;
  const sourceUrl = /^https:\/\/github\.com\//i.test(raw?.sourceUrl || '')
    ? raw.sourceUrl
    : info?.sourceUrl || url;
  return {
    slug,
    title,
    creator: String(raw?.creator || info?.owner || 'Creator').trim().slice(0, 40),
    category: String(raw?.category || 'Showcase & 3D').trim(),
    description: String(raw?.description || `Play ${title} in your browser on tunl.ac.`).trim().slice(0, 240),
    url,
    sourceUrl,
    shareUrl,
    icon: /^https:\/\//i.test(raw?.icon || '') ? raw.icon : '',
    screen: /^https:\/\//i.test(raw?.screen || raw?.cover || '') ? (raw.screen || raw.cover) : '',
    multiplayer: Boolean(raw?.multiplayer),
    submittedAt: String(raw?.submittedAt || raw?.added || ''),
  };
}

async function loadSubmissions() {
  state.error = '';
  const merged = new Map();

  const [remoteRes, catalogRes] = await Promise.all([
    fetch(`${SUBMISSIONS_URL}?t=${Date.now()}`, { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : null))
      .catch(() => null),
    fetch('../play/catalog.json', { cache: 'no-cache' })
      .then((r) => (r.ok ? r.json() : null))
      .catch(() => null),
  ]);

  const dedicatedSlugs = new Set();
  if (Array.isArray(catalogRes?.hostedGames)) {
    for (const g of catalogRes.hostedGames) {
      if (g?.provider === 'GitHub Pages' && g?.slug) {
        dedicatedSlugs.add(g.slug);
        if (Array.isArray(g.tags) && g.tags.includes('hackathon')) {
          const item = sanitizeGame({ ...g, hasDedicatedPage: true });
          if (item) merged.set(item.slug, item);
        }
      }
    }
  }

  if (Array.isArray(remoteRes?.games)) {
    for (const g of remoteRes.games) {
      const item = sanitizeGame({ ...g, hasDedicatedPage: dedicatedSlugs.has(g?.slug) });
      if (item) merged.set(item.slug, item);
    }
  } else if (!catalogRes) {
    state.error = 'Could not load live submissions right now. Try Refresh in a moment.';
  }

  state.games = [...merged.values()];
  state.loaded = true;
  renderShowcase();
  maybeAutoLaunch();
}

function renderCategories() {
  const wrap = $('hack-cats');
  if (!wrap) return;
  const counts = new Map();
  for (const g of state.games) {
    counts.set(g.category, (counts.get(g.category) || 0) + 1);
  }
  if (counts.size <= 1) {
    wrap.innerHTML = '';
    return;
  }
  const cats = ['All', ...[...counts.keys()].sort()];
  wrap.innerHTML = cats
    .map((c) => {
      const count = c === 'All' ? state.games.length : counts.get(c);
      return `<button type="button" class="cat-chip" data-cat="${esc(c)}" aria-pressed="${c === state.category}">${esc(c)} (${count})</button>`;
    })
    .join('');
}

function renderCard(g) {
  const img = g.screen
    ? `<img class="shot" src="${esc(g.screen)}" alt="" loading="lazy" decoding="async" />${g.icon ? `<img class="cover-icon" src="${esc(g.icon)}" alt="" loading="lazy" decoding="async" />` : ''}`
    : `<span class="hack-fallback">${esc(g.title)}</span>`;

  return `<article class="hack-card" data-slug="${esc(g.slug)}">
    <a class="hack-thumb"
       href="${esc(g.shareUrl)}"
       data-slug="${esc(g.slug)}"
       data-embed="${esc(g.url)}"
       data-external="${esc(g.sourceUrl)}"
       data-share="${esc(g.shareUrl)}"
       data-title="${esc(g.title)}"
       data-icon="${esc(g.icon)}"
       data-screen="${esc(g.screen)}"
       aria-label="Play ${esc(g.title)} by ${esc(g.creator)}"
       style="background:${pickBg(g.slug)}">
      ${img}
      <span class="hack-cat-tag">${esc(g.category)}</span>
      <span class="hack-play-pill">▶ Play</span>
    </a>
    <div class="hack-card-body">
      <h3 class="hack-card-title">${esc(g.title)}</h3>
      <p class="hack-card-desc">${esc(g.description)}</p>
      <div class="hack-card-foot">
        <span>by <strong>@${esc(g.creator)}</strong></span>
        <div class="hack-card-links">
          <a href="${esc(g.sourceUrl)}" target="_blank" rel="noopener">GitHub ↗</a>
          <button type="button" data-copy="${esc(g.shareUrl)}">Share</button>
        </div>
      </div>
    </div>
  </article>`;
}

function renderShowcase() {
  const sub = $('showcase-sub');
  const grid = $('hack-games');
  if (!grid) return;

  renderCategories();

  const q = state.search.trim().toLowerCase();
  const visible = state.games.filter((g) => {
    if (state.category !== 'All' && g.category !== state.category) return false;
    if (q) {
      const hay = `${g.title} ${g.slug} ${g.creator} ${g.category} ${g.description}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  if (sub) {
    if (state.error) {
      sub.textContent = state.error;
    } else if (!state.games.length) {
      sub.innerHTML = 'No merged submissions yet — be the first to open a PR on <code>sootboot12-hub/tunl-hack</code>!';
    } else {
      sub.textContent = `${state.games.length} playable ${state.games.length === 1 ? 'submission' : 'submissions'} merged from tunl-hack — click any card to play in iframe.`;
    }
  }

  if (!visible.length) {
    const filtered = state.games.length > 0 && (state.category !== 'All' || q);
    grid.innerHTML = `<div class="hack-empty">
      <h3>${filtered ? 'No matching submissions' : 'Be the First Game on the Board'}</h3>
      <p>${filtered
        ? 'Try clearing your search or category filter.'
        : 'Push your HTML5 or WebGL game to GitHub Pages, test it inside the iframe builder below, and open a PR on sootboot12-hub/tunl-hack for a shot at $15,000.'}</p>
      <a class="btn-cta" href="#submit-builder">${filtered ? 'Submit Your Game →' : 'Create Your Submission PR →'}</a>
    </div>`;
    return;
  }

  grid.innerHTML = visible.map(renderCard).join('');
}

function maybeAutoLaunch() {
  const slug = new URLSearchParams(location.search).get('game');
  if (!slug || document.querySelector('#pg-instant-player[open]')) return;
  const g = state.games.find((item) => item.slug === slug);
  if (!g || !window.tunlInstantPlayer?.openGame) return;
  window.tunlInstantPlayer.openGame({
    slug: g.slug,
    title: g.title,
    embed: g.url,
    externalUrl: g.sourceUrl,
    shareUrl: g.shareUrl,
    icon: g.icon,
    screen: g.screen,
  });
}

// ---------- Submission Builder & Iframe Tester ----------

let slugTouched = false;
let titleTouched = false;

function buildDraftPayload() {
  const rawUrl = $('f-url')?.value || '';
  const ghUrl = normalizeGhUrl(rawUrl);
  const info = ghUrl ? inferRepoFromPages(ghUrl) : null;
  const title = ($('f-title')?.value || '').trim() || info?.suggestedTitle || 'My Awesome Game';
  const slug = slugify(($('f-slug')?.value || '').trim() || info?.suggestedSlug || title) || 'my-awesome-game';
  const creator = ($('f-creator')?.value || '').trim() || info?.owner || 'your-github-username';
  const category = $('f-category')?.value || 'Showcase & 3D';
  const description = ($('f-desc')?.value || '').trim() || 'Fast-paced browser game built for the tunl Hackathon.';
  const screen = ($('f-screen')?.value || '').trim();
  const icon = ($('f-icon')?.value || '').trim();
  const multiplayer = Boolean($('f-mp')?.checked);

  const payload = {
    slug,
    title,
    creator,
    url: ghUrl || 'https://your-github-username.github.io/my-awesome-game/',
    sourceUrl: info?.sourceUrl || `https://github.com/${creator}/${slug}`,
    category,
    description,
    tags: multiplayer ? ['hackathon', 'multiplayer'] : ['hackathon'],
    multiplayer,
    ...(icon ? { icon } : {}),
    ...(screen ? { screen } : {}),
  };

  return { payload, ghUrl, slug };
}

function refreshJsonPreview() {
  const { payload, slug } = buildDraftPayload();
  if ($('json-filename')) $('json-filename').textContent = `submissions/${slug}.json`;
  if ($('json-preview')) $('json-preview').textContent = JSON.stringify(payload, null, 2);
}

function setFormError(msg) {
  const el = $('form-error');
  if (!el) return;
  if (!msg) {
    el.classList.add('hidden');
    el.textContent = '';
  } else {
    el.textContent = msg;
    el.classList.remove('hidden');
  }
}

function validateForm({ requireAll = true } = {}) {
  const { payload, ghUrl, slug } = buildDraftPayload();
  if (!ghUrl) {
    setFormError('Enter a valid GitHub Pages URL (e.g. https://username.github.io/my-game/ or username/my-game).');
    return null;
  }
  if (!requireAll) {
    setFormError('');
    return { payload, ghUrl, slug };
  }
  if (!$('f-title').value.trim() || $('f-title').value.trim().length < 2) {
    setFormError('Enter your game title.');
    return null;
  }
  if (!SLUG_RE.test(slug) || slug === 'gh' || slug === 'hackathon') {
    setFormError('Slug must use lowercase letters, numbers, and hyphens (e.g. neon-drift).');
    return null;
  }
  if ($('f-desc').value.trim().length < 10) {
    setFormError('Add a short description (at least 10 characters).');
    return null;
  }
  for (const [label, val] of [['Screenshot URL', payload.screen], ['Icon URL', payload.icon]]) {
    if (!val) continue;
    try {
      const u = new URL(val);
      if (u.protocol !== 'https:' || (!GH_HOST_RE.test(u.hostname) && u.origin !== 'https://raw.githubusercontent.com')) {
        setFormError(`${label} must be an HTTPS URL on *.github.io or raw.githubusercontent.com.`);
        return null;
      }
    } catch {
      setFormError(`${label} is not a valid HTTPS URL.`);
      return null;
    }
  }
  setFormError('');
  return { payload, ghUrl, slug };
}

function wireEvents() {
  $('hack-search')?.addEventListener('input', (ev) => {
    state.search = ev.target.value;
    renderShowcase();
  });

  $('hack-refresh')?.addEventListener('click', async () => {
    await loadSubmissions();
    showToast('Refreshed submissions');
  });

  $('hack-cats')?.addEventListener('click', (ev) => {
    const btn = ev.target.closest('[data-cat]');
    if (!btn) return;
    state.category = btn.dataset.cat;
    renderShowcase();
  });

  $('hack-games')?.addEventListener('click', async (ev) => {
    const copyBtn = ev.target.closest('[data-copy]');
    if (!copyBtn) return;
    const ok = await copyText(copyBtn.dataset.copy);
    showToast(ok ? 'Copied playable link' : 'Could not copy link');
  });

  $('f-url')?.addEventListener('input', () => {
    const ghUrl = normalizeGhUrl($('f-url').value);
    const info = ghUrl ? inferRepoFromPages(ghUrl) : null;
    if (info) {
      if (!titleTouched && !$('f-title').value.trim()) $('f-title').value = info.suggestedTitle;
      if (!slugTouched) $('f-slug').value = info.suggestedSlug;
      if (!$('f-creator').value.trim()) $('f-creator').placeholder = info.owner;
    }
    refreshJsonPreview();
  });

  $('f-title')?.addEventListener('input', () => {
    titleTouched = Boolean($('f-title').value.trim());
    if (!slugTouched) $('f-slug').value = slugify($('f-title').value);
    refreshJsonPreview();
  });

  $('f-slug')?.addEventListener('input', () => {
    slugTouched = Boolean($('f-slug').value.trim());
    refreshJsonPreview();
  });

  for (const id of ['f-category', 'f-creator', 'f-desc', 'f-screen', 'f-icon', 'f-mp']) {
    $(id)?.addEventListener('input', refreshJsonPreview);
    $(id)?.addEventListener('change', refreshJsonPreview);
  }

  $('btn-test-iframe')?.addEventListener('click', () => {
    const valid = validateForm({ requireAll: false });
    if (!valid) return;
    const { payload, ghUrl, slug } = valid;
    if (window.tunlInstantPlayer?.openGame) {
      window.tunlInstantPlayer.openGame({
        slug,
        title: payload.title,
        embed: ghUrl,
        externalUrl: payload.sourceUrl,
        shareUrl: new URL(`/play/gh/?url=${encodeURIComponent(ghUrl)}`, location.origin).href,
        icon: payload.icon || '',
        screen: payload.screen || '',
      });
    } else {
      window.open(`/play/gh/?url=${encodeURIComponent(ghUrl)}`, '_blank', 'noopener');
    }
  });

  $('btn-copy-json')?.addEventListener('click', async () => {
    const text = $('json-preview')?.textContent || '';
    const ok = await copyText(text);
    showToast(ok ? 'Copied submission JSON' : 'Could not copy JSON');
  });

  $('pr-form')?.addEventListener('submit', (ev) => {
    ev.preventDefault();
    const valid = validateForm({ requireAll: true });
    if (!valid) return;
    const { payload, slug } = valid;
    const filename = `submissions/${slug}.json`;
    const value = JSON.stringify(payload, null, 2) + '\n';
    const ghNewUrl = `https://github.com/${HACK_REPO}/new/main?filename=${encodeURIComponent(filename)}&value=${encodeURIComponent(value)}`;
    window.open(ghNewUrl, '_blank', 'noopener');
  });
}

wireEvents();
refreshJsonPreview();
loadSubmissions();
