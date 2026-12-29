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

  await test('GET /pay/config reports unconfigured state safely without leaking secrets', async () => {
    const worker = createWorkerHandler();
    const res = await worker.fetch(new Request('https://tunl.ac/pay/config'), ENV);
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.ok, true);
    assert.equal(data.provider, 'dodo_payments');
    assert.equal(data.configured, false);
    assert.deepEqual(data.plans, []);
  });

  await test('POST /pay/checkout enforces explicit terms_accepted consent (400)', async () => {
    const worker = createWorkerHandler();
    const res = await worker.fetch(
      new Request('https://tunl.ac/pay/checkout', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ plan: 'pro_monthly', terms_accepted: false }),
      }),
      { ...ENV, DODO_PAYMENTS_API_KEY: 'dodo_test_secret', DODO_PRODUCT_PRO: 'pdt_pro_123' },
    );
    assert.equal(res.status, 400);
    const data = await res.json();
    assert.equal(data.code, 'terms_required');
  });

  await test('POST /pay/checkout creates Dodo test/live checkout session with Bearer auth & metadata', async () => {
    const calls = [];
    const worker = createWorkerHandler(async (url, init) => {
      calls.push({ url: String(url), init });
      return new Response(
        JSON.stringify({
          session_id: 'cks_test_001',
          checkout_url: 'https://test.checkout.dodopayments.com/session/cks_test_001',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });

    const resTest = await worker.fetch(
      new Request('https://tunl.ac/pay/checkout', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          plan: 'pro_monthly',
          terms_accepted: true,
          customer: { email: 'dev@tunl.ac', name: 'Dev' },
        }),
      }),
      { ...ENV, DODO_PAYMENTS_API_KEY: 'dodo_test_abc', DODO_PRODUCT_PRO: 'pdt_pro_123' },
    );
    assert.equal(resTest.status, 200);
    const dTest = await resTest.json();
    assert.equal(dTest.ok, true);
    assert.equal(dTest.mode, 'test');
    assert.equal(dTest.session_id, 'cks_test_001');
    assert.equal(calls[0].url, 'https://test.dodopayments.com/checkouts');
    assert.equal(calls[0].init.headers.Authorization, 'Bearer dodo_test_abc');
    const sentBody = JSON.parse(calls[0].init.body);
    assert.deepEqual(sentBody.product_cart, [{ product_id: 'pdt_pro_123', quantity: 1 }]);
    assert.equal(sentBody.customer.email, 'dev@tunl.ac');
    assert.ok(sentBody.metadata.terms_accepted_at);

    // Live key auto-routes to live.dodopayments.com
    const resLive = await worker.fetch(
      new Request('https://tunl.ac/pay/checkout', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ plan: 'studio_monthly', terms_accepted: true }),
      }),
      { ...ENV, DODO_PAYMENTS_API_KEY: 'dodo_live_xyz', DODO_PRODUCT_STUDIO: 'pdt_studio_999' },
    );
    assert.equal(resLive.status, 200);
    const dLive = await resLive.json();
    assert.equal(dLive.mode, 'live');
    assert.equal(calls[1].url, 'https://live.dodopayments.com/checkouts');
  });

  await test('POST /pay/webhook verifies valid Standard Webhooks HMAC-SHA256 and rejects tampered payloads', async () => {
    const rawSecretBytes = new TextEncoder().encode('super-secret-dodo-webhook-key-32b');
    const whSecret = 'whsec_' + Buffer.from(rawSecretBytes).toString('base64');
    const webhookId = 'msg_2n9d8f7a6s5d';
    const ts = String(Math.floor(Date.now() / 1000));
    const payload = JSON.stringify({ type: 'payment.succeeded', data: { payment_id: 'pay_123' } });

    const key = await crypto.subtle.importKey('raw', rawSecretBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const sigBuf = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${webhookId}.${ts}.${payload}`));
    const validSig = 'v1,' + Buffer.from(sigBuf).toString('base64');

    const worker = createWorkerHandler();
    const okRes = await worker.fetch(
      new Request('https://tunl.ac/pay/webhook', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'webhook-id': webhookId,
          'webhook-timestamp': ts,
          'webhook-signature': validSig,
        },
        body: payload,
      }),
      { ...ENV, DODO_PAYMENTS_WEBHOOK_KEY: whSecret },
    );
    assert.equal(okRes.status, 200);
    const okData = await okRes.json();
    assert.equal(okData.received, true);
    assert.equal(okData.event_type, 'payment.succeeded');

    // Tampered body must return 401
    const badRes = await worker.fetch(
      new Request('https://tunl.ac/pay/webhook', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'webhook-id': webhookId,
          'webhook-timestamp': ts,
          'webhook-signature': validSig,
        },
        body: payload.replace('pay_123', 'pay_999'),
      }),
      { ...ENV, DODO_PAYMENTS_WEBHOOK_KEY: whSecret },
    );
    assert.equal(badRes.status, 401);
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
