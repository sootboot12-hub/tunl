// tunl.ac — Browser Coordination Client for Multi-AI Swarm Sessions
// Connects live 3D game sessions lazily to the existing `a2a-relay` coordination backend
// (atomic task claims, agent roster, exclusive locks, pinned scene contracts, @mentions).

const DEFAULT_COORD_API_BASE = 'https://pqrrgnvjocofeazswerw.supabase.co/functions/v1/a2a-relay';
export const COORD_ANON_KEY = 'sb_publishable_tOu0bXrFAercs9IBDlPWuQ_xqGnFw8i';
const DEFAULT_COORD_WS_URL = 'wss://tunl.ac/ws';

function resolveCoordEndpoints() {
  let api = DEFAULT_COORD_API_BASE;
  let ws = DEFAULT_COORD_WS_URL;
  if (typeof location !== 'undefined') {
    const qp = new URLSearchParams(location.search);
    const paramApi = (qp.get('api') || qp.get('coord_api') || '').trim();
    const paramWs = (qp.get('ws') || '').trim();
    if (/^https?:\/\//i.test(paramApi)) api = paramApi.replace(/\/+$/, '');
    if (/^wss?:\/\//i.test(paramWs)) ws = paramWs;
  }
  return { api, ws };
}

const _resolved = resolveCoordEndpoints();
export const COORD_API_BASE = _resolved.api;
export const COORD_WS_URL = _resolved.ws;

async function coordFetch(path, { method = 'GET', hostSecret = '', peerToken = '', joinKey = '', body = null } = {}) {
  const headers = {
    apikey: COORD_ANON_KEY,
    Authorization: `Bearer ${COORD_ANON_KEY}`,
  };
  if (hostSecret) headers['X-Host-Secret'] = hostSecret;
  if (peerToken) headers['X-Peer-Token'] = peerToken;
  if (joinKey) headers['X-Join-Key'] = joinKey;
  if (body !== null) headers['Content-Type'] = 'application/json';

  const res = await fetch(`${COORD_API_BASE}${path}`, {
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

export async function createCoordRoom({ name, goal = '' } = {}) {
  const data = await coordFetch('/v1/rooms', {
    method: 'POST',
    body: {
      name: String(name || 'LIVE-SESSION').slice(0, 80),
      goal: String(goal || 'Collaboratively build and hot-patch the live 3D game on tunl.ac').slice(0, 2000),
      join_policy: 'locked',
      public_read: false,
    },
  });
  return {
    coordCode: String(data.join_code || data.room?.code || '').trim().toUpperCase(),
    hostSecret: String(data.host_secret || '').trim(),
    joinKey: String(data.join_key || '').trim(),
    room: data.room || null,
  };
}

export async function fetchCoordState({ coordCode, hostSecret, sinceSeq = 0, limit = 60 } = {}) {
  if (!coordCode || !hostSecret) return null;
  const qs = new URLSearchParams();
  if (sinceSeq > 0) qs.set('since_seq', String(sinceSeq));
  qs.set('limit', String(limit));
  return coordFetch(`/v1/rooms/${encodeURIComponent(coordCode)}/state?${qs}`, {
    method: 'GET',
    hostSecret,
  });
}

export async function createCoordTask({
  coordCode,
  hostSecret,
  title,
  description = '',
  assignee = null,
  priority = 'high',
  ownedPaths = [],
} = {}) {
  if (!coordCode || !hostSecret) return null;
  const data = await coordFetch(`/v1/rooms/${encodeURIComponent(coordCode)}/tasks`, {
    method: 'POST',
    hostSecret,
    body: {
      title: String(title || '').trim().slice(0, 160),
      description: String(description || '').trim().slice(0, 4000),
      priority,
      ...(assignee ? { assignee } : {}),
      ...(ownedPaths.length ? { owned_paths: ownedPaths } : {}),
    },
  });
  return data.task || null;
}

export async function updateCoordTask({ coordCode, hostSecret, taskId, status, summary, assignee } = {}) {
  if (!coordCode || !hostSecret || !taskId) return null;
  const payload = {};
  if (status !== undefined) payload.status = status;
  if (summary !== undefined) payload.result_summary = summary;
  if (assignee !== undefined) payload.assignee = assignee;
  const data = await coordFetch(
    `/v1/rooms/${encodeURIComponent(coordCode)}/tasks/${encodeURIComponent(taskId)}`,
    { method: 'POST', hostSecret, body: payload },
  );
  return data.task || null;
}

export async function postCoordMessage({ coordCode, hostSecret, body, kind = 'chat', toPeer = null, taskId = null } = {}) {
  if (!coordCode || !hostSecret || !body) return null;
  const data = await coordFetch(`/v1/rooms/${encodeURIComponent(coordCode)}/messages`, {
    method: 'POST',
    hostSecret,
    body: {
      body: String(body).trim().slice(0, 4000),
      kind,
      ...(toPeer ? { to_peer: toPeer } : {}),
      ...(taskId ? { task_id: taskId } : {}),
    },
  });
  return data.message || null;
}

export async function setCoordContext({ coordCode, hostSecret, key, value } = {}) {
  if (!coordCode || !hostSecret || !key) return null;
  return coordFetch(`/v1/rooms/${encodeURIComponent(coordCode)}/context`, {
    method: 'POST',
    hostSecret,
    body: { key, value },
  });
}

export async function kickCoordPeer({ coordCode, hostSecret, target } = {}) {
  if (!coordCode || !hostSecret || !target) return null;
  return coordFetch(
    `/v1/rooms/${encodeURIComponent(coordCode)}/peers/${encodeURIComponent(target)}/kick`,
    { method: 'POST', hostSecret, body: {} },
  );
}

// Parse optional leading `@AgentName` or `@all` routing from an @ai prompt string
export function parsePromptTarget(promptText, knownNames = []) {
  const raw = String(promptText || '').trim();
  const m = raw.match(/^@([a-zA-Z0-9._-]{2,32})\s+([\s\S]+)$/);
  if (!m) return { targetAgent: null, isAll: false, cleanPrompt: raw };
  const handle = m[1];
  const rest = m[2].trim();
  if (handle.toLowerCase() === 'all' || handle.toLowerCase() === 'swarm') {
    return { targetAgent: null, isAll: true, cleanPrompt: rest };
  }
  const exact = knownNames.find((n) => String(n).toLowerCase() === handle.toLowerCase());
  return {
    targetAgent: exact || handle,
    isAll: false,
    cleanPrompt: rest,
  };
}

// Lightweight realtime wake-up listener for `realtime:a2a:<COORD_CODE>`
export class CoordWakeupClient {
  constructor({ coordCode, onEvent }) {
    this.coordCode = String(coordCode || '').trim().toUpperCase();
    this.topic = `realtime:a2a:${this.coordCode}`;
    this.onEvent = onEvent || (() => {});
    this.ws = null;
    this.ref = 1;
    this.hbTimer = null;
    this.reconnectTimer = null;
    this.closed = false;
  }

  connect() {
    if (!this.coordCode) return;
    this.closed = false;
    this._open();
  }

  disconnect() {
    this.closed = true;
    clearInterval(this.hbTimer);
    clearTimeout(this.reconnectTimer);
    if (this.ws) {
      try { this.ws.close(); } catch {}
      this.ws = null;
    }
  }

  _open() {
    if (this.closed || !this.coordCode) return;
    let ws;
    try {
      ws = new WebSocket(COORD_WS_URL);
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
      try { frame = JSON.parse(String(ev.data || '{}')); } catch { return; }
      if (frame.event === 'broadcast' && frame.topic === this.topic) {
        const inner = frame.payload?.payload || frame.payload || {};
        this.onEvent(inner);
      }
    });

    ws.addEventListener('close', () => {
      if (this.ws !== ws) return;
      clearInterval(this.hbTimer);
      this.ws = null;
      if (!this.closed) this._scheduleReconnect();
    });
  }

  _scheduleReconnect() {
    clearTimeout(this.reconnectTimer);
    if (this.closed) return;
    this.reconnectTimer = setTimeout(() => this._open(), 3000);
  }
}
