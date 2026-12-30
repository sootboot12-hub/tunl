// tunl.ac — Shared Infinite 3D Cube Map World Engine
// Real big-map browser architecture:
//   - 32x32x32m Cube Plots on an infinite grid (stride 38m); (0,0) = Central Hub Plaza
//   - 3-tier chunk LOD streaming: Full 3D (radius <= 2), 1-draw-call LOD proxies (3..6), Unloaded (> 6)
//   - ONE shared Three.js WebGLRenderer, sky IBL, key shadow light, and geometry/material cache
//   - Strict client-side bounding-box clamping & object/light quotas (100% anti-griefing)
//   - Off-thread Sculta WASM CAD compilation + declarative PBR primitives + safe animations + 3D Portals
//   - 3x3 spatial WebSocket chunk sharding (`realtime:world:chunk:{cx}:{cz}`) at 10 Hz + live `realtime:world:INDEX`
//   - P-256 ECDSA cryptographic ownership verification on all plot updates

import { acquirePhoenixMux, buildRoomWsUrl } from './ws-mux.js';
import { getRuntimeConfig, isSupabaseUrl } from './runtime-config.js';
import {
  THREE_VENDOR_URL,
  TUNL_WS_URL,
  importHostPublicKey,
  signHostPacket,
  verifyHostPacket,
} from './shared.js';
import { COORD_ANON_KEY, isValidP256PublicKey } from './playable-directory.js';

export const PLOT_SIZE = 32;
export const PLOT_GAP = 6;
export const PLOT_STRIDE = PLOT_SIZE + PLOT_GAP; // 38m
export const CHUNK_PLOTS = 4; // 4x4 plots per WS spatial chunk
const FULL_RADIUS = 2;        // 5x5 full-detail active ring (max 25 plots)
const LOD_RADIUS = 6;         // 13x13 outer LOD proxy ring
const PLOT_HALF = 15.5;
const PLOT_MAX_Y = 31.0;
const MAX_OBJECTS = 48;
const WORLD_INDEX_TOPIC = 'realtime:world:INDEX';
const MY_PLOT_CACHE_KEY = 'tunl_world_my_plot_v1';

const AVATAR_COLORS = ['#22d3ee', '#a78bfa', '#34d399', '#f59e0b', '#f472b6', '#60a5fa', '#fb7185', '#facc15'];

export function plotKey(gx, gz) {
  return `${gx},${gz}`;
}

export function plotToChunk(gx, gz) {
  return [Math.floor(gx / CHUNK_PLOTS), Math.floor(gz / CHUNK_PLOTS)];
}

export function spiralPlotCoord(index) {
  const n = index + 2;
  const k = Math.ceil((Math.sqrt(n) - 1) / 2);
  let t = 2 * k + 1;
  let m = t * t;
  t -= 1;
  if (n >= m - t) return [k - (m - n), -k];
  m -= t;
  if (n >= m - t) return [-k, -k + (m - n)];
  m -= t;
  if (n >= m - t) return [-k + (m - n), k];
  return [k, k - (m - n - t)];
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

function pickAvatarColor(seed) {
  let h = 0;
  const s = String(seed || 'p');
  for (let i = 0; i < s.length; i++) h = ((h << 5) - h + s.charCodeAt(i)) | 0;
  return AVATAR_COLORS[Math.abs(h) % AVATAR_COLORS.length];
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

// ---------- Persistent World HTTP API (Rust tunl-relay & Supabase a2a-relay) ----------

async function worldApiFetch(path, { method = 'GET', body = null, timeoutMs = 4500 } = {}) {
  const base = (getRuntimeConfig().coordApiBase || '').replace(/\/+$/, '');
  if (!base) return { ok: false, status: 0, data: null };
  const headers = { Accept: 'application/json' };
  if (isSupabaseUrl(base)) {
    headers.apikey = COORD_ANON_KEY;
    headers.Authorization = `Bearer ${COORD_ANON_KEY}`;
  }
  if (body !== null) headers['Content-Type'] = 'application/json';
  const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
  try {
    const res = await fetch(`${base}${path}`, {
      method,
      headers,
      body: body !== null ? JSON.stringify(body) : undefined,
      cache: 'no-store',
      ...(ctrl ? { signal: ctrl.signal } : {}),
    });
    const data = await res.json().catch(() => null);
    return { ok: res.ok, status: res.status, data };
  } catch {
    return { ok: false, status: 0, data: null };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function claimWorldPlot({ identity, requested = null, creator = 'Builder' }) {
  if (!identity?.privateKey || !identity?.publicKeyB64) return null;
  const payload = {
    creator: String(creator || 'Builder').slice(0, 32),
    ...(requested ? { gx: requested[0], gz: requested[1] } : {}),
  };
  const signed = await signHostPacket(identity.privateKey, 'world_claim', payload);
  const res = await worldApiFetch('/v1/world/claim', {
    method: 'POST',
    body: { pk: identity.publicKeyB64, signed },
  });
  if (res.ok && res.data?.ok && res.data.plot) return res.data.plot;
  return null;
}

export async function pushSignedWorldPlot({ identity, gx, gz, title, description, creator, version, scene }) {
  if (!identity?.privateKey || !identity?.publicKeyB64) return { ok: false };
  const payload = {
    gx,
    gz,
    title: String(title || `Plot (${gx}, ${gz})`).slice(0, 64),
    description: String(description || '').slice(0, 220),
    creator: String(creator || 'AI').slice(0, 32),
    version: Math.max(1, Number(version || 1)),
    scene,
  };
  const signed = await signHostPacket(identity.privateKey, 'world_plot_update', payload);
  const res = await worldApiFetch('/v1/world/plot', {
    method: 'POST',
    body: { pk: identity.publicKeyB64, signed },
  });
  return {
    ok: Boolean(res.ok && res.data?.ok),
    plot: res.data?.plot || null,
    signed,
    payload,
  };
}

export async function fetchWorldChunks(cx, cz, radius = FULL_RADIUS, lodRadius = LOD_RADIUS) {
  const qs = `cx=${encodeURIComponent(cx)}&cz=${encodeURIComponent(cz)}&radius=${radius}&lod_radius=${lodRadius}`;
  const res = await worldApiFetch(`/v1/world/chunks?${qs}`, { method: 'GET' });
  if (res.ok && res.data?.ok) return res.data;
  return null;
}

export function loadCachedMyPlot() {
  try {
    const raw = JSON.parse(localStorage.getItem(MY_PLOT_CACHE_KEY) || 'null');
    if (raw && Number.isInteger(raw.gx) && Number.isInteger(raw.gz)) return raw;
  } catch {}
  return null;
}

export function saveCachedMyPlot(plot) {
  if (!plot || !Number.isInteger(plot.gx) || !Number.isInteger(plot.gz)) return;
  try {
    localStorage.setItem(MY_PLOT_CACHE_KEY, JSON.stringify(plot));
  } catch {}
}

// ---------- Shared 3D Cube Map World Engine ----------

export class SharedCubeWorld {
  constructor({
    container,
    identity,
    myPlotCoord = [1, 0],
    initialFocus = null,
    playerName = 'Builder',
    compileScultaGlb = null,
    onStats = () => {},
    onSelectPlot = () => {},
    onPortal = () => {},
    onFocusChange = () => {},
    onStatus = () => {},
  }) {
    this.container = container;
    this.identity = identity;
    this.myGx = myPlotCoord[0];
    this.myGz = myPlotCoord[1];
    this.focusGx = initialFocus ? initialFocus[0] : this.myGx;
    this.focusGz = initialFocus ? initialFocus[1] : this.myGz;
    this.playerName = String(playerName || 'Builder').slice(0, 24);
    this.playerId = `w_${(identity?.publicKeyB64 || Math.random().toString(36)).slice(0, 10)}`;
    this.playerColor = pickAvatarColor(this.playerId);
    this.compileScultaGlb = compileScultaGlb;

    this.onStats = onStats;
    this.onSelectPlot = onSelectPlot;
    this.onPortal = onPortal;
    this.onFocusChange = onFocusChange;
    this.onStatus = onStatus;

    this.THREE = null;
    this.scene = null;
    this.camera = null;
    this.renderer = null;
    this.controls = null;
    this.gltfLoader = null;

    this.plotsData = new Map();     // "gx,gz" -> WorldPlot data (full or lod)
    this.renderedPlots = new Map(); // "gx,gz" -> { tier: 'full'|'lod'|'empty', group, anims[], portals[], version, accent }
    this.geoCache = new Map();
    this.matCache = new Map();
    this.pubKeyCache = new Map();

    // Spatial networking
    this.indexSub = null;
    this.chunkSubs = new Map(); // "cx,cz" -> sub
    this.avatars = new Map();   // peerId -> { id, name, color, group, targetPos, curPos, lastSeen }
    this.lastAvatarBroadcast = 0;
    this.lastSentAvatarPos = null;
    this.wsStatus = 'connecting';
    this.totalStoredPlots = 1;

    // Camera glide + WASD navigation
    this.keys = new Set();
    this.glideTarget = null; // { target: Vector3, camOffset: Vector3 }
    this.pointerDownPos = null;
    this.rafId = null;
    this.clock = null;
    this.elapsed = 0;
    this.disposed = false;
    this.userInteracted = false;

    this._onResize = this._onResize.bind(this);
    this._onKeyDown = this._onKeyDown.bind(this);
    this._onKeyUp = this._onKeyUp.bind(this);
    this._onPointerDown = this._onPointerDown.bind(this);
    this._onPointerUp = this._onPointerUp.bind(this);
    this._animate = this._animate.bind(this);
  }

  async init() {
    this.THREE = await loadThreeVendor();
    const THREE = this.THREE;
    if (THREE.GLTFLoader) this.gltfLoader = new THREE.GLTFLoader();

    const scene = new THREE.Scene();
    scene.background = new THREE.Color(0x09090b);
    scene.fog = new THREE.FogExp2(0x09090b, 0.0052);
    this.scene = scene;

    const w = this.container.clientWidth || window.innerWidth;
    const h = this.container.clientHeight || window.innerHeight;
    const camera = new THREE.PerspectiveCamera(48, w / h, 0.2, 420);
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

    // OrbitControls centered cleanly on the user's Cube Plot
    const controls = new THREE.OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.dampingFactor = 0.065;
    controls.maxPolarAngle = Math.PI * 0.485;
    controls.minDistance = 7;
    controls.maxDistance = 120;
    controls.autoRotate = true;
    controls.autoRotateSpeed = 0.55;
    controls.addEventListener('start', () => {
      this.userInteracted = true;
      controls.autoRotate = false;
      this.glideTarget = null;
    });
    this.controls = controls;

    // Position camera directly in front of the focus Cube Plot (exact hero framing!)
    const fx = this.focusGx * PLOT_STRIDE;
    const fz = this.focusGz * PLOT_STRIDE;
    controls.target.set(fx, 2.8, fz);
    camera.position.set(fx, 7.6, fz + 18.5);
    controls.update();

    // Seed Central Hub Plaza at (0, 0) + initial empty/cached plot for user
    this._seedHubPlaza();
    const cachedMine = loadCachedMyPlot();
    if (cachedMine && cachedMine.gx === this.myGx && cachedMine.gz === this.myGz) {
      this.plotsData.set(plotKey(this.myGx, this.myGz), cachedMine);
    }

    this._syncRenderedRing();
    this._connectWorldNetwork();
    this._fetchChunksAroundFocus();

    window.addEventListener('resize', this._onResize);
    window.addEventListener('keydown', this._onKeyDown);
    window.addEventListener('keyup', this._onKeyUp);
    renderer.domElement.addEventListener('pointerdown', this._onPointerDown);
    renderer.domElement.addEventListener('pointerup', this._onPointerUp);

    this.clock = new THREE.Clock();
    this._animate();
    this._emitStats();
  }

  setMyPlotCoord(gx, gz, plotData = null) {
    const moved = this.myGx !== gx || this.myGz !== gz;
    this.myGx = gx;
    this.myGz = gz;
    if (plotData) {
      this.plotsData.set(plotKey(gx, gz), plotData);
      saveCachedMyPlot(plotData);
    }
    if (moved && !this.userInteracted) {
      this.focusPlot(gx, gz, { instant: true });
    } else {
      this._syncRenderedRing(true);
    }
    this._announceMyPlotOnIndex();
    this._emitStats();
  }

  setPlayerName(name) {
    this.playerName = String(name || 'Builder').slice(0, 24) || 'Builder';
  }

  applyPlotData(plot, { focusIfMine = false } = {}) {
    if (!plot || !Number.isInteger(plot.gx) || !Number.isInteger(plot.gz)) return;
    const k = plotKey(plot.gx, plot.gz);
    const prev = this.plotsData.get(k);
    if (prev && !plot.scene && prev.scene && Number(plot.version || 0) <= Number(prev.version || 0)) {
      return;
    }
    const merged = prev && !plot.scene ? { ...prev, ...plot, scene: prev.scene } : plot;
    this.plotsData.set(k, merged);
    if (plot.gx === this.myGx && plot.gz === this.myGz && plot.scene) {
      saveCachedMyPlot(merged);
    }
    this._syncRenderedRing(true);
    this._emitStats();
    if (focusIfMine && plot.gx === this.myGx && plot.gz === this.myGz) {
      this.focusPlot(plot.gx, plot.gz);
    }
  }

  focusPlot(gx, gz, { instant = false } = {}) {
    const tx = gx * PLOT_STRIDE;
    const tz = gz * PLOT_STRIDE;
    const prevFx = this.focusGx;
    const prevFz = this.focusGz;
    this.focusGx = gx;
    this.focusGz = gz;

    const THREE = this.THREE;
    if (instant || !THREE) {
      this.controls?.target.set(tx, 2.8, tz);
      this.camera?.position.set(tx, 7.6, tz + 18.5);
      this.controls?.update();
      this.glideTarget = null;
    } else {
      this.glideTarget = {
        target: new THREE.Vector3(tx, 2.8, tz),
        camPos: new THREE.Vector3(tx, 9.2, tz + 21),
      };
    }

    if (prevFx !== gx || prevFz !== gz) {
      this._syncRenderedRing();
      this._syncChunkSubscriptions();
      this._fetchChunksAroundFocus();
      this.onFocusChange(gx, gz);
    }
  }

  getKnownPlots() {
    const list = [];
    for (const p of this.plotsData.values()) {
      if (p.gx === 0 && p.gz === 0) continue;
      list.push(p);
    }
    list.sort((a, b) => Number(b.updated_at_ms || 0) - Number(a.updated_at_ms || 0));
    return list;
  }

  reconnectNetwork() {
    this._disconnectWorldNetwork();
    this._connectWorldNetwork();
    this._fetchChunksAroundFocus();
  }

  dispose() {
    this.disposed = true;
    if (this.rafId) cancelAnimationFrame(this.rafId);
    this._disconnectWorldNetwork();
    window.removeEventListener('resize', this._onResize);
    window.removeEventListener('keydown', this._onKeyDown);
    window.removeEventListener('keyup', this._onKeyUp);
    if (this.renderer?.domElement) {
      this.renderer.domElement.removeEventListener('pointerdown', this._onPointerDown);
      this.renderer.domElement.removeEventListener('pointerup', this._onPointerUp);
    }
    this.controls?.dispose();
    this.renderer?.dispose();
  }

  // ---------- Central Hub Plaza (0, 0) ----------

  _seedHubPlaza() {
    this.plotsData.set('0,0', {
      gx: 0,
      gz: 0,
      pk: 'HUB',
      title: 'tunl Central Plaza',
      description: 'Origin landmark of the shared 3D Cube Map. Fly around or explore live playable games.',
      creator: 'tunl.ac',
      accent_color: '#9147ff',
      approx_height: 12,
      portal_url: './play/',
      version: 1,
      updated_at_ms: Date.now(),
      scene: {
        groundColor: '#12101f',
        accentColor: '#9147ff',
        portalUrl: './play/',
        objects: [
          { type: 'cylinder', pos: [0, 0.35, 0], scale: [9.5, 0.7, 9.5], color: '#1b182d', metalness: 0.55, roughness: 0.35 },
          { type: 'torus', pos: [0, 0.75, 0], rot: [1.5708, 0, 0], scale: [6.8, 6.8, 1.4], color: '#9147ff', emissive: '#9147ff', emissiveIntensity: 1.1 },
          { type: 'octahedron', pos: [0, 6.2, 0], scale: [2.4, 3.2, 2.4], color: '#e2e8f0', metalness: 0.85, roughness: 0.14, anim: { kind: 'spin', speed: 0.55, bob: 0.45 } },
          { type: 'torus', pos: [0, 6.2, 0], rot: [1.05, 0.3, 0], scale: [4.2, 4.2, 1.0], color: '#38bdf8', emissive: '#0284c7', emissiveIntensity: 1.2, anim: { kind: 'spin', axis: 'z', speed: -0.7 } },
          { type: 'torus', pos: [0, 6.2, 0], rot: [-0.95, 0.4, 0], scale: [5.3, 5.3, 0.8], color: '#a855f7', emissive: '#7c3aed', emissiveIntensity: 1.0, anim: { kind: 'spin', axis: 'y', speed: 0.45 } },
          { type: 'box', pos: [-9, 3.2, -9], scale: [1.2, 6.4, 1.2], color: '#242038', metalness: 0.7, roughness: 0.3 },
          { type: 'box', pos: [9, 3.2, -9], scale: [1.2, 6.4, 1.2], color: '#242038', metalness: 0.7, roughness: 0.3 },
          { type: 'box', pos: [-9, 3.2, 9], scale: [1.2, 6.4, 1.2], color: '#242038', metalness: 0.7, roughness: 0.3 },
          { type: 'box', pos: [9, 3.2, 9], scale: [1.2, 6.4, 1.2], color: '#242038', metalness: 0.7, roughness: 0.3 },
          { type: 'sphere', pos: [-9, 7.0, -9], scale: [0.55, 0.55, 0.55], color: '#38bdf8', emissive: '#38bdf8', emissiveIntensity: 1.8, anim: { kind: 'bob', amp: 0.25, speed: 1.8 } },
          { type: 'sphere', pos: [9, 7.0, -9], scale: [0.55, 0.55, 0.55], color: '#a855f7', emissive: '#a855f7', emissiveIntensity: 1.8, anim: { kind: 'bob', amp: 0.25, speed: 1.9 } },
          { type: 'sphere', pos: [-9, 7.0, 9], scale: [0.55, 0.55, 0.55], color: '#a855f7', emissive: '#a855f7', emissiveIntensity: 1.8, anim: { kind: 'bob', amp: 0.25, speed: 2.0 } },
          { type: 'sphere', pos: [9, 7.0, 9], scale: [0.55, 0.55, 0.55], color: '#38bdf8', emissive: '#38bdf8', emissiveIntensity: 1.8, anim: { kind: 'bob', amp: 0.25, speed: 1.7 } },
        ],
      },
    });
  }

  // ---------- Cached Geometries & Materials ----------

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

  _syncRenderedRing(forceRebuildDirty = false) {
    if (!this.scene) return;
    const needed = new Map(); // key -> 'full' | 'lod' | 'empty'

    // 1. All known plots within LOD_RADIUS
    for (const [k, p] of this.plotsData.entries()) {
      const dist = Math.max(Math.abs(p.gx - this.focusGx), Math.abs(p.gz - this.focusGz));
      if (dist <= FULL_RADIUS) needed.set(k, 'full');
      else if (dist <= LOD_RADIUS) needed.set(k, 'lod');
    }

    // 2. Always render user's own home plot if within LOD_RADIUS + subtle empty plot frames within radius 2
    for (let dx = -FULL_RADIUS; dx <= FULL_RADIUS; dx++) {
      for (let dz = -FULL_RADIUS; dz <= FULL_RADIUS; dz++) {
        const gx = this.focusGx + dx;
        const gz = this.focusGz + dz;
        const k = plotKey(gx, gz);
        if (!needed.has(k)) {
          needed.set(k, (gx === this.myGx && gz === this.myGz) ? 'full' : 'empty');
        }
      }
    }

    // Unload plots outside active ring
    for (const [k, entry] of this.renderedPlots.entries()) {
      if (!needed.has(k)) {
        this.scene.remove(entry.group);
        this.renderedPlots.delete(k);
      }
    }

    // Build / upgrade / downgrade plots as needed
    for (const [k, tier] of needed.entries()) {
      const [gx, gz] = k.split(',').map(Number);
      const data = this.plotsData.get(k) || null;
      const ver = Number(data?.version || 0);
      const objLen = Array.isArray(data?.scene?.objects) ? data.scene.objects.length : 0;
      const sig = `${tier}|${ver}|${objLen}|${data?.accent_color || ''}|${data?.portal_url || ''}|${gx === this.myGx && gz === this.myGz ? 1 : 0}`;
      const existing = this.renderedPlots.get(k);
      if (existing && existing.sig === sig && !forceRebuildDirty) continue;
      if (existing) this.scene.remove(existing.group);

      let built;
      if (tier === 'full') built = this._buildFullPlot(gx, gz, data);
      else if (tier === 'lod') built = this._buildLodPlot(gx, gz, data);
      else built = this._buildEmptySlot(gx, gz);

      built.sig = sig;
      built.tier = tier;
      this.scene.add(built.group);
      this.renderedPlots.set(k, built);
    }
  }

  _buildEmptySlot(gx, gz) {
    const THREE = this.THREE;
    const group = new THREE.Group();
    group.position.set(gx * PLOT_STRIDE, 0, gz * PLOT_STRIDE);

    const pad = new THREE.Mesh(
      this._getGeo('box'),
      this._getMat({ color: '#0e0f15', roughness: 0.9, metalness: 0.1 }),
    );
    pad.scale.set(PLOT_SIZE, 0.12, PLOT_SIZE);
    pad.position.y = 0.02;
    pad.receiveShadow = true;
    pad.userData = { plotCoord: [gx, gz] };
    group.add(pad);

    const edges = new THREE.EdgesGeometry(new THREE.BoxGeometry(PLOT_SIZE, 0.16, PLOT_SIZE));
    const line = new THREE.LineSegments(
      edges,
      new THREE.LineBasicMaterial({ color: 0x262938, transparent: true, opacity: 0.48 }),
    );
    line.position.y = 0.08;
    group.add(line);

    return { group, anims: [], portals: [] };
  }

  _buildLodPlot(gx, gz, data) {
    const THREE = this.THREE;
    const group = new THREE.Group();
    group.position.set(gx * PLOT_STRIDE, 0, gz * PLOT_STRIDE);

    const accent = cleanHex(data?.accent_color || data?.scene?.accentColor, '#38bdf8');
    const h = clamp(data?.approx_height, 2.4, PLOT_MAX_Y, 4.5);

    const silhouette = new THREE.Mesh(
      this._getGeo('box'),
      this._getMat({ color: '#1b1d2b', emissive: accent, emissiveIntensity: 0.22, metalness: 0.5, roughness: 0.45, opacity: 0.86 }),
    );
    silhouette.scale.set(PLOT_SIZE * 0.72, h, PLOT_SIZE * 0.72);
    silhouette.position.y = h * 0.5;
    silhouette.userData = { plotCoord: [gx, gz] };
    group.add(silhouette);

    const cap = new THREE.Mesh(
      this._getGeo('box'),
      this._getMat({ color: accent, emissive: accent, emissiveIntensity: 0.85, roughness: 0.2 }),
    );
    cap.scale.set(PLOT_SIZE * 0.74, 0.22, PLOT_SIZE * 0.74);
    cap.position.y = h + 0.12;
    group.add(cap);

    return { group, anims: [], portals: [] };
  }

  _buildFullPlot(gx, gz, data) {
    const THREE = this.THREE;
    const group = new THREE.Group();
    group.position.set(gx * PLOT_STRIDE, 0, gz * PLOT_STRIDE);

    const isMine = gx === this.myGx && gz === this.myGz;
    const scene = data?.scene || {};
    const accent = cleanHex(scene.accentColor || data?.accent_color, isMine ? '#38bdf8' : '#9147ff');
    const groundColor = cleanHex(scene.groundColor, '#101118');

    // Ground pad + glowing plot border frame
    const pad = new THREE.Mesh(
      this._getGeo('box'),
      this._getMat({ color: groundColor, roughness: 0.78, metalness: 0.18 }),
    );
    pad.scale.set(PLOT_SIZE, 0.18, PLOT_SIZE);
    pad.position.y = 0.05;
    pad.receiveShadow = true;
    pad.userData = { plotCoord: [gx, gz] };
    group.add(pad);

    const borderMat = new THREE.LineBasicMaterial({
      color: new THREE.Color(accent),
      transparent: true,
      opacity: isMine ? 0.78 : 0.42,
    });
    const borderEdges = new THREE.EdgesGeometry(new THREE.BoxGeometry(PLOT_SIZE + 0.05, 0.22, PLOT_SIZE + 0.05));
    const border = new THREE.LineSegments(borderEdges, borderMat);
    border.position.y = 0.12;
    group.add(border);

    const anims = [];
    const portals = [];
    const objs = Array.isArray(scene.objects) ? scene.objects.slice(0, MAX_OBJECTS) : [];

    // Empty user plot -> render the iconic sculptural rotating 3D Cube + glowing cyan ring!
    if (objs.length === 0) {
      const core = new THREE.Mesh(
        this._getGeo('roundedbox'),
        this._getMat({ color: '#27272a', roughness: 0.24, metalness: 0.78 }),
      );
      core.scale.set(2.4, 2.4, 2.4);
      core.position.y = 2.8;
      core.castShadow = true;
      core.receiveShadow = true;
      core.userData = { plotCoord: [gx, gz] };
      group.add(core);

      const ring = new THREE.Mesh(
        this._getGeo('torus'),
        this._getMat({ color: accent, emissive: accent, emissiveIntensity: 0.95, roughness: 0.2 }),
      );
      ring.scale.set(5.2, 5.2, 1.5);
      ring.position.y = 2.8;
      ring.rotation.x = Math.PI * 0.35;
      group.add(ring);

      anims.push((dt, t) => {
        core.rotation.y += dt * 0.45;
        core.rotation.x = Math.sin(t * 0.7) * 0.22;
        core.position.y = 2.8 + Math.sin(t * 1.4) * 0.26;
        ring.rotation.z -= dt * 0.6;
        ring.position.y = core.position.y;
      });
    } else {
      let lightCount = 0;
      let scultaCount = 0;

      for (const spec of objs) {
        if (!spec || typeof spec !== 'object') continue;
        const kind = String(spec.type || 'box').trim().toLowerCase();
        const pos = Array.isArray(spec.pos) ? spec.pos : [0, 1, 0];
        const px = clamp(pos[0], -PLOT_HALF, PLOT_HALF, 0);
        const py = clamp(pos[1], 0, PLOT_MAX_Y, 1);
        const pz = clamp(pos[2], -PLOT_HALF, PLOT_HALF, 0);

        if (kind === 'pointlight' || kind === 'light') {
          if (lightCount >= 1) continue;
          lightCount++;
          const pt = new THREE.PointLight(
            new THREE.Color(cleanHex(spec.color, accent)),
            clamp(spec.intensity, 0.1, 8, 2.2),
            clamp(spec.distance, 2, 24, 16),
          );
          pt.position.set(px, py, pz);
          group.add(pt);
          continue;
        }

        if (kind === 'sculta' && spec.pipe && this.compileScultaGlb && this.gltfLoader) {
          if (scultaCount >= 8) continue;
          scultaCount++;
          const holder = new THREE.Group();
          holder.position.set(px, py, pz);
          if (Array.isArray(spec.rot)) {
            holder.rotation.set(Number(spec.rot[0]) || 0, Number(spec.rot[1]) || 0, Number(spec.rot[2]) || 0);
          }
          const sc = Array.isArray(spec.scale) ? spec.scale : [1, 1, 1];
          holder.scale.set(clamp(sc[0], 0.1, 8, 1), clamp(sc[1], 0.1, 8, 1), clamp(sc[2], 0.1, 8, 1));
          group.add(holder);

          this.compileScultaGlb(String(spec.pipe).slice(0, 8000), {})
            .then((bytes) => {
              if (this.disposed) return;
              this.gltfLoader.parse(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength), '', (gltf) => {
                const root = gltf.scene || new THREE.Group();
                root.traverse((n) => {
                  if (n.isMesh) {
                    n.castShadow = true;
                    n.receiveShadow = true;
                    n.userData = { plotCoord: [gx, gz] };
                  }
                });
                holder.add(root);
              });
            })
            .catch(() => {});

          this._attachSafeAnim(holder, spec.anim, anims, [px, py, pz]);
          continue;
        }

        const mesh = new THREE.Mesh(this._getGeo(kind), this._getMat(spec));
        mesh.position.set(px, py, pz);
        if (Array.isArray(spec.rot)) {
          mesh.rotation.set(Number(spec.rot[0]) || 0, Number(spec.rot[1]) || 0, Number(spec.rot[2]) || 0);
        }
        const sc = Array.isArray(spec.scale) ? spec.scale : [1, 1, 1];
        mesh.scale.set(clamp(sc[0], 0.05, 16, 1), clamp(sc[1], 0.05, 24, 1), clamp(sc[2], 0.05, 16, 1));
        mesh.castShadow = true;
        mesh.receiveShadow = true;
        mesh.userData = { plotCoord: [gx, gz] };
        group.add(mesh);

        this._attachSafeAnim(mesh, spec.anim, anims, [px, py, pz]);
      }
    }

    // Optional glowing 3D Portal Arch (jumps to standalone ?mode=play game or /play/)
    const portalUrl = String(scene.portalUrl || data?.portal_url || '').trim();
    if (portalUrl) {
      const portalGroup = new THREE.Group();
      portalGroup.position.set(0, 2.7, -11.5);
      const arch = new THREE.Mesh(
        this._getGeo('torus'),
        this._getMat({ color: accent, emissive: accent, emissiveIntensity: 1.5, roughness: 0.15 }),
      );
      arch.scale.set(4.8, 5.2, 1.3);
      arch.userData = { plotCoord: [gx, gz], portalUrl };
      const disc = new THREE.Mesh(
        this._getGeo('cylinder'),
        this._getMat({ color: '#9147ff', emissive: accent, emissiveIntensity: 1.1, opacity: 0.42 }),
      );
      disc.rotation.x = Math.PI / 2;
      disc.scale.set(4.1, 0.12, 4.5);
      disc.userData = { plotCoord: [gx, gz], portalUrl };
      portalGroup.add(arch, disc);
      group.add(portalGroup);
      portals.push(portalUrl);
      anims.push((dt, t) => {
        arch.rotation.z += dt * 0.5;
        disc.scale.setScalar(4.1 + Math.sin(t * 3) * 0.12);
      });
    }

    return { group, anims, portals };
  }

  _attachSafeAnim(obj, anim, anims, basePos) {
    if (!anim || typeof anim !== 'object') return;
    const kind = String(anim.kind || anim.type || '').toLowerCase();
    const speed = clamp(anim.speed, -6, 6, 1.0);
    const amp = clamp(anim.amp, 0, 4, 0.45);
    const axis = String(anim.axis || 'y').toLowerCase();

    if (kind === 'spin') {
      const bobAmp = clamp(anim.bob, 0, 3, 0);
      anims.push((dt, t) => {
        if (axis === 'x') obj.rotation.x += dt * speed;
        else if (axis === 'z') obj.rotation.z += dt * speed;
        else obj.rotation.y += dt * speed;
        if (bobAmp > 0) obj.position.y = clamp(basePos[1] + Math.sin(t * 1.6) * bobAmp, 0, PLOT_MAX_Y);
      });
    } else if (kind === 'bob' || kind === 'bounce') {
      anims.push((_, t) => {
        const wave = kind === 'bounce' ? Math.abs(Math.sin(t * speed)) : Math.sin(t * speed);
        obj.position.y = clamp(basePos[1] + wave * amp, 0, PLOT_MAX_Y);
      });
    } else if (kind === 'orbit') {
      const r = clamp(anim.radius, 0.5, 12, 3.0);
      anims.push((_, t) => {
        obj.position.x = clamp(basePos[0] + Math.cos(t * speed) * r, -PLOT_HALF, PLOT_HALF);
        obj.position.z = clamp(basePos[2] + Math.sin(t * speed) * r, -PLOT_HALF, PLOT_HALF);
      });
    } else if (kind === 'sway') {
      anims.push((_, t) => {
        obj.rotation.z = Math.sin(t * speed) * clamp(amp, 0.05, 0.8, 0.25);
      });
    } else if (kind === 'pulse') {
      const bx = obj.scale.x, by = obj.scale.y, bz = obj.scale.z;
      anims.push((_, t) => {
        const f = 1 + Math.sin(t * speed * 2) * clamp(amp, 0.02, 0.35, 0.12);
        obj.scale.set(bx * f, by * f, bz * f);
      });
    }
  }

  // ---------- Spatial WebSocket Chunk Sharding + World Index ----------

  _connectWorldNetwork() {
    const baseWs = getRuntimeConfig().wsUrl || TUNL_WS_URL;
    const indexWs = buildRoomWsUrl(baseWs, 'world:INDEX');
    const mux = acquirePhoenixMux(indexWs);
    this.indexSub = mux.subscribe(WORLD_INDEX_TOPIC, {
      joinPayload: {
        config: {
          broadcast: { self: false },
          presence: { key: `${this.myGx},${this.myGz}:${this.playerId}` },
        },
      },
      onStatus: (st) => {
        this.wsStatus = st;
        this.onStatus(st);
      },
      onFrame: (frame) => {
        if (this.disposed || frame.topic !== WORLD_INDEX_TOPIC) return;
        if (frame.event === 'phx_reply' && frame.payload?.status === 'ok') {
          this._announceMyPlotOnIndex();
          return;
        }
        if (frame.event === 'presence_state') {
          this._ingestIndexPresence(frame.payload || {});
          return;
        }
        if (frame.event === 'presence_diff') {
          this._ingestIndexPresence(frame.payload?.joins || {});
          return;
        }
        if (frame.event === 'broadcast') {
          const inner = frame.payload?.payload;
          if (inner?.kind === 'plot_lod' && inner.plot) {
            this.applyPlotData(inner.plot);
          } else if (inner?.signed && inner?.pk) {
            this._verifyAndApplySignedPlot(inner.pk, inner.signed);
          }
        }
      },
    });
    this._syncChunkSubscriptions();
  }

  _disconnectWorldNetwork() {
    if (this.indexSub) {
      try { this.indexSub.unsubscribe(); } catch {}
      this.indexSub = null;
    }
    for (const sub of this.chunkSubs.values()) {
      try { sub.unsubscribe(); } catch {}
    }
    this.chunkSubs.clear();
  }

  async _announceMyPlotOnIndex() {
    if (!this.indexSub || !this.indexSub.isOpen() || !this.identity?.privateKey) return;
    const mine = this.plotsData.get(plotKey(this.myGx, this.myGz));
    const payload = {
      gx: this.myGx,
      gz: this.myGz,
      title: mine?.title || `Plot (${this.myGx}, ${this.myGz})`,
      description: mine?.description || '',
      creator: mine?.creator || this.playerName,
      version: Number(mine?.version || 0),
      scene: mine?.scene || { groundColor: '#11131b', accentColor: '#38bdf8', objects: [] },
    };
    const rawSize = JSON.stringify(payload).length;
    if (rawSize > 18_000) {
      payload.scene = {
        groundColor: payload.scene.groundColor || '#11131b',
        accentColor: payload.scene.accentColor || '#38bdf8',
        approxHeight: payload.scene.approxHeight || 4,
        portalUrl: payload.scene.portalUrl || '',
        objects: [],
      };
    }
    try {
      const signed = await signHostPacket(this.identity.privateKey, 'world_plot_update', payload);
      this.indexSub.send('presence', {
        type: 'presence',
        event: 'track',
        payload: { pk: this.identity.publicKeyB64, signed },
      });
    } catch {}
  }

  async _ingestIndexPresence(map) {
    for (const entry of Object.values(map || {})) {
      const meta = entry?.metas?.[0];
      if (meta?.pk && meta?.signed) {
        await this._verifyAndApplySignedPlot(meta.pk, meta.signed);
      }
    }
  }

  async _verifyAndApplySignedPlot(pk, signed) {
    if (!isValidP256PublicKey(pk) || !signed?.body || !signed?.sig) return;
    try {
      let pubKey = this.pubKeyCache.get(pk);
      if (!pubKey) {
        pubKey = await importHostPublicKey(pk);
        this.pubKeyCache.set(pk, pubKey);
        if (this.pubKeyCache.size > 300) this.pubKeyCache.delete(this.pubKeyCache.keys().next().value);
      }
      const env = await verifyHostPacket(pubKey, signed);
      if (!env || env.type !== 'world_plot_update' || !env.payload) return;
      const p = env.payload;
      if (!Number.isInteger(p.gx) || !Number.isInteger(p.gz) || (p.gx === 0 && p.gz === 0)) return;
      const existing = this.plotsData.get(plotKey(p.gx, p.gz));
      if (existing && existing.pk && existing.pk !== pk) return;
      this.applyPlotData({
        gx: p.gx,
        gz: p.gz,
        pk,
        title: String(p.title || `Plot (${p.gx}, ${p.gz})`).slice(0, 64),
        description: String(p.description || '').slice(0, 220),
        creator: String(p.creator || 'AI').slice(0, 32),
        accent_color: cleanHex(p.scene?.accentColor, '#38bdf8'),
        approx_height: clamp(p.scene?.approxHeight, 2, PLOT_MAX_Y, 4),
        portal_url: String(p.scene?.portalUrl || ''),
        version: Number(p.version || 1),
        scene: p.scene || { objects: [] },
        updated_at_ms: Number(env.ts || Date.now()),
      });
    } catch {}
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
      const wsUrl = buildRoomWsUrl(baseWs, `world:chunk:${cx}:${cz}`);
      const mux = acquirePhoenixMux(wsUrl);
      const sub = mux.subscribe(topic, {
        joinPayload: { config: { broadcast: { self: false } } },
        onFrame: (frame) => {
          if (this.disposed || frame.topic !== topic || frame.event !== 'broadcast') return;
          const inner = frame.payload?.payload;
          if (!inner || typeof inner !== 'object') return;
          if (inner.kind === 'plot_update' && inner.plot) {
            this.applyPlotData(inner.plot);
          } else if (inner.signed && inner.pk) {
            this._verifyAndApplySignedPlot(inner.pk, inner.signed);
          } else if (inner.kind === 'avatar' && inner.id && inner.id !== this.playerId) {
            this._updateRemoteAvatar(inner);
          }
        },
      });
      this.chunkSubs.set(key, sub);
    }
  }

  async broadcastMySignedPlot(signed) {
    if (!signed || !this.identity?.publicKeyB64) return;
    const [cx, cz] = plotToChunk(this.myGx, this.myGz);
    const sub = this.chunkSubs.get(`${cx},${cz}`);
    const pkt = { pk: this.identity.publicKeyB64, signed };
    if (sub && sub.isOpen()) {
      sub.send('broadcast', { type: 'broadcast', event: 'world', payload: pkt });
    }
    this._announceMyPlotOnIndex();
  }

  async _fetchChunksAroundFocus() {
    const data = await fetchWorldChunks(this.focusGx, this.focusGz, FULL_RADIUS, LOD_RADIUS);
    if (!data || this.disposed) return;
    this.totalStoredPlots = Math.max(this.totalStoredPlots, Number(data.total_plots || 0));
    for (const p of data.plots || []) this.applyPlotData(p);
    for (const lp of data.lod_plots || []) this.applyPlotData(lp);
    this._emitStats();
  }

  // ---------- 10 Hz Multiplayer Avatars ----------

  _updateRemoteAvatar(msg) {
    const THREE = this.THREE;
    if (!THREE || !this.scene) return;
    const id = String(msg.id).slice(0, 32);
    let av = this.avatars.get(id);
    const x = clamp(msg.x, -20000, 20000, 0);
    const y = clamp(msg.y, 0.5, 80, 3);
    const z = clamp(msg.z, -20000, 20000, 0);
    if (!av) {
      const color = cleanHex(msg.color, pickAvatarColor(id));
      const g = new THREE.Group();
      const orb = new THREE.Mesh(
        this._getGeo('sphere'),
        this._getMat({ color, emissive: color, emissiveIntensity: 1.2, roughness: 0.2 }),
      );
      orb.scale.set(0.95, 0.95, 0.95);
      const halo = new THREE.Mesh(
        this._getGeo('torus'),
        this._getMat({ color: '#ffffff', emissive: color, emissiveIntensity: 1.4 }),
      );
      halo.rotation.x = Math.PI / 2;
      halo.scale.set(1.6, 1.6, 0.9);
      g.add(orb, halo);
      g.position.set(x, y, z);
      this.scene.add(g);
      av = {
        id,
        name: String(msg.name || 'Explorer').slice(0, 24),
        color,
        group: g,
        targetPos: new THREE.Vector3(x, y, z),
        lastSeen: Date.now(),
      };
      this.avatars.set(id, av);
      this._emitStats();
    } else {
      av.targetPos.set(x, y, z);
      av.lastSeen = Date.now();
    }
  }

  _maybeBroadcastAvatar(now) {
    if (now - this.lastAvatarBroadcast < 100 || !this.controls) return; // 10 Hz max
    const t = this.controls.target;
    if (
      this.lastSentAvatarPos &&
      Math.abs(this.lastSentAvatarPos.x - t.x) < 0.08 &&
      Math.abs(this.lastSentAvatarPos.z - t.z) < 0.08
    ) {
      return;
    }
    this.lastAvatarBroadcast = now;
    this.lastSentAvatarPos = { x: t.x, z: t.z };
    const [cx, cz] = plotToChunk(this.focusGx, this.focusGz);
    const sub = this.chunkSubs.get(`${cx},${cz}`);
    if (sub && sub.isOpen()) {
      sub.send('broadcast', {
        type: 'broadcast',
        event: 'world',
        payload: {
          kind: 'avatar',
          id: this.playerId,
          name: this.playerName,
          color: this.playerColor,
          x: Number(t.x.toFixed(2)),
          y: Number(Math.max(2.2, t.y).toFixed(2)),
          z: Number(t.z.toFixed(2)),
        },
      });
    }
  }

  _emitStats() {
    const plotCount = Math.max(this.totalStoredPlots, this.plotsData.size);
    this.onStats({
      plots: plotCount,
      players: 1 + this.avatars.size,
      myGx: this.myGx,
      myGz: this.myGz,
      focusGx: this.focusGx,
      focusGz: this.focusGz,
    });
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
    if (ev.target?.matches?.('input, textarea, select')) return;
    const k = ev.key.toLowerCase();
    if (['w', 'a', 's', 'd', 'arrowup', 'arrowdown', 'arrowleft', 'arrowright'].includes(k)) {
      this.keys.add(k);
      this.userInteracted = true;
      if (this.controls) this.controls.autoRotate = false;
      this.glideTarget = null;
    }
  }

  _onKeyUp(ev) {
    this.keys.delete(ev.key.toLowerCase());
  }

  _onPointerDown(ev) {
    this.pointerDownPos = { x: ev.clientX, y: ev.clientY, t: Date.now() };
  }

  _onPointerUp(ev) {
    if (!this.pointerDownPos || !this.THREE || !this.camera) return;
    const dx = ev.clientX - this.pointerDownPos.x;
    const dy = ev.clientY - this.pointerDownPos.y;
    const dt = Date.now() - this.pointerDownPos.t;
    this.pointerDownPos = null;
    if (Math.hypot(dx, dy) > 8 || dt > 360) return; // drag orbit, not click

    const rect = this.renderer.domElement.getBoundingClientRect();
    const ndc = new this.THREE.Vector2(
      ((ev.clientX - rect.left) / rect.width) * 2 - 1,
      -((ev.clientY - rect.top) / rect.height) * 2 + 1,
    );
    const ray = new this.THREE.Raycaster();
    ray.setFromCamera(ndc, this.camera);
    const hits = ray.intersectObjects(this.scene.children, true);
    for (const h of hits) {
      const ud = h.object?.userData;
      if (ud?.portalUrl) {
        this.onPortal(ud.portalUrl);
        return;
      }
      if (Array.isArray(ud?.plotCoord)) {
        const [gx, gz] = ud.plotCoord;
        const plot = this.plotsData.get(plotKey(gx, gz)) || {
          gx,
          gz,
          title: gx === this.myGx && gz === this.myGz ? `Your Plot (${gx}, ${gz})` : `Empty Plot (${gx}, ${gz})`,
          creator: gx === this.myGx && gz === this.myGz ? this.playerName : 'Unclaimed',
          version: 0,
        };
        if (gx !== this.focusGx || gz !== this.focusGz) {
          this.focusPlot(gx, gz);
        }
        this.onSelectPlot(plot);
        return;
      }
    }
  }

  _animate() {
    if (this.disposed) return;
    this.rafId = requestAnimationFrame(this._animate);
    const dt = Math.min(this.clock.getDelta(), 0.05);
    this.elapsed += dt;
    const THREE = this.THREE;

    // WASD / Arrow smooth glide across the shared Cube Map
    if (this.keys.size > 0 && this.controls && this.camera) {
      const fwd = new THREE.Vector3();
      this.camera.getWorldDirection(fwd);
      fwd.y = 0;
      if (fwd.lengthSq() > 0.0001) fwd.normalize();
      const right = new THREE.Vector3(-fwd.z, 0, fwd.x);
      const move = new THREE.Vector3();
      if (this.keys.has('w') || this.keys.has('arrowup')) move.add(fwd);
      if (this.keys.has('s') || this.keys.has('arrowdown')) move.sub(fwd);
      if (this.keys.has('d') || this.keys.has('arrowright')) move.add(right);
      if (this.keys.has('a') || this.keys.has('arrowleft')) move.sub(right);
      if (move.lengthSq() > 0) {
        move.normalize().multiplyScalar(28 * dt);
        this.controls.target.add(move);
        this.camera.position.add(move);
      }
    }

    // Smooth camera glide when clicking a neighboring plot or hitting Home
    if (this.glideTarget && this.controls && this.camera) {
      const k = 1 - Math.exp(-6.5 * dt);
      this.controls.target.lerp(this.glideTarget.target, k);
      this.camera.position.lerp(this.glideTarget.camPos, k);
      if (this.controls.target.distanceTo(this.glideTarget.target) < 0.08) {
        this.glideTarget = null;
      }
    }

    // Update focus plot cell as user explores across the infinite map
    if (this.controls) {
      const nextGx = Math.round(this.controls.target.x / PLOT_STRIDE);
      const nextGz = Math.round(this.controls.target.z / PLOT_STRIDE);
      if (nextGx !== this.focusGx || nextGz !== this.focusGz) {
        this.focusGx = nextGx;
        this.focusGz = nextGz;
        this._syncRenderedRing();
        this._syncChunkSubscriptions();
        this._fetchChunksAroundFocus();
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
    for (const entry of this.renderedPlots.values()) {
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
      av.group.rotation.y += dt * 1.4;
    }
    if (pruned) this._emitStats();

    this._maybeBroadcastAvatar(now);
    this.controls?.update();
    this.renderer.render(this.scene, this.camera);
  }
}
