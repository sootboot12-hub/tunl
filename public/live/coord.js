// tunl.ac — Browser Coordination Client for Multi-AI Swarm Sessions
// Connects live 3D game sessions lazily to the existing `a2a-relay` coordination backend
// (atomic task claims, agent roster, exclusive locks, pinned scene contracts, @mentions).

import { acquirePhoenixMux, buildRoomWsUrl } from './ws-mux.js';
import { getRuntimeConfig, isSupabaseUrl } from './runtime-config.js';

export const COORD_ANON_KEY = 'sb_publishable_tOu0bXrFAercs9IBDlPWuQ_xqGnFw8i';
export const COORD_API_BASE = getRuntimeConfig().coordApiBase;
export const COORD_WS_URL = getRuntimeConfig().wsUrl;

async function coordFetch(path, { method = 'GET', hostSecret = '', peerToken = '', joinKey = '', body = null, apiBase = '' } = {}) {
  const effectiveBase = (apiBase || getRuntimeConfig().coordApiBase).replace(/\/+$/, '');
  const headers = {};
  if (isSupabaseUrl(effectiveBase)) {
    headers.apikey = COORD_ANON_KEY;
    headers.Authorization = `Bearer ${COORD_ANON_KEY}`;
  }
  if (hostSecret) headers['X-Host-Secret'] = hostSecret;
  if (peerToken) headers['X-Peer-Token'] = peerToken;
  if (joinKey) headers['X-Join-Key'] = joinKey;
  if (body !== null) headers['Content-Type'] = 'application/json';

  const res = await fetch(`${effectiveBase}${path}`, {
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

export async function createCoordRoom({ name, goal = '', apiBase = '' } = {}) {
  const cfg = getRuntimeConfig();
  const effectiveApiBase = (apiBase || cfg.coordApiBase).replace(/\/+$/, '');
  const effectiveWsUrl = cfg.wsUrl || COORD_WS_URL;
  const data = await coordFetch('/v1/rooms', {
    method: 'POST',
    apiBase: effectiveApiBase,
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
    apiBase: effectiveApiBase,
    wsUrl: effectiveWsUrl,
    room: data.room || null,
  };
}

export async function fetchCoordState({ coordCode, hostSecret, apiBase = '', sinceSeq = 0, limit = 60 } = {}) {
  if (!coordCode || !hostSecret) return null;
  const qs = new URLSearchParams();
  if (sinceSeq > 0) qs.set('since_seq', String(sinceSeq));
  qs.set('limit', String(limit));
  return coordFetch(`/v1/rooms/${encodeURIComponent(coordCode)}/state?${qs}`, {
    method: 'GET',
    hostSecret,
    apiBase,
  });
}

export async function createCoordTask({
  coordCode,
  hostSecret,
  apiBase = '',
  title,
  prompt = '',
  description = '',
  clientRequestId = '',
  assignee = null,
  priority = 'high',
  ownedPaths = [],
  dependsOn = [],
  targetRole = '',
  autoAssign = false,
} = {}) {
  if (!coordCode || !hostSecret) return null;
  const rawTitle = String(title || '').trim();
  const rawPrompt = String(prompt || '').trim();
  const fullPrompt = rawPrompt || (rawTitle.length > 160 ? rawTitle : '');
  const shortTitle = rawTitle.slice(0, 160);
  const baseDesc = String(description || '').trim();
  let finalDesc = baseDesc;
  if (fullPrompt && fullPrompt.length > 160 && !baseDesc.includes(fullPrompt)) {
    finalDesc = baseDesc ? `${baseDesc}\n\n[Prompt]\n${fullPrompt}` : `[Prompt]\n${fullPrompt}`;
  }
  const reqId = String(clientRequestId || '').trim().slice(0, 128);
  const data = await coordFetch(`/v1/rooms/${encodeURIComponent(coordCode)}/tasks`, {
    method: 'POST',
    hostSecret,
    apiBase,
    body: {
      title: shortTitle,
      description: finalDesc.slice(0, 4000),
      priority,
      ...(fullPrompt ? { prompt: fullPrompt.slice(0, 4000) } : {}),
      ...(reqId ? { client_request_id: reqId } : {}),
      ...(assignee ? { assignee } : {}),
      ...(ownedPaths.length ? { owned_paths: ownedPaths } : {}),
      ...(dependsOn.length ? { depends_on: dependsOn } : {}),
      ...(targetRole ? { target_role: targetRole } : {}),
      ...(autoAssign ? { auto_assign: true } : {}),
    },
  });
  return data.task || null;
}

export async function updateCoordTask({ coordCode, hostSecret, apiBase = '', taskId, status, summary, assignee } = {}) {
  if (!coordCode || !hostSecret || !taskId) return null;
  const payload = {};
  if (status !== undefined) payload.status = status;
  if (summary !== undefined) payload.result_summary = summary;
  if (assignee !== undefined) payload.assignee = assignee;
  const data = await coordFetch(
    `/v1/rooms/${encodeURIComponent(coordCode)}/tasks/${encodeURIComponent(taskId)}`,
    { method: 'POST', hostSecret, apiBase, body: payload },
  );
  return data.task || null;
}

export async function postCoordMessage({ coordCode, hostSecret, apiBase = '', body, kind = 'chat', toPeer = null, taskId = null } = {}) {
  if (!coordCode || !hostSecret || !body) return null;
  const data = await coordFetch(`/v1/rooms/${encodeURIComponent(coordCode)}/messages`, {
    method: 'POST',
    hostSecret,
    apiBase,
    body: {
      body: String(body).trim().slice(0, 4000),
      kind,
      ...(toPeer ? { to_peer: toPeer } : {}),
      ...(taskId ? { task_id: taskId } : {}),
    },
  });
  return data.message || null;
}

export async function setCoordContext({ coordCode, hostSecret, apiBase = '', key, value } = {}) {
  if (!coordCode || !hostSecret || !key) return null;
  return coordFetch(`/v1/rooms/${encodeURIComponent(coordCode)}/context`, {
    method: 'POST',
    hostSecret,
    apiBase,
    body: { key, value },
  });
}

export async function kickCoordPeer({ coordCode, hostSecret, apiBase = '', target } = {}) {
  if (!coordCode || !hostSecret || !target) return null;
  return coordFetch(
    `/v1/rooms/${encodeURIComponent(coordCode)}/peers/${encodeURIComponent(target)}/kick`,
    { method: 'POST', hostSecret, apiBase, body: {} },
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
  constructor({ coordCode, wsUrl = '', onEvent }) {
    this.coordCode = String(coordCode || '').trim().toUpperCase();
    const baseWs = wsUrl || getRuntimeConfig().wsUrl || COORD_WS_URL;
    this.wsUrl = buildRoomWsUrl(baseWs, this.coordCode ? `a2a:${this.coordCode}` : '');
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
