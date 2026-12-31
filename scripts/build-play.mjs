// Run npm run build:play after adding a Playgama entry or updating playgamaClid in public/play/catalog.json.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';

const read = (path) => readFileSync(path, 'utf8');
const catalog = JSON.parse(read('public/play/catalog.json'));
const { hostedGames } = catalog;
const clid = String(process.env.PLAYGAMA_CLID || catalog.playgamaClid || '').trim();
const qs = clid ? `?clid=${encodeURIComponent(clid)}` : '';
const template = read('scripts/play-page.html');
const escape = (value) => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;')
  .replaceAll('>', '&gt;').replaceAll('"', '&quot;');

const links = [];
const pages = new Map();
let sniperMeta = null;

for (const game of hostedGames) {
  const { slug, title, icon, screen } = game;
  if (game.provider !== 'Playgama' || !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(slug) || pages.has(slug)) {
    throw new Error(`Invalid or duplicate Playgama entry: ${slug}`);
  }
  for (const url of [game.cover, screen, icon]) {
    if (new URL(url).origin !== 'https://static.playgama.com') throw new Error('Unexpected image origin');
  }
  const embedUrl = `https://playgama.com/export/game/${slug}${qs}`;
  const playgamaUrl = `https://playgama.com/game/${slug}${qs}`;
  const vars = { ...game, embedUrl, playgamaUrl };
  if (slug === 'sniper-arena') sniperMeta = vars;

  const html = template.replace(/\{\{(\w+)\}\}/g, (_, key) => escape(vars[key] ?? ''));
  pages.set(slug, html);
  links.push(`          <a data-game="${slug}" data-embed="${escape(embedUrl)}" data-playgama="${escape(playgamaUrl)}" data-title="${escape(title)}" data-icon="${escape(icon)}" data-screen="${escape(screen)}" href="./play/${slug}/" aria-label="Play ${escape(title)}">
            <img src="${escape(icon)}" alt="" width="56" height="56" decoding="async" />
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
    `<a class="btn sm sniper-shortcut" data-game="sniper-arena" data-embed="${escape(sniperMeta.embedUrl)}" data-playgama="${escape(sniperMeta.playgamaUrl)}" data-title="${escape(sniperMeta.title)}" data-icon="${escape(sniperMeta.icon)}" data-screen="${escape(sniperMeta.screen)}" href="./play/sniper-arena/" aria-label="Play ${escape(sniperMeta.title)}">`,
  );
  if (next !== home) writeFileSync('public/index.html', next);
}
updateSection('public/sitemap.xml', '  ', [...pages.keys()].map(slug =>
  `  <url>\n    <loc>https://tunl.ac/play/${slug}/</loc>\n  </url>`));
