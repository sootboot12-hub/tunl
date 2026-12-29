// Automated Chaos & Network-Delay / Reordering Swarm Test Suite for tunl.ac
// Verifies:
//  1. Zero WebSocket `ack: true` phx_reply amplification loop
//  2. Out-of-order & delayed concurrent patches (v2 + render_ack(v2) arriving BEFORE v1)
//     -> agent buffers v2, waits for v1, applies strictly in order, and only returns 200 once local /html converges
//  3. Dropped patch gap detection -> automatic `sync_req` heals missing v3 when only v4 arrives
//  4. Assignment revision (`assignment_rev`) redelivery when a task is reopened, disconnected-reassigned, or transferred back
//  5. Supabase transactional `claim_coord_task` SQL RPC structure

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(__dirname, '..');
const BIN_PATH =
  process.env.TUNL_RELAY_BIN ||
  (fs.existsSync(path.join(__dirname, 'target', 'release', 'tunl-relay'))
    ? path.join(__dirname, 'target', 'release', 'tunl-relay')
    : path.join(__dirname, 'target', 'debug', 'tunl-relay'));
const AGENT_SCRIPT = path.join(REPO, 'public', 'live', 'agent.mjs');

let passed = 0;
async function test(name, fn) {
  await fn();
  console.log(`PASS: ${name}`);
  passed++;
}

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

async function waitForJson(url, pred = (d) => d?.ok, timeoutMs = 9000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(url);
      if (res.ok) {
        const d = await res.json();
        if (pred(d)) return d;
      }
    } catch {}
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

function b64url(bytes) {
  return Buffer.from(bytes).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}
function decodeB64url(s) {
  const c = String(s).replace(/-/g, '+').replace(/_/g, '/');
  return Buffer.from(c + '==='.slice((c.length + 3) % 4), 'base64');
}

async function spawnAgent({ baseUrl, wsUrl, sessionUrl, name, role }) {
  const port = await getFreePort();
  const proc = spawn(process.execPath, [AGENT_SCRIPT, '--url', sessionUrl, '--name', name, '--role', role, '--port', String(port)], {
    env: { ...process.env, TUNL_WS_URL: wsUrl, TUNL_API_URL: baseUrl },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  proc.stdout.on('data', (d) => { logs += d.toString(); });
  proc.stderr.on('data', (d) => { logs += d.toString(); });
  const api = `http://127.0.0.1:${port}`;
  await waitForJson(`${api}/info`, (d) => d?.ok && d.wsConnected && d.coordOnline, 10000).catch((e) => {
    throw new Error(`Agent ${name} failed to start: ${e.message}\n${logs}`);
  });
  return { proc, api, port, getLogs: () => logs };
}

async function main() {
  assert.ok(fs.existsSync(BIN_PATH), `Binary not found at ${BIN_PATH}; run cargo build first`);
  const relayPort = await getFreePort();
  const baseUrl = `http://127.0.0.1:${relayPort}`;
  const wsUrl = `ws://127.0.0.1:${relayPort}/ws`;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tunl-swarm-chaos-'));
  const coordDbPath = path.join(tmpDir, 'coord.db');

  const relayProc = spawn(BIN_PATH, [], {
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: String(relayPort),
      TUNL_COORD_STORE_PATH: coordDbPath,
      TUNL_DEFAULT_MAX_CCU: '50',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const agents = [];
  let hostWs = null;

  try {
    await waitForJson(`${baseUrl}/health`, (d) => d?.ok);

    const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    const privJwk = await crypto.subtle.exportKey('jwk', pair.privateKey);
    const pubB64 = b64url(new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey)));
    const roomCode = 'LIVE-CHAOS1';

    const roomRes = await fetch(`${baseUrl}/v1/rooms`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: roomCode, goal: 'Chaos delay & reorder test', join_policy: 'locked' }),
    });
    assert.equal(roomRes.status, 201);
    const { join_code: coordCode, host_secret: hostSecret, join_key: joinKey } = await roomRes.json();
    const sessionUrl = `https://tunl.ac/ai.md?r=${roomCode}#k=${privJwk.d}&c=${coordCode}&j=${joinKey}`;

    const signPkt = async (type, payload) => {
      const body = JSON.stringify({ type, payload, ts: Date.now() });
      const sig = new Uint8Array(
        await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, pair.privateKey, new TextEncoder().encode(body)),
      );
      return { body, sig: b64url(sig) };
    };
    const verifyPkt = async (pkt) => {
      if (!pkt?.body || !pkt?.sig) return null;
      const ok = await crypto.subtle.verify(
        { name: 'ECDSA', hash: 'SHA-256' },
        pair.publicKey,
        decodeB64url(pkt.sig),
        new TextEncoder().encode(pkt.body),
      );
      return ok ? JSON.parse(pkt.body) : null;
    };

    // Chaos Host Sequencer: supports artificial delay/reordering and intentional packet drops!
    const liveTopic = `realtime:live:${roomCode}`;
    let hostVersion = 0;
    let hostHtml = '<!DOCTYPE html><html><head></head><body><div id="stage">chaos-base</div></body></html>';
    let hostRef = 1;
    let reorderMode = false;
    let dropVersion = null;
    const delayedBuffer = []; // holds v1 briefly so v2 + render_ack(v2) arrive FIRST!
    let syncReqCount = 0;

    const sendHost = async (type, payload) => {
      const signed = await signPkt(type, payload);
      hostWs.send(JSON.stringify({
        topic: liveTopic,
        event: 'broadcast',
        payload: { type: 'broadcast', event: 'live', payload: { signed, pk: pubB64, msgId: `ch_${Date.now()}_${hostRef}` } },
        ref: String(hostRef++),
      }));
    };

    hostWs = new WebSocket(`${wsUrl}?room=live:${roomCode}`);
    await new Promise((resolve, reject) => {
      hostWs.onopen = () => {
        hostWs.send(JSON.stringify({ topic: liveTopic, event: 'phx_join', payload: { config: { broadcast: { self: false } } }, ref: String(hostRef++) }));
      };
      hostWs.onerror = reject;
      hostWs.onmessage = async (ev) => {
        const f = JSON.parse(String(ev.data || '{}'));
        if (f.event === 'phx_reply' && f.topic === liveTopic && f.payload?.status === 'ok') {
          resolve();
          return;
        }
        if (f.event !== 'broadcast' || f.topic !== liveTopic) return;
        const inner = f.payload?.payload;
        if (!inner) return;
        if (inner.type === 'sync_req') {
          syncReqCount++;
          await sendHost('state_sync', {
            authoritative: true,
            currentVersion: hostVersion,
            currentMeta: { version: hostVersion, prompt: 'Sync', author: 'host', summary: 'Sync', kind: 'full' },
            html: hostHtml,
          });
          return;
        }
        if (inner.signed) {
          const env = await verifyPkt(inner.signed);
          if (!env || env.type !== 'agent_render_submit') return;
          const pid = String(env.payload.patchId || '');
          const prevVer = hostVersion;
          const nextVer = ++hostVersion;
          const tag = `\n<script data-tunl-patch="${nextVer}">\ntry{\n${env.payload.js}\n}catch(e){}\n</script>`;
          hostHtml = hostHtml.replace('</body>', `${tag}\n</body>`);
          const commitPayload = {
            patchId: pid,
            authoritative: true,
            meta: { ...env.payload.meta, version: nextVer },
            baseVersion: prevVer,
            baseFullVersion: 0,
            css: env.payload.css || '',
            js: env.payload.js || '',
          };

          if (dropVersion === nextVer) {
            // Intentionally drop this broadcast packet (simulates lost WS frame); still send ACK
            await sendHost('render_ack', { patchId: pid, version: nextVer, ok: true });
            return;
          }

          if (reorderMode && nextVer === 1) {
            // Hold v1 for 260ms so v2 AND render_ack(v2) arrive BEFORE v1!
            delayedBuffer.push(commitPayload);
            setTimeout(() => {
              const p = delayedBuffer.shift();
              if (p) sendHost('render_patch', p);
            }, 260);
            await sendHost('render_ack', { patchId: pid, version: nextVer, ok: true });
            return;
          }

          await sendHost('render_patch', commitPayload);
          await sendHost('render_ack', { patchId: pid, version: nextVer, ok: true });
        }
      };
    });

    const alpha = await spawnAgent({ baseUrl, wsUrl, sessionUrl, name: 'Alpha', role: 'lighting' });
    const beta = await spawnAgent({ baseUrl, wsUrl, sessionUrl, name: 'Beta', role: 'physics' });
    agents.push(alpha, beta);
    await waitForJson(`${alpha.api}/info`, (d) => d?.ok && d.hostOnline);
    await waitForJson(`${beta.api}/info`, (d) => d?.ok && d.hostOnline);

    // -----------------------------------------------------------------------
    // TEST 1: Zero WebSocket ACK feedback loop (idle traffic check)
    // -----------------------------------------------------------------------
    await test('Priority 1: Zero WebSocket ack:true feedback loop while idle', async () => {
      const h0 = await (await fetch(`${baseUrl}/health`)).json();
      await new Promise((r) => setTimeout(r, 1200));
      const h1 = await (await fetch(`${baseUrl}/health`)).json();
      const delta = Number(h1.total_messages) - Number(h0.total_messages);
      assert.ok(delta <= 4, `Expected <=4 idle WS messages in 1.2s, got ${delta} (ACK loop regression!)`);
    });

    // -----------------------------------------------------------------------
    // TEST 2: Reordered & delayed concurrent patches (v2 + ack(v2) arrive BEFORE v1!)
    // -----------------------------------------------------------------------
    await test('Priority 2a: Reordered & delayed patches (v2 before v1) buffer, drain in order, and converge before 200 OK', async () => {
      reorderMode = true;
      const pA = fetch(`${alpha.api}/render-patch`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: 'First delayed patch', js: 'window.__ORDER_V1__ = 1;' }),
      }).then((r) => r.json());
      // Small 40ms stagger so Alpha definitely gets v1 (delayed 260ms) and Beta gets v2 (immediate!)
      await new Promise((r) => setTimeout(r, 40));
      const pB = fetch(`${beta.api}/render-patch`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: 'Second early patch', js: 'window.__ORDER_V2__ = 2;' }),
      }).then((r) => r.json());

      const [rA, rB] = await Promise.all([pA, pB]);
      reorderMode = false;

      assert.equal(rA.ok, true);
      assert.equal(rB.ok, true);
      assert.equal(rA.version, 1);
      assert.equal(rB.version, 2);
      assert.ok(rB.syncedVersion >= 2, `Beta must wait until local version >= 2 before returning, got ${rB.syncedVersion}`);

      // Immediately after 200 OK (0 extra wait!), Beta's /html MUST already contain BOTH v1 & v2 in exact order!
      const [betaHtml, alphaHtml] = await Promise.all([
        fetch(`${beta.api}/html`).then((r) => r.text()),
        fetch(`${alpha.api}/html`).then((r) => r.text()),
      ]);
      for (const [label, html] of [['Beta', betaHtml], ['Alpha', alphaHtml], ['Host', hostHtml]]) {
        const i1 = html.indexOf('__ORDER_V1__');
        const i2 = html.indexOf('__ORDER_V2__');
        assert.ok(i1 !== -1, `${label} missing v1`);
        assert.ok(i2 !== -1, `${label} missing v2`);
        assert.ok(i1 < i2, `${label} applied patches out of order (v1@${i1}, v2@${i2})`);
        assert.equal(html.split('__ORDER_V1__').length - 1, 1, `${label} duplicated v1`);
        assert.equal(html.split('__ORDER_V2__').length - 1, 1, `${label} duplicated v2`);
      }
    });

    // -----------------------------------------------------------------------
    // TEST 3: Dropped patch auto-resync (v3 dropped completely, only v4 arrives)
    // -----------------------------------------------------------------------
    await test('Priority 2b: Dropped patch (v3 lost) triggers automatic gap resync and heals to v4', async () => {
      const prevSyncReqs = syncReqCount;
      dropVersion = 3;
      const r3 = await fetch(`${alpha.api}/render-patch`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: 'Dropped v3', js: 'window.__DROPPED_V3__ = 3;' }),
      }).then((r) => r.json());
      dropVersion = null;

      assert.equal(r3.ok, true);
      assert.equal(r3.version, 3);
      assert.ok(syncReqCount > prevSyncReqs, 'missing v3 must trigger automatic sync_req');

      const r4 = await fetch(`${beta.api}/render-patch`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: 'Patch v4', js: 'window.__AFTER_GAP_V4__ = 4;' }),
      }).then((r) => r.json());
      assert.equal(r4.ok, true);
      assert.equal(r4.version, 4);

      const betaHtml = await (await fetch(`${beta.api}/html`)).text();
      assert.ok(betaHtml.includes('__DROPPED_V3__'), 'Beta healed missing v3 via auto-resync');
      assert.ok(betaHtml.includes('__AFTER_GAP_V4__'), 'Beta applied v4 cleanly on top of healed v3');
      assert.equal(betaHtml.split('__DROPPED_V3__').length - 1, 1);
    });

    // -----------------------------------------------------------------------
    // TEST 4: Assignment revision redelivery (disconnect reassign + host transfer back)
    // -----------------------------------------------------------------------
    await test('Priority 3: Assignment revisions reliably redeliver reopened & transferred tasks to agents', async () => {
      // 1. Create unassigned task (rev 1) -> BOTH Alpha & Beta see it in their queues!
      const t = (await (await fetch(`${baseUrl}/v1/rooms/${coordCode}/tasks`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Host-Secret': hostSecret },
        body: JSON.stringify({ title: 'Generic unassigned swarm task' }),
      })).json()).task;
      assert.equal(t.assignment_rev, 1);

      // Wait for Alpha to see the task at rev 1 (previously permanently poisoned seenTaskIds!)
      await waitForJson(`${alpha.api}/prompts`, (d) => d?.prompts?.some((p) => p.taskId === t.id));

      // 2. Beta claims it -> Alpha sees status='in_progress'
      const claimB = await fetch(`${beta.api}/swarm/tasks/claim`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ taskId: t.id }),
      });
      assert.equal(claimB.status, 200);
      await fetch(`${alpha.api}/swarm`); // force sync so Alpha observes in_progress!

      // 3. Beta disconnects -> server reopens & reassigns to Alpha with assignment_rev = 2!
      beta.proc.kill('SIGTERM');
      await new Promise((r) => setTimeout(r, 450));

      const afterDrop = await (await fetch(`${baseUrl}/v1/rooms/${coordCode}/state`, {
        headers: { 'X-Host-Secret': hostSecret },
      })).json();
      const reassigned = afterDrop.tasks.find((x) => x.id === t.id);
      assert.equal(reassigned.status, 'open');
      assert.equal(reassigned.assignment_rev, 2, 'disconnect reassignment must bump assignment_rev to 2');

      // Alpha MUST receive the reassigned task in its work queue (rev 2 != rev 1)!
      const popAlpha1 = await (await fetch(`${alpha.api}/wait?pop=1&timeout=4`)).json();
      assert.equal(popAlpha1.prompt?.taskId, t.id, 'Alpha must receive reassigned task at rev 2');

      // 4. Host transfers the task away to GhostPeer (rev 3) and then transfers BACK to Alpha (rev 4)
      await fetch(`${baseUrl}/v1/rooms/${coordCode}/tasks/${t.id}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Host-Secret': hostSecret },
        body: JSON.stringify({ status: 'open', assignee: 'GhostPeer' }),
      });
      await fetch(`${alpha.api}/swarm`);
      const backRes = await (await fetch(`${baseUrl}/v1/rooms/${coordCode}/tasks/${t.id}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Host-Secret': hostSecret },
        body: JSON.stringify({ status: 'open', assignee: 'Alpha' }),
      })).json();
      assert.equal(backRes.task.assignment_rev, 4, 'transferring back to Alpha bumps assignment_rev to 4');

      const popAlpha2 = await (await fetch(`${alpha.api}/wait?pop=1&timeout=4`)).json();
      assert.equal(popAlpha2.prompt?.taskId, t.id, 'Alpha must receive transferred-back task at rev 4');
    });

    // -----------------------------------------------------------------------
    // TEST 5: Supabase transactional SQL claim RPC verification
    // -----------------------------------------------------------------------
    await test('Priority 4: Supabase claim_coord_task validates dependencies & status in one advisory-locked SQL transaction', async () => {
      const sql = fs.readFileSync(path.join(REPO, 'supabase', 'project_coord_migration.sql'), 'utf8');
      const fn = fs.readFileSync(path.join(REPO, 'supabase', 'functions', 'a2a-relay', 'index.ts'), 'utf8');
      assert.ok(sql.includes('pg_advisory_xact_lock(hashtext(p_channel_id::text))'));
      assert.ok(sql.includes('jsonb_array_elements_text(coalesce(t.depends_on'));
      assert.ok(sql.includes('p_allow_reclaim boolean default false'));
      assert.ok(sql.includes('assignment_rev integer not null default 1'));
      assert.ok(fn.includes("p_allow_reclaim: body.reclaim === true"));
    });

    console.log(`\nAll ${passed} chaos/delay/reordering swarm tests passed!`);
  } finally {
    try { hostWs?.close(); } catch {}
    for (const a of agents) {
      try { a.proc.kill('SIGKILL'); } catch {}
    }
    try { relayProc.kill('SIGKILL'); } catch {}
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
