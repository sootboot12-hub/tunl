import {
  cleanRoomCode,
  randomRoomCode,
  generateHostIdentity,
} from './live/shared.js';
import {
  PROVIDERS,
  getProviderMeta,
  fetchProviderModels,
} from './live/providers.js';

const STORAGE_KEY = 'tunl_live_host_v1';
const $ = (id) => document.getElementById(id);

// Preserve legacy tunl.ac/?room=CODE Agent Coordination room links transparently
const urlParams = new URLSearchParams(location.search);
if (urlParams.get('room') && !urlParams.get('pk')) {
  location.replace(`./rooms/${location.search}${location.hash}`);
}

function loadSaved() {
  try {
    return JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}');
  } catch {
    return {};
  }
}

let saved = loadSaved();
let selectedProvider = PROVIDERS[saved.aiProvider] ? saved.aiProvider : 'gemini';

function setStatus(msg, isError = false) {
  const el = $('form-status');
  el.textContent = msg;
  el.classList.toggle('error', isError);
}

function fillModels(models) {
  const dl = $('model-options');
  dl.innerHTML = '';
  for (const id of models) {
    const opt = document.createElement('option');
    opt.value = id;
    dl.appendChild(opt);
  }
}

function applyProviderUi(providerId, resetModel = false) {
  selectedProvider = PROVIDERS[providerId] ? providerId : 'gemini';
  const meta = getProviderMeta(selectedProvider);

  for (const btn of document.querySelectorAll('.prov-btn')) {
    btn.classList.toggle('active', btn.dataset.provider === selectedProvider);
  }

  $('key-label').textContent = `${meta.name} API Key`;
  $('key-help-link').href = meta.keyUrl;
  $('key-hint').textContent = `${meta.keyHint} · Stored only in your browser's localStorage.`;
  $('ai-key').placeholder = `${meta.keyPlaceholder} (leave blank for free Demo Mode)`;
  fillModels(meta.models);

  if (resetModel || !$('ai-model').value.trim()) {
    $('ai-model').value = meta.defaultModel;
  }
}

function hydrateFromSaved() {
  saved = loadSaved();
  applyProviderUi(selectedProvider, false);

  if (saved.twitchChannel) $('twitch-channel').value = saved.twitchChannel;
  if (saved.aiModel || saved.geminiModel) {
    $('ai-model').value = saved.aiModel || saved.geminiModel;
  }
  const hasSavedKey = Boolean(saved.aiApiKey || saved.geminiApiKey);
  $('key-saved-tag').classList.toggle('hidden', !hasSavedKey);

  if (saved.commandPrefix) $('cmd-prefix').value = saved.commandPrefix;
  if (saved.cooldownSeconds !== undefined) $('cooldown').value = saved.cooldownSeconds;
  if (saved.allowedRole) $('allowed-role').value = saved.allowedRole;
  if (saved.renderStrategy) {
    $('build-style').value = saved.renderStrategy;
    $('instant-patch').checked = saved.renderStrategy === 'auto';
  }
  if (typeof saved.approvalMode === 'boolean') $('approval-mode').checked = saved.approvalMode;
  if (typeof saved.turboMode === 'boolean') $('turbo-mode').checked = saved.turboMode;
  if (saved.roomCode) $('room-code').value = saved.roomCode;
  if (saved.botUsername) $('bot-user').value = saved.botUsername;
  if (Array.isArray(saved.blockedWords)) $('blocked-words').value = saved.blockedWords.join(', ');
  if (Array.isArray(saved.bannedUsers)) $('banned-users').value = saved.bannedUsers.join(', ');

  // Show Resume Bar if user already created a signed room on this browser
  if (saved.roomCode && saved.publicKeyB64) {
    const stageUrl = new URL(
      `./live/?room=${encodeURIComponent(saved.roomCode)}&pk=${encodeURIComponent(saved.publicKeyB64)}`,
      location.href,
    ).href;
    $('resume-room-code').textContent = saved.roomCode;
    $('resume-channel').textContent = saved.twitchChannel ? `· #${saved.twitchChannel}` : '';
    $('resume-stage-link').href = stageUrl;
    $('resume-bar').classList.remove('hidden');
    $('btn-copy-resume').onclick = () => {
      navigator.clipboard?.writeText(stageUrl);
      $('btn-copy-resume').textContent = 'Copied!';
      setTimeout(() => { $('btn-copy-resume').textContent = 'Copy Stage URL'; }, 1800);
    };
  }
}

async function saveAndLaunch({ forceDemo = false } = {}) {
  try {
    setStatus('Preparing your ECDSA-signed Twitch live stage...');
    const current = loadSaved();

    let privateJwk = current.privateJwk;
    let publicKeyB64 = current.publicKeyB64;
    if (!privateJwk || !publicKeyB64) {
      const id = await generateHostIdentity();
      privateJwk = id.privateJwk;
      publicKeyB64 = id.publicKeyB64;
    }

    const roomCode = cleanRoomCode($('room-code').value) || cleanRoomCode(current.roomCode) || randomRoomCode();
    const twitchChannel = $('twitch-channel').value.trim().toLowerCase().replace(/^#/, '');
    const typedKey = $('ai-key').value.trim();
    const apiKey = typedKey || current.aiApiKey || current.geminiApiKey || '';
    const model = $('ai-model').value.trim() || getProviderMeta(selectedProvider).defaultModel;

    const splitCsv = (raw) => String(raw || '').split(/[\n,]+/).map((s) => s.trim()).filter(Boolean);

    const strategy = $('instant-patch').checked
      ? 'auto'
      : ($('build-style').value === 'auto' ? 'iterative' : $('build-style').value);

    const nextConfig = {
      ...current,
      roomCode,
      privateJwk,
      publicKeyB64,
      twitchChannel,
      aiProvider: selectedProvider,
      aiApiKey: apiKey,
      aiModel: model,
      geminiApiKey: apiKey,
      geminiModel: model,
      commandPrefix: $('cmd-prefix').value.trim() || '!prompt',
      cooldownSeconds: Math.max(0, Math.min(600, Number($('cooldown').value) || 0)),
      allowedRole: $('allowed-role').value || 'everyone',
      renderStrategy: strategy,
      approvalMode: $('approval-mode').checked,
      turboMode: $('turbo-mode').checked,
      demoMode: forceDemo || !apiKey,
      botUsername: $('bot-user').value.trim().toLowerCase(),
      botOauth: $('bot-oauth').value.trim() || current.botOauth || '',
      replyInChat: true,
      blockedWords: splitCsv($('blocked-words').value),
      bannedUsers: splitCsv($('banned-users').value).map((u) => u.toLowerCase()),
    };

    localStorage.setItem(STORAGE_KEY, JSON.stringify(nextConfig));
    location.href = './live/host.html?launched=1';
  } catch (err) {
    setStatus(`Could not launch: ${err.message}`, true);
  }
}

// Wire form controls
$('provider-tabs').addEventListener('click', (ev) => {
  const btn = ev.target.closest('.prov-btn');
  if (!btn) return;
  applyProviderUi(btn.dataset.provider, true);
});

$('btn-toggle-key').addEventListener('click', () => {
  const inp = $('ai-key');
  const showing = inp.type === 'text';
  inp.type = showing ? 'password' : 'text';
  $('btn-toggle-key').textContent = showing ? 'Show' : 'Hide';
});

$('instant-patch').addEventListener('change', () => {
  if ($('instant-patch').checked) {
    $('build-style').value = 'auto';
  } else if ($('build-style').value === 'auto') {
    $('build-style').value = 'iterative';
  }
});

$('build-style').addEventListener('change', () => {
  $('instant-patch').checked = $('build-style').value === 'auto';
});

$('btn-fetch-models').addEventListener('click', async () => {
  const key = $('ai-key').value.trim() || saved.aiApiKey || saved.geminiApiKey || '';
  try {
    setStatus(`Fetching ${getProviderMeta(selectedProvider).name} models...`);
    const models = await fetchProviderModels(selectedProvider, key);
    fillModels(models);
    if (models.length && !$('ai-model').value.trim()) $('ai-model').value = models[0];
    setStatus(`Loaded ${models.length} models!`);
  } catch (err) {
    setStatus(err.message, true);
  }
});

$('launch-form').addEventListener('submit', (ev) => {
  ev.preventDefault();
  saveAndLaunch({ forceDemo: false });
});

$('btn-demo').addEventListener('click', () => {
  saveAndLaunch({ forceDemo: true });
});

// Subtle animated cyber-grid + constellation backdrop
function bootBackdrop() {
  const canvas = $('bg-canvas');
  const ctx = canvas?.getContext('2d');
  if (!ctx) return;
  let W = 0, H = 0;
  function rs() { W = canvas.width = innerWidth; H = canvas.height = innerHeight; }
  rs();
  addEventListener('resize', rs);

  const pts = Array.from({ length: 55 }, () => ({
    x: Math.random() * W,
    y: Math.random() * H,
    vx: (Math.random() - 0.5) * 0.35,
    vy: (Math.random() - 0.5) * 0.35,
    r: 1 + Math.random() * 1.8,
    hue: Math.random() > 0.5 ? 266 : 198,
  }));

  function loop() {
    ctx.clearRect(0, 0, W, H);
    for (let i = 0; i < pts.length; i++) {
      const p = pts[i];
      p.x += p.vx; p.y += p.vy;
      if (p.x < 0) p.x = W; if (p.x > W) p.x = 0;
      if (p.y < 0) p.y = H; if (p.y > H) p.y = 0;
      ctx.beginPath();
      ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2);
      ctx.fillStyle = `hsla(${p.hue}, 90%, 72%, 0.55)`;
      ctx.fill();
      for (let j = i + 1; j < pts.length; j++) {
        const q = pts[j];
        const d = Math.hypot(p.x - q.x, p.y - q.y);
        if (d < 130) {
          ctx.strokeStyle = `rgba(145, 70, 255, ${(1 - d / 130) * 0.14})`;
          ctx.beginPath(); ctx.moveTo(p.x, p.y); ctx.lineTo(q.x, q.y); ctx.stroke();
        }
      }
    }
    requestAnimationFrame(loop);
  }
  loop();
}

hydrateFromSaved();
bootBackdrop();
