// Shared engine for https://tunl.ac/live/
// - Strict CSP + sandbox sanitizer + live hot-patch receiver (zero reload!)
// - ECDSA P-256 Web Crypto signing/verification (prevents room hijacking on public wss://tunl.ac/ws)
// - Dual realtime transport: BroadcastChannel (<1ms local) + wss://tunl.ac/ws (global fan-out with auto-chunking)

export const TUNL_WS_URL = 'wss://tunl.ac/ws';
export const CHUNK_SIZE = 24_000;

export const SANDBOX_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline'",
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
    .slice(0, 240);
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

  window.addEventListener('message', function(ev){
    var d = ev.data;
    if (!d || d.type !== 'tunl_live_patch') return;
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
    .replace(/<script\b[^>]*\bsrc\s*=\s*["']?\s*(?:https?:|\/\/)[^>]*>[\s\S]*?<\/script>/gi, '')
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

export function sanitizeGeneratedHtml(rawHtml) {
  let html = stripDangerousTags(String(rawHtml ?? '').trim());
  if (!html) throw new Error('Model returned empty HTML');

  // Remove any previously injected bridge to avoid duplication across iterative builds
  html = html.replace(/<script\s+data-tunl-bridge="1">[\s\S]*?<\/script>/gi, '');

  if (!/<html\b/i.test(html)) {
    html = `<!DOCTYPE html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n<meta name="viewport" content="width=device-width,initial-scale=1">\n</head>\n<body>\n${html}\n</body>\n</html>`;
  }

  const cspTag = `<meta http-equiv="Content-Security-Policy" content="${SANDBOX_CSP}">`;
  const headInjection = `${cspTag}\n${LIVE_BRIDGE_SCRIPT}`;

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
  constructor({ roomCode, onMessage, onStatus }) {
    this.roomCode = cleanRoomCode(roomCode);
    this.onMessage = onMessage || (() => {});
    this.onStatus = onStatus || (() => {});
    this.topic = `realtime:live:${this.roomCode}`;
    this.ws = null;
    this.bc = null;
    this.ref = 1;
    this.hbTimer = null;
    this.reconnectTimer = null;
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
    clearInterval(this.hbTimer);
    clearTimeout(this.reconnectTimer);
    if (this.bc) {
      try { this.bc.close(); } catch {}
      this.bc = null;
    }
    if (this.ws) {
      try { this.ws.close(); } catch {}
      this.ws = null;
    }
    this._setStatus('disconnected');
  }

  _setStatus(st) {
    this.wsStatus = st;
    this.onStatus(st);
  }

  _openWs() {
    if (this.closed || !this.roomCode) return;
    this._setStatus('connecting');
    let ws;
    try {
      ws = new WebSocket(TUNL_WS_URL);
    } catch {
      this._setStatus('error');
      this._scheduleReconnect();
      return;
    }
    this.ws = ws;

    ws.addEventListener('open', () => {
      if (this.ws !== ws) return;
      ws.send(JSON.stringify({
        topic: this.topic,
        event: 'phx_join',
        payload: { config: { broadcast: { self: false } } },
        ref: String(this.ref++),
      }));
      clearInterval(this.hbTimer);
      this.hbTimer = setInterval(() => {
        if (ws.readyState === 1) {
          ws.send(JSON.stringify({ topic: 'phoenix', event: 'heartbeat', payload: {}, ref: String(this.ref++) }));
        }
      }, 25_000);
    });

    ws.addEventListener('message', (ev) => {
      let frame;
      try {
        frame = JSON.parse(String(ev.data || '{}'));
      } catch {
        return;
      }
      if (frame.event === 'phx_reply' && frame.topic === this.topic && frame.payload?.status === 'ok') {
        this._setStatus('connected');
      } else if (frame.event === 'broadcast' && frame.topic === this.topic) {
        const inner = frame.payload?.payload;
        if (inner) this._handleIncoming(inner, 'ws');
      }
    });

    ws.addEventListener('error', () => {
      if (this.ws === ws) this._setStatus('error');
    });

    ws.addEventListener('close', () => {
      if (this.ws !== ws) return;
      clearInterval(this.hbTimer);
      this.ws = null;
      if (!this.closed) {
        this._setStatus('reconnecting');
        this._scheduleReconnect();
      }
    });
  }

  _scheduleReconnect() {
    clearTimeout(this.reconnectTimer);
    if (this.closed) return;
    this.reconnectTimer = setTimeout(() => this._openWs(), 2500);
  }

  send(msg) {
    const msgId = msg.msgId || `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
    const wrapped = { ...msg, msgId };

    // 1. Sub-millisecond local delivery (same tablet/browser tabs)
    if (this.bc) {
      try { this.bc.postMessage(wrapped); } catch {}
    }

    // 2. Global delivery over wss://tunl.ac/ws (auto-chunked if > CHUNK_SIZE)
    if (!this.ws || this.ws.readyState !== 1) return;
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
    if (!this.ws || this.ws.readyState !== 1) return;
    this.ws.send(JSON.stringify({
      topic: this.topic,
      event: 'broadcast',
      payload: { type: 'broadcast', event: 'live', payload },
      ref: String(this.ref++),
    }));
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

export function buildStarterHtml(commandPrefix = '!prompt') {
  const safePrefix = String(commandPrefix || '!prompt').replace(/[<>&"']/g, '');
  return sanitizeGeneratedHtml(`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>tunl.ac Live AI Stage</title>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: 100%; height: 100%; overflow: hidden;
    background: radial-gradient(circle at 22% 18%, #1f1147 0%, #090b16 56%, #05060c 100%);
    font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    color: #f8fafc;
  }
  canvas { position: fixed; inset: 0; width: 100%; height: 100%; }
  .center {
    position: relative; z-index: 2; height: 100%;
    display: flex; flex-direction: column; align-items: center; justify-content: center;
    text-align: center; padding: 32px; pointer-events: none;
  }
  .pill {
    display: inline-flex; align-items: center; gap: 8px;
    padding: 8px 16px; border-radius: 999px;
    background: rgba(145, 70, 255, 0.2); border: 1px solid rgba(168, 85, 247, 0.5);
    color: #e9d5ff; font-size: 13px; font-weight: 700; letter-spacing: 0.1em; text-transform: uppercase;
    margin-bottom: 20px;
  }
  .dot { width: 8px; height: 8px; border-radius: 50%; background: #22c55e; box-shadow: 0 0 12px #22c55e; animation: pulse 1.6s infinite; }
  @keyframes pulse { 0%,100% { opacity: 1; transform: scale(1); } 50% { opacity: 0.4; transform: scale(0.8); } }
  h1 {
    font-size: clamp(32px, 5vw, 64px); font-weight: 900; letter-spacing: -0.03em; line-height: 1.05;
    background: linear-gradient(135deg, #ffffff 0%, #c4b5fd 52%, #38bdf8 100%);
    -webkit-background-clip: text; -webkit-text-fill-color: transparent;
    margin-bottom: 14px;
  }
  p { max-width: 580px; font-size: clamp(15px, 1.8vw, 20px); color: #cbd5e1; line-height: 1.5; margin-bottom: 26px; }
  .cmd {
    display: inline-flex; align-items: center; gap: 10px;
    padding: 14px 24px; border-radius: 16px;
    background: rgba(15, 23, 42, 0.8); border: 1px solid rgba(56, 189, 248, 0.45);
    box-shadow: 0 20px 50px rgba(0, 0, 0, 0.45);
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: clamp(14px, 1.8vw, 20px); color: #7dd3fc;
  }
  .cmd b { color: #c084fc; }
  .sub { margin-top: 20px; font-size: 13px; color: #94a3b8; }
</style>
</head>
<body>
<canvas id="bg"></canvas>
<div class="center">
  <div class="pill"><span class="dot"></span> tunl.ac Instant Live Stage</div>
  <h1>Twitch Chat Builds This Screen Live</h1>
  <p>Every prompt streams directly over <b>wss://tunl.ac/ws</b> and hot-patches or swaps this live HTML5 canvas with zero page reload.</p>
  <div class="cmd"><b>${safePrefix}</b> build a neon space shooter with a laser cat</div>
  <div class="sub">Try tweaks too: &quot;make the background cyber red&quot; · &quot;double the speed&quot; · &quot;add boss mode&quot;</div>
</div>
<script>
window.__STAGE__ = { hueA: 265, hueB: 198, speed: 1, count: 105 };
const canvas = document.getElementById('bg');
const ctx = canvas.getContext('2d');
let W = 0, H = 0;
function resize() { W = canvas.width = innerWidth; H = canvas.height = innerHeight; }
resize(); addEventListener('resize', resize);

const stars = Array.from({ length: 120 }, () => ({
  x: Math.random() * W, y: Math.random() * H, z: 0.4 + Math.random() * 1.8, pick: Math.random() > 0.5
}));
let mouse = { x: W / 2, y: H / 2 };
addEventListener('pointermove', (e) => { mouse.x = e.clientX; mouse.y = e.clientY; });

function draw() {
  const cfg = window.__STAGE__;
  ctx.fillStyle = 'rgba(5, 6, 12, 0.22)';
  ctx.fillRect(0, 0, W, H);
  const n = Math.min(stars.length, cfg.count || 105);
  for (let i = 0; i < n; i++) {
    const s = stars[i];
    s.x += (0.35 + (mouse.x / W - 0.5) * 0.9) * s.z * (cfg.speed || 1);
    s.y += (0.2 + (mouse.y / H - 0.5) * 0.9) * s.z * (cfg.speed || 1);
    if (s.x < 0) s.x = W; if (s.x > W) s.x = 0;
    if (s.y < 0) s.y = H; if (s.y > H) s.y = 0;
    const hue = s.pick ? cfg.hueA : cfg.hueB;
    ctx.beginPath();
    ctx.arc(s.x, s.y, s.z * 1.5, 0, Math.PI * 2);
    ctx.fillStyle = 'hsla(' + hue + ', 92%, 72%, 0.82)';
    ctx.fill();
    for (let j = i + 1; j < n; j++) {
      const o = stars[j];
      const d = Math.hypot(s.x - o.x, s.y - o.y);
      if (d < 105) {
        ctx.strokeStyle = 'hsla(' + cfg.hueA + ', 85%, 65%, ' + ((1 - d / 105) * 0.22) + ')';
        ctx.beginPath(); ctx.moveTo(s.x, s.y); ctx.lineTo(o.x, o.y); ctx.stroke();
      }
    }
  }
  requestAnimationFrame(draw);
}
draw();
</script>
</body>
</html>`);
}
