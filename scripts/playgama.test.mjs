import { GAME_ALLOW, GAME_SANDBOX } from '../public/play/game-frame.mjs';
import { summarizeActivity, launchLabel, newLaunch } from '../public/play/game-activity.mjs';
import { previewActivity } from './game-activity.cjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { compactCatalog, downloadCatalog } from './sync-playgama.mjs';
import {
  catalogImage, homeGames, imageRoot, isPartnerExport, playgamaUrl, popularGames,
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

test('the home grid leads with popular games and includes the whole catalog once', async () => {
  const { hostedGames } = JSON.parse(await readFile('public/play/catalog.json', 'utf8'));
  const featured = new Set(hostedGames.map(g => g.slug));
  const games = JSON.parse(await readFile('public/play/playgama.json', 'utf8'));
  const expected = new Set([...featured, ...games.map(g => g.slug)]);
  for (const device of ['android', 'ios', 'desktop']) {
    const rest = homeGames(games, device, featured);
    const combined = [...featured, ...rest.map(g => g.slug)];
    assert.equal(combined.length, expected.size);
    assert.deepEqual(new Set(combined), expected);
    const popular = popularGames(games, device).filter(g => !featured.has(g.slug));
    assert.deepEqual(rest.slice(0, popular.length), popular);
  }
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

test('all featured games start sandboxed even before the player script loads', async () => {
  const { hostedGames } = JSON.parse(await readFile('public/play/catalog.json', 'utf8'));
  assert.ok(hostedGames.length);
  for (const { slug } of hostedGames) {
    const html = await readFile(`public/play/${slug}/index.html`, 'utf8');
    const frames = html.match(/<iframe\b[^>]*>/gi) || [];
    assert.equal(frames.length, 1, slug);
    assert.ok(frames[0].includes(` sandbox="${GAME_SANDBOX}"`), slug);
    assert.ok(frames[0].includes(` allow="${GAME_ALLOW}"`), slug);
  }
});

test('dynamic game players restrict navigation and never fall back to an external window', async () => {
  assert.deepEqual(GAME_SANDBOX.split(/\s+/).sort(), [
    'allow-forms', 'allow-pointer-lock', 'allow-same-origin', 'allow-scripts',
  ]);
  for (const file of ['instant-player.js', 'gh/index.html']) {
    const source = await readFile(`public/play/${file}`, 'utf8');
    const sandbox = source.indexOf("frame.setAttribute('sandbox', GAME_SANDBOX)");
    assert.ok(sandbox >= 0 && sandbox < source.indexOf('frame.src ='), file);
    assert.doesNotMatch(source, /window\.open\(|target=["']_blank|location\.href\s*=[^=]/, file);
  }
});

test('launch totals exclude malformed rows, zero counts and tied leaders', () => {
  const stats = summarizeActivity({ counts: {
    a: [20, 5, 4], b: [20, 7, 4], broken: [-1, 0, 0], idle: [0, 0, 0],
  } });
  assert.equal(stats.size, 2);
  assert.equal(stats.get('a').trending, false);
  assert.equal(stats.get('b').trending, true);
  assert.ok(!stats.get('a').leader && !stats.get('b').leader);
  assert.ok(!summarizeActivity({ counts: { a: [2, 0, 0] } }).get('a').leader);
  const leader = summarizeActivity({ counts: { a: [1204, 4, 0], b: [12, 6, 4] } });
  assert.equal(leader.get('a').leader, true);
  assert.equal(leader.get('a').trending, false);
  assert.equal(leader.get('b').trending, true);
  assert.equal(launchLabel(1204), '1.2K');
  assert.equal(launchLabel(17), '17');
});

test('rapid switches use independent cooldowns and duplicate receipts count once', () => {
  const activity = previewActivity('public');
  const time = Date.parse('2027-01-01T12:30:00Z');
  const a = newLaunch('sniper-arena', time);
  const b = newLaunch('tank-stars', time + 50);
  assert.equal(newLaunch(a.slug, time + 29999), null);
  assert.notEqual(a.receipt, b.receipt);
  assert.deepEqual(activity(a, time).counts[a.slug], [1, 0, 0]);
  assert.deepEqual(activity(a, time + 1).counts[a.slug], [1, 0, 0]);
  assert.equal(activity(b, time + 50).counts[b.slug][0], 1);
  const next = newLaunch(a.slug, time + 30000);
  assert.notEqual(a.receipt, next.receipt);
  assert.equal(activity(next, time + 30000).counts[a.slug][0], 2);
  assert.equal(activity({ ...a, slug: 'unknown-game-12345' }, time + 31000), null);
});

test('UTC day resets and the two complete activity windows never overlap', () => {
  const activity = previewActivity('public');
  const time = Date.parse('2027-01-01T23:01:00Z');
  const slug = 'tank-stars';
  const click = () => ({ slug, receipt: crypto.randomUUID() });
  activity(click(), time);
  assert.deepEqual(activity(click(), time + 31 * 60000).counts[slug], [2, 1, 0]);
  assert.deepEqual(activity(undefined, time + 38 * 60000).counts[slug], [2, 1, 1]);
  const next = activity(undefined, time + 59 * 60000);
  assert.equal(next.day, '2027-01-02');
  assert.equal(Object.keys(next.counts).length, 0);
});
