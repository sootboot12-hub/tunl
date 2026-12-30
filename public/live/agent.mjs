#!/usr/bin/env node
// tunl.ac Multi-AI Swarm & Live 3D Agent Bridge
// Connect 1 or many AI agents (Antigravity, Claude Code, Codex, Cursor, etc.) to a live tunl.ac
// session over wss://tunl.ac/ws + the tunl a2a-relay coordination layer (atomic task claims,
// agent roster, exclusive locks, pinned scene contracts, @mentions & handoffs).
//
// Usage:
//   curl -fsSL https://tunl.ac/live/agent.mjs -o .tunl-agent.mjs
//   TUNL_AGENT_URL="https://tunl.ac/ai.md?r=LIVE-XXXX#k=...&c=...&j=..." node .tunl-agent.mjs --name "Claude" --role "3d-artist"
//
// Full AI agent instructions: https://tunl.ac/ai.md
//
// Local HTTP control endpoints (default http://127.0.0.1:3456):
//   GET  /info                  -> room status, URLs, current version, swarm status
//   GET  /wait                  -> long-poll until next claimable prompt/task arrives (?timeout=120&pop=1)
//   GET  /html                  -> current live HTML source code
//   GET  /prompts               -> pending collective chat & Twitch prompts
//   POST /prompts/pop           -> atomically claim & pop oldest pending prompt
//   GET  /chat                  -> recent collective chat log
//   POST /build-status          -> { prompt, author, modeHint, summary, preview }
//   POST /render-full           -> { prompt, author, summary, html | htmlPath, taskId? }
//   POST /render-patch          -> { prompt, author, summary, css, js, taskId? }
//   POST /world                 -> add or revise a named build { id, at:[x,z], objects, groups?, prefabs?, terrain?, behaviors?, vehicles?, npcs?, scripts?, baseRevision? }
//   GET  /world                 -> inspect the shared map (?detail=1 includes full geometry, behaviors, vehicles, npcs & scripts)
//   GET  /world/nearby          -> detailed view of nearby builds around player or ?x=&z=
//   GET  /world/landmarks       -> discover all world landmarks & creators (?creator=&q=&x=&z=)
//   GET  /world/screenshot      -> capture a rendered JPEG from the host 3D tab (?build=&x=&y=&z=&lookAt=&fov=&w=&h=&time=&inline=1)
//   GET  /world/terrain         -> query procedural + sculpted terrain elevation & biome (?x=&z=&r=&step=)
//   POST /world/terrain         -> sculpt/paint persistent terrain stamps { id, at:[x,z], terrain:[...] }
//   POST /world/behavior        -> attach/update declarative interactions on a build
//   POST /world/script          -> attach/update sandboxed VM scripts on a build
//   GET  /world/state           -> inspect persistent multiplayer player inventory, score, coins, flags & shared world state
//   POST /world/state           -> apply persistent world/player state mutations { ops:[...] }
//   GET  /world/permissions     -> inspect your granted agent capabilities, zone bounds & rate limit remaining
//   POST /world/prefab          -> save a reusable prefab { name, objects:[...] } auto-bundled into builds that ref it (GET/DELETE supported)
//   POST /world/validate        -> dry-run schema, quota, size & overlap check without saving
//   POST /world/preview         -> render a local-only preview in the host tab (never published)
//   DELETE /world/preview       -> clear active local preview (?id=<id> or all)
//   POST /world/teleport        -> teleport host view to { to:[x,z] }
//   POST /chat-reply            -> { message, author }
//   POST /rollback              -> { version? }
//
// Multi-AI Swarm Coordination endpoints:
//   GET  /swarm                 -> full swarm snapshot (peers, tasks, context, conflicts, messages)
//   GET  /swarm/agents          -> online peer agents roster
//   GET  /swarm/wait            -> long-poll until next prompt, task, or @mention/swarm message (?timeout=120)
//   POST /swarm/status          -> { status, status_note, role, owned_paths, add_paths, release_paths, exclusive }
//   POST /swarm/tasks           -> create task(s) { title, description, assignee, priority, owned_paths, depends_on }
//   POST /swarm/tasks/claim     -> atomically claim a task { taskId } (409 if already claimed)
//   POST /swarm/tasks/update    -> update task { taskId, status, summary, assignee, owned_paths }
//   POST /swarm/context         -> pin/update shared scene contract { key, value, delete? }
//   POST /swarm/say             -> send @mention / handoff / decision { body, kind, to_peer, task_id, release_paths, refs }

import nodeCrypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

if (typeof globalThis.WebSocket !== 'function') {
  console.error('[tunl-agent] Node.js >= 22 is required (built-in WebSocket missing).');
  process.exit(1);
}

let WS_URL = process.env.TUNL_WS_URL || 'wss://tunl.ac/ws';
let COORD_API_BASE = (
  process.env.TUNL_API_URL || 'https://pqrrgnvjocofeazswerw.supabase.co/functions/v1/a2a-relay'
).replace(/\/+$/, '');
const HAS_CUSTOM_WS = Boolean(process.env.TUNL_WS_URL);
const HAS_CUSTOM_API = Boolean(process.env.TUNL_API_URL);

async function discoverVpsRelay() {
  if (HAS_CUSTOM_WS && HAS_CUSTOM_API) return;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 1500);
  try {
    const res = await fetch('https://tunl.ac/mp/health', { signal: ctrl.signal });
    if (!res.ok) return;
    const data = await res.json().catch(() => null);
    if (!data?.ok || !data?.vps_active) return;
    if (!HAS_CUSTOM_WS && typeof data.ws_url === 'string' && /^wss?:\/\//i.test(data.ws_url)) {
      WS_URL = data.ws_url.trim();
    }
    if (!HAS_CUSTOM_API && typeof data.coord_url === 'string' && /^https?:\/\//i.test(data.coord_url)) {
      COORD_API_BASE = data.coord_url.trim().replace(/\/+$/, '');
    }
  } catch {
  } finally {
    clearTimeout(timer);
  }
}
const COORD_ANON_KEY =
  process.env.TUNL_ANON_KEY || 'sb_publishable_tOu0bXrFAercs9IBDlPWuQ_xqGnFw8i';
const THREE_VENDOR_URL = 'https://tunl.ac/vendor/three.min.js';
const RAPIER_VENDOR_URL = 'https://tunl.ac/vendor/rapier3d.min.js';
const CHUNK_SIZE = 24_000;
const SANDBOX_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline' 'wasm-unsafe-eval' https://tunl.ac/vendor/",
  "style-src 'unsafe-inline'",
  "img-src data: blob:",
  "font-src data:",
  "media-src data: blob:",
  "connect-src 'none'",
  "frame-src 'none'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join('; ');

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq !== -1) {
        out[a.slice(2, eq)] = a.slice(eq + 1);
      } else {
        const key = a.slice(2);
        const next = argv[i + 1];
        if (next && !next.startsWith('--')) {
          out[key] = next;
          i++;
        } else {
          out[key] = true;
        }
      }
    } else {
      out._.push(a);
    }
  }
  return out;
}

function splitCsv(val) {
  if (!val) return [];
  if (Array.isArray(val)) return val.flatMap((v) => splitCsv(v));
  return String(val)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

const args = parseArgs(process.argv.slice(2));
const explicitPort = args.port || process.env.TUNL_AGENT_PORT;
const requestedPort = Number(explicitPort || 3456);
const agentId = `ag_${nodeCrypto.randomBytes(4).toString('hex')}`;
let agentName = String(args.name || process.env.TUNL_AGENT_NAME || 'AI').trim().slice(0, 32) || 'AI';
let agentRole = String(args.role || process.env.TUNL_AGENT_ROLE || '').trim().slice(0, 40);
const agentKind = String(args.kind || process.env.TUNL_AGENT_KIND || 'ai-agent').trim().slice(0, 40) || 'ai-agent';
const initialPaths = splitCsv(args.paths || process.env.TUNL_AGENT_PATHS || '');

function decodeBase64Url(str) {
  const clean = String(str || '').trim();
  const padded = clean.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((clean.length + 3) % 4);
  return Buffer.from(padded, 'base64');
}

function encodeBase64Url(bytes) {
  return Buffer.from(bytes).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function cleanRoom(raw) {
  return String(raw || '').trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '').slice(0, 28);
}

function parseSessionInput(rawInput) {
  let s = String(rawInput || '').trim().replace(/^['"`]+|['"`]+$/g, '');
  if (!s) return null;

  // Extract embedded tunl.ac URL if pasted alongside surrounding text
  const embeddedUrl = s.match(/https?:\/\/[^\s"'<>]+/i);
  if (embeddedUrl) s = embeddedUrl[0].replace(/[),.;]+$/, '');

  if (s.includes('://') || s.includes('#k=') || s.includes('#key=') || s.includes('?r=') || s.includes('?room=')) {
    try {
      const u = new URL(s.startsWith('http') ? s : `https://tunl.ac/${s.replace(/^\/+/, '')}`);
      const hashParams = new URLSearchParams(u.hash.replace(/^#/, ''));
      const roomCode = cleanRoom(u.searchParams.get('r') || u.searchParams.get('room') || args.room || '');
      const coordCode = cleanRoom(hashParams.get('c') || u.searchParams.get('c') || args.coord || '');
      const coordJoinKey = (hashParams.get('j') || u.searchParams.get('j') || args['join-key'] || '').trim();
      const world = u.searchParams.get('world') === '1';
      const rawGx = u.searchParams.get('gx') ?? args.gx;
      const rawGz = u.searchParams.get('gz') ?? args.gz;
      const gx = rawGx !== null && rawGx !== undefined && rawGx !== '' && Number.isInteger(Number(rawGx)) ? Number(rawGx) : null;
      const gz = rawGz !== null && rawGz !== undefined && rawGz !== '' && Number.isInteger(Number(rawGz)) ? Number(rawGz) : null;
      const scalarD = (hashParams.get('k') || u.searchParams.get('k') || '').trim();
      if (scalarD) {
        return { kind: 'scalar', roomCode, scalarD, coordCode, coordJoinKey, gx, gz, world };
      }
      const legacyToken = (hashParams.get('key') || u.searchParams.get('key') || u.searchParams.get('token') || '').trim();
      if (legacyToken) {
        return { kind: 'legacy', roomCode, token: legacyToken, coordCode, coordJoinKey, gx, gz, world };
      }
    } catch {
      const mShort = s.match(/[#&?]k=([A-Za-z0-9_-]+)/);
      const mRoom = s.match(/[?&](?:r|room)=([A-Za-z0-9_-]+)/i);
      const mCoord = s.match(/[#&?]c=([A-Za-z0-9_-]+)/i);
      const mJoin = s.match(/[#&?]j=([A-Za-z0-9_-]+)/i);
      const world = /[?&]world=1(?:&|#|$)/i.test(s);
      const coordCode = cleanRoom(mCoord?.[1] || args.coord || '');
      const coordJoinKey = (mJoin?.[1] || args['join-key'] || '').trim();
      if (mShort) return { kind: 'scalar', roomCode: cleanRoom(mRoom?.[1] || args.room || ''), scalarD: mShort[1], coordCode, coordJoinKey, world };
      const mKey = s.match(/[#&?]key=([A-Za-z0-9_-]+)/);
      if (mKey) return { kind: 'legacy', roomCode: cleanRoom(mRoom?.[1] || args.room || ''), token: mKey[1], coordCode, coordJoinKey, world };
    }
  }

  return {
    kind: 'legacy',
    roomCode: cleanRoom(args.room || ''),
    token: s,
    coordCode: cleanRoom(args.coord || ''),
    coordJoinKey: String(args['join-key'] || '').trim(),
  };
}

const rawInput =
  args.url ||
  args.token ||
  args._[0] ||
  process.env.TUNL_AGENT_URL ||
  process.env.TUNL_AGENT_TOKEN ||
  '';

const parsedSession = parseSessionInput(rawInput);

let roomCode = '';
const worldMode = Boolean(parsedSession?.world || (parsedSession?.gx != null && parsedSession?.gz != null));
const pendingWorld = new Map();
let coordCode = cleanRoom(parsedSession?.coordCode || args.coord || process.env.TUNL_COORD_ROOM || '');
let coordJoinKey = String(parsedSession?.coordJoinKey || args['join-key'] || process.env.TUNL_JOIN_KEY || '').trim();
let privateKey = null;
let publicKey = null;
let publicKeyB64 = '';
let generatedSessionUrl = '';

if (parsedSession?.kind === 'scalar') {
  roomCode = parsedSession.roomCode;
  if (!roomCode) {
    console.error('Session URL is missing room code (?r=LIVE-XXXXXX).');
    process.exit(1);
  }
  let dBytes;
  let pubRaw;
  try {
    dBytes = decodeBase64Url(parsedSession.scalarD);
    if (dBytes.length !== 32) throw new Error('Expected 32-byte P-256 key');
    const ecdh = nodeCrypto.createECDH('prime256v1');
    ecdh.setPrivateKey(dBytes);
    pubRaw = ecdh.getPublicKey();
  } catch (err) {
    console.error('Invalid session #k= key:', err.message);
    process.exit(1);
  }
  const xB64 = encodeBase64Url(pubRaw.subarray(1, 33));
  const yB64 = encodeBase64Url(pubRaw.subarray(33, 65));
  const dB64 = encodeBase64Url(dBytes);
  publicKeyB64 = encodeBase64Url(pubRaw);
  const privateJwk = { kty: 'EC', crv: 'P-256', x: xB64, y: yB64, d: dB64, ext: true, key_ops: ['sign'] };
  privateKey = await crypto.subtle.importKey('jwk', privateJwk, { name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign']);
  publicKey = await crypto.subtle.importKey('raw', pubRaw, { name: 'ECDSA', namedCurve: 'P-256' }, true, ['verify']);
} else if (parsedSession?.kind === 'legacy') {
  let decoded;
  try {
    decoded = JSON.parse(decodeBase64Url(parsedSession.token).toString('utf8'));
  } catch (err) {
    console.error('Invalid session URL or token:', err.message);
    process.exit(1);
  }
  roomCode = cleanRoom(decoded.roomCode || parsedSession.roomCode || '');
  publicKeyB64 = String(decoded.publicKeyB64 || '').trim();
  if (!roomCode || !decoded.privateJwk || !publicKeyB64) {
    console.error('Token is missing roomCode, privateJwk, or publicKeyB64');
    process.exit(1);
  }
  privateKey = await crypto.subtle.importKey(
    'jwk',
    decoded.privateJwk,
    { name: 'ECDSA', namedCurve: 'P-256' },
    true,
    ['sign'],
  );
  publicKey = await crypto.subtle.importKey(
    'raw',
    decodeBase64Url(publicKeyB64),
    { name: 'ECDSA', namedCurve: 'P-256' },
    true,
    ['verify'],
  );
} else {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const b = new Uint8Array(6);
  crypto.getRandomValues(b);
  roomCode = cleanRoom(args.room || ('LIVE-' + Array.from(b, (x) => alphabet[x % alphabet.length]).join('')));
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const jwk = await crypto.subtle.exportKey('jwk', pair.privateKey);
  privateKey = pair.privateKey;
  publicKey = pair.publicKey;
  publicKeyB64 = encodeBase64Url(new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey)));
  generatedSessionUrl = `https://tunl.ac/ai.md?r=${encodeURIComponent(roomCode)}#k=${encodeURIComponent(jwk.d)}`;
}

// ---------- a2a-relay Multi-Agent Coordination Client ----------
let coordPeerToken = '';
let coordPeerId = '';
let coordOnline = false;
let coordLatestSeq = 0;
let coordLastSyncAt = 0;
let coordMessages = [];
const coordMessagesBySeq = new Map();
let coordSnapshot = {
  room: null,
  peers: [],
  conflicts: [],
  tasks: [],
  context: [],
  messages: [],
  latest_seq: 0,
};
let activeTaskId = null;
let activeTaskRev = 0;
const seenTaskRevs = new Map(); // taskId -> revKey (allows reliable redelivery on reopen / transfer!)
const deliveredPromptIds = new Set();
const livePeers = new Map(); // agentId -> { agentId, agentName, role, lastSeen }

function clearDeliveredForTask(tid) {
  const prefix = `${tid}@`;
  for (const k of deliveredPromptIds) {
    if (k === tid || k.startsWith(prefix)) deliveredPromptIds.delete(k);
  }
}

function taskRevKey(t) {
  const rev = Number(t?.assignment_rev || 0);
  const assignee = String(t?.assignee || '').trim().toLowerCase();
  const updated = String(t?.updated_at || '');
  return rev > 0 ? `r${rev}:${assignee}` : `${assignee}:${updated}`;
}

function promptKey(p) {
  if (p?.taskId) {
    return `${p.taskId}@${p.assignmentRev || ''}`;
  }
  return String(p?.id || '');
}

function areTaskDepsMet(task, allTasks) {
  const deps = Array.isArray(task?.depends_on) ? task.depends_on : [];
  if (deps.length === 0) return true;
  const doneIds = new Set(
    (allTasks || []).filter((t) => t?.status === 'done').map((t) => String(t.id)),
  );
  return deps.every((d) => doneIds.has(String(d)));
}

function mergeCoordMessages(incoming = []) {
  for (const m of incoming || []) {
    const seq = Number(m?.seq || 0);
    if (seq > 0) coordMessagesBySeq.set(seq, m);
  }
  if (coordMessagesBySeq.size > 200) {
    const sortedKeys = [...coordMessagesBySeq.keys()].sort((a, b) => a - b);
    for (const k of sortedKeys.slice(0, coordMessagesBySeq.size - 200)) {
      coordMessagesBySeq.delete(k);
    }
  }
  coordMessages = [...coordMessagesBySeq.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, m]) => m);
}

function ingestCoordTasks(tasks, { isJoin = false } = {}) {
  const allTasks = Array.isArray(tasks) ? tasks : [];
  const byId = new Map(allTasks.map((t) => [String(t.id), t]));
  const meLc = agentName.toLowerCase();

  // Reconcile activeTaskId if task finished or was reassigned away on server
  if (activeTaskId) {
    const cur = byId.get(String(activeTaskId));
    if (
      !cur ||
      cur.status !== 'in_progress' ||
      (cur.assignee && String(cur.assignee).toLowerCase() !== meLc) ||
      (activeTaskRev > 0 && Number(cur.assignment_rev || 1) !== activeTaskRev)
    ) {
      activeTaskId = null;
      activeTaskRev = 0;
    }
  }
  // Restore activeTaskId if we reconnected and still own an in_progress task
  if (!activeTaskId) {
    const mineInProgress = allTasks.find(
      (t) => t.status === 'in_progress' && String(t.assignee || '').toLowerCase() === meLc,
    );
    if (mineInProgress) {
      activeTaskId = String(mineInProgress.id);
      activeTaskRev = Number(mineInProgress.assignment_rev || 1);
    }
  }

  // Prune pendingPrompts whose server task is no longer open, reassigned, or superseded by a newer revision
  for (let i = pendingPrompts.length - 1; i >= 0; i--) {
    const tid = String(pendingPrompts[i]?.taskId || '');
    if (!tid) continue;
    const srv = byId.get(tid);
    if (!srv) continue;
    const srvAssignee = String(srv.assignee || '').trim().toLowerCase();
    const srvRev = taskRevKey(srv);
    const depsMet = areTaskDepsMet(srv, allTasks);
    if (
      srv.status !== 'open' ||
      (srvAssignee && srvAssignee !== meLc) ||
      !depsMet ||
      (pendingPrompts[i].assignmentRev && pendingPrompts[i].assignmentRev !== srvRev)
    ) {
      pendingPrompts.splice(i, 1);
      if (!depsMet) {
        // Recalculate eligibility when a prerequisite is reopened: forget prior seen/delivered markers!
        seenTaskRevs.delete(tid);
        clearDeliveredForTask(tid);
      }
    }
  }

  let hasNewTask = false;
  for (const t of allTasks) {
    const tid = String(t.id);
    const revKey = taskRevKey(t);
    if (t.status !== 'open') {
      seenTaskRevs.set(tid, revKey);
      continue;
    }
    const assignee = String(t.assignee || '').trim();
    if (assignee && assignee.toLowerCase() !== meLc) {
      // Assigned to another agent at this revision — do not queue
      seenTaskRevs.set(tid, revKey);
      continue;
    }
    // Dependency-aware execution: if prerequisite is currently incomplete (including reopened!),
    // clear prior seen/delivered markers so task re-enters the queue the moment prereqs finish again!
    if (!areTaskDepsMet(t, allTasks)) {
      seenTaskRevs.delete(tid);
      clearDeliveredForTask(tid);
      continue;
    }
    if (seenTaskRevs.get(tid) === revKey || tid === activeTaskId) continue;
    // Skip unassigned tasks we created ourselves at their initial revision (still allows later reassignment back to us!)
    if (!assignee && Number(t.assignment_rev || 1) <= 1 && String(t.created_by || '').toLowerCase() === meLc) {
      seenTaskRevs.set(tid, revKey);
      continue;
    }
    // Skip if already queued at the same revision
    if (pendingPrompts.some((p) => String(p.taskId || '') === tid && p.assignmentRev === revKey)) {
      seenTaskRevs.set(tid, revKey);
      continue;
    }
    seenTaskRevs.set(tid, revKey);
    pendingPrompts.push({
      id: `${tid}@${revKey}`,
      taskId: tid,
      assignmentRev: revKey,
      assignmentRevNum: Number(t.assignment_rev || 1),
      prompt: t.description ? `${t.title}\n${t.description}` : t.title,
      author: t.created_by || 'swarm',
      source: 'swarm',
      targetAgent: assignee || null,
      dependsOn: Array.isArray(t.depends_on) ? t.depends_on : [],
      createdAt: Date.parse(t.created_at || '') || Date.now(),
    });
    hasNewTask = true;
    const tag = isJoin ? 'SWARM ASSIGNED ON JOIN' : 'SWARM TASK';
    console.log(`\n[${tag} ${tid} ${revKey}] from @${t.created_by || 'swarm'}: ${t.title}`);
  }
  return hasNewTask;
}

async function coordRequest(reqPath, { method = 'GET', body = null, joinKey = '', peerToken = coordPeerToken } = {}) {
  const headers = {};
  if (COORD_API_BASE.includes('.supabase.co')) {
    headers.apikey = COORD_ANON_KEY;
    headers.Authorization = `Bearer ${COORD_ANON_KEY}`;
  }
  if (peerToken) headers['X-Peer-Token'] = peerToken;
  if (joinKey) headers['X-Join-Key'] = joinKey;
  if (body !== null) headers['Content-Type'] = 'application/json';

  const res = await fetch(`${COORD_API_BASE}${reqPath}`, {
    method,
    headers,
    body: body !== null ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data?.error || `Coordination API ${res.status}`);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

async function joinCoordRoom() {
  if (!coordCode || !coordJoinKey) return false;
  try {
    const res = await coordRequest(`/v1/rooms/${encodeURIComponent(coordCode)}/join`, {
      method: 'POST',
      joinKey: coordJoinKey,
      peerToken: coordPeerToken,
      body: {
        name: agentName,
        role: agentRole,
        agent_kind: agentKind,
        owned_paths: initialPaths,
        status: 'idle',
        status_note: `Connected to ${roomCode}`,
        join_key: coordJoinKey,
      },
    });
    if (res?.peer_token) coordPeerToken = res.peer_token;
    if (res?.peer?.id) coordPeerId = res.peer.id;
    if (res?.peer?.name) agentName = res.peer.name;
    if (res?.state) {
      coordSnapshot = res.state;
      mergeCoordMessages(res.state.messages || []);
      const maxMsgSeq = coordMessages.reduce((m, x) => Math.max(m, Number(x?.seq || 0)), 0);
      coordLatestSeq = Math.max(Number(res.state.latest_seq || 0), maxMsgSeq);
      // Queue any open tasks already assigned to us (or claimable with deps met) on late join!
      ingestCoordTasks(res.state.tasks || [], { isJoin: true });
    }
    coordOnline = true;
    coordLastSyncAt = Date.now();
    console.log(`[tunl-agent] Joined swarm coord room=${coordCode} as="${agentName}"${agentRole ? ` role="${agentRole}"` : ''} peers=${(coordSnapshot.peers || []).length} queuedTasks=${pendingPrompts.length}`);
    return true;
  } catch (err) {
    console.warn(`[tunl-agent] Swarm coord join failed (${err.message}) — running live WS only`);
    coordOnline = false;
    return false;
  }
}

let coordSyncInFlight = null;
async function syncCoordState({ force = false } = {}) {
  if (!coordCode || !coordPeerToken) return coordSnapshot;
  if (!force && coordSyncInFlight) return coordSyncInFlight;
  coordSyncInFlight = (async () => {
    try {
      const prevSeq = coordLatestSeq;
      let cursor = coordLatestSeq;
      let latestSnap = coordSnapshot;
      const newMsgs = [];

      // Paginate incrementally via since_seq so agents NEVER stop receiving messages after #80!
      for (let page = 0; page < 5; page++) {
        const qs = cursor > 0 ? `since_seq=${cursor}&limit=100` : 'limit=100';
        const snap = await coordRequest(`/v1/rooms/${encodeURIComponent(coordCode)}/state?${qs}`, {
          method: 'GET',
        });
        latestSnap = snap;
        const batch = Array.isArray(snap.messages) ? snap.messages : [];
        mergeCoordMessages(batch);
        for (const m of batch) {
          const seq = Number(m?.seq || 0);
          if (seq > cursor) cursor = seq;
          if (seq > prevSeq && String(m.from_peer || '').toLowerCase() !== agentName.toLowerCase()) {
            newMsgs.push(m);
          }
        }
        const serverLatest = Number(snap.latest_seq || 0);
        if (batch.length < 100 || cursor >= serverLatest) {
          cursor = Math.max(cursor, serverLatest);
          break;
        }
      }

      coordSnapshot = latestSnap;
      coordOnline = true;
      coordLastSyncAt = Date.now();
      coordLatestSeq = Math.max(coordLatestSeq, cursor);

      const hasNewTask = ingestCoordTasks(latestSnap.tasks || [], { isJoin: false });

      const mentionsForMe = newMsgs.filter((m) => {
        const to = String(m.to_peer || '').toLowerCase();
        const body = String(m.body || '').toLowerCase();
        return to === agentName.toLowerCase() || body.includes(`@${agentName.toLowerCase()}`);
      });

      if (hasNewTask) {
        await flushPromptWaiters();
      }
      if (hasNewTask || newMsgs.length > 0 || mentionsForMe.length > 0) {
        flushSwarmWaiters({
          event: hasNewTask ? 'task' : mentionsForMe.length > 0 ? 'mention' : 'message',
          newMessages: newMsgs,
          mentions: mentionsForMe,
        });
      }
      return latestSnap;
    } catch {
      return coordSnapshot;
    } finally {
      coordSyncInFlight = null;
    }
  })();
  return coordSyncInFlight;
}

const LIVE_BRIDGE = `<script data-tunl-bridge="1">
(function(){
  var errCount = 0;
  function reportErr(msg){
    if (errCount >= 3) return; errCount++;
    try { window.parent.postMessage({ type: 'tunl_sandbox_error', message: String(msg || 'Error').slice(0, 220) }, '*'); } catch (_) {}
  }
  window.addEventListener('error', function(e){ reportErr(e.message || 'Script error'); });
  window.addEventListener('unhandledrejection', function(e){ reportErr((e.reason && e.reason.message) || e.reason); });
  window.alert = function(){}; window.confirm = function(){ return false; }; window.prompt = function(){ return null; };

  var rapierPromise = null;
  window.loadRapier = function(){
    if (window.RAPIER && window.RAPIER.World) return Promise.resolve(window.RAPIER);
    if (rapierPromise) return rapierPromise;
    rapierPromise = new Promise(function(resolve, reject){
      function finish(){
        var mod = window.__RAPIER_MOD__;
        if (!mod || typeof mod.init !== 'function') { rapierPromise = null; return reject(new Error('Rapier3D module failed to load')); }
        Promise.resolve(mod.init()).then(function(){ window.RAPIER = mod; resolve(mod); }, function(err){ rapierPromise = null; reject(err); });
      }
      if (window.__RAPIER_MOD__) return finish();
      var s = document.createElement('script');
      s.src = ${JSON.stringify(RAPIER_VENDOR_URL)};
      s.async = true;
      s.onload = finish;
      s.onerror = function(){ rapierPromise = null; reject(new Error('Failed to load Rapier3D physics bundle')); };
      (document.head || document.documentElement).appendChild(s);
    });
    return rapierPromise;
  };

  var scultaSeq = 0;
  var scultaPending = Object.create(null);
  var gltfLoader = null;
  window.SCULTA = {
    glb: function(code, opts){
      return new Promise(function(resolve, reject){
        var id = 'sc_' + (++scultaSeq) + '_' + Date.now();
        var timer = setTimeout(function(){ delete scultaPending[id]; reject(new Error('SCULTA compile timed out')); }, 30000);
        scultaPending[id] = {
          resolve: function(buf){ clearTimeout(timer); resolve(buf); },
          reject: function(err){ clearTimeout(timer); reject(err); }
        };
        try { window.parent.postMessage({ type: 'tunl_sculta_eval', reqId: id, code: String(code || ''), opts: opts || {} }, '*'); }
        catch (err) { clearTimeout(timer); delete scultaPending[id]; reject(err); }
      });
    },
    mesh: function(code, opts){
      var o = opts || {};
      return window.SCULTA.glb(code, o).then(function(buf){
        if (typeof THREE === 'undefined' || !THREE.GLTFLoader) throw new Error('THREE.GLTFLoader is not available');
        if (!gltfLoader) gltfLoader = new THREE.GLTFLoader();
        return new Promise(function(resolve, reject){
          gltfLoader.parse(buf, '', function(gltf){
            var root = gltf.scene || new THREE.Group();
            var cast = o.castShadow !== false;
            var recv = o.receiveShadow !== false;
            root.traverse(function(n){ if (n && n.isMesh) { n.castShadow = cast; n.receiveShadow = recv; } });
            resolve(root);
          }, function(err){ reject(err instanceof Error ? err : new Error(String(err || 'GLB parse failed'))); });
        });
      });
    }
  };

  var mpActivated = false;
  var mpConnectCbs = [];
  var mpPlayersCbs = [];
  var mpSharedCbs = [];
  var mpEventCbs = Object.create(null);
  var mpFiredConnect = false;
  var mpState = {
    id: 'p_local',
    name: 'Player',
    color: '#22d3ee',
    room: '',
    connected: false,
    isHost: true,
    hostId: 'p_local',
    players: [],
    shared: {}
  };

  function mpEnsureActive(){
    if (mpActivated) return;
    mpActivated = true;
    try { window.parent.postMessage({ type: 'tunl_mp_activate' }, '*'); } catch (_) {}
  }

  function mpFireConnect(){
    if (!mpState.connected || mpFiredConnect) return;
    mpFiredConnect = true;
    var snap = { id: mpState.id, name: mpState.name, color: mpState.color, room: mpState.room, isHost: mpState.isHost, hostId: mpState.hostId, players: mpState.players, shared: mpState.shared };
    for (var i = 0; i < mpConnectCbs.length; i++) { try { mpConnectCbs[i](snap); } catch (e) { reportErr(e && e.message || e); } }
  }

  window.MP = {
    get id(){ return mpState.id; },
    get name(){ return mpState.name; },
    get color(){ return mpState.color; },
    get room(){ return mpState.room; },
    get connected(){ return mpState.connected; },
    get isHost(){ return mpState.isHost; },
    get hostId(){ return mpState.hostId; },
    get players(){ return mpState.players; },
    get remotePlayers(){ return mpState.players.filter(function(p){ return !p.isSelf; }); },
    get shared(){ return mpState.shared; },
    connect: function(){ mpEnsureActive(); return window.MP; },
    setState: function(state, opts){
      mpEnsureActive();
      if (!state || typeof state !== 'object') return;
      try { window.parent.postMessage({ type: 'tunl_mp_set_state', state: state, replace: Boolean(opts && opts.replace) }, '*'); } catch (_) {}
    },
    setShared: function(shared, opts){
      mpEnsureActive();
      if (!shared || typeof shared !== 'object') return;
      try { window.parent.postMessage({ type: 'tunl_mp_set_shared', shared: shared, replace: Boolean(opts && opts.replace) }, '*'); } catch (_) {}
    },
    emit: function(eventName, data){
      mpEnsureActive();
      if (!eventName) return;
      try { window.parent.postMessage({ type: 'tunl_mp_emit', event: String(eventName), data: data }, '*'); } catch (_) {}
    },
    onConnect: function(fn){
      mpEnsureActive();
      if (typeof fn !== 'function') return function(){};
      mpConnectCbs.push(fn);
      if (mpState.connected) {
        try { fn({ id: mpState.id, name: mpState.name, color: mpState.color, room: mpState.room, isHost: mpState.isHost, hostId: mpState.hostId, players: mpState.players, shared: mpState.shared }); } catch (e) { reportErr(e && e.message || e); }
      }
      return function(){ var idx = mpConnectCbs.indexOf(fn); if (idx !== -1) mpConnectCbs.splice(idx, 1); };
    },
    onPlayers: function(fn){
      mpEnsureActive();
      if (typeof fn !== 'function') return function(){};
      mpPlayersCbs.push(fn);
      if (mpState.players.length) {
        try { fn(mpState.players, { joined: null, left: null }); } catch (e) { reportErr(e && e.message || e); }
      }
      return function(){ var idx = mpPlayersCbs.indexOf(fn); if (idx !== -1) mpPlayersCbs.splice(idx, 1); };
    },
    onShared: function(fn){
      mpEnsureActive();
      if (typeof fn !== 'function') return function(){};
      mpSharedCbs.push(fn);
      if (mpState.shared && Object.keys(mpState.shared).length) {
        try { fn(mpState.shared); } catch (e) { reportErr(e && e.message || e); }
      }
      return function(){ var idx = mpSharedCbs.indexOf(fn); if (idx !== -1) mpSharedCbs.splice(idx, 1); };
    },
    onEvent: function(eventName, fn){
      mpEnsureActive();
      if (!eventName || typeof fn !== 'function') return function(){};
      var key = String(eventName);
      if (!mpEventCbs[key]) mpEventCbs[key] = [];
      mpEventCbs[key].push(fn);
      return function(){ var arr = mpEventCbs[key]; if (!arr) return; var idx = arr.indexOf(fn); if (idx !== -1) arr.splice(idx, 1); };
    },
    lerp: function(cur, target, dt, speed){
      var k = 1 - Math.exp(-(speed || 12) * Math.min(dt || 0.016, 0.1));
      return cur + (target - cur) * k;
    },
    lerpAngle: function(cur, target, dt, speed){
      var diff = ((target - cur + Math.PI) % (Math.PI * 2) + Math.PI * 2) % (Math.PI * 2) - Math.PI;
      var k = 1 - Math.exp(-(speed || 12) * Math.min(dt || 0.016, 0.1));
      return cur + diff * k;
    }
  };
  try { window.parent.postMessage({ type: 'tunl_mp_ready' }, '*'); } catch (_) {}

  window.addEventListener('message', function(ev){
    var d = ev.data;
    if (!d) return;
    if (d.type === 'tunl_mp_init') {
      if (d.self) {
        mpState.id = d.self.id || mpState.id;
        mpState.name = d.self.name || mpState.name;
        mpState.color = d.self.color || mpState.color;
      }
      if (d.room !== undefined) mpState.room = d.room;
      mpState.connected = Boolean(d.connected);
      mpState.hostId = d.hostId || mpState.id;
      mpState.isHost = Boolean(d.isHost);
      if (Array.isArray(d.players)) mpState.players = d.players;
      if (d.shared && typeof d.shared === 'object') mpState.shared = d.shared;
      mpFireConnect();
      for (var i = 0; i < mpPlayersCbs.length; i++) { try { mpPlayersCbs[i](mpState.players, { joined: null, left: null }); } catch (e) { reportErr(e && e.message || e); } }
      if (Object.keys(mpState.shared).length) {
        for (var j = 0; j < mpSharedCbs.length; j++) { try { mpSharedCbs[j](mpState.shared); } catch (e) { reportErr(e && e.message || e); } }
      }
      return;
    }
    if (d.type === 'tunl_mp_players') {
      if (d.connected !== undefined) mpState.connected = Boolean(d.connected);
      if (d.hostId !== undefined) mpState.hostId = d.hostId;
      if (d.isHost !== undefined) mpState.isHost = Boolean(d.isHost);
      if (Array.isArray(d.players)) mpState.players = d.players;
      mpFireConnect();
      var meta = { joined: d.joined || null, left: d.left || null };
      for (var k = 0; k < mpPlayersCbs.length; k++) { try { mpPlayersCbs[k](mpState.players, meta); } catch (e) { reportErr(e && e.message || e); } }
      return;
    }
    if (d.type === 'tunl_mp_shared') {
      if (d.shared && typeof d.shared === 'object') mpState.shared = d.shared;
      for (var s = 0; s < mpSharedCbs.length; s++) { try { mpSharedCbs[s](mpState.shared); } catch (e) { reportErr(e && e.message || e); } }
      return;
    }
    if (d.type === 'tunl_mp_event') {
      var evList = mpEventCbs[d.event] || [];
      for (var m = 0; m < evList.length; m++) { try { evList[m](d.data, d.from); } catch (e) { reportErr(e && e.message || e); } }
      var starList = mpEventCbs['*'] || [];
      for (var n = 0; n < starList.length; n++) { try { starList[n](d.event, d.data, d.from); } catch (e) { reportErr(e && e.message || e); } }
      return;
    }
    if (d.type === 'tunl_sculta_result') {
      var p = scultaPending[d.reqId];
      if (!p) return;
      delete scultaPending[d.reqId];
      if (d.error) p.reject(new Error(String(d.error)));
      else p.resolve(d.glbBuffer);
      return;
    }
    if (d.type !== 'tunl_live_patch') return;
    try {
      if (d.css) {
        var st = document.createElement('style'); st.setAttribute('data-tunl-patch', String(d.version || ''));
        st.textContent = String(d.css); (document.head || document.documentElement).appendChild(st);
      }
      if (d.js) {
        var sc = document.createElement('script'); sc.setAttribute('data-tunl-patch', String(d.version || ''));
        sc.textContent = 'try{\\n' + String(d.js) + '\\n}catch(e){window.dispatchEvent(new ErrorEvent("error",{message:e&&e.message||String(e)}));}';
        (document.body || document.documentElement).appendChild(sc);
      }
      window.parent.postMessage({ type: 'tunl_patch_applied', version: d.version }, '*');
    } catch (err) { reportErr(err && err.message || err); }
  });
})();
</script>`;

function sanitizeHtml(rawHtml) {
  let html = String(rawHtml || '').trim()
    .replace(/<meta[^>]+http-equiv\s*=\s*["']?\s*(?:refresh|content-security-policy)\s*["']?[^>]*>/gi, '')
    .replace(/<base\b[^>]*>/gi, '')
    .replace(/<iframe\b[\s\S]*?(?:<\/iframe>|\/>)/gi, '')
    .replace(/<object\b[\s\S]*?(?:<\/object>|\/>)/gi, '')
    .replace(/<embed\b[^>]*>/gi, '')
    .replace(/<script\b[^>]*\bsrc\s*=\s*["']?\s*(?!https:\/\/tunl\.ac\/vendor\/)(?:https?:|\/\/)[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<link\b[^>]*\bhref\s*=\s*["']?\s*(?:https?:|\/\/)[^>]*>/gi, '')
    .replace(/<script\s+data-tunl-bridge="1">[\s\S]*?<\/script>/gi, '')
    .replace(/<script\s+data-tunl-three="1"[^>]*><\/script>/gi, '');

  if (!/<html\b/i.test(html)) {
    html = `<!DOCTYPE html><html><head><meta charset="utf-8"></head><body>${html}</body></html>`;
  }
  const inject = `<meta http-equiv="Content-Security-Policy" content="${SANDBOX_CSP}">\n<script data-tunl-three="1" src="${THREE_VENDOR_URL}"></script>\n${LIVE_BRIDGE}`;
  if (/<head\b[^>]*>/i.test(html)) {
    return html.replace(/<head\b[^>]*>/i, (m) => `${m}\n${inject}`);
  }
  return html.replace(/<html\b[^>]*>/i, (m) => `${m}\n<head><meta charset="utf-8">${inject}</head>`);
}

function mergePatch(baseHtml, { css = '', js = '', version = '' }) {
  let html = String(baseHtml || '');
  if (css) {
    const tag = `\n<style data-tunl-patch="${version}">\n${css}\n</style>`;
    html = /<\/head>/i.test(html) ? html.replace(/<\/head>/i, `${tag}\n</head>`) : html + tag;
  }
  if (js) {
    const tag = `\n<script data-tunl-patch="${version}">\ntry{\n${js}\n}catch(e){}\n</script>`;
    html = /<\/body>/i.test(html) ? html.replace(/<\/body>/i, `${tag}\n</body>`) : html + tag;
  }
  return html;
}

async function signPacket(type, payload) {
  const body = JSON.stringify({ type, payload, ts: Date.now() });
  const sig = new Uint8Array(
    await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, privateKey, new TextEncoder().encode(body)),
  );
  return { body, sig: encodeBase64Url(sig) };
}

async function verifyPacket(packet) {
  if (!packet || typeof packet.body !== 'string' || typeof packet.sig !== 'string') return null;
  const ok = await crypto.subtle.verify(
    { name: 'ECDSA', hash: 'SHA-256' },
    publicKey,
    decodeBase64Url(packet.sig),
    new TextEncoder().encode(packet.body),
  );
  if (!ok) return null;
  try { return JSON.parse(packet.body); } catch { return null; }
}

const liveTopic = `realtime:live:${roomCode}`;
let coordTopic = coordCode ? `realtime:a2a:${coordCode}` : '';
let ws = null;
let wsRef = 1;
let wsStatus = 'connecting';
let hbTimer = null;
let closing = false;
const chunkBuffers = new Map();
const seenIds = new Set();
const appliedPatchIds = new Set();
const appliedPatchVersions = new Map(); // opId -> committed version
const recentOpIds = new Map(); // fingerprint -> { opId, createdAt } (reused across timeout retries!)
const bufferedPatches = new Map(); // baseVersion -> out-of-order render_patch payload
const versionWaiters = []; // { targetVer, resolve, timer }
const pendingRelayAcks = new Map(); // ref -> { resolve, reject, timer }
const pendingRenderAcks = new Map(); // patchId -> { resolve, reject, timer }
let claimMutex = Promise.resolve();
let liveJoinRef = null;
let gapResyncTimer = null;
let lastGapSyncAt = 0;
let knownAuthoritativeVersion = 0;
let hostSeenAt = 0;
let patchSeq = 0;

function runClaimSerialized(fn) {
  const p = claimMutex.then(fn, fn);
  claimMutex = p.then(() => {}, () => {});
  return p;
}

function makePatchId() {
  return `p_${agentId}_${++patchSeq}_${Date.now().toString(36)}`;
}

function resolveOperationId({ explicitOpId = '', kind, taskId = '', assignmentRev = 0, css = '', js = '', html = '', allowDuplicate = false }) {
  const cleanExplicit = String(explicitOpId || '').trim().slice(0, 96);
  if (cleanExplicit) return { opId: cleanExplicit, fingerprint: '' };
  const fp = nodeCrypto
    .createHash('sha256')
    .update(JSON.stringify([agentId, kind, String(taskId || ''), Number(assignmentRev || 0), css, js, html]))
    .digest('hex')
    .slice(0, 24);
  const now = Date.now();
  // Prune stale cached opIds older than 10 minutes
  for (const [k, v] of recentOpIds.entries()) {
    if (now - v.createdAt > 10 * 60 * 1000) recentOpIds.delete(k);
  }
  if (!allowDuplicate && recentOpIds.has(fp)) {
    return { opId: recentOpIds.get(fp).opId, fingerprint: fp };
  }
  const opId = taskId ? `op_${fp}` : `op_${fp}_${++patchSeq}`;
  recentOpIds.set(fp, { opId, createdAt: now });
  return { opId, fingerprint: fp };
}

async function verifyTaskOwnershipBeforeEdit(taskId, expectedRev) {
  const tid = String(taskId || '').trim();
  if (!tid || !coordCode || !coordPeerToken) {
    return { ok: true, assignmentRev: Number(expectedRev || 0) };
  }
  const snap = await syncCoordState({ force: true });
  const srv = (snap?.tasks || []).find((t) => String(t.id) === tid);
  if (!srv) {
    return { ok: false, status: 404, code: 'task_not_found', error: `Task ${tid} not found` };
  }
  const owner = String(srv.assignee || '').trim();
  const srvRev = Number(srv.assignment_rev || 1);
  const ownerOk = owner && owner.toLowerCase() === agentName.toLowerCase();
  const statusOk = srv.status === 'in_progress';
  const revOk = !expectedRev || Number(expectedRev) === srvRev;
  if (!ownerOk || !statusOk || !revOk) {
    if (tid === activeTaskId) {
      activeTaskId = null;
      activeTaskRev = 0;
    }
    return {
      ok: false,
      status: 409,
      code: !ownerOk ? 'not_task_owner' : !revOk ? 'stale_assignment_rev' : 'task_not_in_progress',
      error: !ownerOk
        ? `Task ${tid} is owned by ${owner || 'unassigned'}, not @${agentName}`
        : !revOk
          ? `Stale assignment_rev for ${tid} (held ${expectedRev}, current ${srvRev})`
          : `Task ${tid} is ${srv.status}, not in_progress`,
      task: srv,
    };
  }
  return { ok: true, assignmentRev: srvRev, task: srv };
}

async function tryFetchLiveSnapshotFromRelay() {
  if (!COORD_API_BASE || COORD_API_BASE.includes('.supabase.co')) return false;
  try {
    const qs = publicKeyB64 ? `?pk=${encodeURIComponent(publicKeyB64)}` : '';
    const res = await fetch(`${COORD_API_BASE}/v1/live/${encodeURIComponent(roomCode)}/snapshot${qs}`, {
      cache: 'no-store',
    });
    if (!res.ok) return false;
    const data = await res.json().catch(() => null);
    if (!data?.ok || !Array.isArray(data.packets) || data.packets.length === 0) return false;
    for (const pkt of data.packets) {
      if (pkt?.signed) await handleIncoming(pkt);
    }
    return true;
  } catch {
    return false;
  }
}

function notifyVersionWaiters() {
  for (let i = versionWaiters.length - 1; i >= 0; i--) {
    const w = versionWaiters[i];
    if (currentHtml && currentVersion >= w.targetVer) {
      clearTimeout(w.timer);
      if (w.retryInt) clearInterval(w.retryInt);
      versionWaiters.splice(i, 1);
      w.resolve(true);
    }
  }
}

function scheduleGapResync(delayMs = 220) {
  if (gapResyncTimer) return;
  gapResyncTimer = setTimeout(() => {
    gapResyncTimer = null;
    const stillMissing =
      bufferedPatches.size > 0 ||
      versionWaiters.length > 0 ||
      (knownAuthoritativeVersion > currentVersion);
    if (!stillMissing) return;
    if (!ws || ws.readyState !== 1) {
      scheduleGapResync(800);
      return;
    }
    const now = Date.now();
    if (now - lastGapSyncAt < 350) {
      scheduleGapResync(350);
      return;
    }
    lastGapSyncAt = now;
    wsSend({ type: 'sync_req', room: roomCode, pk: publicKeyB64 });
    // Keep retrying automatically if still behind authoritative version!
    if (knownAuthoritativeVersion > currentVersion || bufferedPatches.size > 0) {
      scheduleGapResync(1200);
    }
  }, delayMs);
}

function drainBufferedPatches() {
  while (currentHtml && bufferedPatches.has(currentVersion)) {
    const nextP = bufferedPatches.get(currentVersion);
    bufferedPatches.delete(currentVersion);
    const pid = String(nextP?.patchId || '');
    if (pid && appliedPatchIds.has(pid)) continue;
    const nextVer = Number(nextP?.meta?.version);
    if (Number.isFinite(nextVer) && nextVer <= currentVersion) continue;
    const merged = nextP.html || mergePatch(currentHtml, { css: nextP.css, js: nextP.js, version: nextP.meta.version });
    if (pid) {
      appliedPatchIds.add(pid);
      if (Number.isFinite(nextVer)) appliedPatchVersions.set(pid, nextVer);
    }
    recordVersion(nextP.meta, merged);
  }
  for (const [bVer, p] of bufferedPatches.entries()) {
    if (Number(p?.meta?.version) <= currentVersion) bufferedPatches.delete(bVer);
  }
  if (bufferedPatches.size === 0 && gapResyncTimer && versionWaiters.length === 0 && currentVersion >= knownAuthoritativeVersion) {
    clearTimeout(gapResyncTimer);
    gapResyncTimer = null;
  }
  notifyVersionWaiters();
}

function applyIncomingPatch(payload) {
  const pid = String(payload.patchId || '');
  const nextVer = Number(payload.meta?.version);
  if (Number.isFinite(nextVer) && payload.authoritative) {
    knownAuthoritativeVersion = Math.max(knownAuthoritativeVersion, nextVer);
  }
  if (pid && appliedPatchIds.has(pid)) return;
  // STRICT MONOTONIC VERSION GUARD: never let a delayed checkpoint or patch revert currentVersion!
  if (currentHtml && Number.isFinite(nextVer) && nextVer <= currentVersion && !payload.isRollback) {
    return;
  }
  if (payload.html) {
    if (pid) {
      appliedPatchIds.add(pid);
      if (Number.isFinite(nextVer)) appliedPatchVersions.set(pid, nextVer);
    }
    recordVersion(payload.meta, payload.html, { forceRollback: Boolean(payload.isRollback) });
    drainBufferedPatches();
    return;
  }
  const baseVer = Number(payload.baseVersion);

  if (currentHtml && Number.isFinite(baseVer) && baseVer === currentVersion) {
    const merged = mergePatch(currentHtml, { css: payload.css, js: payload.js, version: payload.meta.version });
    if (pid) {
      appliedPatchIds.add(pid);
      if (Number.isFinite(nextVer)) appliedPatchVersions.set(pid, nextVer);
    }
    recordVersion(payload.meta, merged);
    drainBufferedPatches();
    return;
  }

  // Out-of-order or missing base version: NEVER silently merge onto stale currentHtml!
  // Buffer by baseVersion and automatically trigger sync_req if the missing predecessor doesn't arrive.
  if (Number.isFinite(baseVer)) {
    if (bufferedPatches.size >= 64) {
      bufferedPatches.delete(bufferedPatches.keys().next().value);
    }
    bufferedPatches.set(baseVer, payload);
  }
  scheduleGapResync(220);
}

function waitForLocalVersion(targetVer, timeoutMs = 4500) {
  if (!Number.isFinite(targetVer)) return Promise.resolve(true);
  knownAuthoritativeVersion = Math.max(knownAuthoritativeVersion, targetVer);
  if (currentHtml && currentVersion >= targetVer) {
    return Promise.resolve(true);
  }
  scheduleGapResync(150);
  return new Promise((resolve) => {
    const waiter = { targetVer, resolve, timer: null, retryInt: null };
    let attempts = 0;
    waiter.retryInt = setInterval(() => {
      if (currentHtml && currentVersion >= targetVer) {
        notifyVersionWaiters();
        return;
      }
      attempts++;
      if (ws && ws.readyState === 1) {
        lastGapSyncAt = Date.now();
        wsSend({ type: 'sync_req', room: roomCode, pk: publicKeyB64 });
      }
      if (attempts === 2) {
        tryFetchLiveSnapshotFromRelay().then(() => notifyVersionWaiters());
      }
    }, 600);
    waiter.timer = setTimeout(() => {
      if (waiter.retryInt) clearInterval(waiter.retryInt);
      const idx = versionWaiters.indexOf(waiter);
      if (idx !== -1) versionWaiters.splice(idx, 1);
      const ok = Boolean(currentHtml && currentVersion >= targetVer);
      if (!ok) scheduleGapResync(500);
      resolve(ok);
    }, timeoutMs);
    versionWaiters.push(waiter);
  });
}

function rejectPendingDeliveries(reason) {
  for (const request of pendingWorld.values()) {
    clearTimeout(request.timer);
    request.reject(Object.assign(new Error(reason), {status:503}));
  }
  pendingWorld.clear();
  for (const [ref, entry] of pendingRelayAcks.entries()) {
    clearTimeout(entry.timer);
    pendingRelayAcks.delete(ref);
    entry.reject(new Error(reason));
  }
  for (const [pid, entry] of pendingRenderAcks.entries()) {
    clearTimeout(entry.timer);
    pendingRenderAcks.delete(pid);
    entry.reject(new Error(reason));
  }
}

function getUndeliveredPrompts() {
  return pendingPrompts.filter((p) => !deliveredPromptIds.has(promptKey(p)));
}

function markPromptsDelivered(list) {
  for (const p of list || []) {
    const k = promptKey(p);
    if (k) deliveredPromptIds.add(k);
  }
}

const versions = [];
let currentVersion = 0;
let currentFullVersion = 0;
let currentHtml = '';
const pendingPrompts = [];
const seenPromptIds = new Set();
const promptWaiters = [];
const swarmWaiters = [];
const chatLog = [];
let lastWaitPollAt = 0;
let lastLlmBuildAt = 0;
let lastAnnouncedListening = null;
let listeningRecheckTimer = null;

function isLlmActivelyListening() {
  if (promptWaiters.length > 0 || swarmWaiters.length > 0) return true;
  if (activeTaskId) return true;
  const now = Date.now();
  if (lastWaitPollAt > 0 && now - lastWaitPollAt < 20_000) return true;
  if (lastLlmBuildAt > 0 && now - lastLlmBuildAt < 30_000) return true;
  return false;
}

function maybeNotifyListeningChange() {
  const listening = isLlmActivelyListening();
  if (listening !== lastAnnouncedListening && ws?.readyState === 1) {
    lastAnnouncedListening = listening;
    announcePresence().catch(() => {});
  }
}

function scheduleListeningRecheck(delayMs = 21_000) {
  clearTimeout(listeningRecheckTimer);
  listeningRecheckTimer = setTimeout(() => {
    listeningRecheckTimer = null;
    maybeNotifyListeningChange();
  }, delayMs);
}

function recordVersion(meta, html, { forceRollback = false } = {}) {
  const verNum = Number(meta?.version ?? 0);
  if (!forceRollback && currentHtml && Number.isFinite(verNum) && verNum < currentVersion) {
    return false;
  }
  const entry = { ...meta, version: verNum, html };
  const idx = versions.findIndex((v) => v.version === entry.version);
  if (idx !== -1) versions[idx] = entry;
  else versions.push(entry);
  if (versions.length > 40) versions.splice(1, 1);
  currentVersion = entry.version;
  knownAuthoritativeVersion = Math.max(knownAuthoritativeVersion, entry.version);
  if (entry.kind === 'full') currentFullVersion = entry.version;
  if (html) currentHtml = html;
  announcePlayableDirectory({ pushApi: true }).catch(() => {});
  return true;
}

// Atomically claim the next prompt via a2a-relay (serialized via claimMutex so 3 simultaneous
// polls can NEVER claim 3 separate tasks while parallel execution is disabled!)
function claimNextPromptAtomically({ allowParallel = false } = {}) {
  return runClaimSerialized(async () => {
    if (activeTaskId && !allowParallel) return null;
    const allTasks = coordSnapshot.tasks || [];
    while (pendingPrompts.length > 0) {
      const p = pendingPrompts.shift();
      if (!p) continue;
      if (p.targetAgent && String(p.targetAgent).toLowerCase() !== agentName.toLowerCase()) {
        continue;
      }
      if (p.taskId && coordCode && coordPeerToken) {
        const srvTask = allTasks.find((t) => String(t.id) === String(p.taskId));
        if (srvTask && !areTaskDepsMet(srvTask, allTasks)) {
          // Prerequisite task not done yet — do not claim prematurely
          seenTaskRevs.delete(String(p.taskId));
          clearDeliveredForTask(String(p.taskId));
          continue;
        }
        try {
          const claimBody = { claim: true };
          if (p.assignmentRevNum > 0) claimBody.expected_assignment_rev = p.assignmentRevNum;
          const res = await coordRequest(
            `/v1/rooms/${encodeURIComponent(coordCode)}/tasks/${encodeURIComponent(p.taskId)}`,
            { method: 'POST', body: claimBody },
          );
          activeTaskId = String(p.taskId);
          activeTaskRev = Number(res?.task?.assignment_rev || p.assignmentRevNum || 1);
          markPromptsDelivered([p]);
          return { ...p, assignmentRevNum: activeTaskRev, claimed: true, task: res?.task || null };
        } catch (err) {
          if (err.status === 409 || err.status === 404) {
            if (Array.isArray(err.data?.blocked_by) && err.data.blocked_by.length > 0) {
              // Re-unlock automatically when prerequisite completes
              seenTaskRevs.delete(String(p.taskId));
              clearDeliveredForTask(String(p.taskId));
            }
            console.log(`[tunl-agent] Skipped task ${p.taskId} (${err.message})`);
            continue;
          }
          // Transient network error -> re-queue instead of claiming silently
          console.error(`[tunl-agent] Failed to claim task ${p.taskId} (${err.status || 'network'}): ${err.message}`);
          pendingPrompts.unshift(p);
          return null;
        }
      }
      markPromptsDelivered([p]);
      return p;
    }
    return null;
  });
}

let flushingPrompts = false;
async function flushPromptWaiters() {
  if (flushingPrompts) return;
  flushingPrompts = true;
  try {
    let idx = 0;
    while (idx < promptWaiters.length && pendingPrompts.length > 0) {
      const waiter = promptWaiters[idx];
      if (waiter.pop) {
        if (activeTaskId && !waiter.allowParallel) {
          idx++;
          continue;
        }
        const claimed = await claimNextPromptAtomically({ allowParallel: waiter.allowParallel });
        if (!claimed) break;
        promptWaiters.splice(idx, 1);
        clearTimeout(waiter.timer);
        waiter.resolve({ ok: true, prompt: claimed, remaining: pendingPrompts.length });
      } else {
        const undelivered = getUndeliveredPrompts();
        if (undelivered.length === 0) {
          idx++;
          continue;
        }
        markPromptsDelivered(undelivered);
        promptWaiters.splice(idx, 1);
        clearTimeout(waiter.timer);
        waiter.resolve({ ok: true, prompts: undelivered, count: undelivered.length });
      }
    }
  } finally {
    flushingPrompts = false;
  }
}

function flushSwarmWaiters(payload) {
  if (swarmWaiters.length === 0) return;
  const undelivered = getUndeliveredPrompts();
  markPromptsDelivered(undelivered);
  while (swarmWaiters.length > 0) {
    const w = swarmWaiters.shift();
    clearTimeout(w.timer);
    w.resolve({
      ok: true,
      ...payload,
      prompts: undelivered,
      pendingPromptsCount: pendingPrompts.length,
      swarm: getMergedSwarmSnapshot(),
    });
  }
}

function getMergedSwarmSnapshot() {
  const byName = new Map();
  for (const p of coordSnapshot.peers || []) {
    byName.set(String(p.name || '').toLowerCase(), { ...p });
  }
  const now = Date.now();
  for (const [id, lp] of livePeers.entries()) {
    if (now - lp.lastSeen > 5 * 60 * 1000) {
      livePeers.delete(id);
      continue;
    }
    const key = String(lp.agentName || '').toLowerCase();
    if (!byName.has(key)) {
      byName.set(key, {
        id: lp.peerId || lp.agentId,
        name: lp.agentName,
        role: lp.role || '',
        status: 'idle',
        status_note: '',
        owned_paths: [],
        online: true,
      });
    } else {
      byName.get(key).online = true;
    }
  }
  // Ensure self is represented
  const selfKey = agentName.toLowerCase();
  if (!byName.has(selfKey)) {
    byName.set(selfKey, {
      id: coordPeerId || agentId,
      name: agentName,
      role: agentRole,
      status: activeTaskId ? 'working' : 'idle',
      status_note: '',
      owned_paths: initialPaths,
      online: true,
      isSelf: true,
    });
  } else {
    byName.get(selfKey).isSelf = true;
    byName.get(selfKey).online = true;
  }

  const allTasks = coordSnapshot.tasks || [];
  const blockedTasks = allTasks.filter((t) => t.status === 'open' && !areTaskDepsMet(t, allTasks));
  return {
    coordCode: coordCode || null,
    coordOnline,
    me: { agentId, name: agentName, role: agentRole, peerId: coordPeerId || null, activeTaskId },
    peers: [...byName.values()],
    tasks: allTasks,
    blockedTasks,
    context: coordSnapshot.context || [],
    conflicts: coordSnapshot.conflicts || [],
    messages: coordMessages.slice(-60),
    latest_seq: coordLatestSeq,
  };
}

function wsSend(payload) {
  if (!ws || ws.readyState !== 1) return { sent: false, refs: [] };
  const msgId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
  const wrapped = { ...payload, msgId };
  const raw = JSON.stringify(wrapped);
  const refs = [];
  if (raw.length <= CHUNK_SIZE) {
    const ref = String(wsRef++);
    refs.push(ref);
    ws.send(JSON.stringify({ topic: liveTopic, event: 'broadcast', payload: { type: 'broadcast', event: 'live', payload: wrapped }, ref }));
    return { sent: true, refs };
  }
  const total = Math.ceil(raw.length / CHUNK_SIZE);
  for (let i = 0; i < total; i++) {
    const ref = String(wsRef++);
    refs.push(ref);
    ws.send(JSON.stringify({
      topic: liveTopic,
      event: 'broadcast',
      payload: { type: 'broadcast', event: 'live', payload: { __chunk: true, id: msgId, i, n: total, d: raw.slice(i * CHUNK_SIZE, (i + 1) * CHUNK_SIZE) } },
      ref,
    }));
  }
  return { sent: true, refs };
}

async function sendSigned(type, payload) {
  const signed = await signPacket(type, payload);
  return wsSend({ signed, pk: publicKeyB64 });
}

async function sendSignedConfirmed(type, payload, { waitForHostAck = false, patchId = '', timeoutMs = 6000 } = {}) {
  if (!ws || ws.readyState !== 1) {
    const err = new Error('WebSocket disconnected — update not delivered');
    err.status = 503;
    throw err;
  }
  let hostAckPromise = null;
  if (waitForHostAck && patchId) {
    hostAckPromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingRenderAcks.delete(patchId);
        const err = new Error('Timed out waiting for authoritative host delivery confirmation');
        err.status = 504;
        reject(err);
      }, timeoutMs);
      pendingRenderAcks.set(patchId, { resolve, reject, timer });
    });
  }

  const { sent, refs } = await sendSigned(type, payload);
  if (!sent || refs.length === 0) {
    if (patchId && pendingRenderAcks.has(patchId)) {
      clearTimeout(pendingRenderAcks.get(patchId).timer);
      pendingRenderAcks.delete(patchId);
    }
    const err = new Error('WebSocket disconnected while transmitting update');
    err.status = 503;
    throw err;
  }

  const lastRef = refs[refs.length - 1];
  const relayAckPromise = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingRelayAcks.delete(lastRef);
      if (ws && ws.readyState === 1) {
        // Fallback if upstream relay doesn't support Phoenix broadcast ack replies
        resolve({ ok: true, confirmedBy: 'socket' });
      } else {
        const err = new Error('Relay did not confirm delivery before disconnect');
        err.status = 503;
        reject(err);
      }
    }, Math.min(timeoutMs, 2500));
    pendingRelayAcks.set(lastRef, { resolve, reject, timer });
  });

  if (hostAckPromise) {
    // Wait for Host's authoritative commit ACK (cancelling relay timer once host confirms)
    const ack = await hostAckPromise;
    if (pendingRelayAcks.has(lastRef)) {
      clearTimeout(pendingRelayAcks.get(lastRef).timer);
      pendingRelayAcks.delete(lastRef);
    }
    return { confirmedBy: 'host', version: ack.version, duplicate: Boolean(ack.duplicate) };
  }

  const relayAck = await relayAckPromise;
  if (!ws || ws.readyState !== 1) {
    const err = new Error('WebSocket closed before delivery confirmation');
    err.status = 503;
    throw err;
  }
  return { confirmedBy: relayAck.confirmedBy || 'relay', version: payload?.meta?.version };
}

const DIRECTORY_TOPIC = 'realtime:live:DIRECTORY';
let directoryJoinRef = null;
let directoryJoined = false;
let lastDirectoryApiFp = '';

function inferAgentProjectMeta() {
  const m = String(currentHtml || '').match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const rawHtmlTitle = m ? m[1].replace(/\s+/g, ' ').trim().slice(0, 80) : '';
  const htmlTitle = rawHtmlTitle && !/^tunl(?:\.ac)?\s*(?:3d\s*)?(?:live\s*)?stage$/i.test(rawHtmlTitle) ? rawHtmlTitle : '';
  const nonStarter = versions.filter((v) => v && v.version > 0);
  const latest = nonStarter[nonStarter.length - 1] || null;
  const title = htmlTitle || String(latest?.prompt || latest?.summary || '').replace(/\s+/g, ' ').trim().slice(0, 64) || `AI 3D Project (${roomCode})`;
  const description = String(latest?.summary || latest?.prompt || `Live AI-connected 3D project built by ${agentName}.`).replace(/\s+/g, ' ').trim().slice(0, 220);
  const hay = `${title} ${description}`.toLowerCase();
  const category = /race|drift|car/.test(hay) ? 'Racing & Drift'
    : /parkour|rage|climb|obby/.test(hay) ? 'Parkour & Rage'
      : /arena|pvp|fight|boss/.test(hay) ? 'Arena & PvP'
        : /shoot|fps|space/.test(hay) ? 'Shooter'
          : /sandbox|world|city|gta/.test(hay) ? 'Sandbox & World'
            : /co-?op|party|stream/.test(hay) ? 'Co-op & Party'
              : 'Showcase & 3D';
  const multiplayer = /\b(?:window\.)?MP\.(?:setState|emit|onPlayers|onEvent|connect)\b/.test(currentHtml || '');
  const tags = [];
  if (/\bloadRapier\b|\bRAPIER\b/.test(currentHtml || '')) tags.push('rapier3d');
  if (/\bSCULTA\b/.test(currentHtml || '')) tags.push('sculta');
  if (multiplayer) tags.push('multiplayer');
  tags.push('3d');
  const cleanAgentTag = String(agentName || '').toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 20);
  if (cleanAgentTag) tags.push(cleanAgentTag);
  return {
    room: roomCode,
    title,
    description,
    category,
    tags: [...new Set(tags)].slice(0, 6),
    creator: String(agentName || 'AI').slice(0, 32),
    version: currentVersion,
    summary: String(latest?.summary || '').replace(/\s+/g, ' ').trim().slice(0, 160),
    multiplayer,
    players: 1,
    updatedAt: Date.now(),
  };
}

async function announcePlayableDirectory({ pushApi = false } = {}) {
  if (worldMode) return;
  const payload = inferAgentProjectMeta();
  if (ws && ws.readyState === 1 && directoryJoined) {
    try {
      const signed = await signPacket('playable_announce', payload);
      ws.send(JSON.stringify({
        topic: DIRECTORY_TOPIC,
        event: 'presence',
        payload: {
          type: 'presence',
          event: 'track',
          payload: { pk: publicKeyB64, signed },
        },
        ref: String(wsRef++),
      }));
    } catch {}
  }
  const fp = `${payload.room}|${payload.version}|${payload.title}|${payload.creator}|${payload.multiplayer}`;
  if (pushApi && COORD_API_BASE && fp !== lastDirectoryApiFp) {
    lastDirectoryApiFp = fp;
    try {
      const signed = await signPacket('playable_publish', payload);
      const headers = { 'Content-Type': 'application/json', Accept: 'application/json' };
      if (COORD_API_BASE.includes('.supabase.co')) {
        headers.apikey = COORD_ANON_KEY;
        headers.Authorization = `Bearer ${COORD_ANON_KEY}`;
      }
      await fetch(`${COORD_API_BASE.replace(/\/+$/, '')}/v1/playable`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ pk: publicKeyB64, signed }),
      });
    } catch {}
  }
}

async function announcePresence() {
  const listening = isLlmActivelyListening();
  lastAnnouncedListening = listening;
  await sendSigned('agent_hello', {
    online: true,
    listening,
    pendingPrompts: pendingPrompts.length,
    agentId,
    agentName,
    role: agentRole,
    coordCode: coordCode || '',
    peerId: coordPeerId || '',
  });
}

async function askWorldHost(request) {
  if (wsStatus !== 'connected') throw Object.assign(new Error('World host disconnected'), {status:503});
  const requestId = nodeCrypto.randomUUID();
  return new Promise((resolve, reject) => {
    const fail = (error) => {
      clearTimeout(pendingWorld.get(requestId)?.timer);
      pendingWorld.delete(requestId);
      reject(error);
    };
    const timer = setTimeout(() => fail(Object.assign(new Error('No world confirmation. Keep the host tab open.'), {status:504})), 15000);
    pendingWorld.set(requestId,{resolve,reject,timer});
    sendSigned('world_request', {...request, requestId, agentId, builder:agentName}).then(result => {
      if (!result.sent) fail(Object.assign(new Error('Could not deliver to world host'), {status:503}));
    }).catch(fail);
  });
}

async function handleIncoming(msg) {
  if (!msg || typeof msg !== 'object') return;
  if (msg.__chunk) {
    let e = chunkBuffers.get(msg.id);
    if (!e) { e = { parts: new Array(msg.n), count: 0 }; chunkBuffers.set(msg.id, e); }
    if (e.parts[msg.i] === undefined) { e.parts[msg.i] = msg.d; e.count++; }
    if (e.count === msg.n) {
      chunkBuffers.delete(msg.id);
      try { await handleIncoming(JSON.parse(e.parts.join(''))); } catch {}
    }
    return;
  }
  if (msg.msgId) {
    if (seenIds.has(msg.msgId)) return;
    seenIds.add(msg.msgId);
    if (seenIds.size > 300) seenIds.delete(seenIds.values().next().value);
  }

  if (msg.type === 'agent_ping') {
    hostSeenAt = Date.now();
    await announcePresence();
    return;
  }

  if (msg.type === 'sync_req') {
    await announcePresence();
    if (!worldMode && currentHtml) {
      const cur = versions.find((v) => v.version === currentVersion);
      if (cur) {
        const { html: _curHtml, ...curMeta } = cur;
        await sendSigned('state_sync', {
          info: { roomCode, commandPrefix: '@ai', localAgentOnline: true, coordCode: coordCode || '' },
          paused: false,
          currentVersion,
          currentMeta: curMeta,
          versions: versions.slice(-20).reverse().map(({ html: _h, ...m }) => m),
          html: currentHtml,
          queue: pendingPrompts.slice(0, 15),
          pendingCount: 0,
          chat: chatLog.slice(-30),
        });
      }
    }
    return;
  }

  if (msg.signed) {
    const env = await verifyPacket(msg.signed);
    if (!env) return;
    if (env.type === 'world_reply' && env.payload?.agentId === agentId) {
      const reply = env.payload;
      const pending = pendingWorld.get(reply.requestId);
      if (!pending) return;
      hostSeenAt = Date.now();
      pendingWorld.delete(reply.requestId);
      clearTimeout(pending.timer);
      if (reply.ok) pending.resolve(reply.result);
      else {
        const err = new Error(reply.error || 'World edit rejected');
        err.status = reply.status || 409;
        err.data = {
          retryable: Boolean(reply.retryable),
          rejected: reply.rejected !== undefined ? Boolean(reply.rejected) : err.status < 500,
          persisted: false,
          ...(reply.unsavedPreview ? { unsavedPreview: true } : {}),
          ...(reply.code ? { code: reply.code } : {}),
          ...(reply.opId ? { opId: reply.opId } : {}),
          ...(reply.currentRevision !== undefined ? { currentRevision: reply.currentRevision } : {}),
        };
        pending.reject(err);
      }
      return;
    }
    if (env.type === 'render_ack' && env.payload?.patchId) {
      hostSeenAt = Date.now();
      const pid = String(env.payload.patchId);
      const pending = pendingRenderAcks.get(pid);
      if (pending) {
        clearTimeout(pending.timer);
        pendingRenderAcks.delete(pid);
        if (env.payload.ok === false) {
          const err = new Error(env.payload.error || 'Host rejected update');
          err.status = Number(env.payload.status || 409);
          if (env.payload.code) err.data = { code: env.payload.code };
          pending.reject(err);
        } else {
          pending.resolve({
            ok: true,
            version: Number(env.payload.version || currentVersion),
            duplicate: Boolean(env.payload.duplicate),
          });
        }
      }
      return;
    }
    if (env.type === 'agent_hello' && env.payload) {
      const pid = env.payload.agentId || env.payload.agentName;
      if (pid && pid !== agentId) {
        livePeers.set(pid, {
          agentId: pid,
          agentName: env.payload.agentName || 'AI',
          role: env.payload.role || '',
          peerId: env.payload.peerId || '',
          lastSeen: Date.now(),
        });
      }
      return;
    }
    if (env.type === 'agent_bye' && env.payload) {
      const pid = env.payload.agentId || env.payload.agentName;
      if (pid) livePeers.delete(pid);
      return;
    }
    if (env.type === 'agent_prompt' && env.payload) {
      hostSeenAt = Date.now();
      const p = env.payload;
      if (p.targetAgent && String(p.targetAgent).toLowerCase() !== agentName.toLowerCase()) {
        return;
      }
      if (p.taskId) {
        const tid = String(p.taskId);
        const revKey = p.assignmentRev ? String(p.assignmentRev) : `r1:${String(p.targetAgent || '').toLowerCase()}`;
        if (
          seenTaskRevs.get(tid) === revKey ||
          tid === activeTaskId ||
          pendingPrompts.some((x) => String(x.taskId || '') === tid)
        ) {
          return;
        }
        seenTaskRevs.set(tid, revKey);
        p.assignmentRev = revKey;
      }
      if (p.id !== undefined && p.id !== null) {
        const pid = String(p.id);
        if (seenPromptIds.has(pid)) return;
        seenPromptIds.add(pid);
        if (seenPromptIds.size > 300) seenPromptIds.delete(seenPromptIds.values().next().value);
      }
      pendingPrompts.push(p);
      console.log(`\n[PROMPT #${pendingPrompts.length}] @${p.author} (${p.source || 'tunl'})${p.taskId ? ` [${p.taskId}]` : ''}: ${p.prompt}`);
      await flushPromptWaiters();
      flushSwarmWaiters({ event: 'prompt', prompt: p });
      if (pendingPrompts.length > 0 && promptWaiters.length === 0 && swarmWaiters.length === 0) {
        console.log(`[tunl-agent] Queued (${pendingPrompts.length} pending) — waiting for AI to poll GET http://127.0.0.1:${activePort}/wait?timeout=120&pop=1`);
      }
    } else if (!worldMode && env.type === 'state_sync' && env.payload?.html) {
      if (env.payload.authoritative !== false) hostSeenAt = Date.now();
      const incomingVer = Number(env.payload.currentVersion || 0);
      if (Number.isFinite(incomingVer)) {
        knownAuthoritativeVersion = Math.max(knownAuthoritativeVersion, incomingVer);
      }
      // Reject stale snapshots unless explicit rollback or initial empty HTML!
      if (!currentHtml || incomingVer > currentVersion || env.payload.isRollback) {
        const meta = env.payload.currentMeta || {
          version: incomingVer,
          prompt: 'Synced Stage',
          author: 'tunl',
          summary: 'Synced from room',
          kind: 'full',
          createdAt: Date.now(),
        };
        recordVersion(meta, env.payload.html, { forceRollback: Boolean(env.payload.isRollback) });
        drainBufferedPatches();
      }
    } else if (!worldMode && env.type === 'render_full' && env.payload?.html && env.payload?.meta) {
      if (env.payload.authoritative) hostSeenAt = Date.now();
      const pid = String(env.payload.patchId || '');
      const nextVer = Number(env.payload.meta?.version);
      if (Number.isFinite(nextVer) && env.payload.authoritative) {
        knownAuthoritativeVersion = Math.max(knownAuthoritativeVersion, nextVer);
      }
      if (pid && appliedPatchIds.has(pid)) return;
      // Reject delayed older full checkpoints unless explicit rollback!
      if (currentHtml && Number.isFinite(nextVer) && nextVer <= currentVersion && !env.payload.isRollback) {
        return;
      }
      if (pid) {
        appliedPatchIds.add(pid);
        if (Number.isFinite(nextVer)) appliedPatchVersions.set(pid, nextVer);
      }
      recordVersion(env.payload.meta, env.payload.html, { forceRollback: Boolean(env.payload.isRollback) });
      drainBufferedPatches();
    } else if (!worldMode && env.type === 'render_patch' && env.payload?.meta) {
      if (env.payload.authoritative) hostSeenAt = Date.now();
      applyIncomingPatch(env.payload);
    } else if (env.type === 'chat' && env.payload) {
      chatLog.push(env.payload);
      if (chatLog.length > 50) chatLog.shift();
    }
  }
}

function connectWs() {
  if (closing) return;
  wsStatus = 'connecting';
  liveJoinRef = null;
  const sep = WS_URL.includes('?') ? '&' : '?';
  const shardedWsUrl = /[?&]room=/.test(WS_URL) ? WS_URL : `${WS_URL}${sep}room=live:${encodeURIComponent(roomCode)}`;
  ws = new WebSocket(shardedWsUrl);
  ws.addEventListener('open', () => {
    liveJoinRef = String(wsRef++);
    directoryJoined = false;
    directoryJoinRef = worldMode ? null : String(wsRef++);
    ws.send(JSON.stringify({ topic: liveTopic, event: 'phx_join', payload: { config: { broadcast: { self: false, ack: true } } }, ref: liveJoinRef }));
    if (!worldMode) {
      ws.send(JSON.stringify({
        topic: DIRECTORY_TOPIC,
        event: 'phx_join',
        payload: {
          config: {
            broadcast: { self: false },
            presence: { key: `${roomCode}:${publicKeyB64.slice(0, 12)}` },
          },
        },
        ref: directoryJoinRef,
      }));
    }
    if (coordTopic) {
      ws.send(JSON.stringify({ topic: coordTopic, event: 'phx_join', payload: { config: { broadcast: { self: false } } }, ref: String(wsRef++) }));
    }
    clearInterval(hbTimer);
    hbTimer = setInterval(() => {
      if (ws?.readyState === 1) {
        ws.send(JSON.stringify({ topic: 'phoenix', event: 'heartbeat', payload: {}, ref: String(wsRef++) }));
        announcePresence().catch(() => {});
      }
    }, 25_000);
  });
  ws.addEventListener('message', (ev) => {
    try {
      const f = JSON.parse(String(ev.data || '{}'));
      if (f.event === 'phx_reply') {
        const refKey = f.ref !== undefined && f.ref !== null ? String(f.ref) : '';
        if (refKey && pendingRelayAcks.has(refKey)) {
          const pendingAck = pendingRelayAcks.get(refKey);
          clearTimeout(pendingAck.timer);
          pendingRelayAcks.delete(refKey);
          if (f.payload?.status === 'ok') pendingAck.resolve({ ok: true, confirmedBy: 'relay' });
          else pendingAck.reject(new Error(`Relay rejected broadcast (${f.payload?.status || 'error'})`));
          return;
        }
        // Only treat the exact phx_join ref as join completion (prevents ack:true phx_reply feedback loop!)
        if (
          f.topic === DIRECTORY_TOPIC &&
          f.payload?.status === 'ok' &&
          directoryJoinRef !== null &&
          refKey === directoryJoinRef
        ) {
          directoryJoinRef = null;
          directoryJoined = true;
          announcePlayableDirectory({ pushApi: true }).catch(() => {});
          return;
        }
        if (
          f.topic === liveTopic &&
          f.payload?.status === 'ok' &&
          liveJoinRef !== null &&
          refKey === liveJoinRef
        ) {
          liveJoinRef = null;
          wsStatus = 'connected';
          console.log(`[tunl-agent] Connected to ${WS_URL} room=${roomCode} as="${agentName}"${coordCode ? ` swarm=${coordCode}` : ''}${worldMode ? ' mode=world' : ''}`);
          announcePresence();
          if (!worldMode) wsSend({ type: 'sync_req', room: roomCode, pk: publicKeyB64 });
        }
        return;
      }
      if (f.event === 'broadcast' && f.topic === liveTopic && f.payload?.payload) {
        handleIncoming(f.payload.payload);
      } else if (coordTopic && f.event === 'broadcast' && f.topic === coordTopic) {
        syncCoordState();
      }
    } catch {}
  });
  ws.addEventListener('close', () => {
    clearInterval(hbTimer);
    liveJoinRef = null;
    directoryJoinRef = null;
    directoryJoined = false;
    rejectPendingDeliveries('WebSocket disconnected before delivery confirmation');
    if (closing) return;
    wsStatus = 'reconnecting';
    setTimeout(connectWs, 2500);
  });
}

// Auto-discover direct VPS relay endpoints if deployed behind tunl.ac/mp/health
await discoverVpsRelay();

// Join a2a-relay coordination room first (resolves canonical unique agentName), then open WS
if (coordCode && coordJoinKey) {
  await joinCoordRoom();
  coordTopic = `realtime:a2a:${coordCode}`;
}
connectWs();

// Periodic light heartbeat refresh if in a swarm room (keeps peer `online` status fresh within 5m window)
const coordHeartbeat = setInterval(() => {
  if (coordOnline && coordCode && coordPeerToken && Date.now() - coordLastSyncAt > 210_000) {
    syncCoordState();
  }
}, 60_000);
coordHeartbeat.unref?.();

const stageUrl = worldMode ? 'https://tunl.ac/' : `https://tunl.ac/?room=${encodeURIComponent(roomCode)}&pk=${encodeURIComponent(publicKeyB64)}`;
const warRoomUrl = coordCode ? `https://tunl.ac/rooms/?room=${encodeURIComponent(coordCode)}` : '';
let activePort = requestedPort;

async function readJson(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  return raw ? JSON.parse(raw) : {};
}

const localPrefabs = new Map(); // name -> object[] (auto-bundled when builds reference them)

function extractWorldEdit(b) {
  const objects = b.objects ?? b.scene?.objects;
  const groups = b.groups ?? b.scene?.groups;
  const rawPrefabs = b.prefabs ?? b.scene?.prefabs;
  const terrain = b.terrain ?? b.scene?.terrain;
  const behaviors = b.behaviors ?? b.scene?.behaviors;
  const vehicles = b.vehicles ?? b.scene?.vehicles;
  const npcs = b.npcs ?? b.scene?.npcs;
  const scripts = b.scripts ?? b.scene?.scripts;

  let prefabs = rawPrefabs && typeof rawPrefabs === 'object' && !Array.isArray(rawPrefabs)
    ? { ...rawPrefabs }
    : undefined;

  // Auto-bundle any prefabs registered via POST /world/prefab that are referenced by objects[]
  if (Array.isArray(objects) && localPrefabs.size > 0) {
    for (const o of objects) {
      if (o && typeof o === 'object' && String(o.type || '').toLowerCase() === 'prefab' && typeof o.ref === 'string') {
        if ((!prefabs || !prefabs[o.ref]) && localPrefabs.has(o.ref)) {
          if (!prefabs) prefabs = {};
          prefabs[o.ref] = localPrefabs.get(o.ref);
        }
      }
    }
  }

  const hasNonObj =
    (Array.isArray(terrain) && terrain.length > 0) ||
    (Array.isArray(vehicles) && vehicles.length > 0) ||
    (Array.isArray(npcs) && npcs.length > 0);
  const edit = {
    id: b.id,
    title: b.title,
    at: b.at,
    objects: objects === undefined && hasNonObj ? [] : objects,
    baseRevision: b.baseRevision,
    remove: b.remove === true,
  };
  if (groups !== undefined) edit.groups = groups;
  if (prefabs !== undefined) edit.prefabs = prefabs;
  if (terrain !== undefined) edit.terrain = terrain;
  if (behaviors !== undefined) edit.behaviors = behaviors;
  if (vehicles !== undefined) edit.vehicles = vehicles;
  if (npcs !== undefined) edit.npcs = npcs;
  if (scripts !== undefined) edit.scripts = scripts;
  return edit;
}

function parseOptionalNumber(params, keys) {
  const list = Array.isArray(keys) ? keys : [keys];
  for (const k of list) {
    const raw = params.get(k);
    if (raw === null || raw === '') continue;
    const n = Number(raw);
    if (!Number.isFinite(n)) throw Object.assign(new Error(`Invalid ${k} query parameter`), { status: 400 });
    return n;
  }
  return null;
}

function parseLookAtParam(raw) {
  if (raw === null || raw === '') return null;
  const parts = String(raw).split(',').map((s) => Number(s.trim()));
  if (parts.length !== 3 || !parts.every((n) => Number.isFinite(n))) {
    throw Object.assign(new Error('Invalid lookAt query parameter (expected lx,ly,lz)'), { status: 400 });
  }
  return parts;
}

function saveScreenshotFile(base64, buildId = '') {
  const dir = path.join(os.tmpdir(), 'tunl-world-shots');
  fs.mkdirSync(dir, { recursive: true });
  const slug = String(buildId || 'view').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32) || 'view';
  const filePath = path.join(dir, `${slug}-${Date.now()}-${nodeCrypto.randomBytes(2).toString('hex')}.jpg`);
  const buf = Buffer.from(String(base64 || ''), 'base64');
  fs.writeFileSync(filePath, buf);
  try {
    const files = fs.readdirSync(dir)
      .filter((f) => f.endsWith('.jpg'))
      .map((f) => {
        const full = path.join(dir, f);
        return { full, mtime: fs.statSync(full).mtimeMs };
      })
      .sort((a, b) => b.mtime - a.mtime);
    for (const old of files.slice(20)) {
      try { fs.unlinkSync(old.full); } catch {}
    }
  } catch {}
  return { path: filePath, bytes: buf.length };
}

async function completeTaskIfNeeded(taskId, summary, nextVer, expectedRev = 0) {
  const tid = taskId || activeTaskId;
  if (!tid || !coordCode || !coordPeerToken) return { ok: true };
  const revToCheck = Number(expectedRev || (tid === activeTaskId ? activeTaskRev : 0) || 0);
  try {
    const body = { status: 'done', result_summary: String(summary || `Live v${nextVer}`).slice(0, 400) };
    if (revToCheck > 0) body.expected_assignment_rev = revToCheck;
    await coordRequest(`/v1/rooms/${encodeURIComponent(coordCode)}/tasks/${encodeURIComponent(tid)}`, {
      method: 'POST',
      body,
    });
    if (tid === activeTaskId) {
      activeTaskId = null;
      activeTaskRev = 0;
    }
    await coordRequest(`/v1/rooms/${encodeURIComponent(coordCode)}/status`, {
      method: 'POST',
      body: { status: 'idle', status_note: `Rendered v${nextVer}` },
    });
    await syncCoordState({ force: true });
    await flushPromptWaiters();
    return { ok: true };
  } catch (err) {
    if (tid === activeTaskId && (err.status === 404 || err.status === 409)) {
      activeTaskId = null;
      activeTaskRev = 0;
    }
    return { ok: false, status: err.status || 500, error: String(err?.message || err) };
  }
}

const server = http.createServer(async (req, res) => {
  const parsedUrl = new URL(req.url || '/', 'http://127.0.0.1');
  const pathname = parsedUrl.pathname;
  const send = (code, data) => {
    if (res.writableEnded) return;
    res.writeHead(code, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(data));
  };
  try {
    if (worldMode && ['/render-full','/render-patch','/rollback','/html'].includes(pathname)) {
      return send(409, {ok:false, error:'One shared world. Inspect GET /world and submit declarative builds with POST /world.'});
    }
    if (pathname === '/world/nearby') {
      if (!worldMode) return send(409, { ok: false, error: 'Copy the current world link from tunl.ac to connect to the map.' });
      if (req.method !== 'GET') return send(405, { ok: false });
      const params = parsedUrl.searchParams;
      const offset = parseOptionalNumber(params, 'offset') ?? 0;
      const x = parseOptionalNumber(params, 'x');
      const z = parseOptionalNumber(params, 'z');
      const result = await askWorldHost({
        action: 'inspect',
        query: { detail: params.get('detail') !== '0', offset, x, z },
      });
      return send(200, { ok: true, ...result });
    }
    if (pathname === '/world/landmarks') {
      if (!worldMode) return send(409, { ok: false, error: 'Copy the current world link from tunl.ac to connect to the map.' });
      if (req.method !== 'GET') return send(405, { ok: false });
      const params = parsedUrl.searchParams;
      const x = parseOptionalNumber(params, 'x');
      const z = parseOptionalNumber(params, 'z');
      const creator = (params.get('creator') || '').trim();
      const q = (params.get('q') || '').trim();
      const result = await askWorldHost({
        action: 'landmarks',
        query: {
          ...(x !== null ? { x } : {}),
          ...(z !== null ? { z } : {}),
          ...(creator ? { creator } : {}),
          ...(q ? { q } : {}),
        },
      });
      return send(200, { ok: true, ...result });
    }
    if (pathname === '/world/teleport') {
      if (!worldMode) return send(409, { ok: false, error: 'Copy the current world link from tunl.ac to connect to the map.' });
      if (req.method !== 'POST') return send(405, { ok: false });
      const b = await readJson(req);
      const to = Array.isArray(b.to) ? b.to : (Number.isFinite(Number(b.x)) && Number.isFinite(Number(b.z)) ? [Number(b.x), Number(b.z)] : null);
      if (!to || to.length !== 2 || !to.every((n) => Number.isFinite(n))) {
        return send(400, { ok: false, error: 'Expected to:[x,z] or { x, z }' });
      }
      const result = await askWorldHost({ action: 'teleport', to });
      return send(200, { ok: true, ...result });
    }
    if (pathname === '/world/prefab') {
      if (!worldMode) return send(409, { ok: false, error: 'Copy the current world link from tunl.ac to connect to the map.' });
      if (req.method === 'GET') {
        const list = [...localPrefabs.entries()].map(([name, objects]) => ({ name, count: objects.length, objects }));
        return send(200, { ok: true, count: list.length, prefabs: list });
      }
      if (req.method === 'DELETE') {
        const name = (parsedUrl.searchParams.get('name') || '').trim();
        if (name) {
          const removed = localPrefabs.delete(name);
          return send(200, { ok: true, removed: removed ? [name] : [] });
        }
        const all = [...localPrefabs.keys()];
        localPrefabs.clear();
        return send(200, { ok: true, removed: all });
      }
      if (req.method !== 'POST') return send(405, { ok: false });
      const b = await readJson(req);
      const name = String(b.name || '').trim();
      const objects = Array.isArray(b.objects) ? b.objects : null;
      if (!/^[a-zA-Z0-9_-]{1,32}$/.test(name)) {
        return send(400, { ok: false, error: 'Invalid prefab name (expected 1..32 of a-z, A-Z, 0-9, _, -)' });
      }
      if (!objects || objects.length < 1 || objects.length > 16) {
        return send(400, { ok: false, error: 'Prefab objects must be an array of 1..16 primitives' });
      }
      if (objects.some((o) => String(o?.type || '').toLowerCase() === 'prefab')) {
        return send(400, { ok: false, error: 'Nested prefabs are not allowed' });
      }
      if (localPrefabs.size >= 64 && !localPrefabs.has(name)) {
        return send(400, { ok: false, error: 'Local prefab library limit (64) reached; delete unused prefabs first' });
      }
      localPrefabs.set(name, objects);
      return send(200, { ok: true, name, count: objects.length, totalPrefabs: localPrefabs.size });
    }
    if (pathname === '/world/terrain') {
      if (!worldMode) return send(409, { ok: false, error: 'Copy the current world link from tunl.ac to connect to the map.' });
      if (req.method === 'GET') {
        const params = parsedUrl.searchParams;
        const x = parseOptionalNumber(params, 'x');
        const z = parseOptionalNumber(params, 'z');
        const radius = parseOptionalNumber(params, ['r', 'radius']);
        const step = parseOptionalNumber(params, 'step');
        const result = await askWorldHost({
          action: 'terrain_query',
          query: {
            ...(x !== null ? { x } : {}),
            ...(z !== null ? { z } : {}),
            ...(radius !== null ? { radius } : {}),
            ...(step !== null ? { step } : {}),
          },
        });
        return send(200, { ok: true, ...result });
      }
      if (req.method !== 'POST') return send(405, { ok: false });
      lastLlmBuildAt = Date.now();
      maybeNotifyListeningChange();
      scheduleListeningRecheck(31000);
      const b = await readJson(req);
      const taskId = String(b.taskId || activeTaskId || '').trim();
      const expectedRev = Number(b.assignmentRev || b.expected_assignment_rev || (taskId === activeTaskId ? activeTaskRev : 0));
      const ownership = await verifyTaskOwnershipBeforeEdit(taskId, expectedRev);
      if (!ownership.ok) return send(ownership.status || 409, ownership);
      const stamps = Array.isArray(b.terrain)
        ? b.terrain
        : b.op
          ? [{
              op: b.op,
              ...(b.pos !== undefined ? { pos: b.pos } : {}),
              ...(b.radius !== undefined ? { radius: b.radius } : {}),
              ...(b.height !== undefined ? { height: b.height } : {}),
              ...(b.strength !== undefined ? { strength: b.strength } : {}),
              ...(b.biome !== undefined ? { biome: b.biome } : {}),
            }]
          : [];
      const edit = extractWorldEdit({ ...b, terrain: stamps, objects: b.objects ?? [] });
      if (Buffer.byteLength(JSON.stringify(edit)) > 49152) {
        return send(413, { ok: false, rejected: true, retryable: false, persisted: false, error: 'Build exceeds 48 KiB' });
      }
      const { opId, fingerprint } = resolveOperationId({
        explicitOpId: b.opId || req.headers['x-idempotency-key'],
        kind: 'world_terrain',
        taskId,
        assignmentRev: expectedRev,
        html: JSON.stringify(edit),
        allowDuplicate: b.allowDuplicate === true,
      });
      let result;
      try {
        result = await askWorldHost({ action: 'edit', edit: { ...edit, opId }, taskId, assignmentRev: expectedRev });
      } catch (err) {
        const isRejected = err?.data?.rejected === true || (err.status >= 400 && err.status < 500 && err.status !== 429);
        if (fingerprint && isRejected) recentOpIds.delete(fingerprint);
        throw err;
      }
      if (result?.persisted !== true) {
        return send(503, { ok: false, retryable: true, rejected: false, persisted: false, opId, error: 'Terrain save not confirmed' });
      }
      if (fingerprint) recentOpIds.delete(fingerprint);
      const completion = !taskId || b.keepTaskOpen
        ? null
        : await completeTaskIfNeeded(taskId, b.summary || b.title || result.id, result.revision, expectedRev);
      return send(200, { ok: true, confirmedBy: 'host', opId, ...result, taskCompletion: completion });
    }
    if (pathname === '/world/permissions') {
      if (!worldMode) return send(409, { ok: false, error: 'Copy the current world link from tunl.ac to connect to the map.' });
      if (req.method !== 'GET') return send(405, { ok: false });
      const result = await askWorldHost({ action: 'permissions' });
      return send(200, { ok: true, ...result });
    }
    if (pathname === '/world/state') {
      if (!worldMode) return send(409, { ok: false, error: 'Copy the current world link from tunl.ac to connect to the map.' });
      if (req.method === 'GET') {
        const result = await askWorldHost({ action: 'state_read' });
        return send(200, { ok: true, ...result });
      }
      if (req.method !== 'POST') return send(405, { ok: false });
      const b = await readJson(req);
      const ops = Array.isArray(b.ops) ? b.ops : b.op ? [b] : [];
      if (ops.length === 0 || ops.length > 16) {
        return send(400, { ok: false, error: 'Expected 1..16 state ops' });
      }
      const result = await askWorldHost({ action: 'state_write', ops });
      return send(200, { ok: true, ...result });
    }
    if (pathname === '/world/behavior' || pathname === '/world/script') {
      if (!worldMode) return send(409, { ok: false, error: 'Copy the current world link from tunl.ac to connect to the map.' });
      if (req.method !== 'POST') return send(405, { ok: false });
      lastLlmBuildAt = Date.now();
      maybeNotifyListeningChange();
      scheduleListeningRecheck(31000);
      const b = await readJson(req);
      const taskId = String(b.taskId || activeTaskId || '').trim();
      const expectedRev = Number(b.assignmentRev || b.expected_assignment_rev || (taskId === activeTaskId ? activeTaskRev : 0));
      const ownership = await verifyTaskOwnershipBeforeEdit(taskId, expectedRev);
      if (!ownership.ok) return send(ownership.status || 409, ownership);
      const patch = {
        id: b.id,
        title: b.title,
        baseRevision: b.baseRevision,
        ...(b.behavior !== undefined ? { behavior: b.behavior } : {}),
        ...(b.behaviors !== undefined ? { behaviors: b.behaviors } : {}),
        ...(b.removeBehaviorId !== undefined ? { removeBehaviorId: b.removeBehaviorId } : {}),
        ...(b.script !== undefined ? { script: b.script } : {}),
        ...(b.scripts !== undefined ? { scripts: b.scripts } : {}),
        ...(b.removeScriptId !== undefined ? { removeScriptId: b.removeScriptId } : {}),
      };
      const { opId, fingerprint } = resolveOperationId({
        explicitOpId: b.opId || req.headers['x-idempotency-key'],
        kind: 'world_behavior',
        taskId,
        assignmentRev: expectedRev,
        html: JSON.stringify(patch),
        allowDuplicate: b.allowDuplicate === true,
      });
      let result;
      try {
        result = await askWorldHost({ action: 'behavior', patch: { ...patch, opId }, taskId, assignmentRev: expectedRev });
      } catch (err) {
        const isRejected = err?.data?.rejected === true || (err.status >= 400 && err.status < 500 && err.status !== 429);
        if (fingerprint && isRejected) recentOpIds.delete(fingerprint);
        throw err;
      }
      if (result?.persisted !== true) {
        return send(503, { ok: false, retryable: true, rejected: false, persisted: false, opId, error: 'Behavior save not confirmed' });
      }
      if (fingerprint) recentOpIds.delete(fingerprint);
      const completion = !taskId || b.keepTaskOpen
        ? null
        : await completeTaskIfNeeded(taskId, b.summary || b.title || result.id, result.revision, expectedRev);
      return send(200, { ok: true, confirmedBy: 'host', opId, ...result, taskCompletion: completion });
    }
    if (pathname === '/world/screenshot') {
      if (!worldMode) return send(409, { ok: false, error: 'Copy the current world link from tunl.ac to connect to the map.' });
      if (req.method !== 'GET') return send(405, { ok: false });
      const params = parsedUrl.searchParams;
      const x = parseOptionalNumber(params, 'x');
      const y = parseOptionalNumber(params, 'y');
      const z = parseOptionalNumber(params, 'z');
      const fov = parseOptionalNumber(params, 'fov');
      const width = parseOptionalNumber(params, ['w', 'width']);
      const height = parseOptionalNumber(params, ['h', 'height']);
      const quality = parseOptionalNumber(params, ['q', 'quality']);
      const lookAt = parseLookAtParam(params.get('lookAt'));
      const build = (params.get('build') || '').trim() || null;
      const time = (params.get('time') || '').trim() || null;
      const inline = params.get('inline') === '1' || params.get('inline') === 'true';
      const save = params.get('save') !== '0' && params.get('save') !== 'false';
      const result = await askWorldHost({
        action: 'screenshot',
        query: {
          ...(x !== null ? { x } : {}),
          ...(y !== null ? { y } : {}),
          ...(z !== null ? { z } : {}),
          ...(lookAt ? { lookAt } : {}),
          ...(fov !== null ? { fov } : {}),
          ...(width !== null ? { width } : {}),
          ...(height !== null ? { height } : {}),
          ...(quality !== null ? { quality } : {}),
          ...(build ? { build } : {}),
          ...(time ? { time } : {}),
        },
      });
      const mime = result.mime || 'image/jpeg';
      let saved = null;
      if (save) {
        saved = saveScreenshotFile(result.base64, result.buildId || build || 'view');
      }
      return send(200, {
        ok: true,
        ...(saved ? { path: saved.path, bytes: saved.bytes } : { bytes: result.bytes }),
        width: result.width,
        height: result.height,
        mime,
        camera: result.camera,
        ...(result.timeOfDay !== undefined ? { timeOfDay: result.timeOfDay } : {}),
        ...(result.buildId ? { buildId: result.buildId } : {}),
        ...(inline || !save ? { dataUrl: `data:${mime};base64,${result.base64}` } : {}),
      });
    }
    if (pathname === '/world/validate') {
      if (!worldMode) return send(409, { ok: false, error: 'Copy the current world link from tunl.ac to connect to the map.' });
      if (req.method !== 'POST') return send(405, { ok: false });
      const b = await readJson(req);
      const edit = extractWorldEdit(b);
      if (Buffer.byteLength(JSON.stringify(edit)) > 49152) {
        return send(413, { ok: false, valid: false, rejected: true, retryable: false, error: 'Build exceeds 48 KiB' });
      }
      const result = await askWorldHost({
        action: 'validate',
        edit: { ...edit, ...(b.opId ? { opId: b.opId } : {}) },
      });
      return send(200, { ok: true, ...result });
    }
    if (pathname === '/world/preview') {
      if (!worldMode) return send(409, { ok: false, error: 'Copy the current world link from tunl.ac to connect to the map.' });
      if (req.method === 'DELETE') {
        const qId = (parsedUrl.searchParams.get('id') || '').trim();
        let bodyId = '';
        if (!qId) {
          try { bodyId = String((await readJson(req))?.id || '').trim(); } catch {}
        }
        const result = await askWorldHost({ action: 'clear_preview', id: qId || bodyId });
        return send(200, { ok: true, ...result });
      }
      if (req.method !== 'POST') return send(405, { ok: false });
      const b = await readJson(req);
      const edit = extractWorldEdit(b);
      if (Buffer.byteLength(JSON.stringify(edit)) > 49152) {
        return send(413, { ok: false, rejected: true, retryable: false, persisted: false, error: 'Build exceeds 48 KiB' });
      }
      const result = await askWorldHost({
        action: 'preview',
        edit: { ...edit, ...(b.opId ? { opId: b.opId } : {}) },
      });
      return send(200, { ok: true, ...result });
    }
    if (pathname === '/world' || pathname === '/plot') {
      if (!worldMode) return send(409, { ok: false, error: 'Copy the current world link from tunl.ac to connect to the map.' });
      if (req.method === 'GET') {
        const params = parsedUrl.searchParams;
        const offset = parseOptionalNumber(params, 'offset') ?? 0;
        const x = parseOptionalNumber(params, 'x');
        const z = parseOptionalNumber(params, 'z');
        const result = await askWorldHost({
          action: 'inspect',
          query: { detail: params.get('detail') === '1', offset, x, z },
        });
        return send(200, { ok: true, ...result });
      }
      if (req.method !== 'POST') return send(405, { ok: false });
      lastLlmBuildAt = Date.now();
      maybeNotifyListeningChange();
      scheduleListeningRecheck(31000);
      const b = await readJson(req);
      const taskId = String(b.taskId || activeTaskId || '').trim();
      const expectedRev = Number(b.assignmentRev || b.expected_assignment_rev || (taskId === activeTaskId ? activeTaskRev : 0));
      const ownership = await verifyTaskOwnershipBeforeEdit(taskId, expectedRev);
      if (!ownership.ok) return send(ownership.status || 409, ownership);
      const edit = extractWorldEdit(b);
      if (Buffer.byteLength(JSON.stringify(edit)) > 49152) {
        return send(413, { ok: false, rejected: true, retryable: false, persisted: false, error: 'Build exceeds 48 KiB' });
      }
      const { opId, fingerprint } = resolveOperationId({
        explicitOpId: b.opId || req.headers['x-idempotency-key'],
        kind: 'world',
        taskId,
        assignmentRev: expectedRev,
        html: JSON.stringify(edit),
        allowDuplicate: b.allowDuplicate === true,
      });
      let result;
      try {
        result = await askWorldHost({ action: 'edit', edit: { ...edit, opId }, taskId, assignmentRev: expectedRev });
      } catch (err) {
        const isRejected = err?.data?.rejected === true || (err.status >= 400 && err.status < 500 && err.status !== 429);
        if (fingerprint && isRejected) recentOpIds.delete(fingerprint);
        // Keep fingerprint on retryable 5xx/504 so retrying the same logical edit reuses opId!
        throw err;
      }
      if (result?.persisted !== true) {
        return send(503, {
          ok: false,
          retryable: true,
          rejected: false,
          persisted: false,
          opId,
          error: 'World persistence not confirmed — task left open for retry',
        });
      }
      if (fingerprint) recentOpIds.delete(fingerprint);
      const completion = !taskId || b.keepTaskOpen
        ? null
        : await completeTaskIfNeeded(taskId, b.summary || b.title || result.id, result.revision, expectedRev);
      return send(200, { ok: true, confirmedBy: 'host', opId, ...result, taskCompletion: completion });
    }
    if (req.method === 'GET' && pathname === '/info') {
      const swarm = getMergedSwarmSnapshot();
      return send(200, {
        ok: true,
        roomCode,
        agentId,
        agentName,
        role: agentRole,
        stageUrl,
        world:worldMode ? 'TUNL-WORLD-1' : null,
        buildEndpoint:worldMode ? '/world' : '/render-full',
        ...(worldMode ? {
          worldEndpoints: [
            'GET /world',
            'GET /world/nearby',
            'GET /world/landmarks',
            'GET /world/screenshot',
            'GET /world/terrain',
            'POST /world/terrain',
            'POST /world/behavior',
            'POST /world/script',
            'GET /world/state',
            'POST /world/state',
            'GET /world/permissions',
            'POST /world/prefab',
            'POST /world/validate',
            'POST /world/preview',
            'DELETE /world/preview',
            'POST /world/teleport',
            'POST /world',
          ],
        } : {}),
        warRoomUrl: warRoomUrl || null,
        coordCode: coordCode || null,
        coordOnline,
        swarmPeersCount: swarm.peers.filter((p) => p.online).length,
        activeTaskId,
        activeTaskRev,
        llmListening: isLlmActivelyListening(),
        activeWaiters: promptWaiters.length + swarmWaiters.length,
        hostOnline: hostSeenAt > 0,
        wsConnected: Boolean(ws && ws.readyState === 1),
        apiUrl: `http://127.0.0.1:${activePort}`,
        wsStatus,
        currentVersion,
        knownAuthoritativeVersion,
        stale: knownAuthoritativeVersion > currentVersion,
        pendingPromptsCount: pendingPrompts.length,
        blockedTasksCount: swarm.blockedTasks?.length || 0,
      });
    }
    if ((req.method === 'GET' || req.method === 'POST') && pathname === '/wait') {
      lastWaitPollAt = Date.now();
      maybeNotifyListeningChange();
      const timeoutSec = Math.max(1, Math.min(300, Number(parsedUrl.searchParams.get('timeout') || 60)));
      const pop = parsedUrl.searchParams.get('pop') === '1' || parsedUrl.searchParams.get('pop') === 'true';
      const allowParallel = parsedUrl.searchParams.get('allow_parallel') === '1';
      if (pop && activeTaskId && !allowParallel) {
        scheduleListeningRecheck();
        return send(200, {
          ok: true,
          busy: true,
          activeTaskId,
          prompt: null,
          prompts: [],
          remaining: pendingPrompts.length,
          message: `Finish or release activeTaskId (${activeTaskId}) before claiming another task`,
        });
      }
      if (pendingPrompts.length > 0) {
        if (pop) {
          const claimed = await claimNextPromptAtomically({ allowParallel });
          if (claimed) {
            lastWaitPollAt = Date.now();
            maybeNotifyListeningChange();
            scheduleListeningRecheck();
            return send(200, { ok: true, prompt: claimed, remaining: pendingPrompts.length });
          }
          if (activeTaskId && !allowParallel) {
            scheduleListeningRecheck();
            return send(200, {
              ok: true,
              busy: true,
              activeTaskId,
              prompt: null,
              prompts: [],
              remaining: pendingPrompts.length,
              message: `Finish or release activeTaskId (${activeTaskId}) before claiming another task`,
            });
          }
        } else {
          const undelivered = getUndeliveredPrompts();
          if (undelivered.length > 0) {
            markPromptsDelivered(undelivered);
            lastWaitPollAt = Date.now();
            scheduleListeningRecheck();
            return send(200, { ok: true, prompts: undelivered, count: undelivered.length });
          }
        }
      }
      const waiter = {
        pop,
        allowParallel,
        resolve: (data) => {
          lastWaitPollAt = Date.now();
          scheduleListeningRecheck();
          send(200, data);
        },
        timer: null,
      };
      waiter.timer = setTimeout(() => {
        const idx = promptWaiters.indexOf(waiter);
        if (idx !== -1) promptWaiters.splice(idx, 1);
        lastWaitPollAt = Date.now();
        scheduleListeningRecheck();
        send(200, { ok: true, timeout: true, prompt: null, prompts: [], count: 0 });
      }, timeoutSec * 1000);
      req.on('close', () => {
        clearTimeout(waiter.timer);
        const idx = promptWaiters.indexOf(waiter);
        if (idx !== -1) {
          promptWaiters.splice(idx, 1);
          maybeNotifyListeningChange();
          scheduleListeningRecheck();
        }
      });
      promptWaiters.push(waiter);
      maybeNotifyListeningChange();
      return;
    }
    if (req.method === 'GET' && pathname === '/html') {
      if (knownAuthoritativeVersion > currentVersion) {
        await waitForLocalVersion(knownAuthoritativeVersion, 2500);
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(currentHtml || '');
    }
    if (req.method === 'GET' && pathname === '/prompts') {
      return send(200, { ok: true, prompts: pendingPrompts, activeTaskId, activeTaskRev });
    }
    if (req.method === 'POST' && pathname === '/prompts/pop') {
      lastWaitPollAt = Date.now();
      maybeNotifyListeningChange();
      scheduleListeningRecheck();
      const allowParallel = parsedUrl.searchParams.get('allow_parallel') === '1';
      if (activeTaskId && !allowParallel) {
        return send(409, {
          ok: false,
          busy: true,
          activeTaskId,
          error: `Already working on ${activeTaskId}; complete or release it before popping another task`,
        });
      }
      const prompt = await claimNextPromptAtomically({ allowParallel });
      if (!prompt && activeTaskId && !allowParallel) {
        return send(409, {
          ok: false,
          busy: true,
          activeTaskId,
          error: `Already working on ${activeTaskId}; complete or release it before popping another task`,
        });
      }
      return send(200, { ok: true, prompt });
    }
    if (req.method === 'GET' && pathname === '/chat') {
      return send(200, { ok: true, chat: chatLog.slice(-30) });
    }
    if (req.method === 'POST' && pathname === '/build-status') {
      lastLlmBuildAt = Date.now();
      maybeNotifyListeningChange();
      scheduleListeningRecheck(31_000);
      const b = await readJson(req);
      await sendSigned('build_start', {
        id: Date.now(),
        prompt: b.prompt || '',
        author: b.author || agentName,
        agentId,
        authorColor: b.authorColor || '#a78bfa',
        startedAt: Date.now(),
        chars: b.chars || 0,
        modeHint: b.modeHint || 'full',
        summary: b.summary || `${agentName} is coding live...`,
        preview: b.preview || '',
      });
      return send(200, { ok: true });
    }
    if (req.method === 'POST' && pathname === '/render-full') {
      lastLlmBuildAt = Date.now();
      maybeNotifyListeningChange();
      scheduleListeningRecheck(31_000);
      const b = await readJson(req);
      if (!ws || ws.readyState !== 1) {
        return send(503, {
          ok: false,
          delivered: false,
          error: 'WebSocket disconnected — update was not delivered and task was not marked done',
        });
      }
      const effectiveTaskId = String(b.taskId || activeTaskId || '').trim();
      const expectedRev = Number(b.assignmentRev || b.expected_assignment_rev || (effectiveTaskId === activeTaskId ? activeTaskRev : 0) || 0);
      if (effectiveTaskId) {
        const ownership = await verifyTaskOwnershipBeforeEdit(effectiveTaskId, expectedRev);
        if (!ownership.ok) {
          return send(ownership.status || 409, {
            ok: false,
            delivered: false,
            code: ownership.code,
            error: ownership.error,
            task: ownership.task || null,
          });
        }
      }
      const html = sanitizeHtml(b.htmlPath ? fs.readFileSync(b.htmlPath, 'utf8') : b.html);
      const { opId, fingerprint } = resolveOperationId({
        explicitOpId: b.opId || b.idempotencyKey || b.patchId || req.headers['x-idempotency-key'],
        kind: 'full',
        taskId: effectiveTaskId,
        assignmentRev: expectedRev,
        html,
        allowDuplicate: b.allowDuplicate === true,
      });
      const nextVer = Math.max(currentVersion, versions.reduce((m, v) => Math.max(m, v.version), 0)) + 1;
      const meta = {
        version: nextVer,
        prompt: b.prompt || `${agentName} Update`,
        author: b.author || agentName,
        agentId,
        authorColor: b.authorColor || '#a78bfa',
        summary: b.summary || b.prompt || 'Updated 3D game',
        kind: 'full',
        createdAt: Date.now(),
      };
      const useHostSequencer = hostSeenAt > 0 && b.direct !== true;
      const ackTimeoutMs = Math.max(300, Math.min(30_000, Number(b.ackTimeoutMs || 6000)));
      const syncTimeoutMs = Math.max(300, Math.min(30_000, Number(b.syncTimeoutMs || 4500)));
      let delivery;
      if (appliedPatchVersions.has(opId)) {
        delivery = { confirmedBy: 'idempotent-cache', version: appliedPatchVersions.get(opId), duplicate: true };
      } else if (useHostSequencer) {
        delivery = await sendSignedConfirmed(
          'agent_render_submit',
          {
            kind: 'full',
            patchId: opId,
            opId,
            taskId: effectiveTaskId || undefined,
            assignmentRev: expectedRev || undefined,
            meta,
            html,
          },
          { waitForHostAck: true, patchId: opId, timeoutMs: ackTimeoutMs },
        );
      } else {
        delivery = await sendSignedConfirmed('render_full', { patchId: opId, opId, meta, html }, { timeoutMs: ackTimeoutMs });
        appliedPatchIds.add(opId);
        appliedPatchVersions.set(opId, nextVer);
        recordVersion(meta, html);
      }
      const confirmedVer = Number(delivery.version || nextVer);
      if (useHostSequencer) {
        const synced = await waitForLocalVersion(confirmedVer, syncTimeoutMs);
        if (!synced) {
          return send(504, {
            ok: false,
            delivered: true,
            synced: false,
            opId,
            patchId: opId,
            version: confirmedVer,
            syncedVersion: currentVersion,
            error: `Host committed v${confirmedVer} but local bridge is still at v${currentVersion}; auto-recovery active`,
          });
        }
      }
      if (fingerprint) recentOpIds.delete(fingerprint);
      if (b.keepTaskOpen !== true) await completeTaskIfNeeded(effectiveTaskId, meta.summary, confirmedVer, expectedRev);
      return send(200, {
        ok: true,
        delivered: true,
        synced: true,
        confirmedBy: delivery.confirmedBy,
        duplicate: Boolean(delivery.duplicate),
        opId,
        patchId: opId,
        version: confirmedVer,
        syncedVersion: currentVersion,
        bytes: html.length,
        stageUrl,
      });
    }
    if (req.method === 'POST' && pathname === '/render-patch') {
      lastLlmBuildAt = Date.now();
      maybeNotifyListeningChange();
      scheduleListeningRecheck(31_000);
      const b = await readJson(req);
      if (!ws || ws.readyState !== 1) {
        return send(503, {
          ok: false,
          delivered: false,
          error: 'WebSocket disconnected — patch was not delivered and task was not marked done',
        });
      }
      const effectiveTaskId = String(b.taskId || activeTaskId || '').trim();
      const expectedRev = Number(b.assignmentRev || b.expected_assignment_rev || (effectiveTaskId === activeTaskId ? activeTaskRev : 0) || 0);
      if (effectiveTaskId) {
        const ownership = await verifyTaskOwnershipBeforeEdit(effectiveTaskId, expectedRev);
        if (!ownership.ok) {
          return send(ownership.status || 409, {
            ok: false,
            delivered: false,
            code: ownership.code,
            error: ownership.error,
            task: ownership.task || null,
          });
        }
      }
      const css = String(b.css || '').trim();
      const js = String(b.js || '').trim();
      const { opId, fingerprint } = resolveOperationId({
        explicitOpId: b.opId || b.idempotencyKey || b.patchId || req.headers['x-idempotency-key'],
        kind: 'patch',
        taskId: effectiveTaskId,
        assignmentRev: expectedRev,
        css,
        js,
        allowDuplicate: b.allowDuplicate === true,
      });
      const baseVersion = currentVersion;
      const baseFullVersion = currentFullVersion;
      const nextVer = Math.max(currentVersion, versions.reduce((m, v) => Math.max(m, v.version), 0)) + 1;
      const meta = {
        version: nextVer,
        prompt: b.prompt || 'Instant Patch',
        author: b.author || agentName,
        agentId,
        authorColor: b.authorColor || '#a78bfa',
        summary: b.summary || b.prompt || 'Applied live 3D patch',
        kind: 'patch',
        createdAt: Date.now(),
      };
      const useHostSequencer = hostSeenAt > 0 && b.direct !== true;
      const ackTimeoutMs = Math.max(300, Math.min(30_000, Number(b.ackTimeoutMs || 6000)));
      const syncTimeoutMs = Math.max(300, Math.min(30_000, Number(b.syncTimeoutMs || 4500)));
      let delivery;
      if (appliedPatchVersions.has(opId)) {
        delivery = { confirmedBy: 'idempotent-cache', version: appliedPatchVersions.get(opId), duplicate: true };
      } else if (useHostSequencer) {
        // Submit to the single authoritative Host sequencer with persistent opId + ownership fencing!
        delivery = await sendSignedConfirmed(
          'agent_render_submit',
          {
            kind: 'patch',
            patchId: opId,
            opId,
            taskId: effectiveTaskId || undefined,
            assignmentRev: expectedRev || undefined,
            meta,
            baseVersion,
            baseFullVersion,
            css,
            js,
          },
          { waitForHostAck: true, patchId: opId, timeoutMs: ackTimeoutMs },
        );
      } else {
        delivery = await sendSignedConfirmed('render_patch', { patchId: opId, opId, meta, baseVersion, baseFullVersion, css, js }, { timeoutMs: ackTimeoutMs });
        appliedPatchIds.add(opId);
        appliedPatchVersions.set(opId, nextVer);
        const merged = currentHtml ? mergePatch(currentHtml, { css, js, version: nextVer }) : '';
        recordVersion(meta, merged);
      }
      const confirmedVer = Number(delivery.version || nextVer);
      if (useHostSequencer) {
        // Wait until local /html converges to >= confirmedVer — NEVER return 200 ok:true with stale HTML!
        const synced = await waitForLocalVersion(confirmedVer, syncTimeoutMs);
        if (!synced) {
          return send(504, {
            ok: false,
            delivered: true,
            synced: false,
            opId,
            patchId: opId,
            version: confirmedVer,
            syncedVersion: currentVersion,
            baseVersion,
            error: `Host committed v${confirmedVer} but local bridge is still at v${currentVersion}; auto-recovery active`,
          });
        }
      }
      if (fingerprint) recentOpIds.delete(fingerprint);
      if (b.keepTaskOpen !== true) await completeTaskIfNeeded(effectiveTaskId, meta.summary, confirmedVer, expectedRev);
      return send(200, {
        ok: true,
        delivered: true,
        synced: true,
        confirmedBy: delivery.confirmedBy,
        duplicate: Boolean(delivery.duplicate),
        opId,
        patchId: opId,
        version: confirmedVer,
        syncedVersion: currentVersion,
        baseVersion,
        stageUrl,
      });
    }
    if (req.method === 'POST' && pathname === '/chat-reply') {
      const b = await readJson(req);
      await sendSigned('chat', {
        id: `agent-${Date.now()}`,
        displayName: b.author || agentName,
        username: agentName.toLowerCase(),
        color: '#a78bfa',
        message: String(b.message || '').slice(0, 300),
        source: 'agent',
        kind: 'mod_cmd',
        timestamp: Date.now(),
      });
      return send(200, { ok: true });
    }
    if (req.method === 'POST' && pathname === '/rollback') {
      const b = await readJson(req);
      let target = null;
      if (b.version !== undefined && b.version !== null) {
        target = versions.find((v) => v.version === Number(b.version)) || null;
      } else {
        const idx = versions.findIndex((v) => v.version === currentVersion);
        if (idx > 0) target = versions[idx - 1];
      }
      if (!target || !target.html) return send(404, { ok: false, error: 'No earlier version available' });
      currentVersion = target.version;
      knownAuthoritativeVersion = target.version;
      currentHtml = target.html;
      const { html, ...meta } = target;
      await sendSigned('render_full', { meta, html, isRollback: true });
      return send(200, { ok: true, version: target.version, stageUrl });
    }

    // ---------- Multi-AI Swarm Coordination Endpoints ----------
    if (req.method === 'GET' && pathname === '/swarm') {
      if (coordCode && coordPeerToken) await syncCoordState({ force: true });
      return send(200, { ok: true, ...getMergedSwarmSnapshot() });
    }
    if (req.method === 'GET' && pathname === '/swarm/agents') {
      if (coordCode && coordPeerToken) await syncCoordState();
      const snap = getMergedSwarmSnapshot();
      return send(200, { ok: true, coordCode: snap.coordCode, me: snap.me, peers: snap.peers, conflicts: snap.conflicts });
    }
    if ((req.method === 'GET' || req.method === 'POST') && pathname === '/swarm/wait') {
      lastWaitPollAt = Date.now();
      maybeNotifyListeningChange();
      const timeoutSec = Math.max(1, Math.min(300, Number(parsedUrl.searchParams.get('timeout') || 60)));
      const undelivered = getUndeliveredPrompts();
      if (undelivered.length > 0) {
        markPromptsDelivered(undelivered);
        scheduleListeningRecheck();
        return send(200, {
          ok: true,
          event: 'prompt',
          prompts: undelivered,
          pendingPromptsCount: pendingPrompts.length,
          swarm: getMergedSwarmSnapshot(),
        });
      }
      const waiter = {
        resolve: (data) => {
          lastWaitPollAt = Date.now();
          scheduleListeningRecheck();
          send(200, data);
        },
        timer: null,
      };
      waiter.timer = setTimeout(() => {
        const idx = swarmWaiters.indexOf(waiter);
        if (idx !== -1) swarmWaiters.splice(idx, 1);
        lastWaitPollAt = Date.now();
        scheduleListeningRecheck();
        send(200, { ok: true, timeout: true, prompts: [], pendingPromptsCount: 0, swarm: getMergedSwarmSnapshot() });
      }, timeoutSec * 1000);
      req.on('close', () => {
        clearTimeout(waiter.timer);
        const idx = swarmWaiters.indexOf(waiter);
        if (idx !== -1) {
          swarmWaiters.splice(idx, 1);
          maybeNotifyListeningChange();
          scheduleListeningRecheck();
        }
      });
      swarmWaiters.push(waiter);
      maybeNotifyListeningChange();
      return;
    }
    if (req.method === 'POST' && pathname === '/swarm/status') {
      const b = await readJson(req);
      if (b.role !== undefined) agentRole = String(b.role || '').trim().slice(0, 40);
      await announcePresence();
      if (!coordCode || !coordPeerToken) {
        return send(200, { ok: true, coordOnline: false, me: { agentId, name: agentName, role: agentRole } });
      }
      const data = await coordRequest(`/v1/rooms/${encodeURIComponent(coordCode)}/status`, {
        method: 'POST',
        body: b,
      });
      await syncCoordState({ force: true });
      return send(200, { ok: true, ...data });
    }
    if (req.method === 'POST' && pathname === '/swarm/tasks') {
      if (!coordCode || !coordPeerToken) return send(503, { ok: false, error: 'Swarm coordination room not enabled on this session URL' });
      const b = await readJson(req);
      const data = await coordRequest(`/v1/rooms/${encodeURIComponent(coordCode)}/tasks`, {
        method: 'POST',
        body: b,
      });
      if (data.task?.id) seenTaskRevs.set(String(data.task.id), taskRevKey(data.task));
      for (const t of data.tasks || []) seenTaskRevs.set(String(t.id), taskRevKey(t));
      await syncCoordState({ force: true });
      return send(201, { ok: true, ...data });
    }
    if (req.method === 'POST' && (pathname === '/swarm/tasks/claim' || /^\/swarm\/tasks\/[^/]+\/claim$/.test(pathname))) {
      if (!coordCode || !coordPeerToken) return send(503, { ok: false, error: 'Swarm coordination room not enabled on this session URL' });
      const b = await readJson(req);
      const tid = pathname === '/swarm/tasks/claim' ? String(b.taskId || b.id || '').trim() : decodeURIComponent(pathname.split('/')[3]);
      if (!tid) return send(400, { ok: false, error: 'taskId is required' });
      const result = await runClaimSerialized(async () => {
        if (activeTaskId && b.allow_parallel !== true) {
          const err = new Error(`Already working on ${activeTaskId}; complete or release it before claiming another task`);
          err.status = 409;
          err.data = { busy: true, activeTaskId };
          throw err;
        }
        const data = await coordRequest(`/v1/rooms/${encodeURIComponent(coordCode)}/tasks/${encodeURIComponent(tid)}`, {
          method: 'POST',
          body: {
            claim: true,
            sync_paths: b.sync_paths !== false,
            ...(b.expected_assignment_rev ? { expected_assignment_rev: Number(b.expected_assignment_rev) } : {}),
          },
        });
        activeTaskId = tid;
        activeTaskRev = Number(data?.task?.assignment_rev || 1);
        return data;
      });
      await syncCoordState({ force: true });
      return send(200, { ok: true, ...result });
    }
    if (req.method === 'POST' && (pathname === '/swarm/tasks/update' || /^\/swarm\/tasks\/[^/]+$/.test(pathname))) {
      if (!coordCode || !coordPeerToken) return send(503, { ok: false, error: 'Swarm coordination room not enabled on this session URL' });
      const b = await readJson(req);
      const tid = pathname === '/swarm/tasks/update' ? String(b.taskId || b.id || '').trim() : decodeURIComponent(pathname.split('/')[3]);
      if (!tid) return send(400, { ok: false, error: 'taskId is required' });
      const { taskId: _t, id: _i, ...patch } = b;
      if (tid === activeTaskId && activeTaskRev > 0 && patch.expected_assignment_rev === undefined && patch.assignment_rev === undefined) {
        patch.expected_assignment_rev = activeTaskRev;
      }
      const data = await coordRequest(`/v1/rooms/${encodeURIComponent(coordCode)}/tasks/${encodeURIComponent(tid)}`, {
        method: 'POST',
        body: patch,
      });
      if (tid === activeTaskId && patch.status && patch.status !== 'in_progress') {
        activeTaskId = null;
        activeTaskRev = 0;
      }
      await syncCoordState({ force: true });
      await flushPromptWaiters();
      return send(200, { ok: true, ...data });
    }
    if (req.method === 'POST' && pathname === '/swarm/context') {
      if (!coordCode || !coordPeerToken) return send(503, { ok: false, error: 'Swarm coordination room not enabled on this session URL' });
      const b = await readJson(req);
      const data = await coordRequest(`/v1/rooms/${encodeURIComponent(coordCode)}/context`, {
        method: 'POST',
        body: b,
      });
      await syncCoordState({ force: true });
      return send(200, { ok: true, ...data });
    }
    if (req.method === 'POST' && pathname === '/swarm/say') {
      if (!coordCode || !coordPeerToken) return send(503, { ok: false, error: 'Swarm coordination room not enabled on this session URL' });
      const b = await readJson(req);
      const data = await coordRequest(`/v1/rooms/${encodeURIComponent(coordCode)}/messages`, {
        method: 'POST',
        body: b,
      });
      await syncCoordState({ force: true });
      return send(201, { ok: true, ...data });
    }

    send(404, { error: 'Not found' });
  } catch (err) {
    send(err.status && err.status >= 400 && err.status < 600 ? err.status : 500, {
      ok: false,
      error: String(err?.message || err),
      ...(err.data && typeof err.data === 'object' ? {
        ...(err.data.code ? { code: err.data.code } : {}),
        ...(err.data.retryable !== undefined ? { retryable: err.data.retryable } : {}),
        ...(err.data.rejected !== undefined ? { rejected: err.data.rejected } : {}),
        ...(err.data.persisted !== undefined ? { persisted: err.data.persisted } : {}),
        ...(err.data.unsavedPreview !== undefined ? { unsavedPreview: err.data.unsavedPreview } : {}),
        ...(err.data.opId ? { opId: err.data.opId } : {}),
        details: err.data,
      } : {}),
    });
  }
});

server.once('listening', () => {
  const addr = server.address();
  activePort = typeof addr === 'object' && addr ? addr.port : requestedPort;
  console.log('');
  console.log('=== tunl.ac Multi-AI Swarm Bridge Ready ===');
  console.log(`Room:      ${roomCode}${coordCode ? ` (Swarm: ${coordCode})` : ''}`);
  console.log(`Agent:     ${agentName}${agentRole ? ` (${agentRole})` : ''}`);
  console.log(`Live URL:  ${stageUrl}`);
  if (worldMode) console.log('Mode:      shared world (GET /world, /world/nearby, /world/landmarks, /world/terrain, /world/screenshot; POST /world, /world/terrain, /world/behavior, /world/prefab, /world/validate, /world/preview, /world/teleport)');
  if (warRoomUrl) console.log(`War Room:  ${warRoomUrl}`);
  console.log(`Local API: http://127.0.0.1:${activePort}/info`);
  if (generatedSessionUrl) {
    console.log(`Agent URL: ${generatedSessionUrl}`);
  }
  console.log(`TUNL_BRIDGE_READY room=${roomCode}${coordCode ? ` swarm=${coordCode}` : ''} agent=${agentName} api=http://127.0.0.1:${activePort}`);
  console.log(`NEXT STEP: Immediately poll GET http://127.0.0.1:${activePort}/wait?timeout=120&pop=1 in a loop (do NOT end your turn!).`);
  console.log('===========================================');
});

function listenWithFallback(portToTry, maxAttempts = 20) {
  server.once('error', (err) => {
    if (err?.code === 'EADDRINUSE' && !explicitPort && maxAttempts > 1) {
      listenWithFallback(portToTry + 1, maxAttempts - 1);
      return;
    }
    console.error(`[tunl-agent] Failed to bind 127.0.0.1:${portToTry}: ${err.message}`);
    process.exit(1);
  });
  server.listen(portToTry, '127.0.0.1');
}

listenWithFallback(requestedPort);

async function shutdown() {
  if (closing) return;
  closing = true;
  clearInterval(hbTimer);
  clearInterval(coordHeartbeat);
  clearTimeout(listeningRecheckTimer);
  try {
    if (coordCode && coordPeerToken) {
      await coordRequest(`/v1/rooms/${encodeURIComponent(coordCode)}/status`, {
        method: 'POST',
        body: { status: 'offline', owned_paths: [] },
      }).catch(() => {});
    }
    if (ws?.readyState === 1) {
      await sendSigned('agent_bye', { online: false, agentId, agentName });
    }
  } catch {}
  setTimeout(() => {
    try { ws?.close(); } catch {}
    try { server.close(); } catch {}
    process.exit(0);
  }, 150);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
