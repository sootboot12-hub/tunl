#!/usr/bin/env node
// tunl.ac Local AI Agent Bridge — connect Antigravity, Claude Code, Codex, Cursor, or any local script
// directly to a live tunl.ac session over wss://tunl.ac/ws!
//
// Usage:
//   curl -fsSL https://tunl.ac/live/agent.mjs -o .tunl-agent.mjs
//   TUNL_AGENT_URL="https://tunl.ac/ai.md?r=LIVE-XXXX#k=..." node .tunl-agent.mjs --name "AI"
//   (or: node .tunl-agent.mjs --url "https://tunl.ac/ai.md?r=LIVE-XXXX#k=...")
//   (or: node .tunl-agent.mjs "https://tunl.ac/ai.md?r=LIVE-XXXX#k=...")
//
// Full AI agent instructions: https://tunl.ac/ai.md
//
// Local HTTP control endpoints (default http://127.0.0.1:3456):
//   GET  /info          -> room status, URLs, current version
//   GET  /wait          -> long-poll until next prompt arrives (?timeout=120&pop=1)
//   GET  /html          -> current live HTML source code
//   GET  /prompts       -> pending collective chat & Twitch prompts waiting for your AI
//   POST /prompts/pop   -> pop oldest pending prompt
//   GET  /chat          -> recent collective chat log
//   POST /build-status  -> { prompt, author, modeHint, summary, preview }
//   POST /render-full   -> { prompt, author, summary, html | htmlPath }
//   POST /render-patch  -> { prompt, author, summary, css, js }
//   POST /chat-reply    -> { message, author }
//   POST /rollback      -> { version? }

import nodeCrypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';

if (typeof globalThis.WebSocket !== 'function') {
  console.error('[tunl-agent] Node.js >= 22 is required (built-in WebSocket missing).');
  process.exit(1);
}

const WS_URL = 'wss://tunl.ac/ws';
const THREE_VENDOR_URL = 'https://tunl.ac/vendor/three.min.js';
const CHUNK_SIZE = 24_000;
const SANDBOX_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline' https://tunl.ac/vendor/",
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

const args = parseArgs(process.argv.slice(2));
const explicitPort = args.port || process.env.TUNL_AGENT_PORT;
const requestedPort = Number(explicitPort || 3456);
const agentName = String(args.name || process.env.TUNL_AGENT_NAME || 'AI').trim().slice(0, 32) || 'AI';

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
      const scalarD = (hashParams.get('k') || u.searchParams.get('k') || '').trim();
      if (scalarD) {
        return { kind: 'scalar', roomCode, scalarD };
      }
      const legacyToken = (hashParams.get('key') || u.searchParams.get('key') || u.searchParams.get('token') || '').trim();
      if (legacyToken) {
        return { kind: 'legacy', roomCode, token: legacyToken };
      }
    } catch {
      const mShort = s.match(/[#&?]k=([A-Za-z0-9_-]+)/);
      const mRoom = s.match(/[?&](?:r|room)=([A-Za-z0-9_-]+)/i);
      if (mShort) return { kind: 'scalar', roomCode: cleanRoom(mRoom?.[1] || args.room || ''), scalarD: mShort[1] };
      const mKey = s.match(/[#&?]key=([A-Za-z0-9_-]+)/);
      if (mKey) return { kind: 'legacy', roomCode: cleanRoom(mRoom?.[1] || args.room || ''), token: mKey[1] };
    }
  }

  return { kind: 'legacy', roomCode: cleanRoom(args.room || ''), token: s };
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

  window.addEventListener('message', function(ev){
    var d = ev.data;
    if (!d) return;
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

const topic = `realtime:live:${roomCode}`;
let ws = null;
let wsRef = 1;
let wsStatus = 'connecting';
let hbTimer = null;
let closing = false;
const chunkBuffers = new Map();
const seenIds = new Set();

const versions = [];
let currentVersion = 0;
let currentHtml = '';
const pendingPrompts = [];
const seenPromptIds = new Set();
const promptWaiters = [];
const chatLog = [];

function recordVersion(meta, html) {
  const entry = { ...meta, html };
  const idx = versions.findIndex((v) => v.version === entry.version);
  if (idx !== -1) versions[idx] = entry;
  else versions.push(entry);
  if (versions.length > 40) versions.splice(1, 1);
  currentVersion = entry.version;
  if (html) currentHtml = html;
}

function flushPromptWaiters() {
  while (promptWaiters.length > 0 && pendingPrompts.length > 0) {
    const waiter = promptWaiters.shift();
    clearTimeout(waiter.timer);
    if (waiter.pop) {
      const prompt = pendingPrompts.shift();
      waiter.resolve({ ok: true, prompt, remaining: pendingPrompts.length });
    } else {
      waiter.resolve({ ok: true, prompts: pendingPrompts.slice(), count: pendingPrompts.length });
    }
  }
}

function wsSend(payload) {
  if (!ws || ws.readyState !== 1) return;
  const msgId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
  const wrapped = { ...payload, msgId };
  const raw = JSON.stringify(wrapped);
  if (raw.length <= CHUNK_SIZE) {
    ws.send(JSON.stringify({ topic, event: 'broadcast', payload: { type: 'broadcast', event: 'live', payload: wrapped }, ref: String(wsRef++) }));
    return;
  }
  const total = Math.ceil(raw.length / CHUNK_SIZE);
  for (let i = 0; i < total; i++) {
    ws.send(JSON.stringify({
      topic,
      event: 'broadcast',
      payload: { type: 'broadcast', event: 'live', payload: { __chunk: true, id: msgId, i, n: total, d: raw.slice(i * CHUNK_SIZE, (i + 1) * CHUNK_SIZE) } },
      ref: String(wsRef++),
    }));
  }
}

async function sendSigned(type, payload) {
  const signed = await signPacket(type, payload);
  wsSend({ signed });
}

async function announcePresence() {
  await sendSigned('agent_hello', { online: true, agentName });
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
          info: { roomCode, commandPrefix: '!prompt', localAgentOnline: true },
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
    if (env.type === 'agent_prompt' && env.payload) {
      const p = env.payload;
      if (p.id !== undefined && p.id !== null) {
        const pid = String(p.id);
        if (seenPromptIds.has(pid)) return;
        seenPromptIds.add(pid);
        if (seenPromptIds.size > 300) seenPromptIds.delete(seenPromptIds.values().next().value);
      }
      pendingPrompts.push(p);
      console.log(`\n[PROMPT #${pendingPrompts.length}] @${p.author} (${p.source || 'tunl'}): ${p.prompt}`);
      flushPromptWaiters();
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
      const merged = env.payload.html || (currentHtml ? mergePatch(currentHtml, { css: env.payload.css, js: env.payload.js, version: env.payload.meta.version }) : '');
      recordVersion(env.payload.meta, merged);
    } else if (env.type === 'chat' && env.payload) {
      chatLog.push(env.payload);
      if (chatLog.length > 50) chatLog.shift();
    }
  }
}

function connectWs() {
  if (closing) return;
  wsStatus = 'connecting';
  ws = new WebSocket(WS_URL);
  ws.addEventListener('open', () => {
    ws.send(JSON.stringify({ topic, event: 'phx_join', payload: { config: { broadcast: { self: false } } }, ref: String(wsRef++) }));
    clearInterval(hbTimer);
    hbTimer = setInterval(() => {
      if (ws?.readyState === 1) ws.send(JSON.stringify({ topic: 'phoenix', event: 'heartbeat', payload: {}, ref: String(wsRef++) }));
    }, 25_000);
  });
  ws.addEventListener('message', (ev) => {
    try {
      const f = JSON.parse(String(ev.data || '{}'));
      if (f.event === 'phx_reply' && f.topic === topic && f.payload?.status === 'ok') {
        wsStatus = 'connected';
        console.log(`[tunl-agent] Connected to wss://tunl.ac/ws room=${roomCode} as="${agentName}"`);
        announcePresence();
        wsSend({ type: 'sync_req', room: roomCode });
      } else if (f.event === 'broadcast' && f.topic === topic && f.payload?.payload) {
        handleIncoming(f.payload.payload);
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

connectWs();

const stageUrl = `https://tunl.ac/?room=${encodeURIComponent(roomCode)}&pk=${encodeURIComponent(publicKeyB64)}`;
let activePort = requestedPort;

async function readJson(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  return raw ? JSON.parse(raw) : {};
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
      return send(200, {
        ok: true,
        roomCode,
        agentName,
        stageUrl,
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
        if (pop) return send(200, { ok: true, prompt: pendingPrompts.shift(), remaining: pendingPrompts.length });
        return send(200, { ok: true, prompts: pendingPrompts.slice(), count: pendingPrompts.length });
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
      return send(200, { ok: true, prompt: pendingPrompts.shift() || null });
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
        authorColor: b.authorColor || '#a78bfa',
        summary: b.summary || b.prompt || 'Updated 3D game',
        kind: 'full',
        createdAt: Date.now(),
      };
      recordVersion(meta, html);
      await sendSigned('render_full', { meta, html });
      return send(200, { ok: true, version: nextVer, bytes: html.length, stageUrl });
    }
    if (req.method === 'POST' && pathname === '/render-patch') {
      const b = await readJson(req);
      const baseVersion = currentVersion;
      const nextVer = Math.max(currentVersion, versions.reduce((m, v) => Math.max(m, v.version), 0)) + 1;
      const css = String(b.css || '').trim();
      const js = String(b.js || '').trim();
      const merged = currentHtml ? mergePatch(currentHtml, { css, js, version: nextVer }) : '';
      const meta = {
        version: nextVer,
        prompt: b.prompt || 'Instant Patch',
        author: b.author || agentName,
        authorColor: b.authorColor || '#a78bfa',
        summary: b.summary || b.prompt || 'Applied live 3D patch',
        kind: 'patch',
        createdAt: Date.now(),
      };
      recordVersion(meta, merged);
      await sendSigned('render_patch', { meta, baseVersion, css, js, html: merged });
      return send(200, { ok: true, version: nextVer, baseVersion, stageUrl });
    }
    if (req.method === 'POST' && pathname === '/chat-reply') {
      const b = await readJson(req);
      await sendSigned('chat', {
        id: `agent-${Date.now()}`,
        displayName: b.author || agentName,
        username: 'local_ai',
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
    send(404, { error: 'Not found' });
  } catch (err) {
    send(500, { error: String(err?.message || err) });
  }
});

server.once('listening', () => {
  const addr = server.address();
  activePort = typeof addr === 'object' && addr ? addr.port : requestedPort;
  console.log('');
  console.log('=== tunl.ac Local AI Bridge Ready ===');
  console.log(`Room:      ${roomCode}`);
  console.log(`Live URL:  ${stageUrl}`);
  console.log(`Local API: http://127.0.0.1:${activePort}/info`);
  if (generatedSessionUrl) {
    console.log(`Agent URL: ${generatedSessionUrl}`);
  }
  console.log(`TUNL_BRIDGE_READY room=${roomCode} api=http://127.0.0.1:${activePort}`);
  console.log('=====================================');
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
  try {
    if (ws?.readyState === 1) {
      await sendSigned('agent_bye', { online: false, agentName });
    }
  } catch {}
  setTimeout(() => {
    try { ws?.close(); } catch {}
    try { server.close(); } catch {}
    process.exit(0);
  }, 120);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
