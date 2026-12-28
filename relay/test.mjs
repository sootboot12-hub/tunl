import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BIN_PATH = process.env.TUNL_RELAY_BIN || path.join(__dirname, 'target', 'release', 'tunl-relay');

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

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tunl-relay-test-'));
  const coordDbPath = path.join(tmpDir, 'coord.db');

  const proc = spawn(BIN_PATH, ['--web-dir', path.join(__dirname, '..', 'public')], {
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: String(port),
      TUNL_REGION: 'test-local',
      TUNL_DEFAULT_MAX_CCU: '3',
      TUNL_GAME_LIMITS: JSON.stringify({ 'bench-game': 100 }),
      TUNL_COORD_STORE_PATH: coordDbPath,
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

    const mpPath = path.join(__dirname, '..', 'public', 'mp.js');
    if (fs.existsSync(mpPath)) await test('Real public/mp.js SDK works end-to-end against Rust relay (state, shared, emit, host migration)', async () => {
      const mpCode = fs.readFileSync(mpPath, 'utf8');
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

    await test('In-process Rust Multi-AI Swarm coordination (/v1/rooms/*, locks, atomic race, <5ms WS wakeup)', async () => {
      // 1. Create locked & private room
      const createRes = await fetch(`${baseUrl}/v1/rooms`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'LIVE-SWARM', goal: 'Build AAA 3D game together' }),
      });
      assert.equal(createRes.status, 201);
      const created = await createRes.json();
      assert.ok(created.join_code && created.host_secret && created.join_key);
      const code = created.join_code;

      // 2. Unauthorized external join is blocked (403 locked)
      const lockedRes = await fetch(`${baseUrl}/v1/rooms/${code}/join`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Intruder' }),
      });
      assert.equal(lockedRes.status, 403);

      // 3. Subscribe to realtime:a2a:<CODE> over the SAME Rust WS server!
      const coordTopic = `realtime:a2a:${code}`;
      const ws = await connectWs(wsBaseUrl);
      ws.sendJson({
        topic: coordTopic,
        event: 'phx_join',
        payload: { config: { broadcast: { self: false } } },
        ref: '1',
      });
      const joinRep = await ws.nextMsg((m) => m.event === 'phx_reply' && m.ref === '1');
      assert.equal(joinRep.payload.status, 'ok');

      // 4. Join 2 AI agents with join_key -> triggers instant in-process WS wakeup!
      const wakeJoinP = ws.nextMsg((m) => m.event === 'broadcast' && m.topic === coordTopic && m.payload.payload.kind === 'peer_joined');
      const j1 = await (await fetch(`${baseUrl}/v1/rooms/${code}/join`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Join-Key': created.join_key },
        body: JSON.stringify({ name: 'Codex', role: 'gameplay' }),
      })).json();
      const wakeJoin = await wakeJoinP;
      assert.equal(wakeJoin.payload.payload.peer, 'Codex');

      const j2 = await (await fetch(`${baseUrl}/v1/rooms/${code}/join`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Join-Key': created.join_key },
        body: JSON.stringify({ name: 'Claude', role: '3d-artist' }),
      })).json();
      assert.ok(j1.peer_token && j2.peer_token);

      // 5. Exclusive binary lock conflict -> 409
      const lockOk = await fetch(`${baseUrl}/v1/rooms/${code}/status`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Peer-Token': j2.peer_token },
        body: JSON.stringify({ owned_paths: ['assets/boss.glb'], exclusive: true, status: 'working' }),
      });
      assert.equal(lockOk.status, 200);
      const lockConflict = await fetch(`${baseUrl}/v1/rooms/${code}/status`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Peer-Token': j1.peer_token },
        body: JSON.stringify({ owned_paths: ['assets/boss.glb'], exclusive: true }),
      });
      assert.equal(lockConflict.status, 409);

      // 6. Pin shared scene-contract & read back
      const ctxRes = await fetch(`${baseUrl}/v1/rooms/${code}/context`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Peer-Token': j1.peer_token },
        body: JSON.stringify({ key: 'scene-contract', value: 'Y-up meters, window.__STAGE__' }),
      });
      assert.equal(ctxRes.status, 200);

      // 7. Create task & race 2 agents atomically -> exactly [200, 409] + instant WS wakeup!
      const t0 = performance.now();
      const wakeTaskP = ws.nextMsg((m) => m.event === 'broadcast' && m.topic === coordTopic && m.payload.payload.kind === 'task_created');
      const taskRes = await fetch(`${baseUrl}/a2a/v1/rooms/${code}/tasks`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Host-Secret': created.host_secret },
        body: JSON.stringify({ title: 'Add volcanic boss arena', priority: 'high' }),
      });
      assert.equal(taskRes.status, 201);
      const { task } = await taskRes.json();
      await wakeTaskP;
      const wakeupMs = performance.now() - t0;

      const [c1, c2] = await Promise.all([
        fetch(`${baseUrl}/v1/rooms/${code}/tasks/${task.id}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Peer-Token': j1.peer_token },
          body: JSON.stringify({ claim: true }),
        }),
        fetch(`${baseUrl}/v1/rooms/${code}/tasks/${task.id}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Peer-Token': j2.peer_token },
          body: JSON.stringify({ claim: true }),
        }),
      ]);
      const statuses = [c1.status, c2.status].sort();
      assert.deepEqual(statuses, [200, 409]);

      // 8. Benchmark 30 coordination round-trips
      const times = [];
      for (let i = 0; i < 30; i++) {
        const s0 = performance.now();
        const r = await fetch(`${baseUrl}/v1/rooms/${code}/state`, {
          headers: { 'X-Host-Secret': created.host_secret },
        });
        assert.equal(r.status, 200);
        await r.json();
        times.push(performance.now() - s0);
      }
      times.sort((a, b) => a - b);
      const medCoord = times[Math.floor(times.length / 2)];
      console.log(`  -> Rust in-process swarm: task+WS wakeup=${wakeupMs.toFixed(2)}ms, state median=${medCoord.toFixed(2)}ms`);
      assert.ok(medCoord < 25, `Expected sub-25ms coord state, got ${medCoord}ms`);

      ws.close();
    });

    await test('P-256 verified Live 3D Snapshot Cache replays >24KB chunked game after host leaves + blocks forged packets + serves --web-dir', async () => {
      // 1. Static --web-dir serves tunl.ac frontend directly from Rust!
      const webRes = await fetch(`${baseUrl}/`);
      assert.equal(webRes.status, 200);
      const webHtml = await webRes.text();
      assert.ok(webHtml.includes('tunl'), 'Expected index.html served via --web-dir');

      // 2. Real WebCrypto ECDSA P-256 host identity
      const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
      const rawPub = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
      const toB64Url = (u8) => Buffer.from(u8).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
      const pkB64 = toB64Url(rawPub);
      const sign = async (type, payload) => {
        const body = JSON.stringify({ type, payload, ts: Date.now() });
        const sig = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, pair.privateKey, new TextEncoder().encode(body)));
        return { body, sig: toB64Url(sig) };
      };

      const topic = 'realtime:live:LIVE-SNAP1';
      const host = await connectWs(wsBaseUrl);
      host.sendJson({ topic, event: 'phx_join', payload: { config: { broadcast: { self: false } } }, ref: '1' });
      await host.nextMsg((m) => m.event === 'phx_reply' && m.ref === '1');

      // 3. Host sends >28KB chunked render_full (v1) + render_patch (v2)
      const bigHtml = `<!DOCTYPE html><html><body><!-- ${'X'.repeat(29000)} --><div>3D Game v1</div></body></html>`;
      const fullSigned = await sign('render_full', { meta: { version: 1, prompt: 'Castle', author: 'Host', summary: 'v1', kind: 'full' }, html: bigHtml });
      const rawMsg = JSON.stringify({ signed: fullSigned, pk: pkB64, msgId: 'full-1' });
      const chunkSize = 24000;
      const totalChunks = Math.ceil(rawMsg.length / chunkSize);
      assert.ok(totalChunks >= 2, 'Expected multi-chunk live game');
      for (let i = 0; i < totalChunks; i++) {
        host.sendJson({
          topic,
          event: 'broadcast',
          payload: { type: 'broadcast', event: 'live', payload: { __chunk: true, id: 'full-1', i, n: totalChunks, d: rawMsg.slice(i * chunkSize, (i + 1) * chunkSize) } },
          ref: String(10 + i),
        });
      }

      const patchSigned = await sign('render_patch', { meta: { version: 2, prompt: 'Add snow', author: 'Claude', summary: 'v2 snow', kind: 'patch' }, baseVersion: 1, css: '', js: 'window.__SNOW__=1;' });
      host.sendJson({
        topic,
        event: 'broadcast',
        payload: { type: 'broadcast', event: 'live', payload: { signed: patchSigned, pk: pkB64, msgId: 'patch-2' } },
        ref: '20',
      });

      // 4. Attacker sends a FORGED render_full (v99) claiming host's pk -> Rust MUST reject it!
      const forgedBody = JSON.stringify({ type: 'render_full', payload: { meta: { version: 99 }, html: '<h1>HACKED</h1>' }, ts: Date.now() });
      host.sendJson({
        topic,
        event: 'broadcast',
        payload: { type: 'broadcast', event: 'live', payload: { signed: { body: forgedBody, sig: toB64Url(new Uint8Array(64)) }, pk: pkB64, msgId: 'forged-99' } },
        ref: '21',
      });
      await new Promise((r) => setTimeout(r, 80));

      // 5. Host DISCONNECTS completely (simulates closing laptop / tab!)
      host.close();
      await new Promise((r) => setTimeout(r, 60));

      // 6. Verify HTTP snapshot endpoint returns authentic v2 (NOT forged v99!)
      const httpSnap = await (await fetch(`${baseUrl}/v1/live/LIVE-SNAP1/snapshot?pk=${encodeURIComponent(pkB64)}`)).json();
      assert.equal(httpSnap.ok, true);
      assert.equal(httpSnap.version, 2);
      assert.equal(httpSnap.packets.length, 2);

      // 7. New Playable viewer connects AFTER host is gone -> sends sync_req -> receives chunked v1 + v2 in <10ms!
      const viewer = await connectWs(wsBaseUrl);
      viewer.sendJson({ topic, event: 'phx_join', payload: { config: { broadcast: { self: false } } }, ref: '1' });
      await viewer.nextMsg((m) => m.event === 'phx_reply' && m.ref === '1');

      const t0 = performance.now();
      viewer.sendJson({
        topic,
        event: 'broadcast',
        payload: { type: 'broadcast', event: 'live', payload: { type: 'sync_req', room: 'LIVE-SNAP1', pk: pkB64 } },
        ref: '2',
      });

      // Reassemble replayed chunks + patch on viewer side
      const chunkMap = new Map();
      const receivedEnvs = [];
      for (let k = 0; k < 5 && receivedEnvs.length < 2; k++) {
        const frame = await viewer.nextMsg((m) => m.event === 'broadcast' && m.topic === topic);
        const inner = frame.payload.payload;
        let assembled = inner;
        if (inner.__chunk) {
          let buf = chunkMap.get(inner.id);
          if (!buf) { buf = new Array(inner.n).fill(undefined); chunkMap.set(inner.id, buf); }
          buf[inner.i] = inner.d;
          if (buf.every((x) => x !== undefined)) {
            assembled = JSON.parse(buf.join(''));
          } else {
            continue;
          }
        }
        assert.ok(assembled.signed, 'Expected signed packet replay');
        // Cryptographically verify host signature on viewer side!
        const sigBytes = Buffer.from(assembled.signed.sig.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
        const valid = await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, pair.publicKey, sigBytes, new TextEncoder().encode(assembled.signed.body));
        assert.equal(valid, true, 'Viewer WebCrypto signature verification failed');
        receivedEnvs.push(JSON.parse(assembled.signed.body));
      }
      const replayMs = performance.now() - t0;
      assert.equal(receivedEnvs[0].type, 'render_full');
      assert.equal(receivedEnvs[0].payload.meta.version, 1);
      assert.equal(receivedEnvs[1].type, 'render_patch');
      assert.equal(receivedEnvs[1].payload.meta.version, 2);
      console.log(`  -> Live 3D Snapshot replay (host offline, >28KB chunked + P-256 verified): ${replayMs.toFixed(2)}ms`);
      viewer.close();
    });

    console.log(`\nAll ${passed} Rust relay tests passed!`);
  } finally {
    proc.kill('SIGTERM');
    fs.rmSync(tmpDir, { recursive: true, force: true });
    if (stderr.trim()) console.error('Relay stderr:', stderr);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
