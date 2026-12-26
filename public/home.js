const SUPABASE_URL = 'https://pqrrgnvjocofeazswerw.supabase.co';
const SUPABASE_ANON_KEY = 'sb_publishable_tOu0bXrFAercs9IBDlPWuQ_xqGnFw8i';
const MP_GATE_URL = `${SUPABASE_URL}/functions/v1/mp-gate`;

const $ = (id) => document.getElementById(id);

const SNIPPETS = {
  web: `<script src="https://tunl.ac/mp.js"></script>
<script>
  const room = tunlMP.join(null, { game: 'my-game', name: 'Player 1' });
  room.showQR(); // floating room code + QR for friends or viewers

  // Send your position (auto-throttled to 15 Hz)
  room.setState({ x: player.x, y: player.y, hp: 100 });

  // Render everyone in the room
  room.onPlayers((players) => {
    remotePlayers = players.filter((p) => !p.isMe);
  });

  // Authoritative host state (bosses, waves, scores)
  if (room.isHost) room.setShared({ bossHp: 500 });
  room.onShared((world) => applyWorld(world));

  // Instant custom events
  room.emit('hit', { dmg: 25 });
  room.onEvent('hit', (data, from) => onHit(data, from));
</script>`,

  godot: `# Godot 4 — built-in WebSocketPeer (full drop-in script at https://tunl.ac/mp.md)
var ws := WebSocketPeer.new()
var topic := "realtime:mp:my-game:ROOM1"

func _ready():
  ws.connect_to_url(
    "wss://pqrrgnvjocofeazswerw.supabase.co/realtime/v1/websocket"
    + "?apikey=sb_publishable_tOu0bXrFAercs9IBDlPWuQ_xqGnFw8i&vsn=1.0.0"
  )

func send_state(pos: Vector2):
  ws.send_text(JSON.stringify({
    "topic": topic, "event": "broadcast", "ref": "2",
    "payload": { "type": "broadcast", "event": "__state",
                 "payload": { "id": my_id, "state": { "x": pos.x, "y": pos.y } } }
  }))`,

  unity: `// Unity C# — built-in ClientWebSocket (full MonoBehaviour at https://tunl.ac/mp.md)
using System.Net.WebSockets;

var uri = new Uri(
  "wss://pqrrgnvjocofeazswerw.supabase.co/realtime/v1/websocket" +
  "?apikey=sb_publishable_tOu0bXrFAercs9IBDlPWuQ_xqGnFw8i&vsn=1.0.0"
);
await ws.ConnectAsync(uri, CancellationToken.None);
await SendJson("{\\"topic\\":\\"realtime:mp:my-game:ROOM1\\",\\"event\\":\\"phx_join\\"," +
  "\\"payload\\":{\\"config\\":{\\"broadcast\\":{\\"self\\":false}}},\\"ref\\":\\"1\\"}");`,

  unreal: `// Unreal Engine 5 C++ — FWebSocketsModule (full class at https://tunl.ac/mp.md)
TSharedPtr<IWebSocket> Socket = FWebSocketsModule::Get().CreateWebSocket(
  TEXT("wss://pqrrgnvjocofeazswerw.supabase.co/realtime/v1/websocket"
       "?apikey=sb_publishable_tOu0bXrFAercs9IBDlPWuQ_xqGnFw8i&vsn=1.0.0")
);
Socket->OnConnected().AddLambda([Socket]() {
  Socket->Send(TEXT("{\\"topic\\":\\"realtime:mp:my-game:ROOM1\\",\\"event\\":\\"phx_join\\","
    "\\"payload\\":{\\"config\\":{\\"broadcast\\":{\\"self\\":false}}},\\"ref\\":\\"1\\"}"));
});
Socket->Connect();`,
};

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

async function checkRelayStatus() {
  const dot = $('relayHealthDot');
  const txt = $('relayHealthText');
  const t0 = performance.now();
  try {
    const res = await fetch(`${MP_GATE_URL}/v1/stats`, {
      headers: { apikey: SUPABASE_ANON_KEY },
      cache: 'no-store',
    });
    const ms = Math.round(performance.now() - t0);
    if (!res.ok) throw new Error('offline');
    const data = await res.json();
    if (dot) dot.className = 'status-dot ok';
    const parts = [`Relay operational · ${ms}ms`];
    if (data.active_players > 0) {
      parts.push(`${data.active_players} active player${data.active_players === 1 ? '' : 's'}`);
    }
    if (data.games_count > 0) {
      parts.push(`${data.games_count} game${data.games_count === 1 ? '' : 's'} connected`);
    }
    if (txt) txt.textContent = parts.join(' · ');
  } catch {
    if (dot) dot.className = 'status-dot';
    if (txt) txt.textContent = 'Relay status unavailable';
  }
}

function initTabs() {
  let activeTab = 'web';
  const codeEl = $('sdkCodeBlock');
  const btns = Array.from(document.querySelectorAll('.tab-btn'));

  function render(key) {
    activeTab = key;
    if (codeEl) codeEl.textContent = SNIPPETS[key] || SNIPPETS.web;
    btns.forEach((b) => b.classList.toggle('active', b.dataset.tab === key));
  }

  btns.forEach((b) => b.addEventListener('click', () => render(b.dataset.tab)));
  render('web');

  const copyBtn = $('btnCopySnippet');
  if (copyBtn) {
    copyBtn.addEventListener('click', async () => {
      await copyText(SNIPPETS[activeTab] || SNIPPETS.web);
      copyBtn.textContent = 'Copied';
      setTimeout(() => { copyBtn.textContent = 'Copy'; }, 1400);
    });
  }
}

function initHeroCopy() {
  const btn = $('btnCopyMpPrompt');
  const promptEl = $('mpPromptBox');
  const banner = $('mpBanner');
  if (!btn || !promptEl) return;

  btn.addEventListener('click', async () => {
    await copyText(promptEl.textContent.trim());
    const label = btn.querySelector('span');
    if (label) label.textContent = 'Copied';
    if (banner) {
      banner.textContent = 'Copied. Paste this into Cursor, Claude, ChatGPT, or Lovable inside your game project.';
      banner.className = 'notice ok';
    }
    setTimeout(() => {
      if (label) label.textContent = 'Copy instruction';
    }, 1800);
  });
}

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('./sw.js').catch(() => {});
}

initHeroCopy();
initTabs();
checkRelayStatus();
