// Build a small static directory from the public Playgama catalog download.
// Keep the hand-picked homepage entries in catalog.json independent of this feed.
import { readFile, writeFile, rename, rm } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { playgamaUrl, imageRoot, catalogImage } from '../public/play/playgama.mjs';

const endpoint = 'https://widgets.playgama.com/api/v1/partner/export/catalogue/games';
const output = 'public/play/playgama.json';

async function fetchPage(pagination) {
  for (let attempt = 0; ; attempt++) {
    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pagination, sort: { type: 'ranking_default' } }),
        signal: AbortSignal.timeout(20000),
        redirect: 'error',
      });
      if (res.ok) return await res.json();
      if (res.status < 500 && res.status !== 429) throw new RangeError(`HTTP ${res.status}`);
      throw new Error(`HTTP ${res.status}`);
    } catch (error) {
      if (attempt >= 2 || error instanceof RangeError) throw error;
      await delay(1000 * 2 ** attempt);
    }
  }
}

export async function downloadCatalog(request = fetchPage) {
  const games = [];
  const limit = 100;
  let total;
  do {
    const page = await request({ limit, offset: games.length });
    total ??= page.totalCount;
    if (!Number.isSafeInteger(total) || total < 1 || page.totalCount !== total ||
        !Array.isArray(page.games) || page.games.length !== Math.min(limit, total - games.length)) {
      throw new Error(`Incomplete or changing catalog at offset ${games.length}`);
    }
    games.push(...page.games);
  } while (games.length < total);
  return { totalCount: total, games };
}

function imagePath(url) {
  if (typeof url !== 'string' || !url.startsWith(imageRoot)) return '';
  const path = url.slice(imageRoot.length).split('?')[0];
  return catalogImage(path, 448) ? path : '';
}

export function compactCatalog(source) {
  // Accept a saved API response, a JSON array, or the widget's Download file.
  const games = Array.isArray(source) ? source : source.games ?? source.segments?.flatMap(s => s.hits);
  if (!Array.isArray(games) || !games.length ||
      (source.totalCount != null && source.totalCount !== games.length)) {
    throw new Error('Empty or incomplete Playgama export');
  }
  const ids = new Set();
  const slugs = new Set();
  return games.map(game => {
    const { slug, id, gameURL, title, images, genres, mobileReady } = game;
    const expected = playgamaUrl(slug);
    if (!expected || typeof gameURL !== 'string' || gameURL.split('?')[0] !== expected ||
        typeof title !== 'string' || !title.trim() || !Array.isArray(images) ||
        !Array.isArray(genres) || !genres.every(g => typeof g === 'string') ||
        !Array.isArray(mobileReady) || !id) {
      throw new Error(`Invalid game or unreviewed embed host for ${slug}`);
    }
    if (slugs.has(slug) || ids.has(String(id))) throw new Error(`Duplicate game ${slug}`);
    slugs.add(slug);
    ids.add(String(id));

    const paths = images.map(imagePath).filter(Boolean);
    const screen = paths.find(path => path.includes('preview/')) || paths[0];
    const icon = paths.find(path => path.includes('/icon/') || path.startsWith('icon/'));
    if (!screen) throw new Error(`No Playgama preview for ${slug}`);
    const devices = mobileReady.map(d => d.replace(/^For /, '').toLowerCase());
    const tags = [...new Set([...genres, ...devices])];
    if ((devices.includes('android') || devices.includes('ios')) && !tags.includes('mobile')) tags.push('mobile');
    return { slug, title: title.trim(), tags, screen, icon };
  });
}

async function sync(inputPath) {
  const source = inputPath ? JSON.parse(await readFile(inputPath, 'utf8')) : await downloadCatalog();
  const games = compactCatalog(source);
  const contents = '[\n' + games.map(g => JSON.stringify(g)).join(',\n') + '\n]\n';
  const temp = `${output}.${process.pid}.tmp`;
  try {
    await writeFile(temp, contents);
    await rename(temp, output);
  } finally {
    await rm(temp, { force: true });
  }
  console.log(`Synced ${games.length} Playgama games to ${output}`);
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  await sync(process.argv[2]);
}
