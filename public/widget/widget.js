// Live Data Widget for tunl.ac
// Aggregates real-time Supabase world state, telemetry pushes, leaderboard,
// coordination stats, signed 3D world builds, relay health, and corner video metadata.

import { DEFAULT_COORD_API_BASE } from '../live/runtime-config.js';
import { COORD_ANON_KEY } from '../live/coord.js';

const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(window.location.search);
if (params.get('compact') === '1') {
  document.body.classList.add('compact');
}

const POLL_MS = Math.max(2000, Math.min(30000, Number(params.get('poll')) || 4000));
const SUPA_BASE = DEFAULT_COORD_API_BASE.replace(/\/+$/, '');
const SUPA_HEADERS = {
  Accept: 'application/json',
  apikey: COORD_ANON_KEY,
  Authorization: `Bearer ${COORD_ANON_KEY}`,
};

let lastPingCount = null;
let lastPushTs = null;
let lastSnapshot = null;
let lastLatencyMs = 0;
let toastTimer = null;
const eventLog = [];

function showToast(msg) {
  const el = $('w-toast');
  if (!el) return;
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), 2200);
}

function fmtAge(ts) {
  const n = Number(ts);
  if (!Number.isFinite(n) || n <= 0) return 'never';
  const diffSec = Math.max(0, Math.round((Date.now() - n) / 1000));
  if (diffSec < 5) return 'just now';
  if (diffSec < 60) return `${diffSec}s ago`;
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
  return `${Math.floor(diffSec / 86400)}d ago`;
}

function parseSignedBuilds(items) {
  const out = [];
  for (const row of Array.isArray(items) ? items : []) {
    try {
      const body = typeof row?.signed?.body === 'string' ? JSON.parse(row.signed.body) : row?.signed?.body;
      const p = body?.payload || {};
      if (!p.id && !p.title) continue;
      out.push({
        seq: Number(row.seq || 0),
        id: String(p.id || ''),
        title: String(p.title || p.id || '3D Build'),
        builder: String(p.builder || 'Builder'),
        at: Array.isArray(p.at) ? p.at : [0, 0],
        revision: Number(p.revision || 1),
        removed: Boolean(p.removed),
      });
    } catch {}
  }
  return out.filter((b) => !b.removed).sort((a, b) => b.seq - a.seq);
}

function pushEvent(text) {
  const now = new Date();
  const hh = String(now.getHours()).padStart(2, '0');
  const mm = String(now.getMinutes()).padStart(2, '0');
  const ss = String(now.getSeconds()).padStart(2, '0');
  eventLog.unshift({ text, time: `${hh}:${mm}:${ss}` });
  if (eventLog.length > 8) eventLog.length = 8;

  const box = $('w-events');
  if (!box) return;
  box.replaceChildren();
  for (const ev of eventLog) {
    const row = document.createElement('div');
    row.className = 'w-ev-row';
    const msg = document.createElement('span');
    msg.textContent = ev.text;
    const tm = document.createElement('span');
    tm.className = 'w-ev-time w-mono';
    tm.textContent = ev.time;
    row.append(msg, tm);
    box.appendChild(row);
  }
}

async function fetchJson(url, headers = { Accept: 'application/json' }) {
  const res = await fetch(url, {
    headers,
    cache: 'no-store',
    signal: AbortSignal.timeout(6500),
  });
  const data = await res.json().catch(() => null);
  return { ok: res.ok, status: res.status, data };
}

function render(snap, latencyMs) {
  lastSnapshot = snap;
  lastLatencyMs = latencyMs;
  const { stateRes, statsRes, buildsRes, healthRes, videoRes } = snap;

  const supaOk = Boolean(stateRes?.ok && stateRes?.data?.ok);
  const relayOk = Boolean(healthRes?.ok && healthRes?.data?.ok);

  const dot = $('w-live-dot');
  if (dot) dot.classList.toggle('err', !supaOk);
  const lat = $('w-latency');
  if (lat) lat.textContent = `${Math.round(latencyMs)} ms`;

  const epSupa = $('ep-supa');
  if (epSupa) {
    epSupa.textContent = supaOk ? 'ONLINE' : `ERR ${stateRes?.status || ''}`.trim();
    epSupa.className = `w-mono w-status ${supaOk ? 'ok' : 'err'}`;
  }
  const epRelay = $('ep-relay');
  if (epRelay) {
    epRelay.textContent = relayOk ? String(healthRes.data.mode || 'proxy').toUpperCase() : 'OFFLINE';
    epRelay.className = `w-mono w-status ${relayOk ? 'ok' : 'err'}`;
  }

  const now = new Date();
  const clock = $('w-sync-clock');
  if (clock) clock.textContent = now.toTimeString().slice(0, 8);

  // Supabase World State + Telemetry
  const world = stateRes?.data?.world || {};
  const lb = Array.isArray(stateRes?.data?.leaderboard) ? stateRes.data.leaderboard : [];
  const pings = Number(world.supabase_button_pings || 0);
  const push = world.last_supabase_push || null;

  if ($('kpi-pings')) $('kpi-pings').textContent = String(pings);
  if ($('kpi-players')) $('kpi-players').textContent = String(lb.length);
  if ($('ep-keys')) $('ep-keys').textContent = String(Object.keys(world).length);

  if (lastPingCount !== null && pings > lastPingCount) {
    const kpiCard = $('kpi-pings-card');
    kpiCard?.classList.add('flash');
    setTimeout(() => kpiCard?.classList.remove('flash'), 900);
    const intentLabel = push?.intent ? ` · ${push.intent}` : '';
    const coordsLabel = push ? ` (${push.x}, ${push.z})` : '';
    pushEvent(`Supabase ping #${pings}${intentLabel}${coordsLabel}`);
  } else if (lastPushTs !== null && push?.ts && push.ts !== lastPushTs) {
    pushEvent(`Telemetry update · ${push.intent || 'village'} (${push.x}, ${push.z})`);
  }
  lastPingCount = pings;
  if (push?.ts) lastPushTs = push.ts;

  if (push && typeof push === 'object') {
    if ($('tel-pos')) $('tel-pos').textContent = `${push.x ?? 0}, ${push.y ?? 0}, ${push.z ?? 0}`;
    if ($('tel-yaw')) $('tel-yaw').textContent = `${push.yaw ?? 0} rad`;
    if ($('tel-intent')) $('tel-intent').textContent = String(push.intent || 'village');
    if ($('tel-mode')) {
      $('tel-mode').textContent = `${push.autoDrive ? 'Auto' : 'Manual'} · ${Number(push.visited || 0)} visited`;
    }
    if ($('tel-age')) $('tel-age').textContent = fmtAge(push.ts);
  } else {
    if ($('tel-age')) $('tel-age').textContent = 'no push yet';
  }

  // Stats
  const stats = statsRes?.data || {};
  if ($('kpi-rooms')) {
    $('kpi-rooms').textContent = statsRes?.ok
      ? `${Number(stats.total_rooms || 0)} (${Number(stats.active_rooms || 0)})`
      : '--';
  }
  if ($('kpi-tasks')) {
    $('kpi-tasks').textContent = statsRes?.ok
      ? `${Number(stats.total_tasks || 0)} / ${Number(stats.total_messages || 0)}`
      : '--';
  }

  // Leaderboard
  if ($('lb-count')) $('lb-count').textContent = String(lb.length);
  const lbEl = $('w-leaderboard');
  if (lbEl) {
    lbEl.replaceChildren();
    if (!lb.length) {
      const empty = document.createElement('li');
      empty.className = 'w-muted';
      empty.textContent = 'No scores yet.';
      lbEl.appendChild(empty);
    } else {
      lb.slice(0, 12).forEach((p, idx) => {
        const li = document.createElement('li');
        li.className = 'w-row';
        const left = document.createElement('span');
        left.className = 'w-row-left';
        const rank = document.createElement('span');
        rank.className = `w-rank w-mono${idx < 3 ? ' top' : ''}`;
        rank.textContent = String(idx + 1);
        const name = document.createElement('span');
        name.className = 'w-row-title';
        name.textContent = String(p.name || 'Explorer');
        left.append(rank, name);
        const sc = document.createElement('span');
        sc.className = 'w-score w-mono';
        sc.textContent = `${Number(p.score || 0)}`;
        li.append(left, sc);
        lbEl.appendChild(li);
      });
    }
  }

  // 3D World Builds
  const builds = parseSignedBuilds(buildsRes?.data?.items);
  if ($('builds-count')) $('builds-count').textContent = String(builds.length);
  const bEl = $('w-builds');
  if (bEl) {
    bEl.replaceChildren();
    if (!builds.length) {
      const empty = document.createElement('li');
      empty.className = 'w-muted';
      empty.textContent = 'No recent builds.';
      bEl.appendChild(empty);
    } else {
      for (const b of builds.slice(0, 10)) {
        const li = document.createElement('li');
        const a = document.createElement('a');
        a.className = 'w-row';
        a.href = `../?world=1&plot=${encodeURIComponent(`${b.at[0]},${b.at[1]}`)}`;
        a.target = '_blank';
        a.rel = 'noopener';
        const left = document.createElement('span');
        left.className = 'w-row-left';
        const title = document.createElement('span');
        title.className = 'w-row-title';
        title.textContent = b.title;
        left.append(title);
        const meta = document.createElement('span');
        meta.className = 'w-muted w-mono';
        meta.textContent = `@${b.builder} · ${b.at[0]},${b.at[1]}`;
        a.append(left, meta);
        li.appendChild(a);
        bEl.appendChild(li);
      }
    }
  }

  // Corner Video Feed
  const vid = videoRes?.data;
  if (vid && vid.id) {
    if ($('vid-title')) $('vid-title').textContent = String(vid.title || vid.id);
    if ($('vid-sub')) $('vid-sub').textContent = `${vid.uploader || 'YouTube'} · ${vid.duration || 12}s`;
    if ($('vid-size')) $('vid-size').textContent = `${Math.round(Number(vid.sizeBytes || 0) / 1024)} KB`;
    if ($('vid-updated')) $('vid-updated').textContent = vid.updatedAt ? `Synced ${fmtAge(Date.parse(vid.updatedAt))}` : '';
    const poster = $('vid-poster');
    if (poster && vid.version && poster.dataset.ver !== vid.version) {
      poster.dataset.ver = vid.version;
      poster.src = `../assets/video/tunl-corner-poster.jpg?v=${encodeURIComponent(vid.version)}`;
    }
  }

  // Raw JSON Inspector
  const rawEl = $('w-raw-json');
  if (rawEl && !$('w-raw-wrap')?.classList.contains('hidden')) {
    rawEl.textContent = JSON.stringify(
      {
        supabase_world: world,
        leaderboard: lb.slice(0, 10),
        stats,
        relay: healthRes?.data || null,
        corner_video: vid || null,
        builds: builds.slice(0, 6),
      },
      null,
      2,
    );
  }
}

let inFlight = false;
async function pollAll() {
  if (inFlight) return;
  inFlight = true;
  const t0 = performance.now();
  try {
    const [stateRes, statsRes, buildsRes, healthRes, videoRes] = await Promise.all([
      fetchJson(`${SUPA_BASE}/v1/world/state`, SUPA_HEADERS).catch(() => ({ ok: false })),
      fetchJson(`${SUPA_BASE}/v1/stats`, SUPA_HEADERS).catch(() => ({ ok: false })),
      fetchJson(`${SUPA_BASE}/v1/world/builds?limit=15`, SUPA_HEADERS).catch(() => ({ ok: false })),
      fetchJson('../mp/health').catch(() => ({ ok: false })),
      fetchJson(`../assets/video/meta.json?cb=${Date.now()}`).catch(() => ({ ok: false })),
    ]);
    render({ stateRes, statsRes, buildsRes, healthRes, videoRes }, performance.now() - t0);
  } finally {
    inFlight = false;
  }
}

$('w-btn-refresh')?.addEventListener('click', () => {
  pollAll();
  showToast('Refreshed live data');
});

$('w-btn-json')?.addEventListener('click', () => {
  const wrap = $('w-raw-wrap');
  if (!wrap) return;
  const open = wrap.classList.toggle('hidden') === false;
  if (open && lastSnapshot) render(lastSnapshot, lastLatencyMs);
});

$('w-btn-copy-json')?.addEventListener('click', async () => {
  const txt = $('w-raw-json')?.textContent || '';
  if (!txt) return;
  try {
    await navigator.clipboard.writeText(txt);
    showToast('Copied JSON payload');
  } catch {
    showToast('Clipboard unavailable');
  }
});

$('w-btn-embed')?.addEventListener('click', async () => {
  const origin = window.location.origin.startsWith('http') ? window.location.origin : 'https://tunl.ac';
  const snippet = `<iframe src="${origin}/widget/?compact=1" width="380" height="460" style="border:0;border-radius:10px;overflow:hidden" loading="lazy" title="tunl.ac live widget"></iframe>`;
  try {
    await navigator.clipboard.writeText(snippet);
    showToast('Copied <iframe> widget code!');
  } catch {
    showToast(snippet);
  }
});

pollAll();
setInterval(() => {
  if (!document.hidden) pollAll();
}, POLL_MS);
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) pollAll();
});
