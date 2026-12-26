// tunl.ac — Clean Developer UI Controller
// Live health check, Multiplayer instruction copy, QR Agent Relay, and PostPay UPI Tasks.

const params = new URLSearchParams(window.location.search);
const customApi = (params.get('api') || '').replace(/\/+$/, '');

let supabaseUrl = '';
let supabaseAnonKey = '';
let relayBase = customApi;
let sbClient = null;
let currentUser = null;
let currentProfile = null;
let accessToken = '';

let currentCode = (params.get('code') || localStorage.getItem('tunl_last_code') || '').trim().toUpperCase();
let hostSecret = currentCode ? (localStorage.getItem(`a2a_secret_${currentCode}`) || '') : '';
let peerToken = currentCode ? (localStorage.getItem(`a2a_peer_token_${currentCode}`) || '') : '';
let peerName = localStorage.getItem('tunl_viewer_name') || '';

let realtimeSub = null;
let realtimeCode = '';
let viewerPrompts = [];
let liveCampaigns = [];
const selectedNetworks = new Map();

function esc(s) {
  return String(s ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function showMsg(el, msg, ok = true) {
  if (!el) return;
  el.className = `notice ${ok ? 'ok' : 'err'}`;
  el.textContent = msg;
}

function clearMsg(el) {
  if (!el) return;
  el.className = 'notice';
  el.textContent = '';
}

function flashButtonLabel(btn, tempText) {
  if (!btn) return;
  const span = btn.querySelector('span') || btn;
  const orig = span.textContent;
  span.textContent = tempText;
  setTimeout(() => { span.textContent = orig; }, 1600);
}

function extractFirstUrl(text) {
  const m = String(text || '').match(/https?:\/\/[^\s"'<>)\]]+/i);
  return m ? m[0].replace(/[.,;!?]+$/, '') : null;
}

const chatgptUrl = (p) => `https://chatgpt.com/?q=${encodeURIComponent(p.slice(0, 3500))}`;
const claudeUrl = (p) => `https://claude.ai/new?q=${encodeURIComponent(p.slice(0, 3500))}`;

async function loadConfig() {
  try {
    const res = await fetch('./config.json', { cache: 'no-store' });
    if (res.ok) {
      const cfg = await res.json();
      supabaseUrl = (cfg.supabaseUrl || '').replace(/\/+$/, '');
      supabaseAnonKey = cfg.supabaseAnonKey || '';
    }
  } catch {}
  if (!relayBase && supabaseUrl) relayBase = `${supabaseUrl}/functions/v1/a2a-relay`;
  if (window.supabase && supabaseUrl && supabaseAnonKey) {
    sbClient = window.supabase.createClient(supabaseUrl, supabaseAnonKey, {
      auth: { persistSession: true, autoRefreshToken: true },
    });
    const { data } = await sbClient.auth.getSession();
    await syncSession(data?.session || null);
  }
}

async function checkRelayHealth() {
  const dot = document.getElementById('relayHealthDot');
  const txt = document.getElementById('relayHealthText');
  if (!relayBase) return;
  const t0 = performance.now();
  try {
    const [healthRes, statsRes] = await Promise.all([
      relayFetch('/v1/health'),
      supabaseUrl && supabaseAnonKey
        ? fetch(`${supabaseUrl}/functions/v1/mp-gate/v1/stats`, {
            headers: { apikey: supabaseAnonKey },
          }).then((r) => (r.ok ? r.json() : null)).catch(() => null)
        : Promise.resolve(null),
    ]);
    const ms = Math.round(performance.now() - t0);
    if (healthRes.ok && healthRes.data?.ok) {
      dot.className = 'status-dot ok';
      const extra = statsRes && statsRes.ok
        ? ` · ${statsRes.games_count} game${statsRes.games_count === 1 ? '' : 's'} · ${statsRes.active_players} online`
        : '';
      txt.textContent = `Realtime relay operational · ${ms} ms${extra}`;
    } else {
      txt.textContent = 'Relay status degraded';
    }
  } catch {
    txt.textContent = 'Relay unreachable';
  }
}

async function syncSession(sess) {
  const user = sess?.user || null;
  const isTunl = Boolean(
    user && !user.is_anonymous && String(user.email || '').toLowerCase().endsWith('@u.tunl.ac')
  );
  currentUser = isTunl ? user : null;
  accessToken = isTunl ? sess.access_token : '';
  currentProfile = null;
  if (currentUser && sbClient) {
    const { data } = await sbClient
      .schema('tunl')
      .from('poster_profiles')
      .select('*')
      .eq('user_id', currentUser.id)
      .maybeSingle();
    currentProfile = data || null;
  }
  const btn = document.getElementById('btnAuthOpen');
  if (currentUser) {
    const uname = currentUser.user_metadata?.username || currentUser.email.split('@')[0];
    btn.textContent = currentProfile?.upi_id ? `@${uname}` : `@${uname} · Add UPI`;
    document.getElementById('authLoggedOut').style.display = 'none';
    document.getElementById('authLoggedIn').style.display = 'flex';
    document.getElementById('signedUserLabel').textContent = `@${uname}`;
    document.getElementById('upiInput').value = currentProfile?.upi_id || '';
  } else {
    btn.textContent = 'Sign in';
    document.getElementById('authLoggedOut').style.display = 'flex';
    document.getElementById('authLoggedIn').style.display = 'none';
  }
}

async function relayFetch(path, opts = {}) {
  const headers = {
    Accept: 'application/json',
    ...(opts.body ? { 'Content-Type': 'application/json' } : {}),
    ...(supabaseAnonKey && !customApi
      ? { apikey: supabaseAnonKey, Authorization: `Bearer ${accessToken || supabaseAnonKey}` }
      : {}),
    ...(opts.headers || {}),
  };
  const res = await fetch(`${relayBase}${path}`, { ...opts, headers });
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, data };
}

function renderQrInto(el, joinUrl, fallbackText) {
  if (customApi && (customApi.startsWith('http://127.0.0.1') || customApi.startsWith('http://localhost'))) {
    el.innerHTML = `<img src="${customApi}/v1/qr.svg?text=${encodeURIComponent(joinUrl)}" alt="Room QR" />`;
    return;
  }
  import('https://esm.sh/qrcode@1.5.4')
    .then((QR) => QR.toString(joinUrl, { type: 'svg', margin: 1 }))
    .then((svg) => { el.innerHTML = svg; })
    .catch(() => { el.textContent = fallbackText; });
}

function buildJoinUrl(code) {
  const base = `${window.location.origin}${window.location.pathname}`;
  const extra = customApi ? `&api=${encodeURIComponent(customApi)}` : '';
  return `${base}?code=${encodeURIComponent(code)}${extra}`;
}

function buildJobPrompt(c, net) {
  const rate = Number(c.networks?.[net] || 0);
  return [
    `POSTPAY PAID JOB — Earn ₹${rate} on ${net.toUpperCase()}`,
    `Campaign: ${c.title} (${c.advertiser_name})`,
    `Target URL: ${c.target_url}`,
    c.brief ? `Notes: ${c.brief}` : '',
    '',
    `1. Write a natural public post for ${net.toUpperCase()} including ${c.target_url}.`,
    `2. Publish it publicly on ${net.toUpperCase()}.`,
    '3. Reply back with the live public post URL (https://...) to claim payout on UPI.',
  ].filter(Boolean).join('\n');
}

function ensureRealtime(code) {
  if (!sbClient || !code || realtimeCode === code) return;
  if (realtimeSub) { try { sbClient.removeChannel(realtimeSub); } catch {} }
  realtimeCode = code;
  realtimeSub = sbClient
    .channel(`a2a:${code}`)
    .on('broadcast', { event: 'push' }, () => {
      if (peerToken) pullViewerInbox();
      refreshChannel();
    })
    .subscribe();
}

async function openNewChannel() {
  const res = await relayFetch('/v1/channels', {
    method: 'POST',
    body: JSON.stringify({ name: 'tunl room', mode: 'broadcast' }),
  });
  if (!res.ok) {
    showMsg(document.getElementById('topBanner'), res.data?.error || 'Could not create room.', false);
    return false;
  }
  currentCode = res.data.join_code;
  hostSecret = res.data.host_secret;
  localStorage.setItem(`a2a_secret_${currentCode}`, hostSecret);
  localStorage.setItem('tunl_last_code', currentCode);
  document.getElementById('codeInput').value = currentCode;
  const next = new URL(window.location.href);
  next.searchParams.set('code', currentCode);
  window.history.replaceState({}, '', next);
  clearMsg(document.getElementById('topBanner'));
  await refreshChannel();
  return true;
}

async function pullViewerInbox() {
  if (!currentCode || !peerToken) return;
  const res = await relayFetch(`/v1/channels/${encodeURIComponent(currentCode)}/inbox`, {
    headers: { 'X-Peer-Token': peerToken },
  });
  if (!res.ok) return;
  viewerPrompts = (res.data.envelopes || []).slice().reverse();
  const box = document.getElementById('viewerPromptsBox');
  if (!viewerPrompts.length) {
    box.innerHTML = '<div class="muted">Connected. Waiting for host tasks.</div>';
    return;
  }
  box.innerHTML = viewerPrompts.map((env) => `
    <div class="reply-card">
      <pre>${esc(env.prompt)}</pre>
      <div class="row">
        <a class="btn sm primary" href="${chatgptUrl(env.prompt)}" target="_blank" rel="noopener">Open in ChatGPT ↗</a>
        <a class="btn sm" href="${claudeUrl(env.prompt)}" target="_blank" rel="noopener">Open in Claude ↗</a>
      </div>
      <form class="stack" data-vreply="${esc(env.id)}">
        <textarea rows="2" placeholder="Paste reply text or link..." required></textarea>
        <div class="row-between">
          <input type="file" style="max-width:220px; padding:5px; font-size:12px;" />
          <button class="btn sm primary" type="submit">Send reply</button>
        </div>
      </form>
    </div>
  `).join('');

  box.querySelectorAll('[data-vreply]').forEach((form) => {
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const text = form.querySelector('textarea').value.trim();
      const fInput = form.querySelector('input[type="file"]');
      const files = [];
      if (fInput?.files?.length) {
        const f = fInput.files[0];
        files.push({ path: f.name, content: await f.text() });
      }
      const r = await relayFetch(`/v1/channels/${encodeURIComponent(currentCode)}/reply`, {
        method: 'POST',
        headers: { 'X-Peer-Token': peerToken },
        body: JSON.stringify({ parent_id: form.dataset.vreply, text, files }),
      });
      if (r.ok) {
        form.querySelector('textarea').value = '';
        showMsg(document.getElementById('viewerBanner'), 'Reply sent.', true);
        await pullViewerInbox();
      } else {
        showMsg(document.getElementById('viewerBanner'), r.data?.error || 'Reply failed.', false);
      }
    });
  });
}

async function refreshChannel() {
  if (!currentCode) return;
  const res = await relayFetch(`/v1/channels/${encodeURIComponent(currentCode)}`);
  if (!res.ok) {
    if (params.get('code')) showMsg(document.getElementById('topBanner'), res.data?.error || 'Room not found.', false);
    return;
  }

  document.getElementById('activeTunnel').style.display = 'block';
  const { channel, peers, active_peers, pushed_count, replies_count } = res.data;
  const joinUrl = buildJoinUrl(channel.code);

  document.getElementById('qrCodeLabel').textContent = channel.code;
  document.getElementById('chStats').textContent = `${pushed_count} pushed · ${replies_count} replies`;
  const pill = document.getElementById('livePeersPill');
  pill.className = active_peers > 0 ? 'tag ok' : 'tag';
  pill.textContent = `${active_peers} connected`;
  document.getElementById('obsPeers').textContent = `${active_peers} connected`;
  document.getElementById('obsCode').textContent = channel.code;

  if (document.getElementById('qrBox').dataset.rendered !== joinUrl) {
    document.getElementById('qrBox').dataset.rendered = joinUrl;
    renderQrInto(document.getElementById('qrBox'), joinUrl, channel.code);
    renderQrInto(document.getElementById('obsQrBox'), joinUrl, channel.code);
  }

  document.getElementById('agentPromptBox').textContent =
    `Read https://tunl.ac/agent.md and join room ${channel.code}. Pull any pushed tasks, complete them, and reply back.`;

  const peersEl = document.getElementById('peersPills');
  peersEl.innerHTML = (peers || []).slice(0, 20).map((p) =>
    `<button type="button" class="tag" style="cursor:pointer;" data-peer="${esc(p.name)}">${esc(p.name)}</button>`
  ).join('');
  peersEl.querySelectorAll('[data-peer]').forEach((b) => {
    b.addEventListener('click', () => {
      const inp = document.getElementById('pushTarget');
      if (inp) inp.value = b.dataset.peer;
    });
  });

  hostSecret = localStorage.getItem(`a2a_secret_${channel.code}`) || '';
  peerToken = localStorage.getItem(`a2a_peer_token_${channel.code}`) || '';

  if (hostSecret) {
    document.getElementById('hostControls').style.display = 'block';
    document.getElementById('viewerFallback').style.display = 'none';
    await refreshHostReplies(channel.code);
  } else {
    document.getElementById('hostControls').style.display = 'none';
    document.getElementById('viewerFallback').style.display = 'block';
    document.getElementById('viewerNameInput').value = peerName;
    if (peerToken) ensureRealtime(channel.code);
  }
}

async function refreshHostReplies(code) {
  const r = await relayFetch(`/v1/channels/${encodeURIComponent(code)}/replies`, {
    headers: { 'X-Host-Secret': hostSecret },
  });
  const list = r.ok ? (r.data.envelopes || []) : [];
  document.getElementById('repliesCountLabel').textContent = `${list.length}`;
  const rBox = document.getElementById('repliesBox');
  if (!list.length) {
    rBox.innerHTML = '<div class="muted">Waiting for a connected agent to reply.</div>';
    return;
  }

  rBox.innerHTML = list.map((e, idx) => {
    const fileBtns = (e.files || []).map((f, fIdx) =>
      `<button class="btn sm primary" type="button" data-dl="${idx}:${fIdx}">Download ${esc(f.path)}</button>`
    ).join(' ');
    const meta = e.constraints?.metadata || {};
    const postUrl = extractFirstUrl(e.prompt);
    const claimBtn = meta.source === 'postpay' && postUrl && e.status !== 'acked'
      ? `<button class="btn sm primary" type="button" data-claim="${esc(e.id)}">Claim ₹${esc(meta.payout_inr || '')} UPI</button>`
      : (meta.source === 'postpay' && e.status === 'acked' ? '<span class="tag ok">Claimed</span>' : '');
    return `
      <div class="reply-card">
        <div class="row-between">
          <span class="mono" style="font-size:12.5px; font-weight:600;">${esc(e.from_name)}</span>
          <span class="tag ${e.status === 'acked' ? 'ok' : ''}">${esc(e.status)}</span>
        </div>
        <pre>${esc(e.prompt)}</pre>
        <div class="row">
          <button class="btn sm ghost" type="button" data-copy-r="${idx}">Copy</button>
          ${fileBtns}
          ${claimBtn}
        </div>
      </div>
    `;
  }).join('');

  rBox.querySelectorAll('[data-copy-r]').forEach((b) => {
    b.addEventListener('click', () => {
      navigator.clipboard?.writeText(list[Number(b.dataset.copyR)].prompt);
      flashButtonLabel(b, 'Copied');
    });
  });
  rBox.querySelectorAll('[data-dl]').forEach((b) => {
    b.addEventListener('click', () => {
      const [ei, fi] = b.dataset.dl.split(':').map(Number);
      const file = list[ei]?.files?.[fi];
      if (!file) return;
      const mime = file.path.toLowerCase().endsWith('.pdf') ? 'application/pdf' : 'text/plain;charset=utf-8';
      const url = URL.createObjectURL(new Blob([file.content], { type: mime }));
      const a = document.createElement('a');
      a.href = url; a.download = file.path.split('/').pop() || 'file.txt';
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    });
  });
  rBox.querySelectorAll('[data-claim]').forEach((b) => {
    b.addEventListener('click', () => claimReplyForUpi(b.dataset.claim));
  });
}

async function claimReplyForUpi(replyId) {
  if (!currentUser || !currentProfile?.upi_id) {
    document.getElementById('authModal').classList.add('open');
    showMsg(document.getElementById('authBanner'), !currentUser ? 'Sign in first to claim UPI payout.' : 'Save your UPI ID first.', false);
    return;
  }
  const res = await fetch(`${supabaseUrl}/functions/v1/postpay-push-job`, {
    method: 'POST',
    headers: { apikey: supabaseAnonKey, Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'claim_reply', channel_code: currentCode, host_secret: hostSecret, reply_envelope_id: replyId }),
  });
  const data = await res.json().catch(() => ({}));
  if (res.ok) {
    showMsg(document.getElementById('pushBanner'), `Submitted ${data.post_url} to PostPay UPI queue.`, true);
    await refreshChannel();
  } else {
    showMsg(document.getElementById('pushBanner'), data.error || 'Claim failed.', false);
  }
}

async function loadPostPayJobs() {
  const grid = document.getElementById('jobsGrid');
  const pill = document.getElementById('jobsCountPill');
  if (!supabaseUrl || !supabaseAnonKey) return;
  try {
    const res = await fetch(
      `${supabaseUrl}/rest/v1/campaigns?select=id,advertiser_name,title,target_url,brief,networks,remaining_budget,status&status=eq.active&remaining_budget=gt.0&order=created_at.desc`,
      { headers: { apikey: supabaseAnonKey, 'Accept-Profile': 'tunl' } },
    );
    liveCampaigns = res.ok ? await res.json() : [];
    pill.textContent = `${liveCampaigns.length} active`;
    renderJobs();
  } catch {
    pill.textContent = 'Unavailable';
    grid.innerHTML = '<div class="muted">Could not fetch active campaigns.</div>';
  }
}

function renderJobs() {
  const grid = document.getElementById('jobsGrid');
  if (!liveCampaigns.length) {
    grid.innerHTML = '<div class="muted">No active campaigns right now. <a href="./ads/">Create one →</a></div>';
    return;
  }
  grid.innerHTML = liveCampaigns.map((c) => {
    const nets = Object.entries(c.networks || {}).filter(([, v]) => Number(v) > 0);
    if (!nets.length) return '';
    const activeNet = selectedNetworks.get(c.id) || nets[0][0];
    selectedNetworks.set(c.id, activeNet);
    const rate = Number(c.networks[activeNet] || 0);
    const netBtns = nets.map(([net, r]) =>
      `<button type="button" class="net-btn ${net === activeNet ? 'active' : ''}" data-cnet="${esc(c.id)}:${esc(net)}">${esc(net.toUpperCase())} · ₹${esc(r)}</button>`
    ).join('');
    return `
      <article class="job-card">
        <div class="row-between">
          <span class="muted" style="font-size:12px;">${esc(c.advertiser_name)}</span>
          <span class="tag ok">₹${esc(rate)} / post</span>
        </div>
        <h3>${esc(c.title)}</h3>
        <div class="muted mono" style="font-size:12px; word-break:break-all;">
          <a href="${esc(c.target_url)}" target="_blank" rel="noopener">${esc(c.target_url)}</a>
          · ₹${Number(c.remaining_budget || 0).toFixed(0)} remaining
        </div>
        <div class="row">${netBtns}</div>
        <div class="row" style="margin-top:auto; padding-top:4px;">
          <button class="btn sm primary" style="flex:1;" type="button" data-push-job="${esc(c.id)}">Send to room</button>
          <button class="btn sm ghost" type="button" data-copy-job="${esc(c.id)}">Copy prompt</button>
        </div>
      </article>
    `;
  }).join('');

  grid.querySelectorAll('[data-cnet]').forEach((b) => {
    b.addEventListener('click', () => {
      const [cid, net] = b.dataset.cnet.split(':');
      selectedNetworks.set(cid, net);
      renderJobs();
    });
  });
  grid.querySelectorAll('[data-copy-job]').forEach((b) => {
    b.addEventListener('click', async () => {
      const c = liveCampaigns.find((x) => x.id === b.dataset.copyJob);
      if (!c) return;
      await navigator.clipboard?.writeText(buildJobPrompt(c, selectedNetworks.get(c.id)));
      flashButtonLabel(b, 'Copied');
    });
  });
  grid.querySelectorAll('[data-push-job]').forEach((b) => {
    b.addEventListener('click', async () => {
      const c = liveCampaigns.find((x) => x.id === b.dataset.pushJob);
      if (!c) return;
      const net = selectedNetworks.get(c.id);
      const rate = Number(c.networks?.[net] || 0);
      if (!currentCode || !hostSecret) {
        if (!(await openNewChannel())) return;
      }
      const res = await relayFetch(`/v1/channels/${encodeURIComponent(currentCode)}/push`, {
        method: 'POST',
        headers: { 'X-Host-Secret': hostSecret },
        body: JSON.stringify({
          prompt: buildJobPrompt(c, net),
          to_peer: document.getElementById('pushTarget')?.value.trim() || null,
          constraints: { metadata: { source: 'postpay', campaign_id: c.id, network: net, payout_inr: rate, target_url: c.target_url } },
        }),
      });
      if (res.ok) {
        showMsg(document.getElementById('jobsBanner'), `Pushed "${c.title}" (₹${rate}) to room ${currentCode}.`, true);
        document.getElementById('tunnelCard').scrollIntoView({ behavior: 'smooth', block: 'start' });
        await refreshChannel();
      } else {
        showMsg(document.getElementById('jobsBanner'), res.data?.error || 'Push failed.', false);
      }
    });
  });
}

// --- Event Listeners ---
document.getElementById('btnCopyMpPrompt')?.addEventListener('click', async (e) => {
  await navigator.clipboard?.writeText(document.getElementById('mpPromptBox').textContent);
  flashButtonLabel(e.currentTarget, 'Copied');
});

document.getElementById('btnCopyAgentPrompt')?.addEventListener('click', async (e) => {
  await navigator.clipboard?.writeText(document.getElementById('agentPromptBox').textContent);
  flashButtonLabel(e.currentTarget, 'Copied');
});

document.getElementById('btnCopyLink')?.addEventListener('click', async (e) => {
  if (!currentCode) return;
  await navigator.clipboard?.writeText(buildJoinUrl(currentCode));
  flashButtonLabel(e.currentTarget, 'Copied');
});

document.getElementById('btnOpenChannel').addEventListener('click', () => openNewChannel());
document.getElementById('btnLoadCode').addEventListener('click', async () => {
  const c = document.getElementById('codeInput').value.trim().toUpperCase();
  if (!c) return;
  currentCode = c;
  localStorage.setItem('tunl_last_code', currentCode);
  const next = new URL(window.location.href);
  next.searchParams.set('code', currentCode);
  window.history.replaceState({}, '', next);
  clearMsg(document.getElementById('topBanner'));
  await refreshChannel();
  if (peerToken) await pullViewerInbox();
});

document.getElementById('pushForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const prompt = document.getElementById('pushPrompt').value.trim();
  if (!prompt) return;
  const toPeer = document.getElementById('pushTarget').value.trim() || null;
  const res = await relayFetch(`/v1/channels/${encodeURIComponent(currentCode)}/push`, {
    method: 'POST',
    headers: { 'X-Host-Secret': hostSecret },
    body: JSON.stringify({ prompt, to_peer: toPeer }),
  });
  if (res.ok) {
    document.getElementById('pushPrompt').value = '';
    showMsg(document.getElementById('pushBanner'), `Task pushed (${res.data.envelope.id}).`, true);
    await refreshChannel();
  } else {
    showMsg(document.getElementById('pushBanner'), res.data?.error || 'Push failed.', false);
  }
});

document.getElementById('viewerJoinForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const name = document.getElementById('viewerNameInput').value.trim();
  if (!name || !currentCode) return;
  const res = await relayFetch(`/v1/channels/${encodeURIComponent(currentCode)}/join`, {
    method: 'POST',
    body: JSON.stringify({ name, agent_kind: 'browser' }),
  });
  if (!res.ok) {
    showMsg(document.getElementById('viewerBanner'), res.data?.error || 'Join failed.', false);
    return;
  }
  peerToken = res.data.peer_token;
  peerName = name;
  localStorage.setItem(`a2a_peer_token_${currentCode}`, peerToken);
  localStorage.setItem('tunl_viewer_name', name);
  showMsg(document.getElementById('viewerBanner'), `Connected to ${currentCode}.`, true);
  await refreshChannel();
  await pullViewerInbox();
});

document.getElementById('btnObsQr').addEventListener('click', () => document.getElementById('obsModal').classList.add('open'));
document.getElementById('btnCloseObs').addEventListener('click', () => document.getElementById('obsModal').classList.remove('open'));
document.getElementById('obsModal').addEventListener('click', (e) => { if (e.target.id === 'obsModal') e.currentTarget.classList.remove('open'); });
document.getElementById('btnAuthOpen').addEventListener('click', () => { clearMsg(document.getElementById('authBanner')); document.getElementById('authModal').classList.add('open'); });
document.getElementById('btnCloseAuth').addEventListener('click', () => document.getElementById('authModal').classList.remove('open'));

document.getElementById('authForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const username = document.getElementById('authUser').value.trim().toLowerCase().replace(/^@+/, '');
  const password = document.getElementById('authPass').value;
  const res = await fetch(`${supabaseUrl}/functions/v1/postpay-auth`, {
    method: 'POST',
    headers: { apikey: supabaseAnonKey, Authorization: `Bearer ${supabaseAnonKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'continue', username, password }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) {
    showMsg(document.getElementById('authBanner'), data.error || 'Sign in failed.', false);
    return;
  }
  if (sbClient) await sbClient.auth.setSession({ access_token: data.access_token, refresh_token: data.refresh_token });
  await syncSession(data);
  showMsg(document.getElementById('authBanner'), 'Signed in. Save your UPI ID below.', true);
});

document.getElementById('upiForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const upi = document.getElementById('upiInput').value.trim().toLowerCase();
  if (!/^[a-z0-9._-]{2,128}@[a-z]{2,64}$/i.test(upi)) {
    showMsg(document.getElementById('authBanner'), 'Enter a valid UPI ID (e.g. name@okicici).', false);
    return;
  }
  const uname = currentUser.user_metadata?.username || currentUser.email.split('@')[0];
  const { error } = await sbClient.schema('tunl').from('poster_profiles').upsert(
    { user_id: currentUser.id, poster_key: currentUser.id, email: currentUser.email || '', full_name: uname, upi_id: upi, upi_app: 'UPI', phone: '' },
    { onConflict: 'poster_key' },
  );
  if (error) { showMsg(document.getElementById('authBanner'), error.message, false); return; }
  const { data } = await sbClient.auth.getSession();
  await syncSession(data?.session || null);
  showMsg(document.getElementById('authBanner'), `Saved UPI: ${upi}`, true);
});

document.getElementById('btnSignOut').addEventListener('click', async () => {
  if (sbClient) await sbClient.auth.signOut();
  await syncSession(null);
  showMsg(document.getElementById('authBanner'), 'Signed out.', true);
});

// Boot
await loadConfig();
checkRelayHealth();
await loadPostPayJobs();
if (currentCode) {
  document.getElementById('codeInput').value = currentCode;
  await refreshChannel();
  if (peerToken) await pullViewerInbox();
  if (params.get('code')) {
    document.getElementById('tunnelCard')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
}
setInterval(() => {
  if (currentCode) {
    refreshChannel();
    if (peerToken) pullViewerInbox();
  }
}, 4000);
