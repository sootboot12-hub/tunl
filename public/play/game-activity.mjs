// The relay reports [launches today, latest complete 30 minutes, previous 30 minutes].
export function summarizeActivity(snapshot) {
  const games = new Map();
  let highest = 0;
  let leader = null;
  for (const [slug, row] of Object.entries(snapshot?.counts || {})) {
    if (!Array.isArray(row) || row.length !== 3 ||
        !row.every(n => Number.isSafeInteger(n) && n >= 0)) continue;
    const [count, recent, prior] = row;
    if (!count) continue;
    if (count > highest) {
      highest = count;
      leader = slug;
    } else if (count === highest) {
      leader = null;
    }
    games.set(slug, { count, trending: recent >= 5 && recent >= prior * 1.5 });
  }
  if (leader && highest >= 3) games.get(leader).leader = true;
  return games;
}

const formatter = new Intl.NumberFormat('en', {
  notation: 'compact', maximumFractionDigits: 1, roundingMode: 'trunc',
});

export function launchLabel(count) {
  return formatter.format(count);
}

// Share just the cooldown timestamps between tabs. Receipts never identify a visitor.
const lastLaunch = new Map();
const key = 'tunl.recentLaunches';

export function newLaunch(slug, now = Date.now()) {
  try {
    for (const [game, time] of JSON.parse(window.localStorage.getItem(key) || '[]')) {
      if (Number.isFinite(time) && time > (lastLaunch.get(game) || 0)) lastLaunch.set(game, time);
    }
  } catch { /* Storage is optional. */ }
  for (const [game, time] of lastLaunch) {
    if (now < time || now - time >= 30000) lastLaunch.delete(game);
  }
  if (lastLaunch.has(slug)) return null;
  lastLaunch.set(slug, now);
  try { window.localStorage.setItem(key, JSON.stringify([...lastLaunch])); } catch {}
  return { slug, receipt: crypto.randomUUID() };
}
