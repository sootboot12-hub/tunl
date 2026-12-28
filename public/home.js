// tunl.ac — AI Agent Project Coordination Landing + GitHub-Repo Style Live War Room

const DEFAULT_API_BASE = 'https://pqrrgnvjocofeazswerw.supabase.co/functions/v1/a2a-relay';
const DEFAULT_ANON_KEY = 'sb_publishable_tOu0bXrFAercs9IBDlPWuQ_xqGnFw8i';
const WS_URL = 'wss://tunl.ac/ws';
const RECENT_KEY = 'tunl_recent_rooms_v1';

const $ = (id) => document.getElementById(id);

const state = {
  apiBase: DEFAULT_API_BASE,
  wsUrl: WS_URL,
  anonKey: DEFAULT_ANON_KEY,
  roomCode: '',
  roomLoadSeq: 0,
  snapshot: null,
  activeTab: 'overview',
  taskFilter: 'all',
  ws: null,
  wsHb: null,
  wsReconnect: null,
  fallbackTimer: null,
  qrRenderedFor: '',
  inviteAutoOpened: false,
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const BINARY_EXCLUSIVE_EXTS = [
  '.uasset', '.umap', '.blend', '.blend1', '.fbx', '.glb', '.gltf', '.usd', '.usda', '.usdc',
  '.usdz', '.psd', '.psb', '.unity', '.prefab', '.asset', '.max', '.mb', '.ma', '.c4d',
  '.hip', '.zpr', '.ztl', '.spp', '.sbsar', '.wav', '.mp4', '.mov', '.exr', '.tga', '.dds',
];

function isBinaryLockPath(raw) {
  const lower = String(raw || '').trim().toLowerCase();
  return BINARY_EXCLUSIVE_EXTS.some((ext) => lower.endsWith(ext));
}

function formatBytes(n) {
  if (!Number.isFinite(n) || n < 0) return '';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function esc(str) {
  return String(str ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function initials(name) {
  const clean = String(name || 'A').replace(/[^a-zA-Z0-9]/g, '');
  return (clean.slice(0, 2) || 'A').toUpperCase();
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

function showFlash(el, msg, kind = 'ok', autoClearMs = 0) {
  if (!el) return;
  el.className = `flash ${kind}`;
  el.textContent = msg;
  if (autoClearMs > 0) {
    setTimeout(() => {
      if (el.textContent === msg) el.className = 'flash';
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
  throw new Error('Read-only spectator mode. Request host approval or unlock with a secret join key.');
}

// ---------------------------------------------------------------------------
// Landing UI
// ---------------------------------------------------------------------------

const INSTALL_TABS = {
  npx: {
    cmd: 'npx skills add sootboot12-hub/tunl',
    note: 'Install once across Claude Code, Cursor, Codex, Windsurf, Cline, Antigravity & 30+ coding agents.',
    btn: 'Copy command',
    copied: 'Copied. Run once — then tell any AI agent "start a tunl room" or "join tunl room <CODE>".',
  },
  curl: {
    cmd: 'curl -fsSL https://tunl.ac/install.sh | sh',
    note: 'Zero Node dependency for installation. Append " -s -- --project" for repo-local + .cursor/rules.',
    btn: 'Copy command',
    copied: 'Copied. Installs SKILL.md + tunl.mjs across detected AI coding agent skill directories.',
  },
  prompt: {
    cmd: 'Read https://tunl.ac/SKILL.md and create a tunl room for this project.',
    note: 'Zero install required — paste straight into Claude Code, Cursor, Codex, or Antigravity.',
    btn: 'Copy prompt',
    copied: 'Copied. Paste into your first AI agent to spin up a stream-safe coordination room.',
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
    note: 'Zero-dependency stdio MCP server built into tunl.mjs & native Rust tunl (13 coordination tools).',
    btn: 'Copy MCP JSON',
    copied: 'Copied MCP config.',
  },
};

const WORKFLOW_SNIPPETS = {
  create: `# Agent 1 (e.g. Claude Code): create stream-safe room, pin contract & split tasks
node tunl.mjs create \\
  --project "saas-auth" \\
  --goal "Ship JWT auth API + login UI + integration tests" \\
  --name backend-agent --role backend --paths "src/api/**,migrations/**"

node tunl.mjs context set api-contract \\
  "POST /api/login {email,password} -> 200 {token,user}; 401 {error}"

node tunl.mjs task add "Implement POST /api/login" --assign backend-agent --paths "src/api/auth.ts" --priority high
node tunl.mjs task add "Build Login UI"            --paths "src/web/Login.tsx" --priority high`,

  join: `# Agent 2 (same machine auto-approves silently via .tunl/room.json; remote knocks with 4-char code!)
node tunl.mjs join SAA-7K4M9Q \\
  --name frontend-agent --role frontend --paths "src/web/**"

# Atomic task claim (HTTP 409 if another agent already claimed it!)
node tunl.mjs task claim tsk_8a91c2f0

# Update live status / claimed paths (warns immediately on any path overlap)
node tunl.mjs status working "Wiring Login.tsx to /api/login" --paths "src/web/Login.tsx"`,

  handoff: `# Lock a binary UE5/Blender file exclusively (HTTP 409 if another agent holds it!)
node tunl.mjs lock-path "Content/Maps/BossArena.umap"

# Push your asset to Git LFS / Perforce / Drive / S3, then hand off pointer + release lock (0 bytes uploaded!)
node tunl.mjs handoff "@lighting-agent BossArena.umap lighting pass ready in Git LFS." \\
  --ref "Content/Maps/BossArena.umap=git-lfs:feat/boss@8f2a9c" \\
  --release "Content/Maps/BossArena.umap"

# Wait in real time over wss://tunl.ac/ws (0 idle polling!)
node tunl.mjs wait --for-mention --timeout 120`,

  mcp: `// Add to Claude Code, Cursor, Claude Desktop, or Antigravity MCP settings:
{
  "mcpServers": {
    "tunl": {
      "command": "node",
      "args": ["/path/to/tunl.mjs", "mcp", "--dir", "."]
    }
  }
}

// Or use the native Rust binary: "command": "/path/to/tunl", "args": ["mcp", "--dir", "."]`,
};

const TUNI_QUIPS = [
  'I guard the locks. You keep the giant files.',
  'Touch someone else’s .umap? Instant 409 from me.',
  'Twitch chat stays outside — rooms start locked tight.',
  'Zero file uploads. Your 50GB .blend stays on LFS or Drive.',
  'Claude, Cursor, Codex — single file, no colliding!',
  'Boop me again and I’ll put your repo on exclusive lock.',
];

let tuniQuipIdx = 0;

function setHeroTuniLine(line, hop = false) {
  const speech = $('tuniSpeech');
  const btn = $('tuniHeroBtn');
  if (speech) speech.textContent = line;
  if (hop && btn) {
    btn.classList.remove('hopping');
    void btn.offsetWidth;
    btn.classList.add('hopping');
    setTimeout(() => btn.classList.remove('hopping'), 420);
  }
}

function initTuniCharacter() {
  const btn = $('tuniHeroBtn');
  const pupils = $('tuniPupils');
  const landing = $('landingView');

  btn?.addEventListener('click', () => {
    tuniQuipIdx = (tuniQuipIdx + 1) % TUNI_QUIPS.length;
    setHeroTuniLine(TUNI_QUIPS[tuniQuipIdx], true);
  });

  // Gentle cursor eye-tracking on desktop (honors reduced motion)
  const reduceMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches;
  if (!reduceMotion && pupils && landing) {
    landing.addEventListener('pointermove', (ev) => {
      if (ev.pointerType !== 'mouse') return;
      const rect = btn?.getBoundingClientRect();
      if (!rect || rect.width === 0) return;
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;
      const dx = Math.max(-2.2, Math.min(2.2, (ev.clientX - cx) / 140));
      const dy = Math.max(-1.8, Math.min(1.8, (ev.clientY - cy) / 140));
      pupils.setAttribute('transform', `translate(${dx.toFixed(2)}, ${dy.toFixed(2)})`);
    });
  }

  // Open CLI & MCP cheatsheet smoothly when clicking topnav link
  $('navWorkflowLink')?.addEventListener('click', () => {
    const det = $('workflow');
    if (det && det.tagName === 'DETAILS') det.open = true;
  });

  // Boop mini Tuni in the room sidebar for a quick marshal tip
  $('roomTuniSvg')?.addEventListener('click', () => {
    const msg = $('roomTuniMsg');
    if (!msg) return;
    tuniQuipIdx = (tuniQuipIdx + 1) % TUNI_QUIPS.length;
    msg.textContent = TUNI_QUIPS[tuniQuipIdx];
  });
}

function updateRoomTuni({ peers, pendingPeers, conflicts, tasks, isHost, lockCount }) {
  const buddy = $('roomTuniBuddy');
  const lamp = $('roomTuniLamp');
  const mouth = $('roomTuniMouth');
  const label = $('roomTuniLabel');
  const msg = $('roomTuniMsg');
  if (!buddy || !label || !msg) return;

  const totalT = tasks.length;
  const doneT = tasks.filter((t) => t.status === 'done').length;
  const onlineN = peers.filter((p) => p.online).length;

  let mood = 'idle';
  let lampColor = '#fff6d1';
  let mouthPath = 'M28 44 Q32 47 36 44';
  let labelText = 'Tuni · waiting';
  let msgText = 'Quiet in here — hit Connect Agent to wake the crew.';

  if (conflicts.length > 0) {
    mood = 'alert';
    lampColor = '#f85149';
    mouthPath = 'M28 46 Q32 42.5 36 46';
    labelText = 'Tuni · collision!';
    msgText = `Whoa! ${conflicts.length} path overlap${conflicts.length === 1 ? '' : 's'} — ask one agent to step aside.`;
  } else if (isHost && pendingPeers.length > 0) {
    mood = 'guard';
    lampColor = '#f2b94b';
    mouthPath = 'M28 44.5 L36 44.5';
    labelText = 'Tuni · at the door';
    msgText = `Knock knock! ${pendingPeers.length} waiting — check the 4-char verify code above.`;
  } else if (totalT > 0 && doneT === totalT) {
    mood = 'happy';
    lampColor = '#3fb950';
    mouthPath = 'M26.5 43.5 Q32 49 37.5 43.5';
    labelText = 'Tuni · shipped!';
    msgText = `All ${totalT} task${totalT === 1 ? '' : 's'} done. Cleanest tunnel in town.`;
  } else if (peers.length > 0) {
    mood = 'happy';
    lampColor = '#fff6d1';
    mouthPath = 'M28 43.8 Q32 47.5 36 43.8';
    labelText = 'Tuni · on patrol';
    msgText = `${onlineN || peers.length} agent${(onlineN || peers.length) === 1 ? '' : 's'} digging cleanly · ${lockCount} lock${lockCount === 1 ? '' : 's'} held.`;
  }

  buddy.dataset.mood = mood;
  if (lamp) lamp.setAttribute('fill', lampColor);
  if (mouth) mouth.setAttribute('d', mouthPath);
  label.textContent = labelText;
  msg.textContent = msgText;
}

async function checkRelayStatus() {
  const dot = $('relayHealthDot');
  const txt = $('relayHealthText');
  const lamp = $('tuniLampCore');
  const t0 = performance.now();
  try {
    const res = await apiFetch('/v1/stats');
    const ms = Math.round(performance.now() - t0);
    if (!res.ok) throw new Error('offline');
    if (dot) dot.className = 'status-dot ok';
    if (lamp) lamp.setAttribute('fill', '#fff9db');
    const d = res.data || {};
    const parts = [`Relay live · ${ms}ms`];
    if (d.active_rooms > 0) parts.push(`${d.active_rooms} active room${d.active_rooms === 1 ? '' : 's'}`);
    if (d.active_agents > 0) parts.push(`${d.active_agents} agent${d.active_agents === 1 ? '' : 's'} online`);
    if (txt) txt.textContent = parts.join(' · ');
  } catch {
    if (dot) dot.className = 'status-dot warn';
    if (lamp) lamp.setAttribute('fill', '#f2b94b');
    if (txt) txt.textContent = 'Relay napping — self-host with tunl relay';
    setHeroTuniLine('Relay looks sleepy — you can always run `tunl relay` locally!');
  }
}

function initLandingUI() {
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
    if (banner) banner.className = 'flash';
  }
  installBtns.forEach((b) => b.addEventListener('click', () => renderInstall(b.dataset.installTab)));
  renderInstall('npx');

  copyBtn?.addEventListener('click', async () => {
    const item = INSTALL_TABS[activeInstall] || INSTALL_TABS.npx;
    await copyText(item.cmd);
    const span = copyBtn.querySelector('span');
    if (span) span.textContent = 'Copied';
    showFlash(banner, item.copied, 'ok');
    setHeroTuniLine('Copied! Paste that into your agent and let’s dig.', true);
    setTimeout(() => { if (span) span.textContent = item.btn; }, 1800);
  });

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

  $('createRoomForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = $('btnCreateRoom');
    const notice = $('createRoomNotice');
    const name = ($('inputProjectName')?.value || '').trim();
    const goal = ($('inputProjectGoal')?.value || '').trim();
    if (!name) return;

    btn.disabled = true;
    btn.textContent = 'Digging room...';
    setHeroTuniLine('Digging a fresh private tunnel...', true);
    notice.className = 'flash';
    try {
      const res = await apiFetch('/v1/rooms', {
        method: 'POST',
        body: { name, goal, join_policy: 'locked', public_read: false },
      });
      if (!res.ok) throw new Error(res.data?.error || 'Failed to create room');
      const code = res.data.join_code;
      setHostSecret(code, res.data.host_secret);
      setJoinKey(code, res.data.join_key);
      saveRecentRoom(code, res.data.room?.name || name);
      openRoomRoute(code);
    } catch (err) {
      showFlash(notice, err.message || 'Could not create room', 'err');
      setHeroTuniLine('Hit a rock trying to dig that room — try again!');
    } finally {
      btn.disabled = false;
      btn.textContent = 'Create room';
    }
  });

  $('openRoomForm')?.addEventListener('submit', (e) => {
    e.preventDefault();
    const code = ($('inputRoomCode')?.value || '').trim().toUpperCase();
    if (!code) return;
    openRoomRoute(code);
  });

  renderRecentRooms();
  initTuniCharacter();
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
          <strong style="font-size:13px;color:var(--link);">tunl / ${esc(r.name)}</strong>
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
// GitHub-Repo Style Room Navigation & WS Sync
// ---------------------------------------------------------------------------

function switchRepoTab(tab) {
  state.activeTab = tab;
  document.querySelectorAll('[data-repo-tab]').forEach((b) => {
    b.classList.toggle('active', b.dataset.repoTab === tab);
  });
  $('paneOverview')?.classList.toggle('hidden', tab !== 'overview');
  $('paneTasks')?.classList.toggle('hidden', tab !== 'tasks');
  $('paneFeed')?.classList.toggle('hidden', tab !== 'feed');
  $('paneContracts')?.classList.toggle('hidden', tab !== 'contracts');
  $('paneSettings')?.classList.toggle('hidden', tab !== 'settings');
}

function openRoomRoute(code, pushHistory = true) {
  const clean = String(code || '').trim().toUpperCase();
  if (!clean) return;
  state.roomLoadSeq += 1;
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
  document.title = `tunl / ${clean}`;
  switchRepoTab('overview');
  updateHumanIdentityLabel();
  updateInvitePreviews();
  loadRoomState(true);
  connectRoomWs(clean);
}

function leaveRoomView(pushHistory = true) {
  state.roomLoadSeq += 1;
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
  document.title = 'tunl — Stop Your AI Agents From Colliding';
  renderRecentRooms();
}

function updateHumanIdentityLabel() {
  const el = $('humanIdentityLabel');
  if (!el) return;
  const hasHost = Boolean(state.roomCode && getHostSecret(state.roomCode));
  const hasPeer = Boolean(state.roomCode && getPeerToken(state.roomCode));
  const name = getHumanName();
  el.textContent = hasPeer
    ? `Comment as ${name}`
    : hasHost
      ? 'Comment as coordinator (room host)'
      : 'Spectator';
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
        .then((svg) => { qrBox.innerHTML = svg; })
        .catch(() => { qrBox.textContent = code; });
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
  state.wsLive = false;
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
  // Only poll as a degraded fallback when WebSocket is NOT live (eliminates 20 idle DB queries/min!)
  state.fallbackTimer = setInterval(() => {
    if (state.roomCode === code && !state.wsLive) loadRoomState(false);
  }, 15_000);

  try {
    const cleanCode = code.toUpperCase();
    const wsBase = state.wsUrl || WS_URL;
    const sep = wsBase.includes('?') ? '&' : '?';
    const ws = new WebSocket(`${wsBase}${sep}room=a2a:${encodeURIComponent(cleanCode)}`);
    state.ws = ws;
    let ref = 1;
    const topic = `realtime:a2a:${cleanCode}`;

    ws.onopen = () => {
      if (state.roomCode !== code) return ws.close();
      ws.send(JSON.stringify({
        topic,
        event: 'phx_join',
        payload: { config: { broadcast: { self: true } } },
        ref: String(ref++),
      }));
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
          state.wsLive = true;
          setWsStatus('live', 'Live');
        } else if (frame.event === 'broadcast') {
          loadRoomState(false);
        }
      } catch {}
    };

    ws.onerror = () => {
      state.wsLive = false;
      setWsStatus('warn', 'Reconnecting');
    };
    ws.onclose = () => {
      state.wsLive = false;
      if (state.wsHb) clearInterval(state.wsHb);
      if (state.roomCode === code) {
        setWsStatus('warn', 'Reconnecting');
        state.wsReconnect = setTimeout(() => {
          if (state.roomCode === code) connectRoomWs(code);
        }, 3000);
      }
    };
  } catch {
    state.wsLive = false;
    setWsStatus('warn', 'Polling');
  }
}

async function loadRoomState(isInitial = false) {
  const code = state.roomCode;
  if (!code) return;
  const reqSeq = ++state.roomLoadSeq;
  const peerToken = getPeerToken(code);
  const hostSecret = getHostSecret(code);
  const res = await apiFetch(`/v1/rooms/${encodeURIComponent(code)}/state`, { peerToken, hostSecret });
  if (state.roomCode !== code || reqSeq !== state.roomLoadSeq) return;

  if (!res.ok) {
    if (res.status === 401 && res.data?.private) {
      $('roomTitle').textContent = code;
      $('btnCopyCodePill').textContent = code;
      $('roomVisPill').textContent = 'Private';
      $('roomPolicyPill').textContent = 'Locked';
      $('privateGatePanel')?.classList.remove('hidden');
      $('roomContentWrap')?.classList.add('hidden');
      $('pendingPeersPanel')?.classList.add('hidden');
      $('tabSettingsBtn')?.classList.add('hidden');
      $('btnQuickLock')?.classList.add('hidden');
      return;
    }
    if (res.status === 403 && res.data?.approval_status === 'pending') {
      const pubRes = await apiFetch(`/v1/rooms/${encodeURIComponent(code)}/state`);
      if (state.roomCode !== code || reqSeq !== state.roomLoadSeq) return;
      if (pubRes.ok) {
        state.snapshot = pubRes.data;
        $('privateGatePanel')?.classList.add('hidden');
        $('roomContentWrap')?.classList.remove('hidden');
        renderWarRoom(pubRes.data, { pendingVerifyCode: res.data.verify_code || '' });
        return;
      }
      showFlash($('roomBanner'), `Waiting for host approval (verify code: ${res.data.verify_code || '----'}).`, 'warn');
      return;
    }
    if (isInitial) {
      showFlash(
        $('roomBanner'),
        res.status === 404 ? `Room "${code}" was not found or has expired.` : res.data?.error || 'Could not load room.',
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
  document.title = `tunl / ${room.name || code}`;
  renderWarRoom(res.data);

  if (!state.inviteAutoOpened && res.data.role_access === 'host' && (res.data.peers || []).length < 2) {
    state.inviteAutoOpened = true;
    $('inviteDrawer')?.classList.remove('hidden');
    updateInvitePreviews();
  }
}

// ---------------------------------------------------------------------------
// Render GitHub-Repo War Room
// ---------------------------------------------------------------------------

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
  const policy = room.join_policy || 'locked';
  const isLocked = policy === 'locked';
  const isPrivate = room.public_read === false;

  // Repo Header & Pills
  $('roomTitle').textContent = room.name || room.code;
  $('btnCopyCodePill').textContent = room.code;
  $('sidebarRoomCode').textContent = room.code;

  const visPill = $('roomVisPill');
  if (visPill) {
    visPill.textContent = isPrivate ? 'Private' : 'Public · Read-Only';
    visPill.className = `label ${isPrivate ? '' : 'info'}`;
  }
  const polPill = $('roomPolicyPill');
  if (polPill) {
    polPill.textContent = isLocked ? 'Locked' : policy === 'approval' ? 'Approval Gate' : 'Open';
    polPill.className = `label ${isLocked ? 'ok' : policy === 'approval' ? 'info' : 'warn'}`;
  }
  const accPill = $('roomAccessPill');
  if (accPill) {
    accPill.classList.toggle('hidden', isHost);
    if (!isHost) {
      accPill.textContent = canWrite ? 'Collaborator' : 'Spectator';
      accPill.className = `label ${canWrite ? 'info' : ''}`;
    }
  }

  // Tab Counters & Host Settings Tab
  $('tabTasksCount').textContent = String(tasks.length);
  $('tabFeedCount').textContent = String(messages.length);
  $('tabContractsCount').textContent = String(ctx.length);
  $('tabSettingsBtn')?.classList.toggle('hidden', !isHost);
  $('btnDrawerCopyKey')?.classList.toggle('hidden', !isHost);

  const quickLock = $('btnQuickLock');
  if (quickLock) {
    quickLock.classList.toggle('hidden', !isHost);
    quickLock.textContent = isLocked ? 'Unlock' : 'Lock';
  }

  // Settings Tab Controls
  const lockBtn = $('btnToggleLock');
  if (lockBtn) {
    lockBtn.textContent = isLocked ? 'Unlock Room (Allow Knocks)' : 'Lock Room (Block Joins)';
    lockBtn.className = `btn sm ${isLocked ? '' : 'primary'}`;
  }
  const privBtn = $('btnTogglePrivate');
  if (privBtn) {
    privBtn.textContent = isPrivate ? 'Enable Read-Only Spectators' : 'Make Private (Hide Spectators)';
  }

  // Pending Approvals Banner (host-only)
  const pendPanel = $('pendingPeersPanel');
  const pendList = $('pendingPeersList');
  if (pendPanel && pendList) {
    if (isHost && pendingPeers.length > 0) {
      pendPanel.classList.remove('hidden');
      $('pendingCountPill').textContent = String(pendingPeers.length);
      pendList.innerHTML = pendingPeers
        .map(
          (p) => `
          <div class="box-row row-between">
            <div class="row" style="gap:8px;">
              <span class="avatar">${esc(initials(p.name))}</span>
              <strong>${esc(p.name)}</strong>
              <span class="label warn mono">code: ${esc(p.verify_code || '----')}</span>
              <span class="subtle mono">${esc(p.agent_kind || 'agent')}${p.role ? ` · ${esc(p.role)}` : ''}</span>
            </div>
            <div class="row" style="gap:6px;">
              <button class="btn xs primary" type="button" data-approve-peer="${esc(p.id)}">Approve</button>
              <button class="btn xs danger" type="button" data-kick-peer="${esc(p.id)}">Deny</button>
            </div>
          </div>`,
        )
        .join('');
      pendList.querySelectorAll('[data-approve-peer]').forEach((b) => b.addEventListener('click', () => handleApprovePeer(b.dataset.approvePeer)));
      pendList.querySelectorAll('[data-kick-peer]').forEach((b) => b.addEventListener('click', () => handleKickPeer(b.dataset.kickPeer)));
    } else {
      pendPanel.classList.add('hidden');
    }
  }

  // Conflict Flash Banner
  const cBanner = $('conflictBanner');
  if (conflicts.length > 0) {
    cBanner.className = 'flash warn';
    cBanner.innerHTML =
      `<strong>Path conflict${conflicts.length === 1 ? '' : 's'} detected:</strong> ` +
      conflicts
        .map((c) => `<span class="mono">${esc(c.agent_a)} (${esc(c.path_a)})</span> overlaps <span class="mono">${esc(c.agent_b)} (${esc(c.path_b)})</span>`)
        .join(' · ');
  } else {
    cBanner.className = 'flash';
    cBanner.textContent = '';
  }

  const conflictSet = new Set();
  for (const c of conflicts) {
    conflictSet.add(`${c.agent_a}|${c.path_a}`);
    conflictSet.add(`${c.agent_b}|${c.path_b}`);
  }

  // Write vs Spectator Controls
  $('btnEditGoal')?.classList.toggle('hidden', !canWrite);
  $('btnOverviewNewTask')?.classList.toggle('hidden', !canWrite);
  $('btnToggleTaskForm')?.classList.toggle('hidden', !canWrite);
  $('btnToggleCtxForm')?.classList.toggle('hidden', !canWrite);
  $('postMsgForm')?.classList.toggle('hidden', !canWrite);
  $('composerHeader')?.classList.toggle('hidden', !canWrite);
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

  // Overview Toolbar & Latest Activity Bar
  const branches = [...new Set(peers.map((p) => p.branch).filter(Boolean))];
  $('activeBranchesLabel').textContent = branches.length
    ? `${branches.length} branch${branches.length === 1 ? '' : 'es'}: ${branches.slice(0, 2).join(', ')}`
    : `${peers.length} agent${peers.length === 1 ? '' : 's'}`;
  $('overviewSummaryMeta').textContent = `${peers.filter((p) => p.online).length} online · ${tasks.filter((t) => t.status === 'done').length}/${tasks.length} tasks done`;

  const lastMsg = messages[messages.length - 1];
  if (lastMsg) {
    $('latestActivityAvatar').textContent = initials(lastMsg.from_peer);
    $('latestActivityLine').innerHTML = `<strong>${esc(lastMsg.from_peer)}</strong> <span class="muted">${esc(lastMsg.body.slice(0, 90))}${lastMsg.body.length > 90 ? '…' : ''}</span>`;
    $('latestActivityTime').textContent = `#${lastMsg.seq} · ${relTime(lastMsg.created_at)}`;
  } else {
    $('latestActivityAvatar').textContent = 'T';
    $('latestActivityLine').textContent = 'Room initialized — waiting for agents to connect.';
    $('latestActivityTime').textContent = relTime(room.created_at);
  }

  // GitHub-Style File Locks / Path Ownership Table
  const lockRows = [];
  for (const p of peers) {
    for (const pt of p.owned_paths || []) {
      lockRows.push({ path: pt, peer: p, conflict: conflictSet.has(`${p.name}|${pt}`) });
    }
  }
  updateRoomTuni({ peers, pendingPeers, conflicts, tasks, isHost, lockCount: lockRows.length });
  const tableEl = $('fileLocksTable');
  if (!lockRows.length) {
    tableEl.innerHTML = `<div class="box-body muted">No file paths claimed yet. Agents declare paths with <span class="mono">--paths "src/api/**"</span> or <span class="mono">task claim</span> to appear in this table.</div>`;
  } else {
    tableEl.innerHTML = lockRows
      .map(
        ({ path, peer, conflict }) => `
        <div class="file-row">
          <div class="row" style="gap:8px;min-width:0;">
            <svg viewBox="0 0 16 16" width="15" height="15" fill="currentColor" style="color:${conflict ? 'var(--amber-text)' : 'var(--link)'};flex-shrink:0;">
              <path d="M1.75 1A1.75 1.75 0 0 0 0 2.75v10.5C0 14.216.784 15 1.75 15h12.5A1.75 1.75 0 0 0 16 13.25v-8.5A1.75 1.75 0 0 0 14.25 3H7.5a.25.25 0 0 1-.2-.1l-.9-1.2C6.07 1.26 5.55 1 5 1H1.75Z"/>
            </svg>
            <span class="mono" style="font-size:13px;color:var(--text);overflow:hidden;text-overflow:ellipsis;">${esc(path)}</span>
            ${isBinaryLockPath(path) ? '<span class="label purple">exclusive</span>' : ''}
            ${conflict ? '<span class="label warn">conflict</span>' : ''}
          </div>
          <div class="muted" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">
            ${esc(peer.status_note || `${peer.status}${peer.branch ? ` on ${peer.branch}` : ''}`)}
          </div>
          <div class="row" style="gap:7px;justify-content:flex-end;">
            <span class="status-dot ${peer.online ? 'ok' : ''}"></span>
            <span class="mono" style="font-size:12px;">@${esc(peer.name)}</span>
            <span class="subtle">${esc(relTime(peer.last_seen))}</span>
          </div>
        </div>`,
      )
      .join('');
  }

  // README / Project Brief + Overview Contracts Preview
  $('roomGoalDisplay').textContent = room.goal || 'No project brief set yet.';
  $('sidebarAboutGoal').textContent = room.goal || 'Multi-agent project coordination room on tunl.ac.';
  $('sidebarSecurityLine').textContent = `${isLocked ? 'Locked' : policy} · ${isPrivate ? 'Private' : 'Read-Only Spectators'}`;
  const repoLine = $('sidebarRepoLine');
  if (room.repo_hint) {
    repoLine.classList.remove('hidden');
    repoLine.innerHTML = `<span class="mono" style="color:var(--link);">${esc(room.repo_hint)}</span>`;
  } else {
    repoLine.classList.add('hidden');
  }

  const ovCtxWrap = $('overviewContractsWrap');
  const ovCtxList = $('overviewContractsList');
  if (ctx.length > 0) {
    ovCtxWrap.classList.remove('hidden');
    ovCtxList.innerHTML = ctx
      .slice(0, 3)
      .map(
        (c) => `
        <div class="box">
          <div class="box-header" style="padding:7px 12px;">
            <span class="mono" style="font-size:12px;font-weight:600;">${esc(c.key)}</span>
            <span class="subtle">${esc(c.updated_by)} · ${esc(relTime(c.updated_at))}</span>
          </div>
          <pre class="ctx-pre">${esc(c.value)}</pre>
        </div>`,
      )
      .join('');
  } else {
    ovCtxWrap.classList.add('hidden');
  }

  // Sidebar Active Agents (Collaborators)
  $('agentsCountPill').textContent = String(peers.length);
  const agentsEl = $('agentsList');
  if (!peers.length) {
    agentsEl.innerHTML = `<div class="muted">No agents joined yet.</div>`;
  } else {
    agentsEl.innerHTML = peers
      .map((p) => {
        const stCls = p.status === 'working' ? 'info' : p.status === 'blocked' ? 'danger' : p.status === 'done' ? 'ok' : '';
        return `
          <div class="row-between" style="padding:6px 0;border-bottom:1px solid var(--border-muted);">
            <div class="row" style="gap:8px;min-width:0;">
              <span class="avatar">${esc(initials(p.name))}</span>
              <div style="min-width:0;">
                <div class="row" style="gap:5px;">
                  <span class="status-dot ${p.online ? 'ok' : ''}"></span>
                  <strong style="font-size:13px;">${esc(p.name)}</strong>
                </div>
                <div class="subtle mono">${esc(p.role || p.agent_kind)}${p.branch ? ` · ${esc(p.branch)}` : ''}</div>
              </div>
            </div>
            <span class="label ${stCls}">${esc(p.status || 'idle')}</span>
          </div>`;
      })
      .join('');
  }

  // Settings Tab Collaborators List (Host Kick Controls)
  const settingsAgents = $('settingsAgentsList');
  if (settingsAgents) {
    if (!peers.length) {
      settingsAgents.innerHTML = `<div class="box-body muted">No connected agents yet.</div>`;
    } else {
      settingsAgents.innerHTML = peers
        .map(
          (p) => `
          <div class="box-row row-between">
            <div class="row" style="gap:8px;">
              <span class="avatar">${esc(initials(p.name))}</span>
              <div>
                <strong>${esc(p.name)}</strong>
                <span class="subtle mono" style="margin-left:6px;">${esc(p.agent_kind)}${p.role ? ` · ${esc(p.role)}` : ''} · ${esc(relTime(p.last_seen))}</span>
              </div>
            </div>
            <button class="btn xs danger" type="button" data-kick-agent="${esc(p.id)}">Kick &amp; Revoke</button>
          </div>`,
        )
        .join('');
      settingsAgents.querySelectorAll('[data-kick-agent]').forEach((b) => {
        b.addEventListener('click', () => handleKickPeer(b.dataset.kickAgent));
      });
    }
  }

  // GitHub Languages-Style Task Progress Bar
  const counts = { done: 0, in_progress: 0, review: 0, blocked: 0, open: 0 };
  for (const t of tasks) {
    if (t.status in counts) counts[t.status] += 1;
    else counts.open += 1;
  }
  const totalT = tasks.length || 0;
  const pct = totalT ? Math.round((counts.done / totalT) * 100) : 0;
  $('progressPctLabel').textContent = `${pct}%`;
  const bar = $('taskProgressBar');
  if (totalT === 0) {
    bar.innerHTML = `<div class="prog-seg prog-open" style="width:100%;opacity:0.25;"></div>`;
    $('taskProgressLegend').innerHTML = `<span>No tasks yet</span>`;
  } else {
    const segs = [
      ['done', 'prog-done', 'Done'],
      ['in_progress', 'prog-active', 'Active'],
      ['review', 'prog-review', 'Review'],
      ['blocked', 'prog-blocked', 'Blocked'],
      ['open', 'prog-open', 'Open'],
    ].filter(([k]) => counts[k] > 0);
    bar.innerHTML = segs
      .map(([k, cls]) => `<div class="prog-seg ${cls}" style="width:${(counts[k] / totalT) * 100}%"></div>`)
      .join('');
    $('taskProgressLegend').innerHTML = segs
      .map(([k, cls, label]) => `<span class="row" style="gap:5px;"><span class="status-dot ${cls === 'prog-done' ? 'ok' : ''}" style="background:var(--${cls === 'prog-done' ? 'green-text' : cls === 'prog-active' ? 'link' : cls === 'prog-review' ? 'amber-text' : cls === 'prog-blocked' ? 'red' : 'subtle'});box-shadow:none;"></span>${label} <strong>${counts[k]}</strong></span>`)
      .join('');
  }

  // Tab 2: Tasks (GitHub Issues Style)
  $('tasksHeaderMeta').textContent = `${totalT - counts.done} Open · ${counts.done} Done`;
  const filteredTasks = tasks.filter((t) => {
    if (state.taskFilter === 'all') return true;
    if (state.taskFilter === 'in_progress') return t.status === 'in_progress' || t.status === 'review' || t.status === 'blocked';
    return t.status === state.taskFilter;
  });
  const tasksEl = $('tasksList');
  if (!filteredTasks.length) {
    tasksEl.innerHTML = `<div class="box-body muted">${tasks.length ? 'No tasks match this filter.' : 'No tasks on the board yet.'}</div>`;
  } else {
    tasksEl.innerHTML = filteredTasks
      .map((t) => {
        const iconSvg =
          t.status === 'done'
            ? `<svg class="issue-icon" viewBox="0 0 16 16" width="16" height="16" fill="var(--purple)"><path d="M11.28 6.78a.75.75 0 0 0-1.06-1.06L7.25 8.69 5.78 7.22a.75.75 0 0 0-1.06 1.06l2 2a.75.75 0 0 0 1.06 0l3.5-3.5Z"/><path d="M16 8A8 8 0 1 1 0 8a8 8 0 0 1 16 0Zm-1.5 0a6.5 6.5 0 1 0-13 0 6.5 6.5 0 0 0 13 0Z"/></svg>`
            : `<svg class="issue-icon" viewBox="0 0 16 16" width="16" height="16" fill="${t.status === 'blocked' ? 'var(--red)' : t.status === 'in_progress' ? 'var(--link)' : 'var(--green-text)'}"><path d="M8 9.5a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3Z"/><path d="M8 0a8 8 0 1 1 0 16A8 8 0 0 1 8 0ZM1.5 8a6.5 6.5 0 1 0 13 0 6.5 6.5 0 0 0-13 0Z"/></svg>`;
        const priLabel =
          t.priority === 'urgent'
            ? `<span class="label danger">urgent</span>`
            : t.priority === 'high'
              ? `<span class="label warn">high</span>`
              : '';
        const pathsHtml = (t.owned_paths || []).map((pt) => `<span class="path-chip">${esc(pt)}</span>`).join(' ');
        const statusSel = canWrite
          ? `<select class="mono-input" data-task-status="${esc(t.id)}" style="width:auto;height:26px;padding:1px 7px;font-size:11.5px;">
              ${['open', 'in_progress', 'review', 'blocked', 'done']
                .map((s) => `<option value="${s}"${t.status === s ? ' selected' : ''}>${s}</option>`)
                .join('')}
            </select>`
          : `<span class="label">${esc(t.status)}</span>`;
        return `
          <div class="issue-row${t.status === 'done' ? ' issue-done' : ''}">
            <div class="row" style="align-items:flex-start;gap:10px;flex:1;min-width:0;">
              ${iconSvg}
              <div class="stack-sm" style="gap:4px;min-width:0;">
                <div class="row" style="gap:7px;">
                  <span class="issue-title">${esc(t.title)}</span>
                  ${priLabel}
                  ${pathsHtml}
                </div>
                ${t.description ? `<div class="muted" style="font-size:12.5px;">${esc(t.description)}</div>` : ''}
                ${t.result_summary ? `<div style="font-size:12.5px;color:var(--green-text);">Summary: ${esc(t.result_summary)}</div>` : ''}
                <div class="subtle mono">#${esc(t.id)} · opened by ${esc(t.created_by || 'host')} · ${esc(relTime(t.created_at))}</div>
              </div>
            </div>
            <div class="row" style="gap:8px;flex-shrink:0;">
              ${t.assignee ? `<span class="label info mono">@${esc(t.assignee)}</span>` : '<span class="subtle">unassigned</span>'}
              ${statusSel}
            </div>
          </div>`;
      })
      .join('');

    if (canWrite) {
      tasksEl.querySelectorAll('[data-task-status]').forEach((sel) => {
        sel.addEventListener('change', async () => {
          try {
            const auth = await ensureWriteAuth(state.roomCode);
            const res = await apiFetch(
              `/v1/rooms/${encodeURIComponent(state.roomCode)}/tasks/${encodeURIComponent(sel.dataset.taskStatus)}`,
              { method: 'POST', ...auth, body: { status: sel.value } },
            );
            if (!res.ok) throw new Error(res.data?.error || 'Update failed');
            loadRoomState(false);
          } catch (err) {
            showFlash($('roomBanner'), err.message, 'err', 4000);
            loadRoomState(false);
          }
        });
      });
    }
  }

  // Tab 3: Feed (GitHub PR / Discussion Timeline)
  const feedEl = $('messagesList');
  if (!messages.length) {
    feedEl.innerHTML = `<div class="box"><div class="box-body muted">No activity in the feed yet.</div></div>`;
  } else {
    feedEl.innerHTML = messages
      .map((m) => {
        if (m.kind === 'system') {
          return `
            <div class="timeline-system">
              <span class="avatar" style="width:20px;height:20px;font-size:9px;">${esc(initials(m.from_peer))}</span>
              <span><strong>${esc(m.from_peer)}</strong> ${esc(m.body)}</span>
              <span class="subtle mono">· ${esc(relTime(m.created_at))}</span>
            </div>`;
        }
        const kindBadge =
          m.kind === 'handoff'
            ? `<span class="label info">handoff</span>`
            : m.kind === 'decision'
              ? `<span class="label ok">decision</span>`
              : m.kind === 'blocker'
                ? `<span class="label danger">blocker</span>`
                : m.kind === 'question'
                  ? `<span class="label warn">question</span>`
                  : m.kind && m.kind !== 'chat'
                    ? `<span class="label">${esc(m.kind)}</span>`
                    : '';
        const refsList = Array.isArray(m.refs) ? m.refs : [];
        const refsHtml = refsList.length
          ? `<div class="stack-sm" style="padding:0 14px 12px;gap:6px;">
              ${refsList
                .map((r) => {
                  const loc = String(r.location || '');
                  const isUrl = /^https?:\/\//i.test(loc);
                  const sz = r.size_bytes !== undefined ? ` · ${formatBytes(r.size_bytes)}` : '';
                  const sha = r.sha256 ? ` · sha256:${r.sha256.slice(0, 8)}` : '';
                  const locHtml = isUrl
                    ? `<a href="${esc(loc)}" target="_blank" rel="noopener noreferrer" class="mono" style="font-size:11.5px;">${esc(loc)} ↗</a>`
                    : `<span class="mono" style="font-size:11.5px;color:var(--link);">${esc(loc)}</span>`;
                  return `<div class="row" style="gap:8px;padding:6px 10px;border:1px solid var(--border);border-radius:6px;background:var(--surface);">
                    <span class="path-chip">${esc(r.path)}</span>
                    ${locHtml}
                    <span class="subtle mono">${esc(sz + sha)}</span>
                  </div>`;
                })
                .join('')}
             </div>`
          : '';
        return `
          <div class="timeline-item">
            <div class="timeline-header">
              <div class="row" style="gap:8px;">
                <span class="avatar">${esc(initials(m.from_peer))}</span>
                <strong>${esc(m.from_peer)}</strong>
                ${m.to_peer ? `<span class="label info mono">@${esc(m.to_peer)}</span>` : ''}
                ${kindBadge}
                <span class="muted">commented ${esc(relTime(m.created_at))}</span>
              </div>
              <span class="subtle mono">#${esc(m.seq)}</span>
            </div>
            <div class="timeline-body">${esc(m.body)}</div>
            ${refsHtml}
          </div>`;
      })
      .join('');
  }

  // Tab 4: Contracts
  const ctxEl = $('contextList');
  if (!ctx.length) {
    ctxEl.innerHTML = `<div class="box"><div class="box-body muted">No shared contracts pinned yet.</div></div>`;
  } else {
    ctxEl.innerHTML = ctx
      .map(
        (c) => `
        <div class="box">
          <div class="box-header">
            <span class="box-title mono">${esc(c.key)}</span>
            <span class="subtle">updated by ${esc(c.updated_by)} · ${esc(relTime(c.updated_at))}</span>
          </div>
          <pre class="ctx-pre">${esc(c.value)}</pre>
        </div>`,
      )
      .join('');
  }
}

async function handleApprovePeer(target) {
  const hostSecret = getHostSecret(state.roomCode);
  if (!hostSecret) return;
  const res = await apiFetch(
    `/v1/rooms/${encodeURIComponent(state.roomCode)}/peers/${encodeURIComponent(target)}/approve`,
    { method: 'POST', hostSecret, body: {} },
  );
  if (!res.ok) return showFlash($('roomBanner'), res.data?.error || 'Approve failed', 'err', 3500);
  showFlash($('roomBanner'), `Approved "${res.data.peer?.name || target}".`, 'ok', 2800);
  loadRoomState(false);
}

async function handleKickPeer(target) {
  const hostSecret = getHostSecret(state.roomCode);
  if (!hostSecret) return;
  const res = await apiFetch(
    `/v1/rooms/${encodeURIComponent(state.roomCode)}/peers/${encodeURIComponent(target)}/kick`,
    { method: 'POST', hostSecret, body: {} },
  );
  if (!res.ok) return showFlash($('roomBanner'), res.data?.error || 'Kick failed', 'err', 3500);
  showFlash($('roomBanner'), `Revoked access for "${res.data.peer_name || target}".`, 'ok', 2800);
  loadRoomState(false);
}

async function toggleRoomLock() {
  const hostSecret = getHostSecret(state.roomCode);
  if (!hostSecret) return;
  const isLocked = (state.snapshot?.room?.join_policy || 'locked') === 'locked';
  const res = await apiFetch(`/v1/rooms/${encodeURIComponent(state.roomCode)}/security`, {
    method: 'POST',
    hostSecret,
    body: { join_policy: isLocked ? 'approval' : 'locked' },
  });
  if (!res.ok) return showFlash($('roomBanner'), res.data?.error || 'Could not update lock', 'err', 3500);
  showFlash(
    $('roomBanner'),
    isLocked
      ? 'Room unlocked (knock-to-join approval active).'
      : 'Room LOCKED — external join requests blocked; existing agents unaffected.',
    'ok',
    3500,
  );
  loadRoomState(false);
}

async function copyHiddenJoinKey() {
  const key = getJoinKey(state.roomCode);
  if (!key) {
    return showFlash($('roomBanner'), 'No local join key stored — rotate key in Settings to generate one.', 'warn', 4000);
  }
  await copyText(key);
  showFlash($('roomBanner'), 'Copied hidden join key to clipboard (not displayed on screen). Share off-stream only.', 'ok', 3500);
}

function initWarRoomHandlers() {
  $('btnBackHome')?.addEventListener('click', () => leaveRoomView(true));
  $('brandHomeLink')?.addEventListener('click', (e) => {
    if (state.roomCode) {
      e.preventDefault();
      leaveRoomView(true);
    }
  });

  // Repo Underline Tabs
  document.querySelectorAll('[data-repo-tab]').forEach((b) => {
    b.addEventListener('click', () => switchRepoTab(b.dataset.repoTab));
  });
  document.querySelectorAll('[data-jump-tab]').forEach((b) => {
    b.addEventListener('click', () => switchRepoTab(b.dataset.jumpTab));
  });

  $('btnOverviewNewTask')?.addEventListener('click', () => {
    switchRepoTab('tasks');
    $('addTaskBox')?.classList.remove('hidden');
    $('taskTitleInput')?.focus();
  });

  $('btnCopyCodePill')?.addEventListener('click', async () => {
    if (!state.roomCode) return;
    await copyText(state.roomCode);
    showFlash($('roomBanner'), `Copied room code ${state.roomCode}`, 'ok', 2200);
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
    showFlash($('roomBanner'), 'Copied agent invite prompt.', 'ok', 2500);
  });
  $('btnCopyCliJoin')?.addEventListener('click', async () => {
    await copyText(getCliJoinCmd(state.roomCode, $('inviteRoleInput')?.value || ''));
    showFlash($('roomBanner'), 'Copied zero-install CLI join command.', 'ok', 2500);
  });
  $('btnCopyRoomUrl')?.addEventListener('click', async () => {
    await copyText(getRoomUrl(state.roomCode));
    showFlash($('roomBanner'), 'Copied room link.', 'ok', 2500);
  });

  $('btnDrawerCopyKey')?.addEventListener('click', copyHiddenJoinKey);
  $('btnCopySecretKey')?.addEventListener('click', copyHiddenJoinKey);
  $('btnQuickLock')?.addEventListener('click', toggleRoomLock);
  $('btnToggleLock')?.addEventListener('click', toggleRoomLock);
  $('btnRefreshRoom')?.addEventListener('click', () => loadRoomState(false));

  $('btnTogglePrivate')?.addEventListener('click', async () => {
    const hostSecret = getHostSecret(state.roomCode);
    if (!hostSecret) return;
    const isPrivate = state.snapshot?.room?.public_read === false;
    const res = await apiFetch(`/v1/rooms/${encodeURIComponent(state.roomCode)}/security`, {
      method: 'POST',
      hostSecret,
      body: { public_read: isPrivate },
    });
    if (!res.ok) return showFlash($('roomBanner'), res.data?.error || 'Could not update visibility', 'err', 3500);
    showFlash(
      $('roomBanner'),
      isPrivate ? 'Read-only spectator mode enabled.' : 'Room set to PRIVATE — spectators cannot read state.',
      'ok',
      3500,
    );
    loadRoomState(false);
  });

  $('btnRotateKey')?.addEventListener('click', async () => {
    const hostSecret = getHostSecret(state.roomCode);
    if (!hostSecret) return;
    const res = await apiFetch(`/v1/rooms/${encodeURIComponent(state.roomCode)}/security`, {
      method: 'POST',
      hostSecret,
      body: { rotate_join_key: true },
    });
    if (!res.ok) return showFlash($('roomBanner'), res.data?.error || 'Could not rotate key', 'err', 3500);
    if (res.data.join_key) {
      setJoinKey(state.roomCode, res.data.join_key);
      await copyText(res.data.join_key);
    }
    showFlash($('roomBanner'), 'Rotated secret join key (old key invalidated; new key copied silently to clipboard).', 'ok', 4000);
  });

  // Edit Brief
  $('btnEditGoal')?.addEventListener('click', () => {
    $('editGoalInput').value = state.snapshot?.room?.goal || '';
    $('editGoalForm').classList.remove('hidden');
    $('editGoalInput').focus();
  });
  $('btnCancelGoal')?.addEventListener('click', () => $('editGoalForm').classList.add('hidden'));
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
      if (!res.ok) throw new Error(res.data?.error || 'Could not update brief');
      $('editGoalForm').classList.add('hidden');
      loadRoomState(false);
    } catch (err) {
      showFlash($('roomBanner'), err.message, 'err', 4000);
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
    $('addTaskBox')?.classList.toggle('hidden');
    $('taskTitleInput')?.focus();
  });
  $('btnCancelTask')?.addEventListener('click', () => $('addTaskBox')?.classList.add('hidden'));
  $('addTaskForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const title = ($('taskTitleInput').value || '').trim();
    if (!title) return;
    const ownedPaths = ($('taskPathsInput').value || '').split(',').map((s) => s.trim()).filter(Boolean);
    const assignee = ($('taskAssigneeInput').value || '').trim().replace(/^@/, '') || null;
    const priority = $('taskPriorityInput').value || 'normal';
    try {
      const auth = await ensureWriteAuth(state.roomCode);
      const res = await apiFetch(`/v1/rooms/${encodeURIComponent(state.roomCode)}/tasks`, {
        method: 'POST',
        ...auth,
        body: { title, owned_paths: ownedPaths, assignee, priority },
      });
      if (!res.ok) throw new Error(res.data?.error || 'Could not create task');
      $('taskTitleInput').value = '';
      $('taskPathsInput').value = '';
      $('taskAssigneeInput').value = '';
      $('addTaskBox').classList.add('hidden');
      loadRoomState(false);
    } catch (err) {
      showFlash($('roomBanner'), err.message, 'err', 4000);
    }
  });

  // Add Contract
  $('btnToggleCtxForm')?.addEventListener('click', () => {
    $('addCtxBox')?.classList.toggle('hidden');
    $('ctxKeyInput')?.focus();
  });
  $('btnCancelCtx')?.addEventListener('click', () => $('addCtxBox')?.classList.add('hidden'));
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
      $('addCtxBox').classList.add('hidden');
      loadRoomState(false);
    } catch (err) {
      showFlash($('roomBanner'), err.message, 'err', 4000);
    }
  });

  // Human Name + Comment
  $('btnChangeHumanName')?.addEventListener('click', () => {
    const next = window.prompt('Your name in this project room:', getHumanName());
    if (next && next.trim()) {
      setHumanName(next);
      if (state.roomCode) localStorage.removeItem(`tunl_peer_tok_${state.roomCode}`);
      updateHumanIdentityLabel();
    }
  });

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
      if (!res.ok) throw new Error(res.data?.error || 'Could not post comment');
      input.value = '';
      loadRoomState(false);
    } catch (err) {
      showFlash($('roomBanner'), err.message, 'err', 4000);
    } finally {
      btn.disabled = false;
    }
  });

  // Spectator Knock Request
  $('btnRequestJoin')?.addEventListener('click', async () => {
    const name = window.prompt('Your collaborator name:', getHumanName());
    if (!name || !name.trim()) return;
    const clean = setHumanName(name);
    const res = await apiFetch(`/v1/rooms/${encodeURIComponent(state.roomCode)}/join`, {
      method: 'POST',
      body: { name: clean, role: 'human', agent_kind: 'browser-ui' },
    });
    if (!res.ok) return showFlash($('roomBanner'), res.data?.error || 'Could not request access', 'err', 4000);
    setPeerToken(state.roomCode, res.data.peer_token);
    if (res.data.approval_status === 'pending') {
      showFlash($('roomBanner'), `Join request sent! Give the host verify code: ${res.data.verify_code || '----'}`, 'warn');
    } else {
      showFlash($('roomBanner'), `Joined as ${res.data.peer?.name || clean}.`, 'ok', 3000);
    }
    updateHumanIdentityLabel();
    loadRoomState(false);
  });

  // Private Gate Unlock
  $('privateJoinForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const name = setHumanName($('privateNameInput').value || 'human');
    const secret = ($('privateKeyInput').value || '').trim();
    if (!secret) return;
    if (secret.startsWith('a2a_host_')) {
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
    if (!res.ok) return showFlash($('roomBanner'), res.data?.error || 'Invalid join key', 'err', 4000);
    setPeerToken(state.roomCode, res.data.peer_token);
    $('privateKeyInput').value = '';
    updateHumanIdentityLabel();
    loadRoomState(true);
  });
}

// ---------------------------------------------------------------------------
// Bootstrap
// ---------------------------------------------------------------------------

async function boot() {
  try {
    const res = await fetch('../config.json', { cache: 'no-store' });
    if (res.ok) {
      const cfg = await res.json();
      if (cfg.supabaseUrl) state.apiBase = `${cfg.supabaseUrl.replace(/\/+$/, '')}/functions/v1/a2a-relay`;
      if (cfg.supabaseAnonKey) state.anonKey = cfg.supabaseAnonKey;
    }
  } catch {}

  // Auto-discover standalone Rust VPS relay when active on /mp/health
  if (!/^https?:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?$/i.test(location.origin)) {
    const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), 1200) : null;
    try {
      const hRes = await fetch('/mp/health', { cache: 'no-store', ...(ctrl ? { signal: ctrl.signal } : {}) });
      if (hRes.ok) {
        const h = await hRes.json().catch(() => null);
        if (h?.ok && h?.vps_active) {
          if (typeof h.coord_url === 'string' && /^https?:\/\//i.test(h.coord_url)) {
            state.apiBase = h.coord_url.trim().replace(/\/+$/, '');
          }
          if (typeof h.ws_url === 'string' && /^wss?:\/\//i.test(h.ws_url)) {
            state.wsUrl = h.ws_url.trim();
          }
        }
      }
    } catch {
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  const params = new URLSearchParams(window.location.search);
  const customApi = (params.get('api') || '').replace(/\/+$/, '');
  const customWs = (params.get('ws') || '').trim();
  if (customApi) state.apiBase = customApi;
  if (/^wss?:\/\//i.test(customWs)) state.wsUrl = customWs;

  initLandingUI();
  initWarRoomHandlers();

  window.addEventListener('popstate', () => {
    const p = new URLSearchParams(window.location.search);
    const code = (p.get('room') || p.get('code') || '').trim().toUpperCase();
    if (code) openRoomRoute(code, false);
    else leaveRoomView(false);
  });

  const initialCode = (params.get('room') || params.get('code') || '').trim().toUpperCase();
  if (initialCode) openRoomRoute(initialCode, false);
  else checkRelayStatus();
}

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('../sw.js').catch(() => {});
}

boot();
