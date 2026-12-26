import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { createWorkerHandler } from './src/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ENV = {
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

  await test('GET /mp/health returns 200 and public ws_url without upstream fetch', async () => {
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
    assert.equal(res.headers.get('access-control-allow-origin'), '*');
  });

  await test('POST /mp/v1/connect injects apikey, strips Supabase headers, rewrites ws_url', async () => {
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
            'sb-gateway-version': '1',
            'set-cookie': '__cf_bm=abc; Domain=supabase.co',
            'x-sb-edge-region': 'eu-west-1',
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
    assert.equal(seenReq.headers.get('cf-connecting-ip'), null);

    assert.equal(res.status, 200);
    assert.equal(res.headers.get('sb-project-ref'), null);
    assert.equal(res.headers.get('sb-gateway-version'), null);
    assert.equal(res.headers.get('set-cookie'), null);
    assert.equal(res.headers.get('x-sb-edge-region'), null);
    assert.equal(res.headers.get('access-control-allow-origin'), '*');

    const data = await res.json();
    assert.equal(data.ws_url, 'wss://tunl.ac/ws');
    assert.equal(data.topic, 'realtime:mp:arena:MP-1234');
  });

  await test('POST /mp/v1/connect preserves non-Supabase custom relay ws_url', async () => {
    const worker = createWorkerHandler(async () =>
      new Response(
        JSON.stringify({
          allowed: true,
          topic: 'realtime:mp:arena:MP-1234',
          ws_url: 'wss://relay.tunl.ac/do',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    const res = await worker.fetch(
      new Request('https://tunl.ac/mp/v1/connect', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      }),
      ENV,
    );
    const data = await res.json();
    assert.equal(data.ws_url, 'wss://relay.tunl.ac/do');
  });

  await test('POST /mp/v1/connect preserves 429 error response without adding ws_url', async () => {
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

  await test('GET /ws without Upgrade returns 426', async () => {
    const worker = createWorkerHandler(async () => new Response('unexpected', { status: 500 }));
    const res = await worker.fetch(new Request('https://tunl.ac/ws'), ENV);
    assert.equal(res.status, 426);
  });

  await test('GET /ws with Upgrade forwards to Supabase Realtime with server apikey', async () => {
    let seenReq = null;
    const worker = createWorkerHandler(async (req) => {
      seenReq = req;
      return new Response('ok', { status: 200 });
    });

    await worker.fetch(
      new Request('https://tunl.ac/ws?apikey=spoofed&vsn=1.0.0', {
        method: 'GET',
        headers: {
          Upgrade: 'websocket',
          Connection: 'Upgrade',
          'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
          'Sec-WebSocket-Version': '13',
          Cookie: 'secret=1',
          'cf-ray': 'abc',
        },
      }),
      ENV,
    );

    const parsed = new URL(seenReq.url);
    assert.equal(parsed.origin, 'https://pqrrgnvjocofeazswerw.supabase.co');
    assert.equal(parsed.pathname, '/realtime/v1/websocket');
    assert.equal(parsed.searchParams.get('vsn'), '1.0.0');
    assert.equal(parsed.searchParams.get('apikey'), 'test_server_side_key');
    assert.equal(seenReq.headers.get('upgrade'), 'websocket');
    assert.equal(seenReq.headers.get('sec-websocket-key'), 'dGhlIHNhbXBsZSBub25jZQ==');
    assert.equal(seenReq.headers.get('cookie'), null);
    assert.equal(seenReq.headers.get('cf-ray'), null);
  });

  await test('Non-matching /ws-other passes through untouched to origin', async () => {
    let seenReq = null;
    const worker = createWorkerHandler(async (req) => {
      seenReq = req;
      return new Response('origin', { status: 200 });
    });
    const res = await worker.fetch(new Request('https://tunl.ac/ws-other'), ENV);
    assert.equal(res.status, 200);
    assert.equal(seenReq.url, 'https://tunl.ac/ws-other');
  });

  await test('public/mp.js connects to wss://tunl.ac/ws and https://tunl.ac/mp with zero Supabase leaks', async () => {
    const mpCode = fs.readFileSync(path.join(__dirname, '..', 'public', 'mp.js'), 'utf8');
    assert.equal(mpCode.includes('supabase.co'), false, 'mp.js must not reference supabase.co');
    assert.equal(mpCode.includes('sb_publishable_'), false, 'mp.js must not ship publishable key');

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
        const isCustom = String(url).includes('custom.example.org');
        return {
          ok: true,
          status: 200,
          json: async () => ({
            allowed: true,
            topic: isCustom ? 'realtime:mp:self-hosted:ROOM2' : 'realtime:mp:test-game:ROOM1',
            ws_url: isCustom
              ? 'wss://custom.example.org/realtime/v1/websocket?apikey=my_key&vsn=1.0.0'
              : 'wss://tunl.ac/ws',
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

    assert.deepEqual(wsCalls, ['wss://tunl.ac/ws']);
    assert.equal(fetchCalls.length, 1);
    assert.equal(fetchCalls[0].url, 'https://tunl.ac/mp/v1/connect');
    assert.equal(fetchCalls[0].init.headers.apikey, undefined);

    // Verify self-host override still works
    wsCalls.length = 0;
    fetchCalls.length = 0;
    const customRoom = sandbox.tunlMP.join('ROOM2', {
      game: 'self-hosted',
      wsHost: 'custom.example.org',
      apiKey: 'my_key',
    });
    await new Promise((r) => setTimeout(r, 10));
    customRoom.leave();

    assert.deepEqual(wsCalls, ['wss://custom.example.org/realtime/v1/websocket?apikey=my_key&vsn=1.0.0']);
    assert.equal(fetchCalls[0].url, 'https://custom.example.org/functions/v1/mp-gate/v1/connect');
    assert.equal(fetchCalls[0].init.headers.apikey, 'my_key');
  });

  if (process.env.LIVE_TEST === '1') {
    await test('LIVE: Worker proxies /mp/v1/stats to real Supabase and strips sb-* headers', async () => {
      const worker = createWorkerHandler();
      const res = await worker.fetch(new Request('https://tunl.ac/mp/v1/stats'), {});
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('sb-project-ref'), null);
      assert.equal(res.headers.get('set-cookie'), null);
      const data = await res.json();
      assert.equal(data.ok, true);
    });

    await test('LIVE: Worker proxies /mp/v1/connect to real Supabase and masks ws_url to wss://tunl.ac/ws', async () => {
      const worker = createWorkerHandler();
      const res = await worker.fetch(
        new Request('https://tunl.ac/mp/v1/connect', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            game_id: 'worker-live-smoke',
            room_code: 'SMOKE',
            player_id: 'p_smoke1',
            engine: 'web',
          }),
        }),
        {},
      );
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('sb-project-ref'), null);
      assert.equal(res.headers.get('set-cookie'), null);
      const data = await res.json();
      assert.equal(data.allowed, true);
      assert.equal(data.ws_url, 'wss://tunl.ac/ws');
    });
  }

  console.log(`\nAll ${passed} tests passed.`);
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
