// Runtime Relay & Coordination Endpoint Discovery for tunl.ac
// - Hydrates synchronously from sessionStorage cache so startup has 0ms blocking delay
// - Defaults to wss://tunl.ac/ws + Supabase a2a-relay (works today with $0 infra)
// - Routes shared world storage through one authoritative store (/a2a on tunl.ac) so
//   ephemeral relay/coord cutovers never split-brain persistent world builds.

export const DEFAULT_WS_URL = 'wss://tunl.ac/ws';
export const DEFAULT_COORD_API_BASE = 'https://pqrrgnvjocofeazswerw.supabase.co/functions/v1/a2a-relay';

const CACHE_KEY = 'tunl_runtime_cfg_v1';
const CACHE_TTL_MS = 3 * 60 * 1000;

function readUrlOverrides() {
  if (typeof location === 'undefined') return { ws: '', api: '' };
  const qp = new URLSearchParams(location.search);
  const rawWs = (qp.get('ws') || '').trim();
  const rawApi = (qp.get('api') || qp.get('coord_api') || '').trim();
  return {
    ws: /^wss?:\/\//i.test(rawWs) ? rawWs : '',
    api: /^https?:\/\//i.test(rawApi) ? rawApi.replace(/\/+$/, '') : '',
  };
}

function isTunlProductionOrigin() {
  return (
    typeof location !== 'undefined' &&
    /^https:\/\/(?:www\.)?tunl\.ac$/i.test(location.origin)
  );
}

const overrides = readUrlOverrides();

function defaultWorldApiBase() {
  if (overrides.api) return overrides.api;
  if (isTunlProductionOrigin()) return `${location.origin}/a2a`;
  return DEFAULT_COORD_API_BASE;
}

const runtime = {
  wsUrl: overrides.ws || DEFAULT_WS_URL,
  coordApiBase: overrides.api || DEFAULT_COORD_API_BASE,
  worldApiBase: defaultWorldApiBase(),
  snapshotBase: overrides.api || '',
  vpsActive: false,
  mode: 'proxy',
  resolved: Boolean(overrides.ws && overrides.api),
};

function applyDiscovery(data) {
  if (!data || typeof data !== 'object') return false;
  const prevWs = runtime.wsUrl;
  const prevCoord = runtime.coordApiBase;
  const prevWorld = runtime.worldApiBase;
  const prevSnap = runtime.snapshotBase;

  const vpsActive = Boolean(data.vps_active);
  runtime.vpsActive = vpsActive;
  runtime.mode = String(data.mode || (vpsActive ? 'vps' : 'proxy'));

  if (!overrides.ws && typeof data.ws_url === 'string' && /^wss?:\/\//i.test(data.ws_url)) {
    runtime.wsUrl = data.ws_url.trim();
  }
  if (!overrides.api && typeof data.coord_url === 'string' && /^https?:\/\//i.test(data.coord_url)) {
    runtime.coordApiBase = data.coord_url.trim().replace(/\/+$/, '');
  }
  // Only switch worldApiBase when explicitly advertised by world_url; otherwise keep the
  // single edge-routed /a2a endpoint on tunl.ac so coord/WS cutovers never split world state.
  if (!overrides.api && typeof data.world_url === 'string' && /^https?:\/\//i.test(data.world_url)) {
    runtime.worldApiBase = data.world_url.trim().replace(/\/+$/, '');
  }
  if (!overrides.api && typeof data.snapshot_url === 'string' && /^https?:\/\//i.test(data.snapshot_url)) {
    runtime.snapshotBase = data.snapshot_url.trim().replace(/\/+$/, '');
  }
  return (
    runtime.wsUrl !== prevWs ||
    runtime.coordApiBase !== prevCoord ||
    runtime.worldApiBase !== prevWorld ||
    runtime.snapshotBase !== prevSnap
  );
}

// Synchronous cache hydration at module load (0ms startup overhead)
let hydratedFromCache = false;
if (typeof sessionStorage !== 'undefined') {
  try {
    const cached = JSON.parse(sessionStorage.getItem(CACHE_KEY) || 'null');
    if (cached && cached.ts && Date.now() - cached.ts < CACHE_TTL_MS && cached.data) {
      applyDiscovery(cached.data);
      hydratedFromCache = true;
      runtime.resolved = true;
    }
  } catch {}
}

export function getRuntimeConfig() {
  return runtime;
}

export function isSupabaseUrl(url) {
  return typeof url === 'string' && url.includes('.supabase.co');
}

const upgradeListeners = new Set();
export function onRuntimeConfigUpgrade(fn) {
  if (typeof fn !== 'function') return () => {};
  upgradeListeners.add(fn);
  return () => upgradeListeners.delete(fn);
}

let resolvePromise = null;

export async function resolveRuntimeConfig({ force = false } = {}) {
  if (!force && (runtime.resolved || hydratedFromCache)) return runtime;
  if (resolvePromise && !force) return resolvePromise;

  if (
    typeof location !== 'undefined' &&
    /^https?:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?$/i.test(location.origin)
  ) {
    runtime.resolved = true;
    return runtime;
  }

  const healthUrl =
    typeof location !== 'undefined' && location.protocol.startsWith('http')
      ? '/mp/health'
      : 'https://tunl.ac/mp/health';

  resolvePromise = (async () => {
    const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), 1200) : null;
    try {
      const res = await fetch(healthUrl, {
        cache: 'no-store',
        ...(ctrl ? { signal: ctrl.signal } : {}),
      });
      if (res.ok) {
        const data = await res.json().catch(() => null);
        if (data && data.ok) {
          const changed = applyDiscovery(data);
          try {
            sessionStorage.setItem(CACHE_KEY, JSON.stringify({ ts: Date.now(), data }));
          } catch {}
          if (changed) {
            for (const fn of upgradeListeners) {
              try { fn(runtime); } catch {}
            }
          }
        }
      }
    } catch {
      // Fall back cleanly to defaults
    } finally {
      if (timer) clearTimeout(timer);
      runtime.resolved = true;
      resolvePromise = null;
    }
    return runtime;
  })();

  return resolvePromise;
}
