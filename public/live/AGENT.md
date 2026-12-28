# tunl.ac — Live 3D Session Bridge for AI Agents

You were given a **tunl.ac live session URL**, e.g.:
`https://tunl.ac/ai.md?r=LIVE-XXXXXX#k=<SECRET>`
*(Legacy format `https://tunl.ac/?room=LIVE-XXXXXX&pk=...#key=...` is also supported.)*

This connects you directly to the user's live browser 3D game room over `wss://tunl.ac/ws`. You can receive Collective Chat / Twitch `!prompt` requests in real time and push full Three.js + Sculta 3D builds or 0 ms hot-patches straight onto everyone's screen.

> **Security:** Never print, echo, log publicly, or share the `#k=...` / `#key=...` secret fragment. Keep it local.

---

## 1. Connect Immediately (Run in Background)

Download the zero-dependency Node.js bridge (`Node >= 22`) and start it in the background using the **exact full URL the user pasted** (including `#k=...`):

```bash
curl -fsSL https://tunl.ac/live/agent.mjs -o .tunl-agent.mjs
TUNL_AGENT_URL="<PASTE_THE_FULL_SESSION_URL_HERE>" node .tunl-agent.mjs --name "AI"
```

*(You can also pass `--url "<URL>"` or the URL as a positional argument, or `--port 3456`. If port `3456` is busy, `agent.mjs` auto-selects the next free port and prints `TUNL_BRIDGE_READY room=... api=http://127.0.0.1:<PORT>`.)*

Once connected, the user's browser automatically switches to **AI Connected** and routes incoming `!prompt` messages straight to your bridge.

---

## 2. Local HTTP Control API (`http://127.0.0.1:3456`)

| Method & Path | Purpose |
|---|---|
| `GET /info` | Room code, WebSocket status, current version, pending prompt count, live stage URL |
| `GET /wait?timeout=120` | **Event-driven long-poll** — returns immediately when a new prompt arrives (`{ prompts, count }`) or after `timeout` seconds (`{ timeout: true, prompts: [] }`). Add `&pop=1` to pop the oldest prompt atomically. |
| `GET /prompts` | List queued prompts from Collective Chat & Twitch chat |
| `POST /prompts/pop` | Pop the oldest pending prompt (`{ prompt: { id, prompt, author, source } }`) |
| `GET /chat` | Recent collective chat messages |
| `GET /html` | Current live HTML source code of the running 3D game |
| `POST /build-status` | Show the live coding overlay: `{ prompt, author, modeHint: "full" \| "patch", summary, preview }` |
| `POST /render-full` | Push a complete HTML5/Three.js game (double-buffered zero-flash swap): `{ prompt, author, summary, html }` or `{ ..., htmlPath: "/abs/path/game.html" }` |
| `POST /render-patch` | Push a **0 ms zero-reload live patch** into the active 3D scene: `{ prompt, author, summary, css, js }` |
| `POST /chat-reply` | Send a message into Collective Chat: `{ author: "AI", message: "..." }` |
| `POST /rollback` | Revert to previous version (`{}` or `{ version: 1 }`) |

---

## 3. Recommended Live Agent Loop

1. Launch `.tunl-agent.mjs` in the background with the user's session URL.
2. Verify connection with `curl -s http://127.0.0.1:3456/info`.
3. Greet the room:
   ```bash
   curl -s -X POST http://127.0.0.1:3456/chat-reply -H "Content-Type: application/json" \
     -d '{"author":"AI","message":"Connected! Send !prompt <idea> or tell me what 3D scene/game to build."}'
   ```
4. Check `GET /prompts` (or wait for the next live prompt without polling via `curl -s "http://127.0.0.1:3456/wait?timeout=120&pop=1"`).
5. When building: call `POST /build-status`, push your update with `POST /render-patch` (for 0 ms scene additions/tweaks) or `POST /render-full` (for brand-new playable 3D games), and confirm via `POST /chat-reply`.

---

## 4. Pre-Loaded Three.js r188 + Sculta WASM 3D Sandbox

Every HTML document pushed via `/render-full` automatically gets **Three.js `r188`** + **`window.SCULTA`** injected before your script runs:
- Global **`window.THREE`**
- **`THREE.OrbitControls`**
- **`THREE.RoundedBoxGeometry`**
- **`THREE.GLTFLoader`**
- **`THREE.RoomEnvironment`** (pair with `new THREE.PMREMGenerator(renderer)` for crisp PBR reflections)
- **`window.SCULTA.mesh(pipeCode)`** & **`window.SCULTA.glb(pipeCode)`** — compiles watertight, beveled, boolean-carved, multi-material PBR 3D models in Rust/WebAssembly (bridged safely through the parent page so the iframe keeps `connect-src 'none'`) and returns a shadow-casting `THREE.Group` already converted to Three.js Y-up (`+Z` front) with named child meshes (`group.getObjectByName('head')`).

### Sculta-Pipe Quick Reference (`await window.SCULTA.mesh(pipe)`)
- **Coordinates:** Z-up (`-Y` is front, meters) — auto-converted to Three.js Y-up (`+Z` front) on GLB export.
- **Part naming rule:** Assign every visible part to a variable (`torso = ...`, `head = ...`, `visor = ...`). Prefix temporary helper meshes with `_` (`_cut = ...`). Never end a multi-line script with an unnamed expression.
- **Primitives:** `box(sx,sy,sz)`, `cyl(r,h,segs=32,axis="z"|"x"|"y")`, `cone(r0,r1,h)`, `sphere(r)`, `torus(R,r)`, `pipe(ro,ri,h)`, `revolve([(r,z),...])`, `extrude2d([(x,y),...],d0,d1,plane="xy"|"xz"|"yz")`, `loft([(z,[(x,y),...]),...])`, `gear(z,m=,h=,bore=)`, `tube([(x,y,z),...],r=)`, `text3d("T",height=,depth=)`.
- **Pipe operators:** `| bevel("all"|"vertical"|"top_rim"|"sharp", w, segs=2)`, `| add(b, at=(x,y,z))`, `| cut(b, at=(x,y,z))`, `| smooth_add(b, r)`, `| smooth_cut(b, r)`, `| shell(t)`, `| mirror("x"|"y"|"z")`, `| radial(n, r=, axis="z")`, `| move(x,y,z)`, `| rot(rx,ry,rz)`, `| scale(sx,sy,sz)`, `| deform("bend"|"twist"|"taper"|"noise", ...)`, `| mat("name", color=(r,g,b), metallic=0..1, roughness=0..1, emissive=(r,g,b))` *(colors are `0..1` RGB tuples, NOT hex strings)*.

```js
// Example: Spawn a beveled boolean-carved Sculta 3D mech in a 0 ms hot-patch
(async () => {
  const S = window.__STAGE__;
  const mech = await window.SCULTA.mesh(`
    torso = box(2.0, 1.2, 1.8) | bevel("all", 0.14, segs=2) | cut(box(0.8, 0.4, 0.7), at=(0,-0.55,0.1)) | move(0,0,2.4) | mat("armor", color=(0.24,0.31,0.44), metallic=0.84, roughness=0.26)
    core  = cyl(0.28, 0.2, axis="y") | move(0,-0.48,2.5) | mat("core", color=(0.08,0.85,1.0), emissive=(0.12,0.92,1.0), metallic=0.1, roughness=0.15)
    head  = box(1.1, 0.95, 0.8) | bevel("all", 0.12, segs=2) | move(0,0,3.8) | mat("armor", color=(0.24,0.31,0.44), metallic=0.84, roughness=0.26)
    visor = box(0.9, 0.18, 0.24) | bevel("all", 0.04) | move(0,-0.45,3.84) | mat("visor", color=(1.0,0.16,0.34), emissive=(1.0,0.18,0.36), metallic=0.1, roughness=0.12)
    legs  = cyl(0.28, 1.5) | move(0.55,0,0.75) | mirror("x") | mat("chassis", color=(0.14,0.17,0.23), metallic=0.78, roughness=0.38)
  `);
  S.clearCenterpiece && S.clearCenterpiece();
  S.addEntity('sculta_mech', mech);
  S.addUpdate('sculta_mech', (dt, t) => { mech.position.y = Math.sin(t * 2) * 0.12; });
})();
```

### Starter Stage API (`window.__STAGE__`)
```js
window.__STAGE__ = {
  THREE, scene, camera, renderer, controls,
  lights: { hemi, key, rim },
  ground, grid, entities, speed,
  addEntity(id, object3D),        // replaces same id cleanly
  addUpdate(id, (dt, t) => {}),   // runs every animation frame
  clearCenterpiece(),             // hides starter sculpture
  setSky(hexColor),
};
```

### Strict Sandbox CSP Rules
- `connect-src 'none'` is enforced inside the game iframe — do **NOT** use external CDN `<script>` tags, Google Fonts, external image URLs, `fetch()`, `WebSocket`, or `alert()`/`prompt()`.
- Use global `THREE`, `window.SCULTA.mesh(...)`, procedural `THREE.CanvasTexture`, inline CSS/JS, and Web Audio API.
- Always expose `window.__STAGE__` on full games so follow-up prompts can hot-patch live in 0 ms!
