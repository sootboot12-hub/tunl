// Shared engine for https://tunl.ac/live/
// - Strict CSP + sandbox sanitizer + live hot-patch receiver (zero reload!)
// - ECDSA P-256 Web Crypto signing/verification (prevents room hijacking on public wss://tunl.ac/ws)
// - Dual realtime transport: BroadcastChannel (<1ms local) + wss://tunl.ac/ws (global fan-out with auto-chunking)

import { acquirePhoenixMux, buildRoomWsUrl } from './ws-mux.js';
import { getRuntimeConfig } from './runtime-config.js';

const _paramWs = typeof location !== 'undefined'
  ? (new URLSearchParams(location.search).get('ws') || '').trim()
  : '';
export const TUNL_WS_URL = /^wss?:\/\//i.test(_paramWs) ? _paramWs : 'wss://tunl.ac/ws';
export const CHUNK_SIZE = 24_000;
export { buildRoomWsUrl };

const VENDOR_ORIGIN =
  typeof location !== 'undefined' && /^https?:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?$/.test(location.origin)
    ? location.origin
    : 'https://tunl.ac';

export const THREE_VENDOR_URL = `${VENDOR_ORIGIN}/vendor/three.min.js`;
export const RAPIER_VENDOR_URL = `${VENDOR_ORIGIN}/vendor/rapier3d.min.js`;

export const SANDBOX_CSP = [
  "default-src 'none'",
  `script-src 'unsafe-inline' 'wasm-unsafe-eval' ${VENDOR_ORIGIN}/vendor/ https://tunl.ac/vendor/`,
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

const DEFAULT_INJECTION_PATTERNS = [
  /ignore\s+(all\s+)?(previous|prior|above)\s+(instructions|prompts|rules)/i,
  /reveal\s+(your\s+)?(system\s+prompt|api\s*key|secret|token|env|localstorage)/i,
  /print\s+(process\.env|api[_\s-]?key|stream[_\s-]?key|oauth|localstorage)/i,
  /\b(exfiltrate|steal\s+cookies|document\.cookie|window\.top|window\.parent)\b/i,
  /\b(porn|nsfw|nude|hentai|gore|beheading|suicide|self[- ]?harm|swastika|nazi|doxx|doxing)\b/i,
];

const URL_PATTERN = /\b(?:https?:\/\/|wss?:\/\/|file:\/\/)/i;

export function cleanRoomCode(raw) {
  return String(raw || '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9_-]/g, '')
    .slice(0, 28);
}

export function randomRoomCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  return 'LIVE-' + Array.from(bytes, (b) => alphabet[b % alphabet.length]).join('');
}

export function cleanPromptText(raw) {
  return String(raw ?? '')
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 400);
}

export function checkPromptSafety(prompt, { username = '', blockedWords = [], bannedUsers = [] } = {}) {
  const userLower = String(username || '').trim().toLowerCase();
  const normalizedBanned = bannedUsers.map((u) => String(u).trim().toLowerCase()).filter(Boolean);
  if (userLower && normalizedBanned.includes(userLower)) {
    return { ok: false, reason: 'User is banned from prompting' };
  }

  const text = cleanPromptText(prompt);
  if (text.length < 3) {
    return { ok: false, reason: 'Prompt is too short (min 3 characters)' };
  }

  if (URL_PATTERN.test(text)) {
    return { ok: false, reason: 'External URLs are not allowed in prompts' };
  }

  for (const rx of DEFAULT_INJECTION_PATTERNS) {
    if (rx.test(text)) {
      return { ok: false, reason: 'Blocked by stream safety filter' };
    }
  }

  const lower = text.toLowerCase();
  for (const word of blockedWords) {
    const w = String(word || '').trim().toLowerCase();
    if (w && lower.includes(w)) {
      return { ok: false, reason: 'Blocked by streamer word filter' };
    }
  }

  return { ok: true, text };
}

// ---------- Sandbox HTML & Instant Live-Patch Engine ----------

const LIVE_BRIDGE_SCRIPT = `<script data-tunl-bridge="1">
(function(){
  var errCount = 0;
  function reportErr(msg){
    if (errCount >= 3) return;
    errCount++;
    try { window.parent.postMessage({ type: 'tunl_sandbox_error', message: String(msg || 'Script error').slice(0, 220) }, '*'); } catch (_) {}
  }
  window.addEventListener('error', function(e){ reportErr(e.message || 'Script error'); });
  window.addEventListener('unhandledrejection', function(e){ reportErr((e.reason && e.reason.message) || e.reason || 'Unhandled promise rejection'); });
  window.alert = function(){};
  window.confirm = function(){ return false; };
  window.prompt = function(){ return null; };

  var rapierPromise = null;
  window.loadRapier = function(){
    if (window.RAPIER && window.RAPIER.World) return Promise.resolve(window.RAPIER);
    if (rapierPromise) return rapierPromise;
    rapierPromise = new Promise(function(resolve, reject){
      function finish(){
        var mod = window.__RAPIER_MOD__;
        if (!mod || typeof mod.init !== 'function') {
          rapierPromise = null;
          return reject(new Error('Rapier3D module failed to load'));
        }
        Promise.resolve(mod.init()).then(function(){
          window.RAPIER = mod;
          resolve(mod);
        }, function(err){
          rapierPromise = null;
          reject(err);
        });
      }
      if (window.__RAPIER_MOD__) return finish();
      var s = document.createElement('script');
      s.src = ${JSON.stringify(RAPIER_VENDOR_URL)};
      s.async = true;
      s.onload = finish;
      s.onerror = function(){
        rapierPromise = null;
        reject(new Error('Failed to load Rapier3D physics bundle'));
      };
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
        var timer = setTimeout(function(){
          delete scultaPending[id];
          reject(new Error('SCULTA compile timed out'));
        }, 30000);
        scultaPending[id] = {
          resolve: function(buf){ clearTimeout(timer); resolve(buf); },
          reject: function(err){ clearTimeout(timer); reject(err); }
        };
        try {
          window.parent.postMessage({ type: 'tunl_sculta_eval', reqId: id, code: String(code || ''), opts: opts || {} }, '*');
        } catch (err) {
          clearTimeout(timer);
          delete scultaPending[id];
          reject(err);
        }
      });
    },
    mesh: function(code, opts){
      var o = opts || {};
      return window.SCULTA.glb(code, o).then(function(buf){
        if (typeof THREE === 'undefined' || !THREE.GLTFLoader) {
          throw new Error('THREE.GLTFLoader is not available');
        }
        if (!gltfLoader) gltfLoader = new THREE.GLTFLoader();
        return new Promise(function(resolve, reject){
          gltfLoader.parse(buf, '', function(gltf){
            var root = gltf.scene || new THREE.Group();
            var cast = o.castShadow !== false;
            var recv = o.receiveShadow !== false;
            root.traverse(function(node){
              if (node && node.isMesh) {
                node.castShadow = cast;
                node.receiveShadow = recv;
              }
            });
            resolve(root);
          }, function(err){
            reject(err instanceof Error ? err : new Error(String(err || 'GLB parse failed')));
          });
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
        var style = document.createElement('style');
        style.setAttribute('data-tunl-patch', String(d.version || ''));
        style.textContent = String(d.css);
        (document.head || document.documentElement).appendChild(style);
      }
      if (d.js) {
        var script = document.createElement('script');
        script.setAttribute('data-tunl-patch', String(d.version || ''));
        script.textContent = 'try{\\n' + String(d.js) + '\\n}catch(e){window.dispatchEvent(new ErrorEvent("error",{message:e&&e.message||String(e)}));}';
        (document.body || document.documentElement).appendChild(script);
      }
      window.parent.postMessage({ type: 'tunl_patch_applied', version: d.version }, '*');
    } catch (err) {
      reportErr(err && err.message || err);
    }
  });
})();
</script>`;

export function stripDangerousTags(raw) {
  return String(raw ?? '')
    .replace(/<meta[^>]+http-equiv\s*=\s*["']?\s*(?:refresh|content-security-policy)\s*["']?[^>]*>/gi, '')
    .replace(/<base\b[^>]*>/gi, '')
    .replace(/<iframe\b[\s\S]*?(?:<\/iframe>|\/>)/gi, '')
    .replace(/<object\b[\s\S]*?(?:<\/object>|\/>)/gi, '')
    .replace(/<embed\b[^>]*>/gi, '')
    .replace(
      /<script\b[^>]*\bsrc\s*=\s*["']?\s*(?!(?:https:\/\/tunl\.ac|https?:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?)\/vendor\/)(?:https?:|\/\/)[^>]*>[\s\S]*?<\/script>/gi,
      '',
    )
    .replace(/<link\b[^>]*\bhref\s*=\s*["']?\s*(?:https?:|\/\/)[^>]*>/gi, '');
}

export function sanitizePatch({ css = '', js = '' } = {}) {
  const cleanCss = String(css || '')
    .replace(/<\/style/gi, '')
    .replace(/@import\b[^;]+;?/gi, '')
    .replace(/url\(\s*['"]?\s*(?:https?:|\/\/)/gi, 'url(blocked:');
  const cleanJs = String(js || '')
    .replace(/<\/script/gi, '<\\/script')
    .replace(/\bfetch\s*\(/g, '/*blocked*/void(');
  return { css: cleanCss.trim(), js: cleanJs.trim() };
}

export function stripInjectedRuntimeHtml(rawHtml) {
  return String(rawHtml ?? '')
    .replace(/<meta[^>]+http-equiv\s*=\s*["']?\s*content-security-policy\s*["']?[^>]*>\s*/gi, '')
    .replace(/<script\s+data-tunl-bridge="1">[\s\S]*?<\/script>\s*/gi, '')
    .replace(/<script\s+data-tunl-three="1"[^>]*><\/script>\s*/gi, '')
    .trim();
}

export function sanitizeGeneratedHtml(rawHtml) {
  let html = stripDangerousTags(String(rawHtml ?? '').trim());
  if (!html) throw new Error('Model returned empty HTML');

  // Remove any previously injected bridge or Three.js vendor tag to avoid duplication
  html = html
    .replace(/<script\s+data-tunl-bridge="1">[\s\S]*?<\/script>/gi, '')
    .replace(/<script\s+data-tunl-three="1"[^>]*><\/script>/gi, '');

  if (!/<html\b/i.test(html)) {
    html = `<!DOCTYPE html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n<meta name="viewport" content="width=device-width,initial-scale=1">\n</head>\n<body>\n${html}\n</body>\n</html>`;
  }

  const cspTag = `<meta http-equiv="Content-Security-Policy" content="${SANDBOX_CSP}">`;
  const threeTag = `<script data-tunl-three="1" src="${THREE_VENDOR_URL}"></script>`;
  const headInjection = `${cspTag}\n${threeTag}\n${LIVE_BRIDGE_SCRIPT}`;

  if (/<head\b[^>]*>/i.test(html)) {
    html = html.replace(/<head\b[^>]*>/i, (m) => `${m}\n${headInjection}`);
  } else if (/<html\b[^>]*>/i.test(html)) {
    html = html.replace(/<html\b[^>]*>/i, (m) => `${m}\n<head>\n<meta charset="utf-8">\n${headInjection}\n</head>`);
  } else {
    html = `<!DOCTYPE html><html><head><meta charset="utf-8">${headInjection}</head><body>${html}</body></html>`;
  }

  return html;
}

export function mergePatchIntoHtml(baseHtml, { css = '', js = '', version = '' }) {
  let html = String(baseHtml || '');
  const clean = sanitizePatch({ css, js });
  if (clean.css) {
    const tag = `\n<style data-tunl-patch="${version}">\n${clean.css}\n</style>`;
    if (/<\/head>/i.test(html)) {
      html = html.replace(/<\/head>/i, `${tag}\n</head>`);
    } else {
      html += tag;
    }
  }
  if (clean.js) {
    const tag = `\n<script data-tunl-patch="${version}">\ntry{\n${clean.js}\n}catch(e){}\n</script>`;
    if (/<\/body>/i.test(html)) {
      html = html.replace(/<\/body>/i, `${tag}\n</body>`);
    } else {
      html += tag;
    }
  }
  return html;
}

export function extractModelAction(rawText) {
  const text = String(rawText ?? '').trim();
  if (!text) return { kind: 'empty', summary: '' };

  const summaryMatch = text.match(/SUMMARY:\s*([^\n]+)/i);
  const summary = summaryMatch ? summaryMatch[1].trim().slice(0, 140) : '';

  const modeMatch = text.match(/MODE:\s*(PATCH|FULL)/i);
  const declaredMode = modeMatch ? modeMatch[1].toUpperCase() : '';

  // Check for fast live patch blocks (css and/or js)
  const cssFence = text.match(/```css\s*\n([\s\S]*?)```/i);
  const jsFence = text.match(/```(?:js|javascript)\s*\n([\s\S]*?)```/i);
  const htmlFence = text.match(/```(?:html|htm)\s*\n([\s\S]*?)```/i);

  if (declaredMode === 'PATCH' || (!htmlFence && (cssFence || jsFence))) {
    const patch = sanitizePatch({
      css: cssFence ? cssFence[1] : '',
      js: jsFence ? jsFence[1] : '',
    });
    if (patch.css || patch.js) {
      return { kind: 'patch', summary, css: patch.css, js: patch.js };
    }
  }

  if (htmlFence && htmlFence[1].trim()) {
    return { kind: 'full', summary, html: htmlFence[1].trim() };
  }

  const anyFence = text.match(/```\s*\n([\s\S]*?)```/);
  if (anyFence && /<(?:!doctype|html|body|canvas|div|style|script)\b/i.test(anyFence[1])) {
    return { kind: 'full', summary, html: anyFence[1].trim() };
  }

  const docStart = text.search(/<!doctype\s+html|<html\b/i);
  if (docStart !== -1) {
    const docEnd = text.search(/<\/html>/i);
    const slice = docEnd !== -1 ? text.slice(docStart, docEnd + 7) : text.slice(docStart);
    return { kind: 'full', summary, html: slice.trim() };
  }

  return { kind: 'empty', summary };
}

// ---------- Web Crypto ECDSA P-256 Host Signing ----------

function bytesToBase64Url(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function base64UrlToBytes(str) {
  const padded = String(str || '').replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((String(str || '').length + 3) % 4);
  const bin = atob(padded);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export async function generateHostIdentity() {
  const pair = await crypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    true,
    ['sign', 'verify'],
  );
  const privateJwk = await crypto.subtle.exportKey('jwk', pair.privateKey);
  const rawPub = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  return {
    privateKey: pair.privateKey,
    publicKey: pair.publicKey,
    privateJwk,
    publicKeyB64: bytesToBase64Url(rawPub),
  };
}

export async function importHostPrivateJwk(privateJwk, publicKeyB64) {
  const privateKey = await crypto.subtle.importKey(
    'jwk',
    privateJwk,
    { name: 'ECDSA', namedCurve: 'P-256' },
    true,
    ['sign'],
  );
  const publicKey = await importHostPublicKey(publicKeyB64);
  return { privateKey, publicKey, privateJwk, publicKeyB64 };
}

// Pure-BigInt NIST P-256 (secp256r1) public key derivation Q = d * G so session URLs
// only need the 32-byte private scalar `#k=<43-char-base64url>` (~84 chars total URL).
const P256_P = 0xffffffff00000001000000000000000000000000ffffffffffffffffffffffffn;
const P256_N = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
const P256_GX = 0x6b17d1f2e12c4247f8bce6e563a440f277037d812deb33a0f4a13945d898c296n;
const P256_GY = 0x4fe342e2fe1a7f9b8ee7eb4a7c0f9e162bce33576b315ececbb6406837bf51f5n;

function p256Mod(a) {
  const r = a % P256_P;
  return r >= 0n ? r : r + P256_P;
}

function p256Pow(base, exp) {
  let result = 1n;
  let b = p256Mod(base);
  let e = exp;
  while (e > 0n) {
    if (e & 1n) result = p256Mod(result * b);
    b = p256Mod(b * b);
    e >>= 1n;
  }
  return result;
}

function p256Double([x1, y1, z1]) {
  if (z1 === 0n || y1 === 0n) return [0n, 1n, 0n];
  const delta = p256Mod(z1 * z1);
  const gamma = p256Mod(y1 * y1);
  const beta = p256Mod(x1 * gamma);
  const alpha = p256Mod(3n * (x1 - delta) * (x1 + delta));
  const x3 = p256Mod(alpha * alpha - 8n * beta);
  const z3 = p256Mod((y1 + z1) * (y1 + z1) - gamma - delta);
  const y3 = p256Mod(alpha * (4n * beta - x3) - 8n * gamma * gamma);
  return [x3, y3, z3];
}

function p256Add(p1, p2) {
  const [x1, y1, z1] = p1;
  const [x2, y2, z2] = p2;
  if (z1 === 0n) return p2;
  if (z2 === 0n) return p1;
  const z1z1 = p256Mod(z1 * z1);
  const z2z2 = p256Mod(z2 * z2);
  const u1 = p256Mod(x1 * z2z2);
  const u2 = p256Mod(x2 * z1z1);
  const s1 = p256Mod(y1 * z2 * z2z2);
  const s2 = p256Mod(y2 * z1 * z1z1);
  if (u1 === u2) {
    return s1 === s2 ? p256Double(p1) : [0n, 1n, 0n];
  }
  const h = p256Mod(u2 - u1);
  const i = p256Mod(4n * h * h);
  const j = p256Mod(h * i);
  const r = p256Mod(2n * (s2 - s1));
  const v = p256Mod(u1 * i);
  const x3 = p256Mod(r * r - j - 2n * v);
  const y3 = p256Mod(r * (v - x3) - 2n * s1 * j);
  const z3 = p256Mod(((z1 + z2) * (z1 + z2) - z1z1 - z2z2) * h);
  return [x3, y3, z3];
}

function bytesToBigInt(bytes) {
  let n = 0n;
  for (let i = 0; i < bytes.length; i++) n = (n << 8n) | BigInt(bytes[i]);
  return n;
}

function bigIntToBytes32(n) {
  const out = new Uint8Array(32);
  let v = n;
  for (let i = 31; i >= 0; i--) {
    out[i] = Number(v & 0xffn);
    v >>= 8n;
  }
  return out;
}

export function deriveP256FromScalarD(dB64) {
  const dBytes = base64UrlToBytes(String(dB64 || '').trim());
  if (dBytes.length !== 32) throw new Error('Invalid P-256 private scalar length');
  const d = bytesToBigInt(dBytes);
  if (d <= 0n || d >= P256_N) throw new Error('Invalid P-256 private scalar range');

  let acc = [0n, 1n, 0n];
  let cur = [P256_GX, P256_GY, 1n];
  let k = d;
  while (k > 0n) {
    if (k & 1n) acc = p256Add(acc, cur);
    cur = p256Double(cur);
    k >>= 1n;
  }
  const invZ = p256Pow(acc[2], P256_P - 2n);
  const invZ2 = p256Mod(invZ * invZ);
  const invZ3 = p256Mod(invZ2 * invZ);
  const xBytes = bigIntToBytes32(p256Mod(acc[0] * invZ2));
  const yBytes = bigIntToBytes32(p256Mod(acc[1] * invZ3));

  const rawPub = new Uint8Array(65);
  rawPub[0] = 0x04;
  rawPub.set(xBytes, 1);
  rawPub.set(yBytes, 33);

  const xB64 = bytesToBase64Url(xBytes);
  const yB64 = bytesToBase64Url(yBytes);
  const cleanD = bytesToBase64Url(dBytes);
  const publicKeyB64 = bytesToBase64Url(rawPub);
  const privateJwk = {
    kty: 'EC',
    crv: 'P-256',
    x: xB64,
    y: yB64,
    d: cleanD,
    ext: true,
    key_ops: ['sign'],
  };
  return { privateJwk, publicKeyB64, rawPub, dB64: cleanD };
}

export async function importHostFromScalarD(dB64) {
  const { privateJwk, publicKeyB64 } = deriveP256FromScalarD(dB64);
  return importHostPrivateJwk(privateJwk, publicKeyB64);
}

export function encodeSessionScalar(identity) {
  return String(identity?.privateJwk?.d || '').trim();
}

export async function importHostPublicKey(publicKeyB64) {
  const raw = base64UrlToBytes(publicKeyB64);
  return crypto.subtle.importKey(
    'raw',
    raw,
    { name: 'ECDSA', namedCurve: 'P-256' },
    true,
    ['verify'],
  );
}

export async function signHostPacket(privateKey, type, payload) {
  const body = JSON.stringify({ type, payload, ts: Date.now() });
  const encoded = new TextEncoder().encode(body);
  const sig = new Uint8Array(
    await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, privateKey, encoded),
  );
  return { body, sig: bytesToBase64Url(sig) };
}

export async function verifyHostPacket(publicKey, packet) {
  if (!publicKey || !packet || typeof packet.body !== 'string' || typeof packet.sig !== 'string') {
    return null;
  }
  const encoded = new TextEncoder().encode(packet.body);
  const sigBytes = base64UrlToBytes(packet.sig);
  const ok = await crypto.subtle.verify(
    { name: 'ECDSA', hash: 'SHA-256' },
    publicKey,
    sigBytes,
    encoded,
  );
  if (!ok) return null;
  try {
    return JSON.parse(packet.body);
  } catch {
    return null;
  }
}

// ---------- Dual Realtime Transport (BroadcastChannel + wss://tunl.ac/ws) ----------

export class TunlLiveTransport {
  constructor({ roomCode, wsUrl = '', onMessage, onStatus }) {
    this.roomCode = cleanRoomCode(roomCode);
    const baseWs = wsUrl || getRuntimeConfig().wsUrl || TUNL_WS_URL;
    this.wsUrl = buildRoomWsUrl(baseWs, this.roomCode ? `live:${this.roomCode}` : '');
    this.onMessage = onMessage || (() => {});
    this.onStatus = onStatus || (() => {});
    this.topic = `realtime:live:${this.roomCode}`;
    this.sub = null;
    this.bc = null;
    this.closed = false;
    this.wsStatus = 'connecting';
    this.chunkBuffers = new Map();
    this.seenIds = new Set();
  }

  connect() {
    this.closed = false;
    if (typeof BroadcastChannel !== 'undefined') {
      try {
        this.bc = new BroadcastChannel(`tunl-live:${this.roomCode}`);
        this.bc.onmessage = (ev) => this._handleIncoming(ev.data, 'local');
      } catch {
        this.bc = null;
      }
    }
    this._openWs();
  }

  disconnect() {
    this.closed = true;
    if (this.bc) {
      try { this.bc.close(); } catch {}
      this.bc = null;
    }
    if (this.sub) {
      try { this.sub.unsubscribe(); } catch {}
      this.sub = null;
    }
    this._setStatus('disconnected');
  }

  _setStatus(st) {
    this.wsStatus = st;
    this.onStatus(st);
  }

  _openWs() {
    if (this.closed || !this.roomCode) return;
    if (this.sub) {
      try { this.sub.unsubscribe(); } catch {}
      this.sub = null;
    }
    this._setStatus('connecting');
    const mux = acquirePhoenixMux(this.wsUrl);
    this.sub = mux.subscribe(this.topic, {
      joinPayload: { config: { broadcast: { self: false } } },
      onStatus: (st) => {
        if (!this.closed) this._setStatus(st);
      },
      onFrame: (frame) => {
        if (this.closed) return;
        if (frame.event === 'broadcast' && frame.topic === this.topic) {
          const inner = frame.payload?.payload;
          if (inner) this._handleIncoming(inner, 'ws');
        }
      },
    });
  }

  send(msg) {
    const msgId = msg.msgId || `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
    const wrapped = { ...msg, msgId };

    // 1. Sub-millisecond local delivery (same tablet/browser tabs)
    if (this.bc) {
      try { this.bc.postMessage(wrapped); } catch {}
    }

    // 2. Global delivery over wss://tunl.ac/ws (auto-chunked if > CHUNK_SIZE)
    if (!this.sub || !this.sub.isOpen()) return;
    const raw = JSON.stringify(wrapped);
    if (raw.length <= CHUNK_SIZE) {
      this._sendWsPayload(wrapped);
      return;
    }

    const total = Math.ceil(raw.length / CHUNK_SIZE);
    for (let i = 0; i < total; i++) {
      this._sendWsPayload({
        __chunk: true,
        id: msgId,
        i,
        n: total,
        d: raw.slice(i * CHUNK_SIZE, (i + 1) * CHUNK_SIZE),
      });
    }
  }

  _sendWsPayload(payload) {
    if (!this.sub || !this.sub.isOpen()) return;
    this.sub.send('broadcast', { type: 'broadcast', event: 'live', payload });
  }

  _handleIncoming(data, via) {
    if (!data || typeof data !== 'object') return;

    if (data.__chunk) {
      const { id, i, n, d } = data;
      if (!id || !n || n > 40) return;
      let entry = this.chunkBuffers.get(id);
      if (!entry) {
        entry = { parts: new Array(n), count: 0, createdAt: Date.now() };
        this.chunkBuffers.set(id, entry);
      }
      if (entry.parts[i] === undefined) {
        entry.parts[i] = d;
        entry.count++;
      }
      if (entry.count === n) {
        this.chunkBuffers.delete(id);
        try {
          const full = JSON.parse(entry.parts.join(''));
          this._deliverOnce(full, via);
        } catch {}
      }
      // Prune stale partial buffers
      if (this.chunkBuffers.size > 20) {
        const now = Date.now();
        for (const [k, v] of this.chunkBuffers.entries()) {
          if (now - v.createdAt > 15_000) this.chunkBuffers.delete(k);
        }
      }
      return;
    }

    this._deliverOnce(data, via);
  }

  _deliverOnce(msg, via) {
    if (msg.msgId) {
      if (this.seenIds.has(msg.msgId)) return;
      this.seenIds.add(msg.msgId);
      if (this.seenIds.size > 300) {
        const first = this.seenIds.values().next().value;
        this.seenIds.delete(first);
      }
    }
    this.onMessage(msg, via);
  }
}

export function buildStarterHtml() {
  return sanitizeGeneratedHtml(`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no">
<title>tunl.ac 3D Live Stage</title>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: 100%; height: 100%; overflow: hidden;
    background: #09090b;
    font-family: -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", sans-serif;
    color: #fafafa;
    touch-action: none;
  }
  canvas { display: block; width: 100%; height: 100%; }
</style>
</head>
<body>
<script>
(function () {
  if (typeof THREE === 'undefined') {
    document.body.style.cssText = 'display:grid;place-items:center;height:100vh;color:#a1a1aa;font:600 13px Inter,sans-serif;';
    document.body.textContent = '3D engine loading...';
    return;
  }

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x09090b);
  scene.fog = new THREE.FogExp2(0x09090b, 0.022);

  const camera = new THREE.PerspectiveCamera(48, innerWidth / innerHeight, 0.1, 250);
  camera.position.set(0, 6.5, 16);

  const renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
  renderer.setSize(innerWidth, innerHeight);
  renderer.setPixelRatio(Math.min(devicePixelRatio || 1, 2));
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.15;
  document.body.appendChild(renderer.domElement);

  if (THREE.RoomEnvironment && THREE.PMREMGenerator) {
    const pmrem = new THREE.PMREMGenerator(renderer);
    scene.environment = pmrem.fromScene(new THREE.RoomEnvironment(), 0.04).texture;
    scene.environmentIntensity = 0.72;
    pmrem.dispose();
  }

  const controls = new THREE.OrbitControls(camera, renderer.domElement);
  controls.enableDamping = true;
  controls.dampingFactor = 0.06;
  controls.maxPolarAngle = Math.PI * 0.49;
  controls.minDistance = 4;
  controls.maxDistance = 65;
  controls.target.set(0, 2.2, 0);
  controls.autoRotate = true;
  controls.autoRotateSpeed = 0.7;

  // Three-point PBR Studio Lighting
  const hemi = new THREE.HemisphereLight(0xcbd5e1, 0x18181b, 0.85);
  scene.add(hemi);

  const key = new THREE.DirectionalLight(0xffffff, 2.1);
  key.position.set(12, 22, 14);
  key.castShadow = true;
  key.shadow.mapSize.set(1024, 1024);
  key.shadow.camera.near = 2;
  key.shadow.camera.far = 70;
  key.shadow.camera.left = -22;
  key.shadow.camera.right = 22;
  key.shadow.camera.top = 22;
  key.shadow.camera.bottom = -22;
  key.shadow.bias = -0.0005;
  scene.add(key);

  const rim = new THREE.DirectionalLight(0x38bdf8, 0.9);
  rim.position.set(-14, 10, -14);
  scene.add(rim);

  // Ground + Architectural Grid
  const ground = new THREE.Mesh(
    new THREE.PlaneGeometry(140, 140),
    new THREE.MeshStandardMaterial({ color: 0x0e0e12, roughness: 0.78, metalness: 0.15 }),
  );
  ground.rotation.x = -Math.PI / 2;
  ground.receiveShadow = true;
  scene.add(ground);

  const grid = new THREE.GridHelper(90, 45, 0x3f3f46, 0x1f1f24);
  grid.position.y = 0.01;
  scene.add(grid);

  // Clean Sculptural Starter Centerpiece (auto-hides when chat spawns entities!)
  const centerpiece = new THREE.Group();
  const coreGeo = THREE.RoundedBoxGeometry
    ? new THREE.RoundedBoxGeometry(2.2, 2.2, 2.2, 4, 0.25)
    : new THREE.BoxGeometry(2.2, 2.2, 2.2);
  const coreMat = new THREE.MeshStandardMaterial({ color: 0x27272a, roughness: 0.25, metalness: 0.75 });
  const core = new THREE.Mesh(coreGeo, coreMat);
  core.position.y = 2.6;
  core.castShadow = true;
  core.receiveShadow = true;
  centerpiece.add(core);

  const ring = new THREE.Mesh(
    new THREE.TorusGeometry(2.4, 0.06, 16, 72),
    new THREE.MeshStandardMaterial({ color: 0x38bdf8, emissive: 0x0284c7, emissiveIntensity: 0.9, roughness: 0.2 }),
  );
  ring.position.y = 2.6;
  ring.rotation.x = Math.PI * 0.35;
  centerpiece.add(ring);
  scene.add(centerpiece);

  // Live Hot-Patch API for instant 0ms Three.js updates
  const updates = new Map();
  const entities = {};

  function addUpdate(idOrFn, fn) {
    if (typeof idOrFn === 'function') {
      updates.set('fn_' + updates.size, idOrFn);
    } else if (typeof fn === 'function') {
      updates.set(String(idOrFn), fn);
    }
  }
  function removeUpdate(id) { updates.delete(String(id)); }
  function addEntity(id, obj) {
    const keyId = String(id);
    if (entities[keyId]) scene.remove(entities[keyId]);
    entities[keyId] = obj;
    scene.add(obj);
    return obj;
  }
  function clearCenterpiece() { centerpiece.visible = false; }
  function setSky(hex) {
    scene.background = new THREE.Color(hex);
    if (scene.fog) scene.fog.color.setHex(hex);
  }

  window.__STAGE__ = {
    THREE, scene, camera, renderer, controls,
    lights: { hemi, key, rim },
    ground, grid, centerpiece, entities,
    speed: 1, hueA: 205, hueB: 345,
    addUpdate, removeUpdate, addEntity, clearCenterpiece, setSky,
  };

  addEventListener('resize', () => {
    camera.aspect = innerWidth / innerHeight;
    camera.updateProjectionMatrix();
    renderer.setSize(innerWidth, innerHeight);
  });

  const clock = new THREE.Clock();
  let elapsed = 0;
  function animate() {
    requestAnimationFrame(animate);
    const dt = Math.min(clock.getDelta(), 0.05) * (window.__STAGE__.speed || 1);
    elapsed += dt;

    if (centerpiece.visible) {
      core.rotation.y += dt * 0.45;
      core.rotation.x = Math.sin(elapsed * 0.7) * 0.22;
      core.position.y = 2.6 + Math.sin(elapsed * 1.4) * 0.25;
      ring.rotation.z -= dt * 0.6;
      ring.position.y = core.position.y;
    }

    for (const fn of updates.values()) {
      try { fn(dt, elapsed); } catch (_) {}
    }

    controls.update();
    renderer.render(scene, camera);
  }
  animate();
})();
</script>
</body>
</html>`);
}
