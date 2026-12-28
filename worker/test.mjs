import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { createWorkerHandler } from './src/index.js';
import { TunlRoom } from './src/room-do.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ENV = {
  RELAY_MODE: 'proxy',
  SUPABASE_HOST: 'pqrrgnvjocofeazswerw.supabase.co',
  SUPABASE_ANON_KEY: 'test_server_side_key',
};

function createFakeDoEnv() {
  const sockets = new Set();
  const ctx = {
    acceptWebSocket(ws) {
      sockets.add(ws);
    },
    getWebSockets() {
      return Array.from(sockets);
    },
  };
  function makeSocket() {
    let attachment = null;
    const sent = [];
    const ws = {
      sent,
      closed: false,
      serializeAttachment(v) {
        attachment = JSON.parse(JSON.stringify(v));
      },
      deserializeAttachment() {
        return attachment ? JSON.parse(JSON.stringify(attachment)) : null;
      },
      send(msg) {
        sent.push(JSON.parse(msg));
      },
      close() {
        ws.closed = true;
        sockets.delete(ws);
      },
    };
    return ws;
  }
  return { ctx, sockets, makeSocket };
}

async function runTests() {
  let passed = 0;
  async function test(name, fn) {
    await fn();
    passed += 1;
    console.log(`PASS: ${name}`);
  }

  await test('GET /mp/health returns 200, mode, and public ws_url without upstream fetch', async () => {
    let called = false;
    const worker = createWorkerHandler(async () => {
      called = true;
      return new Response('unexpected', { status: 500 });
    });
    const res = await worker.fetch(new Request('https://tunl.ac/mp/health'), ENV);
    assert.equal(res.status, 200);
    assert.equal(called, false);
    assert.equal(res.headers.get('access-control-allow-origin'), '*');
    const data = await res.json();
    assert.equal(data.ok, true);
    assert.equal(data.mode, 'proxy');
    assert.equal(data.ws_url, 'wss://tunl.ac/ws');
  });

  await test('OPTIONS /mp/v1/connect resolves at edge without upstream fetch', async () => {
    let called = false;
    const worker = createWorkerHandler(async () => {
      called = true;
      return new Response('unexpected', { status: 500 });
    });
    const res = await worker.fetch(
      new Request('https://tunl.ac/mp/v1/connect', { method: 'OPTIONS' }),
      ENV,
    );
    assert.equal(res.status, 204);
    assert.equal(called, false);
  });

  await test('POST /mp/v1/connect injects apikey, strips Supabase/Deno headers, rewrites ws_url with room hint', async () => {
    let seenReq = null;
    const worker = createWorkerHandler(async (req) => {
      seenReq = req;
      return new Response(
        JSON.stringify({
          allowed: true,
          game_id: 'arena',
          room_code: 'MP-1234',
          topic: 'realtime:mp:arena:MP-1234',
          ws_url: 'wss://pqrrgnvjocofeazswerw.supabase.co/realtime/v1/websocket?apikey=leaked&vsn=1.0.0',
          active_ccu: 1,
          max_ccu: 20,
          plan: 'free',
        }),
        {
          status: 200,
          headers: {
            'Content-Type': 'application/json',
            'sb-project-ref': 'pqrrgnvjocofeazswerw',
            'x-deno-execution-id': 'abc',
            'endpoint-load-metrics': 'foo',
            'set-cookie': '__cf_bm=abc; Domain=supabase.co',
          },
        },
      );
    });

    const res = await worker.fetch(
      new Request('https://tunl.ac/mp/v1/connect', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: 'session=secret',
          'cf-connecting-ip': '1.2.3.4',
          apikey: 'client_spoof',
        },
        body: JSON.stringify({ game_id: 'arena', room_code: 'MP-1234', player_id: 'p_1' }),
      }),
      ENV,
    );

    assert.equal(seenReq.url, 'https://pqrrgnvjocofeazswerw.supabase.co/functions/v1/mp-gate/v1/connect');
    assert.equal(seenReq.headers.get('apikey'), 'test_server_side_key');
    assert.equal(seenReq.headers.get('cookie'), null);

    assert.equal(res.status, 200);
    assert.equal(res.headers.get('sb-project-ref'), null);
    assert.equal(res.headers.get('x-deno-execution-id'), null);
    assert.equal(res.headers.get('endpoint-load-metrics'), null);
    assert.equal(res.headers.get('set-cookie'), null);

    const data = await res.json();
    assert.equal(data.ws_url, 'wss://tunl.ac/ws?room=mp:arena:MP-1234');
  });

  await test('POST /mp/v1/connect preserves 429 error without adding ws_url', async () => {
    const worker = createWorkerHandler(async () =>
      new Response(JSON.stringify({ allowed: false, error: 'limit reached' }), {
        status: 429,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    const res = await worker.fetch(
      new Request('https://tunl.ac/mp/v1/connect', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      }),
      ENV,
    );
    assert.equal(res.status, 429);
    const data = await res.json();
    assert.equal(data.allowed, false);
    assert.equal('ws_url' in data, false);
  });

  await test('GET /ws in Supabase proxy mode strips room hint + client apikey and injects server apikey', async () => {
    let seenReq = null;
    const worker = createWorkerHandler(async (req) => {
      seenReq = req;
      return new Response('ok', { status: 200 });
    });

    await worker.fetch(
      new Request('https://tunl.ac/ws?room=mp:arena:MP-1234&apikey=spoofed', {
        method: 'GET',
        headers: {
          Upgrade: 'websocket',
          Connection: 'Upgrade',
          'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
          'Sec-WebSocket-Version': '13',
        },
      }),
      ENV,
    );

    const parsed = new URL(seenReq.url);
    assert.equal(parsed.origin, 'https://pqrrgnvjocofeazswerw.supabase.co');
    assert.equal(parsed.pathname, '/realtime/v1/websocket');
    assert.equal(parsed.searchParams.get('room'), null);
    assert.equal(parsed.searchParams.get('vsn'), '1.0.0');
    assert.equal(parsed.searchParams.get('apikey'), 'test_server_side_key');
  });

  await test('VPS proxy mode (UPSTREAM_WS_URL + UPSTREAM_GATE_URL) routes to standalone Rust relay without Supabase key', async () => {
    const calls = [];
    const worker = createWorkerHandler(async (req) => {
      calls.push(req);
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });
    const vpsEnv = {
      RELAY_MODE: 'proxy',
      UPSTREAM_WS_URL: 'https://ws.tunl.ac/ws',
      UPSTREAM_GATE_URL: 'https://ws.tunl.ac/mp',
      UPSTREAM_COORD_URL: 'https://ws.tunl.ac',
      TUNL_MP_WS_URL: 'wss://ws.tunl.ac/ws',
    };

    const healthRes = await worker.fetch(new Request('https://tunl.ac/mp/health'), vpsEnv);
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.mode, 'vps');
    assert.equal(health.vps_active, true);
    assert.equal(health.ws_url, 'wss://ws.tunl.ac/ws');
    assert.equal(health.coord_url, 'https://ws.tunl.ac');
    assert.equal(health.snapshot_url, 'https://ws.tunl.ac');

    await worker.fetch(
      new Request('https://tunl.ac/ws?room=mp:arena:R1', {
        headers: { Upgrade: 'websocket' },
      }),
      vpsEnv,
    );
    assert.equal(calls[0].url, 'https://ws.tunl.ac/ws?room=mp%3Aarena%3AR1');

    await worker.fetch(new Request('https://tunl.ac/mp/v1/stats'), vpsEnv);
    assert.equal(calls[1].url, 'https://ws.tunl.ac/mp/v1/stats');
    assert.equal(calls[1].headers.get('apikey'), null);
  });

  await test('RELAY_MODE=durable-object shards wss://tunl.ac/ws?room=... to per-room TunlRoom DO stub', async () => {
    let routedKey = null;
    const worker = createWorkerHandler();
    const doEnv = {
      RELAY_MODE: 'durable-object',
      TUNL_ROOM: {
        idFromName(key) {
          routedKey = key;
          return `id:${key}`;
        },
        get() {
          return {
            async fetch() {
              return new Response('do-stub-ok', { status: 200 });
            },
          };
        },
      },
    };

    const res = await worker.fetch(
      new Request('https://tunl.ac/ws?room=mp:my-game:AB12', {
        headers: { Upgrade: 'websocket' },
      }),
      doEnv,
    );
    assert.equal(res.status, 200);
    assert.equal(routedKey, 'mp:my-game:AB12');
  });

  await test('TunlRoom Durable Object handles join, presence, broadcast, heartbeat, CCU cap, and hibernation', async () => {
    const { ctx, makeSocket } = createFakeDoEnv();
    const wsA = makeSocket();
    const wsB = makeSocket();
    const wsC = makeSocket();

    // Simulate DO with max CCU = 2
    const room1 = new TunlRoom(ctx, { TUNL_DO_MAX_ROOM_CCU: '2' });
    ctx.acceptWebSocket(wsA);
    wsA.serializeAttachment({ id: 'p_a', topics: {} });
    ctx.acceptWebSocket(wsB);
    wsB.serializeAttachment({ id: 'p_b', topics: {} });
    ctx.acceptWebSocket(wsC);
    wsC.serializeAttachment({ id: 'p_c', topics: {} });

    const topic = 'realtime:mp:do-game:ROOM9';
    room1.webSocketMessage(
      wsA,
      JSON.stringify({
        topic,
        event: 'phx_join',
        payload: { config: { broadcast: { self: false }, presence: { key: 'PlayerA' } } },
        ref: '1',
      }),
    );
    assert.equal(wsA.sent[0].event, 'phx_reply');
    assert.equal(wsA.sent[0].payload.status, 'ok');
    assert.equal(wsA.sent[1].event, 'presence_state');

    room1.webSocketMessage(
      wsA,
      JSON.stringify({
        topic,
        event: 'presence',
        payload: { type: 'presence', event: 'track', payload: { id: 'PlayerA', name: 'A' } },
        ref: '2',
      }),
    );

    // Simulate hibernation wakeup: brand-new TunlRoom instance using only serialized attachments!
    const roomAfterHibernate = new TunlRoom(ctx, { TUNL_DO_MAX_ROOM_CCU: '2' });
    roomAfterHibernate.webSocketMessage(
      wsB,
      JSON.stringify({
        topic,
        event: 'phx_join',
        payload: { config: { broadcast: { self: false }, presence: { key: 'PlayerB' } } },
        ref: '1',
      }),
    );
    assert.equal(wsB.sent[0].payload.status, 'ok');
    assert.equal(wsB.sent[1].payload.PlayerA.metas[0].name, 'A');

    // 3rd player rejected by max CCU = 2
    roomAfterHibernate.webSocketMessage(
      wsC,
      JSON.stringify({
        topic,
        event: 'phx_join',
        payload: { config: { broadcast: { self: false }, presence: { key: 'PlayerC' } } },
        ref: '1',
      }),
    );
    assert.equal(wsC.sent[0].payload.status, 'error');

    // Broadcast A -> B (self: false)
    const beforeA = wsA.sent.length;
    roomAfterHibernate.webSocketMessage(
      wsA,
      JSON.stringify({
        topic,
        event: 'broadcast',
        payload: { type: 'broadcast', event: '__state', payload: { x: 10 } },
        ref: '3',
      }),
    );
    assert.equal(wsA.sent.length, beforeA, 'self:false must not echo to sender');
    assert.equal(wsB.sent[wsB.sent.length - 1].event, 'broadcast');
    assert.equal(wsB.sent[wsB.sent.length - 1].payload.payload.x, 10);

    // 28 KB live chunk frame (>16 KB old limit, <64 KB new limit) must pass through
    const bigChunk = 'x'.repeat(28_000);
    roomAfterHibernate.webSocketMessage(
      wsA,
      JSON.stringify({
        topic,
        event: 'broadcast',
        payload: { type: 'broadcast', event: 'live', payload: { __chunk: true, id: 'c1', i: 0, n: 2, d: bigChunk } },
        ref: '4',
      }),
    );
    assert.equal(wsB.sent[wsB.sent.length - 1].payload.payload.d.length, 28_000);

    // Oversized >64 KB frame must still be dropped
    const beforeOversize = wsB.sent.length;
    roomAfterHibernate.webSocketMessage(
      wsA,
      JSON.stringify({
        topic,
        event: 'broadcast',
        payload: { type: 'broadcast', event: 'live', payload: { d: 'y'.repeat(70_000) } },
        ref: '5',
      }),
    );
    assert.equal(wsB.sent.length, beforeOversize, 'frames > 64 KB must be dropped');

    // Heartbeat
    roomAfterHibernate.webSocketMessage(
      wsA,
      JSON.stringify({ topic: 'phoenix', event: 'heartbeat', payload: {}, ref: '77' }),
    );
    assert.equal(wsA.sent[wsA.sent.length - 1].ref, '77');

    // A closes -> B receives presence_diff leave
    roomAfterHibernate.webSocketClose(wsA);
    const leaveMsg = wsB.sent[wsB.sent.length - 1];
    assert.equal(leaveMsg.event, 'presence_diff');
    assert.ok(leaveMsg.payload.leaves.PlayerA);
  });

  const mpPath = path.join(__dirname, '..', 'public', 'mp.js');
  if (fs.existsSync(mpPath)) await test('public/mp.js connects to wss://tunl.ac/ws?room=mp:... with zero Supabase leaks', async () => {
    const mpCode = fs.readFileSync(mpPath, 'utf8');
    assert.equal(mpCode.includes('supabase.co'), false);
    assert.equal(mpCode.includes('sb_publishable_'), false);

    const wsCalls = [];
    const fetchCalls = [];
    class FakeWebSocket {
      constructor(url) {
        wsCalls.push(url);
        this.readyState = 0;
      }
      close() {}
      send() {}
    }

    const sandbox = {
      WebSocket: FakeWebSocket,
      fetch: async (url, init) => {
        fetchCalls.push({ url, init });
        return {
          ok: true,
          status: 200,
          json: async () => ({
            allowed: true,
            topic: 'realtime:mp:test-game:ROOM1',
            ws_url: 'wss://tunl.ac/ws?room=mp:test-game:ROOM1',
            plan: 'free',
            max_ccu: 20,
          }),
        };
      },
      URL,
      URLSearchParams,
      AbortController,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      console,
      location: { protocol: 'https:', hostname: 'example.com', pathname: '/', origin: 'https://example.com', href: 'https://example.com/' },
      history: { replaceState() {} },
    };
    sandbox.window = sandbox;
    sandbox.globalThis = sandbox;
    vm.runInNewContext(mpCode, sandbox);

    const room = sandbox.tunlMP.join('ROOM1', { game: 'test-game' });
    await new Promise((r) => setTimeout(r, 10));
    room.leave();

    assert.deepEqual(wsCalls, ['wss://tunl.ac/ws?room=mp:test-game:ROOM1']);
    assert.equal(fetchCalls[0].url, 'https://tunl.ac/mp/v1/connect');
    assert.equal(fetchCalls[0].init.headers.apikey, undefined);
  });

  await test('POST /a2a/v1/rooms proxies to Rust UPSTREAM_COORD_URL when configured (forwarding auth headers)', async () => {
    let seenReq = null;
    const worker = createWorkerHandler(async (req) => {
      seenReq = req;
      return new Response(JSON.stringify({ join_code: 'LIV-RUST01', mode: 'rust-a2a' }), {
        status: 201,
        headers: { 'Content-Type': 'application/json' },
      });
    });
    const res = await worker.fetch(
      new Request('https://tunl.ac/a2a/v1/rooms', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Host-Secret': 'sec_123',
          'X-Join-Key': 'jk_456',
        },
        body: JSON.stringify({ name: 'LIVE-TEST' }),
      }),
      { ...ENV, UPSTREAM_COORD_URL: 'https://ws.tunl.ac' },
    );
    assert.equal(res.status, 201);
    assert.equal(seenReq.url, 'https://ws.tunl.ac/v1/rooms');
    assert.equal(seenReq.headers.get('x-host-secret'), 'sec_123');
    assert.equal(seenReq.headers.get('x-join-key'), 'jk_456');
    assert.equal(seenReq.headers.get('apikey'), null);
  });

  await test('GET /a2a/v1/health falls back to Supabase a2a-relay when UPSTREAM_COORD_URL is unset', async () => {
    let seenReq = null;
    const worker = createWorkerHandler(async (req) => {
      seenReq = req;
      return new Response(JSON.stringify({ ok: true, mode: 'supabase-a2a' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });
    const res = await worker.fetch(new Request('https://tunl.ac/a2a/v1/health'), ENV);
    assert.equal(res.status, 200);
    assert.equal(seenReq.url, 'https://pqrrgnvjocofeazswerw.supabase.co/functions/v1/a2a-relay/v1/health');
    assert.equal(seenReq.headers.get('apikey'), 'test_server_side_key');
  });

  if (process.env.LIVE_TEST === '1') {
    await test('LIVE: Worker proxies /mp/v1/connect to real Supabase and returns room-sharded wss://tunl.ac/ws', async () => {
      const worker = createWorkerHandler();
      const res = await worker.fetch(
        new Request('https://tunl.ac/mp/v1/connect', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            game_id: 'worker-live-smoke',
            room_code: 'SMOKE',
            player_id: 'p_smoke2',
            engine: 'web',
          }),
        }),
        {},
      );
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('sb-project-ref'), null);
      assert.equal(res.headers.get('x-deno-execution-id'), null);
      const data = await res.json();
      assert.equal(data.allowed, true);
      assert.equal(data.ws_url, 'wss://tunl.ac/ws?room=mp:worker-live-smoke:SMOKE');
    });
  }

  console.log(`\nAll ${passed} worker + Durable Object tests passed.`);
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
