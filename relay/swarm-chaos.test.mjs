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
    const hostApplied = new Map(); // opId -> committed version
    let reorderMode = false;
    let dropVersion = null;
    let dropNextAck = false;
    let withholdSyncUntil = 0;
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
          if (Date.now() < withholdSyncUntil) return;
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
          const pid = String(env.payload.opId || env.payload.patchId || '');
          if (pid && hostApplied.has(pid)) {
            await sendHost('render_ack', { patchId: pid, version: hostApplied.get(pid), duplicate: true, ok: true });
            return;
          }
          // Host-side ownership fencing (mirrors landing.js)
          if (env.payload.taskId) {
            const st = await (await fetch(`${baseUrl}/v1/rooms/${coordCode}/state`, {
              headers: { 'X-Host-Secret': hostSecret },
            })).json();
            const srvTask = (st.tasks || []).find((t) => String(t.id) === String(env.payload.taskId));
            if (srvTask) {
              const owner = String(srvTask.assignee || '').toLowerCase();
              const author = String(env.payload.meta?.author || '').toLowerCase();
              const revMismatch = env.payload.assignmentRev && Number(srvTask.assignment_rev || 1) !== Number(env.payload.assignmentRev);
              if (!owner || owner !== author || revMismatch || srvTask.status !== 'in_progress') {
                await sendHost('render_ack', { patchId: pid, ok: false, status: 409, code: 'not_task_owner', error: 'Task ownership changed' });
                return;
              }
            }
          }
          const prevVer = hostVersion;
          const nextVer = ++hostVersion;
          if (pid) hostApplied.set(pid, nextVer);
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

          if (dropNextAck) {
            // Apply edit on host, broadcast NOTHING (simulates lost commit + lost ACK -> agent times out & retries!)
            dropNextAck = false;
            return;
          }

          if (dropVersion === nextVer || Date.now() < withholdSyncUntil) {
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
      assert.ok(sql.includes('p_expected_rev integer default null'));
      assert.ok(sql.includes('assignment_rev integer not null default 1'));
      assert.ok(fn.includes("p_allow_reclaim: body.reclaim === true"));
      assert.ok(fn.includes("code: 'not_task_owner'"));
    });

    // Clear Alpha's active task from Test 4 before running the 6 new distributed-systems regression tests
    const aInfoClean = await (await fetch(`${alpha.api}/info`)).json();
    if (aInfoClean.activeTaskId) {
      await fetch(`${alpha.api}/swarm/tasks/update`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ taskId: aInfoClean.activeTaskId, status: 'done', summary: 'cleaned up' }),
      });
    }

    // -----------------------------------------------------------------------
    // TEST 6 (New Bug #1): Old agent cannot overwrite reassigned work or mark Atlas's task done!
    // -----------------------------------------------------------------------
    await test('New Bug #1: Superseded agent Bravo cannot overwrite game or complete Atlas reassigned task (409)', async () => {
      const bravo = await spawnAgent({ baseUrl, wsUrl, sessionUrl, name: 'Bravo', role: 'gameplay' });
      const atlas = await spawnAgent({ baseUrl, wsUrl, sessionUrl, name: 'Atlas', role: 'gameplay' });
      agents.push(bravo, atlas);
      await waitForJson(`${bravo.api}/info`, (d) => d?.ok && d.hostOnline);
      await waitForJson(`${atlas.api}/info`, (d) => d?.ok && d.hostOnline);

      const fencedTask = (await (await fetch(`${baseUrl}/v1/rooms/${coordCode}/tasks`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Host-Secret': hostSecret },
        body: JSON.stringify({ title: 'Build boss combat phase', assignee: 'Bravo' }),
      })).json()).task;

      // Bravo claims task (rev 1)
      const bClaim = await fetch(`${bravo.api}/swarm/tasks/claim`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ taskId: fencedTask.id }),
      });
      assert.equal(bClaim.status, 200);

      // Host reassigns task to Atlas (rev 2) and Atlas claims it!
      await fetch(`${baseUrl}/v1/rooms/${coordCode}/tasks/${fencedTask.id}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Host-Secret': hostSecret },
        body: JSON.stringify({ status: 'open', assignee: 'Atlas' }),
      });
      const aClaim = await fetch(`${atlas.api}/swarm/tasks/claim`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ taskId: fencedTask.id }),
      });
      assert.equal(aClaim.status, 200);

      // Stale Bravo attempts to submit a late render for fencedTask -> MUST fail with 409!
      const staleRender = await fetch(`${bravo.api}/render-patch`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ taskId: fencedTask.id, prompt: 'Late Bravo edit', js: 'window.__STALE_BRAVO_BAD__ = 1;' }),
      });
      assert.equal(staleRender.status, 409, 'superseded Bravo edit must be rejected with 409');
      const staleRenderBody = await staleRender.json();
      assert.equal(staleRenderBody.ok, false);
      assert.ok(!hostHtml.includes('__STALE_BRAVO_BAD__'), 'host game HTML must NOT contain stale Bravo script');

      // Stale Bravo tries to directly mark Atlas's task done -> server MUST reject with 409!
      const staleComplete = await fetch(`${bravo.api}/swarm/tasks/update`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ taskId: fencedTask.id, status: 'done', summary: 'Fake Bravo done' }),
      });
      assert.equal(staleComplete.status, 409, 'server must reject non-owner Bravo marking Atlas task done');

      const stCheck = await (await fetch(`${baseUrl}/v1/rooms/${coordCode}/state`, {
        headers: { 'X-Host-Secret': hostSecret },
      })).json();
      const afterTask = stCheck.tasks.find((t) => t.id === fencedTask.id);
      assert.equal(afterTask.status, 'in_progress', 'Atlas task must remain in_progress');
      assert.equal(afterTask.assignee, 'Atlas', 'Atlas must remain task owner');

      // Finish Atlas's task cleanly
      const atlasOk = await fetch(`${atlas.api}/render-patch`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ taskId: fencedTask.id, prompt: 'Atlas legit edit', js: 'window.__ATLAS_LEGIT__ = 1;' }),
      });
      assert.equal(atlasOk.status, 200);
      assert.ok(hostHtml.includes('__ATLAS_LEGIT__'));
    });

    // -----------------------------------------------------------------------
    // TEST 7 (New Bug #2): Lost confirmation timeout + retry produces 0 duplicate scripts!
    // -----------------------------------------------------------------------
    await test('New Bug #2: Lost ACK timeout + retry reuses persistent opId and never duplicates script', async () => {
      dropNextAck = true;
      const attempt1 = await fetch(`${alpha.api}/render-patch`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: 'Idempotent retry test', js: 'window.__IDEMPOTENT_ONLY_ONCE__ = 1;', ackTimeoutMs: 450 }),
      });
      assert.equal(attempt1.status, 504, 'first attempt with lost ACK should time out with 504');

      // Retry exact same payload (even WITHOUT explicit opId!) -> reuses cached opId, host dedupes!
      const attempt2 = await fetch(`${alpha.api}/render-patch`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: 'Idempotent retry test', js: 'window.__IDEMPOTENT_ONLY_ONCE__ = 1;', ackTimeoutMs: 2500 }),
      });
      assert.equal(attempt2.status, 200);
      const body2 = await attempt2.json();
      assert.equal(body2.ok, true);
      assert.equal(body2.duplicate, true, 'host should recognize duplicate persistent opId');
      assert.equal(hostHtml.split('__IDEMPOTENT_ONLY_ONCE__').length - 1, 1, 'host HTML must contain script EXACTLY ONCE');

      const alphaHtml = await (await fetch(`${alpha.api}/html`)).text();
      assert.equal(alphaHtml.split('__IDEMPOTENT_ONLY_ONCE__').length - 1, 1, 'agent HTML must contain script EXACTLY ONCE');
    });

    // -----------------------------------------------------------------------
    // TEST 8 (New Bug #3): Delayed older checkpoint / snapshot NEVER reverts currentVersion!
    // -----------------------------------------------------------------------
    await test('New Bug #3: Delayed older checkpoints (render_patch html, render_full, state_sync) cannot revert currentVersion', async () => {
      const beforeInfo = await (await fetch(`${alpha.api}/info`)).json();
      const curVer = beforeInfo.currentVersion;
      assert.ok(curVer >= 5, `expected agent at >= v5, got v${curVer}`);

      // Inject 3 stale/delayed older checkpoints (v2 render_patch with html, v3 render_full, v4 state_sync)
      await sendHost('render_patch', {
        patchId: 'stale_chk_v2',
        authoritative: true,
        meta: { version: 2, prompt: 'Stale v2', author: 'host', summary: 'Stale', kind: 'patch' },
        baseVersion: 1,
        css: '',
        js: 'window.__STALE_ROLLBACK_V2__ = 1;',
        html: '<html><body>__STALE_ROLLBACK_V2__</body></html>',
      });
      await sendHost('render_full', {
        patchId: 'stale_full_v3',
        authoritative: true,
        meta: { version: 3, prompt: 'Stale v3', author: 'host', summary: 'Stale', kind: 'full' },
        html: '<html><body>__STALE_ROLLBACK_V3__</body></html>',
      });
      await sendHost('state_sync', {
        authoritative: true,
        currentVersion: 4,
        currentMeta: { version: 4, prompt: 'Stale v4', author: 'host', summary: 'Stale', kind: 'full' },
        html: '<html><body>__STALE_ROLLBACK_V4__</body></html>',
      });
      await new Promise((r) => setTimeout(r, 250));

      const afterInfo = await (await fetch(`${alpha.api}/info`)).json();
      assert.equal(afterInfo.currentVersion, curVer, 'delayed older checkpoints must NOT revert currentVersion');
      const alphaHtml = await (await fetch(`${alpha.api}/html`)).text();
      assert.ok(!alphaHtml.includes('__STALE_ROLLBACK_V2__'));
      assert.ok(!alphaHtml.includes('__STALE_ROLLBACK_V3__'));
      assert.ok(!alphaHtml.includes('__STALE_ROLLBACK_V4__'));
      assert.ok(alphaHtml.includes('__IDEMPOTENT_ONLY_ONCE__'), 'latest local edit must remain intact');
    });

    // -----------------------------------------------------------------------
    // TEST 9 (New Bug #4): 3 simultaneous /wait?pop=1 polls claim AT MOST 1 task!
    // -----------------------------------------------------------------------
    await test('New Bug #4: Three simultaneous /wait?pop=1 polls on one agent claim strictly 1 task', async () => {
      const solo = await spawnAgent({ baseUrl, wsUrl, sessionUrl, name: 'SoloPoller', role: 'ui' });
      agents.push(solo);

      const created3 = [];
      for (let i = 1; i <= 3; i++) {
        const t = (await (await fetch(`${baseUrl}/v1/rooms/${coordCode}/tasks`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Host-Secret': hostSecret },
          body: JSON.stringify({ title: `Solo HUD task #${i}`, assignee: 'SoloPoller' }),
        })).json()).task;
        created3.push(t.id);
      }
      await waitForJson(`${solo.api}/prompts`, (d) => d?.prompts?.length >= 3);

      // Fire 3 simultaneous /wait?pop=1 requests!
      const results = await Promise.all([
        fetch(`${solo.api}/wait?pop=1&timeout=2`).then((r) => r.json()),
        fetch(`${solo.api}/wait?pop=1&timeout=2`).then((r) => r.json()),
        fetch(`${solo.api}/wait?pop=1&timeout=2`).then((r) => r.json()),
      ]);
      const claimed = results.filter((r) => r.prompt !== null);
      const busy = results.filter((r) => r.busy === true);
      assert.equal(claimed.length, 1, `expected strictly 1 claimed task, got ${claimed.length}`);
      assert.equal(busy.length, 2, `expected 2 busy rejections, got ${busy.length}`);

      const st = await (await fetch(`${baseUrl}/v1/rooms/${coordCode}/state`, {
        headers: { 'X-Host-Secret': hostSecret },
      })).json();
      const inProgCount = st.tasks.filter((t) => created3.includes(t.id) && t.status === 'in_progress').length;
      const openCount = st.tasks.filter((t) => created3.includes(t.id) && t.status === 'open').length;
      assert.equal(inProgCount, 1, 'server must show strictly 1 task in_progress');
      assert.equal(openCount, 2, 'other 2 tasks must remain open');
    });

    // -----------------------------------------------------------------------
    // TEST 10 (New Bug #5): Reopening & recompleting a prerequisite re-queues its dependent task!
    // -----------------------------------------------------------------------
    await test('New Bug #5: Reopening and completing a prerequisite again reliably re-queues dependent task', async () => {
      const pre = (await (await fetch(`${baseUrl}/v1/rooms/${coordCode}/tasks`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Host-Secret': hostSecret },
        body: JSON.stringify({ title: 'Prereq navmesh', assignee: 'HostOnly' }),
      })).json()).task;
      const dep = (await (await fetch(`${baseUrl}/v1/rooms/${coordCode}/tasks`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Host-Secret': hostSecret },
        body: JSON.stringify({ title: 'Dependent enemy pathing', assignee: 'Alpha', depends_on: [pre.id] }),
      })).json()).task;

      // 1st completion of prereq -> dep enters Alpha's queue
      await fetch(`${baseUrl}/v1/rooms/${coordCode}/tasks/${pre.id}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Host-Secret': hostSecret },
        body: JSON.stringify({ status: 'done' }),
      });
      await waitForJson(`${alpha.api}/prompts`, (d) => d?.prompts?.some((p) => p.taskId === dep.id));

      // Reopen prereq before Alpha claims dep -> dep pruned from queue
      await fetch(`${baseUrl}/v1/rooms/${coordCode}/tasks/${pre.id}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Host-Secret': hostSecret },
        body: JSON.stringify({ status: 'open' }),
      });
      await fetch(`${alpha.api}/swarm`);
      const midPrompts = await (await fetch(`${alpha.api}/prompts`)).json();
      assert.ok(!midPrompts.prompts.some((p) => p.taskId === dep.id), 'dep must be removed while prereq is reopened');

      // Complete prereq AGAIN -> dep MUST re-enter Alpha's queue and claim cleanly!
      await fetch(`${baseUrl}/v1/rooms/${coordCode}/tasks/${pre.id}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Host-Secret': hostSecret },
        body: JSON.stringify({ status: 'done' }),
      });
      const claimedDep = await (await fetch(`${alpha.api}/wait?pop=1&timeout=4`)).json();
      assert.equal(claimedDep.prompt?.taskId, dep.id, 'dependent task must re-enter queue after prereq completes a 2nd time');

      // Finish dep cleanly
      await fetch(`${alpha.api}/swarm/tasks/update`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ taskId: dep.id, status: 'done', summary: 'done' }),
      });
    });

    // -----------------------------------------------------------------------
    // TEST 11 (New Bug #6): Sync timeout NEVER returns 200 ok:true with stale syncedVersion, and auto-recovers!
    // -----------------------------------------------------------------------
    await test('New Bug #6: Sync timeout returns 504 (synced:false) instead of fake 200 and auto-recovers on next sync', async () => {
      withholdSyncUntil = Date.now() + 900;
      const syncFail = await fetch(`${alpha.api}/render-patch`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          prompt: 'Sync timeout test',
          js: 'window.__SYNC_RECOVERED_OK__ = 1;',
          syncTimeoutMs: 400,
        }),
      });
      assert.equal(syncFail.status, 504, 'must NOT return 200 ok:true when syncedVersion < version');
      const failBody = await syncFail.json();
      assert.equal(failBody.ok, false);
      assert.equal(failBody.delivered, true);
      assert.equal(failBody.synced, false);
      assert.ok(failBody.syncedVersion < failBody.version);

      // Once network heals (after withholdSyncUntil), GET /html auto-recovers to committed version!
      await new Promise((r) => setTimeout(r, 600));
      const recoveredHtml = await (await fetch(`${alpha.api}/html`)).text();
      assert.ok(recoveredHtml.includes('__SYNC_RECOVERED_OK__'), 'bridge must auto-recover committed HTML after sync timeout');
      const infoAfter = await (await fetch(`${alpha.api}/info`)).json();
      assert.equal(infoAfter.stale, false);
      assert.equal(infoAfter.currentVersion, failBody.version);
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
