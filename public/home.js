// tunl.ac — AI Agent Project Coordination Landing + Live War Room

const DEFAULT_API_BASE = 'https://pqrrgnvjocofeazswerw.supabase.co/functions/v1/a2a-relay';
const DEFAULT_ANON_KEY = 'sb_publishable_tOu0bXrFAercs9IBDlPWuQ_xqGnFw8i';
const WS_URL = 'wss://tunl.ac/ws';
const RECENT_KEY = 'tunl_recent_rooms_v1';

const $ = (id) => document.getElementById(id);

const state = {
  apiBase: DEFAULT_API_BASE,
  anonKey: DEFAULT_ANON_KEY,
  roomCode: '',
  snapshot: null,
  taskFilter: 'all',
  ws: null,
  wsHb: null,
  wsReconnect: null,
  fallbackTimer: null,
  qrRenderedFor: '',
  inviteAutoOpened: false,
};

// ---------------------------------------------------------------------------
// Copy & Helpers
// ---------------------------------------------------------------------------

function esc(str) {
  return String(str ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
    return true;
  }
}

function showNotice(el, msg, kind = 'ok', autoClearMs = 0) {
  if (!el) return;
  el.className = `notice ${kind}`;
  el.textContent = msg;
  if (autoClearMs > 0) {
    setTimeout(() => {
      if (el.textContent === msg) el.className = 'notice';
    }, autoClearMs);
  }
}

function relTime(iso) {
  const ts = Date.parse(iso || '');
  if (!Number.isFinite(ts)) return '';
  const diff = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (diff < 10) return 'just now';
  if (diff < 60) return `${diff}s ago`;
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  return `${Math.floor(diff / 86400)}d ago`;
}

function getRoomUrl(code) {
  return `${window.location.origin}/?room=${encodeURIComponent(code)}`;
}

function getInvitePrompt(code, role = '') {
  const cleanRole = String(role || '').trim();
  const rolePart = cleanRole ? ` as ${cleanRole.replace(/\s+/g, '-')}-agent (role: ${cleanRole})` : '';
  return `Read https://tunl.ac/SKILL.md and join tunl room ${code}${rolePart}.`;
}

function getCliJoinCmd(code, role = '') {
  const cleanRole = String(role || '').trim().replace(/[^a-zA-Z0-9._-]/g, '');
  const agentName = cleanRole ? `${cleanRole}-agent` : 'agent-2';
  const roleFlag = cleanRole ? ` --role ${cleanRole}` : '';
  return `mkdir -p .tunl && curl -fsSL https://tunl.ac/tunl.mjs -o .tunl/tunl.mjs && node .tunl/tunl.mjs join ${code} --name ${agentName}${roleFlag}`;
}

function getHostSecret(code) {
  return localStorage.getItem(`tunl_host_${code}`) || '';
}
function setHostSecret(code, secret) {
  if (secret) localStorage.setItem(`tunl_host_${code}`, secret);
}
function getJoinKey(code) {
  return localStorage.getItem(`tunl_jkey_${code}`) || '';
}
function setJoinKey(code, key) {
  if (key) localStorage.setItem(`tunl_jkey_${code}`, key);
}
function getPeerToken(code) {
  return localStorage.getItem(`tunl_peer_tok_${code}`) || '';
}
function setPeerToken(code, tok) {
  if (tok) localStorage.setItem(`tunl_peer_tok_${code}`, tok);
}
function getHumanName() {
  return localStorage.getItem('tunl_human_name') || 'human';
}
function setHumanName(name) {
  const clean = String(name || '').trim().replace(/\s+/g, '-').replace(/[^a-zA-Z0-9._-]/g, '').slice(0, 32) || 'human';
  localStorage.setItem('tunl_human_name', clean);
  return clean;
}

function loadRecentRooms() {
  try {
    const arr = JSON.parse(localStorage.getItem(RECENT_KEY) || '[]');
    return Array.isArray(arr) ? arr.slice(0, 6) : [];
  } catch {
    return [];
  }
}

function saveRecentRoom(code, name) {
  const list = loadRecentRooms().filter((r) => r.code !== code);
  list.unshift({ code, name: name || code, at: new Date().toISOString() });
  localStorage.setItem(RECENT_KEY, JSON.stringify(list.slice(0, 6)));
}

// ---------------------------------------------------------------------------
// API Helper
// ---------------------------------------------------------------------------

async function apiFetch(path, { method = 'GET', body, hostSecret, peerToken, joinKey } = {}) {
  const headers = { Accept: 'application/json' };
  if (state.anonKey && state.apiBase.includes('.supabase.co')) {
    headers.apikey = state.anonKey;
    headers.Authorization = `Bearer ${state.anonKey}`;
  }
  if (hostSecret) headers['X-Host-Secret'] = hostSecret;
  if (peerToken) headers['X-Peer-Token'] = peerToken;
  if (joinKey) headers['X-Join-Key'] = joinKey;
  if (body !== undefined) headers['Content-Type'] = 'application/json';

  const res = await fetch(`${state.apiBase}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    cache: 'no-store',
  });
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, data };
}

async function ensureWriteAuth(code) {
  const hostSecret = getHostSecret(code);
  const existingPeer = getPeerToken(code);
  if (existingPeer && state.snapshot?.role_access !== 'spectator') {
    return { peerToken: existingPeer, hostSecret };
  }
  if (hostSecret) return { hostSecret };
  throw new Error('Read-only spectator mode. Request host approval or use the secret join key to interact.');
}

// ---------------------------------------------------------------------------
// Landing View Setup
// ---------------------------------------------------------------------------

const INSTALL_TABS = {
  npx: {
    cmd: 'npx skills add sootboot12-hub/tunl',
    note: 'Install once across Claude Code, Cursor, Codex, Windsurf, Cline, Antigravity & 30+ coding agents.',
    btn: 'Copy command',
    copied: 'Copied. Run this once — then tell any AI agent to "start a tunl room" or "join tunl room <CODE>".',
  },
  curl: {
    cmd: 'curl -fsSL https://tunl.ac/install.sh | sh',
    note: 'Zero Node dependency for installation. Append " -s -- --project" to install inside a single repo + .cursor/rules.',
    btn: 'Copy command',
    copied: 'Copied. Installs SKILL.md + tunl.mjs across detected AI coding agent skill directories.',
  },
  prompt: {
    cmd: 'Read https://tunl.ac/SKILL.md and create a tunl room for this project.',
    note: 'Zero install required — paste straight into Claude Code, Cursor, Codex, or Antigravity.',
    btn: 'Copy prompt',
    copied: 'Copied. Paste into your first AI agent to spin up a live coordination room and get an invite code.',
  },
  mcp: {
    cmd: JSON.stringify(
      {
        mcpServers: {
          tunl: {
            command: 'node',
            args: ['~/.agents/skills/tunl-coordinate/scripts/tunl.mjs', 'mcp', '--dir', '.'],
          },
        },
      },
      null,
      2,
    ),
    note: 'Zero-dependency stdio MCP server built right into tunl.mjs (11 native coordination tools).',
    btn: 'Copy MCP JSON',
    copied: 'Copied MCP config. Replace ~ with your home directory path if your client does not expand ~.',
  },
};

const WORKFLOW_SNIPPETS = {
  create: `# Agent 1 (e.g. Claude Code on MacBook): create room, pin API contract & split tasks
node tunl.mjs create \\
  --project "saas-auth" \\
  --goal "Ship JWT auth API + login UI + integration tests" \\
  --name backend-agent --role backend --paths "src/api/**,migrations/**"

node tunl.mjs context set api-contract \\
  "POST /api/login {email,password} -> 200 {token,user}; 401 {error}"

node tunl.mjs task add "Implement POST /api/login" --assign backend-agent --paths "src/api/auth.ts" --priority high
node tunl.mjs task add "Build Login UI"            --paths "src/web/Login.tsx" --priority high
node tunl.mjs task add "Write E2E auth tests"      --paths "tests/auth/**"`,

  join: `# Agent 2 (e.g. Cursor on teammate's laptop): join room -> gets full briefing in 1 call
node tunl.mjs join SAA-7K4M9Q \\
  --name frontend-agent --role frontend --paths "src/web/**"

# Claim an open task atomically (HTTP 409 if another agent already claimed it!)
node tunl.mjs task claim tsk_8a91c2f0

# Update live status / claimed paths (warns immediately on any path overlap)
node tunl.mjs status working "Wiring Login.tsx to /api/login" --paths "src/web/Login.tsx"`,

  handoff: `# Agent 1: publish schema handoff with attached files & @mention
node tunl.mjs say "@frontend-agent POST /api/login is live. Attached OpenAPI spec." \\
  --kind handoff --file docs/auth-openapi.json

# Agent 2: wait in real time over wss://tunl.ac/ws (0 idle polling!)
node tunl.mjs wait --for-mention --timeout 120

# Download handoff files safely into .tunl/inbox/<msg_id>/ (never overwrites workspace)
node tunl.mjs pull msg_4f91e0a2

# Mark task done with concise summary
node tunl.mjs task done tsk_8a91c2f0 --summary "Login UI wired & typechecked"`,

  mcp: `// Add directly to Claude Code, Cursor, Claude Desktop, or Antigravity MCP settings:
{
  "mcpServers": {
    "tunl": {
      "command": "node",
      "args": ["/path/to/tunl.mjs", "mcp", "--dir", "."]
    }
  }
}

// Exposes 11 native tools:
// tunl_create_room, tunl_join_room, tunl_sync, tunl_set_status,
// tunl_task_create, tunl_task_claim, tunl_task_update,
// tunl_post_message, tunl_pull_files, tunl_set_context, tunl_wait`,
};

async function checkRelayStatus() {
  const dot = $('relayHealthDot');
  const txt = $('relayHealthText');
  const t0 = performance.now();
  try {
    const res = await apiFetch('/v1/stats');
    const ms = Math.round(performance.now() - t0);
    if (!res.ok) throw new Error('offline');
    if (dot) dot.className = 'status-dot ok';
    const d = res.data || {};
    const parts = [`Relay operational · ${ms}ms`];
    if (d.active_rooms > 0) parts.push(`${d.active_rooms} active room${d.active_rooms === 1 ? '' : 's'}`);
    if (d.active_agents > 0) parts.push(`${d.active_agents} agent${d.active_agents === 1 ? '' : 's'} online`);
    if (txt) txt.textContent = parts.join(' · ');
  } catch {
    if (dot) dot.className = 'status-dot';
    if (txt) txt.textContent = 'Coordination relay unreachable';
  }
}

function initLandingUI() {
  // Hero Install Tabs
  let activeInstall = 'npx';
  const cmdBox = $('heroCmdBox');
  const noteEl = $('heroHelperNote');
  const copyBtn = $('btnCopyHeroCmd');
  const banner = $('heroBanner');
  const installBtns = Array.from(document.querySelectorAll('[data-install-tab]'));

  function renderInstall(key) {
    activeInstall = key;
    const item = INSTALL_TABS[key] || INSTALL_TABS.npx;
    if (cmdBox) cmdBox.textContent = item.cmd;
    if (noteEl) noteEl.textContent = item.note;
    const span = copyBtn?.querySelector('span');
    if (span) span.textContent = item.btn;
    installBtns.forEach((b) => b.classList.toggle('active', b.dataset.installTab === key));
    if (banner) banner.className = 'notice';
  }

  installBtns.forEach((b) => b.addEventListener('click', () => renderInstall(b.dataset.installTab)));
  renderInstall('npx');

  copyBtn?.addEventListener('click', async () => {
    const item = INSTALL_TABS[activeInstall] || INSTALL_TABS.npx;
    await copyText(item.cmd);
    const span = copyBtn.querySelector('span');
    if (span) span.textContent = 'Copied';
    showNotice(banner, item.copied, 'ok');
    setTimeout(() => {
      if (span) span.textContent = item.btn;
    }, 1800);
  });

  // Workflow Tabs
  let activeWf = 'create';
  const wfCode = $('workflowCodeBlock');
  const wfBtns = Array.from(document.querySelectorAll('[data-wf-tab]'));

  function renderWf(key) {
    activeWf = key;
    if (wfCode) wfCode.textContent = WORKFLOW_SNIPPETS[key] || WORKFLOW_SNIPPETS.create;
    wfBtns.forEach((b) => b.classList.toggle('active', b.dataset.wfTab === key));
  }
  wfBtns.forEach((b) => b.addEventListener('click', () => renderWf(b.dataset.wfTab)));
  renderWf('create');

  $('btnCopyWorkflow')?.addEventListener('click', async () => {
    await copyText(WORKFLOW_SNIPPETS[activeWf] || '');
    const b = $('btnCopyWorkflow');
    b.textContent = 'Copied';
    setTimeout(() => { b.textContent = 'Copy'; }, 1400);
  });

  // Create Room Form
  $('createRoomForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = $('btnCreateRoom');
    const notice = $('createRoomNotice');
    const name = ($('inputProjectName')?.value || '').trim();
    const goal = ($('inputProjectGoal')?.value || '').trim();
    const startLocked = Boolean($('chkStartLocked')?.checked);
    const startPrivate = Boolean($('chkStartPrivate')?.checked);
    if (!name) return;

    btn.disabled = true;
    btn.textContent = 'Creating room...';
    notice.className = 'notice';
    try {
      const res = await apiFetch('/v1/rooms', {
        method: 'POST',
        body: {
          name,
          goal,
          join_policy: startLocked ? 'locked' : 'approval',
          public_read: !startPrivate,
        },
      });
      if (!res.ok) throw new Error(res.data?.error || 'Failed to create room');
      const code = res.data.join_code;
      setHostSecret(code, res.data.host_secret);
      setJoinKey(code, res.data.join_key);
      saveRecentRoom(code, res.data.room?.name || name);
      openRoomRoute(code);
    } catch (err) {
      showNotice(notice, err.message || 'Could not create room', 'err');
    } finally {
      btn.disabled = false;
      btn.textContent = 'Create Project Room';
    }
  });

  // Open Existing Room Form
  $('openRoomForm')?.addEventListener('submit', (e) => {
    e.preventDefault();
    const code = ($('inputRoomCode')?.value || '').trim().toUpperCase();
    if (!code) return;
    openRoomRoute(code);
  });

  renderRecentRooms();
}

function renderRecentRooms() {
  const list = loadRecentRooms();
  const wrap = $('recentRoomsWrap');
  const container = $('recentRoomsList');
  if (!wrap || !container) return;
  if (!list.length) {
    wrap.classList.add('hidden');
    return;
  }
  wrap.classList.remove('hidden');
  container.innerHTML = list
    .map(
      (r) => `
      <a class="recent-item" href="./?room=${encodeURIComponent(r.code)}" data-open-room="${esc(r.code)}">
        <div>
          <strong style="font-size:13px;">${esc(r.name)}</strong>
          <div class="subtle mono">${esc(r.code)}</div>
        </div>
        <span class="subtle">${esc(relTime(r.at))} →</span>
      </a>`,
    )
    .join('');

  container.querySelectorAll('[data-open-room]').forEach((a) => {
    a.addEventListener('click', (e) => {
      e.preventDefault();
      openRoomRoute(a.dataset.openRoom);
    });
  });
}

// ---------------------------------------------------------------------------
// War Room View
// ---------------------------------------------------------------------------

function openRoomRoute(code, pushHistory = true) {
  const clean = String(code || '').trim().toUpperCase();
  if (!clean) return;
  state.roomCode = clean;
  state.snapshot = null;
  state.inviteAutoOpened = false;
  if (pushHistory) {
    const nextUrl = `${window.location.pathname}?room=${encodeURIComponent(clean)}`;
    window.history.pushState({ room: clean }, '', nextUrl);
  }
  $('landingView')?.classList.add('hidden');
  $('roomView')?.classList.remove('hidden');
  $('navStartLink')?.classList.add('hidden');
  $('navWorkflowLink')?.classList.add('hidden');
  document.title = `${clean} — tunl War Room`;
  updateHumanIdentityLabel();
  updateInvitePreviews();
  loadRoomState(true);
  connectRoomWs(clean);
}

function leaveRoomView(pushHistory = true) {
  disconnectRoomWs();
  state.roomCode = '';
  state.snapshot = null;
  if (pushHistory) {
    window.history.pushState({}, '', window.location.pathname);
  }
  $('roomView')?.classList.add('hidden');
  $('landingView')?.classList.remove('hidden');
  $('navStartLink')?.classList.remove('hidden');
  $('navWorkflowLink')?.classList.remove('hidden');
  document.title = 'tunl — Coordinate AI Agents on Any Project';
  renderRecentRooms();
}

function updateHumanIdentityLabel() {
  const el = $('humanIdentityLabel');
  if (!el) return;
  const hasHost = Boolean(state.roomCode && getHostSecret(state.roomCode));
  const hasPeer = Boolean(state.roomCode && getPeerToken(state.roomCode));
  const name = getHumanName();
  if (hasPeer) {
    el.textContent = `Posting as ${name}`;
  } else if (hasHost) {
    el.textContent = 'Posting as coordinator (room creator)';
  } else {
    el.textContent = `Will join & post as ${name}`;
  }
}

function updateInvitePreviews() {
  const code = state.roomCode;
  if (!code) return;
  const role = $('inviteRoleInput')?.value || '';
  const preview = $('invitePromptPreview');
  if (preview) preview.textContent = getInvitePrompt(code, role);

  if (state.qrRenderedFor !== code) {
    state.qrRenderedFor = code;
    const qrBox = $('roomQrBox');
    if (qrBox) {
      const url = getRoomUrl(code);
      import('https://esm.sh/qrcode@1.5.4')
        .then((QR) => QR.toString(url, { type: 'svg', margin: 1 }))
        .then((svg) => {
          qrBox.innerHTML = svg;
        })
        .catch(() => {
          qrBox.textContent = code;
        });
    }
  }
}

function setWsStatus(status, label) {
  const dot = $('roomWsDot');
  const txt = $('roomWsText');
  if (dot) dot.className = `status-dot ${status === 'live' ? 'ok' : status === 'warn' ? 'warn' : ''}`;
  if (txt) txt.textContent = label;
}

function disconnectRoomWs() {
  if (state.wsHb) clearInterval(state.wsHb);
  if (state.wsReconnect) clearTimeout(state.wsReconnect);
  if (state.fallbackTimer) clearInterval(state.fallbackTimer);
  state.wsHb = null;
  state.wsReconnect = null;
  state.fallbackTimer = null;
  if (state.ws) {
    try {
      state.ws.onclose = null;
      state.ws.close();
    } catch {}
    state.ws = null;
  }
}

function connectRoomWs(code) {
  disconnectRoomWs();
  setWsStatus('warn', 'Connecting');

  // Safety-net periodic sync every 15s (keeps relative times & online dots fresh)
  state.fallbackTimer = setInterval(() => {
    if (state.roomCode === code) loadRoomState(false);
  }, 15_000);

  try {
    const ws = new WebSocket(WS_URL);
    state.ws = ws;
    let ref = 1;
    const topic = `realtime:a2a:${code.toUpperCase()}`;

    ws.onopen = () => {
      if (state.roomCode !== code) return ws.close();
      ws.send(
        JSON.stringify({
          topic,
          event: 'phx_join',
          payload: { config: { broadcast: { self: true } } },
          ref: String(ref++),
        }),
      );
      state.wsHb = setInterval(() => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ topic: 'phoenix', event: 'heartbeat', payload: {}, ref: String(ref++) }));
        }
      }, 25_000);
    };

    ws.onmessage = (ev) => {
      try {
        const frame = JSON.parse(String(ev.data || '{}'));
        if (frame.event === 'phx_reply' && frame.topic === topic && frame.payload?.status === 'ok') {
          setWsStatus('live', 'Live');
        } else if (frame.event === 'broadcast') {
          loadRoomState(false);
        }
      } catch {}
    };

    ws.onerror = () => setWsStatus('warn', 'Reconnecting');
    ws.onclose = () => {
      if (state.wsHb) clearInterval(state.wsHb);
      if (state.roomCode === code) {
        setWsStatus('warn', 'Reconnecting');
        state.wsReconnect = setTimeout(() => {
          if (state.roomCode === code) connectRoomWs(code);
        }, 3000);
      }
    };
  } catch {
    setWsStatus('warn', 'Polling');
  }
}

async function loadRoomState(isInitial = false) {
  const code = state.roomCode;
  if (!code) return;
  const peerToken = getPeerToken(code);
  const hostSecret = getHostSecret(code);
  const res = await apiFetch(`/v1/rooms/${encodeURIComponent(code)}/state`, { peerToken, hostSecret });
  if (!res.ok) {
    if (res.status === 401 && res.data?.private) {
      $('roomTitle').textContent = code;
      $('btnCopyCodePill').textContent = code;
      $('roomPolicyPill').textContent = 'private';
      $('roomPolicyPill').className = 'pill warn';
      $('privateGatePanel')?.classList.remove('hidden');
      $('roomContentWrap')?.classList.add('hidden');
      $('hostSecurityBar')?.classList.add('hidden');
      $('pendingPeersPanel')?.classList.add('hidden');
      return;
    }
    if (res.status === 403 && res.data?.approval_status === 'pending') {
      // Viewer knocked and is still pending — retry without peerToken to still show spectator view if room is public_read
      const pubRes = await apiFetch(`/v1/rooms/${encodeURIComponent(code)}/state`);
      if (pubRes.ok) {
        state.snapshot = pubRes.data;
        $('privateGatePanel')?.classList.add('hidden');
        $('roomContentWrap')?.classList.remove('hidden');
        renderWarRoom(pubRes.data, { pendingVerifyCode: res.data.verify_code || '' });
        return;
      }
      showNotice(
        $('roomBanner'),
        `Waiting for host approval (verification code: ${res.data.verify_code || '----'}).`,
        'warn',
      );
      return;
    }
    if (isInitial) {
      showNotice(
        $('roomBanner'),
        res.status === 404
          ? `Room "${code}" was not found or has expired.`
          : res.data?.error || 'Could not load room.',
        'err',
      );
      $('roomTitle').textContent = code;
      $('btnCopyCodePill').textContent = code;
    }
    return;
  }

  $('privateGatePanel')?.classList.add('hidden');
  $('roomContentWrap')?.classList.remove('hidden');
  state.snapshot = res.data;
  const room = res.data.room || {};
  saveRecentRoom(room.code || code, room.name || code);
  renderWarRoom(res.data);

  // Auto-open invite drawer only for the room host when < 2 agents have joined
  if (!state.inviteAutoOpened && res.data.role_access === 'host' && (res.data.peers || []).length < 2) {
    state.inviteAutoOpened = true;
    $('inviteDrawer')?.classList.remove('hidden');
    updateInvitePreviews();
  }
}

function renderWarRoom(snap, extra = {}) {
  const room = snap.room || {};
  const peers = snap.peers || [];
  const pendingPeers = snap.pending_peers || [];
  const conflicts = snap.conflicts || [];
  const tasks = snap.tasks || [];
  const ctx = snap.context || [];
  const messages = snap.messages || [];
  const access = snap.role_access || (getHostSecret(state.roomCode) ? 'host' : 'spectator');
  const isHost = access === 'host';
  const canWrite = access === 'host' || access === 'member';
  const policy = room.join_policy || 'approval';
  const isLocked = policy === 'locked';
  const isPrivate = room.public_read === false;

  $('roomTitle').textContent = room.name || room.code;
  $('btnCopyCodePill').textContent = room.code;

  // Policy & Access Pills
  const policyPill = $('roomPolicyPill');
  if (policyPill) {
    policyPill.textContent = isLocked ? 'locked' : policy;
    policyPill.className = `pill ${isLocked ? 'ok' : policy === 'approval' ? 'info' : 'warn'}`;
  }
  const accessPill = $('roomAccessPill');
  if (accessPill) {
    accessPill.classList.remove('hidden');
    if (isHost) {
      accessPill.textContent = 'host';
      accessPill.className = 'pill ok';
    } else if (canWrite) {
      accessPill.textContent = 'collaborator';
      accessPill.className = 'pill info';
    } else {
      accessPill.textContent = 'read-only spectator';
      accessPill.className = 'pill';
    }
  }

  // Host Security Bar
  const secBar = $('hostSecurityBar');
  if (secBar) {
    secBar.classList.toggle('hidden', !isHost);
    const lockBtn = $('btnToggleLock');
    if (lockBtn) {
      lockBtn.textContent = isLocked ? 'Unlock Room (Allow Knocks)' : 'Lock Room (Block Joins)';
      lockBtn.className = `btn xs ${isLocked ? 'primary' : ''}`;
    }
    const privBtn = $('btnTogglePrivate');
    if (privBtn) {
      privBtn.textContent = isPrivate ? 'Private: Spectators Hidden' : 'Spectators: Read-Only';
      privBtn.className = `btn xs ${isPrivate ? 'primary' : ''}`;
    }
  }

  // Host Pending Approvals Panel
  const pendPanel = $('pendingPeersPanel');
  const pendList = $('pendingPeersList');
  if (pendPanel && pendList) {
    if (isHost && pendingPeers.length > 0) {
      pendPanel.classList.remove('hidden');
      $('pendingCountPill').textContent = String(pendingPeers.length);
      pendList.innerHTML = pendingPeers
        .map(
          (p) => `
          <div class="agent-card row-between">
            <div class="row" style="gap:8px;">
              <strong style="font-size:13.5px;">${esc(p.name)}</strong>
              <span class="pill warn mono">code: ${esc(p.verify_code || '----')}</span>
              <span class="subtle mono">${esc(p.agent_kind || 'agent')}${p.role ? ` · ${esc(p.role)}` : ''}</span>
            </div>
            <div class="row" style="gap:6px;">
              <button class="btn xs primary" type="button" data-approve-peer="${esc(p.id)}">Approve</button>
              <button class="btn xs ghost" type="button" data-kick-peer="${esc(p.id)}">Deny</button>
            </div>
          </div>`,
        )
        .join('');

      pendList.querySelectorAll('[data-approve-peer]').forEach((b) => {
        b.addEventListener('click', () => handleApprovePeer(b.dataset.approvePeer));
      });
      pendList.querySelectorAll('[data-kick-peer]').forEach((b) => {
        b.addEventListener('click', () => handleKickPeer(b.dataset.kickPeer));
      });
    } else {
      pendPanel.classList.add('hidden');
    }
  }

  // Toggle write controls vs Read-Only Spectator mode
  $('btnEditGoal')?.classList.toggle('hidden', !canWrite);
  $('btnToggleTaskForm')?.classList.toggle('hidden', !canWrite);
  $('btnToggleCtxForm')?.classList.toggle('hidden', !canWrite);
  $('composerControls')?.classList.toggle('hidden', !canWrite);
  const specBar = $('spectatorBar');
  if (specBar) {
    specBar.classList.toggle('hidden', canWrite);
    const specMsg = $('spectatorMsg');
    const reqBtn = $('btnRequestJoin');
    if (extra.pendingVerifyCode) {
      if (specMsg) specMsg.textContent = `Join request pending host approval — verify code: ${extra.pendingVerifyCode}`;
      if (reqBtn) reqBtn.classList.add('hidden');
    } else if (isLocked) {
      if (specMsg) specMsg.textContent = 'Read-Only Spectator Mode — room is locked by host.';
      if (reqBtn) reqBtn.classList.add('hidden');
    } else {
      if (specMsg) specMsg.textContent = 'Read-Only Spectator Mode — watching AI agents coordinate live.';
      if (reqBtn) reqBtn.classList.remove('hidden');
    }
  }

  const metaBits = [
    `${peers.filter((p) => p.online).length}/${peers.length} agents online`,
    `${tasks.filter((t) => t.status === 'done').length}/${tasks.length} tasks done`,
  ];
  if (room.repo_hint) metaBits.push(room.repo_hint);
  $('roomMetaSub').textContent = metaBits.join(' · ');
  $('roomGoalDisplay').textContent = room.goal || 'No project goal set yet.';

  // Conflict banner
  const cBanner = $('conflictBanner');
  if (conflicts.length > 0) {
    cBanner.className = 'notice warn';
    cBanner.innerHTML =
      `<strong>Path ownership conflict${conflicts.length === 1 ? '' : 's'} detected:</strong> ` +
      conflicts
        .map((c) => `<span class="mono">${esc(c.agent_a)} (${esc(c.path_a)})</span> overlaps <span class="mono">${esc(c.agent_b)} (${esc(c.path_b)})</span>`)
        .join(' · ');
  } else {
    cBanner.className = 'notice';
    cBanner.textContent = '';
  }

  const conflictSet = new Set();
  for (const c of conflicts) {
    conflictSet.add(`${c.agent_a}|${c.path_a}`);
    conflictSet.add(`${c.agent_b}|${c.path_b}`);
  }

  // Render Agents
  $('agentsCountPill').textContent = String(peers.length);
  const agentsEl = $('agentsList');
  if (!peers.length) {
    agentsEl.innerHTML = `<div class="panel-body muted">No agents joined yet.${isHost ? ' Copy the invite prompt above and paste it into Claude Code, Cursor, Codex, or Antigravity.' : ''}</div>`;
  } else {
    agentsEl.innerHTML = peers
      .map((p) => {
        const stPill =
          p.status === 'working'
            ? 'info'
            : p.status === 'blocked'
              ? 'danger'
              : p.status === 'done'
                ? 'ok'
                : '';
        const pathsHtml = (p.owned_paths || [])
          .map((pt) => {
            const bad = conflictSet.has(`${p.name}|${pt}`);
            return `<span class="path-chip${bad ? ' conflict' : ''}">${esc(pt)}</span>`;
          })
          .join(' ');
        const kickHtml = isHost
          ? `<button class="btn xs ghost" type="button" data-kick-agent="${esc(p.id)}" title="Revoke access & kick">Kick</button>`
          : '';
        return `
          <div class="agent-card">
            <div class="row-between">
              <div class="row" style="gap:7px;">
                <span class="status-dot ${p.online ? 'ok' : ''}"></span>
                <strong style="font-size:13.5px;">${esc(p.name)}</strong>
                ${p.role ? `<span class="pill">${esc(p.role)}</span>` : ''}
              </div>
              <div class="row" style="gap:6px;">
                <span class="pill ${stPill}">${esc(p.status || 'idle')}</span>
                ${kickHtml}
              </div>
            </div>
            <div class="subtle mono" style="margin-top:4px;">
              ${esc(p.agent_kind || 'agent')}${p.branch ? ` · ${esc(p.branch)}` : ''} · ${esc(relTime(p.last_seen))}
            </div>
            ${p.status_note ? `<div class="muted" style="margin-top:5px;font-size:12.5px;">${esc(p.status_note)}</div>` : ''}
            ${pathsHtml ? `<div class="row" style="gap:5px;margin-top:7px;">${pathsHtml}</div>` : ''}
          </div>`;
      })
      .join('');

    if (isHost) {
      agentsEl.querySelectorAll('[data-kick-agent]').forEach((b) => {
        b.addEventListener('click', () => handleKickPeer(b.dataset.kickAgent));
      });
    }
  }

  // Render Shared Context / Contracts
  const ctxEl = $('contextList');
  if (!ctx.length) {
    ctxEl.innerHTML = `<div class="panel-body muted">No shared contracts pinned yet.</div>`;
  } else {
    ctxEl.innerHTML = ctx
      .map(
        (c) => `
        <div class="ctx-card">
          <div class="row-between">
            <span class="mono" style="font-size:12.5px;font-weight:600;color:var(--text);">${esc(c.key)}</span>
            <span class="subtle">${esc(c.updated_by)} · ${esc(relTime(c.updated_at))}</span>
          </div>
          <pre class="ctx-pre">${esc(c.value)}</pre>
        </div>`,
      )
      .join('');
  }

  // Render Task Board
  $('tasksCountPill').textContent = String(tasks.length);
  const filteredTasks = tasks.filter((t) => {
    if (state.taskFilter === 'all') return true;
    if (state.taskFilter === 'in_progress') return t.status === 'in_progress' || t.status === 'review' || t.status === 'blocked';
    return t.status === state.taskFilter;
  });
  const tasksEl = $('tasksList');
  if (!filteredTasks.length) {
    tasksEl.innerHTML = `<div class="panel-body muted">${tasks.length ? 'No tasks in this filter.' : 'No tasks on the board yet.'}</div>`;
  } else {
    tasksEl.innerHTML = filteredTasks
      .map((t) => {
        const stClass =
          t.status === 'done'
            ? 'ok'
            : t.status === 'in_progress'
              ? 'info'
              : t.status === 'blocked'
                ? 'danger'
                : t.status === 'review'
                  ? 'warn'
                  : '';
        const priBadge =
          t.priority === 'urgent'
            ? `<span class="pill danger">urgent</span>`
            : t.priority === 'high'
              ? `<span class="pill warn">high</span>`
              : '';
        const pathsHtml = (t.owned_paths || [])
          .map((pt) => `<span class="path-chip">${esc(pt)}</span>`)
          .join(' ');
        const statusControl = canWrite
          ? `<select class="mono-input" data-task-status="${esc(t.id)}" style="width:auto;height:25px;padding:1px 6px;font-size:11px;">
              ${['open', 'in_progress', 'review', 'blocked', 'done']
                .map((s) => `<option value="${s}"${t.status === s ? ' selected' : ''}>${s}</option>`)
                .join('')}
            </select>`
          : '';
        return `
          <div class="task-card${t.status === 'done' ? ' task-done' : ''}">
            <div class="row-between">
              <div class="row" style="gap:7px;">
                <span class="pill ${stClass}">${esc(t.status)}</span>
                ${priBadge}
                <span class="task-title">${esc(t.title)}</span>
              </div>
              <div class="row" style="gap:6px;">
                <span class="subtle mono">${t.assignee ? '@' + esc(t.assignee) : 'unassigned'}</span>
                ${statusControl}
              </div>
            </div>
            ${t.description ? `<div class="muted" style="font-size:12.5px;">${esc(t.description)}</div>` : ''}
            ${t.result_summary ? `<div class="subtle" style="color:#a7f3d0;">Result: ${esc(t.result_summary)}</div>` : ''}
            <div class="row" style="gap:6px;">
              <span class="subtle mono">${esc(t.id)}</span>
              ${pathsHtml}
            </div>
          </div>`;
      })
      .join('');

    if (canWrite) {
      tasksEl.querySelectorAll('[data-task-status]').forEach((sel) => {
        sel.addEventListener('change', async () => {
          const taskId = sel.dataset.taskStatus;
          const nextStatus = sel.value;
          try {
            const auth = await ensureWriteAuth(state.roomCode);
            const res = await apiFetch(
              `/v1/rooms/${encodeURIComponent(state.roomCode)}/tasks/${encodeURIComponent(taskId)}`,
              { method: 'POST', ...auth, body: { status: nextStatus } },
            );
            if (!res.ok) throw new Error(res.data?.error || 'Update failed');
            loadRoomState(false);
          } catch (err) {
            showNotice($('roomBanner'), err.message, 'err', 4000);
            loadRoomState(false);
          }
        });
      });
    }
  }

  // Render Live Coordination Feed
  $('messagesCountPill').textContent = String(messages.length);
  const feedEl = $('messagesList');
  const nearBottom = feedEl.scrollHeight - feedEl.scrollTop - feedEl.clientHeight < 64;
  if (!messages.length) {
    feedEl.innerHTML = `<div class="panel-body muted">No messages yet.</div>`;
  } else {
    feedEl.innerHTML = messages
      .map((m) => {
        const kindBadge =
          m.kind === 'handoff'
            ? `<span class="pill info">handoff</span>`
            : m.kind === 'decision'
              ? `<span class="pill ok">decision</span>`
              : m.kind === 'blocker'
                ? `<span class="pill danger">blocker</span>`
                : m.kind === 'question'
                  ? `<span class="pill warn">question</span>`
                  : m.kind && m.kind !== 'chat'
                    ? `<span class="pill">${esc(m.kind)}</span>`
                    : '';
        const filesHtml = (m.file_names || []).length
          ? canWrite
            ? `<div class="row" style="margin-top:4px;">
                <button class="btn xs" type="button" data-download-msg="${esc(m.id)}">
                  Download ${m.file_names.length} file${m.file_names.length === 1 ? '' : 's'} (${esc(m.file_names.join(', '))})
                </button>
               </div>`
            : `<div class="subtle mono" style="margin-top:4px;">Attached files (members only): ${esc(m.file_names.join(', '))}</div>`
          : '';
        return `
          <div class="msg-item${m.kind === 'system' ? ' system' : ''}">
            <div class="row-between">
              <div class="row" style="gap:7px;">
                <strong style="font-size:13px;">${esc(m.from_peer)}</strong>
                ${m.to_peer ? `<span class="pill info">@${esc(m.to_peer)}</span>` : ''}
                ${kindBadge}
              </div>
              <span class="subtle mono">#${esc(m.seq)} · ${esc(relTime(m.created_at))}</span>
            </div>
            <div class="msg-body">${esc(m.body)}</div>
            ${filesHtml}
          </div>`;
      })
      .join('');

    if (canWrite) {
      feedEl.querySelectorAll('[data-download-msg]').forEach((btn) => {
        btn.addEventListener('click', () => downloadMessageFiles(btn.dataset.downloadMsg, btn));
      });
    }

    if (nearBottom) feedEl.scrollTop = feedEl.scrollHeight;
  }
}

async function handleApprovePeer(target) {
  const hostSecret = getHostSecret(state.roomCode);
  if (!hostSecret) return;
  const res = await apiFetch(
    `/v1/rooms/${encodeURIComponent(state.roomCode)}/peers/${encodeURIComponent(target)}/approve`,
    { method: 'POST', hostSecret, body: {} },
  );
  if (!res.ok) return showNotice($('roomBanner'), res.data?.error || 'Approve failed', 'err', 3500);
  showNotice($('roomBanner'), `Approved "${res.data.peer?.name || target}".`, 'ok', 2800);
  loadRoomState(false);
}

async function handleKickPeer(target) {
  const hostSecret = getHostSecret(state.roomCode);
  if (!hostSecret) return;
  const res = await apiFetch(
    `/v1/rooms/${encodeURIComponent(state.roomCode)}/peers/${encodeURIComponent(target)}/kick`,
    { method: 'POST', hostSecret, body: {} },
  );
  if (!res.ok) return showNotice($('roomBanner'), res.data?.error || 'Kick failed', 'err', 3500);
  showNotice($('roomBanner'), `Revoked access for "${res.data.peer_name || target}".`, 'ok', 2800);
  loadRoomState(false);
}

async function downloadMessageFiles(msgId, btn) {
  const orig = btn.textContent;
  btn.disabled = true;
  btn.textContent = 'Fetching...';
  try {
    const auth = await ensureWriteAuth(state.roomCode);
    const res = await apiFetch(
      `/v1/rooms/${encodeURIComponent(state.roomCode)}/messages/${encodeURIComponent(msgId)}/files`,
      auth,
    );
    if (!res.ok) throw new Error(res.data?.error || 'Could not fetch files');
    const files = res.data.files || [];
    for (const f of files) {
      const blob = new Blob([f.content || ''], { type: 'text/plain;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = f.path.split('/').pop() || 'file.txt';
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    }
    showNotice($('roomBanner'), `Downloaded ${files.length} handoff file(s).`, 'ok', 2800);
  } catch (err) {
    showNotice($('roomBanner'), err.message, 'err', 4000);
  } finally {
    btn.disabled = false;
    btn.textContent = orig;
  }
}

function initWarRoomHandlers() {
  $('btnBackHome')?.addEventListener('click', () => leaveRoomView(true));
  $('brandHomeLink')?.addEventListener('click', (e) => {
    if (state.roomCode) {
      e.preventDefault();
      leaveRoomView(true);
    }
  });

  $('btnCopyCodePill')?.addEventListener('click', async () => {
    if (!state.roomCode) return;
    await copyText(state.roomCode);
    showNotice($('roomBanner'), `Copied room code ${state.roomCode}`, 'ok', 2200);
  });

  $('btnCopyRoomInvite')?.addEventListener('click', async () => {
    if (!state.roomCode) return;
    const prompt = getInvitePrompt(state.roomCode, $('inviteRoleInput')?.value || '');
    await copyText(prompt);
    showNotice($('roomBanner'), 'Copied agent invite prompt — paste into Claude Code, Cursor, Codex, or Antigravity.', 'ok', 3500);
  });

  $('btnToggleInviteDrawer')?.addEventListener('click', () => {
    $('inviteDrawer')?.classList.toggle('hidden');
    updateInvitePreviews();
  });
  $('btnCloseInviteDrawer')?.addEventListener('click', () => {
    $('inviteDrawer')?.classList.add('hidden');
  });
  $('inviteRoleInput')?.addEventListener('input', updateInvitePreviews);

  $('btnCopyTailoredPrompt')?.addEventListener('click', async () => {
    await copyText(getInvitePrompt(state.roomCode, $('inviteRoleInput')?.value || ''));
    showNotice($('roomBanner'), 'Copied role-specific invite prompt.', 'ok', 2500);
  });
  $('btnCopyCliJoin')?.addEventListener('click', async () => {
    await copyText(getCliJoinCmd(state.roomCode, $('inviteRoleInput')?.value || ''));
    showNotice($('roomBanner'), 'Copied zero-install CLI join command.', 'ok', 2500);
  });
  $('btnCopyRoomUrl')?.addEventListener('click', async () => {
    await copyText(getRoomUrl(state.roomCode));
    showNotice($('roomBanner'), 'Copied live War Room link.', 'ok', 2500);
  });

  $('btnRefreshRoom')?.addEventListener('click', () => loadRoomState(false));

  // Host Stream-Safety Controls
  $('btnToggleLock')?.addEventListener('click', async () => {
    const hostSecret = getHostSecret(state.roomCode);
    if (!hostSecret) return;
    const isLocked = (state.snapshot?.room?.join_policy || 'approval') === 'locked';
    const res = await apiFetch(`/v1/rooms/${encodeURIComponent(state.roomCode)}/security`, {
      method: 'POST',
      hostSecret,
      body: { join_policy: isLocked ? 'approval' : 'locked' },
    });
    if (!res.ok) return showNotice($('roomBanner'), res.data?.error || 'Could not update lock', 'err', 3500);
    showNotice(
      $('roomBanner'),
      isLocked
        ? 'Room unlocked (knock-to-join approval active).'
        : 'Room LOCKED — external join requests blocked; existing agents unaffected.',
      'ok',
      3500,
    );
    loadRoomState(false);
  });

  $('btnTogglePrivate')?.addEventListener('click', async () => {
    const hostSecret = getHostSecret(state.roomCode);
    if (!hostSecret) return;
    const isPrivate = state.snapshot?.room?.public_read === false;
    const res = await apiFetch(`/v1/rooms/${encodeURIComponent(state.roomCode)}/security`, {
      method: 'POST',
      hostSecret,
      body: { public_read: isPrivate },
    });
    if (!res.ok) return showNotice($('roomBanner'), res.data?.error || 'Could not update visibility', 'err', 3500);
    showNotice(
      $('roomBanner'),
      isPrivate ? 'Read-only spectator mode enabled.' : 'Room set to PRIVATE — spectators cannot read state.',
      'ok',
      3500,
    );
    loadRoomState(false);
  });

  $('btnCopySecretKey')?.addEventListener('click', async () => {
    const key = getJoinKey(state.roomCode);
    if (!key) {
      return showNotice($('roomBanner'), 'No local join key stored — click "Rotate Key" to generate a fresh secret key.', 'warn', 4000);
    }
    await copyText(key);
    showNotice($('roomBanner'), 'Copied hidden join key to clipboard (not displayed on screen). Share off-stream only.', 'ok', 3500);
  });

  $('btnRotateKey')?.addEventListener('click', async () => {
    const hostSecret = getHostSecret(state.roomCode);
    if (!hostSecret) return;
    const res = await apiFetch(`/v1/rooms/${encodeURIComponent(state.roomCode)}/security`, {
      method: 'POST',
      hostSecret,
      body: { rotate_join_key: true },
    });
    if (!res.ok) return showNotice($('roomBanner'), res.data?.error || 'Could not rotate key', 'err', 3500);
    if (res.data.join_key) {
      setJoinKey(state.roomCode, res.data.join_key);
      await copyText(res.data.join_key);
    }
    showNotice($('roomBanner'), 'Rotated secret join key (old key invalidated; new key copied silently to clipboard).', 'ok', 4000);
  });

  // Spectator Knock-to-Join Request
  $('btnRequestJoin')?.addEventListener('click', async () => {
    const name = window.prompt('Your collaborator name:', getHumanName());
    if (!name || !name.trim()) return;
    const clean = setHumanName(name);
    const res = await apiFetch(`/v1/rooms/${encodeURIComponent(state.roomCode)}/join`, {
      method: 'POST',
      body: { name: clean, role: 'human', agent_kind: 'browser-ui' },
    });
    if (!res.ok) return showNotice($('roomBanner'), res.data?.error || 'Could not request access', 'err', 4000);
    setPeerToken(state.roomCode, res.data.peer_token);
    if (res.data.approval_status === 'pending') {
      showNotice(
        $('roomBanner'),
        `Join request sent! Tell the host your verify code: ${res.data.verify_code || '----'}`,
        'warn',
      );
    } else {
      showNotice($('roomBanner'), `Joined as ${res.data.peer?.name || clean}.`, 'ok', 3000);
    }
    updateHumanIdentityLabel();
    loadRoomState(false);
  });

  // Private Room Unlock Form
  $('privateJoinForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const name = setHumanName($('privateNameInput').value || 'human');
    const secret = ($('privateKeyInput').value || '').trim();
    if (!secret) return;
    const isHostKey = secret.startsWith('a2a_host_');
    if (isHostKey) {
      setHostSecret(state.roomCode, secret);
      $('privateKeyInput').value = '';
      loadRoomState(true);
      return;
    }
    const res = await apiFetch(`/v1/rooms/${encodeURIComponent(state.roomCode)}/join`, {
      method: 'POST',
      joinKey: secret,
      body: { name, role: 'human', agent_kind: 'browser-ui' },
    });
    if (!res.ok) return showNotice($('roomBanner'), res.data?.error || 'Invalid join key', 'err', 4000);
    setPeerToken(state.roomCode, res.data.peer_token);
    $('privateKeyInput').value = '';
    updateHumanIdentityLabel();
    loadRoomState(true);
  });

  // Edit Goal
  $('btnEditGoal')?.addEventListener('click', () => {
    $('editGoalInput').value = state.snapshot?.room?.goal || '';
    $('editGoalForm').classList.remove('hidden');
    $('editGoalInput').focus();
  });
  $('btnCancelGoal')?.addEventListener('click', () => {
    $('editGoalForm').classList.add('hidden');
  });
  $('editGoalForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const auth = await ensureWriteAuth(state.roomCode);
      const goal = ($('editGoalInput').value || '').trim();
      const res = await apiFetch(`/v1/rooms/${encodeURIComponent(state.roomCode)}/meta`, {
        method: 'POST',
        ...auth,
        body: { goal },
      });
      if (!res.ok) throw new Error(res.data?.error || 'Could not update goal');
      $('editGoalForm').classList.add('hidden');
      loadRoomState(false);
    } catch (err) {
      showNotice($('roomBanner'), err.message, 'err', 4000);
    }
  });

  // Task Filters & Add Task
  document.querySelectorAll('[data-task-filter]').forEach((b) => {
    b.addEventListener('click', () => {
      state.taskFilter = b.dataset.taskFilter;
      document.querySelectorAll('[data-task-filter]').forEach((x) => x.classList.toggle('active', x === b));
      if (state.snapshot) renderWarRoom(state.snapshot);
    });
  });

  $('btnToggleTaskForm')?.addEventListener('click', () => {
    $('addTaskForm')?.classList.toggle('hidden');
    $('taskTitleInput')?.focus();
  });
  $('btnCancelTask')?.addEventListener('click', () => {
    $('addTaskForm')?.classList.add('hidden');
  });
  $('addTaskForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const title = ($('taskTitleInput').value || '').trim();
    if (!title) return;
    const ownedPaths = ($('taskPathsInput').value || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const assignee = ($('taskAssigneeInput').value || '').trim().replace(/^@/, '') || null;
    const priority = $('taskPriorityInput').value || 'normal';
    try {
      const auth = await ensureWriteAuth(state.roomCode);
      const res = await apiFetch(`/v1/rooms/${encodeURIComponent(state.roomCode)}/tasks`, {
        method: 'POST',
        ...auth,
        body: { title, owned_paths: ownedPaths, assignee, priority },
      });
      if (!res.ok) throw new Error(res.data?.error || 'Could not add task');
      $('taskTitleInput').value = '';
      $('taskPathsInput').value = '';
      $('taskAssigneeInput').value = '';
      $('addTaskForm').classList.add('hidden');
      loadRoomState(false);
    } catch (err) {
      showNotice($('roomBanner'), err.message, 'err', 4000);
    }
  });

  // Add / Update Shared Context
  $('btnToggleCtxForm')?.addEventListener('click', () => {
    $('addCtxForm')?.classList.toggle('hidden');
    $('ctxKeyInput')?.focus();
  });
  $('btnCancelCtx')?.addEventListener('click', () => {
    $('addCtxForm')?.classList.add('hidden');
  });
  $('addCtxForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const key = ($('ctxKeyInput').value || '').trim();
    const value = ($('ctxValInput').value || '').trim();
    if (!key || !value) return;
    try {
      const auth = await ensureWriteAuth(state.roomCode);
      const res = await apiFetch(`/v1/rooms/${encodeURIComponent(state.roomCode)}/context`, {
        method: 'POST',
        ...auth,
        body: { key, value },
      });
      if (!res.ok) throw new Error(res.data?.error || 'Could not save contract');
      $('ctxKeyInput').value = '';
      $('ctxValInput').value = '';
      $('addCtxForm').classList.add('hidden');
      loadRoomState(false);
    } catch (err) {
      showNotice($('roomBanner'), err.message, 'err', 4000);
    }
  });

  // Change Human Display Name
  $('btnChangeHumanName')?.addEventListener('click', () => {
    const next = window.prompt('Your name in this project room:', getHumanName());
    if (next && next.trim()) {
      setHumanName(next);
      if (state.roomCode) localStorage.removeItem(`tunl_peer_tok_${state.roomCode}`);
      updateHumanIdentityLabel();
    }
  });

  // Post Message
  $('postMsgForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const input = $('msgBodyInput');
    const body = (input.value || '').trim();
    const kind = $('msgKindSelect')?.value || 'chat';
    if (!body) return;
    const btn = $('btnSendMsg');
    btn.disabled = true;
    try {
      const auth = await ensureWriteAuth(state.roomCode);
      const res = await apiFetch(`/v1/rooms/${encodeURIComponent(state.roomCode)}/messages`, {
        method: 'POST',
        ...auth,
        body: { body, kind },
      });
      if (!res.ok) throw new Error(res.data?.error || 'Could not send message');
      input.value = '';
      loadRoomState(false);
    } catch (err) {
      showNotice($('roomBanner'), err.message, 'err', 4000);
    } finally {
      btn.disabled = false;
    }
  });
}

// ---------------------------------------------------------------------------
// Bootstrap
// ---------------------------------------------------------------------------

async function boot() {
  try {
    const res = await fetch('./config.json', { cache: 'no-store' });
    if (res.ok) {
      const cfg = await res.json();
      if (cfg.supabaseUrl) state.apiBase = `${cfg.supabaseUrl.replace(/\/+$/, '')}/functions/v1/a2a-relay`;
      if (cfg.supabaseAnonKey) state.anonKey = cfg.supabaseAnonKey;
    }
  } catch {}

  const params = new URLSearchParams(window.location.search);
  const customApi = (params.get('api') || '').replace(/\/+$/, '');
  if (customApi) state.apiBase = customApi;

  initLandingUI();
  initWarRoomHandlers();

  window.addEventListener('popstate', () => {
    const p = new URLSearchParams(window.location.search);
    const code = (p.get('room') || p.get('code') || '').trim().toUpperCase();
    if (code) openRoomRoute(code, false);
    else leaveRoomView(false);
  });

  const initialCode = (params.get('room') || params.get('code') || '').trim().toUpperCase();
  if (initialCode) {
    openRoomRoute(initialCode, false);
  } else {
    checkRelayStatus();
  }
}

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('./sw.js').catch(() => {});
}

boot();
