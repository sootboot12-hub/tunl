# tunlMP — Make Any Browser Game Multiplayer in 5 Lines

You have been asked to make a browser game multiplayer using **tunlMP** (`https://tunl.ac/mp.js`).
Zero backend server, zero API keys, zero npm packages required. Works in HTML5 Canvas, Three.js, Phaser, React, Lovable, Bolt, Replit, or plain `index.html`.

---

## 1. Include the 1-Line Script
Add this to the game's HTML `<head>` or before your game script:
```html
<script src="https://tunl.ac/mp.js"></script>
```

## 2. Join a Room & Sync Players
```js
// Auto-reads `?room=` from URL, or creates a new room code & updates the URL automatically
const room = tunlMP.join(null, { name: "Player", maxHz: 15 });

// Drop a live QR + player counter overlay in the corner so viewers/friends can scan & join!
room.showQR({ position: "top-right" });

// Track remote players (interpolate x/y in your render loop for smooth movement)
let remotePlayers = [];
room.onPlayers((list) => {
  remotePlayers = list.filter((p) => !p.isMe);
});

// Receive instant game events (shots, hits, emotes, chat)
room.onEvent("shoot", (data, from) => {
  spawnBullet(data.x, data.y, data.vx, data.vy, from.color);
});

// Receive shared world state (boss HP, score, enemies, round timer) owned by the room host
room.onShared((world) => {
  if (world.boss) Object.assign(boss, world.boss);
});

// Inside your game loop:
// 1) Broadcast your own player state (auto-throttled to maxHz and deduped!)
room.setState({ x: Math.round(player.x), y: Math.round(player.y), hp: player.hp });

// 2) Only the host updates shared world objects (boss, enemies, timers)
if (room.isHost) {
  room.setShared({ boss: { x: Math.round(boss.x), y: Math.round(boss.y), hp: boss.hp } });
}

// 3) Emit instant actions when shooting / scoring / hitting
room.emit("shoot", { x: player.x, y: player.y, vx: 300, vy: 0 });
```

## API Reference
| Method / Property | Purpose |
| :--- | :--- |
| `tunlMP.join(code?, opts?)` | Joins `code` (or `?room=` URL param, or generates a new `MP-XXXX` room). Options: `{ name, color, maxHz, initialState }` |
| `room.id`, `room.code`, `room.isHost` | Your unique player ID, room code, and automatic host-election flag |
| `room.setState(obj)` | Syncs your player's state (`x, y, hp, score...`) — auto-throttled (default 15 Hz) |
| `room.onPlayers(fn)` | Callback `(playersArray, playersMap)` whenever anyone joins, leaves, or moves |
| `room.setShared(obj)` | Host-only shared world state sync (enemies, boss HP, wave, score) |
| `room.onShared(fn)` | Callback `(sharedObj)` for shared world state updates |
| `room.emit(event, data)` | Sends an instant event to all other players in the room |
| `room.onEvent(event, fn)` | Callback `(data, fromPlayer)` for incoming events |
| `room.showQR({ position })` | Renders a live join QR code + online count widget (`"top-right"`, `"top-left"`, `"bottom-right"`) |

## Best Practices for Smooth Multiplayer
1. Round coordinates (`Math.round(x)`) before `room.setState()` to keep packets tiny.
2. Smoothly lerp remote players (`rx += (targetX - rx) * 0.25`) in `requestAnimationFrame` so 15 Hz sync looks 60 FPS silky.
3. Let `if (room.isHost)` control shared NPCs/bosses/pickups so every player sees the same boss and score.
