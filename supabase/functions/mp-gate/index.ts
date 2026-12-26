// tunlMP Control Plane Edge Function (`mp-gate`)
// Provides per-game room isolation, live CCU metering, free-tier caps,
// and dynamic `ws_url` routing (lets you migrate all distributed games to
// Cloudflare Durable Objects / wss://relay.tunl.ac later via 1 env var).

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.49.1';

const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
};

const DEFAULT_PUBLIC_ANON = 'sb_publishable_tOu0bXrFAercs9IBDlPWuQ_xqGnFw8i';
const ACTIVE_WINDOW_MS = 90_000;

function jsonResp(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS_HEADERS, 'Content-Type': 'application/json; charset=utf-8' },
  });
}

function getServiceClient() {
  const url = Deno.env.get('SUPABASE_URL') ?? '';
  const key = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
  if (!url || !key) throw new Error('Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY');
  return createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
}

function cleanSlug(raw: unknown, fallback: string, maxLen = 40): string {
  const s = String(raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLen);
  return s || fallback;
}

function cleanRoom(raw: unknown): string {
  const s = String(raw ?? '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9_-]/g, '')
    .slice(0, 24);
  return s || 'LOBBY';
}

function resolveRelayWsUrl(): string {
  const custom = (Deno.env.get('TUNL_MP_WS_URL') ?? '').trim();
  if (custom) return custom;
  const sbUrl = (Deno.env.get('SUPABASE_URL') ?? 'https://pqrrgnvjocofeazswerw.supabase.co')
    .replace(/^https?:\/\//, '')
    .replace(/\/+$/, '');
  const pubKey = (Deno.env.get('TUNL_PUBLIC_ANON_KEY') ?? DEFAULT_PUBLIC_ANON).trim();
  return `wss://${sbUrl}/realtime/v1/websocket?apikey=${encodeURIComponent(pubKey)}&vsn=1.0.0`;
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS_HEADERS });

  try {
    const url = new URL(req.url);
    const idx = url.pathname.indexOf('/v1/');
    const routePath = idx >= 0 ? url.pathname.slice(idx) : url.pathname;
    const sb = getServiceClient();

    // GET /v1/stats — Public live telemetry for tunl.ac status bar & dashboard
    if (req.method === 'GET' && routePath === '/v1/stats') {
      const cutoff = new Date(Date.now() - ACTIVE_WINDOW_MS).toISOString();
      const [gamesRes, activeRes] = await Promise.all([
        sb
          .schema('tunl')
          .from('mp_games')
          .select('game_id, engine, plan, total_joins, last_seen')
          .order('last_seen', { ascending: false })
          .limit(50),
        sb
          .schema('tunl')
          .from('mp_sessions')
          .select('game_id, room_code')
          .gte('last_seen', cutoff),
      ]);

      const games = gamesRes.data ?? [];
      const active = activeRes.data ?? [];
      const uniqueRooms = new Set(active.map((r: Record<string, unknown>) => `${r.game_id}:${r.room_code}`));
      const totalJoins = games.reduce(
        (acc: number, g: Record<string, unknown>) => acc + Number(g.total_joins ?? 0),
        0,
      );

      return jsonResp({
        ok: true,
        games_count: games.length,
        active_players: active.length,
        active_rooms: uniqueRooms.size,
        total_joins: totalJoins,
        recent_games: games.slice(0, 8),
      });
    }

    // POST /v1/connect — Single-RPC atomic game join, CCU cap, and dynamic ws_url
    if (req.method === 'POST' && routePath === '/v1/connect') {
      const body = await req.json().catch(() => ({}));
      const gameId = cleanSlug(body.game_id, 'default-game', 40);
      const roomCode = cleanRoom(body.room_code);
      const playerId = cleanSlug(body.player_id, `p-${crypto.randomUUID().slice(0, 8)}`, 36);
      const engine = cleanSlug(body.engine, 'web', 20);
      const origin = String(body.origin ?? req.headers.get('origin') ?? '').slice(0, 160);

      const { data, error } = await sb.schema('tunl').rpc('mp_connect', {
        p_game_id: gameId,
        p_room_code: roomCode,
        p_player_id: playerId,
        p_engine: engine,
        p_origin: origin,
      });

      if (error) throw new Error(error.message);
      const result = (data ?? {}) as Record<string, unknown>;

      if (result.allowed === false) {
        return jsonResp(result, 429);
      }

      return jsonResp({
        allowed: true,
        game_id: gameId,
        room_code: roomCode,
        topic: `realtime:mp:${gameId}:${roomCode}`,
        ws_url: resolveRelayWsUrl(),
        active_ccu: Number(result.active_ccu ?? 1),
        max_ccu: Number(result.max_ccu ?? 20),
        plan: String(result.plan ?? 'free'),
      });
    }

    // POST /v1/heartbeat — Single-RPC heartbeat to keep live CCU fresh
    if (req.method === 'POST' && routePath === '/v1/heartbeat') {
      const body = await req.json().catch(() => ({}));
      const gameId = cleanSlug(body.game_id, 'default-game', 40);
      const roomCode = cleanRoom(body.room_code);
      const playerId = cleanSlug(body.player_id, '', 36);
      const engine = cleanSlug(body.engine, 'web', 20);
      if (!playerId) return jsonResp({ error: 'player_id required' }, 400);

      const { error } = await sb.schema('tunl').rpc('mp_heartbeat', {
        p_game_id: gameId,
        p_room_code: roomCode,
        p_player_id: playerId,
        p_engine: engine,
      });
      if (error) throw new Error(error.message);
      return jsonResp({ ok: true });
    }

    return jsonResp({ error: 'endpoint not found' }, 404);
  } catch (e) {
    console.error('mp-gate error:', e);
    return jsonResp({ error: e instanceof Error ? e.message : 'internal error' }, 500);
  }
});
