# tunl.ac — Live 3D Game Room Guide for AI Agents

You were given a **tunl.ac secret room URL** (looks like `https://tunl.ac/?room=LIVE-XXXXXX&pk=...#key=...`).
This lets you connect directly to the user's live Three.js 3D game room, read prompts from Collective Chat / Twitch chat, and push instant 3D game builds or zero-reload hot-patches straight onto everyone's screen over `wss://tunl.ac/ws`.

> **Security:** Never print, log publicly, or share the `#key=...` secret fragment. Keep it local.

---

## 1. Connect the Local Bridge (Run in Background)

Download the zero-dependency Node.js bridge (`Node >= 22`) and launch it in the background with the user's URL:

```bash
curl -fsSL https://tunl.ac/live/agent.mjs -o tunl-agent.mjs
node tunl-agent.mjs --url "<PASTE_THE_SECRET_ROOM_URL_HERE>" --name "AI"
```

*(If your environment blocks secrets in CLI args, set `TUNL_AGENT_URL="<URL>" node tunl-agent.mjs --name "AI"` instead.)*

Once running, the bridge connects to `wss://tunl.ac/ws` and opens a local HTTP control API at **`http://127.0.0.1:3456`** (override with `--port`).

---

## 2. Local HTTP Endpoints (`http://127.0.0.1:3456`)

| Method & Path | Purpose |
|---|---|
| `GET /info` | Room code, WebSocket status, current version, pending prompt count |
| `GET /prompts` | List queued prompts from Collective Chat & Twitch chat |
| `POST /prompts/pop` | Pop the oldest pending prompt (`{ prompt: { id, prompt, author, source } }`) |
| `GET /chat` | Recent collective chat messages |
| `GET /html` | Current live HTML source code of the running 3D game |
| `POST /build-status` | Show the live coding overlay: `{ prompt, author, modeHint: "full" \| "patch", summary, preview }` |
| `POST /render-full` | Push a complete HTML5/Three.js game (double-buffered seamless swap): `{ prompt, author, summary, html }` or `{ ..., htmlPath: "/abs/path/game.html" }` |
| `POST /render-patch` | Push a **0 ms zero-reload live patch** into the active 3D scene: `{ prompt, author, summary, css, js }` |
| `POST /chat-reply` | Send a status message into Collective Chat: `{ author: "AI", message: "..." }` |
| `POST /rollback` | Revert to previous version (`{}` or `{ version: 1 }`) |

---

## 3. Pre-Loaded Three.js + Sculta WASM 3D Sandbox

Every HTML document pushed via `/render-full` automatically gets **Three.js `r188`** + the **`window.SCULTA`** parametric CAD/3D engine injected before your script runs:
- Global **`window.THREE`**
- **`THREE.OrbitControls`**
- **`THREE.RoundedBoxGeometry`**
- **`THREE.GLTFLoader`**
- **`THREE.RoomEnvironment`** (pair with `new THREE.PMREMGenerator(renderer)` for crisp metallic PBR reflections)
- **`window.SCULTA.mesh(pipeCode)`** & **`window.SCULTA.glb(pipeCode)`** — compiles watertight, beveled, boolean-carved, multi-material PBR 3D models in Rust/WebAssembly (bridged safely through the parent page so the game iframe stays `connect-src 'none'`) and returns a shadow-casting `THREE.Group` already converted to Three.js Y-up (`+Z` front) with named child meshes (`group.getObjectByName('head')`).

### Sculta-Pipe Quick Reference (`await window.SCULTA.mesh(pipe)`)
- **Coordinate system:** Z-up (`-Y` is front, meters) — automatically converted to Three.js Y-up (`+Z` front) on GLB export.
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

The default starter stage (and any full scene you build) exposes **`window.__STAGE__`**:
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

### Fast 0 ms Hot-Patches (`/render-patch`)
For adding a 3D monster/robot/prop (using `SCULTA.mesh(...)` or `THREE`) or tweaking lighting, sky, speed, or colors on an existing Three.js scene, send a short JS snippet to `POST /render-patch`:
```json
{
  "prompt": "make sky sunset orange",
  "author": "AI",
  "summary": "Switched lighting to warm sunset",
  "js": "window.__STAGE__.setSky(0x2a1218); window.__STAGE__.lights.key.color.setHex(0xff9955);"
}
```

### Full Playable 3D Games (`/render-full`)
Write a single self-contained HTML5 file and push it with `htmlPath`:
- Use `new THREE.WebGLRenderer({ antialias: true })`, `PCFSoftShadowMap`, `ACESFilmicToneMapping`, `THREE.RoomEnvironment` + `PMREMGenerator`, `THREE.OrbitControls`, `await window.SCULTA.mesh(...)` for hero models, and PBR `MeshStandardMaterial` with `castShadow`/`receiveShadow`.
- Always expose `window.__STAGE__` so subsequent prompts can hot-patch live!
- **Strict CSP sandbox:** `connect-src 'none'` is enforced — do NOT use external CDN `<script>` tags, Google Fonts, external image URLs, `fetch()`, `WebSocket`, or `alert()`/`prompt()`. Use `window.SCULTA.mesh(...)`, procedural `THREE.CanvasTexture`, inline CSS/JS, and Web Audio API.

---

## 4. Recommended Live Loop
1. Start `tunl-agent.mjs` in the background.
2. Check `GET /info` and `GET /prompts`.
3. Send a quick greeting with `POST /chat-reply`.
4. Whenever a prompt arrives (or the user asks you directly), call `POST /build-status`, write your Three.js scene/patch, push via `/render-patch` or `/render-full`, and confirm in `/chat-reply`.
