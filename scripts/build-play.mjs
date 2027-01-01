// Run npm run build:play after adding a Playgama or GitHub Pages entry (or updating playgamaClid) in public/play/catalog.json.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { isPartnerExport, playgamaUrl } from '../public/play/playgama.mjs';

const read = (path) => readFileSync(path, 'utf8');
const catalog = JSON.parse(read('public/play/catalog.json'));
const { hostedGames } = catalog;
const clid = String(process.env.PLAYGAMA_CLID || catalog.playgamaClid || '').trim();
const qs = clid ? `?clid=${encodeURIComponent(clid)}` : '';
const template = read('scripts/play-page.html');
const escape = (value) => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;')
  .replaceAll('>', '&gt;').replaceAll('"', '&quot;');

const GH_HOST_RE = /^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?\.github\.io$/i;
const GH_SANDBOX = 'allow-scripts allow-same-origin allow-pointer-lock allow-forms allow-popups allow-popups-to-escape-sandbox allow-modals allow-downloads';
const ALLOWED_IMG_ORIGINS = new Set(['https://static.playgama.com', 'https://raw.githubusercontent.com', 'https://tunl.ac']);

function validateImageUrl(url, provider) {
  if (!url) return '';
  if (url.startsWith('/') || url.startsWith('./') || url.startsWith('../')) return url;
  const parsed = new URL(url);
  if (parsed.protocol !== 'https:') throw new Error(`Image URL must be HTTPS: ${url}`);
  if (provider === 'Playgama' && parsed.origin !== 'https://static.playgama.com') {
    throw new Error(`Unexpected Playgama image origin: ${url}`);
  }
  if (!ALLOWED_IMG_ORIGINS.has(parsed.origin) && !GH_HOST_RE.test(parsed.hostname)) {
    throw new Error(`Unexpected image origin: ${url}`);
  }
  return parsed.href;
}

function validateGitHubPagesUrl(raw) {
  const parsed = new URL(raw);
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.port || !GH_HOST_RE.test(parsed.hostname)) {
    throw new Error(`Invalid GitHub Pages game URL: ${raw}`);
  }
  return parsed.href;
}

const links = [];
const pages = new Map();
let sniperMeta = null;

for (const game of hostedGames) {
  const { slug, title, provider } = game;
  if (!['Playgama', 'GitHub Pages'].includes(provider) || !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(slug) || slug === 'gh' || pages.has(slug)) {
    throw new Error(`Invalid or duplicate hosted game entry: ${slug}`);
  }

  const icon = validateImageUrl(game.icon || '', provider);
  const screen = validateImageUrl(game.screen || game.cover || '', provider);
  validateImageUrl(game.cover || '', provider);

  let embedUrl;
  let externalUrl;
  let preconnectLinks;
  let iframeAttrs;

  if (provider === 'Playgama') {
    if (!icon || !screen) throw new Error(`Playgama entry missing icon/screen: ${slug}`);
    const base = playgamaUrl(slug);
    if (!base) throw new Error(`Invalid game slug: ${slug}`);
    embedUrl = base + qs;
    externalUrl = `https://playgama.com/game/${slug}${qs}`;
    preconnectLinks = [
      '  <link rel="preconnect" href="https://playgama.com" crossorigin />',
      '  <link rel="preconnect" href="https://static.playgama.com" crossorigin />',
      '  <link rel="preconnect" href="https://games.playgama.net" crossorigin />',
      '  <link rel="dns-prefetch" href="https://securepubads.g.doubleclick.net" />',
    ].join('\n');
    iframeAttrs = 'referrerpolicy="origin"';
    if (isPartnerExport(embedUrl)) iframeAttrs += ` sandbox="${GH_SANDBOX}"`;
  } else {
    embedUrl = validateGitHubPagesUrl(game.url || game.embedUrl || '');
    externalUrl = game.sourceUrl ? new URL(game.sourceUrl).href : embedUrl;
    const origin = new URL(embedUrl).origin;
    preconnectLinks = `  <link rel="preconnect" href="${escape(origin)}" crossorigin />`;
    iframeAttrs = `referrerpolicy="no-referrer"\n      sandbox="${GH_SANDBOX}"`;
  }

  const ogImage = screen || 'https://tunl.ac/og-image.jpg?v=2';
  const backdropCss = screen
    ? `background:url("${screen}") center/cover no-repeat;`
    : 'background:radial-gradient(640px 340px at 20% 0,rgba(145,71,255,.35),transparent 70%),#07070b;';
  const rawVars = { preconnectLinks, iframeAttrs, backdropCss: escape(backdropCss) };
  const escVars = {
    ...game,
    creator: game.creator || (provider === 'GitHub Pages' ? new URL(embedUrl).hostname.replace(/\.github\.io$/i, '') : 'Creator'),
    description: game.description || `Play ${title} in your browser on tunl.ac.`,
    embedUrl,
    externalUrl,
    ogImage,
    icon,
    screen,
  };
  if (slug === 'sniper-arena') sniperMeta = escVars;

  const html = template.replace(/\{\{(\w+)\}\}/g, (_, key) =>
    key in rawVars ? rawVars[key] : escape(escVars[key] ?? ''));
  pages.set(slug, html);

  const dockIcon = icon || './icons/icon.svg?v=2';
  links.push(`          <a data-game="${slug}" data-embed="${escape(embedUrl)}" data-external="${escape(externalUrl)}" data-title="${escape(title)}" data-icon="${escape(icon)}" data-screen="${escape(screen)}" href="./play/${slug}/" aria-label="Play ${escape(title)}">
            <img src="${escape(dockIcon)}" alt="" width="56" height="56" decoding="async" />
          </a>`);
}

function updateSection(file, indent, content) {
  const source = read(file);
  const start = indent + '<!-- hosted-games:start -->';
  const end = indent + '<!-- hosted-games:end -->';
  const a = source.indexOf(start);
  const b = source.indexOf(end);
  if (a < 0 || b <= a) throw new Error(`Missing catalog markers in ${file}`);
  writeFileSync(file, [source.slice(0, a + start.length), ...content, source.slice(b)].join('\n'));
}

for (const [slug, html] of pages) {
  const dir = `public/play/${slug}`;
  mkdirSync(dir, { recursive: true });
  writeFileSync(`${dir}/index.html`, html);
}
updateSection('public/index.html', '          ', links);
if (sniperMeta) {
  const home = read('public/index.html');
  const next = home.replace(
    /<a class="btn sm sniper-shortcut"[^>]*>/,
    `<a class="btn sm sniper-shortcut" data-game="sniper-arena" data-embed="${escape(sniperMeta.embedUrl)}" data-external="${escape(sniperMeta.externalUrl)}" data-title="${escape(sniperMeta.title)}" data-icon="${escape(sniperMeta.icon)}" data-screen="${escape(sniperMeta.screen)}" href="./play/sniper-arena/" aria-label="Play ${escape(sniperMeta.title)}">`,
  );
  if (next !== home) writeFileSync('public/index.html', next);
}
updateSection('public/sitemap.xml', '  ', [...pages.keys()].map(slug =>
  `  <url>\n    <loc>https://tunl.ac/play/${slug}/</loc>\n  </url>`));
