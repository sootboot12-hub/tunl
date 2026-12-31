// Shared Playable Links Directory client for tunl.ac (used by both `/` Studio and `/play/` List Page)
// - Validates public playable links (`?room=LIVE-...&pk=...&mode=play`) and blocks accidental `#k=` private key leaks
// - Real-time live room discovery & presence over `wss://tunl.ac/ws` (`realtime:live:DIRECTORY`) — works with $0 DB deploy!
// - Persistent directory API (`GET/POST/DELETE /v1/playable`) across both Rust `tunl-relay` and Supabase `a2a-relay`
// - Cryptographic ECDSA P-256 signing & verification for host-verified listings

import { acquirePhoenixMux, buildRoomWsUrl } from './ws-mux.js';
import { getRuntimeConfig, isSupabaseUrl } from './runtime-config.js';
import {
  TUNL_WS_URL,
  cleanRoomCode,
  importHostPublicKey,
  signHostPacket,
  verifyHostPacket,
} from './shared.js';

export const DIRECTORY_TOPIC = 'realtime:live:DIRECTORY';
export const SAVED_PLAYABLE_KEY = 'tunl_saved_playable_links_v1';
export const RECENT_SESSIONS_KEY = 'tunl_recent_sessions_v1';
export const COORD_ANON_KEY = 'sb_publishable_tOu0bXrFAercs9IBDlPWuQ_xqGnFw8i';

export const PLAYABLE_CATEGORIES = [
  'Arena & PvP',
  'Parkour & Rage',
  'Racing & Drift',
  'Sandbox & World',
  'Shooter',
  'Puzzle',
  'Co-op & Party',
  'Showcase & 3D',
];

function decodeB64UrlBytes(str) {
  try {
    const clean = String(str || '').trim().replace(/-/g, '+').replace(/_/g, '/');
    if (clean.length < 80 || clean.length > 100) return null;
    const padded = clean + '==='.slice((clean.length + 3) % 4);
    const bin = atob(padded);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

export function isValidP256PublicKey(pk) {
  const bytes = decodeB64UrlBytes(pk);
  return Boolean(bytes && bytes.length === 65 && bytes[0] === 0x04);
}

export function normalizeCategory(raw) {
  const s = String(raw || '').trim();
  const exact = PLAYABLE_CATEGORIES.find((c) => c.toLowerCase() === s.toLowerCase());
  if (exact) return exact;
  const lower = s.toLowerCase();
  if (/race|drift|car/.test(lower)) return 'Racing & Drift';
  if (/parkour|rage|climb|obby/.test(lower)) return 'Parkour & Rage';
  if (/arena|pvp|fight|boss/.test(lower)) return 'Arena & PvP';
  if (/shoot|fps|space/.test(lower)) return 'Shooter';
  if (/sandbox|world|city|gta/.test(lower)) return 'Sandbox & World';
  if (/co-?op|party|stream/.test(lower)) return 'Co-op & Party';
  return 'Showcase & 3D';
}

export function cleanText(raw, maxLen = 120) {
  return String(raw ?? '')
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

export function parseTags(raw) {
  const list = Array.isArray(raw) ? raw : String(raw || '').split(/[,\s]+/);
  const out = [];
  for (const t of list) {
    const clean = String(t || '')
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]/g, '')
      .slice(0, 20);
    if (clean && !out.includes(clean)) {
      out.push(clean);
      if (out.length >= 6) break;
    }
  }
  return out;
}

export function extractHtmlTitle(html) {
  const m = String(html || '').match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  if (!m) return '';
  const decoded = m[1]
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
  const clean = cleanText(decoded, 80);
  if (!clean || /^tunl(?:\.ac)?\s*(?:3d\s*)?(?:live\s*)?stage$/i.test(clean)) return '';
  return clean;
}

export function detectMultiplayerInHtml(html) {
  return /\b(?:window\.)?MP\.(?:setState|emit|onPlayers|onEvent|connect)\b/.test(String(html || ''));
}

export function inferProjectTags(html, extraTags = []) {
  const src = String(html || '');
  const tags = [...extraTags];
  if (/\bloadRapier\b|\bRAPIER\b/.test(src)) tags.push('rapier3d');
  if (/\bSCULTA\b/.test(src)) tags.push('sculta');
  if (detectMultiplayerInHtml(src)) tags.push('multiplayer');
  if (/\bTHREE\b/.test(src)) tags.push('3d');
  return parseTags(tags);
}

export function getPublicSiteOrigin() {
  if (typeof location !== 'undefined' && /^https?:\/\//i.test(location.origin)) {
    return location.origin;
  }
  return 'https://tunl.ac';
}

export function buildPlayableUrls(room, pk, origin = getPublicSiteOrigin()) {
  const cleanRoom = cleanRoomCode(room);
  const cleanPk = String(pk || '').trim();
  const base = String(origin || 'https://tunl.ac').replace(/\/+$/, '');
  const common = `${base}/?room=${encodeURIComponent(cleanRoom)}&pk=${encodeURIComponent(cleanPk)}`;
  return {
    playUrl: `${common}&mode=play`,
    collectiveUrl: common,
    obsUrl: `${common}&hud=0`,
  };
}

/**
 * Strictly parses a pasted tunl playable link.
 * Rejects private Co-Dev links (`#k=` or `#key=` or `ai.md`) so secrets are never leaked!
 */
export function parsePlayableUrl(rawInput) {
  const text = String(rawInput || '').trim();
  if (!text) return { ok: false, error: 'Paste a playable tunl link (https://tunl.ac/?room=LIVE-...&pk=...&mode=play).' };

  // Safety guard: never allow pasting private agent or Co-Dev secret links
  if (/(?:#|[?&])(?:k|key|j)=/i.test(text) || /\/ai\.md\b/i.test(text)) {
    return {
      ok: false,
      isSecretLeak: true,
      error: 'That link contains a private secret key (#k=). Never share Co-Dev or AI links publicly — copy the public "Play Game" link instead.',
    };
  }

  let parsed;
  try {
    const withProto = /^https?:\/\//i.test(text)
      ? text
      : text.startsWith('?')
        ? `https://tunl.ac/${text}`
        : `https://${text}`;
    parsed = new URL(withProto);
  } catch {
    return { ok: false, error: 'Could not parse URL. Expected https://tunl.ac/?room=LIVE-XXXXXX&pk=...&mode=play' };
  }

  const room = cleanRoomCode(parsed.searchParams.get('room') || parsed.searchParams.get('r'));
  const pk = (parsed.searchParams.get('pk') || '').trim();

  if (!room || room.length < 4) {
    return { ok: false, error: 'Missing valid room code (?room=LIVE-XXXXXX).' };
  }
  if (!isValidP256PublicKey(pk)) {
    return { ok: false, error: 'Missing or invalid P-256 public verification key (&pk=...). Copy the Play Game link from Share.' };
  }

  const urls = buildPlayableUrls(room, pk);
  return {
    ok: true,
    room,
    pk,
    playUrl: urls.playUrl,
    collectiveUrl: urls.collectiveUrl,
  };
}

// ---------- Local Storage Helpers (Public Metadata Only — NEVER stores private keys!) ----------

export function loadSavedPlayableLinks() {
  try {
    const arr = JSON.parse(localStorage.getItem(SAVED_PLAYABLE_KEY) || '[]');
    if (!Array.isArray(arr)) return [];
    return arr.filter((it) => it && cleanRoomCode(it.room) && isValidP256PublicKey(it.pk));
  } catch {
    return [];
  }
}

export function saveLocalPlayableLink(entry) {
  const room = cleanRoomCode(entry?.room);
  const pk = String(entry?.pk || '').trim();
  if (!room || !isValidP256PublicKey(pk)) return null;
  const now = Date.now();
  const list = loadSavedPlayableLinks();
  const key = `${room}::${pk}`;
  const existing = list.find((it) => `${cleanRoomCode(it.room)}::${it.pk}` === key);
  const merged = {
    room,
    pk,
    title: cleanText(entry.title, 80) || existing?.title || `Live 3D World (${room})`,
    description: cleanText(entry.description, 280) || existing?.description || '',
    category: normalizeCategory(entry.category || existing?.category),
    tags: parseTags(entry.tags?.length ? entry.tags : existing?.tags),
    creator: cleanText(entry.creator, 32) || existing?.creator || 'Creator',
    version: Math.max(Number(existing?.version || 0), Number(entry.version || 0)),
    summary: cleanText(entry.summary, 160) || existing?.summary || '',
    multiplayer: entry.multiplayer !== undefined ? Boolean(entry.multiplayer) : Boolean(existing?.multiplayer),
    verified: Boolean(existing?.verified || entry.verified),
    plays: Number(existing?.plays || entry.plays || 0),
    created_at_ms: existing?.created_at_ms || now,
    updated_at_ms: now,
  };
  const next = [merged, ...list.filter((it) => `${cleanRoomCode(it.room)}::${it.pk}` !== key)].slice(0, 100);
  try {
    localStorage.setItem(SAVED_PLAYABLE_KEY, JSON.stringify(next));
  } catch {}
  return merged;
}

export function removeLocalPlayableLink(room, pk) {
  const key = `${cleanRoomCode(room)}::${String(pk || '').trim()}`;
  const next = loadSavedPlayableLinks().filter((it) => `${cleanRoomCode(it.room)}::${it.pk}` !== key);
  try {
    localStorage.setItem(SAVED_PLAYABLE_KEY, JSON.stringify(next));
  } catch {}
}

/**
 * Reads the user's own recent studio rooms (public room + pk only for display; optional privateJwk only for signing on publish).
 */
export function loadRecentStudioRooms({ includePrivateForSigning = false } = {}) {
  try {
    const arr = JSON.parse(localStorage.getItem(RECENT_SESSIONS_KEY) || '[]');
    if (!Array.isArray(arr)) return [];
    return arr
      .filter((s) => s?.roomCode && isValidP256PublicKey(s?.publicKeyB64))
      .map((s) => ({
        room: cleanRoomCode(s.roomCode),
        pk: String(s.publicKeyB64).trim(),
        updatedAt: Number(s.updatedAt || Date.now()),
        ...(includePrivateForSigning && s.privateJwk ? { privateJwk: s.privateJwk } : {}),
      }));
  } catch {
    return [];
  }
}

// ---------- Persistent Directory HTTP API (Rust tunl-relay & Supabase a2a-relay) ----------

async function directoryApiFetch(path, { method = 'GET', body = null, timeoutMs = 4500 } = {}) {
  const base = (getRuntimeConfig().coordApiBase || '').replace(/\/+$/, '');
  if (!base) return { ok: false, status: 0, data: null };
  const headers = { Accept: 'application/json' };
  if (isSupabaseUrl(base)) {
    headers.apikey = COORD_ANON_KEY;
    headers.Authorization = `Bearer ${COORD_ANON_KEY}`;
  }
  if (body !== null) headers['Content-Type'] = 'application/json';

  const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
  try {
    const res = await fetch(`${base}${path}`, {
      method,
      headers,
      body: body !== null ? JSON.stringify(body) : undefined,
      cache: 'no-store',
      ...(ctrl ? { signal: ctrl.signal } : {}),
    });
    const data = await res.json().catch(() => null);
    return { ok: res.ok, status: res.status, data };
  } catch {
    return { ok: false, status: 0, data: null };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function fetchPlayableDirectory() {
  const res = await directoryApiFetch('/v1/playable?limit=250', { method: 'GET' });
  if (res.ok && res.data?.ok && Array.isArray(res.data.items)) {
    return {
      ok: true,
      source: res.data.source || 'api',
      items: res.data.items,
      liveNow: Number(res.data.live_now || 0),
      snapshotCount: Number(res.data.snapshot_count || 0),
    };
  }
  return { ok: false, source: 'none', items: [], liveNow: 0, snapshotCount: 0 };
}

export async function publishPlayableToApi({
  room,
  pk,
  privateKey = null,
  title = '',
  description = '',
  category = 'Showcase & 3D',
  tags = [],
  creator = 'Creator',
  version = 0,
  summary = '',
  multiplayer = false,
}) {
  const cleanRoom = cleanRoomCode(room);
  const cleanPk = String(pk || '').trim();
  if (!cleanRoom || !isValidP256PublicKey(cleanPk)) {
    return { ok: false, error: 'Invalid room code or P-256 public key.' };
  }

  const payload = {
    room: cleanRoom,
    title: cleanText(title, 80) || `Live 3D World (${cleanRoom})`,
    description: cleanText(description, 280),
    category: normalizeCategory(category),
    tags: parseTags(tags),
    creator: cleanText(creator, 32) || 'Creator',
    version: Math.max(0, Number(version || 0)),
    summary: cleanText(summary, 160),
    multiplayer: Boolean(multiplayer),
  };

  let body;
  if (privateKey) {
    const signed = await signHostPacket(privateKey, 'playable_publish', payload);
    body = { pk: cleanPk, signed };
  } else {
    body = { pk: cleanPk, ...payload };
  }

  const res = await directoryApiFetch('/v1/playable', { method: 'POST', body });
  if (res.ok && res.data?.ok) {
    return { ok: true, item: res.data.item, persisted: true };
  }
  return {
    ok: false,
    persisted: false,
    status: res.status,
    error: res.data?.error || 'Directory backend unavailable',
  };
}

export async function unpublishPlayableFromApi({ room, pk, privateKey }) {
  const cleanRoom = cleanRoomCode(room);
  const cleanPk = String(pk || '').trim();
  if (!cleanRoom || !isValidP256PublicKey(cleanPk) || !privateKey) {
    return { ok: false, error: 'Host key required to unpublish.' };
  }
  const signed = await signHostPacket(privateKey, 'playable_unpublish', { room: cleanRoom });
  const res = await directoryApiFetch(`/v1/playable/${encodeURIComponent(cleanRoom)}`, {
    method: 'DELETE',
    body: { pk: cleanPk, signed },
  });
  return { ok: Boolean(res.ok && res.data?.ok), error: res.data?.error || '' };
}

export function recordPlayClick(room, pk) {
  const cleanRoom = cleanRoomCode(room);
  if (!cleanRoom) return;
  directoryApiFetch(`/v1/playable/${encodeURIComponent(cleanRoom)}/click`, {
    method: 'POST',
    body: pk ? { pk: String(pk).trim() } : {},
    timeoutMs: 2500,
  }).catch(() => {});
}

// ---------- Real-Time Live Directory Channel (`realtime:live:DIRECTORY` over wss://tunl.ac/ws) ----------

const pubKeyCache = new Map();

async function verifyPresenceEntry(meta) {
  if (!meta || typeof meta !== 'object') return null;
  const pk = String(meta.pk || '').trim();
  if (!isValidP256PublicKey(pk)) return null;

  let verified = false;
  let info = meta;

  if (meta.signed && typeof meta.signed.body === 'string' && typeof meta.signed.sig === 'string') {
    try {
      let pubKey = pubKeyCache.get(pk);
      if (!pubKey) {
        pubKey = await importHostPublicKey(pk);
        pubKeyCache.set(pk, pubKey);
        if (pubKeyCache.size > 200) pubKeyCache.delete(pubKeyCache.keys().next().value);
      }
      const env = await verifyHostPacket(pubKey, meta.signed);
      if (env && env.type === 'playable_announce' && env.payload && typeof env.payload === 'object') {
        verified = true;
        info = env.payload;
      }
    } catch {
      return null;
    }
  }

  const room = cleanRoomCode(info.room);
  if (!room || room.length < 4) return null;

  return {
    room,
    pk,
    title: cleanText(info.title, 80) || `Live 3D World (${room})`,
    description: cleanText(info.description, 280),
    category: normalizeCategory(info.category),
    tags: parseTags(info.tags),
    creator: cleanText(info.creator, 32) || 'Creator',
    version: Math.max(0, Number(info.version || 0)),
    summary: cleanText(info.summary, 160),
    multiplayer: Boolean(info.multiplayer),
    players_online: Math.max(1, Number(info.players || info.players_online || 1)),
    verified,
    is_live: true,
    updated_at_ms: Number(info.updatedAt || info.updated_at_ms || Date.now()),
  };
}

/**
 * Host-side broadcaster: announces an opted-in public room on `realtime:live:DIRECTORY` via Phoenix Presence
 * so `/play/` discovers it LIVE NOW in <100ms even with zero database migration!
 */
export class PlayableHostAnnouncer {
  constructor() {
    this.sub = null;
    this.wsUrl = '';
    this.presenceKey = '';
    this.active = false;
    this.lastPayload = null;
  }

  async start({ wsUrl = '', room, pk, privateKey, title, description, category, tags, creator, version, summary, multiplayer, players = 1 }) {
    const cleanRoom = cleanRoomCode(room);
    const cleanPk = String(pk || '').trim();
    if (!cleanRoom || !isValidP256PublicKey(cleanPk)) return false;

    const payload = {
      room: cleanRoom,
      title: cleanText(title, 80) || `Live 3D World (${cleanRoom})`,
      description: cleanText(description, 280),
      category: normalizeCategory(category),
      tags: parseTags(tags),
      creator: cleanText(creator, 32) || 'Creator',
      version: Math.max(0, Number(version || 0)),
      summary: cleanText(summary, 160),
      multiplayer: Boolean(multiplayer),
      players: Math.max(1, Number(players || 1)),
      updatedAt: Date.now(),
    };

    const meta = { pk: cleanPk };
    if (privateKey) {
      meta.signed = await signHostPacket(privateKey, 'playable_announce', payload);
    } else {
      Object.assign(meta, payload);
    }
    this.lastPayload = meta;
    this.active = true;

    const baseWs = wsUrl || getRuntimeConfig().wsUrl || TUNL_WS_URL;
    const targetWs = buildRoomWsUrl(baseWs, 'live:DIRECTORY');
    const nextKey = `${cleanRoom}:${cleanPk.slice(0, 12)}`;

    if (this.sub && this.wsUrl === targetWs && this.presenceKey === nextKey) {
      this._track();
      return true;
    }

    this.stop(false);
    this.active = true;
    this.lastPayload = meta;
    this.wsUrl = targetWs;
    this.presenceKey = nextKey;

    const mux = acquirePhoenixMux(targetWs);
    this.sub = mux.subscribe(DIRECTORY_TOPIC, {
      joinPayload: {
        config: {
          broadcast: { self: false },
          presence: { key: nextKey },
        },
      },
      onFrame: (frame) => {
        if (!this.active) return;
        if (frame.topic === DIRECTORY_TOPIC && frame.event === 'phx_reply' && frame.payload?.status === 'ok') {
          this._track();
        }
      },
    });
    if (this.sub.isOpen()) {
      setTimeout(() => this._track(), 120);
    }
    return true;
  }

  _track() {
    if (!this.active || !this.sub || !this.sub.isOpen() || !this.lastPayload) return;
    this.sub.send('presence', {
      type: 'presence',
      event: 'track',
      payload: this.lastPayload,
    });
  }

  stop(clearState = true) {
    this.active = false;
    if (clearState) this.lastPayload = null;
    if (this.sub) {
      try { this.sub.unsubscribe(); } catch {}
      this.sub = null;
    }
  }
}

/**
 * Viewer-side subscriber for `/play/`: listens to `realtime:live:DIRECTORY` Phoenix Presence
 * and emits cryptographically verified live rooms in real time.
 */
export class PlayableDirectoryWatcher {
  constructor({ onChange = () => {}, onStatus = () => {} } = {}) {
    this.onChange = onChange;
    this.onStatus = onStatus;
    this.sub = null;
    this.wsUrl = '';
    this.rawEntries = new Map(); // presenceKey -> meta
    this.verifiedItems = new Map(); // room::pk -> item
    this.closed = false;
  }

  connect(wsUrl = '') {
    this.closed = false;
    const baseWs = wsUrl || getRuntimeConfig().wsUrl || TUNL_WS_URL;
    const targetWs = buildRoomWsUrl(baseWs, 'live:DIRECTORY');
    if (this.sub && this.wsUrl === targetWs) return;
    this.disconnect(false);
    this.wsUrl = targetWs;

    const mux = acquirePhoenixMux(targetWs);
    this.sub = mux.subscribe(DIRECTORY_TOPIC, {
      joinPayload: {
        config: {
          broadcast: { self: false },
        },
      },
      onStatus: (st) => {
        if (!this.closed) this.onStatus(st);
      },
      onFrame: (frame) => {
        if (this.closed || frame.topic !== DIRECTORY_TOPIC) return;
        if (frame.event === 'presence_state') {
          this._applyState(frame.payload || {});
        } else if (frame.event === 'presence_diff') {
          this._applyDiff(frame.payload || {});
        }
      },
    });
  }

  disconnect(clear = true) {
    this.closed = true;
    if (this.sub) {
      try { this.sub.unsubscribe(); } catch {}
      this.sub = null;
    }
    if (clear) {
      this.rawEntries.clear();
      this.verifiedItems.clear();
    }
  }

  async _rebuild() {
    const next = new Map();
    const entries = [...this.rawEntries.values()];
    const verifiedList = await Promise.all(entries.map((m) => verifyPresenceEntry(m)));
    for (const item of verifiedList) {
      if (!item) continue;
      const key = `${item.room}::${item.pk}`;
      const prev = next.get(key);
      if (!prev || (item.verified && !prev.verified) || item.updated_at_ms >= prev.updated_at_ms) {
        next.set(key, item);
      }
    }
    this.verifiedItems = next;
    this.onChange([...next.values()]);
  }

  _applyState(snapshot) {
    this.rawEntries.clear();
    for (const [key, entry] of Object.entries(snapshot || {})) {
      const meta = entry?.metas?.[0];
      if (meta && typeof meta === 'object') this.rawEntries.set(key, meta);
    }
    this._rebuild();
  }

  _applyDiff(diff) {
    let changed = false;
    for (const [key, entry] of Object.entries(diff?.joins || {})) {
      const meta = entry?.metas?.[0];
      if (meta && typeof meta === 'object') {
        this.rawEntries.set(key, meta);
        changed = true;
      }
    }
    for (const key of Object.keys(diff?.leaves || {})) {
      if (this.rawEntries.delete(key)) changed = true;
    }
    if (changed) this._rebuild();
  }
}
