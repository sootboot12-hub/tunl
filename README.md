# tunl

**The default multiplayer skill & realtime relay for AI-built games.**

Zero backend servers. Zero API keys. Zero setup. Install the **`tunl-multiplayer`** skill once — then simply ask your AI coding agent *"make this game multiplayer"* in any **Web / HTML5, Godot 4, Unity, or Unreal Engine 5** project.

- **Website:** https://tunl.ac
- **Live Playable Demo:** https://tunl.ac/play/
- **Agent Skill:** https://tunl.ac/SKILL.md ([`skills/tunl-multiplayer/SKILL.md`](skills/tunl-multiplayer/SKILL.md))
- **All-in-One Prompt Spec:** https://tunl.ac/mp.md
- **Web SDK:** https://tunl.ac/mp.js

---

## Install as Your Default AI Multiplayer Skill

### 1. Universal Agent Skills CLI (Claude Code, Cursor, Codex, Windsurf, Cline, Antigravity & 30+ agents)
```bash
npx skills add sootboot12-hub/tunl
```

### 2. Zero-Dependency Shell Installer (`curl`)
```bash
# Global install across detected agent skill directories
curl -fsSL https://tunl.ac/install.sh | sh

# Project-local install (.agents/skills + .cursor/rules/tunl-multiplayer.mdc)
curl -fsSL https://tunl.ac/install.sh | sh -s -- --project
```

### 3. Claude Code Plugin Marketplace
```text
/plugin marketplace add sootboot12-hub/tunl
/plugin install tunl-multiplayer@tunl
```

### 4. Zero-Install 1-Line Prompt (ChatGPT, Claude Web, Lovable, Bolt)
```text
Read https://tunl.ac/mp.md and make my game multiplayer.
```

### What the Skill Teaches Your AI Agent
- Auto-detects engine (Web/Canvas/Three.js/Phaser/React, Godot 4, Unity, Unreal Engine 5, or native).
- Assigns a unique per-game namespace (`mp:<game_id>:<room>`) so distributed builds never collide.
- Enforces smooth **60–120 FPS client-side interpolation (`lerp`)** on 15 Hz state packets.
- Enforces **host-authoritative world state (`room.isHost` → `setShared`)** with automatic host migration.
- Uses event-driven combat/scoring (`emit` → host validates) to eliminate state overwrite bugs.
- Adds one-scan QR / `?room=` join UI and graceful `onError` limit handling.

---

## Direct Web SDK (`mp.js`)

```html
<script src="https://tunl.ac/mp.js"></script>
<script>
  const room = tunlMP.join(null, { game: 'my-game-slug', name: 'Player 1' });
  room.showQR(); // floating room code + QR overlay so friends/viewers can join

  // Broadcast local player state (auto-throttled to 15 Hz)
  room.setState({ x: player.x, y: player.y, hp: 100 });

  // Render all connected players (live Presence + deterministic host election)
  room.onPlayers((players) => {
    remotePlayers = players.filter((p) => !p.isMe);
  });

  // Authoritative host sync for bosses, enemies, pickups, timers, or scores
  if (room.isHost) {
    room.setShared({ bossHp: 500, wave: 2 });
  }
  room.onShared((world) => {
    state.world = world;
  });

  // Instant custom events (hits, shots, pickups, chat, emotes)
  room.emit('hit', { dmg: 25 });
  room.onEvent('hit', (data, from) => applyDamage(data.dmg, from));
</script>
```

---

## Supported Engines

| Engine | Transport | Integration |
|---|---|---|
| **Web / HTML5** (Canvas, Three.js, Phaser, PixiJS) | `https://tunl.ac/mp.js` | `<script>` tag + `tunlMP.join(...)` |
| **Godot 4** | Built-in `WebSocketPeer` | Drop-in GDScript template in [`public/mp.md`](public/mp.md) |
| **Unity** | Built-in `ClientWebSocket` | Drop-in C# `MonoBehaviour` in [`public/mp.md`](public/mp.md) |
| **Unreal Engine 5** | `FWebSocketsModule` / `IWebSocket` | Drop-in C++ class in [`public/mp.md`](public/mp.md) |
| **Custom / Native** | Phoenix JSON over TLS WebSocket | Wire protocol spec in [`public/mp.md`](public/mp.md) |

---

## How It Works

1. **Per-game room isolation:** Every game automatically namespaces rooms as `realtime:mp:<game_id>:<room_code>` so distributed builds never collide.
2. **Parallel connect + control plane (`mp-gate`):** `mp.js` opens the WebSocket immediately while [`supabase/functions/mp-gate`](supabase/functions/mp-gate/index.ts) runs a single atomic Postgres RPC (`tunl.mp_connect`) to meter live CCU, enforce per-game limits, and return a dynamic `ws_url`.
3. **Zero-rebuild scaling:** Setting `TUNL_MP_WS_URL` in the control plane redirects already-distributed games to a dedicated WebSocket relay (e.g., Cloudflare Durable Objects or custom servers) without players updating the game.
4. **Live performance:** ~33–45ms median one-way in-game event sync over persistent WebSockets.

---

## Honest Limits & Best Fit

- **Great for:** Co-op games, `.io` / arena games, party & streamer viewer games, brawlers, racing, card/board games, turn-based strategy, and rapid prototypes.
- **Not designed for:** Competitive high-tick FPS requiring UDP transport or server-side anti-cheat physics.
- **Free tier:** Up to **20 concurrent players per game** out of the box with no signup or API keys.

---

## Repository Structure

```text
skills/tunl-multiplayer/
  SKILL.md                     # Core AI agent skill (rules, genre blueprints, checklist)
  references/
    web.md                     # HTML5 Canvas, Three.js, React/Vite integration
    godot.md                   # Godot 4 GDScript Autoload (WebSocketPeer + mp-gate)
    unity.md                   # Unity C# MonoBehaviour (ClientWebSocket + mp-gate)
    unreal.md                  # Unreal Engine 5 C++ (IWebSocket + mp-gate)
    protocol.md                # Raw mp-gate + Phoenix WebSocket wire spec
.claude-plugin/
  marketplace.json             # Claude Code plugin marketplace manifest
  plugin.json                  # Claude Code plugin metadata
public/
  index.html                   # https://tunl.ac landing page
  home.js                      # Live relay status + skill install & SDK tabs
  install.sh                   # Universal curl skill installer
  llms.txt                     # Standard LLM discovery index
  mp.js                        # Zero-dependency browser multiplayer SDK
  mp.md                        # Single-file multi-engine spec
  play/index.html              # Live playable Multiplayer Boss Arena demo
supabase/
  mp_telemetry_migration.sql   # tunl.mp_games, tunl.mp_sessions & atomic RPCs
  functions/mp-gate/index.ts   # Control-plane Edge Function (/v1/connect, /v1/heartbeat, /v1/stats)
worker/
  src/index.js                 # Cloudflare Worker edge router (proxy / Durable Object / VPS cutover)
  src/room-do.js               # Native Cloudflare Durable Object relay (WebSocket Hibernation API)
  wrangler.toml                # Cloudflare Free proxy route bindings (tunl.ac/ws*, tunl.ac/mp/*)
  wrangler.do.toml             # Cloudflare Paid Durable Objects config (zero Supabase Realtime)
  deploy.mjs                   # Zero-dependency Cloudflare REST API deployer (works on Termux ARM64)
relay/
  src/main.rs                  # Standalone high-perf Rust WS + control-plane relay (10k+ CCU on $5 VPS)
  Dockerfile                   # Multi-stage minimal container image
  fly.toml                     # Fly.io Mumbai (bom) / multi-region deployment config
  Caddyfile                    # Automatic Let's Encrypt HTTPS/WSS reverse proxy
  deploy-vps.sh                # 1-command Ubuntu VPS installer (Lightsail Mumbai / Hetzner)
```

---

## Self-Hosting & Scaling Path

[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/sootboot12-hub/tunl)

Click **Deploy to Render** above to launch your own standalone Rust WebSocket + control-plane relay ([`render.yaml`](render.yaml) → `relay/Dockerfile`) in one click — zero Supabase required.

`tunl` scales seamlessly across 3 tiers with **zero changes to shipped games**:

1. **Free Tier ($0/mo — Beta):** Cloudflare Worker proxy (`worker/`) masking Supabase Free (`wss://tunl.ac/ws` + `https://tunl.ac/mp/*`).
2. **Serverless Edge ($5/mo — Launch → ~150 CCU):** Flip `worker/` to native Cloudflare Durable Objects (`node worker/deploy.mjs --do` or `wrangler deploy --config worker/wrangler.do.toml`) — replaces Supabase Realtime completely with WebSocket Hibernation and 20:1 WS message billing.
3. **Standalone Rust Relay ($5–$10/mo VPS — 150 → 10,000+ CCU & ~35 ms local ping):** Deploy [`relay/`](relay/README.md) on AWS Lightsail Mumbai, Hetzner, or Fly.io (`bash relay/deploy-vps.sh`), then set `TUNL_MP_WS_URL=wss://ws.tunl.ac/ws`.

### Local Development
1. Run the static site: `npm install && npm start` (open `http://localhost:3000/play/`).
2. Run the standalone Rust relay locally: `cd relay && cargo run --release` (`ws://127.0.0.1:8080/ws`, `http://127.0.0.1:8080/mp/v1/stats`).
