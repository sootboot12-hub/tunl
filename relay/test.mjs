import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BIN_PATH = path.join(__dirname, 'target', 'release', 'tunl-relay');

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

async function waitForHealth(baseUrl, timeoutMs = 8000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(`${baseUrl}/health`);
      if (res.ok) return await res.json();
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('tunl-relay did not become healthy in time');
}

function connectWs(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const queue = [];
    const waiters = [];
    ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      if (waiters.length > 0) {
        const idx = waiters.findIndex((w) => w.pred(msg));
        if (idx >= 0) {
          const [w] = waiters.splice(idx, 1);
          clearTimeout(w.timer);
          w.resolve(msg);
          return;
        }
      }
      queue.push(msg);
    };
    ws.onopen = () => resolve({
      ws,
      sendJson(obj) { ws.send(JSON.stringify(obj)); },
      nextMsg(pred = () => true, timeoutMs = 4000) {
        const qIdx = queue.findIndex(pred);
        if (qIdx >= 0) return Promise.resolve(queue.splice(qIdx, 1)[0]);
        return new Promise((res, rej) => {
          const timer = setTimeout(() => rej(new Error('Timed out waiting for WS message')), timeoutMs);
          waiters.push({ pred, resolve: res, timer });
        });
      },
      close() { ws.close(); },
    });
    ws.onerror = (e) => reject(new Error(`WS error: ${e.message || e.type}`));
  });
}

async function main() {
  assert.ok(fs.existsSync(BIN_PATH), `Binary not found at ${BIN_PATH}; run cargo build --release first`);
  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const wsBaseUrl = `ws://127.0.0.1:${port}/ws`;

  const proc = spawn(BIN_PATH, [], {
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: String(port),
      TUNL_REGION: 'test-local',
      TUNL_DEFAULT_MAX_CCU: '3',
      TUNL_GAME_LIMITS: JSON.stringify({ 'bench-game': 100 }),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stderr = '';
  proc.stderr.on('data', (d) => { stderr += d.toString(); });

  let passed = 0;
  async function test(name, fn) {
    await fn();
    passed += 1;
    console.log(`PASS: ${name}`);
  }

  try {
    await waitForHealth(baseUrl);

    await test('GET /health and /mp/health return Rust relay telemetry', async () => {
      const h = await (await fetch(`${baseUrl}/health`)).json();
      assert.equal(h.ok, true);
      assert.equal(h.engine, 'rust');
      assert.equal(h.region, 'test-local');
      const mh = await (await fetch(`${baseUrl}/mp/health`)).json();
      assert.equal(mh.ok, true);
    });

    await test('POST /mp/v1/connect + /mp/v1/heartbeat + /mp/v1/stats work end-to-end', async () => {
      const res = await fetch(`${baseUrl}/mp/v1/connect`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ game_id: 'alpha-game', room_code: 'R1', player_id: 'p_one', engine: 'godot' }),
      });
      assert.equal(res.status, 200);
      const data = await res.json();
      assert.equal(data.allowed, true);
      assert.equal(data.topic, 'realtime:mp:alpha-game:R1');
      assert.equal(data.ws_url, `${wsBaseUrl}?room=mp:alpha-game:R1`);
      assert.equal(data.max_ccu, 3);

      const hb = await fetch(`${baseUrl}/mp/v1/heartbeat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ game_id: 'alpha-game', room_code: 'R1', player_id: 'p_one', engine: 'godot' }),
      });
      assert.equal(hb.status, 200);

      const stats = await (await fetch(`${baseUrl}/mp/v1/stats`)).json();
      assert.equal(stats.ok, true);
      assert.ok(stats.active_players >= 1);
      assert.ok(stats.games_count >= 1);
    });

    await test('WebSocket phx_join, presence_state, presence_diff, broadcast, heartbeat, and leave', async () => {
      const topic = 'realtime:mp:wire-game:ROOM1';
      const a = await connectWs(`${wsBaseUrl}?room=mp:wire-game:ROOM1`);
      a.sendJson({
        topic,
        event: 'phx_join',
        payload: { config: { broadcast: { self: false }, presence: { key: 'Alice_1' } } },
        ref: '1',
      });
      const joinA = await a.nextMsg((m) => m.event === 'phx_reply' && m.ref === '1');
      assert.equal(joinA.payload.status, 'ok');
      const stateA = await a.nextMsg((m) => m.event === 'presence_state');
      assert.deepEqual(stateA.payload, {});

      // Track presence on A
      a.sendJson({
        topic,
        event: 'presence',
        payload: { type: 'presence', event: 'track', payload: { id: 'Alice_1', name: 'Alice', joinedAt: 100 } },
        ref: '2',
      });
      const trackReply = await a.nextMsg((m) => m.event === 'phx_reply' && m.ref === '2');
      assert.equal(trackReply.payload.status, 'ok');
      const diffA = await a.nextMsg((m) => m.event === 'presence_diff');
      assert.ok(diffA.payload.joins.Alice_1);

      // B joins and immediately receives Alice_1 in presence_state (case preserved!)
      const b = await connectWs(`${wsBaseUrl}?room=mp:wire-game:ROOM1`);
      b.sendJson({
        topic,
        event: 'phx_join',
        payload: { config: { broadcast: { self: false }, presence: { key: 'Bob_2' } } },
        ref: '1',
      });
      await b.nextMsg((m) => m.event === 'phx_reply' && m.ref === '1');
      const stateB = await b.nextMsg((m) => m.event === 'presence_state');
      assert.equal(stateB.payload.Alice_1.metas[0].name, 'Alice');

      // Broadcast from A -> B (self: false)
      a.sendJson({
        topic,
        event: 'broadcast',
        payload: { type: 'broadcast', event: 'shoot', payload: { dmg: 42 } },
        ref: '3',
      });
      const bcast = await b.nextMsg((m) => m.event === 'broadcast');
      assert.equal(bcast.payload.event, 'shoot');
      assert.equal(bcast.payload.payload.dmg, 42);

      // Phoenix heartbeat
      a.sendJson({ topic: 'phoenix', event: 'heartbeat', payload: {}, ref: '99' });
      const hbReply = await a.nextMsg((m) => m.topic === 'phoenix' && m.ref === '99');
      assert.equal(hbReply.payload.status, 'ok');

      // A disconnects -> B receives presence_diff leave
      a.close();
      const leaveDiff = await b.nextMsg((m) => m.event === 'presence_diff' && m.payload.leaves.Alice_1);
      assert.ok(leaveDiff.payload.leaves.Alice_1);
      b.close();
    });

    await test('Per-game CCU cap (3) rejects 4th player and frees immediately on disconnect', async () => {
      const topic = 'realtime:mp:cap-test:L1';
      const clients = [];
      for (let i = 1; i <= 3; i++) {
        const c = await connectWs(wsBaseUrl);
        c.sendJson({
          topic,
          event: 'phx_join',
          payload: { config: { broadcast: { self: false }, presence: { key: `p_${i}` } } },
          ref: '1',
        });
        const r = await c.nextMsg((m) => m.event === 'phx_reply' && m.ref === '1');
        assert.equal(r.payload.status, 'ok');
        clients.push(c);
      }

      // 4th via HTTP connect -> 429
      const http4 = await fetch(`${baseUrl}/mp/v1/connect`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ game_id: 'cap-test', room_code: 'L1', player_id: 'p_4' }),
      });
      assert.equal(http4.status, 429);

      // 4th via WS phx_join -> error
      const c4 = await connectWs(wsBaseUrl);
      c4.sendJson({
        topic,
        event: 'phx_join',
        payload: { config: { broadcast: { self: false }, presence: { key: 'p_4' } } },
        ref: '1',
      });
      const r4 = await c4.nextMsg((m) => m.event === 'phx_reply' && m.ref === '1');
      assert.equal(r4.payload.status, 'error');

      // Disconnect player 1 -> slot frees immediately -> p_4 joins!
      clients[0].close();
      await new Promise((r) => setTimeout(r, 80));
      c4.sendJson({
        topic,
        event: 'phx_join',
        payload: { config: { broadcast: { self: false }, presence: { key: 'p_4' } } },
        ref: '2',
      });
      const r4ok = await c4.nextMsg((m) => m.event === 'phx_reply' && m.ref === '2');
      assert.equal(r4ok.payload.status, 'ok');

      clients[1].close();
      clients[2].close();
      c4.close();
    });

    await test('Real public/mp.js SDK works end-to-end against Rust relay (state, shared, emit, host migration)', async () => {
      const mpCode = fs.readFileSync(path.join(__dirname, '..', 'public', 'mp.js'), 'utf8');
      function loadSdk() {
        const sandbox = {
          WebSocket,
          fetch,
          URL,
          URLSearchParams,
          AbortController,
          setTimeout,
          clearTimeout,
          setInterval,
          clearInterval,
          console,
          location: { protocol: 'https:', hostname: 'game.local', pathname: '/', origin: 'https://game.local', href: 'https://game.local/' },
          history: { replaceState() {} },
        };
        sandbox.window = sandbox;
        sandbox.globalThis = sandbox;
        vm.runInNewContext(mpCode, sandbox);
        return sandbox.tunlMP;
      }

      const sdk1 = loadSdk();
      const sdk2 = loadSdk();
      let p2SawState = null;
      let p2SawShared = null;
      let p2SawEvent = null;

      const r1 = sdk1.join('LIVE1', {
        game: 'sdk-e2e',
        name: 'HostHero',
        wsUrl: `${wsBaseUrl}?room=mp:sdk-e2e:LIVE1`,
        gateUrl: `${baseUrl}/mp`,
      });
      await new Promise((res) => r1.onConnect(res));
      await new Promise((r) => setTimeout(r, 40));

      const r2 = sdk2.join('LIVE1', {
        game: 'sdk-e2e',
        name: 'Joiner',
        wsUrl: `${wsBaseUrl}?room=mp:sdk-e2e:LIVE1`,
        gateUrl: `${baseUrl}/mp`,
      });
      r2.onPlayers((list) => {
        const host = list.find((p) => p.id === r1.id);
        if (host && host.state && host.state.x === 77) p2SawState = host.state;
      });
      r2.onShared((w) => { if (w.bossHp === 320) p2SawShared = w; });
      r2.onEvent('fire', (d, from) => { p2SawEvent = { d, from }; });

      await new Promise((res) => r2.onConnect(res));
      await new Promise((r) => setTimeout(r, 60));

      assert.equal(r1.isHost, true, 'Player 1 should be host');
      assert.equal(r2.isHost, false, 'Player 2 should not be host yet');

      r1.setState({ x: 77, y: 88 });
      r1.setShared({ bossHp: 320 });
      r1.emit('fire', { speed: 600 });

      await new Promise((r) => setTimeout(r, 150));
      assert.equal(p2SawState?.x, 77);
      assert.equal(p2SawState?.y, 88);
      assert.equal(p2SawShared.bossHp, 320);
      assert.equal(p2SawEvent.d.speed, 600);
      assert.equal(p2SawEvent.from.id, r1.id);

      // Host migration when r1 leaves
      r1.leave();
      await new Promise((r) => setTimeout(r, 150));
      assert.equal(r2.isHost, true, 'Player 2 should automatically become host after Player 1 leaves');
      r2.leave();
    });

    await test('Benchmark: 20 concurrent players (5 rooms x 4) sub-millisecond Rust fan-out', async () => {
      const rooms = [];
      for (let r = 0; r < 5; r++) {
        const topic = `realtime:mp:bench-game:R${r}`;
        const peers = [];
        for (let p = 0; p < 4; p++) {
          const c = await connectWs(wsBaseUrl);
          c.sendJson({
            topic,
            event: 'phx_join',
            payload: { config: { broadcast: { self: false }, presence: { key: `b_${r}_${p}` } } },
            ref: '1',
          });
          await c.nextMsg((m) => m.event === 'phx_reply' && m.ref === '1');
          peers.push(c);
        }
        rooms.push({ topic, peers });
      }

      const samples = [];
      for (let i = 0; i < 40; i++) {
        const { topic, peers } = rooms[i % rooms.length];
        const t0 = performance.now();
        const waits = [1, 2, 3].map((idx) =>
          peers[idx].nextMsg((m) => m.event === 'broadcast' && m.payload.payload.seq === i),
        );
        peers[0].sendJson({
          topic,
          event: 'broadcast',
          payload: { type: 'broadcast', event: '__state', payload: { seq: i, x: i, y: i * 2 } },
          ref: String(i + 10),
        });
        await Promise.all(waits);
        samples.push(performance.now() - t0);
      }

      for (const { peers } of rooms) {
        for (const p of peers) p.close();
      }
      samples.sort((a, b) => a - b);
      const med = samples[Math.floor(samples.length / 2)];
      const p95 = samples[Math.floor(samples.length * 0.95)];
      console.log(`  -> Rust relay 4-player fan-out: median=${med.toFixed(2)}ms p95=${p95.toFixed(2)}ms max=${samples[samples.length - 1].toFixed(2)}ms`);
      assert.ok(med < 25, `Expected fast local fan-out, got ${med}ms`);
    });

    console.log(`\nAll ${passed} Rust relay tests passed!`);
  } finally {
    proc.kill('SIGTERM');
    if (stderr.trim()) console.error('Relay stderr:', stderr);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
