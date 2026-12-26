// tunl Relay Proxy — Cloudflare Worker
// Masks Supabase Realtime WebSockets and mp-gate behind https://tunl.ac:
//   - wss://tunl.ac/ws        -> Supabase Realtime WebSocket (apikey injected server-side)
//   - https://tunl.ac/mp/*    -> Supabase Edge Function `mp-gate` (apikey injected server-side)
//   - https://tunl.ac/mp/health -> Lightweight edge health check
//
// All other paths on tunl.ac stay on GitHub Pages untouched.

const DEFAULT_SUPABASE_HOST = 'pqrrgnvjocofeazswerw.supabase.co';
const DEFAULT_SUPABASE_ANON_KEY = 'sb_publishable_tOu0bXrFAercs9IBDlPWuQ_xqGnFw8i';

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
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
  const supabaseHost = String(env?.SUPABASE_HOST || DEFAULT_SUPABASE_HOST)
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/\/+$/, '');
  const supabaseAnonKey = String(env?.SUPABASE_ANON_KEY || DEFAULT_SUPABASE_ANON_KEY).trim();
  const customWsUrl = String(env?.TUNL_MP_WS_URL || '').trim();
  return { supabaseHost, supabaseAnonKey, customWsUrl };
}

function buildPublicWsUrl(requestUrl, customWsUrl) {
  if (customWsUrl) return customWsUrl;
  const proto = requestUrl.protocol === 'http:' ? 'ws:' : 'wss:';
  return `${proto}//${requestUrl.host}/ws`;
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

async function handleWebSocket(request, url, config, fetchImpl) {
  const upgrade = request.headers.get('Upgrade');
  if (!upgrade || upgrade.toLowerCase() !== 'websocket') {
    return new Response(
      JSON.stringify({
        error: 'Expected WebSocket upgrade (connect with wss://tunl.ac/ws)',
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

  const upstream = new URL(`https://${config.supabaseHost}/realtime/v1/websocket`);
  // Preserve safe query params (e.g. vsn) while always injecting server-side apikey
  for (const [k, v] of url.searchParams.entries()) {
    if (k.toLowerCase() === 'apikey') continue;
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

async function handleMpGate(request, url, config, fetchImpl) {
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  const subPath = url.pathname.slice('/mp'.length) || '/';
  if (request.method === 'GET' && (subPath === '/health' || subPath === '/health/')) {
    return new Response(
      JSON.stringify({ ok: true, service: 'tunl-relay-proxy', ws_url: buildPublicWsUrl(url, config.customWsUrl) }),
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

  const upstream = new URL(`https://${config.supabaseHost}/functions/v1/mp-gate${subPath}${url.search}`);
  const upstreamHeaders = buildUpstreamHeaders(request.headers, {
    isWebSocket: false,
    apiKey: config.supabaseAnonKey,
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

  // Rewrite ws_url on /v1/connect so clients stay on wss://tunl.ac/ws even if
  // mp-gate returns a raw *.supabase.co URL. Preserve any non-Supabase custom relay URL.
  const isConnectRoute = subPath === '/v1/connect' || subPath === '/v1/connect/';
  const contentType = upstreamResp.headers.get('content-type') || '';
  if (isConnectRoute && contentType.includes('application/json')) {
    const rawText = await upstreamResp.text();
    try {
      const data = JSON.parse(rawText);
      if (data && typeof data === 'object' && upstreamResp.ok && data.allowed !== false) {
        const returnedWs = typeof data.ws_url === 'string' ? data.ws_url : '';
        const pointsToSupabase =
          !returnedWs ||
          returnedWs.includes(config.supabaseHost) ||
          returnedWs.includes('.supabase.co');
        if (pointsToSupabase) {
          data.ws_url = buildPublicWsUrl(url, config.customWsUrl);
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

export function createWorkerHandler(fetchImpl) {
  const doFetch = fetchImpl || ((...args) => fetch(...args));

  return {
    async fetch(request, env) {
      const url = new URL(request.url);
      const config = getConfig(env);

      // WebSocket realtime endpoint: wss://tunl.ac/ws (or /ws/)
      if (url.pathname === '/ws' || url.pathname === '/ws/') {
        return handleWebSocket(request, url, config, doFetch);
      }

      // Control plane proxy: https://tunl.ac/mp/*
      if (url.pathname === '/mp' || url.pathname.startsWith('/mp/')) {
        return handleMpGate(request, url, config, doFetch);
      }

      // Worker health endpoint (useful on *.workers.dev before binding tunl.ac routes)
      if (url.pathname === '/health' && url.hostname.endsWith('.workers.dev')) {
        return new Response(
          JSON.stringify({ ok: true, service: 'tunl-relay-proxy', ws_url: buildPublicWsUrl(url, config.customWsUrl) }),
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

      // Any other matched path (e.g., /ws-something if caught by tunl.ac/ws*) passes through to origin (GitHub Pages)
      return doFetch(request);
    },
  };
}

export default createWorkerHandler();
