// tunl.ac — Multi-Agent Project Coordination & A2A Relay Edge Function
// Supports:
//   - Project Coordination Rooms (/v1/rooms/*): shared goal, peer status & file-path locks
//     with conflict detection, atomic task board, peer-to-peer messages/@mentions/handoffs
//     with safe file attachments, pinned shared context/contracts, and <100ms Realtime wake-up.
//   - Legacy A2A Push/Reply Channels (/v1/channels/*): preserved for backwards compatibility.

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.49.1';

const BUCKET = 'a2a-blobs';
const MAX_FILES = 16;
const MAX_FILE_BYTES = 256 * 1024;
const MAX_TOTAL_BYTES = 1024 * 1024;
const MAX_CONTEXT_BYTES = 64 * 1024;
const MAX_MSG_CHARS = 32_000;
const ACTIVE_PEER_WINDOW_MS = 2 * 60 * 60 * 1000; // 2 hours for active path lock conflicts
const ONLINE_PEER_WINDOW_MS = 5 * 60 * 1000; // 5 minutes for online dot
const FORBIDDEN_PREFIXES = ['.git/', '.ssh/', '.env', '.tunl/', '.tunl-a2a/'];
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

const VALID_TASK_STATUSES = new Set(['open', 'in_progress', 'review', 'blocked', 'done']);
const VALID_PRIORITIES = new Set(['low', 'normal', 'high', 'urgent']);
const VALID_PEER_STATUSES = new Set(['idle', 'working', 'blocked', 'done', 'offline']);
const VALID_MSG_KINDS = new Set([
  'chat',
  'handoff',
  'decision',
  'question',
  'blocker',
  'status',
  'system',
]);

const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers':
    'authorization, x-client-info, apikey, content-type, x-host-secret, x-peer-token',
  'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS',
};

interface FilePayload {
  path: string;
  content: string;
}

interface PathConflict {
  agent_a: string;
  path_a: string;
  agent_b: string;
  path_b: string;
}

function jsonResp(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...CORS_HEADERS,
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  });
}

function errResp(message: string, status = 400, extra?: Record<string, unknown>): Response {
  return jsonResp({ error: message, ...(extra ?? {}) }, status);
}

function getServiceClient() {
  const url = Deno.env.get('SUPABASE_URL') ?? '';
  const key = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
  if (!url || !key) throw new Error('Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY');
  return createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
}

async function sha256Hex(input: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function randomChars(len: number): string {
  const bytes = new Uint8Array(len);
  crypto.getRandomValues(bytes);
  let out = '';
  for (let i = 0; i < len; i++) {
    out += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
  }
  return out;
}

function genRoomCode(name: string): string {
  const clean = name.replace(/[^a-zA-Z0-9]/g, '').slice(0, 3).toUpperCase();
  const prefix = clean.length >= 2 ? clean : 'PRJ';
  return `${prefix}-${randomChars(6)}`;
}

function genLegacyCode(name: string): string {
  const clean = name.replace(/[^a-zA-Z0-9]/g, '').slice(0, 3).toUpperCase();
  const prefix = clean.length >= 2 ? clean : 'TNL';
  return `${prefix}-${randomChars(4)}`;
}

function shortId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replaceAll('-', '').slice(0, 8)}`;
}

function cleanPeerName(raw: unknown, fallback = 'agent'): string {
  const s = String(raw ?? '')
    .trim()
    .replace(/\s+/g, '-')
    .replace(/[^a-zA-Z0-9._-]/g, '')
    .slice(0, 48);
  return s || fallback;
}

function cleanContextKey(raw: unknown): string | null {
  const s = String(raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '-')
    .replace(/[^a-z0-9._-]/g, '')
    .slice(0, 64);
  return s || null;
}

function normalizeRelPath(raw: string): string | null {
  const trimmed = String(raw || '').trim().replaceAll('\\', '/');
  if (!trimmed || trimmed.startsWith('/') || trimmed.includes(':')) return null;
  const parts: string[] = [];
  for (const seg of trimmed.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..' || seg.includes('\0')) return null;
    parts.push(seg);
  }
  return parts.length ? parts.join('/') : null;
}

function normalizePathPattern(raw: unknown): string | null {
  const trimmed = String(raw ?? '').trim().replaceAll('\\', '/').replace(/^\.\//, '');
  if (!trimmed || trimmed.startsWith('/') || trimmed.includes('..') || trimmed.includes('\0')) {
    return null;
  }
  const cleaned = trimmed.replace(/\/+$/, '');
  if (!cleaned) return null;
  return cleaned.slice(0, 180);
}

function normalizePathList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const p = normalizePathPattern(item);
    if (p && !seen.has(p)) {
      seen.add(p);
      out.push(p);
    }
    if (out.length >= 32) break;
  }
  return out;
}

function globToRegex(glob: string): RegExp {
  const clean = glob.trim().replace(/^\.\//, '');
  let re = '^';
  for (let i = 0; i < clean.length; i++) {
    const c = clean[i];
    if (c === '*' && clean[i + 1] === '*') {
      re += '.*';
      i++;
      if (clean[i + 1] === '/') i++;
    } else if (c === '*') {
      re += '[^/]*';
    } else if (c === '?') {
      re += '[^/]';
    } else if ('\\^$+?.()|[]{}'.includes(c)) {
      re += '\\' + c;
    } else {
      re += c;
    }
  }
  return new RegExp(re + '$');
}

function staticDirPrefix(pattern: string): { prefix: string; isWildcard: boolean } {
  const idx = pattern.search(/[*?]/);
  if (idx === -1) return { prefix: pattern, isWildcard: false };
  const before = pattern.slice(0, idx).replace(/\/+$/, '');
  return { prefix: before, isWildcard: true };
}

function pathsOverlap(aRaw: string, bRaw: string): boolean {
  const a = aRaw.trim().replace(/^\.\//, '').replace(/\/+$/, '');
  const b = bRaw.trim().replace(/^\.\//, '').replace(/\/+$/, '');
  if (!a || !b) return false;
  if (a === b) return true;
  if (a === '*' || a === '**' || b === '*' || b === '**') return true;

  // Direct glob match in either direction
  if (globToRegex(a).test(b) || globToRegex(b).test(a)) return true;

  // Check directory prefix containment (e.g. `src/api/**` vs `src/api/auth/**` or `src/api` vs `src/api/foo.ts`)
  const pa = staticDirPrefix(a);
  const pb = staticDirPrefix(b);

  if (a.endsWith('/**') || a.endsWith('/*') || !pa.isWildcard) {
    const dirA = pa.prefix;
    if (dirA && (b === dirA || b.startsWith(dirA + '/'))) {
      // If a is single-level `dir/*`, only overlap if b has no extra nesting or is a wildcard inside dir
      if (a.endsWith('/*') && !a.endsWith('/**')) {
        const rest = b.slice(dirA.length + 1);
        if (!rest.includes('/') || rest.startsWith('*')) return true;
      } else {
        return true;
      }
    }
  }
  if (b.endsWith('/**') || b.endsWith('/*') || !pb.isWildcard) {
    const dirB = pb.prefix;
    if (dirB && (a === dirB || a.startsWith(dirB + '/'))) {
      if (b.endsWith('/*') && !b.endsWith('/**')) {
        const rest = a.slice(dirB.length + 1);
        if (!rest.includes('/') || rest.startsWith('*')) return true;
      } else {
        return true;
      }
    }
  }
  return false;
}

function computePeerConflicts(peers: Record<string, unknown>[], nowMs = Date.now()): PathConflict[] {
  const active = peers.filter((p) => {
    const status = String(p.status ?? 'idle');
    if (status === 'done' || status === 'offline') return false;
    const seenMs = Date.parse(String(p.last_seen ?? ''));
    if (Number.isFinite(seenMs) && nowMs - seenMs > ACTIVE_PEER_WINDOW_MS) return false;
    return Array.isArray(p.owned_paths) && p.owned_paths.length > 0;
  });

  const conflicts: PathConflict[] = [];
  const seenKeys = new Set<string>();

  for (let i = 0; i < active.length; i++) {
    const a = active[i];
    const pathsA = a.owned_paths as string[];
    for (let j = i + 1; j < active.length; j++) {
      const b = active[j];
      const pathsB = b.owned_paths as string[];
      for (const pa of pathsA) {
        for (const pb of pathsB) {
          if (pathsOverlap(pa, pb)) {
            const key = `${a.name}|${pa}|${b.name}|${pb}`;
            if (!seenKeys.has(key)) {
              seenKeys.add(key);
              conflicts.push({
                agent_a: String(a.name),
                path_a: pa,
                agent_b: String(b.name),
                path_b: pb,
              });
            }
          }
        }
      }
    }
  }
  return conflicts;
}

function computeCandidateConflicts(
  myName: string,
  myPaths: string[],
  peers: Record<string, unknown>[],
  nowMs = Date.now(),
): PathConflict[] {
  if (!myPaths.length) return [];
  const conflicts: PathConflict[] = [];
  for (const other of peers) {
    if (String(other.name).toLowerCase() === myName.toLowerCase()) continue;
    const status = String(other.status ?? 'idle');
    if (status === 'done' || status === 'offline') continue;
    const seenMs = Date.parse(String(other.last_seen ?? ''));
    if (Number.isFinite(seenMs) && nowMs - seenMs > ACTIVE_PEER_WINDOW_MS) continue;
    const otherPaths = Array.isArray(other.owned_paths) ? (other.owned_paths as string[]) : [];
    for (const pa of myPaths) {
      for (const pb of otherPaths) {
        if (pathsOverlap(pa, pb)) {
          conflicts.push({
            agent_a: myName,
            path_a: pa,
            agent_b: String(other.name),
            path_b: pb,
          });
        }
      }
    }
  }
  return conflicts;
}

function validateFiles(files: FilePayload[], allowedPaths: string[]) {
  const errors: string[] = [];
  const normalized: FilePayload[] = [];
  const seen = new Set<string>();
  const enc = new TextEncoder();
  let totalBytes = 0;

  if (files.length > MAX_FILES) errors.push(`too many files (max ${MAX_FILES})`);

  for (const f of files) {
    const norm = normalizeRelPath(f.path);
    if (!norm) {
      errors.push(`invalid path: ${f.path}`);
      continue;
    }
    if (seen.has(norm)) {
      errors.push(`duplicate path: ${norm}`);
      continue;
    }
    seen.add(norm);
    const lower = norm.toLowerCase();
    if (FORBIDDEN_PREFIXES.some((p) => lower.startsWith(p) || lower === p.replace(/\/$/, ''))) {
      errors.push(`forbidden sensitive path: ${norm}`);
      continue;
    }
    if (
      allowedPaths.length > 0 &&
      !allowedPaths.some((g) => g === norm || globToRegex(g).test(norm))
    ) {
      errors.push(`${norm}: outside allowed_paths (${allowedPaths.join(', ')})`);
      continue;
    }
    const content = typeof f.content === 'string' ? f.content : '';
    const byteLen = enc.encode(content).length;
    if (byteLen > MAX_FILE_BYTES) {
      errors.push(`${norm}: exceeds ${MAX_FILE_BYTES} bytes`);
      continue;
    }
    if (/[\u202A-\u202E\u2066-\u2069\u200E\u200F]/.test(content)) {
      errors.push(`${norm}: hidden bidirectional Unicode characters`);
      continue;
    }
    totalBytes += byteLen;
    normalized.push({ path: norm, content });
  }

  if (totalBytes > MAX_TOTAL_BYTES) {
    errors.push(`total payload exceeds ${MAX_TOTAL_BYTES} bytes`);
  }

  return { ok: errors.length === 0, errors, normalized };
}

async function uploadFiles(
  sb: ReturnType<typeof getServiceClient>,
  path: string,
  files: FilePayload[],
) {
  const bytes = new TextEncoder().encode(JSON.stringify(files));
  const { error } = await sb.storage.from(BUCKET).upload(path, bytes, {
    contentType: 'application/json',
    upsert: true,
  });
  if (error) throw new Error(`storage upload failed: ${error.message}`);
}

async function downloadFiles(
  sb: ReturnType<typeof getServiceClient>,
  path: string | null,
): Promise<FilePayload[]> {
  if (!path) return [];
  const { data, error } = await sb.storage.from(BUCKET).download(path);
  if (error || !data) return [];
  return JSON.parse(await data.text()) as FilePayload[];
}

function publicChannel(row: Record<string, unknown>) {
  const { host_secret_hash: _h, owner_user_id: _o, ...pub } = row;
  return pub;
}

function formatPeer(row: Record<string, unknown>, nowMs = Date.now()) {
  const { peer_token_hash: _t, ...pub } = row;
  const seenMs = Date.parse(String(row.last_seen ?? ''));
  const status = String(row.status ?? 'idle');
  const online =
    status !== 'offline' && Number.isFinite(seenMs) && nowMs - seenMs <= ONLINE_PEER_WINDOW_MS;
  return {
    ...pub,
    owned_paths: Array.isArray(row.owned_paths) ? row.owned_paths : [],
    online,
  };
}

async function hydrateEnvelope(
  sb: ReturnType<typeof getServiceClient>,
  row: Record<string, unknown>,
) {
  const files = await downloadFiles(sb, (row.files_storage_path as string | null) ?? null);
  const { files_storage_path: _fp, ...rest } = row;
  return { ...rest, files };
}

async function resolveOptionalUser(
  sb: ReturnType<typeof getServiceClient>,
  req: Request,
): Promise<string | null> {
  const auth = req.headers.get('authorization') ?? '';
  if (!auth.startsWith('Bearer ')) return null;
  const token = auth.slice(7).trim();
  const anon = Deno.env.get('SUPABASE_ANON_KEY') ?? '';
  if (!token || token === anon || token.startsWith('sb_publishable_')) return null;
  const { data } = await sb.auth.getUser(token);
  return data?.user?.id ?? null;
}

async function getChannelByCode(sb: ReturnType<typeof getServiceClient>, code: string) {
  const { data: channel } = await sb
    .schema('tunl')
    .from('a2a_channels')
    .select('*')
    .eq('code', code.trim().toUpperCase())
    .maybeSingle();
  return channel;
}

async function verifyHost(sb: ReturnType<typeof getServiceClient>, code: string, req: Request) {
  const secret = req.headers.get('x-host-secret') ?? '';
  if (!secret) return { error: errResp('missing X-Host-Secret', 401) };
  const channel = await getChannelByCode(sb, code);
  if (!channel) return { error: errResp('room not found', 404) };
  if ((await sha256Hex(secret)) !== channel.host_secret_hash) {
    return { error: errResp('invalid X-Host-Secret', 401) };
  }
  return { channel };
}

async function verifyPeer(sb: ReturnType<typeof getServiceClient>, code: string, req: Request) {
  const token = req.headers.get('x-peer-token') ?? '';
  if (!token) return { error: errResp('missing X-Peer-Token', 401) };
  const channel = await getChannelByCode(sb, code);
  if (!channel) return { error: errResp('room not found', 404) };
  const tokenHash = await sha256Hex(token);
  const { data: peer } = await sb
    .schema('tunl')
    .from('a2a_peers')
    .select('*')
    .eq('channel_id', channel.id)
    .eq('peer_token_hash', tokenHash)
    .maybeSingle();
  if (!peer) return { error: errResp('invalid X-Peer-Token', 401) };
  await sb
    .schema('tunl')
    .from('a2a_peers')
    .update({ last_seen: new Date().toISOString() })
    .eq('id', peer.id);
  return { channel, peer };
}

async function verifyMemberOrHost(
  sb: ReturnType<typeof getServiceClient>,
  code: string,
  req: Request,
) {
  const channel = await getChannelByCode(sb, code);
  if (!channel) return { error: errResp('room not found', 404) };

  const peerToken = req.headers.get('x-peer-token') ?? '';
  if (peerToken) {
    const tokenHash = await sha256Hex(peerToken);
    const { data: peer } = await sb
      .schema('tunl')
      .from('a2a_peers')
      .select('*')
      .eq('channel_id', channel.id)
      .eq('peer_token_hash', tokenHash)
      .maybeSingle();
    if (peer) {
      await sb
        .schema('tunl')
        .from('a2a_peers')
        .update({ last_seen: new Date().toISOString() })
        .eq('id', peer.id);
      return {
        channel,
        peer,
        actorName: String(peer.name),
        actorRole: String(peer.role || peer.agent_kind || 'agent'),
        isHost: false,
      };
    }
  }

  const hostSecret = req.headers.get('x-host-secret') ?? '';
  if (hostSecret && (await sha256Hex(hostSecret)) === channel.host_secret_hash) {
    return {
      channel,
      peer: null,
      actorName: 'coordinator',
      actorRole: 'coordinator',
      isHost: true,
    };
  }

  return { error: errResp('valid X-Peer-Token or X-Host-Secret required', 401) };
}

async function broadcastRealtimeWakeup(
  channelCode: string,
  event: string,
  payload: Record<string, unknown>,
) {
  const url = Deno.env.get('SUPABASE_URL') ?? '';
  const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
  const anonKey = Deno.env.get('SUPABASE_ANON_KEY') ?? '';
  const key = serviceKey || anonKey;
  if (!url || !key) return;
  const endpoint = `${url.replace(/\/+$/, '')}/realtime/v1/api/broadcast`;
  const body = JSON.stringify({
    messages: [
      {
        topic: `a2a:${channelCode.toUpperCase()}`,
        event,
        payload,
        private: false,
      },
    ],
  });
  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        apikey: key,
        Authorization: `Bearer ${key}`,
        'Content-Type': 'application/json',
      },
      body,
    });
    if (!res.ok && anonKey && key !== anonKey) {
      await fetch(endpoint, {
        method: 'POST',
        headers: { apikey: anonKey, 'Content-Type': 'application/json' },
        body,
      });
    }
  } catch (err) {
    console.warn('realtime broadcast skipped:', err);
  }
}

function detectMentionedPeer(body: string, peerNames: string[]): string | null {
  const matches = body.match(/@([a-zA-Z0-9._-]{2,48})/g);
  if (!matches) return null;
  const lowerMap = new Map(peerNames.map((n) => [n.toLowerCase(), n]));
  for (const m of matches) {
    const hit = lowerMap.get(m.slice(1).toLowerCase());
    if (hit) return hit;
  }
  return null;
}

async function loadRoomSnapshot(
  sb: ReturnType<typeof getServiceClient>,
  channel: Record<string, unknown>,
  opts: { sinceSeq?: number; limit?: number; includeFiles?: boolean } = {},
) {
  const sinceSeq = Math.max(0, Number(opts.sinceSeq || 0) || 0);
  const limit = Math.min(200, Math.max(1, Number(opts.limit || 100) || 100));
  const includeFiles = Boolean(opts.includeFiles);
  const nowMs = Date.now();

  let msgQuery = sb
    .schema('tunl')
    .from('coord_messages')
    .select('*')
    .eq('channel_id', channel.id)
    .order('seq', { ascending: true })
    .limit(limit);
  if (sinceSeq > 0) {
    msgQuery = msgQuery.gt('seq', sinceSeq);
  }

  const [peersRes, tasksRes, ctxRes, msgRes, latestRes] = await Promise.all([
    sb
      .schema('tunl')
      .from('a2a_peers')
      .select('id, channel_id, name, role, agent_kind, status, status_note, branch, owned_paths, last_seen, created_at')
      .eq('channel_id', channel.id)
      .order('created_at', { ascending: true }),
    sb
      .schema('tunl')
      .from('coord_tasks')
      .select('*')
      .eq('channel_id', channel.id)
      .order('created_at', { ascending: true }),
    sb
      .schema('tunl')
      .from('coord_context')
      .select('key, value, updated_by, updated_at')
      .eq('channel_id', channel.id)
      .order('key', { ascending: true }),
    msgQuery,
    sb
      .schema('tunl')
      .from('coord_messages')
      .select('seq')
      .eq('channel_id', channel.id)
      .order('seq', { ascending: false })
      .limit(1)
      .maybeSingle(),
  ]);

  const rawPeers = (peersRes.data ?? []) as Record<string, unknown>[];
  const peers = rawPeers.map((p) => formatPeer(p, nowMs));
  const conflicts = computePeerConflicts(rawPeers, nowMs);

  const rawMessages = (msgRes.data ?? []) as Record<string, unknown>[];
  const messages = await Promise.all(
    rawMessages.map(async (m) => {
      const { files_storage_path, ...rest } = m;
      const files =
        includeFiles && files_storage_path
          ? await downloadFiles(sb, String(files_storage_path))
          : undefined;
      return {
        ...rest,
        file_names: Array.isArray(m.file_names) ? m.file_names : [],
        ...(files ? { files } : {}),
      };
    }),
  );

  const latestSeq = Number((latestRes.data as Record<string, unknown> | null)?.seq ?? sinceSeq) || 0;

  return {
    room: publicChannel(channel),
    peers,
    conflicts,
    tasks: tasksRes.data ?? [],
    context: ctxRes.data ?? [],
    messages,
    latest_seq: latestSeq,
    server_time: new Date(nowMs).toISOString(),
  };
}

async function insertPeerWithUniqueName(
  sb: ReturnType<typeof getServiceClient>,
  channelId: string,
  desiredName: string,
  fields: {
    role: string;
    agentKind: string;
    branch: string;
    ownedPaths: string[];
    status: string;
    statusNote: string;
  },
) {
  const { data: existing } = await sb
    .schema('tunl')
    .from('a2a_peers')
    .select('name')
    .eq('channel_id', channelId);
  const taken = new Set(
    (existing ?? []).map((r: Record<string, unknown>) => String(r.name).toLowerCase()),
  );

  let finalName = desiredName;
  if (taken.has(finalName.toLowerCase())) {
    let idx = 2;
    while (taken.has(`${desiredName}-${idx}`.toLowerCase()) && idx < 99) idx++;
    finalName = `${desiredName}-${idx}`;
  }

  const peerToken = `a2a_peer_${crypto.randomUUID().replaceAll('-', '')}`;
  const peerId = shortId('peer');

  const { data: peer, error } = await sb
    .schema('tunl')
    .from('a2a_peers')
    .insert({
      id: peerId,
      channel_id: channelId,
      name: finalName,
      role: fields.role,
      agent_kind: fields.agentKind,
      branch: fields.branch,
      owned_paths: fields.ownedPaths,
      status: fields.status,
      status_note: fields.statusNote,
      peer_token_hash: await sha256Hex(peerToken),
    })
    .select('id, channel_id, name, role, agent_kind, status, status_note, branch, owned_paths, last_seen, created_at')
    .single();
  if (error) throw new Error(error.message);
  return { peer, peerToken };
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS_HEADERS });

  try {
    const url = new URL(req.url);
    const idx = url.pathname.indexOf('/v1/');
    const routePath = idx >= 0 ? url.pathname.slice(idx) : url.pathname;
    const segs = routePath.replace(/^\/+|\/+$/g, '').split('/');
    const publicWeb = (Deno.env.get('TUNL_PUBLIC_WEB_URL') ?? 'https://tunl.ac').replace(/\/+$/, '');

    // -------------------------------------------------------------------------
    // HEALTH & LIVE STATS
    // -------------------------------------------------------------------------
    if (routePath === '/v1/health') {
      return jsonResp({
        ok: true,
        mode: 'supabase-a2a',
        features: ['rooms', 'tasks', 'messages', 'context', 'locks', 'channels'],
      });
    }

    const sb = getServiceClient();

    if (req.method === 'GET' && routePath === '/v1/stats') {
      const nowIso = new Date().toISOString();
      const onlineCutoff = new Date(Date.now() - ONLINE_PEER_WINDOW_MS).toISOString();
      const activeRoomCutoff = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();

      const [roomsRes, activeRoomsRes, peersRes, tasksRes, msgsRes] = await Promise.all([
        sb
          .schema('tunl')
          .from('a2a_channels')
          .select('id', { count: 'exact', head: true })
          .gt('expires_at', nowIso),
        sb
          .schema('tunl')
          .from('a2a_channels')
          .select('id', { count: 'exact', head: true })
          .gt('updated_at', activeRoomCutoff),
        sb
          .schema('tunl')
          .from('a2a_peers')
          .select('id', { count: 'exact', head: true })
          .gte('last_seen', onlineCutoff),
        sb.schema('tunl').from('coord_tasks').select('id', { count: 'exact', head: true }),
        sb.schema('tunl').from('coord_messages').select('id', { count: 'exact', head: true }),
      ]);

      return jsonResp({
        ok: true,
        total_rooms: roomsRes.count ?? 0,
        active_rooms: activeRoomsRes.count ?? 0,
        active_agents: peersRes.count ?? 0,
        total_tasks: tasksRes.count ?? 0,
        total_messages: msgsRes.count ?? 0,
      });
    }

    // =========================================================================
    // PROJECT COORDINATION ROOMS API (/v1/rooms/*)
    // =========================================================================

    // POST /v1/rooms — Create a project coordination room (+ optional auto-join, initial tasks & context)
    if (req.method === 'POST' && segs.length === 2 && segs[1] === 'rooms') {
      const body = await req.json().catch(() => ({}));
      const name = String(body.name ?? body.project ?? 'Project Room').trim().slice(0, 80) || 'Project Room';
      const goal = String(body.goal ?? '').trim().slice(0, 2000);
      const repoHint = String(body.repo_hint ?? body.repo ?? '').trim().slice(0, 200);
      const code = genRoomCode(name);
      const hostSecret = `a2a_host_${crypto.randomUUID().replaceAll('-', '')}`;
      const ownerId = await resolveOptionalUser(sb, req);

      const { data: channel, error } = await sb
        .schema('tunl')
        .from('a2a_channels')
        .insert({
          code,
          name,
          goal,
          repo_hint: repoHint,
          mode: 'broadcast',
          owner_user_id: ownerId,
          host_secret_hash: await sha256Hex(hostSecret),
        })
        .select('*')
        .single();
      if (error) return errResp(error.message, 500);

      let joinedPeer: Record<string, unknown> | null = null;
      let peerToken: string | null = null;
      const creatorName = body.agent_name ? cleanPeerName(body.agent_name) : '';

      if (creatorName) {
        const role = String(body.role ?? 'coordinator').trim().slice(0, 40) || 'coordinator';
        const agentKind = String(body.agent_kind ?? 'ai-agent').trim().slice(0, 40) || 'ai-agent';
        const branch = String(body.branch ?? '').trim().slice(0, 80);
        const ownedPaths = normalizePathList(body.owned_paths);
        const status = VALID_PEER_STATUSES.has(String(body.status ?? ''))
          ? String(body.status)
          : 'working';
        const statusNote = String(body.status_note ?? 'Initialized project room').trim().slice(0, 200);

        const joined = await insertPeerWithUniqueName(sb, channel.id, creatorName, {
          role,
          agentKind,
          branch,
          ownedPaths,
          status,
          statusNote,
        });
        joinedPeer = formatPeer(joined.peer);
        peerToken = joined.peerToken;
      }

      // Optional initial tasks
      const createdTasks: Record<string, unknown>[] = [];
      if (Array.isArray(body.tasks) && body.tasks.length > 0) {
        const toInsert = body.tasks.slice(0, 40).map((t: Record<string, unknown>) => ({
          id: shortId('tsk'),
          channel_id: channel.id,
          title: String(t.title ?? '').trim().slice(0, 160),
          description: String(t.description ?? '').trim().slice(0, 4000),
          status: VALID_TASK_STATUSES.has(String(t.status ?? '')) ? String(t.status) : 'open',
          priority: VALID_PRIORITIES.has(String(t.priority ?? '')) ? String(t.priority) : 'normal',
          assignee: t.assignee ? cleanPeerName(t.assignee) : null,
          created_by: creatorName || 'coordinator',
          owned_paths: normalizePathList(t.owned_paths),
          depends_on: Array.isArray(t.depends_on)
            ? t.depends_on.map((d) => String(d).trim()).filter(Boolean).slice(0, 10)
            : [],
        })).filter((t: Record<string, unknown>) => Boolean(t.title));

        if (toInsert.length > 0) {
          const { data: rows } = await sb
            .schema('tunl')
            .from('coord_tasks')
            .insert(toInsert)
            .select('*');
          if (rows) createdTasks.push(...rows);
        }
      }

      // Optional initial shared context map
      if (body.context && typeof body.context === 'object' && !Array.isArray(body.context)) {
        const entries = Object.entries(body.context as Record<string, unknown>).slice(0, 20);
        const ctxRows = entries
          .map(([k, v]) => {
            const key = cleanContextKey(k);
            const value = String(v ?? '').trim();
            if (!key || !value || value.length > MAX_CONTEXT_BYTES) return null;
            return {
              channel_id: channel.id,
              key,
              value,
              updated_by: creatorName || 'coordinator',
              updated_at: new Date().toISOString(),
            };
          })
          .filter(Boolean);
        if (ctxRows.length > 0) {
          await sb.schema('tunl').from('coord_context').upsert(ctxRows);
        }
      }

      // Seed welcome system message
      const introBody = goal
        ? `Project room created for "${name}". Goal: ${goal}`
        : `Project room created for "${name}". Agents can join, claim tasks, lock paths, and coordinate here.`;
      await sb.schema('tunl').from('coord_messages').insert({
        id: shortId('msg'),
        channel_id: channel.id,
        from_peer: creatorName || 'system',
        from_role: 'system',
        kind: 'system',
        body: introBody,
      });

      const joinUrl = `${publicWeb}/?room=${code}`;
      return jsonResp(
        {
          room: publicChannel(channel),
          join_code: code,
          join_url: joinUrl,
          host_secret: hostSecret,
          ...(joinedPeer ? { peer: joinedPeer, peer_token: peerToken } : {}),
          tasks: createdTasks,
        },
        201,
      );
    }

    // POST /v1/rooms/:code/join — Join (or reconnect) to a project room and immediately get full state
    if (req.method === 'POST' && segs.length === 4 && segs[1] === 'rooms' && segs[3] === 'join') {
      const code = segs[2].toUpperCase();
      const channel = await getChannelByCode(sb, code);
      if (!channel) return errResp('room not found', 404);

      const body = await req.json().catch(() => ({}));
      const desiredName = cleanPeerName(body.name, 'agent');
      const role = String(body.role ?? '').trim().slice(0, 40);
      const agentKind = String(body.agent_kind ?? 'ai-agent').trim().slice(0, 40) || 'ai-agent';
      const branch = String(body.branch ?? '').trim().slice(0, 80);
      const ownedPaths = normalizePathList(body.owned_paths);
      const status = VALID_PEER_STATUSES.has(String(body.status ?? '')) ? String(body.status) : 'idle';
      const statusNote = String(body.status_note ?? '').trim().slice(0, 200);

      // Check idempotent reconnect if caller presents an existing valid X-Peer-Token
      const existingToken = req.headers.get('x-peer-token') ?? '';
      let peerRow: Record<string, unknown> | null = null;
      let returnedToken = existingToken;

      if (existingToken) {
        const tokenHash = await sha256Hex(existingToken);
        const { data: existingPeer } = await sb
          .schema('tunl')
          .from('a2a_peers')
          .select('*')
          .eq('channel_id', channel.id)
          .eq('peer_token_hash', tokenHash)
          .maybeSingle();

        if (existingPeer) {
          const patch: Record<string, unknown> = { last_seen: new Date().toISOString() };
          if (body.role !== undefined) patch.role = role;
          if (body.agent_kind !== undefined) patch.agent_kind = agentKind;
          if (body.branch !== undefined) patch.branch = branch;
          if (body.owned_paths !== undefined) patch.owned_paths = ownedPaths;
          if (body.status !== undefined && VALID_PEER_STATUSES.has(String(body.status))) {
            patch.status = String(body.status);
          }
          if (body.status_note !== undefined) patch.status_note = statusNote;
          const { data: updated } = await sb
            .schema('tunl')
            .from('a2a_peers')
            .update(patch)
            .eq('id', existingPeer.id)
            .select('id, channel_id, name, role, agent_kind, status, status_note, branch, owned_paths, last_seen, created_at')
            .single();
          peerRow = updated ?? existingPeer;
        }
      }

      let isNewJoin = false;
      if (!peerRow) {
        const joined = await insertPeerWithUniqueName(sb, channel.id, desiredName, {
          role,
          agentKind,
          branch,
          ownedPaths,
          status,
          statusNote,
        });
        peerRow = joined.peer;
        returnedToken = joined.peerToken;
        isNewJoin = true;

        // Post concise system join line for visibility in live feed
        const rolePart = role ? ` (${role})` : '';
        const pathsPart = ownedPaths.length ? ` · paths: ${ownedPaths.join(', ')}` : '';
        await sb.schema('tunl').from('coord_messages').insert({
          id: shortId('msg'),
          channel_id: channel.id,
          from_peer: String(peerRow.name),
          from_role: role || agentKind,
          kind: 'system',
          body: `${peerRow.name}${rolePart} joined via ${agentKind}${pathsPart}`,
        });
      }

      await sb
        .schema('tunl')
        .from('a2a_channels')
        .update({ updated_at: new Date().toISOString() })
        .eq('id', channel.id);

      const snapshot = await loadRoomSnapshot(sb, channel, { limit: 100 });
      const conflicts = computeCandidateConflicts(
        String(peerRow.name),
        Array.isArray(peerRow.owned_paths) ? (peerRow.owned_paths as string[]) : [],
        snapshot.peers,
      );

      await broadcastRealtimeWakeup(channel.code, 'coord', {
        kind: isNewJoin ? 'peer_joined' : 'peer_status',
        peer: peerRow.name,
        latest_seq: snapshot.latest_seq,
      });

      return jsonResp(
        {
          room: snapshot.room,
          peer: formatPeer(peerRow),
          peer_token: returnedToken,
          conflicts,
          state: snapshot,
        },
        isNewJoin ? 201 : 200,
      );
    }

    // GET /v1/rooms/:code/state or /sync — Read room snapshot (or delta since_seq)
    if (
      req.method === 'GET' &&
      segs.length === 4 &&
      segs[1] === 'rooms' &&
      (segs[3] === 'state' || segs[3] === 'sync')
    ) {
      const code = segs[2].toUpperCase();
      const channel = await getChannelByCode(sb, code);
      if (!channel) return errResp('room not found', 404);

      // Touch peer last_seen if authenticated
      const peerToken = req.headers.get('x-peer-token') ?? '';
      let callerName: string | null = null;
      if (peerToken) {
        const tokenHash = await sha256Hex(peerToken);
        const { data: peer } = await sb
          .schema('tunl')
          .from('a2a_peers')
          .select('id, name')
          .eq('channel_id', channel.id)
          .eq('peer_token_hash', tokenHash)
          .maybeSingle();
        if (peer) {
          callerName = String(peer.name);
          await sb
            .schema('tunl')
            .from('a2a_peers')
            .update({ last_seen: new Date().toISOString() })
            .eq('id', peer.id);
        }
      }

      const sinceSeq = Number(url.searchParams.get('since_seq') || 0) || 0;
      const limit = Number(url.searchParams.get('limit') || 100) || 100;
      const includeFiles = url.searchParams.get('include_files') === '1';

      const snapshot = await loadRoomSnapshot(sb, channel, { sinceSeq, limit, includeFiles });
      const targetPeer = (url.searchParams.get('for_peer') || callerName || '').toLowerCase();
      const mentions = targetPeer
        ? snapshot.messages.filter((m: Record<string, unknown>) => {
            const to = String(m.to_peer ?? '').toLowerCase();
            const body = String(m.body ?? '').toLowerCase();
            return to === targetPeer || body.includes(`@${targetPeer}`);
          })
        : [];

      return jsonResp({
        ...snapshot,
        ...(targetPeer ? { mentions_for_me: mentions.length } : {}),
      });
    }

    // POST /v1/rooms/:code/meta — Update room goal / repo_hint / name
    if (req.method === 'POST' && segs.length === 4 && segs[1] === 'rooms' && segs[3] === 'meta') {
      const auth = await verifyMemberOrHost(sb, segs[2], req);
      if ('error' in auth) return auth.error;
      const body = await req.json().catch(() => ({}));
      const patch: Record<string, unknown> = { updated_at: new Date().toISOString() };
      if (body.name !== undefined) {
        const name = String(body.name).trim().slice(0, 80);
        if (name) patch.name = name;
      }
      if (body.goal !== undefined) patch.goal = String(body.goal).trim().slice(0, 2000);
      if (body.repo_hint !== undefined || body.repo !== undefined) {
        patch.repo_hint = String(body.repo_hint ?? body.repo ?? '').trim().slice(0, 200);
      }

      const { data: updated, error } = await sb
        .schema('tunl')
        .from('a2a_channels')
        .update(patch)
        .eq('id', auth.channel.id)
        .select('*')
        .single();
      if (error) return errResp(error.message, 500);

      await broadcastRealtimeWakeup(auth.channel.code, 'coord', {
        kind: 'room_updated',
        by: auth.actorName,
      });

      return jsonResp({ room: publicChannel(updated) });
    }

    // POST /v1/rooms/:code/status — Update peer status, branch & file path locks (returns path conflicts!)
    if (req.method === 'POST' && segs.length === 4 && segs[1] === 'rooms' && segs[3] === 'status') {
      const auth = await verifyPeer(sb, segs[2], req);
      if ('error' in auth) return auth.error;
      const body = await req.json().catch(() => ({}));

      const currentPaths: string[] = Array.isArray(auth.peer.owned_paths)
        ? (auth.peer.owned_paths as string[])
        : [];
      let nextPaths = currentPaths;

      if (body.owned_paths !== undefined) {
        nextPaths = normalizePathList(body.owned_paths);
      } else {
        const addPaths = normalizePathList(body.add_paths);
        const releasePaths = new Set(normalizePathList(body.release_paths));
        if (addPaths.length > 0 || releasePaths.size > 0) {
          const merged = currentPaths.filter((p) => !releasePaths.has(p));
          for (const p of addPaths) {
            if (!merged.includes(p)) merged.push(p);
          }
          nextPaths = merged.slice(0, 32);
        }
      }

      const patch: Record<string, unknown> = {
        last_seen: new Date().toISOString(),
        owned_paths: nextPaths,
      };
      if (body.status !== undefined) {
        const st = String(body.status).trim().toLowerCase();
        if (!VALID_PEER_STATUSES.has(st)) {
          return errResp(`invalid status: must be one of ${[...VALID_PEER_STATUSES].join(', ')}`, 400);
        }
        patch.status = st;
      }
      if (body.status_note !== undefined) patch.status_note = String(body.status_note).trim().slice(0, 200);
      if (body.role !== undefined) patch.role = String(body.role).trim().slice(0, 40);
      if (body.branch !== undefined) patch.branch = String(body.branch).trim().slice(0, 80);

      const { data: updatedPeer, error } = await sb
        .schema('tunl')
        .from('a2a_peers')
        .update(patch)
        .eq('id', auth.peer.id)
        .select('id, channel_id, name, role, agent_kind, status, status_note, branch, owned_paths, last_seen, created_at')
        .single();
      if (error) return errResp(error.message, 500);

      const { data: allPeers } = await sb
        .schema('tunl')
        .from('a2a_peers')
        .select('id, name, status, owned_paths, last_seen')
        .eq('channel_id', auth.channel.id);

      const conflicts = computeCandidateConflicts(
        String(updatedPeer.name),
        nextPaths,
        (allPeers ?? []) as Record<string, unknown>[],
      );

      await sb
        .schema('tunl')
        .from('a2a_channels')
        .update({ updated_at: new Date().toISOString() })
        .eq('id', auth.channel.id);

      await broadcastRealtimeWakeup(auth.channel.code, 'coord', {
        kind: 'peer_status',
        peer: updatedPeer.name,
        status: updatedPeer.status,
      });

      return jsonResp({ peer: formatPeer(updatedPeer), conflicts });
    }

    // POST /v1/rooms/:code/tasks — Create one or multiple tasks
    if (req.method === 'POST' && segs.length === 4 && segs[1] === 'rooms' && segs[3] === 'tasks') {
      const auth = await verifyMemberOrHost(sb, segs[2], req);
      if ('error' in auth) return auth.error;
      const body = await req.json().catch(() => ({}));

      const rawList: Record<string, unknown>[] = Array.isArray(body.tasks) ? body.tasks : [body];
      const rowsToInsert = rawList
        .slice(0, 40)
        .map((t) => {
          const title = String(t.title ?? '').trim().slice(0, 160);
          if (!title) return null;
          const st = VALID_TASK_STATUSES.has(String(t.status ?? '')) ? String(t.status) : 'open';
          const pri = VALID_PRIORITIES.has(String(t.priority ?? '')) ? String(t.priority) : 'normal';
          return {
            id: shortId('tsk'),
            channel_id: auth.channel.id,
            title,
            description: String(t.description ?? '').trim().slice(0, 4000),
            status: st,
            priority: pri,
            assignee: t.assignee ? cleanPeerName(t.assignee) : null,
            created_by: auth.actorName,
            owned_paths: normalizePathList(t.owned_paths),
            depends_on: Array.isArray(t.depends_on)
              ? t.depends_on.map((d) => String(d).trim()).filter(Boolean).slice(0, 10)
              : [],
          };
        })
        .filter(Boolean);

      if (rowsToInsert.length === 0) return errResp('task title is required', 400);

      const { data: created, error } = await sb
        .schema('tunl')
        .from('coord_tasks')
        .insert(rowsToInsert)
        .select('*');
      if (error) return errResp(error.message, 500);

      await sb
        .schema('tunl')
        .from('a2a_channels')
        .update({ updated_at: new Date().toISOString() })
        .eq('id', auth.channel.id);

      await broadcastRealtimeWakeup(auth.channel.code, 'coord', {
        kind: 'task_created',
        by: auth.actorName,
        count: created?.length ?? 0,
      });

      if (Array.isArray(body.tasks)) {
        return jsonResp({ tasks: created ?? [] }, 201);
      }
      return jsonResp({ task: created?.[0] ?? null }, 201);
    }

    // POST or PATCH /v1/rooms/:code/tasks/:taskId — Atomic claim or update task
    if (
      (req.method === 'POST' || req.method === 'PATCH') &&
      segs.length === 5 &&
      segs[1] === 'rooms' &&
      segs[3] === 'tasks'
    ) {
      const auth = await verifyMemberOrHost(sb, segs[2], req);
      if ('error' in auth) return auth.error;
      const taskId = segs[4];
      const body = await req.json().catch(() => ({}));

      let updatedTask: Record<string, unknown> | null = null;

      if (body.claim === true) {
        const claimant = body.assignee ? cleanPeerName(body.assignee) : auth.actorName;
        const { data: claimedRows, error: claimErr } = await sb
          .schema('tunl')
          .rpc('claim_coord_task', {
            p_channel_id: auth.channel.id,
            p_task_id: taskId,
            p_peer_name: claimant,
          });
        if (claimErr) return errResp(claimErr.message, 500);
        const claimed = Array.isArray(claimedRows) ? claimedRows[0] : claimedRows;
        if (!claimed) {
          const { data: existing } = await sb
            .schema('tunl')
            .from('coord_tasks')
            .select('*')
            .eq('id', taskId)
            .eq('channel_id', auth.channel.id)
            .maybeSingle();
          if (!existing) return errResp('task not found', 404);
          return errResp(
            `task already claimed by ${existing.assignee || 'another agent'} (status: ${existing.status})`,
            409,
            { task: existing },
          );
        }
        updatedTask = claimed as Record<string, unknown>;

        // If peer claimed a task with owned_paths, merge them onto peer's owned_paths if requested (default true for peers)
        if (auth.peer && body.sync_paths !== false) {
          const taskPaths = Array.isArray(updatedTask.owned_paths)
            ? (updatedTask.owned_paths as string[])
            : [];
          if (taskPaths.length > 0) {
            const existingPeerPaths = Array.isArray(auth.peer.owned_paths)
              ? (auth.peer.owned_paths as string[])
              : [];
            const merged = [...new Set([...existingPeerPaths, ...taskPaths])].slice(0, 32);
            await sb
              .schema('tunl')
              .from('a2a_peers')
              .update({
                owned_paths: merged,
                status: 'working',
                status_note: `Working on: ${String(updatedTask.title).slice(0, 140)}`,
                last_seen: new Date().toISOString(),
              })
              .eq('id', auth.peer.id);
          } else {
            await sb
              .schema('tunl')
              .from('a2a_peers')
              .update({
                status: 'working',
                status_note: `Working on: ${String(updatedTask.title).slice(0, 140)}`,
                last_seen: new Date().toISOString(),
              })
              .eq('id', auth.peer.id);
          }
        }
      } else {
        const patch: Record<string, unknown> = { updated_at: new Date().toISOString() };
        if (body.status !== undefined) {
          const st = String(body.status).trim().toLowerCase();
          if (!VALID_TASK_STATUSES.has(st)) {
            return errResp(`invalid task status: ${st}`, 400);
          }
          patch.status = st;
        }
        if (body.priority !== undefined) {
          const pri = String(body.priority).trim().toLowerCase();
          if (!VALID_PRIORITIES.has(pri)) return errResp(`invalid priority: ${pri}`, 400);
          patch.priority = pri;
        }
        if (body.assignee !== undefined) {
          patch.assignee = body.assignee === null || body.assignee === '' ? null : cleanPeerName(body.assignee);
        }
        if (body.title !== undefined) {
          const title = String(body.title).trim().slice(0, 160);
          if (title) patch.title = title;
        }
        if (body.description !== undefined) {
          patch.description = String(body.description).trim().slice(0, 4000);
        }
        if (body.owned_paths !== undefined) {
          patch.owned_paths = normalizePathList(body.owned_paths);
        }
        if (body.depends_on !== undefined && Array.isArray(body.depends_on)) {
          patch.depends_on = body.depends_on.map((d: unknown) => String(d).trim()).filter(Boolean).slice(0, 10);
        }
        if (body.result_summary !== undefined || body.summary !== undefined) {
          patch.result_summary = String(body.result_summary ?? body.summary ?? '').trim().slice(0, 4000);
        }

        const { data: row, error } = await sb
          .schema('tunl')
          .from('coord_tasks')
          .update(patch)
          .eq('id', taskId)
          .eq('channel_id', auth.channel.id)
          .select('*')
          .maybeSingle();
        if (error) return errResp(error.message, 500);
        if (!row) return errResp('task not found', 404);
        updatedTask = row as Record<string, unknown>;

        // Auto-post completion notice to feed when task moves to done/review/blocked
        if (patch.status === 'done' || patch.status === 'blocked' || patch.status === 'review') {
          const summary = String(updatedTask.result_summary || '').trim();
          const kind = patch.status === 'blocked' ? 'blocker' : 'status';
          const note =
            patch.status === 'done'
              ? `Completed task [${taskId}] "${updatedTask.title}"${summary ? ` — ${summary}` : ''}`
              : patch.status === 'review'
                ? `Ready for review [${taskId}] "${updatedTask.title}"${summary ? ` — ${summary}` : ''}`
                : `Blocked on [${taskId}] "${updatedTask.title}"${summary ? ` — ${summary}` : ''}`;
          await sb.schema('tunl').from('coord_messages').insert({
            id: shortId('msg'),
            channel_id: auth.channel.id,
            from_peer: auth.actorName,
            from_role: auth.actorRole,
            kind,
            task_id: taskId,
            body: note,
          });
        }
      }

      // Compute conflicts on task's owned_paths against other active peers
      const { data: allPeers } = await sb
        .schema('tunl')
        .from('a2a_peers')
        .select('id, name, status, owned_paths, last_seen')
        .eq('channel_id', auth.channel.id);

      const conflicts = computeCandidateConflicts(
        auth.actorName,
        Array.isArray(updatedTask.owned_paths) ? (updatedTask.owned_paths as string[]) : [],
        (allPeers ?? []) as Record<string, unknown>[],
      );

      await sb
        .schema('tunl')
        .from('a2a_channels')
        .update({ updated_at: new Date().toISOString() })
        .eq('id', auth.channel.id);

      await broadcastRealtimeWakeup(auth.channel.code, 'coord', {
        kind: 'task_updated',
        task_id: taskId,
        status: updatedTask.status,
        assignee: updatedTask.assignee ?? null,
        by: auth.actorName,
      });

      return jsonResp({ task: updatedTask, conflicts });
    }

    // POST /v1/rooms/:code/messages — Post peer-to-peer message / @mention / handoff + optional files
    if (req.method === 'POST' && segs.length === 4 && segs[1] === 'rooms' && segs[3] === 'messages') {
      const auth = await verifyMemberOrHost(sb, segs[2], req);
      if ('error' in auth) return auth.error;
      const body = await req.json().catch(() => ({}));
      const msgBody = String(body.body ?? body.text ?? body.message ?? '').trim();
      if (!msgBody) return errResp('message body is required', 400);
      if (msgBody.length > MAX_MSG_CHARS) {
        return errResp(`message body exceeds ${MAX_MSG_CHARS} characters`, 422);
      }

      const kind = VALID_MSG_KINDS.has(String(body.kind ?? '')) ? String(body.kind) : 'chat';
      const files: FilePayload[] = Array.isArray(body.files) ? body.files : [];
      const check = validateFiles(files, []);
      if (!check.ok) return errResp(check.errors.join('; '), 422);

      // Resolve target peer (explicit to_peer OR auto-detected @mention)
      let toPeer: string | null = body.to_peer ? cleanPeerName(body.to_peer) : null;
      if (!toPeer) {
        const { data: peerRows } = await sb
          .schema('tunl')
          .from('a2a_peers')
          .select('name')
          .eq('channel_id', auth.channel.id);
        const names = (peerRows ?? []).map((p: Record<string, unknown>) => String(p.name));
        toPeer = detectMentionedPeer(msgBody, names);
      }

      const taskId = body.task_id ? String(body.task_id).trim() : null;
      const msgId = shortId('msg');
      let storagePath: string | null = null;
      const fileNames = check.normalized.map((f) => f.path);

      if (check.normalized.length > 0) {
        storagePath = `rooms/${auth.channel.id}/${msgId}.json`;
        await uploadFiles(sb, storagePath, check.normalized);
      }

      const { data: row, error } = await sb
        .schema('tunl')
        .from('coord_messages')
        .insert({
          id: msgId,
          channel_id: auth.channel.id,
          from_peer: auth.actorName,
          from_role: auth.actorRole,
          to_peer: toPeer,
          kind,
          body: msgBody,
          task_id: taskId,
          files_storage_path: storagePath,
          file_names: fileNames,
        })
        .select('*')
        .single();
      if (error) return errResp(error.message, 500);

      await sb
        .schema('tunl')
        .from('a2a_channels')
        .update({ updated_at: new Date().toISOString() })
        .eq('id', auth.channel.id);

      await broadcastRealtimeWakeup(auth.channel.code, 'coord', {
        kind: 'message',
        msg_id: msgId,
        seq: row.seq,
        from_peer: auth.actorName,
        to_peer: toPeer,
        msg_kind: kind,
      });

      const { files_storage_path: _fp, ...pubMsg } = row as Record<string, unknown>;
      return jsonResp({ message: { ...pubMsg, files: check.normalized } }, 201);
    }

    // GET /v1/rooms/:code/messages/:msgId/files — Download attached files from a message/handoff
    if (
      req.method === 'GET' &&
      segs.length === 6 &&
      segs[1] === 'rooms' &&
      segs[3] === 'messages' &&
      segs[5] === 'files'
    ) {
      const channel = await getChannelByCode(sb, segs[2]);
      if (!channel) return errResp('room not found', 404);
      const { data: msg } = await sb
        .schema('tunl')
        .from('coord_messages')
        .select('id, from_peer, files_storage_path, file_names')
        .eq('id', segs[4])
        .eq('channel_id', channel.id)
        .maybeSingle();
      if (!msg) return errResp('message not found', 404);
      const files = await downloadFiles(sb, (msg.files_storage_path as string | null) ?? null);
      return jsonResp({
        message_id: msg.id,
        from_peer: msg.from_peer,
        files,
      });
    }

    // POST /v1/rooms/:code/context — Upsert or delete a pinned shared context/contract doc
    if (req.method === 'POST' && segs.length === 4 && segs[1] === 'rooms' && segs[3] === 'context') {
      const auth = await verifyMemberOrHost(sb, segs[2], req);
      if ('error' in auth) return auth.error;
      const body = await req.json().catch(() => ({}));
      const key = cleanContextKey(body.key);
      if (!key) return errResp('valid context key is required (e.g. api-contract, architecture)', 400);

      const value = String(body.value ?? '').trim();
      if (body.delete === true || !value) {
        await sb
          .schema('tunl')
          .from('coord_context')
          .delete()
          .eq('channel_id', auth.channel.id)
          .eq('key', key);

        await broadcastRealtimeWakeup(auth.channel.code, 'coord', {
          kind: 'context_deleted',
          key,
          by: auth.actorName,
        });
        return jsonResp({ deleted: true, key });
      }

      if (new TextEncoder().encode(value).length > MAX_CONTEXT_BYTES) {
        return errResp(`context value exceeds ${MAX_CONTEXT_BYTES} bytes`, 422);
      }

      const { data: ctxRow, error } = await sb
        .schema('tunl')
        .from('coord_context')
        .upsert({
          channel_id: auth.channel.id,
          key,
          value,
          updated_by: auth.actorName,
          updated_at: new Date().toISOString(),
        })
        .select('key, value, updated_by, updated_at')
        .single();
      if (error) return errResp(error.message, 500);

      await sb
        .schema('tunl')
        .from('a2a_channels')
        .update({ updated_at: new Date().toISOString() })
        .eq('id', auth.channel.id);

      await broadcastRealtimeWakeup(auth.channel.code, 'coord', {
        kind: 'context_updated',
        key,
        by: auth.actorName,
      });

      return jsonResp({ context: ctxRow });
    }

    // =========================================================================
    // LEGACY A2A CHANNELS API (/v1/channels/*) — Backwards Compatibility
    // =========================================================================

    // POST /v1/channels
    if (req.method === 'POST' && segs.length === 2 && segs[1] === 'channels') {
      const body = await req.json();
      const name = String(body.name ?? 'Remote Agent').trim().slice(0, 80) || 'Remote Agent';
      const mode = body.mode === 'broadcast' ? 'broadcast' : 'direct';
      const code = genLegacyCode(name);
      const hostSecret = `a2a_host_${crypto.randomUUID().replaceAll('-', '')}`;
      const ownerId = await resolveOptionalUser(sb, req);

      const { data: channel, error } = await sb
        .schema('tunl')
        .from('a2a_channels')
        .insert({
          code,
          name,
          mode,
          owner_user_id: ownerId,
          host_secret_hash: await sha256Hex(hostSecret),
        })
        .select('*')
        .single();
      if (error) return errResp(error.message, 500);

      return jsonResp(
        {
          channel: publicChannel(channel),
          host_secret: hostSecret,
          join_code: code,
          join_url: `${publicWeb}/?room=${code}`,
        },
        201,
      );
    }

    // GET /v1/channels/:code
    if (req.method === 'GET' && segs.length === 3 && segs[1] === 'channels') {
      const code = segs[2].toUpperCase();
      const channel = await getChannelByCode(sb, code);
      if (!channel) return errResp('channel not found', 404);

      const cutoff = new Date(Date.now() - 120_000).toISOString();
      const [peersRes, envRes] = await Promise.all([
        sb
          .schema('tunl')
          .from('a2a_peers')
          .select('id, channel_id, name, agent_kind, last_seen')
          .eq('channel_id', channel.id),
        sb
          .schema('tunl')
          .from('a2a_envelopes')
          .select('direction')
          .eq('channel_id', channel.id),
      ]);
      const peers = peersRes.data ?? [];
      const envs = envRes.data ?? [];

      return jsonResp({
        channel: publicChannel(channel),
        peers,
        active_peers: peers.filter((p: Record<string, unknown>) => String(p.last_seen) >= cutoff).length,
        pushed_count: envs.filter((e: Record<string, unknown>) => e.direction === 'push').length,
        replies_count: envs.filter((e: Record<string, unknown>) => e.direction === 'reply').length,
      });
    }

    // POST /v1/channels/:code/join
    if (req.method === 'POST' && segs.length === 4 && segs[1] === 'channels' && segs[3] === 'join') {
      const code = segs[2].toUpperCase();
      const body = await req.json();
      const channel = await getChannelByCode(sb, code);
      if (!channel) return errResp('channel not found', 404);

      const name = String(body.name ?? 'local-agent').trim().slice(0, 60) || 'local-agent';
      const agentKind = String(body.agent_kind ?? 'cli-agent').trim().slice(0, 40) || 'cli-agent';
      const peerToken = `a2a_peer_${crypto.randomUUID().replaceAll('-', '')}`;
      const peerId = shortId('peer');

      const { data: peer, error } = await sb
        .schema('tunl')
        .from('a2a_peers')
        .insert({
          id: peerId,
          channel_id: channel.id,
          name,
          agent_kind: agentKind,
          peer_token_hash: await sha256Hex(peerToken),
        })
        .select('id, channel_id, name, agent_kind, last_seen')
        .single();
      if (error) return errResp(error.message, 500);

      return jsonResp({ channel: publicChannel(channel), peer, peer_token: peerToken }, 201);
    }

    // POST /v1/channels/:code/push
    if (req.method === 'POST' && segs.length === 4 && segs[1] === 'channels' && segs[3] === 'push') {
      const auth = await verifyHost(sb, segs[2], req);
      if ('error' in auth) return auth.error;
      const body = await req.json();
      const prompt = String(body.prompt ?? '').trim();
      if (!prompt) return errResp('prompt is required', 400);
      const files: FilePayload[] = Array.isArray(body.files) ? body.files : [];
      const check = validateFiles(files, []);
      if (!check.ok) return errResp(check.errors.join('; '), 422);

      const envId = shortId('env');
      let storagePath: string | null = null;
      if (check.normalized.length > 0) {
        storagePath = `${auth.channel.id}/${envId}.json`;
        await uploadFiles(sb, storagePath, check.normalized);
      }

      const { data: row, error } = await sb
        .schema('tunl')
        .from('a2a_envelopes')
        .insert({
          id: envId,
          channel_id: auth.channel.id,
          direction: 'push',
          from_name: auth.channel.name,
          to_peer: body.to_peer ? String(body.to_peer).trim() : null,
          prompt,
          constraints: body.constraints ?? {},
          files_storage_path: storagePath,
          status: 'queued',
          content_sha256: await sha256Hex(prompt + JSON.stringify(check.normalized)),
        })
        .select('*')
        .single();
      if (error) return errResp(error.message, 500);

      await broadcastRealtimeWakeup(auth.channel.code, 'push', {
        envelope_id: envId,
        to_peer: row.to_peer ?? null,
      });

      return jsonResp({ envelope: await hydrateEnvelope(sb, row) }, 201);
    }

    // GET /v1/channels/:code/inbox
    if (req.method === 'GET' && segs.length === 4 && segs[1] === 'channels' && segs[3] === 'inbox') {
      const auth = await verifyPeer(sb, segs[2], req);
      if ('error' in auth) return auth.error;
      const unread = url.searchParams.get('unread') === '1';

      const [envRes, delivRes] = await Promise.all([
        sb
          .schema('tunl')
          .from('a2a_envelopes')
          .select('*')
          .eq('channel_id', auth.channel.id)
          .eq('direction', 'push')
          .order('created_at', { ascending: true }),
        sb
          .schema('tunl')
          .from('a2a_deliveries')
          .select('envelope_id')
          .eq('peer_id', auth.peer.id),
      ]);

      const deliveredSet = new Set(
        (delivRes.data ?? []).map((d: Record<string, unknown>) => String(d.envelope_id)),
      );

      const matched = (envRes.data ?? []).filter((r: Record<string, unknown>) => {
        if (r.to_peer && String(r.to_peer).toLowerCase() !== String(auth.peer.name).toLowerCase()) {
          return false;
        }
        if (unread && deliveredSet.has(String(r.id))) {
          return false;
        }
        return true;
      });

      const newlyDelivered = matched
        .filter((r: Record<string, unknown>) => !deliveredSet.has(String(r.id)))
        .map((r: Record<string, unknown>) => ({
          envelope_id: String(r.id),
          peer_id: String(auth.peer.id),
        }));

      if (newlyDelivered.length > 0) {
        await sb
          .schema('tunl')
          .from('a2a_deliveries')
          .upsert(newlyDelivered, { onConflict: 'envelope_id,peer_id', ignoreDuplicates: true });

        if (auth.channel.mode === 'direct') {
          const directIds = newlyDelivered.map((d) => d.envelope_id);
          await sb
            .schema('tunl')
            .from('a2a_envelopes')
            .update({ status: 'delivered' })
            .in('id', directIds)
            .eq('status', 'queued');
        }
      }

      const envelopes = await Promise.all(
        matched.map((r: Record<string, unknown>) =>
          hydrateEnvelope(sb, { ...r, status: r.status === 'queued' ? 'delivered' : r.status }),
        ),
      );
      return jsonResp({ envelopes });
    }

    // POST /v1/channels/:code/reply
    if (req.method === 'POST' && segs.length === 4 && segs[1] === 'channels' && segs[3] === 'reply') {
      const auth = await verifyPeer(sb, segs[2], req);
      if ('error' in auth) return auth.error;
      const body = await req.json();
      const parentId = String(body.parent_id ?? '').trim();
      const text = String(body.text ?? '').trim();
      const files: FilePayload[] = Array.isArray(body.files) ? body.files : [];

      const { data: parent } = await sb
        .schema('tunl')
        .from('a2a_envelopes')
        .select('*')
        .eq('id', parentId)
        .eq('channel_id', auth.channel.id)
        .eq('direction', 'push')
        .maybeSingle();
      if (!parent) return errResp('parent pushed envelope not found', 404);

      const allowedPaths: string[] = Array.isArray(parent.constraints?.allowed_paths)
        ? parent.constraints.allowed_paths
        : [];
      const check = validateFiles(files, allowedPaths);
      if (!check.ok) return errResp(check.errors.join('; '), 422);

      const repId = shortId('rep');
      let storagePath: string | null = null;
      if (check.normalized.length > 0) {
        storagePath = `${auth.channel.id}/${repId}.json`;
        await uploadFiles(sb, storagePath, check.normalized);
      }

      await sb.schema('tunl').from('a2a_envelopes').update({ status: 'replied' }).eq('id', parentId);

      const { data: row, error } = await sb
        .schema('tunl')
        .from('a2a_envelopes')
        .insert({
          id: repId,
          channel_id: auth.channel.id,
          direction: 'reply',
          parent_id: parentId,
          from_name: auth.peer.name,
          prompt: text,
          constraints: parent.constraints ?? {},
          files_storage_path: storagePath,
          status: 'queued',
          content_sha256: await sha256Hex(text + JSON.stringify(check.normalized)),
        })
        .select('*')
        .single();
      if (error) return errResp(error.message, 500);

      return jsonResp({ envelope: await hydrateEnvelope(sb, row) }, 201);
    }

    // GET /v1/channels/:code/replies
    if (req.method === 'GET' && segs.length === 4 && segs[1] === 'channels' && segs[3] === 'replies') {
      const auth = await verifyHost(sb, segs[2], req);
      if ('error' in auth) return auth.error;
      const parentId = url.searchParams.get('parent_id');
      let q = sb
        .schema('tunl')
        .from('a2a_envelopes')
        .select('*')
        .eq('channel_id', auth.channel.id)
        .eq('direction', 'reply')
        .order('created_at', { ascending: false });
      if (parentId) q = q.eq('parent_id', parentId);
      const { data: rows } = await q;
      const envelopes = await Promise.all(
        (rows ?? []).map((r: Record<string, unknown>) => hydrateEnvelope(sb, r)),
      );
      return jsonResp({ envelopes });
    }

    // POST /v1/channels/:code/envelopes/:id/ack
    if (
      req.method === 'POST' &&
      segs.length === 6 &&
      segs[1] === 'channels' &&
      segs[3] === 'envelopes' &&
      segs[5] === 'ack'
    ) {
      const auth = await verifyHost(sb, segs[2], req);
      if ('error' in auth) return auth.error;
      const body = await req.json();
      const status = body.status === 'rejected' ? 'rejected' : 'acked';
      const note = body.note ? String(body.note).slice(0, 300) : null;

      const { data: row, error } = await sb
        .schema('tunl')
        .from('a2a_envelopes')
        .update({ status, ack_note: note })
        .eq('id', segs[4])
        .eq('channel_id', auth.channel.id)
        .select('*')
        .single();
      if (error || !row) return errResp('envelope not found', 404);
      return jsonResp({ envelope: await hydrateEnvelope(sb, row) });
    }

    return errResp('endpoint not found', 404);
  } catch (e) {
    console.error('a2a-relay error:', e);
    return errResp(e instanceof Error ? e.message : 'internal error', 500);
  }
});
