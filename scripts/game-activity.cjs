// Local preview of the Supabase game_activity RPC. No writes to the production relay.
const fs = require('node:fs');
const path = require('node:path');

function previewActivity(publicDir) {
  const read = file => JSON.parse(fs.readFileSync(path.join(publicDir, 'play', file), 'utf8'));
  const featured = read('catalog.json').hostedGames.filter(g => g.provider === 'Playgama');
  const allowed = new Set([...featured, ...read('playgama.json')].map(g => g.slug));
  const buckets = new Map();
  const expires = new Map();

  return function activity(launch, now = Date.now()) {
    const tick = Math.floor(now / 300000);
    const midnight = tick - tick % 288;
    for (const [key, until] of expires) if (until <= now) expires.delete(key);
    if (launch !== undefined) {
      const { slug, receipt } = launch || {};
      if (!allowed.has(slug) || typeof receipt !== 'string' ||
          !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(receipt)) return null;
      if (!expires.has(receipt)) {
        expires.set(receipt, now + 30000);
        if (!buckets.has(tick)) buckets.set(tick, new Map());
        const row = buckets.get(tick);
        row.set(slug, (row.get(slug) || 0) + 1);
      }
    }
    const counts = Object.create(null);
    for (const [bucket, games] of buckets) {
      if (bucket < Math.min(midnight, tick - 12)) {
        buckets.delete(bucket);
        continue;
      }
      for (const [slug, count] of games) {
        const row = counts[slug] ??= [0, 0, 0];
        if (bucket >= midnight) row[0] += count;
        if (bucket >= tick - 6 && bucket < tick) row[1] += count;
        if (bucket >= tick - 12 && bucket < tick - 6) row[2] += count;
      }
    }
    for (const slug of Object.keys(counts)) if (!counts[slug][0]) delete counts[slug];
    return { day: new Date(now).toISOString().slice(0, 10), counts };
  };
}

module.exports = { previewActivity };
