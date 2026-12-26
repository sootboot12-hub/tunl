// Pure Agent-to-Agent (A2A) Relay Edge Function for tunl.ac
// Zero payment/domain logic: channels, paired peers, and push/reply prompt+file envelopes.

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.49.1';

const BUCKET = 'a2a-blobs';
const MAX_FILES = 16;
const MAX_FILE_BYTES = 256 * 1024;
const MAX_TOTAL_BYTES = 1024 * 1024;
const FORBIDDEN_PREFIXES = ['.git/', '.ssh/', '.env', '.tunl-a2a/'];

const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers':
    'authorization, x-client-info, apikey, content-type, x-host-secret, x-peer-token',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
};

interface FilePayload {
  path: string;
  content: string;
}

function jsonResp(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS_HEADERS, 'Content-Type': 'application/json; charset=utf-8' },
  });
}

function errResp(message: string, status = 400): Response {
  return jsonResp({ error: message }, status);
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

function genCode(name: string): string {
  const clean = name.replace(/[^a-zA-Z0-9]/g, '').slice(0, 3).toUpperCase();
  const prefix = clean.length >= 2 ? clean : 'TNL';
  return `${prefix}-${Math.floor(100 + Math.random() * 900)}`;
}

function shortId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replaceAll('-', '').slice(0, 8)}`;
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
    if (allowedPaths.length > 0 && !allowedPaths.some((g) => g === norm || globToRegex(g).test(norm))) {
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

async function uploadFiles(sb: ReturnType<typeof getServiceClient>, path: string, files: FilePayload[]) {
  const bytes = new TextEncoder().encode(JSON.stringify(files));
  const { error } = await sb.storage.from(BUCKET).upload(path, bytes, {
    contentType: 'application/json',
    upsert: true,
  });
  if (error) throw new Error(`storage upload failed: ${error.message}`);
}

async function downloadFiles(sb: ReturnType<typeof getServiceClient>, path: string | null): Promise<FilePayload[]> {
  if (!path) return [];
  const { data, error } = await sb.storage.from(BUCKET).download(path);
  if (error || !data) return [];
  return JSON.parse(await data.text()) as FilePayload[];
}

function publicChannel(row: Record<string, unknown>) {
  const { host_secret_hash: _h, owner_user_id: _o, ...pub } = row;
  return pub;
}

async function hydrateEnvelope(sb: ReturnType<typeof getServiceClient>, row: Record<string, unknown>) {
  const files = await downloadFiles(sb, (row.files_storage_path as string | null) ?? null);
  const { files_storage_path: _fp, ...rest } = row;
  return { ...rest, files };
}

async function resolveOptionalUser(sb: ReturnType<typeof getServiceClient>, req: Request): Promise<string | null> {
  const auth = req.headers.get('authorization') ?? '';
  if (!auth.startsWith('Bearer ')) return null;
  const token = auth.slice(7).trim();
  const anon = Deno.env.get('SUPABASE_ANON_KEY') ?? '';
  if (!token || token === anon || token.startsWith('sb_publishable_')) return null;
  const { data } = await sb.auth.getUser(token);
  return data?.user?.id ?? null;
}

async function verifyHost(sb: ReturnType<typeof getServiceClient>, code: string, req: Request) {
  const secret = req.headers.get('x-host-secret') ?? '';
  if (!secret) return { error: errResp('missing X-Host-Secret', 401) };
  const { data: channel } = await sb
    .schema('tunl')
    .from('a2a_channels')
    .select('*')
    .eq('code', code.toUpperCase())
    .maybeSingle();
  if (!channel) return { error: errResp('channel not found', 404) };
  if ((await sha256Hex(secret)) !== channel.host_secret_hash) {
    return { error: errResp('invalid X-Host-Secret', 401) };
  }
  return { channel };
}

async function verifyPeer(sb: ReturnType<typeof getServiceClient>, code: string, req: Request) {
  const token = req.headers.get('x-peer-token') ?? '';
  if (!token) return { error: errResp('missing X-Peer-Token', 401) };
  const { data: channel } = await sb
    .schema('tunl')
    .from('a2a_channels')
    .select('*')
    .eq('code', code.toUpperCase())
    .maybeSingle();
  if (!channel) return { error: errResp('channel not found', 404) };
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

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS_HEADERS });

  try {
    const url = new URL(req.url);
    const idx = url.pathname.indexOf('/v1/');
    const routePath = idx >= 0 ? url.pathname.slice(idx) : url.pathname;
    const segs = routePath.replace(/^\/+|\/+$/g, '').split('/');
    const publicWeb = (Deno.env.get('TUNL_PUBLIC_WEB_URL') ?? 'https://tunl.ac').replace(/\/+$/, '');

    if (routePath === '/v1/health') {
      return jsonResp({ ok: true, mode: 'supabase-a2a' });
    }

    const sb = getServiceClient();

    // POST /v1/channels
    if (req.method === 'POST' && segs.length === 2 && segs[1] === 'channels') {
      const body = await req.json();
      const name = String(body.name ?? 'Remote Agent').trim().slice(0, 80) || 'Remote Agent';
      const mode = body.mode === 'broadcast' ? 'broadcast' : 'direct';
      const code = genCode(name);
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
          join_url: `${publicWeb}/connect/?code=${code}`,
        },
        201,
      );
    }

    // GET /v1/channels/:code
    if (req.method === 'GET' && segs.length === 3 && segs[1] === 'channels') {
      const code = segs[2].toUpperCase();
      const { data: channel } = await sb
        .schema('tunl')
        .from('a2a_channels')
        .select('*')
        .eq('code', code)
        .maybeSingle();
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
      const { data: channel } = await sb
        .schema('tunl')
        .from('a2a_channels')
        .select('*')
        .eq('code', code)
        .maybeSingle();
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

      // Wake up all connected Realtime WebSocket peers in <100ms (metadata ping only; content stays gated by X-Peer-Token)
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
