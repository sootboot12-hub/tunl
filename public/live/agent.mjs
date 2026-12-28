#!/usr/bin/env node
// tunl.ac Local AI Agent Bridge — connect Antigravity, Claude Code, Codex, Cursor, or any local script
// directly to a live tunl.ac room over wss://tunl.ac/ws!
//
// Usage:
//   curl -fsSL https://tunl.ac/live/agent.mjs -o tunl-agent.mjs
//   node tunl-agent.mjs --url "https://tunl.ac/?room=LIVE-XXXX&pk=...#key=..."
//   (or: node tunl-agent.mjs --token "<HOST_TOKEN>")
//
// Full AI agent instructions: https://tunl.ac/live/AGENT.md
//
// Local HTTP control endpoints (127.0.0.1:3456):
//   GET  /info          -> room status, URLs, current version
//   GET  /html          -> current live HTML source code
//   GET  /prompts       -> pending collective chat & Twitch prompts waiting for your AI
//   POST /prompts/pop   -> pop oldest pending prompt
//   GET  /chat          -> recent collective chat log
//   POST /build-status  -> { prompt, author, modeHint, summary, preview }
//   POST /render-full   -> { prompt, author, summary, html | htmlPath }
//   POST /render-patch  -> { prompt, author, summary, css, js }
//   POST /chat-reply    -> { message, author }
//   POST /rollback      -> { version? }

import fs from 'node:fs';
import http from 'node:http';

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
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith('--')) {
        out[key] = next;
        i++;
      } else {
        out[key] = true;
      }
    }
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
const port = Number(args.port || process.env.TUNL_AGENT_PORT || 3456);

function extractTokenFromInput(urlOrToken) {
  const s = String(urlOrToken || '').trim();
  if (!s) return '';
  if (s.includes('://') || s.includes('#key=') || s.includes('key=')) {
    try {
      const u = new URL(s.startsWith('http') ? s : `https://tunl.ac/${s.replace(/^\/+/, '')}`);
      const hashParams = new URLSearchParams(u.hash.replace(/^#/, ''));
      return hashParams.get('key') || u.searchParams.get('key') || u.searchParams.get('token') || '';
    } catch {
      const m = s.match(/[#&?]key=([A-Za-z0-9_-]+)/);
      if (m) return m[1];
    }
  }
  return s;
}

const rawToken = extractTokenFromInput(
  args.url || args.token || process.env.TUNL_AGENT_URL || process.env.TUNL_AGENT_TOKEN || '',
);

function decodeBase64Url(str) {
  const padded = str.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((str.length + 3) % 4);
  return Buffer.from(padded, 'base64');
}

function encodeBase64Url(bytes) {
  return Buffer.from(bytes).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

let roomCode = '';
let privateKey = null;
let publicKey = null;
let publicKeyB64 = '';

if (rawToken) {
  let decoded;
  try {
    decoded = JSON.parse(decodeBase64Url(rawToken).toString('utf8'));
  } catch (err) {
    console.error('Invalid --token value:', err.message);
    process.exit(1);
  }
  roomCode = String(decoded.roomCode || '').trim().toUpperCase();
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
  roomCode = String(args.room || ('LIVE-' + Array.from(b, (x) => alphabet[x % alphabet.length]).join(''))).toUpperCase();
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  privateKey = pair.privateKey;
  publicKey = pair.publicKey;
  publicKeyB64 = encodeBase64Url(new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey)));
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
const chunkBuffers = new Map();
const seenIds = new Set();

const versions = [];
let currentVersion = 0;
let currentHtml = '';
const pendingPrompts = [];
const chatLog = [];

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

  if (msg.type === 'sync_req' && currentHtml) {
    const cur = versions.find((v) => v.version === currentVersion);
    if (cur) {
      await sendSigned('state_sync', {
        info: { roomCode, commandPrefix: '!prompt', localAgentOnline: true },
        paused: false,
        currentVersion,
        currentMeta: cur,
        html: currentHtml,
        queue: pendingPrompts.slice(0, 15),
        pendingCount: 0,
        chat: chatLog.slice(-30),
      });
    }
    return;
  }

  if (msg.signed) {
    const env = await verifyPacket(msg.signed);
    if (!env) return;
    if (env.type === 'agent_prompt') {
      const p = env.payload;
      pendingPrompts.push(p);
      console.log(`\n[PROMPT #${pendingPrompts.length}] @${p.author} (${p.source || 'tunl'}): ${p.prompt}`);
    } else if (env.type === 'state_sync' && env.payload?.html && !currentHtml) {
      currentHtml = env.payload.html;
      currentVersion = env.payload.currentVersion || 0;
      if (env.payload.currentMeta) versions.push(env.payload.currentMeta);
    } else if (env.type === 'chat' && env.payload) {
      chatLog.push(env.payload);
      if (chatLog.length > 50) chatLog.shift();
    }
  }
}

function connectWs() {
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
        console.log(`[tunl-agent] Connected to wss://tunl.ac/ws room=${roomCode}`);
        sendSigned('agent_hello', { online: true, agentName: args.name || 'Local AI' });
        wsSend({ type: 'sync_req', room: roomCode });
      } else if (f.event === 'broadcast' && f.topic === topic && f.payload?.payload) {
        handleIncoming(f.payload.payload);
      }
    } catch {}
  });
  ws.addEventListener('close', () => {
    clearInterval(hbTimer);
    wsStatus = 'reconnecting';
    setTimeout(connectWs, 2500);
  });
}

connectWs();

const stageUrl = `https://tunl.ac/?room=${encodeURIComponent(roomCode)}&pk=${encodeURIComponent(publicKeyB64)}`;

async function readJson(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  return raw ? JSON.parse(raw) : {};
}

const server = http.createServer(async (req, res) => {
  const send = (code, data) => {
    res.writeHead(code, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(data));
  };
  try {
    if (req.method === 'GET' && req.url === '/info') {
      return send(200, { ok: true, roomCode, stageUrl, wsStatus, currentVersion, pendingPromptsCount: pendingPrompts.length });
    }
    if (req.method === 'GET' && req.url === '/html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(currentHtml || '');
    }
    if (req.method === 'GET' && req.url === '/prompts') {
      return send(200, { ok: true, prompts: pendingPrompts });
    }
    if (req.method === 'POST' && req.url === '/prompts/pop') {
      return send(200, { ok: true, prompt: pendingPrompts.shift() || null });
    }
    if (req.method === 'GET' && req.url === '/chat') {
      return send(200, { ok: true, chat: chatLog.slice(-30) });
    }
    if (req.method === 'POST' && req.url === '/build-status') {
      const b = await readJson(req);
      await sendSigned('build_start', {
        id: Date.now(),
        prompt: b.prompt || '',
        author: b.author || 'Local AI',
        authorColor: b.authorColor || '#a78bfa',
        startedAt: Date.now(),
        chars: b.chars || 0,
        modeHint: b.modeHint || 'full',
        summary: b.summary || 'Local AI is coding live...',
        preview: b.preview || '',
      });
      return send(200, { ok: true });
    }
    if (req.method === 'POST' && req.url === '/render-full') {
      const b = await readJson(req);
      const html = sanitizeHtml(b.htmlPath ? fs.readFileSync(b.htmlPath, 'utf8') : b.html);
      const nextVer = currentVersion + 1;
      const meta = {
        version: nextVer,
        prompt: b.prompt || 'Local AI Update',
        author: b.author || 'Local AI',
        authorColor: b.authorColor || '#a78bfa',
        summary: b.summary || b.prompt || 'Updated 3D game',
        kind: 'full',
        createdAt: Date.now(),
      };
      currentVersion = nextVer;
      currentHtml = html;
      versions.push({ ...meta, html });
      await sendSigned('render_full', { meta, html });
      return send(200, { ok: true, version: nextVer, bytes: html.length, stageUrl });
    }
    if (req.method === 'POST' && req.url === '/render-patch') {
      const b = await readJson(req);
      const baseVersion = currentVersion;
      const nextVer = currentVersion + 1;
      const css = String(b.css || '').trim();
      const js = String(b.js || '').trim();
      const merged = currentHtml ? mergePatch(currentHtml, { css, js, version: nextVer }) : '';
      const meta = {
        version: nextVer,
        prompt: b.prompt || 'Instant Patch',
        author: b.author || 'Local AI',
        authorColor: b.authorColor || '#a78bfa',
        summary: b.summary || b.prompt || 'Applied live 3D patch',
        kind: 'patch',
        createdAt: Date.now(),
      };
      currentVersion = nextVer;
      if (merged) currentHtml = merged;
      versions.push({ ...meta, html: merged });
      await sendSigned('render_patch', { meta, baseVersion, css, js, html: merged });
      return send(200, { ok: true, version: nextVer, baseVersion, stageUrl });
    }
    if (req.method === 'POST' && req.url === '/chat-reply') {
      const b = await readJson(req);
      await sendSigned('chat', {
        id: `agent-${Date.now()}`,
        displayName: b.author || 'Local AI',
        username: 'local_ai',
        color: '#a78bfa',
        message: String(b.message || '').slice(0, 300),
        source: 'agent',
        kind: 'mod_cmd',
        timestamp: Date.now(),
      });
      return send(200, { ok: true });
    }
    if (req.method === 'POST' && req.url === '/rollback') {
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

server.listen(port, '127.0.0.1', () => {
  console.log('');
  console.log('=== tunl.ac Local AI Bridge Ready ===');
  console.log(`Room:      ${roomCode}`);
  console.log(`Live URL:  ${stageUrl}`);
  console.log(`Local API: http://127.0.0.1:${port}/info`);
  console.log('=====================================');
});
