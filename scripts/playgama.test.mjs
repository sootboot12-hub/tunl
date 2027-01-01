import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { compactCatalog, downloadCatalog } from './sync-playgama.mjs';
import {
  catalogImage, imageRoot, isPartnerExport, playgamaUrl, popularGames,
} from '../public/play/playgama.mjs';

const sample = {
  id: '1', slug: 'test--3D', title: 'Sample',
  gameURL: 'https://playgama.com/export/game/test--3D?clid=untrusted',
  genres: ['popular', 'puzzle'], mobileReady: ['For Android', 'For Desktop'],
  images: [imageRoot + 'test/big-preview/abc?width=448', imageRoot + 'test/icon/def'],
};

test('accept saved responses and widget downloads without importing markup or partner IDs', () => {
  const [row] = compactCatalog({ totalCount: 1, games: [sample] });
  assert.deepEqual(row, {
    slug: 'test--3D', title: 'Sample', tags: ['popular', 'puzzle', 'android', 'desktop', 'mobile'],
    screen: 'test/big-preview/abc', icon: 'test/icon/def',
  });
  assert.deepEqual(compactCatalog({ segments: [{ hits: [sample] }] }), [row]);
  assert.deepEqual(compactCatalog([sample]), [row]);
});

test('reject partial, duplicate and unsafe imports', () => {
  assert.throws(() => compactCatalog([]));
  assert.throws(() => compactCatalog({ games: [sample], totalCount: 2 }));
  assert.throws(() => compactCatalog([sample, sample]));
  for (const change of [
    { slug: '../x' }, { gameURL: 'https://unlisted.example/export' },
    { gameURL: 'https://playgama.com/export/game/different' },
    { images: ['https://example.org/foreign.png'] },
  ]) assert.throws(() => compactCatalog([{ ...sample, ...change }]));
  assert.equal(isPartnerExport('https://numicolor.com/export?clid=ok'), true);
  assert.equal(isPartnerExport('https://numicolor.com.evil.example/export'), false);
  assert.equal(isPartnerExport('https://numicolor.com/export/../anything'), false);
  assert.equal(playgamaUrl('hello/../world'), '');
  assert.equal(catalogImage('../escape', 112), '');
});

test('read every offset and reject short or changing feeds', async () => {
  const records = Array.from({ length: 203 }, (_, i) => i);
  const read = ({ limit, offset }) => ({
    games: records.slice(offset, offset + limit), totalCount: records.length,
  });
  assert.deepEqual((await downloadCatalog(read)).games, records);
  await assert.rejects(downloadCatalog(() => ({ games: [], totalCount: 203 })));
  await assert.rejects(downloadCatalog(p => ({ ...read(p), totalCount: p.offset ? 204 : 203 })));
});

test('recommendations respect popularity order and device compatibility', () => {
  const regular = { tags: ['android'] };
  const top = Array.from({ length: 40 }, (_, i) => ({ slug: String(i), tags: ['android', 'popular'] }));
  const desktop = { tags: ['desktop', 'popular'] };
  const games = [regular, desktop, ...top];
  assert.deepEqual(popularGames(games, 'android'), top);
  assert.deepEqual(popularGames(games, 'desktop'), [desktop]);
});

test('published catalog has unique playable entries with working image paths', async () => {
  const games = JSON.parse(await readFile('public/play/playgama.json', 'utf8'));
  assert.ok(games.length);
  assert.equal(new Set(games.map(g => g.slug)).size, games.length);
  for (const game of games) {
    const url = playgamaUrl(game.slug);
    assert.ok(url.startsWith('https://playgama.com/export/game/') || isPartnerExport(url));
    assert.ok(catalogImage(game.screen, 448));
    assert.ok(game.title && Array.isArray(game.tags));
  }
});
