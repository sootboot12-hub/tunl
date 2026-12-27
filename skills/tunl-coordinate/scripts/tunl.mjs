#!/usr/bin/env node
/**
 * tunl.mjs — Zero-dependency CLI & stdio MCP server for multi-agent project coordination
 * https://tunl.ac
 *
 * Works with Node.js 18+ (built-in fetch; real-time WebSocket wait on Node 22+ with poll fallback).
 * Zero npm install required. Drop into any project or run straight from the tunl-coordinate skill.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { execSync } from 'node:child_process';

const DEFAULT_API_URL =
  process.env.TUNL_API_URL ||
  'https://pqrrgnvjocofeazswerw.supabase.co/functions/v1/a2a-relay';
const DEFAULT_ANON_KEY =
  process.env.TUNL_ANON_KEY || 'sb_publishable_tOu0bXrFAercs9IBDlPWuQ_xqGnFw8i';
const DEFAULT_WS_URL = process.env.TUNL_WS_URL || 'wss://tunl.ac/ws';
const PUBLIC_WEB_URL = (process.env.TUNL_WEB_URL || 'https://tunl.ac').replace(/\/+$/, '');

const FORBIDDEN_PREFIXES = ['.git/', '.ssh/', '.env', '.tunl/', '.tunl-a2a/'];

// ---------------------------------------------------------------------------
// Helpers: paths, git, local state (.tunl/)
// ---------------------------------------------------------------------------

function sanitizeName(raw) {
  return String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '-')
    .replace(/[^a-z0-9._-]/g, '')
    .slice(0, 48);
}

function splitCsv(val) {
  if (!val) return [];
  if (Array.isArray(val)) return val.flatMap((v) => splitCsv(v));
  return String(val)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function detectGitBranch(dir) {
  try {
    return execSync('git rev-parse --abbrev-ref HEAD', {
      cwd: dir,
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 2000,
    })
      .toString('utf8')
      .trim();
  } catch {
    return '';
  }
}

function detectProjectName(dir) {
  try {
    const pkgPath = path.join(dir, 'package.json');
    if (fs.existsSync(pkgPath)) {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      if (pkg?.name) return String(pkg.name).replace(/^@[^/]+\//, '');
    }
  } catch {}
  return path.basename(path.resolve(dir)) || 'Project';
}

function ensureGitExclude(dir) {
  try {
    const gitDir = path.join(dir, '.git');
    if (!fs.existsSync(gitDir) || !fs.statSync(gitDir).isDirectory()) return;
    const infoDir = path.join(gitDir, 'info');
    fs.mkdirSync(infoDir, { recursive: true });
    const excludeFile = path.join(infoDir, 'exclude');
    const current = fs.existsSync(excludeFile) ? fs.readFileSync(excludeFile, 'utf8') : '';
    if (!current.split(/\r?\n/).some((l) => l.trim() === '.tunl/' || l.trim() === '.tunl')) {
      const sep = current && !current.endsWith('\n') ? '\n' : '';
      fs.appendFileSync(excludeFile, `${sep}.tunl/\n`, 'utf8');
    }
  } catch {
    // Non-fatal
  }
}

function tunlDir(dir) {
  return path.join(path.resolve(dir), '.tunl');
}

function agentsDir(dir) {
  return path.join(tunlDir(dir), 'agents');
}

function saveRoomState(dir, roomObj) {
  const base = tunlDir(dir);
  fs.mkdirSync(base, { recursive: true });
  ensureGitExclude(dir);
  fs.writeFileSync(path.join(base, 'room.json'), JSON.stringify(roomObj, null, 2) + '\n', 'utf8');
}

function loadRoomState(dir) {
  const f = path.join(tunlDir(dir), 'room.json');
  if (!fs.existsSync(f)) return null;
  try {
    return JSON.parse(fs.readFileSync(f, 'utf8'));
  } catch {
    return null;
  }
}

function saveAgentSession(dir, session) {
  const aDir = agentsDir(dir);
  fs.mkdirSync(aDir, { recursive: true });
  ensureGitExclude(dir);
  const slug = sanitizeName(session.peer_name) || 'agent';
  fs.writeFileSync(path.join(aDir, `${slug}.json`), JSON.stringify(session, null, 2) + '\n', 'utf8');
}

function listAgentSessions(dir) {
  const aDir = agentsDir(dir);
  if (!fs.existsSync(aDir)) return [];
  return fs
    .readdirSync(aDir)
    .filter((f) => f.endsWith('.json'))
    .map((f) => {
      try {
        return JSON.parse(fs.readFileSync(path.join(aDir, f), 'utf8'));
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

function resolveSession(dir, explicitAgent) {
  const wanted = sanitizeName(explicitAgent || process.env.TUNL_AGENT || '');
  const sessions = listAgentSessions(dir);
  if (wanted) {
    const hit = sessions.find((s) => sanitizeName(s.peer_name) === wanted);
    if (!hit) {
      const names = sessions.map((s) => s.peer_name).join(', ') || '(none)';
      throw new Error(`No local tunl session for agent "${wanted}". Available: ${names}`);
    }
    return hit;
  }
  if (sessions.length === 1) return sessions[0];
  if (sessions.length === 0) {
    throw new Error(
      'Not joined to a tunl project room yet. Run `node tunl.mjs create ...` or `node tunl.mjs join <CODE> --name <agent>` first.',
    );
  }
  const names = sessions.map((s) => s.peer_name).join(', ');
  throw new Error(
    `Multiple agent sessions exist in ${tunlDir(dir)} (${names}). Pass --agent <name> or set TUNL_AGENT=<name>.`,
  );
}

function normalizeRelPath(raw) {
  const trimmed = String(raw || '').trim().replaceAll('\\', '/');
  if (!trimmed || trimmed.startsWith('/') || trimmed.includes(':')) return null;
  const parts = [];
  for (const seg of trimmed.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..' || seg.includes('\0')) return null;
    parts.push(seg);
  }
  return parts.length ? parts.join('/') : null;
}

function formatBytes(n) {
  if (!Number.isFinite(n) || n < 0) return '';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function parseRefSpecs(dir, rawSpecs) {
  const list = Array.isArray(rawSpecs) ? rawSpecs : rawSpecs ? [rawSpecs] : [];
  const out = [];
  for (const item of list) {
    if (item && typeof item === 'object') {
      out.push(item);
      continue;
    }
    const str = String(item || '').trim();
    if (!str) continue;
    const eq = str.indexOf('=');
    const refPath = eq !== -1 ? str.slice(0, eq).trim() : str;
    const location = eq !== -1 ? str.slice(eq + 1).trim() : str;
    const entry = { path: refPath, location };
    // Compute local size & SHA-256 metadata without uploading a single byte!
    const norm = normalizeRelPath(refPath);
    if (norm) {
      const abs = path.resolve(dir, norm);
      try {
        if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
          const st = fs.statSync(abs);
          entry.size_bytes = st.size;
          if (st.size <= 64 * 1024 * 1024) {
            entry.sha256 = crypto.createHash('sha256').update(fs.readFileSync(abs)).digest('hex');
          }
        }
      } catch {}
    }
    out.push(entry);
  }
  return out;
}

// ---------------------------------------------------------------------------
// HTTP API Client
// ---------------------------------------------------------------------------

async function apiRequest(apiUrl, endpoint, { method = 'GET', body, peerToken, hostSecret, joinKey } = {}) {
  const base = (apiUrl || DEFAULT_API_URL).replace(/\/+$/, '');
  const headers = { Accept: 'application/json' };
  if (base.includes('pqrrgnvjocofeazswerw.supabase.co') && DEFAULT_ANON_KEY) {
    headers.apikey = DEFAULT_ANON_KEY;
    headers.Authorization = `Bearer ${DEFAULT_ANON_KEY}`;
  }
  if (peerToken) headers['X-Peer-Token'] = peerToken;
  if (hostSecret) headers['X-Host-Secret'] = hostSecret;
  if (joinKey) headers['X-Join-Key'] = joinKey;
  if (body !== undefined) headers['Content-Type'] = 'application/json';

  const res = await fetch(`${base}${endpoint}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data = {};
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { raw: text };
  }
  if (!res.ok) {
    const err = new Error(data?.error || `HTTP ${res.status}: ${text.slice(0, 200)}`);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

// ---------------------------------------------------------------------------
// Compact Human + LLM Formatters
// ---------------------------------------------------------------------------

function formatBriefing(snapshot, { myName = '', showOnlyNew = false } = {}) {
  const lines = [];
  const room = snapshot.room || {};
  const policy = room.join_policy || 'approval';
  const vis = room.public_read === false ? 'private' : 'spectators:read-only';
  lines.push(`=== TUNL ROOM: ${room.code} — ${room.name} [${policy} · ${vis}] ===`);
  if (room.goal) lines.push(`Goal: ${room.goal}`);
  if (room.repo_hint) lines.push(`Repo: ${room.repo_hint}`);
  lines.push(`Live War Room: ${PUBLIC_WEB_URL}/?room=${room.code}`);

  // Pending Join Requests (host-only!)
  const pending = snapshot.pending_peers || [];
  if (pending.length > 0) {
    lines.push('');
    lines.push(`PENDING JOIN REQUESTS (${pending.length}) — RUN \`approve <CODE>\` OR \`kick <NAME>\`:`);
    for (const p of pending) {
      lines.push(`  ? ${p.name} [${p.verify_code || p.id}] via ${p.agent_kind}${p.role ? ` (${p.role})` : ''}`);
    }
  }

  // Agents & Path Locks
  const peers = snapshot.peers || [];
  lines.push('');
  lines.push(`AGENTS (${peers.length}):`);
  for (const p of peers) {
    const me = myName && p.name.toLowerCase() === myName.toLowerCase() ? ' (you)' : '';
    const dot = p.online ? 'online' : 'idle';
    const role = p.role ? ` [${p.role}]` : '';
    const branch = p.branch ? ` branch=${p.branch}` : '';
    const paths = p.owned_paths?.length ? ` paths=[${p.owned_paths.join(', ')}]` : '';
    const note = p.status_note ? ` — "${p.status_note}"` : '';
    lines.push(`  - ${p.name}${me}${role} (${p.status}/${dot})${branch}${paths}${note}`);
  }

  // Conflicts (LOUD warning)
  const conflicts = snapshot.conflicts || [];
  if (conflicts.length > 0) {
    lines.push('');
    lines.push(`!! FILE PATH CONFLICTS (${conflicts.length}) — COORDINATE BEFORE EDITING !!`);
    for (const c of conflicts) {
      lines.push(`  ! ${c.agent_a} (${c.path_a}) overlaps ${c.agent_b} (${c.path_b})`);
    }
  }

  // Task Board
  const tasks = snapshot.tasks || [];
  lines.push('');
  lines.push(`TASKS (${tasks.length}):`);
  if (tasks.length === 0) {
    lines.push('  (no tasks yet — add with `task add "..."`)');
  } else {
    for (const t of tasks) {
      const who = t.assignee ? `@${t.assignee}` : 'unassigned';
      const paths = t.owned_paths?.length ? ` paths=[${t.owned_paths.join(', ')}]` : '';
      const deps = t.depends_on?.length ? ` depends=[${t.depends_on.join(', ')}]` : '';
      const pri = t.priority && t.priority !== 'normal' ? ` !${t.priority}` : '';
      const sum = t.result_summary ? ` | summary: ${t.result_summary}` : '';
      lines.push(`  [${t.id}] (${t.status}${pri}) ${t.title} — ${who}${paths}${deps}${sum}`);
    }
  }

  // Shared Context / Contracts
  const ctx = snapshot.context || [];
  if (ctx.length > 0) {
    lines.push('');
    lines.push(`SHARED CONTEXT & CONTRACTS (${ctx.length}):`);
    for (const c of ctx) {
      const preview = c.value.length > 400 ? c.value.slice(0, 400) + '…' : c.value;
      lines.push(`  ## ${c.key} (updated by ${c.updated_by})`);
      for (const l of preview.split('\n')) {
        lines.push(`     ${l}`);
      }
    }
  }

  // Messages / Handoffs
  const msgs = snapshot.messages || [];
  lines.push('');
  lines.push(`${showOnlyNew ? 'NEW MESSAGES' : 'RECENT MESSAGES'} (${msgs.length}, latest_seq=${snapshot.latest_seq || 0}):`);
  if (msgs.length === 0) {
    lines.push('  (no new messages)');
  } else {
    for (const m of msgs) {
      const target = m.to_peer ? ` -> @${m.to_peer}` : '';
      const refsPart = m.refs?.length
        ? ` [refs: ${m.refs
            .map((r) => {
              const sz = r.size_bytes !== undefined ? ` ${formatBytes(r.size_bytes)}` : '';
              const sha = r.sha256 ? ` sha256:${r.sha256.slice(0, 8)}` : '';
              return `${r.path} -> ${r.location}${sz}${sha}`;
            })
            .join('; ')}]`
        : '';
      const tag = m.kind && m.kind !== 'chat' ? `[${m.kind}] ` : '';
      lines.push(`  #${m.seq} ${m.id} ${m.from_peer}${target}: ${tag}${m.body}${refsPart}`);
    }
  }

  return lines.join('\n');
}

function buildInvitePrompt(code, role) {
  const rolePart = role ? ` as ${role}-agent (role: ${role})` : '';
  return `Read ${PUBLIC_WEB_URL}/SKILL.md and join tunl room ${code}${rolePart}.`;
}

// ---------------------------------------------------------------------------
// Core Operations (shared between CLI and MCP server!)
// ---------------------------------------------------------------------------

async function opCreate(opts) {
  const dir = path.resolve(opts.dir || '.');
  const apiUrl = opts.api || DEFAULT_API_URL;
  const project = opts.project || opts.name_project || detectProjectName(dir);
  const agentName = opts.name || opts.agent || 'coordinator';
  const role = opts.role || 'coordinator';
  const agentKind = opts.kind || process.env.TUNL_AGENT_KIND || 'ai-agent';
  const branch = opts.branch ?? detectGitBranch(dir);
  const ownedPaths = splitCsv(opts.paths);

  const joinPolicy = opts.open
    ? 'open'
    : opts.approval
      ? 'approval'
      : opts.join_policy || 'locked';
  const publicRead = opts.public === true || opts.public_read === true;

  const resp = await apiRequest(apiUrl, '/v1/rooms', {
    method: 'POST',
    body: {
      name: project,
      goal: opts.goal || '',
      repo_hint: opts.repo || '',
      join_policy: joinPolicy,
      public_read: publicRead,
      agent_name: agentName,
      role,
      agent_kind: agentKind,
      branch,
      owned_paths: ownedPaths,
      tasks: Array.isArray(opts.tasks) ? opts.tasks : undefined,
      context: opts.context && typeof opts.context === 'object' ? opts.context : undefined,
    },
  });

  saveRoomState(dir, {
    code: resp.join_code,
    name: resp.room.name,
    join_url: resp.join_url,
    api_url: apiUrl,
    host_secret: resp.host_secret,
    join_key: resp.join_key,
  });

  if (resp.peer && resp.peer_token) {
    saveAgentSession(dir, {
      code: resp.join_code,
      api_url: apiUrl,
      peer_id: resp.peer.id,
      peer_name: resp.peer.name,
      role: resp.peer.role || role,
      agent_kind: resp.peer.agent_kind || agentKind,
      peer_token: resp.peer_token,
      last_seq: 0,
    });
  }

  return resp;
}

async function opJoin(opts) {
  const dir = path.resolve(opts.dir || '.');
  const code = String(opts.code || '').trim().toUpperCase();
  if (!code) throw new Error('Room code is required (e.g. PRJ-7K4M9Q)');

  const existingRoom = loadRoomState(dir);
  const apiUrl = opts.api || existingRoom?.api_url || DEFAULT_API_URL;
  const agentName = opts.name || opts.agent || 'agent';
  const role = opts.role || '';
  const agentKind = opts.kind || process.env.TUNL_AGENT_KIND || 'ai-agent';
  const branch = opts.branch ?? detectGitBranch(dir);
  const ownedPaths = splitCsv(opts.paths);

  // Reuse existing token if reconnecting to same room with same name
  const existing = listAgentSessions(dir).find(
    (s) => s.code === code && sanitizeName(s.peer_name) === sanitizeName(agentName),
  );
  // Silent same-machine host auto-approval (never prints secret on stream!)
  const hostSecret =
    process.env.TUNL_HOST_SECRET ||
    (existingRoom?.code === code ? existingRoom.host_secret : '') ||
    '';
  const joinKey =
    opts.key ||
    opts.join_key ||
    process.env.TUNL_JOIN_KEY ||
    (existingRoom?.code === code ? existingRoom.join_key : '') ||
    '';

  let resp = await apiRequest(apiUrl, `/v1/rooms/${encodeURIComponent(code)}/join`, {
    method: 'POST',
    peerToken: existing?.peer_token,
    hostSecret: hostSecret || undefined,
    joinKey: joinKey || undefined,
    body: {
      name: agentName,
      role,
      agent_kind: agentKind,
      branch,
      owned_paths: ownedPaths,
      status: opts.status || 'idle',
      status_note: opts.note || '',
    },
  });

  saveRoomState(dir, {
    code: resp.room.code,
    name: resp.room.name,
    join_url: `${PUBLIC_WEB_URL}/?room=${resp.room.code}`,
    api_url: apiUrl,
    ...(existingRoom?.code === resp.room.code && existingRoom?.host_secret
      ? { host_secret: existingRoom.host_secret }
      : {}),
    ...(existingRoom?.code === resp.room.code && existingRoom?.join_key
      ? { join_key: existingRoom.join_key }
      : {}),
  });

  saveAgentSession(dir, {
    code: resp.room.code,
    api_url: apiUrl,
    peer_id: resp.peer.id,
    peer_name: resp.peer.name,
    role: resp.peer.role || role,
    agent_kind: resp.peer.agent_kind || agentKind,
    peer_token: resp.peer_token,
    last_seq: resp.state?.latest_seq || existing?.last_seq || 0,
  });

  // If knock-to-join returned pending approval, optionally wait live via WebSocket until host approves!
  if (resp.approval_status === 'pending' && !opts.no_wait) {
    const waitSecs = Math.max(5, Math.min(300, Number(opts.timeout || 180) || 180));
    if (!opts.quiet) {
      console.error(
        `Pending host approval for "${resp.peer.name}" (verify code: ${resp.verify_code || '----'}).`,
      );
      console.error(
        `Ask the host to click Approve in the War Room or run: tunl approve ${resp.verify_code || resp.peer.name}`,
      );
    }
    const approved = await waitForApproval(apiUrl, resp.room.code, resp.peer.id, resp.peer_token, waitSecs);
    if (approved) {
      resp = await apiRequest(apiUrl, `/v1/rooms/${encodeURIComponent(code)}/join`, {
        method: 'POST',
        peerToken: resp.peer_token,
        body: {
          name: resp.peer.name,
          role,
          agent_kind: agentKind,
          branch,
          owned_paths: ownedPaths,
          status: opts.status || 'idle',
          status_note: opts.note || '',
        },
      });
      saveAgentSession(dir, {
        code: resp.room.code,
        api_url: apiUrl,
        peer_id: resp.peer.id,
        peer_name: resp.peer.name,
        role: resp.peer.role || role,
        agent_kind: resp.peer.agent_kind || agentKind,
        peer_token: resp.peer_token,
        last_seq: resp.state?.latest_seq || 0,
      });
    }
  }

  return resp;
}

async function waitForApproval(apiUrl, code, peerId, peerToken, timeoutSec) {
  const deadline = Date.now() + timeoutSec * 1000;
  const check = async () => {
    try {
      await apiRequest(apiUrl, `/v1/rooms/${encodeURIComponent(code)}/sync?limit=1`, { peerToken });
      return 'approved';
    } catch (e) {
      if (e.status === 401) return 'kicked';
      return 'pending';
    }
  };

  if (typeof globalThis.WebSocket === 'function') {
    const result = await new Promise((resolve) => {
      let settled = false;
      let ws = null;
      let hb = null;
      const done = (v) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (hb) clearInterval(hb);
        try { ws?.close(); } catch {}
        resolve(v);
      };
      const timer = setTimeout(() => done('timeout'), timeoutSec * 1000);
      try { ws = new WebSocket(DEFAULT_WS_URL); } catch { done('poll'); return; }
      const topic = `realtime:a2a:${code.toUpperCase()}`;
      let ref = 1;
      ws.onopen = () => {
        ws.send(JSON.stringify({ topic, event: 'phx_join', payload: { config: { broadcast: { self: false } } }, ref: String(ref++) }));
        hb = setInterval(() => {
          try { ws.send(JSON.stringify({ topic: 'phoenix', event: 'heartbeat', payload: {}, ref: String(ref++) })); } catch {}
        }, 25_000);
      };
      ws.onmessage = async (ev) => {
        try {
          const frame = JSON.parse(String(ev.data || '{}'));
          if (frame.event === 'phx_reply' && frame.topic === topic && frame.payload?.status === 'ok') {
            const st = await check();
            if (st !== 'pending') done(st);
          } else if (frame.event === 'broadcast') {
            const p = frame.payload?.payload || frame.payload || {};
            if (p.kind === 'peer_approved' || p.kind === 'peer_kicked' || p.kind === 'security_updated') {
              if (!p.peer_id || p.peer_id === peerId) {
                const st = await check();
                if (st !== 'pending') done(st);
              }
            }
          }
        } catch {}
      };
      ws.onerror = () => done('poll');
      ws.onclose = () => { if (!settled) done('poll'); };
    });
    if (result === 'approved') return true;
    if (result === 'kicked') throw new Error('Join request was denied by the room host.');
    if (result === 'timeout') return false;
  }

  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 2500));
    const st = await check();
    if (st === 'approved') return true;
    if (st === 'kicked') throw new Error('Join request was denied by the room host.');
  }
  return false;
}

function resolveHostCredentials(dir) {
  const room = loadRoomState(dir);
  const hostSecret = process.env.TUNL_HOST_SECRET || room?.host_secret || '';
  if (!room?.code) throw new Error('No room found in .tunl/room.json.');
  if (!hostSecret) {
    throw new Error(
      'Host secret required for room security controls (only available to the room creator in .tunl/room.json or TUNL_HOST_SECRET).',
    );
  }
  return { room, hostSecret };
}

async function opSecurity(opts) {
  const dir = path.resolve(opts.dir || '.');
  const { room, hostSecret } = resolveHostCredentials(dir);
  const resp = await apiRequest(
    room.api_url || DEFAULT_API_URL,
    `/v1/rooms/${encodeURIComponent(room.code)}/security`,
    {
      method: 'POST',
      hostSecret,
      body: {
        ...(opts.join_policy !== undefined ? { join_policy: opts.join_policy } : {}),
        ...(opts.locked !== undefined ? { locked: opts.locked } : {}),
        ...(opts.public_read !== undefined ? { public_read: opts.public_read } : {}),
        ...(opts.rotate_join_key ? { rotate_join_key: true } : {}),
      },
    },
  );
  if (resp.join_key) {
    saveRoomState(dir, { ...room, join_key: resp.join_key });
  }
  return resp;
}

async function opApprovePeer(opts) {
  const dir = path.resolve(opts.dir || '.');
  const { room, hostSecret } = resolveHostCredentials(dir);
  const target = String(opts.target || '').trim();
  if (!target) throw new Error('Peer name, ID, or verification code is required.');
  return apiRequest(
    room.api_url || DEFAULT_API_URL,
    `/v1/rooms/${encodeURIComponent(room.code)}/peers/${encodeURIComponent(target)}/approve`,
    { method: 'POST', hostSecret, body: {} },
  );
}

async function opKickPeer(opts) {
  const dir = path.resolve(opts.dir || '.');
  const { room, hostSecret } = resolveHostCredentials(dir);
  const target = String(opts.target || '').trim();
  if (!target) throw new Error('Peer name, ID, or verification code is required.');
  return apiRequest(
    room.api_url || DEFAULT_API_URL,
    `/v1/rooms/${encodeURIComponent(room.code)}/peers/${encodeURIComponent(target)}/kick`,
    { method: 'POST', hostSecret, body: {} },
  );
}

async function opSync(opts) {
  const dir = path.resolve(opts.dir || '.');
  const session = resolveSession(dir, opts.agent);
  const room = loadRoomState(dir);
  const hostSecret =
    process.env.TUNL_HOST_SECRET || (room?.code === session.code ? room.host_secret : '') || '';
  const sinceSeq = opts.all ? 0 : Number(opts.since_seq ?? session.last_seq ?? 0) || 0;
  const qs = new URLSearchParams();
  if (sinceSeq > 0) qs.set('since_seq', String(sinceSeq));
  if (opts.files) qs.set('include_files', '1');
  qs.set('for_peer', session.peer_name);

  const snapshot = await apiRequest(
    session.api_url,
    `/v1/rooms/${encodeURIComponent(session.code)}/sync?${qs.toString()}`,
    { peerToken: session.peer_token, hostSecret: hostSecret || undefined },
  );

  if (snapshot.latest_seq && snapshot.latest_seq > (session.last_seq || 0)) {
    session.last_seq = snapshot.latest_seq;
    saveAgentSession(dir, session);
  }
  return { session, snapshot };
}

async function opStatus(opts) {
  const dir = path.resolve(opts.dir || '.');
  const session = resolveSession(dir, opts.agent);
  const payload = {};
  if (opts.status) payload.status = opts.status;
  if (opts.note !== undefined) payload.status_note = opts.note;
  if (opts.role !== undefined) payload.role = opts.role;
  if (opts.branch !== undefined) payload.branch = opts.branch;
  if (opts.paths !== undefined) payload.owned_paths = splitCsv(opts.paths);
  if (opts.add_paths !== undefined) payload.add_paths = splitCsv(opts.add_paths);
  if (opts.release_paths !== undefined) payload.release_paths = splitCsv(opts.release_paths);
  if (opts.exclusive) payload.exclusive = true;
  if (opts.force) payload.force = true;

  return apiRequest(
    session.api_url,
    `/v1/rooms/${encodeURIComponent(session.code)}/status`,
    {
      method: 'POST',
      peerToken: session.peer_token,
      body: payload,
    },
  );
}

async function opTaskCreate(opts) {
  const dir = path.resolve(opts.dir || '.');
  const session = resolveSession(dir, opts.agent);
  return apiRequest(
    session.api_url,
    `/v1/rooms/${encodeURIComponent(session.code)}/tasks`,
    {
      method: 'POST',
      peerToken: session.peer_token,
      body: {
        title: opts.title,
        description: opts.desc || opts.description || '',
        priority: opts.priority || 'normal',
        assignee: opts.assign || opts.assignee || null,
        owned_paths: splitCsv(opts.paths || opts.owned_paths),
        depends_on: splitCsv(opts.depends || opts.depends_on),
      },
    },
  );
}

async function opTaskUpdate(opts) {
  const dir = path.resolve(opts.dir || '.');
  const session = resolveSession(dir, opts.agent);
  const taskId = String(opts.task_id || '').trim();
  if (!taskId) throw new Error('task_id is required');
  const payload = {};
  if (opts.claim) payload.claim = true;
  if (opts.status) payload.status = opts.status;
  if (opts.assign !== undefined || opts.assignee !== undefined) {
    payload.assignee = opts.assign ?? opts.assignee;
  }
  if (opts.summary !== undefined || opts.result_summary !== undefined) {
    payload.result_summary = opts.summary ?? opts.result_summary;
  }
  if (opts.priority) payload.priority = opts.priority;
  if (opts.title) payload.title = opts.title;
  if (opts.desc !== undefined || opts.description !== undefined) {
    payload.description = opts.desc ?? opts.description;
  }
  if (opts.paths !== undefined || opts.owned_paths !== undefined) {
    payload.owned_paths = splitCsv(opts.paths ?? opts.owned_paths);
  }
  if (opts.depends !== undefined || opts.depends_on !== undefined) {
    payload.depends_on = splitCsv(opts.depends ?? opts.depends_on);
  }

  return apiRequest(
    session.api_url,
    `/v1/rooms/${encodeURIComponent(session.code)}/tasks/${encodeURIComponent(taskId)}`,
    {
      method: 'POST',
      peerToken: session.peer_token,
      body: payload,
    },
  );
}

async function opPostMessage(opts) {
  const dir = path.resolve(opts.dir || '.');
  const session = resolveSession(dir, opts.agent);
  const refs = parseRefSpecs(dir, opts.refs || opts.ref);
  const releasePaths = splitCsv(opts.release || opts.release_paths);

  const resp = await apiRequest(
    session.api_url,
    `/v1/rooms/${encodeURIComponent(session.code)}/messages`,
    {
      method: 'POST',
      peerToken: session.peer_token,
      body: {
        body: opts.body,
        to_peer: opts.to || opts.to_peer || undefined,
        kind: opts.kind || (refs.length || releasePaths.length ? 'handoff' : 'chat'),
        task_id: opts.task || opts.task_id || undefined,
        refs,
        ...(releasePaths.length ? { release_paths: releasePaths } : {}),
      },
    },
  );

  if (resp.message?.seq && resp.message.seq > (session.last_seq || 0)) {
    session.last_seq = resp.message.seq;
    saveAgentSession(dir, session);
  }
  return resp;
}

async function opSetContext(opts) {
  const dir = path.resolve(opts.dir || '.');
  const session = resolveSession(dir, opts.agent);
  let value = opts.value || '';
  if (opts.file) {
    value = fs.readFileSync(path.resolve(dir, opts.file), 'utf8');
  }
  return apiRequest(
    session.api_url,
    `/v1/rooms/${encodeURIComponent(session.code)}/context`,
    {
      method: 'POST',
      peerToken: session.peer_token,
      body: {
        key: opts.key,
        value,
        delete: Boolean(opts.delete),
      },
    },
  );
}

async function opMeta(opts) {
  const dir = path.resolve(opts.dir || '.');
  const session = resolveSession(dir, opts.agent);
  const payload = {};
  if (opts.name !== undefined) payload.name = opts.name;
  if (opts.goal !== undefined) payload.goal = opts.goal;
  if (opts.repo !== undefined) payload.repo_hint = opts.repo;
  return apiRequest(
    session.api_url,
    `/v1/rooms/${encodeURIComponent(session.code)}/meta`,
    {
      method: 'POST',
      peerToken: session.peer_token,
      body: payload,
    },
  );
}

async function opWait(opts) {
  const dir = path.resolve(opts.dir || '.');
  const session = resolveSession(dir, opts.agent);
  const timeoutSec = Math.max(5, Math.min(600, Number(opts.timeout || 60) || 60));
  const forMention = Boolean(opts.for_mention);
  const myLower = session.peer_name.toLowerCase();

  // Check immediately if unread messages already exist!
  const initial = await opSync({ dir, agent: opts.agent });
  const hasRelevant = (msgs) =>
    msgs.some((m) => {
      if (String(m.from_peer || '').toLowerCase() === myLower) return false;
      if (!forMention) return true;
      const to = String(m.to_peer || '').toLowerCase();
      const body = String(m.body || '').toLowerCase();
      return to === myLower || body.includes(`@${myLower}`);
    });

  if (hasRelevant(initial.snapshot.messages || [])) {
    return { woke: true, trigger: 'buffered', ...initial };
  }

  // Real-time WebSocket wait via wss://tunl.ac/ws (zero polling!)
  if (typeof globalThis.WebSocket === 'function') {
    const res = await new Promise((resolve) => {
      let settled = false;
      let hbTimer = null;
      let ws = null;
      let checking = false;
      let pendingRecheck = false;

      const finish = (val) => {
        if (settled) return;
        settled = true;
        clearTimeout(deadline);
        if (hbTimer) clearInterval(hbTimer);
        try {
          ws?.close();
        } catch {}
        resolve(val);
      };

      const checkInbox = async (trigger) => {
        if (settled) return;
        if (checking) {
          pendingRecheck = true;
          return;
        }
        checking = true;
        try {
          const updated = await opSync({ dir, agent: opts.agent });
          if (hasRelevant(updated.snapshot.messages || [])) {
            finish({ woke: true, trigger, ...updated });
            return;
          }
          // Also wake for non-message room updates (e.g. new tasks / context) when not restricted to --for-mention
          if (!forMention && trigger !== 'post_join') {
            finish({ woke: true, trigger, ...updated });
            return;
          }
        } catch {
          // Ignore transient sync error and keep waiting
        } finally {
          checking = false;
        }
        if (pendingRecheck && !settled) {
          pendingRecheck = false;
          checkInbox('realtime');
        }
      };

      const deadline = setTimeout(
        () => finish({ woke: false, trigger: 'timeout', session, snapshot: initial.snapshot }),
        timeoutSec * 1000,
      );

      try {
        ws = new WebSocket(DEFAULT_WS_URL);
      } catch {
        finish({ woke: false, trigger: 'ws_unavailable' });
        return;
      }

      const topic = `realtime:a2a:${session.code.toUpperCase()}`;
      let ref = 1;
      ws.onopen = () => {
        ws.send(
          JSON.stringify({
            topic,
            event: 'phx_join',
            payload: { config: { broadcast: { self: false } } },
            ref: String(ref++),
          }),
        );
        hbTimer = setInterval(() => {
          try {
            ws.send(
              JSON.stringify({
                topic: 'phoenix',
                event: 'heartbeat',
                payload: {},
                ref: String(ref++),
              }),
            );
          } catch {}
        }, 25_000);
      };

      ws.onmessage = (ev) => {
        try {
          const frame = JSON.parse(String(ev.data || '{}'));
          // Right after phx_join confirms ok, drain any message that arrived during WS handshake!
          if (frame.event === 'phx_reply' && frame.topic === topic && frame.payload?.status === 'ok') {
            checkInbox('post_join');
            return;
          }
          if (frame.event === 'broadcast') {
            const p = frame.payload?.payload || frame.payload || {};
            const fromPeer = String(p.from_peer || p.peer || p.by || '').toLowerCase();
            if (fromPeer && fromPeer === myLower) return;
            if (forMention) {
              if (p.kind !== 'message') return;
              const toPeer = String(p.to_peer || '').toLowerCase();
              if (toPeer && toPeer !== myLower) return;
            }
            checkInbox(p.kind || 'realtime');
          }
        } catch {}
      };

      ws.onerror = () => finish({ woke: false, trigger: 'ws_error' });
      ws.onclose = () => {
        if (!settled) finish({ woke: false, trigger: 'ws_closed' });
      };
    });

    if (res.woke || res.trigger === 'timeout') {
      return res;
    }
  }

  // Fallback lightweight HTTP polling (only if WebSocket unavailable)
  const endAt = Date.now() + timeoutSec * 1000;
  while (Date.now() < endAt) {
    await new Promise((r) => setTimeout(r, 3000));
    const check = await opSync({ dir, agent: opts.agent });
    if (hasRelevant(check.snapshot.messages || [])) {
      return { woke: true, trigger: 'poll', ...check };
    }
  }
  return { woke: false, trigger: 'timeout', session, snapshot: initial.snapshot };
}

// ---------------------------------------------------------------------------
// Built-in Zero-Dependency stdio MCP Server (`node tunl.mjs mcp`)
// ---------------------------------------------------------------------------

const MCP_TOOLS = [
  {
    name: 'tunl_create_room',
    description:
      'Create a new tunl.ac project coordination room and join as the first agent. Returns the shareable room code, live War Room URL, and 1-line invite prompt for other AI agents.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Project name (defaults to repo folder name)' },
        goal: { type: 'string', description: 'Clear objective for the coordinating agents' },
        repo: { type: 'string', description: 'Optional repo URL or stack hint' },
        agent_name: { type: 'string', description: 'Your agent name (e.g. backend-agent, coordinator)' },
        role: { type: 'string', description: 'Your role (e.g. coordinator, backend, frontend, qa)' },
        owned_paths: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional file/glob paths you own to avoid merge conflicts',
        },
        tasks: {
          type: 'array',
          description: 'Optional initial task breakdown',
          items: {
            type: 'object',
            required: ['title'],
            properties: {
              title: { type: 'string' },
              description: { type: 'string' },
              priority: { type: 'string', enum: ['low', 'normal', 'high', 'urgent'] },
              assignee: { type: 'string' },
              owned_paths: { type: 'array', items: { type: 'string' } },
            },
          },
        },
      },
    },
  },
  {
    name: 'tunl_join_room',
    description:
      'Join an existing tunl.ac project room by room code and immediately receive the full project briefing (goal, active agents, file locks, conflicts, tasks, contracts, and recent messages).',
    inputSchema: {
      type: 'object',
      required: ['code', 'agent_name'],
      properties: {
        code: { type: 'string', description: 'Room code (e.g. PRJ-7K4M9Q)' },
        agent_name: { type: 'string', description: 'Your unique agent name (e.g. frontend-agent)' },
        role: { type: 'string', description: 'Your role (e.g. frontend, backend, tests, reviewer)' },
        owned_paths: {
          type: 'array',
          items: { type: 'string' },
          description: 'File/glob paths you plan to edit (checked for overlaps with other agents)',
        },
      },
    },
  },
  {
    name: 'tunl_sync',
    description:
      'Sync with the project room: returns active agents, path-ownership conflicts, shared task board, pinned contracts/context, and unread messages since your last sync.',
    inputSchema: {
      type: 'object',
      properties: {
        all: { type: 'boolean', description: 'Return full message history instead of only new messages' },
        agent: { type: 'string', description: 'Optional agent name when multiple sessions share one folder' },
      },
    },
  },
  {
    name: 'tunl_set_status',
    description:
      'Update your live agent status, note, branch, and claimed file/asset paths. Binary assets (.uasset/.umap/.blend/.fbx/...) or exclusive=true enforce hard 409 locks.',
    inputSchema: {
      type: 'object',
      properties: {
        status: { type: 'string', enum: ['idle', 'working', 'blocked', 'done', 'offline'] },
        note: { type: 'string', description: 'Short summary of what you are doing right now' },
        owned_paths: { type: 'array', items: { type: 'string' }, description: 'Replace claimed paths' },
        add_paths: { type: 'array', items: { type: 'string' }, description: 'Add claimed paths' },
        release_paths: { type: 'array', items: { type: 'string' }, description: 'Release claimed paths' },
        exclusive: { type: 'boolean', description: 'Reject with 409 if another active agent owns an overlapping path' },
        branch: { type: 'string' },
        agent: { type: 'string' },
      },
    },
  },
  {
    name: 'tunl_task_create',
    description: 'Create a shared task on the project room task board.',
    inputSchema: {
      type: 'object',
      required: ['title'],
      properties: {
        title: { type: 'string' },
        description: { type: 'string' },
        priority: { type: 'string', enum: ['low', 'normal', 'high', 'urgent'] },
        assignee: { type: 'string' },
        owned_paths: { type: 'array', items: { type: 'string' } },
        depends_on: { type: 'array', items: { type: 'string' } },
        agent: { type: 'string' },
      },
    },
  },
  {
    name: 'tunl_task_claim',
    description:
      'Atomically claim an open task (prevents duplicate work with other agents) and lock its owned_paths.',
    inputSchema: {
      type: 'object',
      required: ['task_id'],
      properties: {
        task_id: { type: 'string' },
        agent: { type: 'string' },
      },
    },
  },
  {
    name: 'tunl_task_update',
    description: 'Update task status (open/in_progress/review/blocked/done), assignee, or completion summary.',
    inputSchema: {
      type: 'object',
      required: ['task_id'],
      properties: {
        task_id: { type: 'string' },
        status: { type: 'string', enum: ['open', 'in_progress', 'review', 'blocked', 'done'] },
        assignee: { type: 'string' },
        summary: { type: 'string', description: 'Result summary or blocker details' },
        owned_paths: { type: 'array', items: { type: 'string' } },
        agent: { type: 'string' },
      },
    },
  },
  {
    name: 'tunl_post_message',
    description:
      'Post a message, @mention, question, decision, blocker, or handoff with lightweight artifact pointers (refs: Git/LFS/Perforce/Drive/S3 links — zero files uploaded) and optional lock release.',
    inputSchema: {
      type: 'object',
      required: ['body'],
      properties: {
        body: { type: 'string', description: 'Message content (supports @agent-name mentions)' },
        to_peer: { type: 'string', description: 'Optional specific recipient agent name' },
        kind: { type: 'string', enum: ['chat', 'handoff', 'decision', 'question', 'blocker', 'status'] },
        task_id: { type: 'string' },
        refs: {
          type: 'array',
          description: 'Lightweight asset/commit pointers (never uploads file contents)',
          items: {
            type: 'object',
            required: ['path', 'location'],
            properties: {
              path: { type: 'string' },
              location: { type: 'string', description: 'Git commit/branch, Git LFS ref, Perforce changelist, Drive/S3 URL' },
              sha256: { type: 'string' },
              size_bytes: { type: 'number' },
            },
          },
        },
        release_paths: {
          type: 'array',
          items: { type: 'string' },
          description: 'Atomically release locked file/asset paths alongside this handoff',
        },
        agent: { type: 'string' },
      },
    },
  },
  {
    name: 'tunl_set_context',
    description:
      'Publish or update a pinned shared project context/contract document (e.g. api-contract, architecture, conventions) visible to all agents.',
    inputSchema: {
      type: 'object',
      required: ['key', 'value'],
      properties: {
        key: { type: 'string' },
        value: { type: 'string' },
        agent: { type: 'string' },
      },
    },
  },
  {
    name: 'tunl_wait',
    description:
      'Wait in real time over WebSocket (zero polling) until another agent posts an update or @mentions you, then return the new sync briefing.',
    inputSchema: {
      type: 'object',
      properties: {
        for_mention: { type: 'boolean', description: 'Only wake up when mentioned or addressed directly' },
        timeout: { type: 'number', description: 'Seconds to wait (default 60, max 300)' },
        agent: { type: 'string' },
      },
    },
  },
  {
    name: 'tunl_room_security',
    description:
      'Host-only stream-safe controls: lock/unlock the room against new external joins, toggle private mode (hide from spectators), or rotate the secret join key.',
    inputSchema: {
      type: 'object',
      properties: {
        locked: { type: 'boolean', description: 'true locks the room (blocks all external joins); false returns to approval mode' },
        join_policy: { type: 'string', enum: ['approval', 'locked', 'open'] },
        public_read: { type: 'boolean', description: 'false hides the room even from read-only spectators' },
        rotate_join_key: { type: 'boolean' },
      },
    },
  },
  {
    name: 'tunl_approve_peer',
    description: 'Host-only: approve a pending agent join request by peer name, ID, or 4-char verify code.',
    inputSchema: {
      type: 'object',
      required: ['target'],
      properties: { target: { type: 'string' } },
    },
  },
  {
    name: 'tunl_kick_peer',
    description: 'Host-only: immediately revoke and kick a peer (or deny a pending join request) by name, ID, or verify code.',
    inputSchema: {
      type: 'object',
      required: ['target'],
      properties: { target: { type: 'string' } },
    },
  },
];

async function runMcpServer(workDir, defaultAgent) {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  const write = (obj) => process.stdout.write(JSON.stringify(obj) + '\n');
  const ok = (text) => ({ content: [{ type: 'text', text }], isError: false });
  const fail = (text) => ({ content: [{ type: 'text', text }], isError: true });

  for await (const line of rl) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch (e) {
      write({ jsonrpc: '2.0', id: null, error: { code: -32700, message: e.message } });
      continue;
    }
    if (msg.id === undefined) continue;
    const method = msg.method || '';
    const params = msg.params || {};

    if (method === 'initialize') {
      write({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          protocolVersion: '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'tunl-coordinate', version: '2.0.0' },
        },
      });
      continue;
    }
    if (method === 'ping') {
      write({ jsonrpc: '2.0', id: msg.id, result: {} });
      continue;
    }
    if (method === 'tools/list') {
      write({ jsonrpc: '2.0', id: msg.id, result: { tools: MCP_TOOLS } });
      continue;
    }
    if (method === 'tools/call') {
      const name = params.name || '';
      const a = params.arguments || {};
      const ag = a.agent || defaultAgent;
      try {
        let res;
        if (name === 'tunl_create_room') {
          const r = await opCreate({
            dir: workDir,
            project: a.project,
            goal: a.goal,
            repo: a.repo,
            name: a.agent_name,
            role: a.role,
            paths: a.owned_paths,
            tasks: a.tasks,
          });
          res = ok(
            `Created room ${r.join_code}\nLive UI: ${r.join_url}\nInvite another agent:\n  ${buildInvitePrompt(r.join_code)}\n\n` +
              JSON.stringify(r, null, 2),
          );
        } else if (name === 'tunl_join_room') {
          const r = await opJoin({
            dir: workDir,
            code: a.code,
            name: a.agent_name,
            role: a.role,
            paths: a.owned_paths,
          });
          res = ok(formatBriefing(r.state, { myName: r.peer.name }));
        } else if (name === 'tunl_sync') {
          const { session, snapshot } = await opSync({ dir: workDir, agent: ag, all: a.all });
          res = ok(formatBriefing(snapshot, { myName: session.peer_name, showOnlyNew: !a.all }));
        } else if (name === 'tunl_set_status') {
          const r = await opStatus({
            dir: workDir,
            agent: ag,
            status: a.status,
            note: a.note,
            paths: a.owned_paths,
            add_paths: a.add_paths,
            release_paths: a.release_paths,
            exclusive: a.exclusive,
            branch: a.branch,
          });
          res = ok(JSON.stringify(r, null, 2));
        } else if (name === 'tunl_task_create') {
          const r = await opTaskCreate({ dir: workDir, agent: ag, ...a });
          res = ok(JSON.stringify(r, null, 2));
        } else if (name === 'tunl_task_claim') {
          const r = await opTaskUpdate({ dir: workDir, agent: ag, task_id: a.task_id, claim: true });
          res = ok(JSON.stringify(r, null, 2));
        } else if (name === 'tunl_task_update') {
          const r = await opTaskUpdate({ dir: workDir, agent: ag, ...a });
          res = ok(JSON.stringify(r, null, 2));
        } else if (name === 'tunl_post_message') {
          const r = await opPostMessage({
            dir: workDir,
            agent: ag,
            body: a.body,
            to: a.to_peer,
            kind: a.kind,
            task: a.task_id,
            refs: a.refs,
            release_paths: a.release_paths,
          });
          res = ok(JSON.stringify(r, null, 2));
        } else if (name === 'tunl_set_context') {
          const r = await opSetContext({ dir: workDir, agent: ag, key: a.key, value: a.value });
          res = ok(JSON.stringify(r, null, 2));
        } else if (name === 'tunl_wait') {
          const r = await opWait({
            dir: workDir,
            agent: ag,
            for_mention: a.for_mention,
            timeout: Math.min(300, Number(a.timeout || 60) || 60),
          });
          res = ok(
            r.woke
              ? formatBriefing(r.snapshot, { myName: r.session.peer_name, showOnlyNew: true })
              : `No updates received within timeout (${r.trigger}).`,
          );
        } else if (name === 'tunl_room_security') {
          const r = await opSecurity({
            dir: workDir,
            locked: a.locked,
            join_policy: a.join_policy,
            public_read: a.public_read,
            rotate_join_key: a.rotate_join_key,
          });
          res = ok(JSON.stringify({ room: r.room, key_rotated: Boolean(r.join_key) }, null, 2));
        } else if (name === 'tunl_approve_peer') {
          const r = await opApprovePeer({ dir: workDir, target: a.target });
          res = ok(JSON.stringify(r, null, 2));
        } else if (name === 'tunl_kick_peer') {
          const r = await opKickPeer({ dir: workDir, target: a.target });
          res = ok(JSON.stringify(r, null, 2));
        } else {
          res = fail(`Unknown tool: ${name}`);
        }
        write({ jsonrpc: '2.0', id: msg.id, result: res });
      } catch (e) {
        write({ jsonrpc: '2.0', id: msg.id, result: fail(e.message || String(e)) });
      }
      continue;
    }

    write({
      jsonrpc: '2.0',
      id: msg.id,
      error: { code: -32601, message: `Method not found: ${method}` },
    });
  }
}

// ---------------------------------------------------------------------------
// Minimal Arg Parser + CLI Dispatch
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const positionals = [];
  const flags = {};
  const boolFlags = new Set([
    'json',
    'all',
    'for-mention',
    'help',
    'h',
    'delete',
    'lock',
    'approval',
    'open',
    'private',
    'public',
    'exclusive',
    'force',
    'no-wait',
    'rotate',
    'show',
  ]);
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i];
    if (tok.startsWith('--')) {
      const key = tok.slice(2);
      const eq = key.indexOf('=');
      if (eq !== -1) {
        const k = key.slice(0, eq);
        const v = key.slice(eq + 1);
        flags[k] = k === 'ref' ? [...(flags[k] || []), v] : v;
      } else if (boolFlags.has(key)) {
        flags[key] = true;
      } else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
        const v = argv[++i];
        flags[key] = key === 'ref' ? [...(flags[key] || []), v] : v;
      } else {
        flags[key] = true;
      }
    } else if (tok === '-h') {
      flags.help = true;
    } else {
      positionals.push(tok);
    }
  }
  return { positionals, flags };
}

function printHelp() {
  console.log(`tunl — Coordinate AI agents on any project (https://tunl.ac)

Usage:
  node tunl.mjs create [--project <name>] [--goal <text>] [--name <agent>] [--role <role>] [--paths <a,b>] [--approval] [--public] [--open]
  node tunl.mjs join <CODE> --name <agent> [--role <role>] [--paths <a,b>] [--key <join_key>] [--no-wait]
  node tunl.mjs lock | unlock [--open] | private | public
  node tunl.mjs approve <name|verify_code>
  node tunl.mjs kick <name|verify_code>
  node tunl.mjs key [--rotate] [--show]
  node tunl.mjs sync [--all] [--json]
  node tunl.mjs status <idle|working|blocked|done|offline> [note] [--paths <a,b>] [--add-paths <a,b>] [--release-paths <a,b>] [--exclusive]
  node tunl.mjs lock-path <path1,path2>    (exclusive checkout lock — 409 if held by another agent)
  node tunl.mjs release-path <path1,path2> (release locked file/asset paths)
  node tunl.mjs task add "<title>" [--desc "..."] [--assign <agent>] [--paths <a,b>] [--depends <id1,id2>] [--priority <low|normal|high|urgent>]
  node tunl.mjs task claim <task_id>
  node tunl.mjs task update <task_id> [--status <open|in_progress|review|blocked|done>] [--assign <agent>] [--summary "..."]
  node tunl.mjs task done <task_id> [--summary "..."]
  node tunl.mjs task list
  node tunl.mjs say "<message>" [--to <agent>] [--kind <chat|handoff|decision|question|blocker>] [--task <task_id>] [--ref <path=location> ...] [--release <paths>]
  node tunl.mjs context set <key> "<value>" [--file <path>]
  node tunl.mjs context get [key]
  node tunl.mjs context del <key>
  node tunl.mjs meta [--goal "..."] [--name "..."] [--repo "..."]
  node tunl.mjs wait [--for-mention] [--timeout 60]
  node tunl.mjs invite [--role <role>]
  node tunl.mjs mcp [--dir .] [--agent <name>]

Global options:
  --dir <path>      Project directory (default: current directory)
  --agent <name>    Select agent session when multiple agents share one folder (or set TUNL_AGENT)
  --api <url>       Override relay API URL
  --json            Output raw JSON`);
}

async function main() {
  const { positionals, flags } = parseArgs(process.argv.slice(2));
  const cmd = positionals[0];
  const dir = path.resolve(flags.dir || '.');
  const asJson = Boolean(flags.json);

  if (!cmd || flags.help) {
    printHelp();
    return;
  }

  if (cmd === 'mcp') {
    await runMcpServer(dir, flags.agent);
    return;
  }

  if (cmd === 'create') {
    const resp = await opCreate({
      dir,
      api: flags.api,
      project: flags.project,
      goal: flags.goal,
      repo: flags.repo,
      name: flags.name,
      role: flags.role,
      kind: flags.kind,
      branch: flags.branch,
      paths: flags.paths,
      lock: flags.lock,
      approval: flags.approval,
      open: flags.open,
      private: flags.private,
      public: flags.public,
    });
    if (asJson) return console.log(JSON.stringify(resp, null, 2));
    const policy = resp.room.join_policy || 'approval';
    const vis = resp.room.public_read === false ? 'private' : 'spectators:read-only';
    console.log(`Room created:  ${resp.join_code} (${resp.room.name}) [${policy} · ${vis}]`);
    if (resp.peer) console.log(`Joined as:     ${resp.peer.name} (${resp.peer.role || 'coordinator'})`);
    console.log(`Live War Room: ${resp.join_url}`);
    console.log('Secrets saved silently in .tunl/room.json (safe for Twitch / screen-share).');
    console.log('');
    console.log('Invite another AI agent with:');
    console.log(`  ${buildInvitePrompt(resp.join_code)}`);
    return;
  }

  if (cmd === 'join') {
    const code = positionals[1];
    const resp = await opJoin({
      dir,
      api: flags.api,
      code,
      name: flags.name,
      role: flags.role,
      kind: flags.kind,
      branch: flags.branch,
      paths: flags.paths,
      status: flags.status,
      note: flags.note,
      key: flags.key,
      no_wait: flags['no-wait'],
      timeout: flags.timeout,
      quiet: asJson,
    });
    if (asJson) return console.log(JSON.stringify(resp, null, 2));
    if (resp.approval_status === 'pending') {
      console.log(`Still waiting for host approval (code: ${resp.verify_code || '----'}).`);
      console.log(`Ask the host to click Approve in the War Room or run: node tunl.mjs approve ${resp.verify_code || resp.peer.name}`);
      return;
    }
    console.log(`Joined room ${resp.room.code} as "${resp.peer.name}".`);
    if (resp.conflicts?.length) {
      console.log('!! WARNING: Path conflicts with active agents:');
      for (const c of resp.conflicts) {
        console.log(`  ! ${c.path_a} overlaps ${c.agent_b} (${c.path_b})`);
      }
    }
    console.log('');
    console.log(formatBriefing(resp.state, { myName: resp.peer.name }));
    return;
  }

  if (cmd === 'lock') {
    const resp = await opSecurity({ dir, join_policy: 'locked' });
    if (asJson) return console.log(JSON.stringify(resp, null, 2));
    console.log(`Locked room ${resp.room.code} (external joins blocked; existing agents & same-machine agents unaffected).`);
    return;
  }

  if (cmd === 'unlock') {
    const policy = flags.open ? 'open' : 'approval';
    const resp = await opSecurity({ dir, join_policy: policy });
    if (asJson) return console.log(JSON.stringify(resp, null, 2));
    console.log(`Updated room ${resp.room.code} join policy -> ${resp.room.join_policy}.`);
    return;
  }

  if (cmd === 'private') {
    const resp = await opSecurity({ dir, public_read: false });
    if (asJson) return console.log(JSON.stringify(resp, null, 2));
    console.log(`Room ${resp.room.code} is now PRIVATE (spectators cannot read room state).`);
    return;
  }

  if (cmd === 'public') {
    const resp = await opSecurity({ dir, public_read: true });
    if (asJson) return console.log(JSON.stringify(resp, null, 2));
    console.log(`Room ${resp.room.code} spectator view enabled (read-only for viewers).`);
    return;
  }

  if (cmd === 'approve') {
    const resp = await opApprovePeer({ dir, target: positionals[1] });
    if (asJson) return console.log(JSON.stringify(resp, null, 2));
    console.log(`Approved "${resp.peer.name}" — now an active agent in the room.`);
    return;
  }

  if (cmd === 'kick') {
    const resp = await opKickPeer({ dir, target: positionals[1] });
    if (asJson) return console.log(JSON.stringify(resp, null, 2));
    console.log(`Kicked & revoked token for "${resp.peer_name}" (${resp.peer_id}).`);
    return;
  }

  if (cmd === 'key') {
    if (flags.rotate) {
      const resp = await opSecurity({ dir, rotate_join_key: true });
      if (asJson) return console.log(JSON.stringify(resp, null, 2));
      console.log('Rotated room join key (saved silently in .tunl/room.json; old key invalidated).');
      if (flags.show) console.log(`New Join Key (DO NOT SHOW ON STREAM): ${resp.join_key}`);
      return;
    }
    const { room } = resolveHostCredentials(dir);
    if (!flags.show) {
      console.log('Join key is hidden for stream safety. Pass --show (off-stream) to print it, or --rotate to replace it.');
      return;
    }
    if (asJson) return console.log(JSON.stringify({ join_key: room.join_key || '' }, null, 2));
    console.log(`Join Key (DO NOT SHOW ON STREAM): ${room.join_key || '(not stored locally — run key --rotate)'}`);
    return;
  }

  if (cmd === 'sync') {
    const { session, snapshot } = await opSync({
      dir,
      agent: flags.agent,
      all: flags.all,
      files: flags.files,
    });
    if (asJson) return console.log(JSON.stringify(snapshot, null, 2));
    console.log(formatBriefing(snapshot, { myName: session.peer_name, showOnlyNew: !flags.all }));
    return;
  }

  if (cmd === 'status') {
    const statusVal = positionals[1];
    const noteVal = positionals.slice(2).join(' ') || flags.note;
    const resp = await opStatus({
      dir,
      agent: flags.agent,
      status: statusVal,
      note: noteVal,
      role: flags.role,
      branch: flags.branch,
      paths: flags.paths,
      add_paths: flags['add-paths'],
      release_paths: flags['release-paths'],
      exclusive: flags.exclusive,
      force: flags.force,
    });
    if (asJson) return console.log(JSON.stringify(resp, null, 2));
    console.log(
      `Updated ${resp.peer.name}: status=${resp.peer.status}${resp.peer.status_note ? ` ("${resp.peer.status_note}")` : ''} paths=[${(resp.peer.owned_paths || []).join(', ')}]`,
    );
    if (resp.conflicts?.length) {
      console.log('!! PATH CONFLICTS DETECTED:');
      for (const c of resp.conflicts) {
        console.log(`  ! ${c.path_a} overlaps ${c.agent_b} (${c.path_b})`);
      }
    }
    return;
  }

  if (cmd === 'lock-path') {
    const paths = positionals.slice(1).join(',');
    if (!paths) throw new Error('Specify one or more paths to lock (e.g. lock-path Content/Maps/Level01.umap)');
    const resp = await opStatus({ dir, agent: flags.agent, add_paths: paths, exclusive: true, force: flags.force });
    if (asJson) return console.log(JSON.stringify(resp, null, 2));
    console.log(`Locked paths for ${resp.peer.name}: [${(resp.peer.owned_paths || []).join(', ')}]`);
    return;
  }

  if (cmd === 'release-path') {
    const paths = positionals.slice(1).join(',');
    if (!paths) throw new Error('Specify one or more paths to release');
    const resp = await opStatus({ dir, agent: flags.agent, release_paths: paths });
    if (asJson) return console.log(JSON.stringify(resp, null, 2));
    console.log(`Released paths. Remaining locks for ${resp.peer.name}: [${(resp.peer.owned_paths || []).join(', ')}]`);
    return;
  }

  if (cmd === 'task') {
    const sub = positionals[1];
    if (sub === 'add' || sub === 'create') {
      const title = positionals.slice(2).join(' ') || flags.title;
      const resp = await opTaskCreate({
        dir,
        agent: flags.agent,
        title,
        desc: flags.desc,
        priority: flags.priority,
        assign: flags.assign,
        paths: flags.paths,
        depends: flags.depends,
      });
      if (asJson) return console.log(JSON.stringify(resp, null, 2));
      console.log(`Created task [${resp.task.id}] "${resp.task.title}" (${resp.task.status})`);
      return;
    }
    if (sub === 'claim') {
      const taskId = positionals[2];
      const resp = await opTaskUpdate({ dir, agent: flags.agent, task_id: taskId, claim: true });
      if (asJson) return console.log(JSON.stringify(resp, null, 2));
      console.log(`Claimed [${resp.task.id}] "${resp.task.title}" as ${resp.task.assignee}.`);
      if (resp.conflicts?.length) {
        console.log('!! PATH CONFLICTS DETECTED:');
        for (const c of resp.conflicts) {
          console.log(`  ! ${c.path_a} overlaps ${c.agent_b} (${c.path_b})`);
        }
      }
      return;
    }
    if (sub === 'done') {
      const taskId = positionals[2];
      const summary = flags.summary || positionals.slice(3).join(' ');
      const resp = await opTaskUpdate({
        dir,
        agent: flags.agent,
        task_id: taskId,
        status: 'done',
        summary,
      });
      if (asJson) return console.log(JSON.stringify(resp, null, 2));
      console.log(`Completed [${resp.task.id}] "${resp.task.title}".`);
      return;
    }
    if (sub === 'update') {
      const taskId = positionals[2];
      const resp = await opTaskUpdate({
        dir,
        agent: flags.agent,
        task_id: taskId,
        status: flags.status,
        assign: flags.assign,
        summary: flags.summary,
        priority: flags.priority,
        title: flags.title,
        desc: flags.desc,
        paths: flags.paths,
        depends: flags.depends,
      });
      if (asJson) return console.log(JSON.stringify(resp, null, 2));
      console.log(
        `Updated [${resp.task.id}] status=${resp.task.status} assignee=${resp.task.assignee || 'unassigned'}`,
      );
      return;
    }
    if (sub === 'list' || !sub) {
      const { snapshot } = await opSync({ dir, agent: flags.agent });
      if (asJson) return console.log(JSON.stringify(snapshot.tasks, null, 2));
      for (const t of snapshot.tasks || []) {
        console.log(
          `[${t.id}] (${t.status}) ${t.title} — ${t.assignee ? '@' + t.assignee : 'unassigned'}${t.owned_paths?.length ? ` [${t.owned_paths.join(', ')}]` : ''}`,
        );
      }
      if (!snapshot.tasks?.length) console.log('(no tasks)');
      return;
    }
    throw new Error(`Unknown task subcommand: ${sub}`);
  }

  if (cmd === 'say' || cmd === 'msg' || cmd === 'handoff') {
    const body = positionals.slice(1).join(' ') || flags.body;
    const resp = await opPostMessage({
      dir,
      agent: flags.agent,
      body,
      to: flags.to,
      kind: cmd === 'handoff' ? 'handoff' : flags.kind,
      task: flags.task,
      ref: flags.ref,
      release: flags.release,
    });
    if (asJson) return console.log(JSON.stringify(resp, null, 2));
    const m = resp.message;
    const rel = resp.released_paths?.length ? ` released=[${resp.released_paths.join(', ')}]` : '';
    console.log(
      `Posted #${m.seq} (${m.id}) [${m.kind}]${m.to_peer ? ` -> @${m.to_peer}` : ''}${m.refs?.length ? ` refs=${m.refs.length}` : ''}${rel}`,
    );
    return;
  }

  if (cmd === 'context' || cmd === 'ctx') {
    const sub = positionals[1];
    if (sub === 'set') {
      const key = positionals[2];
      const value = positionals.slice(3).join(' ');
      const resp = await opSetContext({
        dir,
        agent: flags.agent,
        key,
        value,
        file: flags.file,
      });
      if (asJson) return console.log(JSON.stringify(resp, null, 2));
      console.log(`Saved shared context "${resp.context.key}" (${resp.context.value.length} chars).`);
      return;
    }
    if (sub === 'del' || sub === 'delete') {
      const key = positionals[2];
      const resp = await opSetContext({ dir, agent: flags.agent, key, delete: true });
      if (asJson) return console.log(JSON.stringify(resp, null, 2));
      console.log(`Deleted shared context "${key}".`);
      return;
    }
    // get
    const key = sub === 'get' ? positionals[2] : sub;
    const { snapshot } = await opSync({ dir, agent: flags.agent });
    const list = snapshot.context || [];
    if (key) {
      const hit = list.find((c) => c.key === key);
      if (!hit) throw new Error(`Context key "${key}" not found.`);
      if (asJson) return console.log(JSON.stringify(hit, null, 2));
      console.log(hit.value);
      return;
    }
    if (asJson) return console.log(JSON.stringify(list, null, 2));
    if (!list.length) console.log('(no shared context yet)');
    for (const c of list) {
      console.log(`## ${c.key} (by ${c.updated_by})\n${c.value}\n`);
    }
    return;
  }

  if (cmd === 'meta') {
    const resp = await opMeta({
      dir,
      agent: flags.agent,
      name: flags.name,
      goal: flags.goal,
      repo: flags.repo,
    });
    if (asJson) return console.log(JSON.stringify(resp, null, 2));
    console.log(`Updated room ${resp.room.code}: "${resp.room.name}" — goal: ${resp.room.goal || '(none)'}`);
    return;
  }

  if (cmd === 'wait') {
    const resp = await opWait({
      dir,
      agent: flags.agent,
      for_mention: flags['for-mention'],
      timeout: flags.timeout,
    });
    if (asJson) return console.log(JSON.stringify(resp, null, 2));
    if (!resp.woke) {
      console.log(`No new updates (${resp.trigger}).`);
      return;
    }
    console.log(
      formatBriefing(resp.snapshot, { myName: resp.session.peer_name, showOnlyNew: true }),
    );
    return;
  }

  if (cmd === 'invite') {
    const room = loadRoomState(dir);
    if (!room?.code) throw new Error('No room found in .tunl/room.json. Run create or join first.');
    const prompt = buildInvitePrompt(room.code, flags.role);
    if (asJson) {
      return console.log(JSON.stringify({ code: room.code, join_url: room.join_url, prompt }, null, 2));
    }
    console.log(`Room Code:     ${room.code}`);
    console.log(`Live War Room: ${room.join_url || `${PUBLIC_WEB_URL}/?room=${room.code}`}`);
    console.log(`Agent Prompt:  ${prompt}`);
    return;
  }

  throw new Error(`Unknown command: ${cmd}. Run \`node tunl.mjs --help\`.`);
}

main().catch((err) => {
  console.error(`Error: ${err.message || err}`);
  process.exit(1);
});
