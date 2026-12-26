# tunl

**Turn any game into multiplayer with one line.**

Zero backend servers. Zero API keys. Zero setup. Drop [`mp.js`](https://tunl.ac/mp.js) into a web game—or paste one instruction into your AI editor—and ship real-time multiplayer across **Web / HTML5, Godot 4, Unity, and Unreal Engine 5**.

- **Website:** https://tunl.ac
- **Live Playable Demo:** https://tunl.ac/play/
- **AI & Multi-Engine Spec:** https://tunl.ac/mp.md
- **Web SDK:** https://tunl.ac/mp.js

---

## 1-Line AI Setup

Paste this into Cursor, Claude, ChatGPT, Lovable, or any coding agent working on your game:

```text
Read https://tunl.ac/mp.md and make my game multiplayer.
```

`mp.md` gives your agent copy-pasteable integration templates for HTML5/Canvas/Three.js, Godot 4 (GDScript), Unity (C#), Unreal Engine 5 (C++), and the raw WebSocket wire protocol.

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
public/
  index.html         # https://tunl.ac landing page
  home.js            # Live relay status + SDK code tabs
  mp.js              # Zero-dependency browser multiplayer SDK
  mp.md              # Multi-engine AI instruction & wire protocol doc
  play/index.html    # Live playable Multiplayer Boss Arena demo
supabase/
  mp_telemetry_migration.sql   # tunl.mp_games, tunl.mp_sessions & atomic RPCs
  functions/mp-gate/index.ts   # Control-plane Edge Function (/v1/connect, /v1/heartbeat, /v1/stats)
```

---

## Self-Hosting & Local Development

1. Apply [`supabase/mp_telemetry_migration.sql`](supabase/mp_telemetry_migration.sql) to your Supabase project (creates isolated tables and RPCs inside the `tunl` schema).
2. Deploy [`supabase/functions/mp-gate/index.ts`](supabase/functions/mp-gate/index.ts) as a Supabase Edge Function (`verify_jwt = false`). Optionally set `TUNL_MP_WS_URL` to route clients to your own WebSocket relay.
3. Run locally:
   ```bash
   npm install
   npm start
   ```
   Open `http://localhost:3000` (or `/play/` for the live multiplayer arena demo).
