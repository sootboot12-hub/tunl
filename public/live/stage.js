import {
  cleanRoomCode,
  importHostPublicKey,
  verifyHostPacket,
  sanitizeGeneratedHtml,
  sanitizePatch,
  TunlLiveTransport,
  buildStarterHtml,
} from './shared.js';

const $ = (id) => document.getElementById(id);

const params = new URLSearchParams(location.search);
const roomCode = cleanRoomCode(params.get('room'));
const pkParam = (params.get('pk') || '').trim();
const hideHudInitial = params.get('hud') === '0';

// Landing view if no room code provided
if (!roomCode) {
  $('landing').classList.remove('hidden');
  $('join-form').addEventListener('submit', (ev) => {
    ev.preventDefault();
    const raw = $('join-room').value.trim();
    if (!raw) return;
    // Allow pasting full stage URL into the room field
    if (raw.startsWith('http://') || raw.startsWith('https://')) {
      try {
        const u = new URL(raw);
        if (u.searchParams.get('room')) {
          location.href = `./?room=${encodeURIComponent(u.searchParams.get('room'))}&pk=${encodeURIComponent(u.searchParams.get('pk') || '')}`;
          return;
        }
      } catch {}
    }
    const code = cleanRoomCode(raw);
    const pk = $('join-pk').value.trim();
    location.href = `./?room=${encodeURIComponent(code)}${pk ? `&pk=${encodeURIComponent(pk)}` : ''}`;
  });
} else {
  bootStage(roomCode, pkParam);
}

async function bootStage(room, pkB64) {
  $('stage-layout').classList.remove('hidden');
  $('room-code-pill').textContent = room;

  if (hideHudInitial) {
    $('hud').classList.add('hidden');
    $('show-hud-btn').classList.remove('hidden');
  }

  $('btn-hide-hud').addEventListener('click', () => {
    $('hud').classList.add('hidden');
    $('show-hud-btn').classList.remove('hidden');
  });
  $('show-hud-btn').addEventListener('click', () => {
    $('hud').classList.remove('hidden');
    $('show-hud-btn').classList.add('hidden');
  });

  // Import Host public key for strict ECDSA signature verification
  let hostPublicKey = null;
  if (pkB64) {
    try {
      hostPublicKey = await importHostPublicKey(pkB64);
      $('verify-pill').textContent = 'Verified Host';
      $('verify-pill').className = 'mini-pill ok';
    } catch {
      $('verify-pill').textContent = 'Invalid Host Key';
      $('verify-pill').className = 'mini-pill warn';
    }
  } else {
    $('verify-pill').textContent = 'No pk (Unsigned)';
    $('verify-pill').className = 'mini-pill warn';
  }

  // Double-buffered seamless iframe renderer
  const frames = [$('frame-a'), $('frame-b')];
  let activeIdx = 0;
  let currentVersion = -1;
  let swapToken = 0;
  let toastTimer = null;
  let buildTimerInt = null;
  let buildStartTs = 0;
  let syncRetryTimer = null;
  let hasSynced = false;

  function showToast(text, style = '') {
    const el = $('toast');
    el.textContent = text;
    el.className = `toast${style ? ' ' + style : ''}`;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add('hidden'), 4200);
  }

  function renderFullHtmlSeamless(rawHtml, version) {
    const token = ++swapToken;
    const safeHtml = sanitizeGeneratedHtml(rawHtml);
    const backIdx = 1 - activeIdx;
    const front = frames[activeIdx];
    const back = frames[backIdx];

    back.onload = () => {
      if (token !== swapToken) return;
      // Wait 1 animation frame so back-buffer paints its first pixel before swapping
      requestAnimationFrame(() => {
        if (token !== swapToken) return;
        back.classList.add('active');
        front.classList.remove('active');
        activeIdx = backIdx;
        currentVersion = version;
        // Free old iframe's animation loops after crossfade completes
        setTimeout(() => {
          if (activeIdx === backIdx) front.srcdoc = '';
        }, 220);
      });
    };

    back.srcdoc = safeHtml;
  }

  function applyInstantHotPatch({ css, js, version, baseVersion, fallbackHtml }) {
    // If our active iframe is already on the expected base version, patch LIVE in 0ms without reload!
    if (currentVersion === baseVersion && frames[activeIdx].contentWindow) {
      const clean = sanitizePatch({ css, js });
      frames[activeIdx].contentWindow.postMessage(
        { type: 'tunl_live_patch', css: clean.css, js: clean.js, version },
        '*',
      );
      currentVersion = version;
      $('render-kind-pill').textContent = 'INSTANT PATCH';
      $('render-kind-pill').className = 'mini-pill cyan';
      return true;
    }

    // Late joiner or version mismatch -> seamless full swap with merged HTML
    if (fallbackHtml) {
      renderFullHtmlSeamless(fallbackHtml, version);
      $('render-kind-pill').textContent = 'SEAMLESS SWAP';
      $('render-kind-pill').className = 'mini-pill ok';
      return true;
    }
    return false;
  }

  // Paint starter canvas immediately so stream never starts blank
  renderFullHtmlSeamless(buildStarterHtml('!prompt'), 0);

  function renderMeta(meta) {
    if (!meta) return;
    $('version-badge').textContent = `v${meta.version}`;
    $('current-author').textContent = `@${meta.author}`;
    $('current-author').style.color = meta.authorColor || '#c4b5fd';
    $('current-prompt').textContent = meta.prompt || '';
    $('current-summary').textContent = meta.summary || '';
  }

  function renderQueue(data) {
    $('pause-pill').classList.toggle('hidden', !data.paused);
    const items = data.queue || [];
    const pending = data.pendingCount || 0;
    $('queue-count').textContent = pending > 0 ? `${items.length} (+${pending})` : String(items.length);

    const list = $('queue-list');
    list.innerHTML = '';
    if (items.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'empty-note';
      empty.textContent = pending > 0
        ? `${pending} prompt(s) awaiting host approval`
        : 'Queue is empty — chat can prompt anytime!';
      list.appendChild(empty);
      return;
    }

    items.forEach((item, idx) => {
      const row = document.createElement('div');
      row.className = 'queue-item';
      const num = document.createElement('span');
      num.className = 'queue-num';
      num.textContent = `#${idx + 1}`;
      const body = document.createElement('div');
      body.className = 'queue-body';
      const user = document.createElement('div');
      user.className = 'queue-user';
      user.textContent = `@${item.author}`;
      user.style.color = item.authorColor || '#a78bfa';
      const text = document.createElement('div');
      text.className = 'queue-text';
      text.textContent = item.prompt;
      body.append(user, text);
      row.append(num, body);
      list.appendChild(row);
    });
  }

  function appendChat(msg) {
    const list = $('chat-list');
    const row = document.createElement('div');
    row.className = `chat-row ${msg.kind || 'chat'}`;
    const user = document.createElement('span');
    user.className = 'chat-user';
    user.textContent = msg.displayName || msg.username || 'viewer';
    user.style.color = msg.color || '#a78bfa';
    const text = document.createElement('span');
    text.textContent = msg.message || '';
    row.append(user, text);
    if (msg.note) {
      const note = document.createElement('span');
      note.className = 'chat-note';
      note.textContent = msg.note;
      row.appendChild(note);
    }
    list.appendChild(row);
    while (list.children.length > 36) list.removeChild(list.firstChild);
    list.scrollTop = list.scrollHeight;
  }

  function renderBuildOverlay(build) {
    if (!build) {
      $('build-overlay').classList.add('hidden');
      clearInterval(buildTimerInt);
      buildTimerInt = null;
      return;
    }
    $('build-overlay').classList.remove('hidden');
    $('build-title').textContent = build.modeHint === 'patch' ? 'HOT-PATCHING LIVE' : 'GEMINI IS CODING LIVE';
    $('build-author').textContent = `@${build.author}`;
    $('build-author').style.color = build.authorColor || '#e9d5ff';
    $('build-prompt').textContent = build.prompt || '';
    $('build-summary').textContent = build.summary || 'Streaming directly to stage...';
    $('build-code').textContent = build.preview || '';
    $('build-bytes').textContent = `${((build.chars || 0) / 1024).toFixed(1)} KB`;

    if (buildStartTs !== build.startedAt) {
      buildStartTs = build.startedAt || Date.now();
      clearInterval(buildTimerInt);
      buildTimerInt = setInterval(() => {
        $('build-timer').textContent = `${((Date.now() - buildStartTs) / 1000).toFixed(1)}s`;
      }, 100);
    }
  }

  function renderHeader(info) {
    if (!info) return;
    if (info.commandPrefix) {
      $('cmd-prefix').textContent = info.commandPrefix === '*' ? '(any chat)' : info.commandPrefix;
    }
    if (info.twitchChannel) {
      $('channel-label').textContent = `#${info.twitchChannel}`;
    } else if (info.roomCode) {
      $('channel-label').textContent = info.roomCode;
    }
  }

  async function handleSignedHostEvent(packet, via) {
    let envelope = null;
    if (hostPublicKey) {
      envelope = await verifyHostPacket(hostPublicKey, packet);
      if (!envelope) return; // Drop unverified / forged message!
    } else if (!pkB64 && packet?.body) {
      try { envelope = JSON.parse(packet.body); } catch { return; }
    }
    if (!envelope) return;

    const latencyMs = Math.max(0, Date.now() - (envelope.ts || Date.now()));
    $('transport-pill').textContent = via === 'local' ? 'LOCAL <1ms' : `WS ${Math.min(latencyMs, 9999)}ms`;

    const { type, payload } = envelope;

    if (type === 'state_sync') {
      hasSynced = true;
      clearInterval(syncRetryTimer);
      renderHeader(payload.info);
      renderQueue(payload);
      renderBuildOverlay(payload.activeBuild);
      if (payload.currentMeta) renderMeta(payload.currentMeta);
      if (payload.html && payload.currentVersion !== currentVersion) {
        renderFullHtmlSeamless(payload.html, payload.currentVersion);
        $('render-kind-pill').textContent = 'SYNCED';
      }
      if (Array.isArray(payload.chat)) {
        $('chat-list').innerHTML = '';
        payload.chat.forEach(appendChat);
      }
      return;
    }

    if (type === 'info') {
      renderHeader(payload);
      return;
    }

    if (type === 'chat') {
      appendChat(payload);
      return;
    }

    if (type === 'queue') {
      renderQueue(payload);
      return;
    }

    if (type === 'build_start' || type === 'build_progress') {
      renderBuildOverlay(payload);
      return;
    }

    if (type === 'build_error') {
      renderBuildOverlay(null);
      showToast(payload.aborted ? 'Build skipped' : `Build error: ${payload.error}`, 'error');
      return;
    }

    if (type === 'render_patch') {
      renderBuildOverlay(null);
      renderMeta(payload.meta);
      applyInstantHotPatch({
        css: payload.css,
        js: payload.js,
        version: payload.meta.version,
        baseVersion: payload.baseVersion,
        fallbackHtml: payload.html,
      });
      showToast(`INSTANT PATCH v${payload.meta.version} — @${payload.meta.author}: ${payload.meta.summary}`, 'patch');
      return;
    }

    if (type === 'render_full') {
      renderBuildOverlay(null);
      renderMeta(payload.meta);
      renderFullHtmlSeamless(payload.html, payload.meta.version);
      $('render-kind-pill').textContent = 'SEAMLESS SWAP';
      $('render-kind-pill').className = 'mini-pill ok';
      showToast(`v${payload.meta.version} LIVE — @${payload.meta.author}: ${payload.meta.summary}`);
    }
  }

  const transport = new TunlLiveTransport({
    roomCode: room,
    onStatus(st) {
      $('ws-dot').className = `status-dot ${st}`;
      if (st === 'connected') {
        requestSync();
      }
    },
    onMessage(msg, via) {
      if (msg && msg.signed) {
        handleSignedHostEvent(msg.signed, via);
      }
    },
  });

  function requestSync() {
    transport.send({ type: 'sync_req', room });
  }

  $('btn-sync').addEventListener('click', () => {
    requestSync();
    showToast('Requested live snapshot from Host...');
  });

  // Forward sandbox runtime errors back to Host if needed
  window.addEventListener('message', (ev) => {
    if (ev.data?.type === 'tunl_sandbox_error') {
      transport.send({ type: 'viewer_sandbox_error', message: ev.data.message, version: currentVersion });
    }
  });

  transport.connect();
  // Immediate local BroadcastChannel sync + gentle retry until first Host snapshot arrives
  requestSync();
  syncRetryTimer = setInterval(() => {
    if (!hasSynced) requestSync();
    else clearInterval(syncRetryTimer);
  }, 2500);
}
