// tunl.ac — Browser Coordination Client for Multi-AI Swarm Sessions
// Connects live 3D game sessions lazily to the existing `a2a-relay` coordination backend
// (atomic task claims, agent roster, exclusive locks, pinned scene contracts, @mentions).

import { acquirePhoenixMux, buildRoomWsUrl } from './ws-mux.js';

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

// Lightweight realtime wake-up listener for `realtime:a2a:<COORD_CODE>` (multiplexed!)
export class CoordWakeupClient {
  constructor({ coordCode, wsUrl = COORD_WS_URL, onEvent }) {
    this.coordCode = String(coordCode || '').trim().toUpperCase();
    this.wsUrl = buildRoomWsUrl(wsUrl, this.coordCode ? `a2a:${this.coordCode}` : '');
    this.topic = `realtime:a2a:${this.coordCode}`;
    this.onEvent = onEvent || (() => {});
    this.sub = null;
    this.closed = false;
  }

  connect() {
    if (!this.coordCode) return;
    this.closed = false;
    if (this.sub) {
      try { this.sub.unsubscribe(); } catch {}
      this.sub = null;
    }
    const mux = acquirePhoenixMux(this.wsUrl);
    this.sub = mux.subscribe(this.topic, {
      joinPayload: { config: { broadcast: { self: false } } },
      onFrame: (frame) => {
        if (this.closed) return;
        if (frame.event === 'broadcast' && frame.topic === this.topic) {
          const inner = frame.payload?.payload || frame.payload || {};
          this.onEvent(inner);
        }
      },
    });
  }

  disconnect() {
    this.closed = true;
    if (this.sub) {
      try { this.sub.unsubscribe(); } catch {}
      this.sub = null;
    }
  }
}
