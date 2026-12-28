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

// Preserve legacy tunl.ac/?room=CODE Agent Coordination room links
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
  $('ai-provider').value = selectedProvider;
  $('key-help-link').href = meta.keyUrl;
  $('ai-key').placeholder = meta.keyPlaceholder;
  fillModels(meta.models);

  if (resetModel || !$('ai-model').value.trim()) {
    $('ai-model').value = meta.defaultModel;
  }
}

function hydrateFromSaved() {
  saved = loadSaved();
  applyProviderUi(selectedProvider, false);

  if (saved.twitchChannel) $('twitch-channel').value = saved.twitchChannel;
  if (saved.aiModel || saved.geminiModel) $('ai-model').value = saved.aiModel || saved.geminiModel;

  const hasSavedKey = Boolean(saved.aiApiKey || saved.geminiApiKey);
  $('key-saved-tag').classList.toggle('hidden', !hasSavedKey);

  if (saved.commandPrefix) $('cmd-prefix').value = saved.commandPrefix;
  if (saved.cooldownSeconds !== undefined) $('cooldown').value = saved.cooldownSeconds;
  if (saved.allowedRole) $('allowed-role').value = saved.allowedRole;
  if (saved.renderStrategy) $('build-style').value = saved.renderStrategy;
  if (typeof saved.approvalMode === 'boolean') $('approval-mode').checked = saved.approvalMode;
  if (typeof saved.turboMode === 'boolean') $('turbo-mode').checked = saved.turboMode;
  if (saved.roomCode) $('room-code').value = saved.roomCode;
  if (saved.botUsername) $('bot-user').value = saved.botUsername;
  if (Array.isArray(saved.blockedWords)) $('blocked-words').value = saved.blockedWords.join(', ');
  if (Array.isArray(saved.bannedUsers)) $('banned-users').value = saved.bannedUsers.join(', ');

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
      $('btn-copy-resume').textContent = 'Copied';
      setTimeout(() => { $('btn-copy-resume').textContent = 'Copy link'; }, 1500);
    };
  }
}

async function saveAndLaunch({ forceDemo = false } = {}) {
  try {
    setStatus('Opening studio...');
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
      renderStrategy: $('build-style').value || 'auto',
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
    setStatus(err.message, true);
  }
}

$('ai-provider').addEventListener('change', () => {
  applyProviderUi($('ai-provider').value, true);
});

$('btn-toggle-key').addEventListener('click', () => {
  const inp = $('ai-key');
  const showing = inp.type === 'text';
  inp.type = showing ? 'password' : 'text';
  $('btn-toggle-key').textContent = showing ? 'Show' : 'Hide';
});

$('btn-fetch-models').addEventListener('click', async () => {
  const key = $('ai-key').value.trim() || saved.aiApiKey || saved.geminiApiKey || '';
  try {
    setStatus('Loading models...');
    const models = await fetchProviderModels(selectedProvider, key);
    fillModels(models);
    if (models.length && !$('ai-model').value.trim()) $('ai-model').value = models[0];
    setStatus(`Loaded ${models.length} models.`);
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

hydrateFromSaved();
