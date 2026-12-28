// Shared Phoenix WebSocket Multiplexer for tunl.ac
// Consolidates multiple Phoenix topics (live stage, window.MP multiplayer, a2a swarm wakeups)
// onto ONE WebSocket + ONE 25s heartbeat timer per browser tab (cuts CCU & overhead by 3x).

const pool = new Map(); // wsUrl -> PhoenixMux

export function buildRoomWsUrl(baseUrl, roomKey = '') {
  const base = String(baseUrl || 'wss://tunl.ac/ws').trim();
  const cleanKey = String(roomKey || '')
    .trim()
    .replace(/[^a-zA-Z0-9:_-]/g, '')
    .slice(0, 80);
  if (!cleanKey) return base;
  try {
    const u = new URL(base);
    if (!u.searchParams.has('room')) {
      u.searchParams.set('room', cleanKey);
    }
    return u.toString();
  } catch {
    if (/[?&]room=/.test(base)) return base;
    const sep = base.includes('?') ? '&' : '?';
    return `${base}${sep}room=${encodeURIComponent(cleanKey)}`;
  }
}

class PhoenixMux {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.ws = null;
    this.ref = 1;
    this.hbTimer = null;
    this.reconnectTimer = null;
    this.reconnectAttempt = 0;
    this.topics = new Map(); // topic -> { joinPayload, joined, subs: Set<Sub> }
    this.disposed = false;
  }

  isOpen() {
    return Boolean(this.ws && this.ws.readyState === 1);
  }

  subscribe(topic, { joinPayload = { config: { broadcast: { self: false } } }, onStatus = () => {}, onFrame = () => {} } = {}) {
    if (!topic) return { unsubscribe() {}, send: () => false, isOpen: () => false };

    let entry = this.topics.get(topic);
    const isNewTopic = !entry;
    if (!entry) {
      entry = { joinPayload, joined: false, subs: new Set() };
      this.topics.set(topic, entry);
    } else if (joinPayload?.config?.presence?.key && !entry.joinPayload?.config?.presence?.key) {
      entry.joinPayload = joinPayload;
    }

    const sub = { topic, onStatus, onFrame };
    entry.subs.add(sub);

    if (this.isOpen()) {
      if (isNewTopic || !entry.joined) {
        onStatus('connecting');
        this._sendJoin(topic, entry.joinPayload);
      } else {
        onStatus('connected');
      }
    } else {
      onStatus('connecting');
      if (!this.ws && !this.reconnectTimer) {
        this._open();
      }
    }

    return {
      send: (event, payload) => this.sendTopic(topic, event, payload),
      isOpen: () => this.isOpen(),
      unsubscribe: () => this._unsubscribe(sub),
    };
  }

  sendTopic(topic, event, payload) {
    if (!this.isOpen()) return false;
    try {
      this.ws.send(JSON.stringify({
        topic,
        event,
        payload,
        ref: String(this.ref++),
      }));
      return true;
    } catch {
      return false;
    }
  }

  _sendJoin(topic, joinPayload) {
    this.sendTopic(topic, 'phx_join', joinPayload || { config: { broadcast: { self: false } } });
  }

  _unsubscribe(sub) {
    const entry = this.topics.get(sub.topic);
    if (!entry) return;
    entry.subs.delete(sub);
    if (entry.subs.size === 0) {
      this.topics.delete(sub.topic);
      if (this.isOpen()) {
        this.sendTopic(sub.topic, 'phx_leave', {});
      }
    }
    if (this.topics.size === 0) {
      this._dispose();
    }
  }

  _open() {
    if (this.disposed || this.topics.size === 0) return;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;

    let ws;
    try {
      ws = new WebSocket(this.wsUrl);
    } catch {
      this._notifyAllStatus('error');
      this._scheduleReconnect();
      return;
    }
    this.ws = ws;

    ws.addEventListener('open', () => {
      if (this.ws !== ws) return;
      this.reconnectAttempt = 0;
      for (const [topic, entry] of this.topics.entries()) {
        entry.joined = false;
        this._sendJoin(topic, entry.joinPayload);
      }
      clearInterval(this.hbTimer);
      this.hbTimer = setInterval(() => {
        if (ws.readyState === 1) {
          ws.send(JSON.stringify({
            topic: 'phoenix',
            event: 'heartbeat',
            payload: {},
            ref: String(this.ref++),
          }));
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
      if (!frame || typeof frame.topic !== 'string') return;
      const entry = this.topics.get(frame.topic);
      if (!entry) return;

      if (frame.event === 'phx_reply' && frame.payload?.status === 'ok' && !entry.joined) {
        entry.joined = true;
        for (const sub of entry.subs) {
          try { sub.onStatus('connected'); } catch {}
        }
      }
      for (const sub of entry.subs) {
        try { sub.onFrame(frame); } catch {}
      }
    });

    ws.addEventListener('error', () => {
      if (this.ws === ws) this._notifyAllStatus('error');
    });

    ws.addEventListener('close', () => {
      if (this.ws !== ws) return;
      clearInterval(this.hbTimer);
      this.hbTimer = null;
      this.ws = null;
      for (const entry of this.topics.values()) {
        entry.joined = false;
      }
      if (!this.disposed && this.topics.size > 0) {
        this._notifyAllStatus('reconnecting');
        this._scheduleReconnect();
      }
    });
  }

  _notifyAllStatus(st) {
    for (const entry of this.topics.values()) {
      for (const sub of entry.subs) {
        try { sub.onStatus(st); } catch {}
      }
    }
  }

  _scheduleReconnect() {
    clearTimeout(this.reconnectTimer);
    if (this.disposed || this.topics.size === 0) return;
    const baseDelay = Math.min(8000, 1500 * Math.pow(1.6, this.reconnectAttempt));
    const jitter = Math.floor(Math.random() * 400);
    this.reconnectAttempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this._open();
    }, baseDelay + jitter);
  }

  _dispose() {
    this.disposed = true;
    clearInterval(this.hbTimer);
    clearTimeout(this.reconnectTimer);
    this.hbTimer = null;
    this.reconnectTimer = null;
    if (this.ws) {
      try { this.ws.close(); } catch {}
      this.ws = null;
    }
    if (pool.get(this.wsUrl) === this) {
      pool.delete(this.wsUrl);
    }
  }
}

export function acquirePhoenixMux(wsUrl) {
  const key = String(wsUrl || 'wss://tunl.ac/ws').trim();
  let mux = pool.get(key);
  if (!mux || mux.disposed) {
    mux = new PhoenixMux(key);
    pool.set(key, mux);
  }
  return mux;
}
