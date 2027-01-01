// Pulls merged GitHub Pages game submissions from sootboot12-hub/tunl-hack
// into public/play/catalog.json and rebuilds static /play/<slug>/ iframe pages.
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';

const SUBMISSIONS_URL = process.env.TUNL_HACK_SUBMISSIONS_URL
  || 'https://raw.githubusercontent.com/sootboot12-hub/tunl-hack/main/submissions.json';
const GH_HOST_RE = /^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?\.github\.io$/i;
const ALLOWED_IMG_ORIGINS = new Set(['https://raw.githubusercontent.com', 'https://tunl.ac']);
const SLUG_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;

function cleanImg(raw) {
  if (!raw) return '';
  try {
    const u = new URL(String(raw).trim());
    if (u.protocol !== 'https:' || u.username || u.password || u.port) return '';
    if (!ALLOWED_IMG_ORIGINS.has(u.origin) && !GH_HOST_RE.test(u.hostname)) return '';
    return u.href;
  } catch {
    return '';
  }
}

function cleanGhUrl(raw) {
  try {
    const u = new URL(String(raw || '').trim());
    if (u.protocol !== 'https:' || u.username || u.password || u.port || !GH_HOST_RE.test(u.hostname)) return '';
    return u.href;
  } catch {
    return '';
  }
}

const res = await fetch(SUBMISSIONS_URL, {
  cache: 'no-store',
  signal: AbortSignal.timeout(15000),
});
if (!res.ok) {
  throw new Error(`Failed to fetch tunl-hack submissions.json: HTTP ${res.status}`);
}
const data = await res.json();
if (!Array.isArray(data?.games)) {
  throw new Error('Unexpected tunl-hack submissions.json format');
}

const catalogPath = 'public/play/catalog.json';
const catalog = JSON.parse(readFileSync(catalogPath, 'utf8'));
const existing = Array.isArray(catalog.hostedGames) ? catalog.hostedGames : [];
const bySlug = new Map(existing.map((g) => [g.slug, g]));
let added = 0;

for (const raw of data.games) {
  const slug = String(raw?.slug || '').trim().toLowerCase();
  const url = cleanGhUrl(raw?.url);
  const title = String(raw?.title || '').trim().slice(0, 80);
  if (!SLUG_RE.test(slug) || slug === 'gh' || slug === 'hackathon' || slug === 'agenton' || !url || !title) continue;
  if (bySlug.has(slug) && bySlug.get(slug).provider === 'Playgama') continue;

  const owner = new URL(url).hostname.replace(/\.github\.io$/i, '');
  const sourceUrl = /^https:\/\/github\.com\//i.test(raw?.sourceUrl || '') ? raw.sourceUrl : url;
  const icon = cleanImg(raw?.icon);
  const screen = cleanImg(raw?.screen || raw?.cover);
  const tags = Array.isArray(raw?.tags) ? [...new Set([...raw.tags, 'agenton', 'github-pages'])] : ['agenton', 'github-pages'];

  const entry = {
    slug,
    title,
    creator: String(raw?.creator || owner).trim().slice(0, 40),
    provider: 'GitHub Pages',
    category: String(raw?.category || 'Showcase & 3D').trim(),
    description: String(raw?.description || `Play ${title} in your browser on tunl.ac.`).trim().slice(0, 240),
    tags: tags.slice(0, 6),
    multiplayer: Boolean(raw?.multiplayer),
    added: String(raw?.submittedAt || new Date().toISOString().slice(0, 10)),
    url,
    sourceUrl,
    ...(icon ? { icon } : {}),
    ...(screen ? { screen, cover: screen } : {}),
  };

  if (!bySlug.has(slug)) {
    existing.push(entry);
    added += 1;
  } else {
    const idx = existing.findIndex((g) => g.slug === slug);
    if (idx >= 0) existing[idx] = entry;
  }
  bySlug.set(slug, entry);
}

catalog.hostedGames = existing;
if (data.games.length > 0) {
  writeFileSync(catalogPath, JSON.stringify(catalog, null, 2) + '\n', 'utf8');
  execFileSync(process.execPath, ['scripts/build-play.mjs'], { stdio: 'inherit' });
}
console.log(`Synced ${data.games.length} tunl-hack submission(s) (${added} new).`);
