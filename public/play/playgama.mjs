// A few games in the partner export have their own hosts. Only permit reviewed
// game/host pairs, never arbitrary frame URLs supplied by an upstream feed.
const partnerHosts = new Map([
  ['numicolor', 'numicolor.com'],
  ['stickman-kombat-2d', 'stickmankombat.io'],
  ['snake-2048-64be-1', 'snake-2048.com'],
  ['mr-racer-car-racing', 'mrracer.online'],
  ['drive-quest', 'drivequest.io'],
  ['survive-lava-for-brainrots', 'lavabrainrots.io'],
  ['block-blast-master', 'blockblastmaster.io'],
  ['barry-prison-parkour-escape', 'barryprison.io'],
  ['rooftop-run', 'rooftoprun.net'],
  ['deadly-descent', 'deadlydescent.net'],
  ['jump-and-run-for-brainrot', 'jump-brainrot.online'],
  ['chicken-merge', 'chickenmerge.io'],
  ['99-nights-in-the-forest-horror-multiplayer', '99nightsinforest.io'],
  ['penalty-shooter', 'penalty-shooter.hammerplay.com'],
  ['fun-fishing', 'fishitgame.io'],
  ['grow-a-garden-3d', 'growagarden3d.io'],
]);

export function playgamaUrl(slug) {
  if (typeof slug !== 'string' || !/^[a-z0-9][a-z0-9-]{0,95}$/i.test(slug)) return '';
  const host = partnerHosts.get(slug);
  return host ? `https://${host}/export` : `https://playgama.com/export/game/${slug}`;
}

const partnerUrls = new Set(Array.from(partnerHosts.keys(), playgamaUrl));
export function isPartnerExport(url) {
  return partnerUrls.has(url.split('?')[0]) && !url.includes('#');
}

export const imageRoot = 'https://static.playgama.com/p-img/pg/';
export function catalogImage(path, width) {
  return typeof path === 'string' && /^[\w/-]+$/.test(path)
    ? `${imageRoot}${path}?width=${width}` : '';
}

let library;
export function loadPlaygamaGames(refresh = false) {
  if (!library || refresh) {
    library = fetch(new URL('./playgama.json', import.meta.url), {
      cache: 'no-cache', signal: AbortSignal.timeout?.(15000),
    })
      .then(async res => {
        if (!res.ok) throw new Error(`Playgama catalog HTTP ${res.status}`);
        const games = await res.json();
        if (!Array.isArray(games) || !games.length) throw new Error('Empty Playgama catalog');
        return games;
      })
      .catch(error => {
        library = undefined;
        throw error;
      });
  }
  return library;
}

export function gameMeta(game, clid = '') {
  const { slug, title } = game;
  const base = playgamaUrl(slug);
  if (!base || !title) return null;
  const qs = clid ? `?clid=${encodeURIComponent(clid)}` : '';
  return {
    slug, title,
    embed: base + qs,
    externalUrl: `https://playgama.com/game/${slug}${qs}`,
    shareUrl: new URL(`/play/?game=${slug}`, location.origin).href,
    screen: catalogImage(game.screen, 448),
    icon: catalogImage(game.icon, 112) || catalogImage(game.screen, 112),
  };
}

// The feed is ordered by Playgama's performance ranking. Keep that order
// within the Popular selection and fill small selections from the top games.
export function popularGames(games, device) {
  const compatible = games.filter(g => g.tags.includes(device));
  const popular = compatible.filter(g => g.tags.includes('popular'));
  if (popular.length >= 32) return popular;
  return [...new Set([...popular, ...compatible.slice(0, 48)])];
}

// Keep every game reachable, with popular and device-compatible entries first.
// Featured games are already linked in the homepage HTML.
export function homeGames(games, device, featured) {
  const ordered = new Set(popularGames(games, device));
  for (const game of games) if (game.tags.includes(device)) ordered.add(game);
  for (const game of games) ordered.add(game);
  return [...ordered].filter(game => !featured.has(game.slug));
}
