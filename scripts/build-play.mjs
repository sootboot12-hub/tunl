// Run npm run build:play after adding a Playgama entry to public/play/catalog.json.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';

const read = (path) => readFileSync(path, 'utf8');
const { hostedGames } = JSON.parse(read('public/play/catalog.json'));
const template = read('scripts/play-page.html');
const escape = (value) => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;')
  .replaceAll('>', '&gt;').replaceAll('"', '&quot;');

const links = [];
const pages = new Map();
for (const game of hostedGames) {
  const { slug, title, shortTitle, icon } = game;
  if (game.provider !== 'Playgama' || !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(slug) || pages.has(slug)) {
    throw new Error(`Invalid or duplicate Playgama entry: ${slug}`);
  }
  for (const url of [game.cover, icon]) {
    if (new URL(url).origin !== 'https://static.playgama.com') throw new Error('Unexpected image origin');
  }
  const html = template.replace(/\{\{(\w+)\}\}/g, (_, key) => escape(game[key]));
  pages.set(slug, html);
  // Sniper Arena already has the main button next to Copy AI Link.
  if (slug === 'sniper-arena') continue;
  links.push(`          <a href="./play/${slug}/" aria-label="Play ${escape(title)}">
            <img src="${escape(icon)}" alt="" width="28" height="28" loading="lazy" />
            <span>${escape(shortTitle || title)}</span>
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
updateSection('public/sitemap.xml', '  ', [...pages.keys()].map(slug =>
  `  <url>\n    <loc>https://tunl.ac/play/${slug}/</loc>\n  </url>`));
