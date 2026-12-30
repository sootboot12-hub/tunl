// One continuous map. Grid coordinates are only used for streaming and camera motion.
import { acquirePhoenixMux, buildRoomWsUrl } from './ws-mux.js';
import { getRuntimeConfig } from './runtime-config.js';
import { THREE_VENDOR_URL, TUNL_WS_URL } from './shared.js';
import { PLAYER, WorldPlayer, playerProfile, createRig } from './world-player.js';
import { computeBuildBounds, countExpandedPrimitives } from './world-project.js';
const PLOT_STRIDE = 38;
const CHUNK_PLOTS = 4;
const FULL_RADIUS = 2;
const LOD_RADIUS = 6;
const PLOT_HALF = 32;
const PLOT_MAX_Y = 64;
const MAX_GROUPS = 16;
const MAX_GROUP_DEPTH = 4;
const MAX_EXPANDED_PRIMITIVES = 160;
export function plotToChunk(gx, gz) {
  return [Math.floor(gx / CHUNK_PLOTS), Math.floor(gz / CHUNK_PLOTS)];
}

function clamp(v, min, max, fb = 0) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fb;
  return Math.max(min, Math.min(max, n));
}

function cleanHex(raw, fb = '#38bdf8') {
  const s = String(raw || '').trim().toLowerCase();
  return /^#[0-9a-f]{6}$/.test(s) ? s : fb;
}

// Lazy load Three.js r188 vendor bundle onto parent window
let threeLoadPromise = null;
export function loadThreeVendor() {
  if (window.THREE) return Promise.resolve(window.THREE);
  if (threeLoadPromise) return threeLoadPromise;
  threeLoadPromise = new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = THREE_VENDOR_URL;
    s.async = true;
    s.onload = () => {
      if (window.THREE) resolve(window.THREE);
      else reject(new Error('Three.js bundle failed to initialize'));
    };
    s.onerror = () => {
      threeLoadPromise = null;
      reject(new Error('Failed to load Three.js vendor bundle'));
    };
    document.head.appendChild(s);
  });
  return threeLoadPromise;
}

export class SharedCubeWorld {
  constructor({
    container,
    initialFocus = null,
    playerName = 'Builder',
    compileScultaGlb = null,
    onStats = () => {},
    onSelectBuild = () => {},
    onFocusChange = () => {},
  }) {
    this.container = container;
    this.focusGx = initialFocus?.[0] ?? 0;
    this.focusGz = initialFocus?.[1] ?? 0;
    this.playerName = String(playerName || 'Builder').slice(0, 24);
    this.profile = playerProfile();
    this.playerId = this.profile.id;
    this.rigAssets = new Map();
    this.solids = [];
    this.stick = {x:0,z:0};
    this.compileScultaGlb = compileScultaGlb;

    this.onStats = onStats;
    this.onSelectBuild = onSelectBuild;
    this.onFocusChange = onFocusChange;

    this.THREE = null;
    this.scene = null;
    this.camera = null;
    this.renderer = null;
    this.player = null;
    this.gltfLoader = null;

    this.builds = new Map();
    this.rendered = new Map();
    this.geoCache = new Map();
    this.matCache = new Map();

    // Spatial networking
    this.chunkSubs = new Map(); // "cx,cz" -> sub
    this.avatars = new Map();   // peerId -> { id, name, color, group, targetPos, curPos, lastSeen }
    this.lastAvatarBroadcast = 0;
    this.lastSentAvatarPos = null;

    this.keys = new Set();
    this.lookPointer = null;
    this.walkPointer = null;
    this.rafId = null;
    this.clock = null;
    this.elapsed = 0;
    this.disposed = false;
    this.input = new AbortController();

    this._onResize = this._onResize.bind(this);
    this._onKeyDown = this._onKeyDown.bind(this);
    this._onKeyUp = this._onKeyUp.bind(this);
    this._onPointerDown = this._onPointerDown.bind(this);
    this._onPointerUp = this._onPointerUp.bind(this);
    this._onPointerMove = this._onPointerMove.bind(this);
    this._animate = this._animate.bind(this);
  }

  async init() {
    this.THREE = await loadThreeVendor();
    if (this.disposed) return;
    const THREE = this.THREE;
    if (THREE.GLTFLoader) this.gltfLoader = new THREE.GLTFLoader();

    const scene = new THREE.Scene();
    scene.background = new THREE.Color(0x09090b);
    scene.fog = new THREE.FogExp2(0x09090b, 0.0052);
    this.scene = scene;

    const w = this.container.clientWidth || window.innerWidth;
    const h = this.container.clientHeight || window.innerHeight;
    const camera = new THREE.PerspectiveCamera(63, w / h, 0.045, 420);
    this.camera = camera;

    const renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
    renderer.setSize(w, h);
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.15;
    this.renderer = renderer;

    this.container.innerHTML = '';
    this.container.appendChild(renderer.domElement);

    if (THREE.RoomEnvironment && THREE.PMREMGenerator) {
      const pmrem = new THREE.PMREMGenerator(renderer);
      scene.environment = pmrem.fromScene(new THREE.RoomEnvironment(), 0.04).texture;
      scene.environmentIntensity = 0.72;
      pmrem.dispose();
    }

    // ONE shared lighting rig for the entire world (zero per-plot shadow map explosion!)
    const hemi = new THREE.HemisphereLight(0xcbd5e1, 0x18181b, 0.88);
    scene.add(hemi);

    const key = new THREE.DirectionalLight(0xffffff, 2.05);
    key.position.set(24, 42, 28);
    key.castShadow = true;
    const shadowSize = window.innerWidth < 768 ? 1024 : 2048;
    key.shadow.mapSize.set(shadowSize, shadowSize);
    key.shadow.camera.near = 4;
    key.shadow.camera.far = 160;
    key.shadow.camera.left = -64;
    key.shadow.camera.right = 64;
    key.shadow.camera.top = 64;
    key.shadow.camera.bottom = -64;
    key.shadow.bias = -0.0005;
    scene.add(key);
    scene.add(key.target);
    this.keyLight = key;

    const rim = new THREE.DirectionalLight(0x38bdf8, 0.95);
    rim.position.set(-28, 18, -28);
    scene.add(rim);

    // Infinite ground plane + subtle architectural world grid (tracks camera chunk!)
    const ground = new THREE.Mesh(
      new THREE.PlaneGeometry(760, 760),
      new THREE.MeshStandardMaterial({ color: 0x0b0b10, roughness: 0.84, metalness: 0.14 }),
    );
    ground.rotation.x = -Math.PI / 2;
    ground.position.y = -0.06;
    ground.receiveShadow = true;
    scene.add(ground);
    this.groundPlane = ground;

    const grid = new THREE.GridHelper(380, 40, 0x2a2a38, 0x171720);
    grid.position.y = -0.02;
    scene.add(grid);
    this.worldGrid = grid;

    this.player = new WorldPlayer(THREE, this.profile, this.rigAssets);
    this.player.position.set(this.focusGx*PLOT_STRIDE,0,this.focusGz*PLOT_STRIDE+7);
    scene.add(this.player.rig.group);
    this._bindPlayerInput(renderer.domElement);
    this._syncRenderedRing();
    this._syncChunkSubscriptions();

    window.addEventListener('resize', this._onResize);
    window.addEventListener('keydown', this._onKeyDown);
    window.addEventListener('keyup', this._onKeyUp);

    this.clock = new THREE.Clock();
    this._animate();
    this._emitStats();
  }

  setPlayerName(name) {
    this.playerName = String(name || 'Builder').slice(0, 24) || 'Builder';
  }

  applyBuild(key, build) {
    if (build.removed) this.builds.delete(key);
    else this.builds.set(key, build);
    this._syncRenderedRing();
    this._emitStats();
  }

  focusBuild([x,z]) {
    if (!this.player) return;
    this.player.position.set(x,0,z+8);
    this.player.yaw = 0;
    this.player.pitch = 0;
    this._resetInput();
  }

  _bindPlayerInput(canvas) {
    const options = {signal:this.input.signal};
    this.viewButton = document.getElementById('world-view');
    this.joystick = document.getElementById('world-joystick');
    this.viewButton?.classList.remove('hidden');
    this._viewLabel();
    this.viewButton?.addEventListener('click', () => this.toggleView(), options);
    window.addEventListener('blur', () => this._resetInput(), options);
    document.addEventListener('visibilitychange', () => this._resetInput(), options);
    canvas.addEventListener('pointerdown', this._onPointerDown, options);
    canvas.addEventListener('pointermove', this._onPointerMove, options);
    canvas.addEventListener('pointerup', this._onPointerUp, options);
    canvas.addEventListener('pointercancel', this._onPointerUp, options);
    canvas.addEventListener('lostpointercapture', this._onPointerUp, options);
    canvas.addEventListener('wheel', (ev) => {
      if (!this.player.first) this.player.distance=clamp(this.player.distance + ev.deltaY*0.01,2.4,22);
    }, options);
  }

  _viewLabel() {
    if (!this.viewButton) return;
    const label=this.player.first ? 'First person' : 'Third person';
    this.viewButton.querySelector('span').textContent=label;
    this.viewButton.setAttribute('aria-label',label + '. Switch camera (V)');
    this.viewButton.setAttribute('aria-pressed',String(this.player.first));
  }

  toggleView() {
    this.player.toggle();
    this._viewLabel();
  }

  _resetInput() {
    this.keys.clear();
    this.lookPointer = this.walkPointer = null;
    this.stick.x = this.stick.z = 0;
    this.joystick?.classList.add('hidden');
  }

  reconnectNetwork() {
    this._disconnectWorldNetwork();
    if (this.scene) this._syncChunkSubscriptions();
  }

  dispose() {
    this.disposed = true;
    if (this.rafId) cancelAnimationFrame(this.rafId);
    this._disconnectWorldNetwork();
    window.removeEventListener('resize', this._onResize);
    window.removeEventListener('keydown', this._onKeyDown);
    window.removeEventListener('keyup', this._onKeyUp);
    this.input.abort();
    for (const resource of this.rigAssets.values()) resource.dispose();
    for (const resource of [...this.geoCache.values(), ...this.matCache.values()]) resource.dispose();
    this.renderer?.dispose();
  }

  _getGeo(type) {
    const THREE = this.THREE;
    if (this.geoCache.has(type)) return this.geoCache.get(type);
    let geo;
    switch (type) {
      case 'roundedbox':
        geo = THREE.RoundedBoxGeometry
          ? new THREE.RoundedBoxGeometry(1, 1, 1, 3, 0.12)
          : new THREE.BoxGeometry(1, 1, 1);
        break;
      case 'sphere': geo = new THREE.SphereGeometry(0.5, 24, 18); break;
      case 'cylinder': geo = new THREE.CylinderGeometry(0.5, 0.5, 1, 24); break;
      case 'cone': geo = new THREE.ConeGeometry(0.5, 1, 20); break;
      case 'torus': geo = new THREE.TorusGeometry(0.5, 0.08, 14, 48); break;
      case 'torusknot': geo = new THREE.TorusKnotGeometry(0.42, 0.12, 64, 12); break;
      case 'octahedron': geo = new THREE.OctahedronGeometry(0.55, 0); break;
      case 'icosahedron': geo = new THREE.IcosahedronGeometry(0.55, 0); break;
      case 'dodecahedron': geo = new THREE.DodecahedronGeometry(0.55, 0); break;
      case 'ring': geo = new THREE.RingGeometry(0.35, 0.5, 32); break;
      case 'plane': geo = new THREE.PlaneGeometry(1, 1); break;
      case 'capsule':
        geo = THREE.CapsuleGeometry ? new THREE.CapsuleGeometry(0.35, 0.5, 8, 16) : new THREE.CylinderGeometry(0.35, 0.35, 1, 16);
        break;
      default: geo = new THREE.BoxGeometry(1, 1, 1); break;
    }
    this.geoCache.set(type, geo);
    return geo;
  }

  _getMat(opts = {}) {
    const THREE = this.THREE;
    const preset = String(opts.material || opts.mat || '').toLowerCase();
    if (preset && window.AAA?.material && ['moss_stone', 'stone', 'wood', 'metal', 'sand', 'concrete', 'lava', 'water'].includes(preset)) {
      const mKey = `aaa:${preset}:${opts.color || ''}`;
      if (this.matCache.has(mKey)) return this.matCache.get(mKey);
      const m = window.AAA.material(preset, opts.color ? { color: opts.color } : {});
      this.matCache.set(mKey, m);
      return m;
    }
    const color = cleanHex(opts.color, '#cbd5e1');
    const emissive = opts.emissive ? cleanHex(opts.emissive, '#000000') : '#000000';
    const ei = clamp(opts.emissiveIntensity, 0, 4, emissive !== '#000000' ? 0.9 : 0);
    const metalness = clamp(opts.metalness, 0, 1, 0.3);
    const roughness = clamp(opts.roughness, 0.04, 1, 0.45);
    const opacity = clamp(opts.opacity, 0.1, 1, 1);
    const wireframe = Boolean(opts.wireframe);
    const key = `${color}|${emissive}|${ei.toFixed(2)}|${metalness.toFixed(2)}|${roughness.toFixed(2)}|${opacity.toFixed(2)}|${wireframe ? 1 : 0}`;
    if (this.matCache.has(key)) return this.matCache.get(key);
    const mat = new THREE.MeshStandardMaterial({
      color: new THREE.Color(color),
      emissive: new THREE.Color(emissive),
      emissiveIntensity: ei,
      metalness,
      roughness,
      transparent: opacity < 0.99,
      opacity,
      wireframe,
    });
    this.matCache.set(key, mat);
    return mat;
  }

  // ---------- 3-Tier Chunk LOD Renderer ----------

  _syncRenderedRing() {
    if (!this.scene) return;
    const needed = new Map();
    const distance = ({at:[x,z]}) => Math.max(Math.abs(x/PLOT_STRIDE - this.focusGx), Math.abs(z/PLOT_STRIDE - this.focusGz));
    const visible = [...this.builds].filter(([,b]) => distance(b) <= LOD_RADIUS)
      .sort(([a,x],[b,y]) => (Number(Boolean(y.preview)) - Number(Boolean(x.preview))) || (distance(x) - distance(y)) || a.localeCompare(b));
    let budget = 2400;
    for (const [key,b] of visible.slice(0,256)) {
      const prims = Math.max(1, countExpandedPrimitives(b));
      const full = (b.preview || distance(b) <= FULL_RADIUS) && prims <= budget;
      if (full) budget -= prims;
      needed.set(key,{build:b, full});
    }
    if (!this.builds.size && Math.max(Math.abs(this.focusGx), Math.abs(this.focusGz)) <= FULL_RADIUS) {
      needed.set('starter',{build:null, full:true});
    }
    for (const [key,entry] of this.rendered) {
      const next = needed.get(key);
      if (next && entry.build === next.build && entry.full === next.full) continue;
      this.scene.remove(entry.group);
      this.rendered.delete(key);
    }
    for (const [key, {build,full}] of needed) {
      if (this.rendered.has(key)) continue;
      const [x,z] = build?.at ?? [0,0];
      const group = full ? this._buildGroup(x,z,build) : this._buildLod(x,z,build);
      group.group.userData.buildKey = key;
      group.group.name = build?.title || 'World origin';
      this.scene.add(group.group);
      this.rendered.set(key,{...group,build,full});
    }
    this.solids = [];
    for (const {group,full} of this.rendered.values()) {
      if (!full) continue;
      group.updateMatrixWorld(true);
      group.traverse((obj) => {
        if (!obj.userData?.solid) return;
        if (!obj.userData.bounds) obj.userData.bounds = new this.THREE.Box3().setFromObject(obj);
        this.solids.push(obj.userData.bounds);
      });
    }
  }

  _buildLod(x, z, data) {
    const THREE = this.THREE;
    const group = new THREE.Group();
    group.position.set(x, 0, z);

    let firstColor = data?.objects?.[0]?.color;
    if (!firstColor && data?.prefabs) {
      for (const list of Object.values(data.prefabs)) {
        if (Array.isArray(list) && list[0]?.color) { firstColor = list[0].color; break; }
      }
    }
    const accent = cleanHex(firstColor, '#38bdf8');
    const bounds = computeBuildBounds(data);
    const h = bounds
      ? Math.max(2, bounds.max[1])
      : Math.max(2, ...(data?.objects || []).map((o) => (o.pos?.[1] || 0) + (o.scale?.[1] || 1) / 2));

    const silhouette = new THREE.Mesh(
      this._getGeo('box'),
      this._getMat({ color: '#1b1d2b', emissive: accent, emissiveIntensity: 0.22, metalness: 0.5, roughness: 0.45, opacity: 0.86 }),
    );
    silhouette.scale.set(4, h, 4);
    silhouette.position.y = h * 0.5;
    group.add(silhouette);

    const cap = new THREE.Mesh(
      this._getGeo('box'),
      this._getMat({ color: accent, emissive: accent, emissiveIntensity: 0.85, roughness: 0.2 }),
    );
    cap.scale.set(4, 0.22, 4);
    cap.position.y = h + 0.12;
    group.add(cap);

    return { group, anims: [] };
  }

  _spawnPrimitive(parent, spec, anims, { data, accent, allowSolid, localSpace, counters }) {
    const THREE = this.THREE;
    if (!spec || typeof spec !== 'object') return;
    if (counters.expanded >= MAX_EXPANDED_PRIMITIVES) return;
    const kind = String(spec.type || 'box').trim().toLowerCase();
    if (kind === 'prefab') return;
    counters.expanded++;

    const defaultPos = localSpace ? [0, 0, 0] : [0, 1, 0];
    const pos = Array.isArray(spec.pos) ? spec.pos : defaultPos;
    const px = clamp(pos[0], -PLOT_HALF, PLOT_HALF, 0);
    const py = localSpace
      ? clamp(pos[1], -PLOT_HALF, PLOT_HALF, 0)
      : clamp(pos[1], 0, PLOT_MAX_Y, 1);
    const pz = clamp(pos[2], -PLOT_HALF, PLOT_HALF, 0);

    if (kind === 'pointlight' || kind === 'light') {
      if (counters.lights >= 1) return;
      counters.lights++;
      const pt = new THREE.PointLight(
        new THREE.Color(cleanHex(spec.color, accent)),
        clamp(spec.intensity, 0.1, 8, 2.2),
        clamp(spec.distance, 2, 24, 16),
      );
      pt.position.set(px, py, pz);
      parent.add(pt);
      this._attachSafeAnim(pt, spec.anim, anims, [px, py, pz], localSpace);
      return;
    }

    if (kind === 'sculta' && spec.pipe && this.compileScultaGlb && this.gltfLoader) {
      if (counters.sculta >= 8) return;
      counters.sculta++;
      const holder = new THREE.Group();
      holder.position.set(px, py, pz);
      if (Array.isArray(spec.rot)) {
        holder.rotation.set(Number(spec.rot[0]) || 0, Number(spec.rot[1]) || 0, Number(spec.rot[2]) || 0);
      }
      const sc = Array.isArray(spec.scale) ? spec.scale : [1, 1, 1];
      holder.scale.set(clamp(sc[0], 0.05, 16, 1), clamp(sc[1], 0.05, 24, 1), clamp(sc[2], 0.05, 16, 1));
      parent.add(holder);

      this.compileScultaGlb(String(spec.pipe).slice(0, 8000), {})
        .then((bytes) => {
          if (this.disposed) return;
          this.gltfLoader.parse(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength), '', (gltf) => {
            const root = gltf.scene || new THREE.Group();
            root.traverse((n) => {
              if (n.isMesh) {
                n.castShadow = !data?.unsaved;
                n.receiveShadow = true;
              }
            });
            holder.add(root);
          });
        })
        .catch(() => {});

      this._attachSafeAnim(holder, spec.anim, anims, [px, py, pz], localSpace);
      return;
    }

    const matSpec = data?.unsaved
      ? { ...spec, opacity: Math.min(spec.opacity ?? 1, 0.72), emissive: spec.emissive || '#f59e0b', emissiveIntensity: Math.max(spec.emissiveIntensity ?? 0, 0.35) }
      : spec;
    const mesh = new THREE.Mesh(this._getGeo(kind), this._getMat(matSpec));
    mesh.position.set(px, py, pz);
    if (Array.isArray(spec.rot)) {
      mesh.rotation.set(Number(spec.rot[0]) || 0, Number(spec.rot[1]) || 0, Number(spec.rot[2]) || 0);
    }
    const sc = Array.isArray(spec.scale) ? spec.scale : [1, 1, 1];
    mesh.scale.set(clamp(sc[0], 0.05, 16, 1), clamp(sc[1], 0.05, 24, 1), clamp(sc[2], 0.05, 16, 1));
    mesh.castShadow = !data?.unsaved;
    mesh.receiveShadow = true;
    mesh.userData.solid = allowSolid && !data?.unsaved && !data?.preview && !spec.anim && !spec.wireframe &&
      (spec.opacity ?? 1) >= 0.8 && ['box', 'roundedbox', 'cylinder'].includes(kind);
    parent.add(mesh);

    this._attachSafeAnim(mesh, spec.anim, anims, [px, py, pz], localSpace);
  }

  _buildGroup(x, z, data) {
    const THREE = this.THREE;
    const group = new THREE.Group();
    group.position.set(x, 0, z);

    const accent = data?.unsaved ? '#f59e0b' : '#38bdf8';
    const objs = data?.objects || [];
    const anims = [];

    // Empty starter space -> pure floating sculptural rotating 3D Cube + glowing cyan ring (no distracting box border!)
    if (objs.length === 0) {
      const core = new THREE.Mesh(
        this._getGeo('roundedbox'),
        this._getMat({ color: '#27272a', roughness: 0.24, metalness: 0.78 }),
      );
      core.scale.set(2.3, 2.3, 2.3);
      core.position.y = 2.6;
      core.castShadow = true;
      core.receiveShadow = true;
      group.add(core);

      const ring = new THREE.Mesh(
        this._getGeo('torus'),
        this._getMat({ color: accent, emissive: accent, emissiveIntensity: 0.95, roughness: 0.2 }),
      );
      ring.scale.set(4.8, 4.8, 1.4);
      ring.position.y = 2.6;
      ring.rotation.x = Math.PI * 0.35;
      group.add(ring);

      anims.push((dt, t) => {
        core.rotation.y += dt * 0.45;
        core.rotation.x = Math.sin(t * 0.7) * 0.22;
        core.position.y = 2.6 + Math.sin(t * 1.4) * 0.25;
        ring.rotation.z -= dt * 0.6;
        ring.position.y = core.position.y;
      });
    } else {
      const groupNodes = new Map();
      const rawGroups = Array.isArray(data?.groups) ? data.groups.slice(0, MAX_GROUPS) : [];
      for (const g of rawGroups) {
        if (!g || typeof g !== 'object' || typeof g.id !== 'string' || groupNodes.has(g.id)) continue;
        const gNode = new THREE.Group();
        gNode.name = g.id;
        const hasParent = Boolean(g.parent);
        const gp = Array.isArray(g.pos) ? g.pos : [0, 0, 0];
        const gpx = clamp(gp[0], -PLOT_HALF, PLOT_HALF, 0);
        const gpy = hasParent
          ? clamp(gp[1], -PLOT_HALF, PLOT_HALF, 0)
          : clamp(gp[1], 0, PLOT_MAX_Y, 0);
        const gpz = clamp(gp[2], -PLOT_HALF, PLOT_HALF, 0);
        gNode.position.set(gpx, gpy, gpz);
        if (Array.isArray(g.rot)) {
          gNode.rotation.set(Number(g.rot[0]) || 0, Number(g.rot[1]) || 0, Number(g.rot[2]) || 0);
        }
        const gsc = Array.isArray(g.scale) ? g.scale : [1, 1, 1];
        gNode.scale.set(clamp(gsc[0], 0.05, 16, 1), clamp(gsc[1], 0.05, 24, 1), clamp(gsc[2], 0.05, 16, 1));
        this._attachSafeAnim(gNode, g.anim, anims, [gpx, gpy, gpz], hasParent);
        groupNodes.set(g.id, { node: gNode, spec: g, animated: Boolean(g.anim) });
      }

      // Wire group parent hierarchy safely (no cycles, max depth 4)
      for (const entry of groupNodes.values()) {
        const pid = entry.spec.parent;
        let validParent = null;
        if (pid && groupNodes.has(pid)) {
          const seen = new Set([entry.spec.id]);
          let cur = groupNodes.get(pid);
          let depth = 1;
          let ok = true;
          while (cur) {
            if (seen.has(cur.spec.id) || depth >= MAX_GROUP_DEPTH) { ok = false; break; }
            seen.add(cur.spec.id);
            depth++;
            cur = cur.spec.parent ? groupNodes.get(cur.spec.parent) : null;
          }
          if (ok) validParent = groupNodes.get(pid).node;
        }
        (validParent || group).add(entry.node);
      }

      const isGroupAnimated = (gid) => {
        const seen = new Set();
        let cur = gid ? groupNodes.get(gid) : null;
        while (cur && !seen.has(cur.spec.id)) {
          if (cur.animated) return true;
          seen.add(cur.spec.id);
          cur = cur.spec.parent ? groupNodes.get(cur.spec.parent) : null;
        }
        return false;
      };

      const counters = { lights: 0, sculta: 0, expanded: 0 };
      const prefabs = data?.prefabs && typeof data.prefabs === 'object' ? data.prefabs : null;

      for (const spec of objs) {
        if (!spec || typeof spec !== 'object') continue;
        const kind = String(spec.type || 'box').trim().toLowerCase();
        const parentEntry = spec.group ? groupNodes.get(spec.group) : null;
        const parentNode = parentEntry ? parentEntry.node : group;
        const inGroup = Boolean(parentEntry);
        const parentAnimated = parentEntry ? isGroupAnimated(spec.group) : false;

        if (kind === 'prefab') {
          const tpl = prefabs && typeof spec.ref === 'string' ? prefabs[spec.ref] : null;
          if (!Array.isArray(tpl) || tpl.length === 0) continue;
          const inst = new THREE.Group();
          inst.name = `prefab:${spec.ref}`;
          const pos = Array.isArray(spec.pos) ? spec.pos : (inGroup ? [0, 0, 0] : [0, 1, 0]);
          const px = clamp(pos[0], -PLOT_HALF, PLOT_HALF, 0);
          const py = inGroup
            ? clamp(pos[1], -PLOT_HALF, PLOT_HALF, 0)
            : clamp(pos[1], 0, PLOT_MAX_Y, 1);
          const pz = clamp(pos[2], -PLOT_HALF, PLOT_HALF, 0);
          inst.position.set(px, py, pz);
          if (Array.isArray(spec.rot)) {
            inst.rotation.set(Number(spec.rot[0]) || 0, Number(spec.rot[1]) || 0, Number(spec.rot[2]) || 0);
          }
          const sc = Array.isArray(spec.scale) ? spec.scale : [1, 1, 1];
          inst.scale.set(clamp(sc[0], 0.05, 16, 1), clamp(sc[1], 0.05, 24, 1), clamp(sc[2], 0.05, 16, 1));
          parentNode.add(inst);
          this._attachSafeAnim(inst, spec.anim, anims, [px, py, pz], inGroup);

          const allowSolid = !parentAnimated && !spec.anim;
          for (const child of tpl.slice(0, 16)) {
            this._spawnPrimitive(inst, child, anims, {
              data,
              accent,
              allowSolid,
              localSpace: true,
              counters,
            });
          }
          continue;
        }

        this._spawnPrimitive(parentNode, spec, anims, {
          data,
          accent,
          allowSolid: !parentAnimated,
          localSpace: inGroup,
          counters,
        });
      }
    }

    return { group, anims };
  }

  _attachSafeAnim(obj, anim, anims, basePos, localSpace = false) {
    if (!anim || typeof anim !== 'object') return;
    const kind = String(anim.kind || anim.type || '').toLowerCase();
    const speed = clamp(anim.speed, -6, 6, 1.0);
    const amp = clamp(anim.amp, 0, 4, 0.45);
    const axis = String(anim.axis || 'y').toLowerCase();
    const phase = clamp(anim.phase, -6.3, 6.3, 0);
    const minY = localSpace ? -PLOT_HALF : 0;
    const maxY = localSpace ? PLOT_HALF : PLOT_MAX_Y;
    const baseRotX = obj.rotation.x;
    const baseRotY = obj.rotation.y;
    const baseRotZ = obj.rotation.z;

    if (kind === 'spin') {
      const bobAmp = clamp(anim.bob, 0, 3, 0);
      if (phase !== 0) {
        if (axis === 'x') obj.rotation.x += phase;
        else if (axis === 'z') obj.rotation.z += phase;
        else obj.rotation.y += phase;
      }
      anims.push((dt, t) => {
        if (axis === 'x') obj.rotation.x += dt * speed;
        else if (axis === 'z') obj.rotation.z += dt * speed;
        else obj.rotation.y += dt * speed;
        if (bobAmp > 0) obj.position.y = clamp(basePos[1] + Math.sin(t * 1.6 + phase) * bobAmp, minY, maxY);
      });
    } else if (kind === 'bob' || kind === 'bounce') {
      anims.push((_, t) => {
        const wave = kind === 'bounce' ? Math.abs(Math.sin(t * speed + phase)) : Math.sin(t * speed + phase);
        obj.position.y = clamp(basePos[1] + wave * amp, minY, maxY);
      });
    } else if (kind === 'orbit') {
      const r = clamp(anim.radius, 0.5, 12, 3.0);
      anims.push((_, t) => {
        obj.position.x = clamp(basePos[0] + Math.cos(t * speed + phase) * r, -PLOT_HALF, PLOT_HALF);
        obj.position.z = clamp(basePos[2] + Math.sin(t * speed + phase) * r, -PLOT_HALF, PLOT_HALF);
      });
    } else if (kind === 'sway') {
      const swayAmp = clamp(amp, 0.05, 0.8, 0.25);
      anims.push((_, t) => {
        const delta = Math.sin(t * speed + phase) * swayAmp;
        if (axis === 'x') obj.rotation.x = baseRotX + delta;
        else if (axis === 'z') obj.rotation.z = baseRotZ + delta;
        else obj.rotation.y = baseRotY + delta;
      });
    } else if (kind === 'pulse') {
      const bx = obj.scale.x, by = obj.scale.y, bz = obj.scale.z;
      anims.push((_, t) => {
        const f = 1 + Math.sin(t * speed * 2 + phase) * clamp(amp, 0.02, 0.35, 0.12);
        obj.scale.set(bx * f, by * f, bz * f);
      });
    }
  }

  captureScreenshot({
    x = null,
    y = null,
    z = null,
    lookAt = null,
    fov = 58,
    width = 640,
    height = 360,
    quality = 0.78,
    build = null,
  } = {}) {
    if (!this.THREE || !this.scene || !this.renderer || !this.camera) {
      throw Object.assign(new Error('3D renderer not ready'), { status: 503, retryable: true });
    }
    const THREE = this.THREE;
    const outW = Math.round(clamp(width, 160, 1280, 640));
    const outH = Math.round(clamp(height, 120, 720, 360));
    const outFov = clamp(fov, 25, 100, 58);
    const outQ = clamp(quality, 0.35, 0.92, 0.78);

    const hasXZ = Number.isFinite(x) && Number.isFinite(z);
    const hasY = Number.isFinite(y);
    const validLookAt = Array.isArray(lookAt) && lookAt.length === 3 && lookAt.every((n) => Number.isFinite(n))
      ? lookAt.map(Number)
      : null;

    let camPos;
    let target;

    const buildBounds = build ? computeBuildBounds(build) : null;
    const buildCenter = buildBounds
      ? [
          (buildBounds.min[0] + buildBounds.max[0]) / 2,
          Math.max(0.8, (buildBounds.min[1] + buildBounds.max[1]) / 2),
          (buildBounds.min[2] + buildBounds.max[2]) / 2,
        ]
      : build?.at
        ? [build.at[0], 2.2, build.at[1]]
        : null;

    if (build && !hasXZ) {
      const dx = buildBounds ? Math.max(2, buildBounds.max[0] - buildBounds.min[0]) : 6;
      const dy = buildBounds ? Math.max(2, buildBounds.max[1] - buildBounds.min[1]) : 4;
      const dz = buildBounds ? Math.max(2, buildBounds.max[2] - buildBounds.min[2]) : 6;
      const radius = Math.max(2.5, Math.hypot(dx, dy, dz) * 0.55);
      const vFovRad = (outFov * Math.PI) / 180;
      const hFovRad = 2 * Math.atan(Math.tan(vFovRad / 2) * (outW / outH));
      const dist = Math.min(110, Math.max(5.5, (radius / Math.sin(Math.min(vFovRad, hFovRad) / 2)) * 1.1));
      target = validLookAt || buildCenter;
      camPos = [
        target[0] + dist * 0.58,
        hasY ? clamp(y, 0.4, 140, 6) : Math.max(2.2, target[1] + dist * 0.42),
        target[2] + dist * 0.72,
      ];
    } else if (hasXZ) {
      if (validLookAt) {
        camPos = [x, hasY ? clamp(y, 0.4, 140, 6) : 6, z];
        target = validLookAt;
      } else if (buildCenter) {
        camPos = [x, hasY ? clamp(y, 0.4, 140, 6) : Math.max(2.4, buildCenter[1] + 4), z];
        target = buildCenter;
      } else if (hasY) {
        camPos = [x, clamp(y, 0.4, 140, 6), z];
        target = [x, Math.max(0.5, camPos[1] - 2.5), z - 12];
      } else {
        target = [x, 2, z];
        camPos = [x + 12, 8.5, z + 14];
      }
    } else {
      camPos = [this.camera.position.x, this.camera.position.y, this.camera.position.z];
      if (validLookAt) {
        target = validLookAt;
      } else {
        const dir = new THREE.Vector3(0, 0, -1);
        if (typeof this.camera.getWorldDirection === 'function') {
          this.camera.getWorldDirection(dir);
        }
        target = [camPos[0] + dir.x * 14, camPos[1] + dir.y * 14, camPos[2] + dir.z * 14];
      }
    }

    const origGx = this.focusGx;
    const origGz = this.focusGz;
    const targetGx = Math.round(target[0] / PLOT_STRIDE);
    const targetGz = Math.round(target[2] / PLOT_STRIDE);
    const movedFocus = Math.max(Math.abs(targetGx - origGx), Math.abs(targetGz - origGz)) > 1;

    const origGround = this.groundPlane ? this.groundPlane.position.clone() : null;
    const origGrid = this.worldGrid ? this.worldGrid.position.clone() : null;
    const origKeyPos = this.keyLight ? this.keyLight.position.clone() : null;
    const origKeyTarget = this.keyLight?.target ? this.keyLight.target.position.clone() : null;

    const shotCam = new THREE.PerspectiveCamera(outFov, outW / outH, 0.1, 420);
    shotCam.position.set(camPos[0], camPos[1], camPos[2]);
    shotCam.lookAt(target[0], target[1], target[2]);
    shotCam.updateMatrixWorld(true);

    let dataUrl = '';
    try {
      if (movedFocus) {
        this.focusGx = targetGx;
        this.focusGz = targetGz;
        this._syncRenderedRing();
        const fx = targetGx * PLOT_STRIDE;
        const fz = targetGz * PLOT_STRIDE;
        if (this.groundPlane) this.groundPlane.position.set(fx, -0.06, fz);
        if (this.worldGrid) this.worldGrid.position.set(fx, -0.02, fz);
        if (this.keyLight) {
          this.keyLight.position.set(fx + 24, 42, fz + 28);
          this.keyLight.target.position.set(fx, 0, fz);
        }
      }

      this.renderer.render(this.scene, shotCam);
      const dom = this.renderer.domElement;
      const srcW = dom?.width || outW;
      const srcH = dom?.height || outH;

      if (typeof document !== 'undefined' && typeof document.createElement === 'function' && dom) {
        const off = document.createElement('canvas');
        off.width = outW;
        off.height = outH;
        const ctx = off.getContext('2d');
        if (ctx && typeof ctx.drawImage === 'function') {
          ctx.drawImage(dom, 0, 0, srcW, srcH, 0, 0, outW, outH);
          let q = outQ;
          dataUrl = off.toDataURL('image/jpeg', q);
          if (dataUrl.length > 360_000) {
            q = Math.min(q, 0.6);
            dataUrl = off.toDataURL('image/jpeg', q);
          }
          if (dataUrl.length > 360_000) {
            dataUrl = off.toDataURL('image/jpeg', 0.45);
          }
        }
      }
      if (!dataUrl && typeof dom?.toDataURL === 'function') {
        dataUrl = dom.toDataURL('image/jpeg', outQ);
      }
      if (!dataUrl || !dataUrl.includes(',')) {
        throw Object.assign(new Error('Could not encode WebGL screenshot'), { status: 500 });
      }
    } finally {
      if (movedFocus) {
        this.focusGx = origGx;
        this.focusGz = origGz;
        this._syncRenderedRing();
        if (origGround && this.groundPlane) this.groundPlane.position.copy(origGround);
        if (origGrid && this.worldGrid) this.worldGrid.position.copy(origGrid);
        if (origKeyPos && this.keyLight) this.keyLight.position.copy(origKeyPos);
        if (origKeyTarget && this.keyLight?.target) this.keyLight.target.position.copy(origKeyTarget);
      }
      this.renderer.render(this.scene, this.camera);
    }

    const base64 = dataUrl.slice(dataUrl.indexOf(',') + 1);
    const round3 = (n) => Math.round(n * 1000) / 1000;
    return {
      mime: 'image/jpeg',
      base64,
      width: outW,
      height: outH,
      bytes: Math.floor((base64.length * 3) / 4),
      camera: {
        position: camPos.map(round3),
        lookAt: target.map(round3),
        fov: outFov,
      },
    };
  }

  // ---------- Spatial WebSocket Chunk Sharding + World Index ----------

  _disconnectWorldNetwork() {
    for (const sub of this.chunkSubs.values()) {
      try { sub.unsubscribe(); } catch {}
    }
    this.chunkSubs.clear();
  }

  _syncChunkSubscriptions() {
    const [cx0, cz0] = plotToChunk(this.focusGx, this.focusGz);
    const wanted = new Set();
    for (let dx = -1; dx <= 1; dx++) {
      for (let dz = -1; dz <= 1; dz++) {
        wanted.add(`${cx0 + dx},${cz0 + dz}`);
      }
    }

    for (const [key, sub] of this.chunkSubs.entries()) {
      if (!wanted.has(key)) {
        try { sub.unsubscribe(); } catch {}
        this.chunkSubs.delete(key);
      }
    }

    const baseWs = getRuntimeConfig().wsUrl || TUNL_WS_URL;
    for (const key of wanted) {
      if (this.chunkSubs.has(key)) continue;
      const [cx, cz] = key.split(',').map(Number);
      const topic = `realtime:world:chunk:${cx}:${cz}`;
      const wsUrl = buildRoomWsUrl(baseWs, 'world:avatars');
      const mux = acquirePhoenixMux(wsUrl);
      const sub = mux.subscribe(topic, {
        joinPayload: { config: { broadcast: { self: false } } },
        onFrame: (frame) => {
          if (this.disposed || frame.topic !== topic || frame.event !== 'broadcast') return;
          const inner = frame.payload?.payload;
          if (!inner || typeof inner !== 'object') return;
          if (inner.kind === 'avatar' && inner.id && inner.id !== this.playerId) {
            this._updateRemoteAvatar(inner);
          }
        },
      });
      this.chunkSubs.set(key, sub);
    }
  }

  // ---------- 10 Hz Multiplayer Avatars ----------

  _updateRemoteAvatar(msg) {
    const THREE = this.THREE;
    if (!THREE || !this.scene) return;
    if (msg.model !== PLAYER.model || typeof msg.id !== 'string') return;
    const id=msg.id.slice(0,32);
    if (!Number.isSafeInteger(msg.seq)) return;
    let av=this.avatars.get(id);
    const x=clamp(msg.x,-19000,19000), z=clamp(msg.z,-19000,19000);
    if (!av) {
      if (this.avatars.size >= 48) return;
      const rig=createRig(THREE,cleanHex(msg.color),this.rigAssets);
      rig.group.position.set(x,0,z);
      this.scene.add(rig.group);
      av={...rig, id, targetPos:new THREE.Vector3(), seq:-1};
      this.avatars.set(id,av);
      this._emitStats();
    }
    if (!Number.isSafeInteger(msg.seq) || msg.seq <= av.seq) return;
    av.seq=msg.seq;
    av.name=String(msg.name || 'Explorer').slice(0,24);
    av.targetPos.set(x,0,z);
    if (av.group.position.distanceTo(av.targetPos)>15) av.group.position.copy(av.targetPos);
    av.yaw=clamp(msg.yaw,-Math.PI,Math.PI);
    av.pitch=clamp(msg.pitch,-1.2,1.14);
    av.speed=clamp(msg.speed,0,PLAYER.run);
    av.lastSeen=Date.now();
  }

  _maybeBroadcastAvatar(now) {
    if (now - this.lastAvatarBroadcast < 100 || !this.player) return;
    const p=this.player;
    const state={kind:'avatar',model:PLAYER.model,id:this.playerId,name:this.playerName,color:this.profile.color,
      x:+p.position.x.toFixed(2),z:+p.position.z.toFixed(2),yaw:+p.yaw.toFixed(3),pitch:+p.pitch.toFixed(3),speed:+p.speed.toFixed(2)};
    const serialized=JSON.stringify(state);
    if (now-this.lastAvatarBroadcast<3000 && serialized===this.lastSentAvatarPos) return;
    const [cx,cz]=plotToChunk(this.focusGx,this.focusGz);
    const sub=this.chunkSubs.get(cx+','+cz);
    if (sub?.isOpen() && sub.send('broadcast',{type:'broadcast',event:'world',payload:{...state,seq:now}})) {
      this.lastAvatarBroadcast=now;
      this.lastSentAvatarPos=serialized;
    }
  }

  _emitStats() {
    this.onStats({ builds:this.builds.size, players:1 + this.avatars.size,
      focusGx:this.focusGx, focusGz:this.focusGz });
  }

  // ---------- Input & Animation Loop ----------

  _onResize() {
    if (!this.camera || !this.renderer) return;
    const w = this.container.clientWidth || window.innerWidth;
    const h = this.container.clientHeight || window.innerHeight;
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(w, h);
  }

  _onKeyDown(ev) {
    if (ev.target?.matches?.('input, textarea, select, [contenteditable]') || ev.metaKey || ev.ctrlKey || ev.altKey) return;
    const key=ev.key.toLowerCase();
    if (key === 'v' && !ev.repeat) this.toggleView();
    if (['w','a','s','d','arrowup','arrowdown','arrowleft','arrowright','shift'].includes(key)) {
      this.keys.add(key);
      ev.preventDefault();
    }
  }

  _onKeyUp(ev) {
    this.keys.delete(ev.key.toLowerCase());
  }

  _onPointerDown(ev) {
    const point = {id:ev.pointerId, x:ev.clientX, y:ev.clientY, time:Date.now(), distance:0};
    if (ev.pointerType === 'touch' && ev.clientX < window.innerWidth*0.45 && !this.walkPointer) {
      this.walkPointer=point;
      if (this.joystick) {
        this.joystick.style.left=point.x+'px';
        this.joystick.style.top=point.y+'px';
        this.joystick.firstElementChild.style.transform='translate(0,0)';
        this.joystick.classList.remove('hidden');
      }
    } else if (!this.lookPointer) this.lookPointer=point;
    else return;
    try { ev.currentTarget.setPointerCapture(ev.pointerId); } catch {}
  }

  _onPointerMove(ev) {
    const p=this.walkPointer?.id===ev.pointerId ? this.walkPointer : this.lookPointer;
    if (!p || p.id!==ev.pointerId) return;
    const dx=ev.clientX-p.x, dy=ev.clientY-p.y;
    p.distance+=Math.hypot(dx,dy);
    if (p===this.walkPointer) {
      const r=Math.max(44,Math.hypot(dx,dy));
      this.stick.x=dx/r;
      this.stick.z=-dy/r;
      if (this.joystick) this.joystick.firstElementChild.style.transform='translate('+(dx/r*30)+'px,'+(dy/r*30)+'px)';
    } else {
      p.x=ev.clientX; p.y=ev.clientY;
      this.player.look(dx,dy);
    }
  }

  _onPointerUp(ev) {
    const p=this.walkPointer?.id===ev.pointerId ? this.walkPointer : this.lookPointer;
    if (!p || p.id!==ev.pointerId) return;
    if (p===this.walkPointer) {
      this.walkPointer=null;
      this.stick.x=this.stick.z=0;
      this.joystick?.classList.add('hidden');
    } else this.lookPointer=null;
    if (ev.type!=='pointerup' || p.distance>8 || Date.now()-p.time>360) return;

    const rect = this.renderer.domElement.getBoundingClientRect();
    const ndc = new this.THREE.Vector2(
      ((ev.clientX - rect.left) / rect.width) * 2 - 1,
      -((ev.clientY - rect.top) / rect.height) * 2 + 1,
    );
    const ray = new this.THREE.Raycaster();
    ray.setFromCamera(ndc, this.camera);
    const hits = ray.intersectObjects(this.scene.children, true);
    for (const h of hits) {
      let node = h.object;
      while (node && !node.userData?.buildKey) node = node.parent;
      const build = this.builds.get(node?.userData?.buildKey);
      if (build) {
        this.onSelectBuild(build);
        return;
      }
    }
  }

  _animate() {
    if (this.disposed) return;
    this.rafId = requestAnimationFrame(this._animate);
    const dt = Math.min(this.clock.getDelta(), 0.05);
    this.elapsed += dt;
    if (this.player) {
      const down=(a,b) => Number(this.keys.has(a) || this.keys.has(b));
      const right=down('d','arrowright') - down('a','arrowleft') + this.stick.x;
      const ahead=down('w','arrowup') - down('s','arrowdown') + this.stick.z;
      this.player.move(dt,right,ahead,this.keys.has('shift'),this.solids);
      this.player.updateCamera(this.camera,dt,this.solids);
      const nextGx = Math.round(this.player.position.x / PLOT_STRIDE);
      const nextGz = Math.round(this.player.position.z / PLOT_STRIDE);
      if (nextGx !== this.focusGx || nextGz !== this.focusGz) {
        this.focusGx = nextGx;
        this.focusGz = nextGz;
        this._syncRenderedRing();
        this._syncChunkSubscriptions();
        this.onFocusChange(nextGx, nextGz);
        this._emitStats();
      }
      // Keep shared directional shadow frustum & ground plane centered on focus plot
      const fx = this.focusGx * PLOT_STRIDE;
      const fz = this.focusGz * PLOT_STRIDE;
      if (this.groundPlane) this.groundPlane.position.set(fx, -0.06, fz);
      if (this.worldGrid) this.worldGrid.position.set(fx, -0.02, fz);
      if (this.keyLight) {
        this.keyLight.position.set(fx + 24, 42, fz + 28);
        this.keyLight.target.position.set(fx, 0, fz);
      }
    }

    // Safe declarative plot animations (only runs on active Full 3D plots!)
    for (const entry of this.rendered.values()) {
      for (const fn of entry.anims) {
        try { fn(dt, this.elapsed); } catch {}
      }
    }

    // Smooth remote avatars + prune stale (>25s)
    const now = Date.now();
    const lerpK = 1 - Math.exp(-10 * dt);
    let pruned = false;
    for (const [id, av] of this.avatars.entries()) {
      if (now - av.lastSeen > 25_000) {
        this.scene.remove(av.group);
        this.avatars.delete(id);
        pruned = true;
        continue;
      }
      av.group.position.lerp(av.targetPos, lerpK);
      const delta=av.yaw-av.group.rotation.y;
      av.group.rotation.y+=Math.atan2(Math.sin(delta),Math.cos(delta))*lerpK;
      av.pose(dt,now-av.lastSeen > 450 ? 0 : av.speed,av.pitch);
    }
    if (pruned) this._emitStats();

    this._maybeBroadcastAvatar(now);
    this.renderer.render(this.scene, this.camera);
  }
}
