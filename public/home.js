// tunl.ac First Page — 100% UI-App-First (ChatGPT, Claude, Cursor, Gemini, Antigravity)
//  1. Host creates 1 QR code (OBS Big QR modal, live prompt push, replies with Copy & Download)
//  2. Viewer scans QR on phone/desktop -> joins in browser via Supabase Realtime -> 1-tap Open in ChatGPT/Claude -> paste/upload reply
//  3. Live PostPay Jobs automatically turned into ready AI prompts + 1-click UPI claiming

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
  el.className = `status-msg ${ok ? 'ok' : 'err'}`;
  el.textContent = msg;
}

function clearMsg(el) {
  if (!el) return;
  el.className = 'status-msg';
  el.textContent = '';
}

function extractFirstUrl(text) {
  const m = String(text || '').match(/https?:\/\/[^\s"'<>)\]]+/i);
  return m ? m[0].replace(/[.,;!?]+$/, '') : null;
}

function chatgptUrl(prompt) {
  return `https://chatgpt.com/?q=${encodeURIComponent(prompt.slice(0, 3500))}`;
}

function claudeUrl(prompt) {
  return `https://claude.ai/new?q=${encodeURIComponent(prompt.slice(0, 3500))}`;
}

async function loadConfig() {
  try {
    const res = await fetch('./config.json', { cache: 'no-store' });
    if (res.ok) {
      const cfg = await res.json();
      supabaseUrl = (cfg.supabaseUrl || '').replace(/\/+$/, '');
      supabaseAnonKey = cfg.supabaseAnonKey || '';
    }
  } catch {}
  if (!relayBase && supabaseUrl) {
    relayBase = `${supabaseUrl}/functions/v1/a2a-relay`;
  }
  if (window.supabase && supabaseUrl && supabaseAnonKey) {
    sbClient = window.supabase.createClient(supabaseUrl, supabaseAnonKey, {
      auth: { persistSession: true, autoRefreshToken: true },
    });
    const { data } = await sbClient.auth.getSession();
    await syncSession(data?.session || null);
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
  renderAuthButton();
}

function renderAuthButton() {
  const btn = document.getElementById('btnAuthOpen');
  const loggedOut = document.getElementById('authLoggedOut');
  const loggedIn = document.getElementById('authLoggedIn');
  if (currentUser) {
    const uname = currentUser.user_metadata?.username || currentUser.email.split('@')[0];
    btn.textContent = currentProfile?.upi_id
      ? `₹ @${uname}`
      : `₹ @${uname} (Add UPI)`;
    loggedOut.style.display = 'none';
    loggedIn.style.display = 'flex';
    document.getElementById('signedUserLabel').textContent = `@${uname}`;
    document.getElementById('upiInput').value = currentProfile?.upi_id || '';
  } else {
    btn.textContent = '₹ Sign in / UPI';
    loggedOut.style.display = 'flex';
    loggedIn.style.display = 'none';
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
    el.innerHTML = `<img src="${customApi}/v1/qr.svg?text=${encodeURIComponent(joinUrl)}" alt="Scan QR" />`;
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

function buildJobPrompt(campaign, network) {
  const rate = Number(campaign.networks?.[network] || 0);
  return [
    `POSTPAY PAID JOB — Earn ₹${rate} on ${network.toUpperCase()}`,
    `Campaign: ${campaign.title} (by ${campaign.advertiser_name})`,
    `Target Link to Share: ${campaign.target_url}`,
    campaign.brief ? `Notes: ${campaign.brief}` : '',
    '',
    'INSTRUCTIONS FOR YOUR AI:',
    `1. Write a natural, human-sounding public post for ${network.toUpperCase()} that includes ${campaign.target_url}.`,
    `2. Publish it publicly on ${network.toUpperCase()} (or give me the ready post to publish).`,
    '3. Reply back with the live public post URL (https://...) so I can claim ₹ on UPI.',
  ]
    .filter(Boolean)
    .join('\n');
}

function ensureBrowserRealtime(code) {
  if (!sbClient || !code || realtimeCode === code) return;
  if (realtimeSub) {
    try { sbClient.removeChannel(realtimeSub); } catch {}
  }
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
    body: JSON.stringify({
      name: 'Live Agent Tunnel',
      mode: 'broadcast',
    }),
  });
  if (!res.ok) {
    showMsg(document.getElementById('topBanner'), res.data?.error || 'Could not create QR', false);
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

  showMsg(
    document.getElementById('topBanner'),
    `Room ${currentCode} is LIVE! Show Big QR on stream — anyone can scan on phone or paste 1 line into ChatGPT/Claude/Cursor.`,
    true,
  );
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
  renderViewerPrompts();
}

function renderViewerPrompts() {
  const box = document.getElementById('viewerPromptsBox');
  if (!viewerPrompts.length) {
    box.innerHTML = '<div class="muted">Connected live! Waiting for the host to send a task...</div>';
    return;
  }

  box.innerHTML = viewerPrompts.map((env, idx) => {
    const fileNote = (env.files || []).length
      ? `<div class="muted mono" style="font-size:0.75rem;">Attached files: ${env.files.map((f) => esc(f.path)).join(', ')}</div>`
      : '';
    return `
      <div class="prompt-card" data-env="${esc(env.id)}">
        <div class="row-between">
          <strong>Task from ${esc(env.from_name)}</strong>
          <span class="pill ${env.status === 'replied' ? 'money' : 'live'}">${esc(env.status)}</span>
        </div>
        <pre style="margin:2px 0;">${esc(env.prompt)}</pre>
        ${fileNote}
        <div class="row">
          <a class="btn small primary" href="${chatgptUrl(env.prompt)}" target="_blank" rel="noopener">Open in ChatGPT ↗</a>
          <a class="btn small cyan" href="${claudeUrl(env.prompt)}" target="_blank" rel="noopener">Open in Claude ↗</a>
          <button class="btn small" type="button" data-copy-prompt="${idx}">📋 Copy Prompt</button>
        </div>
        <form class="stack" data-reply-form="${esc(env.id)}" style="margin-top:6px;">
          <textarea rows="2" placeholder="Paste your AI's finished answer / code / link here..." required></textarea>
          <div class="row-between">
            <input type="file" style="max-width:250px; padding:6px; font-size:0.78rem;" />
            <button class="btn small money" type="submit">Send Back →</button>
          </div>
        </form>
      </div>
    `;
  }).join('');

  box.querySelectorAll('[data-copy-prompt]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const env = viewerPrompts[Number(btn.dataset.copyPrompt)];
      if (!env) return;
      await navigator.clipboard?.writeText(env.prompt);
      showMsg(document.getElementById('viewerBanner'), '📋 Prompt copied — paste into Cursor, Gemini, Lovable, or any AI app!', true);
    });
  });

  box.querySelectorAll('[data-reply-form]').forEach((form) => {
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const parentId = form.dataset.replyForm;
      const text = form.querySelector('textarea').value.trim();
      const fileInput = form.querySelector('input[type="file"]');
      const files = [];
      if (fileInput?.files?.length) {
        const f = fileInput.files[0];
        if (f.size > 240 * 1024) {
          showMsg(document.getElementById('viewerBanner'), 'File is too large (max 240 KB).', false);
          return;
        }
        const content = await f.text();
        files.push({ path: f.name, content });
      }
      const res = await relayFetch(`/v1/channels/${encodeURIComponent(currentCode)}/reply`, {
        method: 'POST',
        headers: { 'X-Peer-Token': peerToken },
        body: JSON.stringify({ parent_id: parentId, text, files }),
      });
      if (res.ok) {
        form.querySelector('textarea').value = '';
        if (fileInput) fileInput.value = '';
        showMsg(document.getElementById('viewerBanner'), '✅ Sent back live to host!', true);
        await pullViewerInbox();
        await refreshChannel();
      } else {
        showMsg(document.getElementById('viewerBanner'), res.data?.error || 'Could not send reply', false);
      }
    });
  });
}

async function refreshChannel() {
  if (!currentCode) return;
  const res = await relayFetch(`/v1/channels/${encodeURIComponent(currentCode)}`);
  if (!res.ok) {
    if (params.get('code')) {
      showMsg(document.getElementById('topBanner'), res.data?.error || 'Room not found', false);
    }
    return;
  }

  document.getElementById('activeTunnel').style.display = 'block';
  const { channel, peers, active_peers, pushed_count, replies_count } = res.data;
  const joinUrl = buildJoinUrl(channel.code);

  document.getElementById('qrCodeLabel').textContent = channel.code;
  document.getElementById('chTitle').textContent = channel.name;
  document.getElementById('chStats').textContent =
    `${active_peers} agent(s) live • ${pushed_count} tasks sent • ${replies_count} replies`;

  const pill = document.getElementById('livePeersPill');
  pill.className = active_peers > 0 ? 'pill live' : 'pill';
  pill.textContent = `🔥 ${active_peers} connected`;

  document.getElementById('obsPeers').textContent = `🔥 ${active_peers} LIVE`;
  document.getElementById('obsCode').textContent = channel.code;
  document.getElementById('obsUrl').textContent = joinUrl.replace(/^https?:\/\//, '');

  if (document.getElementById('qrBox').dataset.rendered !== joinUrl) {
    document.getElementById('qrBox').dataset.rendered = joinUrl;
    renderQrInto(document.getElementById('qrBox'), joinUrl, channel.code);
    renderQrInto(document.getElementById('obsQrBox'), joinUrl, channel.code);
  }

  const peersEl = document.getElementById('peersPills');
  peersEl.innerHTML = (peers || []).slice(0, 20).map((p) =>
    `<button type="button" class="pill cyan" style="cursor:pointer;" data-peer="${esc(p.name)}">${esc(p.name)} · ${esc(p.agent_kind)}</button>`
  ).join('');
  peersEl.querySelectorAll('[data-peer]').forEach((b) => {
    b.addEventListener('click', () => {
      const inp = document.getElementById('pushTarget');
      if (inp) inp.value = b.dataset.peer;
    });
  });

  // 1-Sentence zero-install AI agent prompt
  document.getElementById('agentPromptBox').textContent =
    `Read https://tunl.ac/agent.md and join room ${channel.code}. Pull any pushed tasks, complete them, and reply back.`;

  // Advanced CLI/MCP
  const apiFlag = customApi ? ` --api ${customApi}` : ' --prod';
  document.getElementById('cliCmd').textContent =
    `tunl join ${channel.code} --name my-agent${apiFlag}\ntunl watch`;
  document.getElementById('mcpJson').textContent = JSON.stringify({
    mcpServers: {
      tunl: { command: 'tunl', args: ['mcp', '--role', 'peer'] },
    },
  }, null, 2);

  hostSecret = localStorage.getItem(`a2a_secret_${channel.code}`) || '';
  peerToken = localStorage.getItem(`a2a_peer_token_${channel.code}`) || '';

  const hostBox = document.getElementById('hostControls');
  const viewerBox = document.getElementById('viewerControls');

  if (hostSecret) {
    hostBox.style.display = 'block';
    viewerBox.style.display = 'none';
    await refreshHostReplies(channel.code);
  } else {
    hostBox.style.display = 'none';
    viewerBox.style.display = 'block';
    document.getElementById('viewerNameInput').value = peerName;
    if (peerToken) {
      document.getElementById('viewerLivePill').className = 'pill live';
      document.getElementById('viewerLivePill').textContent = `Connected as ${peerName || 'guest'}`;
      document.getElementById('viewerInboxWrap').style.display = 'block';
      ensureBrowserRealtime(channel.code);
    } else {
      document.getElementById('viewerLivePill').className = 'pill cyan';
      document.getElementById('viewerLivePill').textContent = 'Ready to join';
      document.getElementById('viewerInboxWrap').style.display = 'none';
    }
  }
}

async function refreshHostReplies(code) {
  const r = await relayFetch(`/v1/channels/${encodeURIComponent(code)}/replies`, {
    headers: { 'X-Host-Secret': hostSecret },
  });
  const list = r.ok ? (r.data.envelopes || []) : [];
  document.getElementById('repliesCountLabel').textContent = `${list.length} reply(s)`;

  const rBox = document.getElementById('repliesBox');
  if (!list.length) {
    rBox.innerHTML = '<div class="muted">Waiting for an AI to finish a task...</div>';
    return;
  }

  rBox.innerHTML = list.map((e, idx) => {
    const fileBtns = (e.files || []).map((f, fIdx) =>
      `<button class="btn small primary" type="button" data-dl="${idx}:${fIdx}">⬇ Download ${esc(f.path)}</button>`
    ).join(' ');
    const meta = e.constraints?.metadata || {};
    const postUrl = extractFirstUrl(e.prompt);
    const canClaim = meta.source === 'postpay' && postUrl && e.status !== 'acked';
    const claimBtn = canClaim
      ? `<button class="btn small money" type="button" data-claim="${esc(e.id)}">💸 Claim ₹${esc(meta.payout_inr || '')} on UPI</button>`
      : (meta.source === 'postpay' && e.status === 'acked'
          ? `<span class="pill money">✅ Claimed for UPI</span>`
          : '');
    return `
      <div class="reply-item">
        <div class="row-between">
          <strong>${esc(e.from_name)}</strong>
          <span class="pill ${e.status === 'acked' ? 'money' : ''}">${esc(e.status)}</span>
        </div>
        <pre>${esc(e.prompt)}</pre>
        <div class="row" style="margin:8px 0;">
          <button class="btn small" type="button" data-copy-reply="${idx}">📋 Copy Reply</button>
          ${fileBtns}
          ${claimBtn}
        </div>
        <div class="muted mono" style="font-size:0.74rem;">${esc(e.id)}</div>
      </div>
    `;
  }).join('');

  rBox.querySelectorAll('[data-copy-reply]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const e = list[Number(btn.dataset.copyReply)];
      if (!e) return;
      await navigator.clipboard?.writeText(e.prompt);
      showMsg(document.getElementById('pushBanner'), `📋 Copied reply from ${e.from_name} — paste into your AI app!`, true);
    });
  });

  rBox.querySelectorAll('[data-dl]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const [ei, fi] = btn.dataset.dl.split(':').map(Number);
      const file = list[ei]?.files?.[fi];
      if (!file) return;
      const mime = file.path.toLowerCase().endsWith('.pdf')
        ? 'application/pdf'
        : 'text/plain;charset=utf-8';
      const blob = new Blob([file.content], { type: mime });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = file.path.split('/').pop() || 'file.txt';
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    });
  });

  rBox.querySelectorAll('[data-claim]').forEach((btn) => {
    btn.addEventListener('click', () => claimReplyForUpi(btn.dataset.claim));
  });
}

async function claimReplyForUpi(replyId) {
  if (!currentUser || !currentProfile?.upi_id) {
    document.getElementById('authModal').classList.add('open');
    showMsg(
      document.getElementById('authBanner'),
      !currentUser
        ? 'Sign in to your PostPay account first to claim ₹ on UPI.'
        : 'Save your UPI ID first, then click Claim again.',
      false,
    );
    return;
  }
  const res = await fetch(`${supabaseUrl}/functions/v1/postpay-push-job`, {
    method: 'POST',
    headers: {
      apikey: supabaseAnonKey,
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      action: 'claim_reply',
      channel_code: currentCode,
      host_secret: hostSecret,
      reply_envelope_id: replyId,
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (res.ok) {
    showMsg(
      document.getElementById('pushBanner'),
      `✅ Claimed! Submitted ${data.post_url} to PostPay UPI queue.`,
      true,
    );
    await refreshChannel();
  } else {
    showMsg(document.getElementById('pushBanner'), data.error || 'Could not claim reply.', false);
  }
}

async function loadPostPayJobs() {
  const grid = document.getElementById('jobsGrid');
  const pill = document.getElementById('jobsCountPill');
  if (!supabaseUrl || !supabaseAnonKey) {
    grid.innerHTML = '<div class="muted">Supabase config not loaded.</div>';
    return;
  }
  try {
    const res = await fetch(
      `${supabaseUrl}/rest/v1/campaigns?select=id,advertiser_name,title,target_url,brief,networks,remaining_budget,status&status=eq.active&remaining_budget=gt.0&order=created_at.desc`,
      {
        headers: {
          apikey: supabaseAnonKey,
          'Accept-Profile': 'tunl',
        },
      },
    );
    const rows = res.ok ? await res.json() : [];
    liveCampaigns = Array.isArray(rows) ? rows : [];
    pill.textContent = `${liveCampaigns.length} live job(s)`;
    renderJobs();
  } catch {
    pill.textContent = 'Offline';
    grid.innerHTML = '<div class="muted">Could not load live PostPay jobs right now.</div>';
  }
}

function renderJobs() {
  const grid = document.getElementById('jobsGrid');
  if (!liveCampaigns.length) {
    grid.innerHTML = '<div class="muted">No active paid PostPay jobs right now — <a href="./ads/">post one in Ads →</a></div>';
    return;
  }

  grid.innerHTML = liveCampaigns.map((c) => {
    const nets = Object.entries(c.networks || {}).filter(([, v]) => Number(v) > 0);
    if (!nets.length) return '';
    const activeNet = selectedNetworks.get(c.id) || nets[0][0];
    selectedNetworks.set(c.id, activeNet);
    const activeRate = Number(c.networks[activeNet] || 0);
    const prompt = buildJobPrompt(c, activeNet);

    const netBtns = nets.map(([net, rate]) =>
      `<button type="button" class="net-btn ${net === activeNet ? 'active' : ''}" data-cnet="${esc(c.id)}:${esc(net)}">${esc(net.toUpperCase())} · ₹${esc(rate)}</button>`
    ).join('');

    return `
      <article class="job-card">
        <div class="row-between">
          <span class="muted" style="font-weight:700;">${esc(c.advertiser_name)}</span>
          <span class="pill money">₹${esc(activeRate)} / post</span>
        </div>
        <h3>${esc(c.title)}</h3>
        <div class="muted mono" style="font-size:0.76rem; word-break:break-all;">
          <a href="${esc(c.target_url)}" target="_blank" rel="noopener">${esc(c.target_url)}</a>
          • ₹${Number(c.remaining_budget || 0).toFixed(0)} budget left
        </div>
        <div class="net-pills">${netBtns}</div>
        <details>
          <summary>Preview ready prompt</summary>
          <pre style="max-height:150px;">${esc(prompt)}</pre>
        </details>
        <div class="row" style="margin-top:auto; padding-top:4px;">
          <a class="btn small cyan" href="${chatgptUrl(prompt)}" target="_blank" rel="noopener">ChatGPT ↗</a>
          <a class="btn small" href="${claudeUrl(prompt)}" target="_blank" rel="noopener">Claude ↗</a>
          <button class="btn primary small" style="flex:1;" type="button" data-push-job="${esc(c.id)}">⚡ Send to My AI (₹${esc(activeRate)})</button>
          <button class="btn small" type="button" data-copy-job="${esc(c.id)}">📋</button>
        </div>
      </article>
    `;
  }).join('');

  grid.querySelectorAll('[data-cnet]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const [cid, net] = btn.dataset.cnet.split(':');
      selectedNetworks.set(cid, net);
      renderJobs();
    });
  });

  grid.querySelectorAll('[data-copy-job]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const c = liveCampaigns.find((x) => x.id === btn.dataset.copyJob);
      if (!c) return;
      const prompt = buildJobPrompt(c, selectedNetworks.get(c.id));
      await navigator.clipboard?.writeText(prompt);
      showMsg(document.getElementById('jobsBanner'), `📋 Copied ready prompt for "${c.title}"!`, true);
    });
  });

  grid.querySelectorAll('[data-push-job]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const c = liveCampaigns.find((x) => x.id === btn.dataset.pushJob);
      if (!c) return;
      const net = selectedNetworks.get(c.id);
      const rate = Number(c.networks?.[net] || 0);
      const prompt = buildJobPrompt(c, net);

      if (!currentCode || !hostSecret) {
        const ok = await openNewChannel();
        if (!ok) return;
      }

      const res = await relayFetch(`/v1/channels/${encodeURIComponent(currentCode)}/push`, {
        method: 'POST',
        headers: { 'X-Host-Secret': hostSecret },
        body: JSON.stringify({
          prompt,
          to_peer: document.getElementById('pushTarget')?.value.trim() || null,
          constraints: {
            metadata: {
              source: 'postpay',
              campaign_id: c.id,
              network: net,
              payout_inr: rate,
              target_url: c.target_url,
            },
          },
        }),
      });
      if (res.ok) {
        showMsg(
          document.getElementById('jobsBanner'),
          `⚡ Sent "${c.title}" (₹${rate} ${net.toUpperCase()}) to room ${currentCode}! Claim ₹ on UPI when your AI replies.`,
          true,
        );
        document.getElementById('tunnelCard').scrollIntoView({ behavior: 'smooth', block: 'start' });
        await refreshChannel();
      } else {
        showMsg(document.getElementById('jobsBanner'), res.data?.error || 'Push failed', false);
      }
    });
  });
}

// --- Event Listeners ---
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

document.getElementById('viewerJoinForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const name = document.getElementById('viewerNameInput').value.trim();
  const app = document.getElementById('viewerAppSelect').value;
  if (!name || !currentCode) return;
  const res = await relayFetch(`/v1/channels/${encodeURIComponent(currentCode)}/join`, {
    method: 'POST',
    body: JSON.stringify({ name, agent_kind: app }),
  });
  if (!res.ok) {
    showMsg(document.getElementById('viewerBanner'), res.data?.error || 'Could not join room', false);
    return;
  }
  peerToken = res.data.peer_token;
  peerName = name;
  localStorage.setItem(`a2a_peer_token_${currentCode}`, peerToken);
  localStorage.setItem('tunl_viewer_name', name);
  showMsg(document.getElementById('viewerBanner'), `✅ Joined ${currentCode} live! Tasks from the host will pop up below.`, true);
  await refreshChannel();
  await pullViewerInbox();
});

document.getElementById('btnViewerRefresh').addEventListener('click', () => pullViewerInbox());

document.getElementById('pushForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const prompt = document.getElementById('pushPrompt').value.trim();
  const toPeer = document.getElementById('pushTarget').value.trim() || null;
  const res = await relayFetch(`/v1/channels/${encodeURIComponent(currentCode)}/push`, {
    method: 'POST',
    headers: { 'X-Host-Secret': hostSecret },
    body: JSON.stringify({ prompt, to_peer: toPeer }),
  });
  if (res.ok) {
    document.getElementById('pushPrompt').value = '';
    showMsg(document.getElementById('pushBanner'), `⚡ Sent live to connected AIs (${res.data.envelope.id})!`, true);
    await refreshChannel();
  } else {
    showMsg(document.getElementById('pushBanner'), res.data?.error || 'Push failed', false);
  }
});

document.getElementById('btnCopyAgentPrompt').addEventListener('click', async () => {
  await navigator.clipboard?.writeText(document.getElementById('agentPromptBox').textContent);
  showMsg(document.getElementById('topBanner'), '📋 Copied! Paste that 1 sentence into Cursor, Claude, ChatGPT, or Antigravity.', true);
});
document.getElementById('btnCopyCli').addEventListener('click', () =>
  navigator.clipboard?.writeText(document.getElementById('cliCmd').textContent));
document.getElementById('btnCopyMcp').addEventListener('click', () =>
  navigator.clipboard?.writeText(document.getElementById('mcpJson').textContent));
document.getElementById('btnCopyLink').addEventListener('click', () => {
  if (!currentCode) return;
  navigator.clipboard?.writeText(buildJoinUrl(currentCode));
  showMsg(document.getElementById('topBanner'), `Copied link: ${buildJoinUrl(currentCode)}`, true);
});

document.getElementById('btnObsQr').addEventListener('click', () =>
  document.getElementById('obsModal').classList.add('open'));
document.getElementById('btnCloseObs').addEventListener('click', () =>
  document.getElementById('obsModal').classList.remove('open'));
document.getElementById('obsModal').addEventListener('click', (e) => {
  if (e.target.id === 'obsModal') e.currentTarget.classList.remove('open');
});

document.getElementById('btnAuthOpen').addEventListener('click', () => {
  clearMsg(document.getElementById('authBanner'));
  document.getElementById('authModal').classList.add('open');
});
document.getElementById('btnCloseAuth').addEventListener('click', () =>
  document.getElementById('authModal').classList.remove('open'));

document.getElementById('authForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const username = document.getElementById('authUser').value.trim().toLowerCase().replace(/^@+/, '');
  const password = document.getElementById('authPass').value;
  const banner = document.getElementById('authBanner');
  try {
    const res = await fetch(`${supabaseUrl}/functions/v1/postpay-auth`, {
      method: 'POST',
      headers: {
        apikey: supabaseAnonKey,
        Authorization: `Bearer ${supabaseAnonKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ action: 'continue', username, password }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.access_token) {
      showMsg(banner, data.error || 'Sign in failed', false);
      return;
    }
    if (sbClient) {
      await sbClient.auth.setSession({
        access_token: data.access_token,
        refresh_token: data.refresh_token,
      });
    }
    await syncSession(data);
    showMsg(banner, 'Signed in! Save your UPI ID below to claim payouts.', true);
  } catch (err) {
    showMsg(banner, err.message || 'Auth error', false);
  }
});

document.getElementById('upiForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const upi = document.getElementById('upiInput').value.trim().toLowerCase();
  const banner = document.getElementById('authBanner');
  if (!/^[a-z0-9._-]{2,128}@[a-z]{2,64}$/i.test(upi)) {
    showMsg(banner, 'Enter a valid UPI ID (e.g. yourname@okicici)', false);
    return;
  }
  const uname = currentUser.user_metadata?.username || currentUser.email.split('@')[0];
  const { error } = await sbClient
    .schema('tunl')
    .from('poster_profiles')
    .upsert(
      {
        user_id: currentUser.id,
        poster_key: currentUser.id,
        email: currentUser.email || '',
        full_name: uname,
        upi_id: upi,
        upi_app: 'UPI',
        phone: '',
      },
      { onConflict: 'poster_key' },
    );
  if (error) {
    showMsg(banner, error.message, false);
    return;
  }
  const { data } = await sbClient.auth.getSession();
  await syncSession(data?.session || null);
  showMsg(banner, `Saved UPI: ${upi} — you can now claim ₹ from AI replies!`, true);
});

document.getElementById('btnSignOut').addEventListener('click', async () => {
  if (sbClient) await sbClient.auth.signOut();
  await syncSession(null);
  showMsg(document.getElementById('authBanner'), 'Signed out.', true);
});

// Boot
await loadConfig();
await loadPostPayJobs();
if (currentCode) {
  document.getElementById('codeInput').value = currentCode;
  await refreshChannel();
  if (peerToken) await pullViewerInbox();
}
setInterval(() => {
  if (currentCode) {
    refreshChannel();
    if (peerToken) pullViewerInbox();
  }
}, 4000);
