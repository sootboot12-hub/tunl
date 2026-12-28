import assert from 'node:assert/strict';
import { createWorkerHandler } from './src/index.js';

const ENV = {
  RELAY_MODE: 'proxy',
  SUPABASE_HOST: 'pqrrgnvjocofeazswerw.supabase.co',
  SUPABASE_ANON_KEY: 'test_server_side_key',
};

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

  console.log(`\nAll ${passed} worker tests passed.`);
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
