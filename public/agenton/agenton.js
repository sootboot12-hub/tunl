const HACK_REPO = 'sootboot12-hub/tunl-hack';
const SUBMISSIONS_URL = `https://raw.githubusercontent.com/${HACK_REPO}/main/submissions.json`;
const GH_HOST_RE = /^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?\.github\.io$/i;
const GH_SHORTHAND_RE = /^([a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?)\/([a-z0-9._-]+)(?:\/(.*))?$/i;
const SLUG_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const RESERVED_SLUGS = new Set(['gh', 'hackathon', 'agenton']);

const $ = (id) => document.getElementById(id);

function esc(str) {
  return String(str ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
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
  const el = $('agenton-toast');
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

const state = {
  games: [],
  category: 'All',
  search: '',
  loading: true,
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

async function loadEntries() {
  state.loading = true;
  state.error = '';
  renderEntries();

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
        if (Array.isArray(g.tags) && (g.tags.includes('agenton') || g.tags.includes('hackathon'))) {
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
    state.error = 'Could not load merged entries from GitHub. Select Refresh to try again.';
  }

  state.games = [...merged.values()];
  state.loading = false;
  renderEntries();
  maybeAutoLaunch();
}

function renderCategories() {
  const wrap = $('entry-cats');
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
      return `<button type="button" class="cat-btn" data-cat="${esc(c)}" aria-pressed="${c === state.category}">${esc(c)} (${count})</button>`;
    })
    .join('');
}

function renderCard(g) {
  const media = g.screen
    ? `<img class="shot" src="${esc(g.screen)}" alt="" width="640" height="360" loading="lazy" decoding="async" /><span class="entry-scrim" aria-hidden="true"></span>${g.icon ? `<img class="cover-icon" src="${esc(g.icon)}" alt="" width="40" height="40" loading="lazy" decoding="async" />` : ''}`
    : `<span class="entry-fallback">${esc(g.slug)}</span>`;

  return `<article class="entry-card" data-slug="${esc(g.slug)}">
    <a class="entry-stage"
       href="${esc(g.shareUrl)}"
       data-slug="${esc(g.slug)}"
       data-embed="${esc(g.url)}"
       data-external="${esc(g.sourceUrl)}"
       data-share="${esc(g.shareUrl)}"
       data-title="${esc(g.title)}"
       data-icon="${esc(g.icon)}"
       data-screen="${esc(g.screen)}"
       aria-label="Play ${esc(g.title)} by ${esc(g.creator)}">
      ${media}
      <span class="entry-play-tag">Play</span>
    </a>
    <div class="entry-body">
      <div class="entry-meta-top">
        <h3 class="entry-title">${esc(g.title)}</h3>
        <span class="entry-cat">${esc(g.category)}</span>
      </div>
      <p class="entry-desc">${esc(g.description)}</p>
      <div class="entry-foot">
        <span>@${esc(g.creator)}</span>
        <div class="entry-links">
          <a href="${esc(g.sourceUrl)}" target="_blank" rel="noopener">Source</a>
          <button type="button" class="text-action" data-copy="${esc(g.shareUrl)}">Copy link</button>
        </div>
      </div>
    </div>
  </article>`;
}

function renderEntries() {
  const status = $('entries-status');
  const grid = $('entry-grid');
  if (!grid) return;

  if (state.loading) {
    if (status) status.textContent = 'Loading merged entries from sootboot12-hub/tunl-hack...';
    grid.innerHTML = `<div class="entry-state">
      <div>
        <h3>Loading entries</h3>
        <p>Checking merged pull requests in sootboot12-hub/tunl-hack.</p>
      </div>
    </div>`;
    return;
  }

  renderCategories();

  if (state.error) {
    if (status) status.textContent = state.error;
    grid.innerHTML = `<div class="entry-state is-error" role="alert">
      <div>
        <h3>Could not load entries</h3>
        <p>${esc(state.error)}</p>
      </div>
      <button type="button" class="btn-secondary" id="btn-retry-entries">Try again</button>
    </div>`;
    $('btn-retry-entries')?.addEventListener('click', loadEntries);
    return;
  }

  const q = state.search.trim().toLowerCase();
  const visible = state.games.filter((g) => {
    if (state.category !== 'All' && g.category !== state.category) return false;
    if (q) {
      const hay = `${g.title} ${g.slug} ${g.creator} ${g.category} ${g.description}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  if (status) {
    if (!state.games.length) {
      status.textContent = '0 merged entries so far. Open the first pull request on sootboot12-hub/tunl-hack.';
    } else if (visible.length !== state.games.length) {
      status.textContent = `Showing ${visible.length} of ${state.games.length} merged entries.`;
    } else {
      status.textContent = `${state.games.length} merged ${state.games.length === 1 ? 'entry' : 'entries'} playable in iframe.`;
    }
  }

  if (!visible.length) {
    const filtered = state.games.length > 0 && (state.category !== 'All' || q);
    grid.innerHTML = `<div class="entry-state">
      <div>
        <h3>${filtered ? 'No matching entries' : 'No merged entries yet'}</h3>
        <p>${filtered
          ? 'Clear your search or choose All to view every merged game.'
          : 'Host your browser game on GitHub Pages, test it in the iframe workbench below, and open a PR on sootboot12-hub/tunl-hack.'}</p>
      </div>
      ${filtered
        ? '<button type="button" class="btn-secondary" id="btn-clear-entries">Show all entries</button>'
        : '<a class="btn-primary" href="#submit">Prepare a pull request</a>'}
    </div>`;
    $('btn-clear-entries')?.addEventListener('click', () => {
      state.category = 'All';
      state.search = '';
      if ($('entry-search')) $('entry-search').value = '';
      renderEntries();
    });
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

let slugTouched = false;
let titleTouched = false;

function buildDraftPayload() {
  const rawUrl = $('f-url')?.value || '';
  const ghUrl = normalizeGhUrl(rawUrl);
  const info = ghUrl ? inferRepoFromPages(ghUrl) : null;
  const title = ($('f-title')?.value || '').trim() || info?.suggestedTitle || 'Orbital Drift';
  const slug = slugify(($('f-slug')?.value || '').trim() || info?.suggestedSlug || title) || 'orbital-drift';
  const creator = ($('f-creator')?.value || '').trim() || info?.owner || 'your-github-username';
  const category = $('f-category')?.value || 'Showcase & 3D';
  const description = ($('f-desc')?.value || '').trim() || 'Arcade browser game built for tunl Agenton.';
  const screen = ($('f-screen')?.value || '').trim();
  const icon = ($('f-icon')?.value || '').trim();
  const multiplayer = Boolean($('f-mp')?.checked);

  const payload = {
    slug,
    title,
    creator,
    url: ghUrl || 'https://your-github-username.github.io/orbital-drift/',
    sourceUrl: info?.sourceUrl || `https://github.com/${creator}/${slug}`,
    category,
    description,
    tags: multiplayer ? ['agenton', 'multiplayer'] : ['agenton'],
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
    setFormError('Enter a valid GitHub Pages URL such as https://username.github.io/my-game/ or username/my-game.');
    return null;
  }
  if (!requireAll) {
    setFormError('');
    return { payload, ghUrl, slug };
  }
  if (!$('f-title').value.trim() || $('f-title').value.trim().length < 2) {
    setFormError('Enter a game title with at least 2 characters.');
    return null;
  }
  if (!SLUG_RE.test(slug) || RESERVED_SLUGS.has(slug)) {
    setFormError('Use lowercase letters, numbers, and hyphens for the slug (for example orbital-drift).');
    return null;
  }
  if ($('f-desc').value.trim().length < 10) {
    setFormError('Write a short description of at least 10 characters.');
    return null;
  }
  for (const [label, val] of [['Screenshot URL', payload.screen], ['Icon URL', payload.icon]]) {
    if (!val) continue;
    try {
      const u = new URL(val);
      if (u.protocol !== 'https:' || (!GH_HOST_RE.test(u.hostname) && u.origin !== 'https://raw.githubusercontent.com')) {
        setFormError(`${label} must use HTTPS on *.github.io or raw.githubusercontent.com.`);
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
  $('entry-search')?.addEventListener('input', (ev) => {
    state.search = ev.target.value;
    renderEntries();
  });

  $('entries-refresh')?.addEventListener('click', async () => {
    await loadEntries();
    showToast('Entries refreshed');
  });

  $('entry-cats')?.addEventListener('click', (ev) => {
    const btn = ev.target.closest('[data-cat]');
    if (!btn) return;
    state.category = btn.dataset.cat;
    renderEntries();
  });

  $('entry-grid')?.addEventListener('click', async (ev) => {
    const copyBtn = ev.target.closest('[data-copy]');
    if (!copyBtn) return;
    const ok = await copyText(copyBtn.dataset.copy);
    showToast(ok ? 'Playable link copied' : 'Clipboard copy failed');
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
    showToast(ok ? 'Submission JSON copied' : 'Clipboard copy failed');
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
loadEntries();
