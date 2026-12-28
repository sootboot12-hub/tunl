// tunl.ac — Parent-Side Multiplayer Bridge (`window.MP`)
// Safely bridges sandboxed (`connect-src 'none'`) 3D game iframes to real-time multiplayer over
// wss://tunl.ac/ws (`realtime:mp:live:<ROOM>`) + BroadcastChannel (<1ms local multi-tab testing).
// Features:
//   - Lazy WebSocket connection (0 connections for single-player games!)
//   - Phoenix Presence + automatic deterministic Host Election & Host Migration
//   - 20 Hz auto-throttled state sync with trailing flush & payload caps
//   - Authoritative host `shared` world state with automatic late-joiner sync
//   - Instant custom game events (`emit` / `onEvent`) with burst rate limiting

import { TUNL_WS_URL, cleanRoomCode } from './shared.js';

const PALETTE = ['#22d3ee', '#a78bfa', '#34d399', '#f59e0b', '#f472b6', '#60a5fa', '#fb7185', '#facc15'];
const STATE_INTERVAL_MS = 50;   // 20 Hz max outgoing state updates
const SHARED_INTERVAL_MS = 66;  // 15 Hz max outgoing shared world updates
const MAX_STATE_BYTES = 2048;
const MAX_EVENT_BYTES = 2048;
const MAX_SHARED_BYTES = 8192;
const EVENT_BURST_CAP = 30;     // max 30 events / sec
const PEER_STALE_MS = 18_000;

function pickColor(seed) {
  let h = 0;
  const s = String(seed || 'p');
  for (let i = 0; i < s.length; i++) h = ((h << 5) - h + s.charCodeAt(i)) | 0;
  return PALETTE[Math.abs(h) % PALETTE.length];
}

function randomPlayerId() {
  const bytes = new Uint8Array(5);
  crypto.getRandomValues(bytes);
  return 'p_' + Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function safeCloneBounded(obj, maxBytes) {
  if (obj === null || obj === undefined) return null;
  try {
    const raw = JSON.stringify(obj);
    if (!raw || raw.length > maxBytes) return null;
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export class TunlMpBridge {
  constructor({ roomCode, name = 'Player', wsUrl = TUNL_WS_URL, onDispatch = () => {}, onPeerNotice = null } = {}) {
    this.roomCode = cleanRoomCode(roomCode) || 'LIVE-000000';
    this.wsUrl = wsUrl;
    this.onDispatch = onDispatch;
    this.onPeerNotice = onPeerNotice;

    this.id = randomPlayerId();
    this.name = String(name || 'Player').trim().slice(0, 24) || 'Player';
    this.color = pickColor(this.id);
    this.joinedAt = Date.now();

    this.active = false;
    this.connected = false;
    this.ws = null;
    this.bc = null;
    this.ref = 1;
    this.hbTimer = null;
    this.keepaliveTimer = null;
    this.reconnectTimer = null;
    this.closed = false;

    this.peers = new Map(); // id -> { id, name, color, joinedAt, state, lastSeen, fromPresence }
    this.myState = {};
    this.shared = {};
    this.hostId = this.id;
    this.isHost = true;

    // 20 Hz state throttling
    this._stateTimer = null;
    this._lastStateSentAt = 0;
    this._lastStateJson = '';
    this._pendingState = false;

    // 15 Hz shared throttling
    this._sharedTimer = null;
    this._lastSharedSentAt = 0;
    this._pendingShared = false;

    // Event burst limiter
    this._eventTokens = EVENT_BURST_CAP;
    this._eventLastRefill = Date.now();

    this._seedSelf();
  }

  get topic() {
    return `realtime:mp:${this.roomCode.toLowerCase()}:main`;
  }

  _seedSelf() {
    this.peers.set(this.id, {
      id: this.id,
      name: this.name,
      color: this.color,
      joinedAt: this.joinedAt,
      state: this.myState,
      lastSeen: Date.now(),
      fromPresence: true,
    });
    this._recomputeHost(false);
  }

  getInitPayload() {
    return {
      type: 'tunl_mp_init',
      self: { id: this.id, name: this.name, color: this.color, joinedAt: this.joinedAt },
      room: this.roomCode,
      connected: this.connected,
      hostId: this.hostId,
      isHost: this.isHost,
      players: this.getPlayersArray(),
      shared: this.shared,
    };
  }

  getPlayersArray() {
    const list = [];
    for (const p of this.peers.values()) {
      list.push({
        id: p.id,
        name: p.name,
        color: p.color,
        joinedAt: p.joinedAt,
        isSelf: p.id === this.id,
        isHost: p.id === this.hostId,
        state: p.state || {},
      });
    }
    list.sort((a, b) => (a.joinedAt - b.joinedAt) || a.id.localeCompare(b.id));
    return list;
  }

  _recomputeHost(emit = true, meta = {}) {
    const list = [...this.peers.values()].sort(
      (a, b) => (a.joinedAt - b.joinedAt) || a.id.localeCompare(b.id),
    );
    const prevHost = this.hostId;
    this.hostId = list.length > 0 ? list[0].id : this.id;
    this.isHost = this.hostId === this.id;
    if (emit) {
      this._pushPlayers(meta);
      if (prevHost !== this.hostId && this.isHost && Object.keys(this.shared).length > 0) {
        this._broadcastRaw({ mp: 'shared', from: this.id, shared: this.shared });
      }
    }
  }

  _pushPlayers(meta = {}) {
    this.onDispatch({
      type: 'tunl_mp_players',
      connected: this.connected,
      hostId: this.hostId,
      isHost: this.isHost,
      players: this.getPlayersArray(),
      joined: meta.joined || null,
      left: meta.left || null,
    });
  }

  _pushShared() {
    this.onDispatch({
      type: 'tunl_mp_shared',
      shared: this.shared,
      hostId: this.hostId,
    });
  }

  setProfile({ name } = {}) {
    const clean = String(name || '').trim().slice(0, 24);
    if (!clean || clean === this.name) return;
    this.name = clean;
    const self = this.peers.get(this.id);
    if (self) self.name = clean;
    this._pushPlayers();
    if (this.active) {
      this._trackPresence();
      this._broadcastRaw({
        mp: 'hello',
        peer: { id: this.id, name: this.name, color: this.color, joinedAt: this.joinedAt },
        state: this.myState,
      });
    }
  }

  activate() {
    if (this.active) {
      this.onDispatch(this.getInitPayload());
      return;
    }
    this.active = true;
    this.closed = false;
    this.joinedAt = Date.now();
    this._seedSelf();
    this._connect();
  }

  switchRoom(nextRoomCode) {
    const clean = cleanRoomCode(nextRoomCode);
    if (!clean || clean === this.roomCode) return;
    const wasActive = this.active;
    this.disconnect();
    this.roomCode = clean;
    this.peers.clear();
    this.myState = {};
    this.shared = {};
    this._lastStateJson = '';
    this.joinedAt = Date.now();
    this._seedSelf();
    if (wasActive) {
      this.activate();
    } else {
      this.onDispatch(this.getInitPayload());
    }
  }

  disconnect() {
    if (this.active) {
      try {
        this._broadcastRaw({ mp: 'bye', id: this.id });
      } catch {}
    }
    this.closed = true;
    this.active = false;
    this.connected = false;
    clearInterval(this.hbTimer);
    clearInterval(this.keepaliveTimer);
    clearTimeout(this.reconnectTimer);
    clearTimeout(this._stateTimer);
    clearTimeout(this._sharedTimer);
    if (this.bc) {
      try { this.bc.close(); } catch {}
      this.bc = null;
    }
    if (this.ws) {
      try { this.ws.close(); } catch {}
      this.ws = null;
    }
  }

  _connect() {
    if (typeof BroadcastChannel !== 'undefined') {
      try {
        this.bc = new BroadcastChannel(`tunl-mp:${this.roomCode}`);
        this.bc.onmessage = (ev) => this._handleMpMessage(ev.data);
      } catch {
        this.bc = null;
      }
    }
    this._openWs();
    clearInterval(this.keepaliveTimer);
    this.keepaliveTimer = setInterval(() => {
      if (!this.active) return;
      this._broadcastRaw({
        mp: 'ping',
        peer: { id: this.id, name: this.name, color: this.color, joinedAt: this.joinedAt },
      });
      const now = Date.now();
      let changed = false;
      for (const [pid, p] of this.peers.entries()) {
        if (pid === this.id || p.fromPresence) continue;
        if (now - p.lastSeen > PEER_STALE_MS) {
          this.peers.delete(pid);
          changed = true;
        }
      }
      if (changed) this._recomputeHost(true);
    }, 6000);
  }

  _openWs() {
    if (this.closed || !this.active) return;
    let ws;
    try {
      const sep = this.wsUrl.includes('?') ? '&' : '?';
      ws = new WebSocket(`${this.wsUrl}${sep}room=mp:${encodeURIComponent(this.roomCode.toLowerCase())}:main`);
    } catch {
      this._scheduleReconnect();
      return;
    }
    this.ws = ws;

    ws.addEventListener('open', () => {
      if (this.ws !== ws) return;
      ws.send(JSON.stringify({
        topic: this.topic,
        event: 'phx_join',
        payload: {
          config: {
            broadcast: { self: false },
            presence: { key: this.id },
          },
        },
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
      try { frame = JSON.parse(String(ev.data || '{}')); } catch { return; }
      if (frame.topic !== this.topic) return;

      if (frame.event === 'phx_reply' && frame.payload?.status === 'ok') {
        if (!this.connected) {
          this.connected = true;
          this._trackPresence();
          this._broadcastRaw({
            mp: 'hello',
            peer: { id: this.id, name: this.name, color: this.color, joinedAt: this.joinedAt },
            state: this.myState,
            wantSync: true,
          });
          this.onDispatch(this.getInitPayload());
        }
        return;
      }

      if (frame.event === 'presence_state') {
        this._applyPresenceState(frame.payload || {});
        return;
      }

      if (frame.event === 'presence_diff') {
        this._applyPresenceDiff(frame.payload || {});
        return;
      }

      if (frame.event === 'broadcast') {
        const inner = frame.payload?.payload;
        if (inner) this._handleMpMessage(inner);
      }
    });

    ws.addEventListener('close', () => {
      if (this.ws !== ws) return;
      clearInterval(this.hbTimer);
      this.ws = null;
      this.connected = false;
      if (!this.closed && this.active) {
        this._scheduleReconnect();
      }
    });

    ws.addEventListener('error', () => {});
  }

  _scheduleReconnect() {
    clearTimeout(this.reconnectTimer);
    if (this.closed || !this.active) return;
    this.reconnectTimer = setTimeout(() => this._openWs(), 2000);
  }

  _trackPresence() {
    if (!this.ws || this.ws.readyState !== 1) return;
    this.ws.send(JSON.stringify({
      topic: this.topic,
      event: 'presence',
      payload: {
        type: 'presence',
        event: 'track',
        payload: {
          id: this.id,
          name: this.name,
          color: this.color,
          joinedAt: this.joinedAt,
        },
      },
      ref: String(this.ref++),
    }));
  }

  _applyPresenceState(snapshot) {
    const presentIds = new Set([this.id]);
    const now = Date.now();
    for (const [key, entry] of Object.entries(snapshot || {})) {
      const meta = entry?.metas?.[0];
      const pid = String(meta?.id || key || '').trim();
      if (!pid || pid === this.id) continue;
      presentIds.add(pid);
      const prev = this.peers.get(pid);
      this.peers.set(pid, {
        id: pid,
        name: String(meta?.name || prev?.name || 'Player').slice(0, 24),
        color: String(meta?.color || prev?.color || pickColor(pid)),
        joinedAt: Number(meta?.joinedAt || prev?.joinedAt || now),
        state: prev?.state || {},
        lastSeen: now,
        fromPresence: true,
      });
    }
    for (const [pid, p] of this.peers.entries()) {
      if (pid !== this.id && p.fromPresence && !presentIds.has(pid)) {
        this.peers.delete(pid);
      }
    }
    this._recomputeHost(true);
  }

  _applyPresenceDiff(diff) {
    const now = Date.now();
    let joinedPeer = null;
    let leftPeer = null;

    for (const [key, entry] of Object.entries(diff?.joins || {})) {
      const meta = entry?.metas?.[0];
      const pid = String(meta?.id || key || '').trim();
      if (!pid || pid === this.id) continue;
      const existed = this.peers.has(pid);
      const prev = this.peers.get(pid);
      const p = {
        id: pid,
        name: String(meta?.name || prev?.name || 'Player').slice(0, 24),
        color: String(meta?.color || prev?.color || pickColor(pid)),
        joinedAt: Number(meta?.joinedAt || prev?.joinedAt || now),
        state: prev?.state || {},
        lastSeen: now,
        fromPresence: true,
      };
      this.peers.set(pid, p);
      if (!existed) {
        joinedPeer = { id: p.id, name: p.name, color: p.color };
        this.onPeerNotice?.('join', p, this.peers.size);
      }
    }

    for (const [key, entry] of Object.entries(diff?.leaves || {})) {
      const meta = entry?.metas?.[0];
      const pid = String(meta?.id || key || '').trim();
      if (!pid || pid === this.id) continue;
      const prev = this.peers.get(pid);
      if (prev) {
        this.peers.delete(pid);
        leftPeer = { id: prev.id, name: prev.name, color: prev.color };
        this.onPeerNotice?.('leave', prev, this.peers.size);
      }
    }

    if (joinedPeer || leftPeer) {
      this._recomputeHost(true, { joined: joinedPeer, left: leftPeer });
      if (joinedPeer) {
        // Send our current state + shared world state to newly joined peer
        this._broadcastRaw({
          mp: 'hello',
          peer: { id: this.id, name: this.name, color: this.color, joinedAt: this.joinedAt },
          state: this.myState,
        });
        if (this.isHost && Object.keys(this.shared).length > 0) {
          this._broadcastRaw({ mp: 'shared', from: this.id, shared: this.shared });
        }
      }
    }
  }

  _broadcastRaw(payload) {
    if (this.bc) {
      try { this.bc.postMessage(payload); } catch {}
    }
    if (!this.ws || this.ws.readyState !== 1) return;
    this.ws.send(JSON.stringify({
      topic: this.topic,
      event: 'broadcast',
      payload: { type: 'broadcast', event: 'mp', payload },
      ref: String(this.ref++),
    }));
  }

  _handleMpMessage(msg) {
    if (!msg || typeof msg !== 'object') return;
    const now = Date.now();

    if (msg.mp === 'hello' || msg.mp === 'ping') {
      const peer = msg.peer;
      if (!peer?.id || peer.id === this.id) return;
      const existed = this.peers.has(peer.id);
      const prev = this.peers.get(peer.id);
      const next = {
        id: String(peer.id).slice(0, 32),
        name: String(peer.name || prev?.name || 'Player').slice(0, 24),
        color: String(peer.color || prev?.color || pickColor(peer.id)),
        joinedAt: Number(peer.joinedAt || prev?.joinedAt || now),
        state: msg.state && typeof msg.state === 'object' ? msg.state : (prev?.state || {}),
        lastSeen: now,
        fromPresence: Boolean(prev?.fromPresence),
      };
      this.peers.set(next.id, next);
      if (!existed) {
        this.onPeerNotice?.('join', next, this.peers.size);
      }
      this._recomputeHost(true, existed ? {} : { joined: { id: next.id, name: next.name, color: next.color } });
      if (msg.wantSync) {
        this._broadcastRaw({
          mp: 'hello',
          peer: { id: this.id, name: this.name, color: this.color, joinedAt: this.joinedAt },
          state: this.myState,
        });
        if (this.isHost && Object.keys(this.shared).length > 0) {
          this._broadcastRaw({ mp: 'shared', from: this.id, shared: this.shared });
        }
      }
      return;
    }

    if (msg.mp === 'bye' && msg.id && msg.id !== this.id) {
      const prev = this.peers.get(msg.id);
      if (prev) {
        this.peers.delete(msg.id);
        this.onPeerNotice?.('leave', prev, this.peers.size);
        this._recomputeHost(true, { left: { id: prev.id, name: prev.name, color: prev.color } });
      }
      return;
    }

    if (msg.mp === 'state' && msg.from && msg.from !== this.id && msg.state && typeof msg.state === 'object') {
      const prev = this.peers.get(msg.from);
      if (prev) {
        prev.state = msg.state;
        prev.lastSeen = now;
      } else {
        this.peers.set(msg.from, {
          id: String(msg.from).slice(0, 32),
          name: String(msg.name || 'Player').slice(0, 24),
          color: String(msg.color || pickColor(msg.from)),
          joinedAt: Number(msg.joinedAt || now),
          state: msg.state,
          lastSeen: now,
          fromPresence: false,
        });
        this._recomputeHost(false);
      }
      this._pushPlayers();
      return;
    }

    if (msg.mp === 'shared' && msg.shared && typeof msg.shared === 'object') {
      // Only accept shared world state from current elected host
      if (msg.from && this.hostId && msg.from !== this.hostId) return;
      const safe = safeCloneBounded(msg.shared, MAX_SHARED_BYTES);
      if (!safe) return;
      this.shared = safe;
      this._pushShared();
      return;
    }

    if (msg.mp === 'event' && typeof msg.event === 'string' && msg.from !== this.id) {
      const sender = this.peers.get(msg.from);
      this.onDispatch({
        type: 'tunl_mp_event',
        event: msg.event,
        data: msg.data ?? null,
        from: sender
          ? { id: sender.id, name: sender.name, color: sender.color, isHost: sender.id === this.hostId }
          : { id: String(msg.from || 'peer'), name: String(msg.name || 'Player'), color: String(msg.color || '#22d3ee'), isHost: false },
      });
    }
  }

  // ---------- Messages from Sandboxed Game Iframe ----------
  handleIframeMessage(d) {
    if (!d || typeof d !== 'object') return false;

    if (d.type === 'tunl_mp_ready') {
      this.onDispatch(this.getInitPayload());
      return true;
    }

    if (d.type === 'tunl_mp_activate') {
      this.activate();
      return true;
    }

    if (d.type === 'tunl_mp_set_state') {
      if (!this.active) this.activate();
      const safe = safeCloneBounded(d.state, MAX_STATE_BYTES);
      if (!safe || typeof safe !== 'object') return true;
      this.myState = d.replace ? safe : Object.assign({}, this.myState, safe);
      const self = this.peers.get(this.id);
      if (self) self.state = this.myState;
      this._scheduleStateFlush();
      return true;
    }

    if (d.type === 'tunl_mp_set_shared') {
      if (!this.active) this.activate();
      if (!this.isHost) return true;
      const nextRaw = d.replace ? d.shared : Object.assign({}, this.shared, d.shared || {});
      const safe = safeCloneBounded(nextRaw, MAX_SHARED_BYTES);
      if (!safe || typeof safe !== 'object') return true;
      this.shared = safe;
      this._pushShared();
      this._scheduleSharedFlush();
      return true;
    }

    if (d.type === 'tunl_mp_emit') {
      if (!this.active) this.activate();
      const evName = String(d.event || '').trim().replace(/[^a-zA-Z0-9._:-]/g, '').slice(0, 40);
      if (!evName) return true;
      const now = Date.now();
      const elapsed = (now - this._eventLastRefill) / 1000;
      this._eventLastRefill = now;
      this._eventTokens = Math.min(EVENT_BURST_CAP, this._eventTokens + elapsed * EVENT_BURST_CAP);
      if (this._eventTokens < 1) return true;
      this._eventTokens -= 1;

      const safeData = d.data === undefined ? null : safeCloneBounded(d.data, MAX_EVENT_BYTES);
      if (d.data !== undefined && safeData === null) return true;
      this._broadcastRaw({
        mp: 'event',
        from: this.id,
        name: this.name,
        color: this.color,
        event: evName,
        data: safeData,
      });
      return true;
    }

    return false;
  }

  _scheduleStateFlush() {
    const now = Date.now();
    const wait = STATE_INTERVAL_MS - (now - this._lastStateSentAt);
    if (wait <= 0) {
      clearTimeout(this._stateTimer);
      this._stateTimer = null;
      this._flushState();
    } else if (!this._stateTimer) {
      this._pendingState = true;
      this._stateTimer = setTimeout(() => {
        this._stateTimer = null;
        if (this._pendingState) {
          this._pendingState = false;
          this._flushState();
        }
      }, wait);
    } else {
      this._pendingState = true;
    }
  }

  _flushState() {
    const json = JSON.stringify(this.myState);
    if (json === this._lastStateJson) return;
    this._lastStateJson = json;
    this._lastStateSentAt = Date.now();
    this._broadcastRaw({
      mp: 'state',
      from: this.id,
      name: this.name,
      color: this.color,
      joinedAt: this.joinedAt,
      state: this.myState,
    });
  }

  _scheduleSharedFlush() {
    const now = Date.now();
    const wait = SHARED_INTERVAL_MS - (now - this._lastSharedSentAt);
    if (wait <= 0) {
      clearTimeout(this._sharedTimer);
      this._sharedTimer = null;
      this._flushShared();
    } else if (!this._sharedTimer) {
      this._pendingShared = true;
      this._sharedTimer = setTimeout(() => {
        this._sharedTimer = null;
        if (this._pendingShared) {
          this._pendingShared = false;
          this._flushShared();
        }
      }, wait);
    } else {
      this._pendingShared = true;
    }
  }

  _flushShared() {
    this._lastSharedSentAt = Date.now();
    this._broadcastRaw({
      mp: 'shared',
      from: this.id,
      shared: this.shared,
    });
  }
}
