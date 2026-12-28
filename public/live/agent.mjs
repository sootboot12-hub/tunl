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
      const scalarD = (hashParams.get('k') || u.searchParams.get('k') || '').trim();
      if (scalarD) {
        return { kind: 'scalar', roomCode, scalarD, coordCode, coordJoinKey };
      }
      const legacyToken = (hashParams.get('key') || u.searchParams.get('key') || u.searchParams.get('token') || '').trim();
      if (legacyToken) {
        return { kind: 'legacy', roomCode, token: legacyToken, coordCode, coordJoinKey };
      }
    } catch {
      const mShort = s.match(/[#&?]k=([A-Za-z0-9_-]+)/);
      const mRoom = s.match(/[?&](?:r|room)=([A-Za-z0-9_-]+)/i);
      const mCoord = s.match(/[#&?]c=([A-Za-z0-9_-]+)/i);
      const mJoin = s.match(/[#&?]j=([A-Za-z0-9_-]+)/i);
      const coordCode = cleanRoom(mCoord?.[1] || args.coord || '');
      const coordJoinKey = (mJoin?.[1] || args['join-key'] || '').trim();
      if (mShort) return { kind: 'scalar', roomCode: cleanRoom(mRoom?.[1] || args.room || ''), scalarD: mShort[1], coordCode, coordJoinKey };
      const mKey = s.match(/[#&?]key=([A-Za-z0-9_-]+)/);
      if (mKey) return { kind: 'legacy', roomCode: cleanRoom(mRoom?.[1] || args.room || ''), token: mKey[1], coordCode, coordJoinKey };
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
const seenTaskIds = new Set();
const livePeers = new Map(); // agentId -> { agentId, agentName, role, lastSeen }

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
      coordLatestSeq = Number(res.state.latest_seq || 0);
      for (const t of res.state.tasks || []) seenTaskIds.add(String(t.id));
    }
    coordOnline = true;
    coordLastSyncAt = Date.now();
    console.log(`[tunl-agent] Joined swarm coord room=${coordCode} as="${agentName}"${agentRole ? ` role="${agentRole}"` : ''} peers=${(coordSnapshot.peers || []).length}`);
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
      const snap = await coordRequest(`/v1/rooms/${encodeURIComponent(coordCode)}/state?limit=80`, {
        method: 'GET',
      });
      const prevSeq = coordLatestSeq;
      coordSnapshot = snap;
      coordOnline = true;
      coordLastSyncAt = Date.now();
      coordLatestSeq = Math.max(coordLatestSeq, Number(snap.latest_seq || 0));

      // Surface newly created open tasks (from peer agents or host) addressed to us or unassigned
      let hasNewTask = false;
      for (const t of snap.tasks || []) {
        const tid = String(t.id);
        if (seenTaskIds.has(tid)) continue;
        seenTaskIds.add(tid);
        if (t.status !== 'open') continue;
        const assignee = String(t.assignee || '').trim();
        if (assignee && assignee.toLowerCase() !== agentName.toLowerCase()) continue;
        // Skip if created by ourselves
        if (String(t.created_by || '').toLowerCase() === agentName.toLowerCase()) continue;
        // Skip if already in pendingPrompts by taskId
        if (pendingPrompts.some((p) => String(p.taskId || '') === tid)) continue;
        pendingPrompts.push({
          id: tid,
          taskId: tid,
          prompt: t.description ? `${t.title}\n${t.description}` : t.title,
          author: t.created_by || 'swarm',
          source: 'swarm',
          targetAgent: assignee || null,
          createdAt: Date.parse(t.created_at || '') || Date.now(),
        });
        hasNewTask = true;
        console.log(`\n[SWARM TASK ${tid}] from @${t.created_by || 'swarm'}: ${t.title}`);
      }

      // Check for new @mentions or peer messages
      const newMsgs = (snap.messages || []).filter((m) => Number(m.seq || 0) > prevSeq && String(m.from_peer || '').toLowerCase() !== agentName.toLowerCase());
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
      return snap;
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

const versions = [];
let currentVersion = 0;
let currentFullVersion = 0;
let currentHtml = '';
const pendingPrompts = [];
const seenPromptIds = new Set();
const promptWaiters = [];
const swarmWaiters = [];
const chatLog = [];

function recordVersion(meta, html) {
  const entry = { ...meta, html };
  const idx = versions.findIndex((v) => v.version === entry.version);
  if (idx !== -1) versions[idx] = entry;
  else versions.push(entry);
  if (versions.length > 40) versions.splice(1, 1);
  currentVersion = entry.version;
  if (entry.kind === 'full') currentFullVersion = entry.version;
  if (html) currentHtml = html;
}

// Atomically claim the next prompt via a2a-relay so two swarm agents never build the same prompt!
async function claimNextPromptAtomically() {
  while (pendingPrompts.length > 0) {
    const p = pendingPrompts.shift();
    if (!p) continue;
    if (p.targetAgent && String(p.targetAgent).toLowerCase() !== agentName.toLowerCase()) {
      continue;
    }
    if (p.taskId && coordCode && coordPeerToken) {
      try {
        const res = await coordRequest(
          `/v1/rooms/${encodeURIComponent(coordCode)}/tasks/${encodeURIComponent(p.taskId)}`,
          { method: 'POST', body: { claim: true } },
        );
        activeTaskId = p.taskId;
        return { ...p, claimed: true, task: res?.task || null };
      } catch (err) {
        if (err.status === 409 || err.status === 404) {
          console.log(`[tunl-agent] Skipped task ${p.taskId} (${err.message})`);
          continue;
        }
        // Transient network error -> fall back to delivering prompt so user isn't blocked
        return p;
      }
    }
    return p;
  }
  return null;
}

let flushingPrompts = false;
async function flushPromptWaiters() {
  if (flushingPrompts) return;
  flushingPrompts = true;
  try {
    while (promptWaiters.length > 0 && pendingPrompts.length > 0) {
      const waiter = promptWaiters[0];
      if (waiter.pop) {
        const claimed = await claimNextPromptAtomically();
        if (!claimed) break;
        promptWaiters.shift();
        clearTimeout(waiter.timer);
        waiter.resolve({ ok: true, prompt: claimed, remaining: pendingPrompts.length });
      } else {
        promptWaiters.shift();
        clearTimeout(waiter.timer);
        waiter.resolve({ ok: true, prompts: pendingPrompts.slice(), count: pendingPrompts.length });
      }
    }
  } finally {
    flushingPrompts = false;
  }
}

function flushSwarmWaiters(payload) {
  while (swarmWaiters.length > 0) {
    const w = swarmWaiters.shift();
    clearTimeout(w.timer);
    w.resolve({
      ok: true,
      ...payload,
      prompts: pendingPrompts.slice(),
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

  return {
    coordCode: coordCode || null,
    coordOnline,
    me: { agentId, name: agentName, role: agentRole, peerId: coordPeerId || null, activeTaskId },
    peers: [...byName.values()],
    tasks: coordSnapshot.tasks || [],
    context: coordSnapshot.context || [],
    conflicts: coordSnapshot.conflicts || [],
    messages: (coordSnapshot.messages || []).slice(-40),
    latest_seq: coordLatestSeq,
  };
}

function wsSend(payload) {
  if (!ws || ws.readyState !== 1) return;
  const msgId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
  const wrapped = { ...payload, msgId };
  const raw = JSON.stringify(wrapped);
  if (raw.length <= CHUNK_SIZE) {
    ws.send(JSON.stringify({ topic: liveTopic, event: 'broadcast', payload: { type: 'broadcast', event: 'live', payload: wrapped }, ref: String(wsRef++) }));
    return;
  }
  const total = Math.ceil(raw.length / CHUNK_SIZE);
  for (let i = 0; i < total; i++) {
    ws.send(JSON.stringify({
      topic: liveTopic,
      event: 'broadcast',
      payload: { type: 'broadcast', event: 'live', payload: { __chunk: true, id: msgId, i, n: total, d: raw.slice(i * CHUNK_SIZE, (i + 1) * CHUNK_SIZE) } },
      ref: String(wsRef++),
    }));
  }
}

async function sendSigned(type, payload) {
  const signed = await signPacket(type, payload);
  wsSend({ signed, pk: publicKeyB64 });
}

async function announcePresence() {
  await sendSigned('agent_hello', {
    online: true,
    agentId,
    agentName,
    role: agentRole,
    coordCode: coordCode || '',
    peerId: coordPeerId || '',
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
    await announcePresence();
    return;
  }

  if (msg.type === 'sync_req') {
    await announcePresence();
    if (currentHtml) {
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
      const p = env.payload;
      if (p.targetAgent && String(p.targetAgent).toLowerCase() !== agentName.toLowerCase()) {
        return;
      }
      if (p.id !== undefined && p.id !== null) {
        const pid = String(p.id);
        if (seenPromptIds.has(pid)) return;
        seenPromptIds.add(pid);
        if (seenPromptIds.size > 300) seenPromptIds.delete(seenPromptIds.values().next().value);
      }
      if (p.taskId) seenTaskIds.add(String(p.taskId));
      pendingPrompts.push(p);
      console.log(`\n[PROMPT #${pendingPrompts.length}] @${p.author} (${p.source || 'tunl'})${p.taskId ? ` [${p.taskId}]` : ''}: ${p.prompt}`);
      await flushPromptWaiters();
      flushSwarmWaiters({ event: 'prompt', prompt: p });
    } else if (env.type === 'state_sync' && env.payload?.html) {
      const incomingVer = Number(env.payload.currentVersion || 0);
      if (!currentHtml || incomingVer > currentVersion) {
        const meta = env.payload.currentMeta || {
          version: incomingVer,
          prompt: 'Synced Stage',
          author: 'tunl',
          summary: 'Synced from room',
          kind: 'full',
          createdAt: Date.now(),
        };
        recordVersion(meta, env.payload.html);
      }
    } else if (env.type === 'render_full' && env.payload?.html && env.payload?.meta) {
      recordVersion(env.payload.meta, env.payload.html);
    } else if (env.type === 'render_patch' && env.payload?.meta) {
      if (currentHtml) {
        const merged = mergePatch(currentHtml, { css: env.payload.css, js: env.payload.js, version: env.payload.meta.version });
        recordVersion(env.payload.meta, merged);
      } else if (env.payload.html) {
        recordVersion(env.payload.meta, env.payload.html);
      } else {
        wsSend({ type: 'sync_req', room: roomCode, pk: publicKeyB64 });
      }
    } else if (env.type === 'chat' && env.payload) {
      chatLog.push(env.payload);
      if (chatLog.length > 50) chatLog.shift();
    }
  }
}

function connectWs() {
  if (closing) return;
  wsStatus = 'connecting';
  const sep = WS_URL.includes('?') ? '&' : '?';
  const shardedWsUrl = /[?&]room=/.test(WS_URL) ? WS_URL : `${WS_URL}${sep}room=live:${encodeURIComponent(roomCode)}`;
  ws = new WebSocket(shardedWsUrl);
  ws.addEventListener('open', () => {
    ws.send(JSON.stringify({ topic: liveTopic, event: 'phx_join', payload: { config: { broadcast: { self: false } } }, ref: String(wsRef++) }));
    if (coordTopic) {
      ws.send(JSON.stringify({ topic: coordTopic, event: 'phx_join', payload: { config: { broadcast: { self: false } } }, ref: String(wsRef++) }));
    }
    clearInterval(hbTimer);
    hbTimer = setInterval(() => {
      if (ws?.readyState === 1) ws.send(JSON.stringify({ topic: 'phoenix', event: 'heartbeat', payload: {}, ref: String(wsRef++) }));
    }, 25_000);
  });
  ws.addEventListener('message', (ev) => {
    try {
      const f = JSON.parse(String(ev.data || '{}'));
      if (f.event === 'phx_reply' && f.topic === liveTopic && f.payload?.status === 'ok') {
        wsStatus = 'connected';
        console.log(`[tunl-agent] Connected to ${WS_URL} room=${roomCode} as="${agentName}"${coordCode ? ` swarm=${coordCode}` : ''}`);
        announcePresence();
        wsSend({ type: 'sync_req', room: roomCode, pk: publicKeyB64 });
      } else if (f.event === 'broadcast' && f.topic === liveTopic && f.payload?.payload) {
        handleIncoming(f.payload.payload);
      } else if (coordTopic && f.event === 'broadcast' && f.topic === coordTopic) {
        syncCoordState();
      }
    } catch {}
  });
  ws.addEventListener('close', () => {
    clearInterval(hbTimer);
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

const stageUrl = `https://tunl.ac/?room=${encodeURIComponent(roomCode)}&pk=${encodeURIComponent(publicKeyB64)}`;
const warRoomUrl = coordCode ? `https://tunl.ac/rooms/?room=${encodeURIComponent(coordCode)}` : '';
let activePort = requestedPort;

async function readJson(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  return raw ? JSON.parse(raw) : {};
}

async function completeTaskIfNeeded(taskId, summary, nextVer) {
  const tid = taskId || activeTaskId;
  if (!tid || !coordCode || !coordPeerToken) return;
  if (tid === activeTaskId) activeTaskId = null;
  try {
    await coordRequest(`/v1/rooms/${encodeURIComponent(coordCode)}/tasks/${encodeURIComponent(tid)}`, {
      method: 'POST',
      body: { status: 'done', result_summary: String(summary || `Live v${nextVer}`).slice(0, 400) },
    });
    await coordRequest(`/v1/rooms/${encodeURIComponent(coordCode)}/status`, {
      method: 'POST',
      body: { status: 'idle', status_note: `Rendered v${nextVer}` },
    });
  } catch {}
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
    if (req.method === 'GET' && pathname === '/info') {
      const swarm = getMergedSwarmSnapshot();
      return send(200, {
        ok: true,
        roomCode,
        agentId,
        agentName,
        role: agentRole,
        stageUrl,
        warRoomUrl: warRoomUrl || null,
        coordCode: coordCode || null,
        coordOnline,
        swarmPeersCount: swarm.peers.filter((p) => p.online).length,
        activeTaskId,
        apiUrl: `http://127.0.0.1:${activePort}`,
        wsStatus,
        currentVersion,
        pendingPromptsCount: pendingPrompts.length,
      });
    }
    if ((req.method === 'GET' || req.method === 'POST') && pathname === '/wait') {
      const timeoutSec = Math.max(1, Math.min(300, Number(parsedUrl.searchParams.get('timeout') || 60)));
      const pop = parsedUrl.searchParams.get('pop') === '1' || parsedUrl.searchParams.get('pop') === 'true';
      if (pendingPrompts.length > 0) {
        if (pop) {
          const claimed = await claimNextPromptAtomically();
          if (claimed) return send(200, { ok: true, prompt: claimed, remaining: pendingPrompts.length });
        } else {
          return send(200, { ok: true, prompts: pendingPrompts.slice(), count: pendingPrompts.length });
        }
      }
      const waiter = {
        pop,
        resolve: (data) => send(200, data),
        timer: null,
      };
      waiter.timer = setTimeout(() => {
        const idx = promptWaiters.indexOf(waiter);
        if (idx !== -1) promptWaiters.splice(idx, 1);
        send(200, { ok: true, timeout: true, prompt: null, prompts: [], count: 0 });
      }, timeoutSec * 1000);
      req.on('close', () => {
        clearTimeout(waiter.timer);
        const idx = promptWaiters.indexOf(waiter);
        if (idx !== -1) promptWaiters.splice(idx, 1);
      });
      promptWaiters.push(waiter);
      return;
    }
    if (req.method === 'GET' && pathname === '/html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(currentHtml || '');
    }
    if (req.method === 'GET' && pathname === '/prompts') {
      return send(200, { ok: true, prompts: pendingPrompts });
    }
    if (req.method === 'POST' && pathname === '/prompts/pop') {
      const prompt = await claimNextPromptAtomically();
      return send(200, { ok: true, prompt });
    }
    if (req.method === 'GET' && pathname === '/chat') {
      return send(200, { ok: true, chat: chatLog.slice(-30) });
    }
    if (req.method === 'POST' && pathname === '/build-status') {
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
      const b = await readJson(req);
      const html = sanitizeHtml(b.htmlPath ? fs.readFileSync(b.htmlPath, 'utf8') : b.html);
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
      recordVersion(meta, html);
      await sendSigned('render_full', { meta, html });
      if (b.keepTaskOpen !== true) await completeTaskIfNeeded(b.taskId, meta.summary, nextVer);
      return send(200, { ok: true, version: nextVer, bytes: html.length, stageUrl });
    }
    if (req.method === 'POST' && pathname === '/render-patch') {
      const b = await readJson(req);
      const baseVersion = currentVersion;
      const baseFullVersion = currentFullVersion;
      const nextVer = Math.max(currentVersion, versions.reduce((m, v) => Math.max(m, v.version), 0)) + 1;
      const css = String(b.css || '').trim();
      const js = String(b.js || '').trim();
      const merged = currentHtml ? mergePatch(currentHtml, { css, js, version: nextVer }) : '';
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
      recordVersion(meta, merged);
      await sendSigned('render_patch', { meta, baseVersion, baseFullVersion, css, js });
      if (b.keepTaskOpen !== true) await completeTaskIfNeeded(b.taskId, meta.summary, nextVer);
      return send(200, { ok: true, version: nextVer, baseVersion, stageUrl });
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
      currentHtml = target.html;
      const { html, ...meta } = target;
      await sendSigned('render_full', { meta, html });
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
      const timeoutSec = Math.max(1, Math.min(300, Number(parsedUrl.searchParams.get('timeout') || 60)));
      if (pendingPrompts.length > 0) {
        return send(200, {
          ok: true,
          event: 'prompt',
          prompts: pendingPrompts.slice(),
          pendingPromptsCount: pendingPrompts.length,
          swarm: getMergedSwarmSnapshot(),
        });
      }
      const waiter = { resolve: (data) => send(200, data), timer: null };
      waiter.timer = setTimeout(() => {
        const idx = swarmWaiters.indexOf(waiter);
        if (idx !== -1) swarmWaiters.splice(idx, 1);
        send(200, { ok: true, timeout: true, prompts: [], pendingPromptsCount: 0, swarm: getMergedSwarmSnapshot() });
      }, timeoutSec * 1000);
      req.on('close', () => {
        clearTimeout(waiter.timer);
        const idx = swarmWaiters.indexOf(waiter);
        if (idx !== -1) swarmWaiters.splice(idx, 1);
      });
      swarmWaiters.push(waiter);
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
      if (data.task?.id) seenTaskIds.add(String(data.task.id));
      for (const t of data.tasks || []) seenTaskIds.add(String(t.id));
      await syncCoordState({ force: true });
      return send(201, { ok: true, ...data });
    }
    if (req.method === 'POST' && (pathname === '/swarm/tasks/claim' || /^\/swarm\/tasks\/[^/]+\/claim$/.test(pathname))) {
      if (!coordCode || !coordPeerToken) return send(503, { ok: false, error: 'Swarm coordination room not enabled on this session URL' });
      const b = await readJson(req);
      const tid = pathname === '/swarm/tasks/claim' ? String(b.taskId || b.id || '').trim() : decodeURIComponent(pathname.split('/')[3]);
      if (!tid) return send(400, { ok: false, error: 'taskId is required' });
      const data = await coordRequest(`/v1/rooms/${encodeURIComponent(coordCode)}/tasks/${encodeURIComponent(tid)}`, {
        method: 'POST',
        body: { claim: true, sync_paths: b.sync_paths !== false },
      });
      activeTaskId = tid;
      await syncCoordState({ force: true });
      return send(200, { ok: true, ...data });
    }
    if (req.method === 'POST' && (pathname === '/swarm/tasks/update' || /^\/swarm\/tasks\/[^/]+$/.test(pathname))) {
      if (!coordCode || !coordPeerToken) return send(503, { ok: false, error: 'Swarm coordination room not enabled on this session URL' });
      const b = await readJson(req);
      const tid = pathname === '/swarm/tasks/update' ? String(b.taskId || b.id || '').trim() : decodeURIComponent(pathname.split('/')[3]);
      if (!tid) return send(400, { ok: false, error: 'taskId is required' });
      const { taskId: _t, id: _i, ...patch } = b;
      const data = await coordRequest(`/v1/rooms/${encodeURIComponent(coordCode)}/tasks/${encodeURIComponent(tid)}`, {
        method: 'POST',
        body: patch,
      });
      if (tid === activeTaskId && (patch.status === 'done' || patch.status === 'review')) activeTaskId = null;
      await syncCoordState({ force: true });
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
      ...(err.data ? { details: err.data } : {}),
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
  if (warRoomUrl) console.log(`War Room:  ${warRoomUrl}`);
  console.log(`Local API: http://127.0.0.1:${activePort}/info`);
  if (generatedSessionUrl) {
    console.log(`Agent URL: ${generatedSessionUrl}`);
  }
  console.log(`TUNL_BRIDGE_READY room=${roomCode}${coordCode ? ` swarm=${coordCode}` : ''} agent=${agentName} api=http://127.0.0.1:${activePort}`);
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
