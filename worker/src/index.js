// tunl Relay Edge Router — Cloudflare Worker
// Supports 3 deployment modes with ZERO changes to shipped games:
//   1. RELAY_MODE="proxy" (default, CF Free $0/mo):
//        - Proxies wss://tunl.ac/ws -> UPSTREAM_WS_URL (standalone Rust VPS relay) or Supabase Realtime
//        - Proxies https://tunl.ac/mp/* -> UPSTREAM_GATE_URL (standalone Rust VPS relay) or Supabase mp-gate
//   2. RELAY_MODE="durable-object" (CF Workers Paid $5/mo, zero Supabase Realtime):
//        - Routes wss://tunl.ac/ws?room=mp:<game>:<room> directly to per-room TunlRoom Durable Objects
//          using the WebSocket Hibernation API (20:1 WS message ratio, $0 outbound fan-out)
//   3. Hybrid VPS Direct Cutover:
//        - Set TUNL_MP_WS_URL="wss://ws.tunl.ac/ws" so /mp/v1/connect directs clients straight to a
//          DNS-only $5/mo regional Rust VPS (~35ms Mumbai / local ping, zero CF Free detour).

import { TunlRoom } from './room-do.js';

export { TunlRoom };

const DEFAULT_SUPABASE_HOST = 'pqrrgnvjocofeazswerw.supabase.co';
const DEFAULT_SUPABASE_ANON_KEY = 'sb_publishable_tOu0bXrFAercs9IBDlPWuQ_xqGnFw8i';

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-host-secret, x-peer-token, x-join-key',
  'Access-Control-Max-Age': '86400',
};

const HOP_BY_HOP_OR_LEAKY_RESPONSE_HEADERS = [
  'set-cookie',
  'server',
  'via',
  'x-served-by',
  'x-envoy-upstream-service-time',
  'x-kong-upstream-latency',
  'x-kong-proxy-latency',
  'x-sb-edge-region',
  'x-deno-execution-id',
  'endpoint-load-metrics',
];

function getConfig(env) {
  const relayMode = String(env?.RELAY_MODE || 'proxy').trim().toLowerCase();
  const supabaseHost = String(env?.SUPABASE_HOST || DEFAULT_SUPABASE_HOST)
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/\/+$/, '');
  const supabaseAnonKey = String(env?.SUPABASE_ANON_KEY || DEFAULT_SUPABASE_ANON_KEY).trim();
  const customWsUrl = String(env?.TUNL_MP_WS_URL || '').trim();
  const upstreamWsUrl = String(env?.UPSTREAM_WS_URL || '').trim();
  const upstreamGateUrl = String(env?.UPSTREAM_GATE_URL || '').trim().replace(/\/+$/, '');
  const upstreamCoordUrl = String(env?.UPSTREAM_COORD_URL || '').trim().replace(/\/+$/, '');
  return {
    relayMode,
    supabaseHost,
    supabaseAnonKey,
    customWsUrl,
    upstreamWsUrl,
    upstreamGateUrl,
    upstreamCoordUrl,
  };
}

function buildPublicWsUrl(requestUrl, customWsUrl, roomHint = '') {
  const base = customWsUrl || `${requestUrl.protocol === 'http:' ? 'ws:' : 'wss:'}//${requestUrl.host}/ws`;
  if (!roomHint) return base;
  const sep = base.includes('?') ? '&' : '?';
  return `${base}${sep}room=${roomHint}`;
}

function stripUpstreamResponseHeaders(upstreamHeaders) {
  const headers = new Headers();
  for (const [rawKey, value] of upstreamHeaders.entries()) {
    const key = rawKey.toLowerCase();
    if (key.startsWith('sb-')) continue;
    if (key.startsWith('cf-')) continue;
    if (key.startsWith('x-supabase-')) continue;
    if (HOP_BY_HOP_OR_LEAKY_RESPONSE_HEADERS.includes(key)) continue;
    headers.append(rawKey, value);
  }
  for (const [k, v] of Object.entries(CORS_HEADERS)) {
    headers.set(k, v);
  }
  headers.set('Cache-Control', 'no-store');
  return headers;
}

function buildUpstreamHeaders(requestHeaders, { isWebSocket = false, apiKey = '' } = {}) {
  const headers = new Headers();
  for (const [rawKey, value] of requestHeaders.entries()) {
    const key = rawKey.toLowerCase();
    // Never forward incoming Host, cookies, or Cloudflare internal headers to upstream
    if (key === 'host' || key === 'cookie' || key.startsWith('cf-')) continue;
    if (!isWebSocket && (key === 'apikey' || key === 'authorization')) continue;
    headers.set(rawKey, value);
  }
  if (!isWebSocket && apiKey) {
    headers.set('apikey', apiKey);
  }
  return headers;
}

function cleanRoomKey(raw) {
  const s = String(raw || '')
    .trim()
    .replace(/[^a-zA-Z0-9:_-]/g, '')
    .slice(0, 80);
  return s || 'global-shard-0';
}

async function handleWebSocket(request, url, env, config, fetchImpl) {
  const upgrade = request.headers.get('Upgrade');
  if (!upgrade || upgrade.toLowerCase() !== 'websocket') {
    return new Response(
      JSON.stringify({
        error: 'Expected WebSocket upgrade (connect with wss://tunl.ac/ws)',
        mode: config.relayMode,
      }),
      {
        status: 426,
        headers: {
          ...CORS_HEADERS,
          'Content-Type': 'application/json; charset=utf-8',
          Upgrade: 'websocket',
        },
      },
    );
  }

  // Mode 2: Native Cloudflare Durable Object room shard (zero Supabase Realtime!)
  if (config.relayMode === 'durable-object' && env?.TUNL_ROOM) {
    const roomKey = cleanRoomKey(url.searchParams.get('room'));
    const stub = env.TUNL_ROOM.get(env.TUNL_ROOM.idFromName(roomKey));
    return stub.fetch(request);
  }

  // Mode 1A: Proxy to standalone Rust relay (e.g. UPSTREAM_WS_URL=https://ws.tunl.ac/ws)
  if (config.upstreamWsUrl) {
    const upstream = new URL(config.upstreamWsUrl.replace(/^wss:/i, 'https:').replace(/^ws:/i, 'http:'));
    for (const [k, v] of url.searchParams.entries()) {
      if (k.toLowerCase() === 'apikey') continue;
      upstream.searchParams.set(k, v);
    }
    const upstreamHeaders = buildUpstreamHeaders(request.headers, { isWebSocket: true });
    return fetchImpl(
      new Request(upstream.toString(), {
        method: 'GET',
        headers: upstreamHeaders,
      }),
    );
  }

  // Mode 1B: Default proxy to Supabase Realtime (apikey injected server-side, room hint stripped)
  const upstream = new URL(`https://${config.supabaseHost}/realtime/v1/websocket`);
  for (const [k, v] of url.searchParams.entries()) {
    const lower = k.toLowerCase();
    if (lower === 'apikey' || lower === 'room') continue;
    upstream.searchParams.set(k, v);
  }
  if (!upstream.searchParams.has('vsn')) {
    upstream.searchParams.set('vsn', '1.0.0');
  }
  upstream.searchParams.set('apikey', config.supabaseAnonKey);

  const upstreamHeaders = buildUpstreamHeaders(request.headers, { isWebSocket: true });
  return fetchImpl(
    new Request(upstream.toString(), {
      method: 'GET',
      headers: upstreamHeaders,
    }),
  );
}

function buildHealthPayload(url, config) {
  const vpsActive = Boolean(config.customWsUrl || config.upstreamWsUrl || config.upstreamCoordUrl);
  const coordUrl = config.upstreamCoordUrl || '';
  const snapshotUrl = config.upstreamCoordUrl || '';
  return {
    ok: true,
    service: 'tunl-relay-proxy',
    mode: vpsActive ? 'vps' : config.relayMode,
    vps_active: vpsActive,
    ws_url: buildPublicWsUrl(url, config.customWsUrl),
    ...(coordUrl ? { coord_url: coordUrl, snapshot_url: snapshotUrl } : {}),
  };
}

async function handleMpGate(request, url, config, fetchImpl) {
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  const subPath = url.pathname.slice('/mp'.length) || '/';
  if (request.method === 'GET' && (subPath === '/health' || subPath === '/health/')) {
    return new Response(
      JSON.stringify(buildHealthPayload(url, config)),
      {
        status: 200,
        headers: {
          ...CORS_HEADERS,
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
        },
      },
    );
  }

  const useCustomGate = Boolean(config.upstreamGateUrl);
  const upstream = useCustomGate
    ? new URL(`${config.upstreamGateUrl}${subPath}${url.search}`)
    : new URL(`https://${config.supabaseHost}/functions/v1/mp-gate${subPath}${url.search}`);

  const upstreamHeaders = buildUpstreamHeaders(request.headers, {
    isWebSocket: false,
    apiKey: useCustomGate ? '' : config.supabaseAnonKey,
  });

  const hasBody = request.method !== 'GET' && request.method !== 'HEAD';
  const body = hasBody ? await request.arrayBuffer() : undefined;
  const upstreamResp = await fetchImpl(
    new Request(upstream.toString(), {
      method: request.method,
      headers: upstreamHeaders,
      body,
      redirect: 'follow',
    }),
  );

  const responseHeaders = stripUpstreamResponseHeaders(upstreamResp.headers);

  // Rewrite ws_url on /v1/connect so clients stay on wss://tunl.ac/ws?room=... (or TUNL_MP_WS_URL)
  const isConnectRoute = subPath === '/v1/connect' || subPath === '/v1/connect/';
  const contentType = upstreamResp.headers.get('content-type') || '';
  if (isConnectRoute && contentType.includes('application/json')) {
    const rawText = await upstreamResp.text();
    try {
      const data = JSON.parse(rawText);
      if (data && typeof data === 'object' && upstreamResp.ok && data.allowed !== false) {
        const roomHint =
          data.game_id && data.room_code ? `mp:${data.game_id}:${data.room_code}` : '';
        const returnedWs = typeof data.ws_url === 'string' ? data.ws_url : '';
        const pointsToSupabase =
          !returnedWs ||
          returnedWs.includes(config.supabaseHost) ||
          returnedWs.includes('.supabase.co');
        const pointsToBareTunl = returnedWs === 'wss://tunl.ac/ws' || returnedWs === 'wss://tunl.ac/ws/';
        if (config.customWsUrl || pointsToSupabase || pointsToBareTunl) {
          data.ws_url = buildPublicWsUrl(url, config.customWsUrl, roomHint);
        }
        responseHeaders.delete('content-length');
        responseHeaders.set('Content-Type', 'application/json; charset=utf-8');
        return new Response(JSON.stringify(data), {
          status: upstreamResp.status,
          headers: responseHeaders,
        });
      }
    } catch {
      // Fall through with original text if upstream body wasn't valid JSON
    }
    responseHeaders.delete('content-length');
    return new Response(rawText, {
      status: upstreamResp.status,
      headers: responseHeaders,
    });
  }

  return new Response(upstreamResp.body, {
    status: upstreamResp.status,
    headers: responseHeaders,
  });
}

async function handleCoordProxy(request, url, config, fetchImpl) {
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  const subPath = url.pathname.slice('/a2a'.length) || '/';
  const useCustomCoord = Boolean(config.upstreamCoordUrl);
  const upstream = useCustomCoord
    ? new URL(`${config.upstreamCoordUrl}${subPath}${url.search}`)
    : new URL(`https://${config.supabaseHost}/functions/v1/a2a-relay${subPath}${url.search}`);

  const upstreamHeaders = buildUpstreamHeaders(request.headers, {
    isWebSocket: false,
    apiKey: useCustomCoord ? '' : config.supabaseAnonKey,
  });
  if (!useCustomCoord && config.supabaseAnonKey) {
    upstreamHeaders.set('authorization', `Bearer ${config.supabaseAnonKey}`);
  }

  const hasBody = request.method !== 'GET' && request.method !== 'HEAD';
  const body = hasBody ? await request.arrayBuffer() : undefined;
  const upstreamResp = await fetchImpl(
    new Request(upstream.toString(), {
      method: request.method,
      headers: upstreamHeaders,
      body,
      redirect: 'follow',
    }),
  );

  const responseHeaders = stripUpstreamResponseHeaders(upstreamResp.headers);
  return new Response(upstreamResp.body, {
    status: upstreamResp.status,
    headers: responseHeaders,
  });
}

export function createWorkerHandler(fetchImpl) {
  const doFetch = fetchImpl || ((...args) => fetch(...args));

  return {
    async fetch(request, env) {
      const url = new URL(request.url);
      const config = getConfig(env);

      // WebSocket realtime endpoint: wss://tunl.ac/ws (or /ws/)
      if (url.pathname === '/ws' || url.pathname === '/ws/') {
        return handleWebSocket(request, url, env, config, doFetch);
      }

      // Control plane proxy: https://tunl.ac/mp/*
      if (url.pathname === '/mp' || url.pathname.startsWith('/mp/')) {
        return handleMpGate(request, url, config, doFetch);
      }

      // Multi-AI Swarm Coordination API proxy: https://tunl.ac/a2a/* (Rust tunl-relay or Supabase a2a-relay)
      if (url.pathname === '/a2a' || url.pathname.startsWith('/a2a/')) {
        return handleCoordProxy(request, url, config, doFetch);
      }

      // Worker health endpoint (useful on *.workers.dev before binding tunl.ac routes)
      if (url.pathname === '/health' && url.hostname.endsWith('.workers.dev')) {
        return new Response(
          JSON.stringify(buildHealthPayload(url, config)),
          {
            status: 200,
            headers: {
              ...CORS_HEADERS,
              'Content-Type': 'application/json; charset=utf-8',
              'Cache-Control': 'no-store',
            },
          },
        );
      }

      // Any other matched path passes through to origin (GitHub Pages)
      return doFetch(request);
    },
  };
}

export default createWorkerHandler();
