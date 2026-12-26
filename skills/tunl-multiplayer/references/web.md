# tunlMP — Web / Browser Integration Reference

Works in vanilla HTML5 Canvas, Three.js, Phaser, PixiJS, React, Next.js, Vite, Svelte, Lovable, Bolt, and single-file HTML games.

## 1. Loading `mp.js`

### Plain HTML / Single-file / Phaser / Three.js
Place before your game script:
```html
<script src="https://tunl.ac/mp.js"></script>
```

### React / Vite / Next.js (Dynamic Script Loader)
```ts
let mpReady: Promise<any> | null = null;

export function loadTunlMP(): Promise<any> {
  if ((window as any).tunlMP) return Promise.resolve((window as any).tunlMP);
  if (!mpReady) {
    mpReady = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = 'https://tunl.ac/mp.js';
      s.async = true;
      s.onload = () => resolve((window as any).tunlMP);
      s.onerror = () => reject(new Error('Failed to load https://tunl.ac/mp.js'));
      document.head.appendChild(s);
    });
  }
  return mpReady;
}
```
Always call `room.leave()` inside React's `useEffect` cleanup (`return () => room.leave()`).

---

## 2. Full `tunlMP.join(roomCode, opts)` API

```js
const room = tunlMP.join(null, {
  game: 'your-unique-game-slug', // REQUIRED for distributed builds (isolated namespace)
  name: 'PlayerName',            // optional display name (max 24 chars)
  color: '#22d3ee',              // optional hex color
  maxHz: 15,                     // state broadcast rate cap (1..30, default 15)
  syncUrl: true,                 // keeps ?room=CODE in browser URL (default true)
  initialState: { x: 0, y: 0 },  // optional initial state sent on connect
});
```

### Properties
- `room.id` — unique local player ID (`p_xxxxxxxx`)
- `room.code` — room code (auto-read from `?room=` or generated as `MP-XXXX`)
- `room.gameId` — normalized game slug
- `room.isHost` — `true` if this client is the elected authoritative host (oldest peer; migrates automatically if host leaves)
- `room.hostId` — ID of current host
- `room.plan` / `room.maxCcu` — active plan (`'free'`) and per-game concurrent cap (`20`)
- `room.players` — map of `playerId -> { id, name, color, isMe, joinedAt, state, updatedAt }`

### Methods
- `room.setState(patch)` — merges patch into local player state and broadcasts (auto-throttled to `maxHz` & deduped)
- `room.onPlayers((playersArray, playersMap) => {})` — fires on join, leave, and remote state updates
- `room.setShared(patch)` — host-only authoritative shared world state (no-op if `!room.isHost`)
- `room.onShared((worldState) => {})` — fires whenever host updates shared state
- `room.getShared()` — returns latest shared world state object
- `room.emit(eventName, data)` — immediate broadcast event (shots, hits, pickups, chat, emotes)
- `room.onEvent(eventName, (data, fromPlayer) => {})` — subscribe to custom events
- `room.onConnect((info) => {})` — fires once joined to realtime channel
- `room.onError((err) => {})` — fires on CCU cap (`429`) or gate rejection
- `room.showQR({ position: 'top-right' | 'top-left' | 'bottom-right' })` — built-in floating QR + room code + Copy Link widget
- `room.getJoinUrl()` — shareable URL with `?room=<CODE>`
- `room.leave()` — cleanly closes WebSocket, stops timers, and removes QR widget

---

## 3. Authoritative Combat & Scoring Pattern (No Race Conditions)

Never let both players directly mutate the same score or boss HP in `setState`. Instead:
1. Shooter emits an instant event:
   ```js
   room.emit('shoot', { x: p.x, y: p.y, vx, vy });
   room.emit('hitBoss', { dmg: 20 });
   ```
2. Everyone renders the visual bullet immediately on `onEvent('shoot', ...)`.
3. **Only the host** mutates HP/scores and pushes `setShared(...)`:
   ```js
   room.onEvent('hitBoss', (data, from) => {
     if (!room.isHost) return;
     world.bossHp = Math.max(0, world.bossHp - (Number(data?.dmg) || 0));
     world.scores[from.id] = (world.scores[from.id] || 0) + 20;
     room.setShared(world);
   });
   ```

---

## 4. Three.js 3D Interpolation Snippet

```js
// Send compact rounded transform at 15 Hz
room.setState({
  x: +mesh.position.x.toFixed(2),
  y: +mesh.position.y.toFixed(2),
  z: +mesh.position.z.toFixed(2),
  ry: +mesh.rotation.y.toFixed(2),
});

// Smoothly interpolate remote meshes every frame
const t = Math.min(1, dt * 12);
remoteMesh.position.lerp(remoteTargetPos, t);
remoteMesh.rotation.y += (remoteTargetRy - remoteMesh.rotation.y) * t;
```
