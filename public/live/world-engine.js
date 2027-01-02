// One continuous map. Grid coordinates are only used for streaming and camera motion.
import { acquirePhoenixMux, buildRoomWsUrl } from './ws-mux.js';
import { getRuntimeConfig } from './runtime-config.js';
import { THREE_VENDOR_URL, TUNL_WS_URL } from './shared.js';
import { PLAYER, WorldPlayer, playerProfile, createRig } from './world-player.js';
import { computeBuildBounds, countExpandedPrimitives } from './world-project.js';
import {
  WATER_LEVEL,
  extractTerrainStamps,
  sampleTerrain,
  terrainWalkHeight,
  generateChunkFlora,
} from './world-terrain.js';
import { WorldPhysicsManager, stepVehicleDrive } from './world-physics.js';
import { runSandboxedScript } from './world-script-vm.js';
import { WEB_INTENT_NPCS, ICON_PATHS } from './world-intents.js';
import { buildStoryVillage, createVillagerRig, loadVillageTextures } from './world-village.js';
const PLOT_STRIDE = 38;
const CHUNK_PLOTS = 4;
const FULL_RADIUS = 2;
const LOD_RADIUS = 6;
const PLOT_HALF = 32;
const PLOT_MAX_Y = 64;
const MAX_GROUPS = 16;
const MAX_GROUP_DEPTH = 4;
const MAX_EXPANDED_PRIMITIVES = 160;
const TERRAIN_MESH_SIZE = 320;
const TERRAIN_SEGMENTS = 88;
const TIME_PRESETS = { day: 13.5, sunset: 18.35, night: 23.0, dawn: 6.4 };
const AGENT_PALETTE = ['#38bdf8', '#a78bfa', '#34d399', '#fbbf24', '#f472b6', '#fb7185'];

function hashColor(str) {
  let h = 0;
  for (let i = 0; i < str.length; i++) h = ((h << 5) - h + str.charCodeAt(i)) | 0;
  return AGENT_PALETTE[Math.abs(h) % AGENT_PALETTE.length];
}

function rgbToHex(r, g, b) {
  const c = (v) => Math.max(0, Math.min(255, Math.round(v * 255))).toString(16).padStart(2, '0');
  return `#${c(r)}${c(g)}${c(b)}`;
}

function lerpNum(a, b, t) {
  return a + (b - a) * t;
}

function lerpColor3(c1, c2, t) {
  return [lerpNum(c1[0], c2[0], t), lerpNum(c1[1], c2[1], t), lerpNum(c1[2], c2[2], t)];
}

function sampleSkyPalette(hour) {
  const h = ((Number(hour) % 24) + 24) % 24;
  const stops = [
    { h: 0.0,  sky: [0.045, 0.065, 0.135], fog: [0.05, 0.075, 0.15],  key: [0.55, 0.72, 0.98], keyI: 0.72, hemiSky: [0.22, 0.30, 0.48], hemiGnd: [0.06, 0.08, 0.12], hemiI: 0.55, stars: 0.95 },
    { h: 5.5,  sky: [0.09, 0.12, 0.24],    fog: [0.12, 0.15, 0.26],   key: [0.75, 0.72, 0.92], keyI: 0.85, hemiSky: [0.35, 0.40, 0.58], hemiGnd: [0.09, 0.11, 0.14], hemiI: 0.62, stars: 0.65 },
    { h: 6.8,  sky: [0.82, 0.54, 0.44],    fog: [0.74, 0.52, 0.48],   key: [1.00, 0.82, 0.64], keyI: 1.65, hemiSky: [0.96, 0.82, 0.70], hemiGnd: [0.22, 0.20, 0.20], hemiI: 0.78, stars: 0.05 },
    { h: 12.5, sky: [0.46, 0.74, 0.96],    fog: [0.58, 0.80, 0.94],   key: [1.00, 0.98, 0.92], keyI: 2.20, hemiSky: [0.86, 0.94, 1.00], hemiGnd: [0.22, 0.32, 0.22], hemiI: 0.95, stars: 0.00 },
    { h: 16.2, sky: [0.50, 0.72, 0.92],    fog: [0.60, 0.76, 0.88],   key: [1.00, 0.93, 0.80], keyI: 2.05, hemiSky: [0.88, 0.90, 0.96], hemiGnd: [0.22, 0.28, 0.22], hemiI: 0.90, stars: 0.00 },
    { h: 18.4, sky: [0.78, 0.43, 0.34],    fog: [0.46, 0.30, 0.38],   key: [0.98, 0.60, 0.30], keyI: 1.72, hemiSky: [0.95, 0.72, 0.58], hemiGnd: [0.16, 0.14, 0.18], hemiI: 0.74, stars: 0.28 },
    { h: 20.2, sky: [0.08, 0.10, 0.22],    fog: [0.08, 0.11, 0.22],   key: [0.58, 0.74, 0.98], keyI: 0.78, hemiSky: [0.26, 0.34, 0.52], hemiGnd: [0.07, 0.09, 0.13], hemiI: 0.58, stars: 0.88 },
    { h: 24.0, sky: [0.045, 0.065, 0.135], fog: [0.05, 0.075, 0.15],  key: [0.55, 0.72, 0.98], keyI: 0.72, hemiSky: [0.22, 0.30, 0.48], hemiGnd: [0.06, 0.08, 0.12], hemiI: 0.55, stars: 0.95 },
  ];
  let a = stops[0];
  let b = stops[stops.length - 1];
  for (let i = 0; i < stops.length - 1; i++) {
    if (h >= stops[i].h && h <= stops[i + 1].h) {
      a = stops[i];
      b = stops[i + 1];
      break;
    }
  }
  const span = Math.max(0.001, b.h - a.h);
  const t = clamp((h - a.h) / span, 0, 1);
  return {
    sky: lerpColor3(a.sky, b.sky, t),
    fog: lerpColor3(a.fog, b.fog, t),
    key: lerpColor3(a.key, b.key, t),
    keyI: lerpNum(a.keyI, b.keyI, t),
    hemiSky: lerpColor3(a.hemiSky, b.hemiSky, t),
    hemiGnd: lerpColor3(a.hemiGnd, b.hemiGnd, t),
    hemiI: lerpNum(a.hemiI, b.hemiI, t),
    stars: lerpNum(a.stars, b.stars, t),
  };
}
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
    stateStore = null,
    moderation = null,
    onStats = () => {},
    onSelectBuild = () => {},
    onFocusChange = () => {},
    onInteractPrompt = () => {},
    onBehaviorEvent = () => {},
    onAtmosphereChange = () => {},
    onVehicleChange = () => {},
  }) {
    this.container = container;
    this.focusGx = initialFocus?.[0] ?? 0;
    this.focusGz = initialFocus?.[1] ?? 0;
    this.playerName = String(playerName || 'Builder').slice(0, 24);
    this.profile = playerProfile();
    this.playerId = this.profile.id;
    this.rigAssets = new Map();
    this.solids = [];
    this._solidsDirty = false;
    this.stick = {x:0,z:0};
    this.compileScultaGlb = compileScultaGlb;
    this.stateStore = stateStore;
    this.moderation = moderation;

    this.onStats = onStats;
    this.onSelectBuild = onSelectBuild;
    this.onFocusChange = onFocusChange;
    this.onInteractPrompt = onInteractPrompt;
    this.onBehaviorEvent = onBehaviorEvent;
    this.onAtmosphereChange = onAtmosphereChange;
    this.onVehicleChange = onVehicleChange;

    // Rapier3D / fallback physics + drivable vehicles + autonomous NPCs
    this.physics = new WorldPhysicsManager({
      getGroundY: (gx, gz) => terrainWalkHeight(gx, gz, this.terrainStamps),
    });
    this.activeVehicle = null;
    this.lastVehicleBroadcast = 0;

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

    // Procedural terrain & sculpting stamps
    this.terrainStamps = [];
    this._terrainStampFp = '';
    this._terrainStampVersion = 0;
    this._buildTerrainStamps = new Map();
    this._stampsCacheDirty = false;
    this._dirtyTerrainRegions = [];
    this._terrainCenterKey = '';
    this._batchDepth = 0;
    this._batchDirty = false;
    this._terrainDirty = false;
    this._expectedBuildCount = 0;
    this.terrainMesh = null;
    this.waterPlane = null;
    this.floraGroup = null;

    // Living atmosphere (golden-hour sunlit alpine afternoon matching Nano Banana sky panorama)
    this.timeMode = 'auto'; // 'auto' | 'day' | 'sunset' | 'night' | 'fixed'
    this.timeOfDay = 15.8;
    this.villageTextures = null;
    this.hemiLight = null;
    this.rimLight = null;
    this.starField = null;
    this._lastAtmoHour = -1;

    // Interactive behaviors + player session progress
    this.activeInteract = null;
    this._lastInteractKey = '';
    this.playerScore = 0;
    this.inventory = new Map(); // item -> count

    // Living AI builder drone avatars, Story Village, My AI companion, Self-Driving cruise, Intent NPCs & 3D props
    this.agentAvatars = new Map();
    this.storyVillage = null;
    this.storyBeacon = null;
    this.aiCompanion = null;
    this.autoDrive = true;
    this.autoPaused = false;
    this.steerOverrideUntil = 0;
    this.autoTourIndex = 0;
    this.autoDwellTimer = 0;
    this.autoTapTargetId = null;
    this._autoStuckTime = 0;
    this.autoTourRoute = [
      'pg-sniper-arena', 'intent-camera', 'intent-phantom', 'pg-mr-racer',
      'intent-share', 'pg-mine-3d', 'intent-files', 'pg-barry-parkour',
      'intent-contacts', 'pg-steal-egg', 'intent-clipboard', 'pg-arcade-hub',
      'intent-gps-wake', 'pg-popping-candies', 'intent-maps', 'pg-block-blast',
      'intent-passkey', 'pg-cube-ragdoll',
    ];
    this.visitedIntents = new Set();
    this.storyTargetNpcId = 'intent-camera';
    this.intentNpcs = [];
    this.intentNpcGroup = null;
    this.intentProps = [];
    this.intentPropGroup = null;
    this._intentPropSeq = 0;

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
    const isMobile = typeof window !== 'undefined' && window.innerWidth < 768;
    this._isMobile = isMobile;
    const camera = new THREE.PerspectiveCamera(63, w / h, 0.045, isMobile ? 250 : 420);
    this.camera = camera;

    const renderer = new THREE.WebGLRenderer({
      antialias: !isMobile,
      powerPreference: 'high-performance',
    });
    renderer.setSize(w, h);
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, isMobile ? 1.5 : 2));
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = isMobile && THREE.BasicShadowMap !== undefined
      ? THREE.BasicShadowMap
      : (THREE.PCFShadowMap ?? THREE.PCFSoftShadowMap);
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.15;
    this.renderer = renderer;

    this.container.innerHTML = '';
    this.container.appendChild(renderer.domElement);

    // Load Nano Banana photorealistic seamless PBR textures & 360° golden-hour alpine sky dome
    this.villageTextures = loadVillageTextures(THREE, renderer);
    if (this.villageTextures?.sky) {
      scene.background = this.villageTextures.sky;
      scene.environment = this.villageTextures.sky;
      scene.environmentIntensity = isMobile ? 0.55 : 0.72;
      if ('backgroundIntensity' in scene) scene.backgroundIntensity = 1.04;
    } else if (!isMobile && THREE.RoomEnvironment && THREE.PMREMGenerator) {
      const pmrem = new THREE.PMREMGenerator(renderer);
      scene.environment = pmrem.fromScene(new THREE.RoomEnvironment(), 0.04).texture;
      scene.environmentIntensity = 0.72;
      pmrem.dispose();
    }

    // ONE shared lighting rig for the entire world (zero per-plot shadow map explosion!)
    const hemi = new THREE.HemisphereLight(0xdbeafe, 0x2d3f2e, isMobile ? 1.08 : 0.92);
    scene.add(hemi);
    this.hemiLight = hemi;

    const key = new THREE.DirectionalLight(0xfffbeb, 2.05);
    key.position.set(24, 42, 28);
    key.castShadow = true;
    const shadowSize = isMobile ? 512 : 1024;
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

    const rim = new THREE.DirectionalLight(0x38bdf8, 0.72);
    rim.position.set(-28, 18, -28);
    scene.add(rim);
    this.rimLight = rim;

    // Procedural starfield dome (fades in smoothly at twilight & night)
    if (THREE.BufferGeometry && THREE.BufferAttribute && THREE.Points && THREE.PointsMaterial) {
      const starCount = 420;
      const starPos = new Float32Array(starCount * 3);
      for (let i = 0; i < starCount; i++) {
        const theta = ((i * 2.399963) % (Math.PI * 2));
        const u = 0.14 + ((i * 0.6180339) % 0.86);
        const r = 290;
        const sr = Math.sqrt(Math.max(0, 1 - u * u)) * r;
        starPos[i * 3] = Math.cos(theta) * sr;
        starPos[i * 3 + 1] = u * r;
        starPos[i * 3 + 2] = Math.sin(theta) * sr;
      }
      const starGeo = new THREE.BufferGeometry();
      starGeo.setAttribute('position', new THREE.BufferAttribute(starPos, 3));
      const starMat = new THREE.PointsMaterial({ color: 0xe2e8f0, size: 1.5, transparent: true, opacity: 0, fog: false, depthWrite: false });
      const stars = new THREE.Points(starGeo, starMat);
      scene.add(stars);
      this.starField = stars;
    }

    // Reflective photorealistic water plane catching the Nano Banana sky panorama
    const water = new THREE.Mesh(
      new THREE.PlaneGeometry(420, 420),
      new THREE.MeshStandardMaterial({
        color: 0x1c6e8c,
        roughness: 0.09,
        metalness: 0.32,
        envMapIntensity: 1.35,
        transparent: true,
        opacity: 0.86,
      }),
    );
    water.rotation.x = -Math.PI / 2;
    water.position.y = WATER_LEVEL;
    water.receiveShadow = true;
    scene.add(water);
    this.waterPlane = water;

    this.floraGroup = new THREE.Group();
    this.floraGroup.name = 'wild-flora';
    scene.add(this.floraGroup);

    this._rebuildTerrain(true);
    this._updateAtmosphere(this.timeOfDay, true);

    this.storyVillage = buildStoryVillage(THREE, {
      getGeo: (type) => this._getGeo(type),
      getGroundY: (gx, gz) => terrainWalkHeight(gx, gz, this.terrainStamps),
      isMobile,
      textures: this.villageTextures,
    });
    if (this.storyVillage?.group) scene.add(this.storyVillage.group);

    this.player = new WorldPlayer(THREE, this.profile, this.rigAssets);
    const startX = this.focusGx * PLOT_STRIDE;
    const startZ = this.focusGz * PLOT_STRIDE + 7;
    const startY = terrainWalkHeight(startX, startZ, this.terrainStamps);
    this.player.position.set(startX, startY, startZ);
    scene.add(this.player.rig.group);
    this._initIntentNpcs();
    this._refreshSolids();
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

  beginBatch() {
    this._batchDepth++;
  }

  endBatch() {
    if (this._batchDepth <= 0) return;
    this._batchDepth--;
    if (this._batchDepth === 0) this.flushPendingUpdates();
  }

  batch(fn) {
    this.beginBatch();
    try {
      return fn();
    } finally {
      this.endBatch();
    }
  }

  flushPendingUpdates() {
    if (!this._batchDirty && !this._terrainDirty && !this._stampsCacheDirty) return;
    const bypassedApply = this.builds.size !== this._expectedBuildCount;
    this._expectedBuildCount = this.builds.size;
    if (this._stampsCacheDirty || bypassedApply) {
      this.terrainStamps = extractTerrainStamps(this.builds.values());
      this._stampsCacheDirty = false;
    }
    const dirtyTerrain = this._terrainDirty || bypassedApply;
    const dirtyRegions = bypassedApply ? null : this._dirtyTerrainRegions;
    this._terrainDirty = false;
    this._dirtyTerrainRegions = [];
    this._batchDirty = false;
    if (dirtyTerrain && this.scene) this._rebuildTerrain(true, dirtyRegions);
    this._syncRenderedRing();
    this._emitStats();
  }

  applyBuild(key, build) {
    const hadKey = this.builds.has(key);
    const nextStamps = (!build || build.removed || !Array.isArray(build.terrain) || build.terrain.length === 0)
      ? null
      : extractTerrainStamps([build]);
    const prevEntry = this._buildTerrainStamps.get(key);
    const nextFp = nextStamps ? JSON.stringify(nextStamps) : '';
    const prevFp = prevEntry ? prevEntry.fp : '';

    if (build.removed) {
      this.builds.delete(key);
      this._buildTerrainStamps.delete(key);
      if (hadKey) this._expectedBuildCount--;
    } else {
      this.builds.set(key, build);
      if (!hadKey) this._expectedBuildCount++;
      if (nextStamps) this._buildTerrainStamps.set(key, { stamps: nextStamps, fp: nextFp });
      else this._buildTerrainStamps.delete(key);
    }

    if (nextFp !== prevFp) {
      this._terrainStampVersion++;
      this._stampsCacheDirty = true;
      this._terrainDirty = true;
      if (prevEntry?.stamps) {
        for (const s of prevEntry.stamps) this._dirtyTerrainRegions.push({ wx: s.wx, wz: s.wz, radius: s.radius });
      }
      if (nextStamps) {
        for (const s of nextStamps) this._dirtyTerrainRegions.push({ wx: s.wx, wz: s.wz, radius: s.radius });
      }
    }

    this._batchDirty = true;
    if (this._batchDepth > 0) return;
    this.flushPendingUpdates();
  }

  sampleTerrainAt(x, z) {
    return sampleTerrain(Number(x) || 0, Number(z) || 0, this.terrainStamps);
  }

  sampleTerrainGrid(cx = 0, cz = 0, radius = 16, step = 4) {
    const r = clamp(radius, 4, 48, 16);
    const st = clamp(step, 2, 16, 4);
    const points = [];
    for (let dx = -r; dx <= r; dx += st) {
      for (let dz = -r; dz <= r; dz += st) {
        const wx = Math.round((cx + dx) * 100) / 100;
        const wz = Math.round((cz + dz) * 100) / 100;
        const s = sampleTerrain(wx, wz, this.terrainStamps);
        points.push({ x: wx, z: wz, height: s.height, biome: s.biome, water: s.water });
      }
    }
    return { center: [cx, cz], radius: r, step: st, waterLevel: WATER_LEVEL, points };
  }

  setTimeOfDay(modeOrHour) {
    if (typeof modeOrHour === 'string') {
      const m = modeOrHour.trim().toLowerCase();
      if (m === 'auto') {
        this.timeMode = 'auto';
      } else if (TIME_PRESETS[m] !== undefined) {
        this.timeMode = m;
        this.timeOfDay = TIME_PRESETS[m];
      } else if (Number.isFinite(Number(m))) {
        this.timeMode = 'fixed';
        this.timeOfDay = ((Number(m) % 24) + 24) % 24;
      }
    } else if (typeof modeOrHour === 'number' && Number.isFinite(modeOrHour)) {
      this.timeMode = 'fixed';
      this.timeOfDay = ((modeOrHour % 24) + 24) % 24;
    }
    this._updateAtmosphere(this.timeOfDay, true);
    this.onAtmosphereChange({ mode: this.timeMode, hour: this.timeOfDay });
    return { mode: this.timeMode, hour: Math.round(this.timeOfDay * 100) / 100 };
  }

  cycleTimeOfDay() {
    const order = ['auto', 'day', 'sunset', 'night'];
    const idx = order.indexOf(this.timeMode);
    return this.setTimeOfDay(order[(idx + 1) % order.length]);
  }

  _updateAtmosphere(hour, force = false) {
    if (!this.scene || !this.THREE) return;
    if (!force && Math.abs(hour - this._lastAtmoHour) < 0.015) return;
    this._lastAtmoHour = hour;
    const THREE = this.THREE;
    const p = sampleSkyPalette(hour);

    const setCol = (target, rgb) => {
      if (!target || typeof target !== 'object') return;
      if (typeof target.setRGB === 'function') target.setRGB(rgb[0], rgb[1], rgb[2]);
      else target.value = rgbToHex(rgb[0], rgb[1], rgb[2]);
    };

    if (this.villageTextures?.sky && this.scene.background === this.villageTextures.sky) {
      // Modulate photorealistic sky dome brightness smoothly from sunlit day to starry night
      if ('backgroundIntensity' in this.scene) {
        this.scene.backgroundIntensity = lerpNum(1.06, 0.14, p.stars);
      }
      if ('environmentIntensity' in this.scene) {
        this.scene.environmentIntensity = lerpNum(this._isMobile ? 0.58 : 0.76, 0.16, p.stars);
      }
    } else if (this.scene.background) {
      setCol(this.scene.background, p.sky);
    }
    if (this.scene.fog?.color) setCol(this.scene.fog.color, p.fog);
    if (this.scene.fog) this.scene.fog.density = lerpNum(0.0022, 0.0046, p.stars);

    if (this.hemiLight) {
      setCol(this.hemiLight.color, p.hemiSky);
      setCol(this.hemiLight.groundColor, p.hemiGnd);
      this.hemiLight.intensity = p.hemiI;
    }

    if (this.keyLight) {
      setCol(this.keyLight.color, p.key);
      this.keyLight.intensity = p.keyI;
      const fx = this.focusGx * PLOT_STRIDE;
      const fz = this.focusGz * PLOT_STRIDE;
      const sunAngle = ((hour - 6) / 12) * Math.PI;
      const elev = Math.sin(sunAngle);
      const isNight = elev < 0.08;
      const sx = isNight ? -22 : Math.cos(sunAngle) * 44;
      const sy = isNight ? 36 : Math.max(12, elev * 48);
      const sz = isNight ? -26 : 26;
      this.keyLight.position.set(fx + sx, sy, fz + sz);
      this.keyLight.target.position.set(fx, 0, fz);
    }

    if (this.starField?.material) {
      this.starField.material.opacity = p.stars;
      this.starField.visible = p.stars > 0.02;
    }
  }

  _rebuildTerrain(force = false, dirtyRegions = null) {
    if (!this.scene || !this.THREE) return;
    const THREE = this.THREE;
    const fx = this.focusGx * PLOT_STRIDE;
    const fz = this.focusGz * PLOT_STRIDE;
    const centerKey = `${this.focusGx},${this.focusGz}`;
    if (!force && this._terrainCenterKey === centerKey && this.terrainMesh) return;
    const canPatch = Boolean(
      this.terrainMesh &&
      this._terrainCenterKey === centerKey &&
      Array.isArray(dirtyRegions) &&
      dirtyRegions.length > 0 &&
      dirtyRegions.length <= 24 &&
      this.terrainMesh.geometry?.attributes?.position &&
      this.terrainMesh.geometry?.attributes?.color
    );
    this._terrainCenterKey = centerKey;

    const terrainVertexTint = (s) => {
      if (!this.villageTextures?.grass) return s.color;
      // Preserve true photographic grass-meadow.jpg colors while softly tinting sand, stone & alpine snow
      if (s.biome === 'snow') return [1.22, 1.25, 1.3];
      if (s.biome === 'stone') return [0.76, 0.78, 0.82];
      if (s.biome === 'sand') return [1.14, 1.03, 0.84];
      if (s.biome === 'water') return [0.52, 0.66, 0.76];
      if (s.biome === 'forest') return [0.84, 0.9, 0.82];
      return [0.96, 1.0, 0.94];
    };

    if (canPatch) {
      const geo = this.terrainMesh.geometry;
      const posAttr = geo.attributes.position;
      const colorAttr = geo.attributes.color;
      const colors = colorAttr.array;
      const pad = (TERRAIN_MESH_SIZE / TERRAIN_SEGMENTS) * 1.1;
      const regions = dirtyRegions.map((r) => {
        const rad = r.radius + pad;
        return { wx: r.wx, wz: r.wz, r2: rad * rad };
      });
      let updated = false;
      for (let i = 0; i < posAttr.count; i++) {
        const wx = fx + posAttr.getX(i);
        const wz = fz + posAttr.getZ(i);
        let hit = false;
        for (let j = 0; j < regions.length; j++) {
          const dx = wx - regions[j].wx;
          const dz = wz - regions[j].wz;
          if (dx * dx + dz * dz <= regions[j].r2) { hit = true; break; }
        }
        if (!hit) continue;
        const s = sampleTerrain(wx, wz, this.terrainStamps);
        const tint = terrainVertexTint(s);
        posAttr.setY(i, s.height);
        colors[i * 3] = tint[0];
        colors[i * 3 + 1] = tint[1];
        colors[i * 3 + 2] = tint[2];
        updated = true;
      }
      if (updated) {
        posAttr.needsUpdate = true;
        colorAttr.needsUpdate = true;
        if (typeof geo.computeVertexNormals === 'function') geo.computeVertexNormals();
      }
      this._rebuildFlora(fx, fz);
      return;
    }

    if (this.terrainMesh) {
      this.scene.remove(this.terrainMesh);
      this.terrainMesh.geometry?.dispose?.();
      this.terrainMesh.material?.dispose?.();
      this.terrainMesh = null;
    }

    const segs = this._isMobile ? 48 : 72;
    const geo = new THREE.PlaneGeometry(TERRAIN_MESH_SIZE, TERRAIN_MESH_SIZE, segs, segs);
    if (typeof geo.rotateX === 'function') geo.rotateX(-Math.PI / 2);
    const posAttr = geo.attributes?.position;
    let useVertexColors = false;

    if (posAttr && THREE.BufferAttribute && typeof geo.setAttribute === 'function') {
      const count = posAttr.count;
      const colors = new Float32Array(count * 3);
      for (let i = 0; i < count; i++) {
        const vx = posAttr.getX(i);
        const vz = posAttr.getZ(i);
        const s = sampleTerrain(fx + vx, fz + vz, this.terrainStamps);
        const tint = terrainVertexTint(s);
        posAttr.setY(i, s.height);
        colors[i * 3] = tint[0];
        colors[i * 3 + 1] = tint[1];
        colors[i * 3 + 2] = tint[2];
      }
      posAttr.needsUpdate = true;
      geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
      if (typeof geo.computeVertexNormals === 'function') geo.computeVertexNormals();
      useVertexColors = true;
    }

    const grassMap = this.villageTextures?.grass || null;
    const mat = this._isMobile && THREE.MeshLambertMaterial
      ? new THREE.MeshLambertMaterial({
          ...(useVertexColors ? { vertexColors: true } : { color: grassMap ? 0xffffff : 0x264b2a }),
          map: grassMap,
          flatShading: !grassMap,
        })
      : new THREE.MeshStandardMaterial({
          ...(useVertexColors ? { vertexColors: true } : { color: grassMap ? 0xffffff : 0x264b2a }),
          map: grassMap,
          bumpMap: grassMap,
          bumpScale: 0.08,
          roughness: 0.94,
          metalness: 0.02,
          flatShading: !grassMap,
        });
    const mesh = new THREE.Mesh(geo, mat);
    if (!useVertexColors) mesh.rotation.x = -Math.PI / 2;
    mesh.position.set(fx, -0.02, fz);
    mesh.receiveShadow = true;
    this.scene.add(mesh);
    this.terrainMesh = mesh;
    this.groundPlane = mesh;

    if (this.waterPlane) this.waterPlane.position.set(fx, WATER_LEVEL, fz);
    this._rebuildFlora(fx, fz);
  }

  _rebuildFlora(fx, fz) {
    if (!this.floraGroup || !this.THREE) return;
    const THREE = this.THREE;
    while (this.floraGroup.children.length > 0) {
      const child = this.floraGroup.children[0];
      this.floraGroup.remove(child);
      if (child.isInstancedMesh) child.dispose?.();
    }
    const anchors = [...this.builds.values()].map((b) => b.at).filter(Array.isArray);
    const chunkSz = 76;
    const cx0 = Math.floor(fx / chunkSz);
    const cz0 = Math.floor(fz / chunkSz);
    const trunkMat = this.villageTextures?.wood && THREE.MeshLambertMaterial
      ? (this._floraTrunkMat ||= new THREE.MeshLambertMaterial({ color: '#e6d7c3', map: this.villageTextures.wood }))
      : this._getMat({ color: '#5c4033', roughness: 0.92, metalness: 0.02 });
    const leafMatA = this.villageTextures?.foliage && THREE.MeshLambertMaterial
      ? (this._floraLeafMatA ||= new THREE.MeshLambertMaterial({ color: '#dcebd9', map: this.villageTextures.foliage }))
      : this._getMat({ color: '#1f5a32', roughness: 0.85, metalness: 0.02 });
    const leafMatB = this.villageTextures?.foliage && THREE.MeshLambertMaterial
      ? (this._floraLeafMatB ||= new THREE.MeshLambertMaterial({ color: '#edf7eb', map: this.villageTextures.foliage }))
      : this._getMat({ color: '#2b6f3e', roughness: 0.85, metalness: 0.02 });
    const rockMat = this.villageTextures?.stucco && THREE.MeshLambertMaterial
      ? (this._floraRockMat ||= new THREE.MeshLambertMaterial({ color: '#9aa0a6', map: this.villageTextures.stucco }))
      : this._getMat({ color: '#5b636b', roughness: 0.9, metalness: 0.08 });

    const pines = [];
    const rocks = [];
    for (let dx = -1; dx <= 1; dx++) {
      for (let dz = -1; dz <= 1; dz++) {
        const items = generateChunkFlora(cx0 + dx, cz0 + dz, chunkSz, this.terrainStamps, anchors);
        for (const it of items) {
          // Keep the Intent Story Village clearing (r < 30m) free of wild flora
          if (Math.hypot(it.x, it.z) < 30) continue;
          if (it.kind === 'pine') pines.push(it);
          else rocks.push(it);
        }
      }
    }

    // Batch all wild pines & rocks into just 4 InstancedMesh draw calls (down from ~500!)
    if (THREE.InstancedMesh && THREE.Object3D) {
      const dummy = new THREE.Object3D();
      if (pines.length > 0) {
        const trunks = new THREE.InstancedMesh(this._getGeo('cylinder'), trunkMat, pines.length);
        const lowers = new THREE.InstancedMesh(this._getGeo('cone'), leafMatA, pines.length);
        const uppers = new THREE.InstancedMesh(this._getGeo('cone'), leafMatB, pines.length);
        const cast = !this._isMobile;
        trunks.castShadow = cast;
        lowers.castShadow = cast;
        uppers.castShadow = cast;
        for (let i = 0; i < pines.length; i++) {
          const it = pines[i];
          const s = it.scale;
          dummy.rotation.set(0, it.rotY, 0);
          dummy.position.set(it.x, it.y + 0.7 * s, it.z);
          dummy.scale.set(0.32 * s, 1.4 * s, 0.32 * s);
          dummy.updateMatrix();
          trunks.setMatrixAt(i, dummy.matrix);

          dummy.position.set(it.x, it.y + 2.0 * s, it.z);
          dummy.scale.set(2.1 * s, 2.3 * s, 2.1 * s);
          dummy.updateMatrix();
          lowers.setMatrixAt(i, dummy.matrix);

          dummy.position.set(it.x, it.y + 3.2 * s, it.z);
          dummy.scale.set(1.45 * s, 1.9 * s, 1.45 * s);
          dummy.updateMatrix();
          uppers.setMatrixAt(i, dummy.matrix);
        }
        trunks.instanceMatrix.needsUpdate = true;
        lowers.instanceMatrix.needsUpdate = true;
        uppers.instanceMatrix.needsUpdate = true;
        this.floraGroup.add(trunks, lowers, uppers);
      }
      if (rocks.length > 0) {
        const rockInst = new THREE.InstancedMesh(this._getGeo('dodecahedron'), rockMat, rocks.length);
        rockInst.castShadow = !this._isMobile;
        rockInst.receiveShadow = !this._isMobile;
        for (let i = 0; i < rocks.length; i++) {
          const it = rocks[i];
          dummy.position.set(it.x, it.y + it.scale * 0.3, it.z);
          dummy.rotation.set(0.3, it.rotY, 0.2);
          dummy.scale.set(it.scale * 1.15, it.scale * 0.78, it.scale * 0.95);
          dummy.updateMatrix();
          rockInst.setMatrixAt(i, dummy.matrix);
        }
        rockInst.instanceMatrix.needsUpdate = true;
        this.floraGroup.add(rockInst);
      }
    }
  }

  focusBuild([x,z]) {
    if (!this.player) return;
    const tx = Number(x) || 0;
    const tz = (Number(z) || 0) + 8;
    const ty = terrainWalkHeight(tx, tz, this.terrainStamps);
    this.player.position.set(tx, ty, tz);
    this.player.yaw = 0;
    this.player.pitch = 0;
    this._resetInput();
  }

  teleportTo([x, z]) {
    if (!this.player) return;
    const tx = clamp(x, -19000, 19000, 0);
    const tz = clamp(z, -19000, 19000, 0);
    const ty = terrainWalkHeight(tx, tz, this.terrainStamps);
    this.player.position.set(tx, ty, tz);
    const nextGx = Math.round(tx / PLOT_STRIDE);
    const nextGz = Math.round(tz / PLOT_STRIDE);
    if (nextGx !== this.focusGx || nextGz !== this.focusGz) {
      this.focusGx = nextGx;
      this.focusGz = nextGz;
      this._rebuildTerrain(true);
      this._syncRenderedRing();
      this._syncChunkSubscriptions();
      this.onFocusChange(nextGx, nextGz);
      this._emitStats();
    }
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
    this.physics?.dispose();
    window.removeEventListener('resize', this._onResize);
    window.removeEventListener('keydown', this._onKeyDown);
    window.removeEventListener('keyup', this._onKeyUp);
    this.input.abort();
    for (const pr of this.intentProps) { try { pr.cleanup?.(); } catch {} }
    this.intentProps = [];
    this.storyVillage?.dispose?.();
    this.villageTextures?.dispose?.();
    for (const m of [this._floraTrunkMat, this._floraLeafMatA, this._floraLeafMatB, this._floraRockMat]) {
      try { m?.dispose?.(); } catch {}
    }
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
    const visible = [...this.builds]
      .filter(([key, b]) => distance(b) <= LOD_RADIUS && !this.moderation?.isBuildHidden(b, key))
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
      if (this.activeVehicle && this.activeVehicle.entry === entry) {
        if (!this.builds.has(key) || this.builds.get(key)?.removed) {
          this.exitVehicle();
        }
      }
      for (const bid of entry.physicsBodyIds || []) this.physics.removeBody(bid);
      this.scene.remove(entry.group);
      this.rendered.delete(key);
    }
    for (const [key, {build,full}] of needed) {
      if (this.rendered.has(key)) continue;
      const [x,z] = build?.at ?? [0,0];
      const group = full ? this._buildGroup(x,z,build,key) : this._buildLod(x,z,build);
      group.group.userData.buildKey = key;
      group.group.name = build?.title || 'World origin';
      this.scene.add(group.group);
      this.rendered.set(key,{...group,build,full});
    }
    this._refreshSolids();
  }

  _refreshSolids() {
    this.solids = [...(this.storyVillage?.solids || [])];
    this._solidsDirty = false;
    for (const { group, full } of this.rendered.values()) {
      if (!full) continue;
      group.updateMatrixWorld(true);
      group.traverse((obj) => {
        if (!obj.userData?.solid || !obj.visible) return;
        obj.userData.bounds = new this.THREE.Box3().setFromObject(obj);
        this.solids.push(obj.userData.bounds);
      });
    }
  }

  _buildLod(x, z, data) {
    const THREE = this.THREE;
    const group = new THREE.Group();
    group.position.set(x, 0, z);
    if (!data?.objects?.length) return { group, anims: [] };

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
      const intensity = clamp(spec.intensity, 0.1, 8, 2.2);
      const pt = new THREE.PointLight(
        new THREE.Color(cleanHex(spec.color, accent)),
        intensity,
        clamp(spec.distance, 2, 24, 16),
      );
      pt.userData.baseIntensity = intensity;
      pt.position.set(px, py, pz);
      parent.add(pt);
      counters.lightNodes?.push(pt);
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
    const isDynamicPhys = spec.physics?.body === 'dynamic';
    mesh.userData.solid = !isDynamicPhys && allowSolid && !data?.unsaved && !data?.preview && !spec.anim && !spec.wireframe &&
      (spec.opacity ?? 1) >= 0.8 && ['box', 'roundedbox', 'cylinder'].includes(kind);
    parent.add(mesh);

    if (spec.physics && !localSpace && counters.physicsIds && counters.buildOrigin) {
      const bid = `obj:${counters.buildKey}:${counters.expanded}`;
      this.physics.registerBody(bid, {
        node: mesh,
        parentOffset: counters.buildOrigin,
        halfExtents: [mesh.scale.x * 0.5, mesh.scale.y * 0.5, mesh.scale.z * 0.5],
        mode: spec.physics.body || 'dynamic',
        mass: spec.physics.mass ?? 5,
        restitution: spec.physics.restitution ?? 0.35,
        friction: spec.physics.friction ?? 0.65,
      });
      counters.physicsIds.push(bid);
    }

    this._attachSafeAnim(mesh, spec.anim, anims, [px, py, pz], localSpace);
  }

  _createDefaultVehicleMesh(spec) {
    const THREE = this.THREE;
    const root = new THREE.Group();
    const col = cleanHex(spec.color, '#ef4444');
    const wheels = [];
    const kind = spec.kind || 'car';

    if (kind === 'boat') {
      const hull = new THREE.Mesh(this._getGeo('box'), this._getMat({ color: col, roughness: 0.38, metalness: 0.25 }));
      hull.scale.set(1.7, 0.55, 3.6);
      hull.position.set(0, 0.3, 0);
      hull.castShadow = true;
      const bow = new THREE.Mesh(this._getGeo('cone'), this._getMat({ color: col, roughness: 0.38, metalness: 0.25 }));
      bow.scale.set(1.2, 1.3, 1.2);
      bow.rotation.x = -Math.PI / 2;
      bow.position.set(0, 0.35, -2.3);
      const cabin = new THREE.Mesh(this._getGeo('roundedbox'), this._getMat({ color: '#e2e8f0', roughness: 0.25, metalness: 0.4 }));
      cabin.scale.set(1.2, 0.7, 1.2);
      cabin.position.set(0, 0.85, 0.3);
      root.add(hull, bow, cabin);
    } else if (kind === 'hover') {
      const body = new THREE.Mesh(this._getGeo('roundedbox'), this._getMat({ color: col, roughness: 0.24, metalness: 0.68 }));
      body.scale.set(1.8, 0.55, 3.2);
      body.position.set(0, 0.55, 0);
      body.castShadow = true;
      const canopy = new THREE.Mesh(this._getGeo('sphere'), this._getMat({ color: '#0f172a', emissive: '#38bdf8', emissiveIntensity: 0.4, roughness: 0.12, metalness: 0.8 }));
      canopy.scale.set(1.15, 0.65, 1.6);
      canopy.position.set(0, 0.95, 0.1);
      const thruster = new THREE.Mesh(this._getGeo('torus'), this._getMat({ color: '#38bdf8', emissive: '#38bdf8', emissiveIntensity: 1.5 }));
      thruster.scale.set(1.5, 1.5, 0.7);
      thruster.rotation.x = Math.PI / 2;
      thruster.position.set(0, 0.22, 0);
      root.add(body, canopy, thruster);
    } else {
      const isBike = kind === 'bike';
      const body = new THREE.Mesh(this._getGeo('roundedbox'), this._getMat({ color: col, roughness: 0.3, metalness: 0.55 }));
      body.scale.set(isBike ? 0.68 : 1.75, 0.58, isBike ? 2.1 : 3.3);
      body.position.set(0, 0.62, 0);
      body.castShadow = true;
      root.add(body);

      if (!isBike) {
        const cabin = new THREE.Mesh(this._getGeo('roundedbox'), this._getMat({ color: '#1e293b', roughness: 0.16, metalness: 0.75 }));
        cabin.scale.set(1.42, 0.62, 1.55);
        cabin.position.set(0, 1.12, 0.15);
        cabin.castShadow = true;
        root.add(cabin);
      }

      const hlMat = this._getMat({ color: '#fef9c3', emissive: '#fde047', emissiveIntensity: 1.4 });
      for (const sx of isBike ? [0] : [-0.55, 0.55]) {
        const hl = new THREE.Mesh(this._getGeo('box'), hlMat);
        hl.scale.set(0.28, 0.16, 0.1);
        hl.position.set(sx, 0.65, isBike ? -1.06 : -1.66);
        root.add(hl);
      }

      const wheelMat = this._getMat({ color: '#18181b', roughness: 0.85, metalness: 0.15 });
      const wheelCoords = isBike
        ? [[0, 0.35, -0.75], [0, 0.35, 0.75]]
        : [[-0.92, 0.35, -1.05], [0.92, 0.35, -1.05], [-0.92, 0.35, 1.05], [0.92, 0.35, 1.05]];
      for (const [wx, wy, wz] of wheelCoords) {
        const w = new THREE.Mesh(this._getGeo('cylinder'), wheelMat);
        w.rotation.z = Math.PI / 2;
        w.scale.set(0.68, 0.28, 0.68);
        w.position.set(wx, wy, wz);
        root.add(w);
        wheels.push(w);
      }
    }
    return { node: root, wheels };
  }

  _buildGroup(x, z, data, buildKey = '') {
    const THREE = this.THREE;
    const group = new THREE.Group();
    group.position.set(x, 0, z);

    const accent = data?.unsaved ? '#f59e0b' : '#38bdf8';
    const objs = data?.objects || [];
    const anims = [];
    const groupNodes = new Map();
    const lightNodes = [];
    const behaviorRuntimes = [];
    const vehicleRuntimes = [];
    const npcRuntimes = [];
    const scriptRuntimes = [];
    const physicsBodyIds = [];
    const localVars = new Map();
    const groupTweens = new Map();
    const hasBuildContent =
      objs.length > 0 ||
      (Array.isArray(data?.vehicles) && data.vehicles.length > 0) ||
      (Array.isArray(data?.npcs) && data.npcs.length > 0);

    // Empty starter space -> pure floating sculptural rotating 3D Cube + glowing cyan ring (only when no builds exist!)
    if (!data && objs.length === 0) {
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
    } else if (hasBuildContent) {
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
        const gr = Array.isArray(g.rot)
          ? [Number(g.rot[0]) || 0, Number(g.rot[1]) || 0, Number(g.rot[2]) || 0]
          : [0, 0, 0];
        gNode.rotation.set(gr[0], gr[1], gr[2]);
        const gsc = Array.isArray(g.scale) ? g.scale : [1, 1, 1];
        const gsx = clamp(gsc[0], 0.05, 16, 1);
        const gsy = clamp(gsc[1], 0.05, 24, 1);
        const gsz = clamp(gsc[2], 0.05, 16, 1);
        gNode.scale.set(gsx, gsy, gsz);
        this._attachSafeAnim(gNode, g.anim, anims, [gpx, gpy, gpz], hasParent);
        let physId = null;
        if (g.physics && !hasParent) {
          physId = `group:${buildKey}:${g.id}`;
          this.physics.registerBody(physId, {
            node: gNode,
            parentOffset: [x, 0, z],
            halfExtents: [gsx * 0.5, gsy * 0.5, gsz * 0.5],
            mode: g.physics.body || 'dynamic',
            mass: g.physics.mass ?? 8,
            restitution: g.physics.restitution ?? 0.35,
            friction: g.physics.friction ?? 0.65,
          });
          physicsBodyIds.push(physId);
        }
        groupNodes.set(g.id, {
          node: gNode,
          spec: g,
          animated: Boolean(g.anim) || Boolean(g.physics?.body === 'dynamic'),
          physicsId: physId,
          basePos: [gpx, gpy, gpz],
          baseRot: gr,
          baseScale: [gsx, gsy, gsz],
        });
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

      const counters = { lights: 0, sculta: 0, expanded: 0, lightNodes, physicsIds: physicsBodyIds, buildOrigin: [x, 0, z], buildKey };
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

      // Build declarative interactive behavior runtimes
      if (Array.isArray(data?.behaviors) && !data?.unsaved) {
        for (const beh of data.behaviors) {
          if (!beh || typeof beh !== 'object' || !beh.action) continue;
          const bPos = Array.isArray(beh.pos) ? beh.pos : [0, 1.5, 0];
          const targetEntry = beh.target ? groupNodes.get(beh.target) : null;
          behaviorRuntimes.push({
            spec: beh,
            build: data,
            worldPos: [x + (Number(bPos[0]) || 0), Number(bPos[1]) || 1.5, z + (Number(bPos[2]) || 0)],
            radius: clamp(beh.radius, 1, 16, 4.5),
            cooldown: clamp(beh.cooldown, 0, 60, beh.trigger === 'proximity' ? 4 : 0.35),
            interval: clamp(beh.interval, 1, 60, 6),
            open: false,
            progress: 0,
            targetProgress: 0,
            lastFired: -999,
            timerAcc: 0,
            lightOn: true,
            collected: false,
            respawnAt: 0,
            targetEntry,
            wasSolidPassable: false,
          });
        }
      }

      // Build drivable vehicle runtimes
      if (Array.isArray(data?.vehicles) && !data?.unsaved) {
        for (const veh of data.vehicles) {
          if (!veh || typeof veh !== 'object') continue;
          const vPos = Array.isArray(veh.pos) ? veh.pos : [0, 0, 0];
          const wx = x + (Number(vPos[0]) || 0);
          const wz = z + (Number(vPos[2]) || 0);
          const wy = veh.kind === 'boat'
            ? WATER_LEVEL + 0.18
            : Math.max(Number(vPos[1]) || 0, terrainWalkHeight(wx, wz, this.terrainStamps));
          let node;
          let wheels = [];
          if (veh.group && groupNodes.has(veh.group)) {
            node = groupNodes.get(veh.group).node;
            node.traverse((n) => { if (n.userData) n.userData.solid = false; });
          } else {
            const built = this._createDefaultVehicleMesh(veh);
            node = built.node;
            wheels = built.wheels;
            group.add(node);
          }
          node.position.set(wx - x, wy, wz - z);
          const yaw = Number(veh.rotY) || 0;
          node.rotation.y = yaw;
          vehicleRuntimes.push({
            id: veh.id,
            build: data,
            spec: veh,
            kind: veh.kind || 'car',
            label: veh.label || `Drive ${veh.id}`,
            node,
            wheels,
            originX: x,
            originZ: z,
            x: wx,
            y: wy,
            z: wz,
            yaw,
            pitch: 0,
            speed: 0,
            maxSpeed: clamp(veh.maxSpeed, 2, 42, veh.kind === 'hover' ? 22 : veh.kind === 'bike' ? 20 : 16),
            accel: clamp(veh.accel, 2, 36, 13),
            turnSpeed: clamp(veh.turnSpeed, 0.5, 5, 2.3),
            radius: veh.kind === 'bike' ? 0.75 : 1.15,
            wheelSpin: 0,
            steerVisual: 0,
          });
        }
      }

      // Build autonomous NPCs & traffic runtimes
      if (Array.isArray(data?.npcs) && !data?.unsaved) {
        for (const npc of data.npcs) {
          if (!npc || typeof npc !== 'object') continue;
          const nPos = Array.isArray(npc.pos) ? npc.pos : [0, 0, 0];
          const homeX = x + (Number(nPos[0]) || 0);
          const homeZ = z + (Number(nPos[2]) || 0);
          const homeY = npc.kind === 'boat'
            ? WATER_LEVEL + 0.16
            : terrainWalkHeight(homeX, homeZ, this.terrainStamps);

          let node;
          let poseFn = null;
          let wheels = [];
          const col = cleanHex(npc.color, hashColor(npc.name || npc.id));

          if (npc.group && groupNodes.has(npc.group)) {
            node = groupNodes.get(npc.group).node;
            node.traverse((n) => { if (n.userData) n.userData.solid = false; });
          } else if (npc.kind === 'villager' || npc.kind === 'guard') {
            const rig = createRig(THREE, col, this.rigAssets);
            node = rig.group;
            poseFn = rig.pose;
            if (npc.name) {
              const badge = this._makeNameSprite(npc.name, col);
              if (badge) { badge.position.y = 2.35; node.add(badge); }
            }
            group.add(node);
          } else if (npc.kind === 'car' || npc.kind === 'boat') {
            const built = this._createDefaultVehicleMesh({ kind: npc.kind, color: col });
            node = built.node;
            wheels = built.wheels;
            group.add(node);
          } else {
            node = new THREE.Group();
            const body = new THREE.Mesh(
              this._getGeo(npc.kind === 'drone' ? 'octahedron' : 'capsule'),
              this._getMat({ color: col, emissive: col, emissiveIntensity: 0.45, roughness: 0.35 }),
            );
            body.position.y = npc.kind === 'drone' ? 1.8 : 0.85;
            body.scale.set(0.65, 0.85, 0.65);
            body.castShadow = true;
            node.add(body);
            if (npc.name) {
              const badge = this._makeNameSprite(npc.name, col);
              if (badge) { badge.position.y = npc.kind === 'drone' ? 2.8 : 1.9; node.add(badge); }
            }
            group.add(node);
          }

          const waypoints = Array.isArray(npc.waypoints) && npc.waypoints.length >= 2
            ? npc.waypoints.map(([dx, dz]) => [x + dx, z + dz])
            : null;
          const startX = waypoints ? waypoints[0][0] : homeX;
          const startZ = waypoints ? waypoints[0][1] : homeZ;
          const startY = npc.kind === 'boat' ? WATER_LEVEL + 0.16 : terrainWalkHeight(startX, startZ, this.terrainStamps);
          node.position.set(startX - x, startY, startZ - z);

          npcRuntimes.push({
            id: npc.id,
            build: data,
            spec: npc,
            kind: npc.kind || 'villager',
            name: npc.name || npc.id,
            mode: npc.mode || (waypoints ? 'loop' : 'wander'),
            node,
            poseFn,
            wheels,
            originX: x,
            originZ: z,
            homeX,
            homeZ,
            x: startX,
            y: startY,
            z: startZ,
            yaw: 0,
            speed: clamp(npc.speed, 0.5, 18, npc.kind === 'car' ? 7.5 : 2.6),
            curSpeed: 0,
            waypoints,
            wpIndex: waypoints ? 1 : 0,
            wpDir: 1,
            wanderRadius: clamp(npc.wanderRadius, 2, 28, 10),
            wanderTarget: [startX, startZ],
            pauseTimer: 0,
            stopForPlayers: npc.stopForPlayers !== false,
            behaviorId: npc.behaviorId || null,
          });
        }
      }

      // Build sandboxed VM script runtimes
      if (Array.isArray(data?.scripts) && !data?.unsaved) {
        for (const scr of data.scripts) {
          if (!scr || typeof scr !== 'object' || !Array.isArray(scr.steps)) continue;
          const sPos = Array.isArray(scr.pos) ? scr.pos : [0, 1.5, 0];
          scriptRuntimes.push({
            spec: scr,
            build: data,
            worldPos: [x + (Number(sPos[0]) || 0), Number(sPos[1]) || 1.5, z + (Number(sPos[2]) || 0)],
            radius: clamp(scr.radius, 1, 16, 4.5),
            cooldown: clamp(scr.cooldown, 0, 60, scr.on === 'proximity' ? 3 : 0.35),
            interval: clamp(scr.interval, 1, 60, 5),
            lastFired: -999,
            timerAcc: 0,
          });
        }
      }
    }

    return {
      group,
      anims,
      groupNodes,
      lightNodes,
      behaviorRuntimes,
      vehicleRuntimes,
      npcRuntimes,
      scriptRuntimes,
      physicsBodyIds,
      localVars,
      groupTweens,
    };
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
    time = null,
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
    const origHour = this.timeOfDay;
    let overrideHour = null;
    if (typeof time === 'string' && TIME_PRESETS[time.toLowerCase()] !== undefined) {
      overrideHour = TIME_PRESETS[time.toLowerCase()];
    } else if (time !== null && time !== undefined && Number.isFinite(Number(time))) {
      overrideHour = ((Number(time) % 24) + 24) % 24;
    }

    const shotCam = new THREE.PerspectiveCamera(outFov, outW / outH, 0.1, 420);
    shotCam.position.set(camPos[0], camPos[1], camPos[2]);
    shotCam.lookAt(target[0], target[1], target[2]);
    shotCam.updateMatrixWorld(true);

    let dataUrl = '';
    try {
      if (movedFocus) {
        this.focusGx = targetGx;
        this.focusGz = targetGz;
        this._rebuildTerrain(true);
        this._syncRenderedRing();
      }
      if (overrideHour !== null) {
        this._updateAtmosphere(overrideHour, true);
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
        this._rebuildTerrain(true);
        this._syncRenderedRing();
      }
      if (overrideHour !== null) {
        this._updateAtmosphere(origHour, true);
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
      timeOfDay: Math.round((overrideHour ?? origHour) * 100) / 100,
    };
  }

  // ---------- Declarative Interactive Behaviors Engine ----------

  _executeBehavior(entry, rt, nowSec) {
    if (!rt || !rt.spec?.action) return false;
    if (rt.collected) return false;
    if (nowSec - rt.lastFired < rt.cooldown) return false;
    rt.lastFired = nowSec;

    const act = rt.spec.action;
    const kind = act.kind;

    if (kind === 'door' || kind === 'toggle_transform') {
      rt.open = !rt.open;
      rt.targetProgress = rt.open ? 1 : 0;
      this.onBehaviorEvent({
        kind,
        buildId: rt.build.id,
        behaviorId: rt.spec.id,
        open: rt.open,
        label: rt.spec.label || rt.build.title,
      });
      return true;
    }

    if (kind === 'dialog') {
      this.onBehaviorEvent({
        kind: 'dialog',
        buildId: rt.build.id,
        behaviorId: rt.spec.id,
        speaker: act.speaker || rt.build.title,
        text: act.text,
        choices: act.choices || [],
        onChoice: (choice) => {
          if (!choice) return;
          if (choice.giveItem) {
            const count = (this.inventory.get(choice.giveItem) || 0) + 1;
            this.inventory.set(choice.giveItem, count);
            this.stateStore?.mutate([{ op: 'add_item', key: choice.giveItem, value: 1 }]);
          }
          if (choice.toggleTarget && entry.groupNodes?.has(choice.toggleTarget)) {
            const matching = (entry.behaviorRuntimes || []).find(
              (b) => b.spec.target === choice.toggleTarget && (b.spec.action.kind === 'door' || b.spec.action.kind === 'toggle_transform'),
            );
            if (matching) {
              matching.open = !matching.open;
              matching.targetProgress = matching.open ? 1 : 0;
            }
          }
          if (Array.isArray(choice.teleport) && choice.teleport.length === 2) {
            this.teleportTo(choice.teleport);
          }
          this.onBehaviorEvent({
            kind: 'dialog_reply',
            speaker: act.speaker || rt.build.title,
            reply: choice.reply,
            giveItem: choice.giveItem || null,
            inventory: Object.fromEntries(this.inventory),
            score: this.stateStore ? this.stateStore.score : this.playerScore,
          });
        },
      });
      return true;
    }

    if (kind === 'teleport' && Array.isArray(act.to)) {
      this.teleportTo(act.to);
      this.onBehaviorEvent({
        kind: 'teleport',
        buildId: rt.build.id,
        to: act.to,
        message: act.message || `Teleported to ${act.to.join(', ')}`,
      });
      return true;
    }

    if (kind === 'toast') {
      this.onBehaviorEvent({
        kind: 'toast',
        buildId: rt.build.id,
        text: act.text,
      });
      return true;
    }

    if (kind === 'toggle_light') {
      rt.lightOn = !rt.lightOn;
      const onI = act.onIntensity ?? 2.4;
      const offI = act.offIntensity ?? 0.0;
      const nextI = rt.lightOn ? onI : offI;
      for (const lt of entry.lightNodes || []) {
        lt.intensity = nextI;
      }
      if (rt.targetEntry?.node) {
        rt.targetEntry.node.traverse((n) => {
          if (n.isMesh && n.material && 'emissiveIntensity' in n.material) {
            n.material.emissiveIntensity = rt.lightOn ? Math.max(0.8, nextI * 0.5) : 0.05;
          }
        });
      }
      this.onBehaviorEvent({
        kind: 'toggle_light',
        buildId: rt.build.id,
        lightOn: rt.lightOn,
        label: rt.spec.label || rt.build.title,
      });
      return true;
    }

    if (kind === 'collectible') {
      rt.collected = true;
      const respawnSec = act.respawn ?? 30;
      rt.respawnAt = respawnSec > 0 ? nowSec + respawnSec : Infinity;
      const pts = act.points ?? 10;
      this.playerScore += pts;
      this.inventory.set(act.item, (this.inventory.get(act.item) || 0) + 1);
      this.stateStore?.mutate([
        { op: 'add_score', value: pts },
        { op: 'add_item', key: act.item, value: 1 },
      ]);
      const targetObj = rt.targetEntry?.node || entry.group;
      if (targetObj) targetObj.visible = false;
      this._solidsDirty = true;
      this.onBehaviorEvent({
        kind: 'collectible',
        buildId: rt.build.id,
        item: act.item,
        points: pts,
        score: this.stateStore ? this.stateStore.score : this.playerScore,
        inventory: Object.fromEntries(this.inventory),
        message: act.message || `Collected ${act.item} (+${pts})`,
      });
      return true;
    }
    return false;
  }

  _executeScript(entry, srt, nowSec, eventDepth = 0) {
    if (!srt || !Array.isArray(srt.spec?.steps) || eventDepth > 3) return null;
    if (nowSec - srt.lastFired < srt.cooldown) return null;
    srt.lastFired = nowSec;

    const pendingOps = [];
    const ctx = {
      localVars: entry.localVars || (entry.localVars = new Map()),
      getScore: () => (this.stateStore ? this.stateStore.score : this.playerScore),
      getCoins: () => (this.stateStore ? this.stateStore.coins : 0),
      getTimeOfDay: () => this.timeOfDay,
      isInVehicle: () => Boolean(this.activeVehicle),
      getPlayerPos: () => (this.player ? this.player.position.toArray() : [0, 0, 0]),
      getItemCount: (item) => {
        if (this.stateStore) return Number(this.stateStore.inventory[item] || 0);
        return Number(this.inventory.get(item) || 0);
      },
      getFlag: (key) => (this.stateStore ? this.stateStore.flags[key] : entry.localVars.get('flag:' + key)) ?? false,
      getWorldVar: (key) => (this.stateStore ? this.stateStore.world[key] : entry.localVars.get('world:' + key)) ?? 0,
      addScore: (delta) => {
        const d = Math.trunc(Number(delta) || 0);
        if (!d) return;
        this.playerScore = Math.max(0, this.playerScore + d);
        if (this.stateStore) pendingOps.push({ op: 'add_score', value: d });
      },
      addCoins: (delta) => {
        const d = Math.trunc(Number(delta) || 0);
        if (!d) return;
        if (this.stateStore) pendingOps.push({ op: 'add_coins', value: d });
      },
      changeItem: (item, delta) => {
        const d = Math.trunc(Number(delta) || 0);
        if (!d) return;
        const cur = Number(this.inventory.get(item) || 0);
        const next = Math.max(0, cur + d);
        if (next <= 0) this.inventory.delete(item);
        else this.inventory.set(item, next);
        if (this.stateStore) pendingOps.push({ op: d > 0 ? 'add_item' : 'remove_item', key: item, value: Math.abs(d) });
      },
      setFlag: (key, val) => {
        if (this.stateStore) pendingOps.push({ op: 'set_flag', key, value: val });
        else entry.localVars.set('flag:' + key, val);
      },
      setWorldVar: (key, val, incDelta) => {
        if (this.stateStore) {
          pendingOps.push(incDelta !== null ? { op: 'inc_world', key, value: incDelta } : { op: 'set_world', key, value: val });
        } else {
          entry.localVars.set('world:' + key, val);
        }
      },
      controlGroup: (op, step) => {
        const gEntry = entry.groupNodes?.get(step.target);
        if (!gEntry) return;
        if (op === 'show_group') { gEntry.node.visible = true; this._solidsDirty = true; }
        else if (op === 'hide_group') { gEntry.node.visible = false; this._solidsDirty = true; }
        else {
          const curTween = entry.groupTweens.get(step.target) || { open: false, progress: 0, targetProgress: 0, spec: step };
          curTween.spec = step;
          curTween.open = op === 'toggle_group' ? !curTween.open : true;
          curTween.targetProgress = curTween.open ? 1 : 0;
          entry.groupTweens.set(step.target, curTween);
        }
      },
      setLight: (step) => {
        for (const lt of entry.lightNodes || []) {
          lt.intensity = clamp(step.intensity, 0, 8, 2);
          if (step.color && lt.color) {
            if (typeof lt.color.set === 'function') lt.color.set(step.color);
            else lt.color.value = step.color;
          }
        }
      },
      applyImpulse: (targetGid, force) => {
        const gEntry = entry.groupNodes?.get(targetGid);
        if (gEntry?.physicsId) this.physics.applyImpulse(gEntry.physicsId, force);
      },
      teleport: (to, msg) => {
        this.teleportTo(to);
        if (msg) this.onBehaviorEvent({ kind: 'toast', buildId: srt.build.id, text: msg });
      },
      toast: (text) => this.onBehaviorEvent({ kind: 'toast', buildId: srt.build.id, text }),
      dialog: ({ speaker, text, choices }) => {
        this.onBehaviorEvent({
          kind: 'dialog',
          buildId: srt.build.id,
          speaker: speaker || srt.build.title,
          text,
          choices,
          onChoice: (ch) => {
            if (!ch) return;
            if (ch.giveItem) ctx.changeItem(ch.giveItem, 1);
            if (Array.isArray(ch.teleport)) this.teleportTo(ch.teleport);
            if (ch.toggleTarget) ctx.controlGroup('toggle_group', { target: ch.toggleTarget, rot: [0, 1.57, 0] });
            if (pendingOps.length > 0 && this.stateStore) this.stateStore.mutate(pendingOps.splice(0));
            this.onBehaviorEvent({
              kind: 'dialog_reply',
              speaker: speaker || srt.build.title,
              reply: ch.reply,
              giveItem: ch.giveItem || null,
              score: ctx.getScore(),
            });
          },
        });
      },
      emitEvent: (evName) => {
        for (const other of entry.scriptRuntimes || []) {
          if (other.spec.on === 'event' && other.spec.event === evName) {
            this._executeScript(entry, other, nowSec, eventDepth + 1);
          }
        }
      },
    };

    const res = runSandboxedScript(srt.spec.steps, ctx);
    if (pendingOps.length > 0 && this.stateStore) {
      this.stateStore.mutate(pendingOps);
    }
    return res;
  }

  triggerScript(buildId, scriptId = null) {
    for (const entry of this.rendered.values()) {
      if (!entry.full || entry.build?.id !== buildId) continue;
      for (const srt of entry.scriptRuntimes || []) {
        if (scriptId && srt.spec.id !== scriptId) continue;
        return this._executeScript(entry, srt, this.elapsed + 100);
      }
    }
    return null;
  }

  enterVehicle(buildId, vehicleId = null) {
    for (const [buildKey, entry] of this.rendered.entries()) {
      if (!entry.full || entry.build?.id !== buildId) continue;
      for (const vrt of entry.vehicleRuntimes || []) {
        if (vehicleId && vrt.id !== vehicleId) continue;
        // Detach occupied vehicle onto the root scene so garage LOD eviction never ejects the driver.
        if (vrt.node && this.scene && vrt.node.parent !== this.scene) {
          vrt.homeOriginX = vrt.originX;
          vrt.homeOriginZ = vrt.originZ;
          vrt.originX = 0;
          vrt.originZ = 0;
          vrt.node.position.set(vrt.x, vrt.y, vrt.z);
          this.scene.add(vrt.node);
        }
        this.activeVehicle = { entry, buildKey, rt: vrt, detached: Boolean(this.scene) };
        if (this.player?.rig?.group) this.player.rig.group.visible = false;
        this.onVehicleChange({ driving: true, buildId, vehicleId: vrt.id, label: vrt.label, kind: vrt.kind, speed: 0 });
        for (const srt of entry.scriptRuntimes || []) {
          if (srt.spec.on === 'enter_vehicle') this._executeScript(entry, srt, this.elapsed);
        }
        return true;
      }
    }
    return false;
  }

  exitVehicle() {
    if (!this.activeVehicle) return false;
    const { entry, buildKey, rt, detached } = this.activeVehicle;
    this.activeVehicle = null;
    if (detached && rt.node) {
      const currentEntry = this.rendered.get(buildKey);
      if (currentEntry && currentEntry === entry && entry.group) {
        rt.originX = rt.homeOriginX ?? (entry.build?.at?.[0] || 0);
        rt.originZ = rt.homeOriginZ ?? (entry.build?.at?.[1] || 0);
        rt.node.position.set(rt.x - rt.originX, rt.y, rt.z - rt.originZ);
        entry.group.add(rt.node);
      } else if (this.scene && rt.node.parent === this.scene) {
        // Garage left render range — keep parked at world position until removed or reloaded.
        if (!this.builds.has(buildKey) || this.builds.get(buildKey)?.removed) {
          this.scene.remove(rt.node);
        }
      }
    }
    if (this.player) {
      const sideX = rt.x - Math.cos(rt.yaw) * 2.2;
      const sideZ = rt.z + Math.sin(rt.yaw) * 2.2;
      const gy = terrainWalkHeight(sideX, sideZ, this.terrainStamps);
      this.player.position.set(sideX, gy, sideZ);
      this.player.yaw = rt.yaw;
      if (this.player.rig?.group) this.player.rig.group.visible = true;
    }
    this.onVehicleChange({ driving: false });
    return true;
  }

  getNearestIntentNpc() {
    if (!this.intentNpcs?.length) return null;
    const p = this.player?.position || { x: 0, z: 7 };
    let best = null;
    let bestDist = Infinity;
    for (const npc of this.intentNpcs) {
      const d = Math.hypot(p.x - npc.x, p.z - npc.z);
      if (d < bestDist) {
        bestDist = d;
        best = npc;
      }
    }
    return best ? { npc: best, dist: bestDist } : null;
  }

  triggerActiveInteraction() {
    if (this.activeVehicle) return this.exitVehicle();
    if (this.activeInteract) {
      const a = this.activeInteract;
      if (a.kind === 'intent_npc' && a.npc) return this.openIntentNpcDialog(a.npc.spec.id);
      if (a.kind === 'vehicle') return this.enterVehicle(a.buildId, a.vehicleId);
      if (a.kind === 'script') return Boolean(this._executeScript(a.entry, a.srt, this.elapsed));
      if (a.kind === 'npc' && a.behaviorId) return this.triggerBehavior(a.buildId, a.behaviorId);
      return this._executeBehavior(a.entry, a.rt, this.elapsed);
    }
    const near = this.getNearestIntentNpc();
    if (near?.npc) return this.openIntentNpcDialog(near.npc.spec.id);
    return false;
  }

  _initIntentNpcs() {
    if (!this.THREE || !this.scene) return;
    const THREE = this.THREE;
    if (this.intentNpcGroup) {
      this.scene.remove(this.intentNpcGroup);
    }
    this.intentNpcs = [];
    const root = new THREE.Group();
    root.name = 'web-intent-npcs';
    this.scene.add(root);
    this.intentNpcGroup = root;
    const isMobile = typeof window !== 'undefined' && window.innerWidth < 768;

    for (let i = 0; i < WEB_INTENT_NPCS.length; i++) {
      const spec = WEB_INTENT_NPCS[i];
      const homeX = Number(spec.home?.[0]) || 0;
      const homeZ = Number(spec.home?.[1]) || 0;
      const startY = terrainWalkHeight(homeX, homeZ, this.terrainStamps);

      const rig = createVillagerRig(THREE, spec.color, this.rigAssets);
      const node = rig.group;
      node.name = `intent-npc:${spec.id}`;
      node.userData.intentNpcId = spec.id;
      node.traverse((child) => {
        if (child.isMesh) {
          child.userData.intentNpcId = spec.id;
          child.userData.solid = false;
          child.castShadow = false;
        }
      });

      // Glowing ground halo so players can spot every Intent NPC across the meadow
      const isReturnTier = spec.tier === 1 || spec.tier === 2;
      const ringMat = this._getMat({
        color: spec.color,
        emissive: spec.color,
        emissiveIntensity: spec.tier === 1 ? 1.1 : isReturnTier ? 0.85 : 0.45,
        opacity: spec.tier === 1 ? 0.72 : isReturnTier ? 0.56 : 0.34,
        roughness: 0.25,
      });
      if (ringMat && THREE.DoubleSide !== undefined) ringMat.side = THREE.DoubleSide;
      const ring = new THREE.Mesh(this._getGeo('ring'), ringMat);
      ring.rotation.x = -Math.PI / 2;
      const ringScale = spec.tier === 1 ? 1.35 : 1.15;
      ring.scale.set(ringScale, ringScale, 1);
      ring.position.y = 0.035;
      ring.userData.intentNpcId = spec.id;
      node.add(ring);

      // Playful floating glowing toy orb orbiting each roaming NPC
      const orbType = spec.tier === 2
        ? 'icosahedron'
        : spec.tier === 1
          ? 'octahedron'
          : 'sphere';
      const orb = new THREE.Mesh(
        this._getGeo(orbType),
        this._getMat({
          color: spec.color,
          emissive: spec.color,
          emissiveIntensity: 1.25,
          roughness: 0.18,
          metalness: 0.35,
        }),
      );
      orb.scale.set(0.28, 0.28, 0.28);
      orb.position.set(0.62, 1.55, 0);
      orb.userData.intentNpcId = spec.id;
      node.add(orb);

      const badge = this._makeIconSprite(spec.icon || 'sparkle', spec.color);
      if (badge) {
        badge.scale.set(0.95, 0.95, 1);
        badge.position.y = 2.42;
        badge.userData.intentNpcId = spec.id;
        node.add(badge);
      }

      const initAngle = ((i * 2.399963) % (Math.PI * 2));
      const initRad = 1.4 + (i % 3) * 0.85;
      const startX = homeX + Math.cos(initAngle) * Math.min(initRad, spec.wanderRadius * 0.55);
      const startZ = homeZ + Math.sin(initAngle) * Math.min(initRad, spec.wanderRadius * 0.55);
      const startYaw = initAngle + Math.PI * 0.5;
      node.position.set(startX, startY, startZ);
      node.rotation.y = startYaw;
      root.add(node);

      const tgtAng = initAngle + 1.4;
      const tgtRad = 1.6 + Math.random() * Math.max(1.2, spec.wanderRadius - 1.6);
      this.intentNpcs.push({
        spec,
        node,
        orb,
        ring,
        badge,
        poseFn: rig.pose,
        homeX,
        homeZ,
        x: startX,
        y: startY,
        z: startZ,
        yaw: startYaw,
        speed: spec.speed || 2.35,
        curSpeed: 0,
        wanderRadius: spec.wanderRadius || 4.8,
        wanderTarget: [homeX + Math.cos(tgtAng) * tgtRad, homeZ + Math.sin(tgtAng) * tgtRad],
        state: i % 3 === 0 ? 'play' : 'roam',
        stateTimer: 1.5 + (i % 5) * 0.7,
        playPhase: i * 1.17,
        greetingBounce: 0,
      });
    }

    // Floating Golden Story Waypoint Beacon hovering above the current chapter's villager
    if (!this.storyBeacon) {
      const beacon = new THREE.Group();
      beacon.name = 'story-waypoint-beacon';
      const star = new THREE.Mesh(
        this._getGeo('octahedron'),
        this._getMat({ color: '#fbbf24', emissive: '#fbbf24', emissiveIntensity: 1.6, roughness: 0.15 }),
      );
      star.scale.set(0.36, 0.56, 0.36);
      beacon.add(star);
      const beam = new THREE.Mesh(
        this._getGeo('cylinder'),
        this._getMat({ color: '#fbbf24', emissive: '#fbbf24', emissiveIntensity: 1.1, opacity: 0.22, roughness: 0.2 }),
      );
      beam.scale.set(0.22, 6.0, 0.22);
      beam.position.y = 3.0;
      beacon.add(beam);
      this.scene.add(beacon);
      this.storyBeacon = beacon;
    }

    this._initAiCompanion();
  }

  _initAiCompanion() {
    if (!this.THREE || !this.scene) return;
    const THREE = this.THREE;
    if (this.aiCompanion?.node) {
      this.scene.remove(this.aiCompanion.node);
    }
    const color = '#22d3ee';
    const rig = createVillagerRig(THREE, color, this.rigAssets);
    const node = rig.group;
    node.name = 'my-ai-companion';
    node.traverse((child) => {
      if (child.isMesh) {
        child.userData.solid = false;
        child.castShadow = false;
      }
    });

    const ringMat = this._getMat({ color, emissive: color, emissiveIntensity: 1.25, opacity: 0.78, roughness: 0.2 });
    if (ringMat && THREE.DoubleSide !== undefined) ringMat.side = THREE.DoubleSide;
    const ring = new THREE.Mesh(this._getGeo('ring'), ringMat);
    ring.rotation.x = -Math.PI / 2;
    ring.scale.set(1.25, 1.25, 1);
    ring.position.y = 0.04;
    node.add(ring);

    const orb = new THREE.Mesh(
      this._getGeo('octahedron'),
      this._getMat({ color: '#ab9ff2', emissive: '#ab9ff2', emissiveIntensity: 1.4, roughness: 0.15 }),
    );
    orb.scale.set(0.24, 0.34, 0.24);
    orb.position.set(0, 2.08, 0);
    node.add(orb);

    const badge = this._makeIconSprite('sparkle', color);
    if (badge) {
      badge.scale.set(0.98, 0.98, 1);
      badge.position.y = 2.55;
      node.add(badge);
    }

    const p = this.player?.position || { x: 0, y: 0, z: 7 };
    const sx = p.x - 1.7;
    const sz = p.z - 1.5;
    const sy = terrainWalkHeight(sx, sz, this.terrainStamps);
    node.position.set(sx, sy, sz);
    this.scene.add(node);

    this.aiCompanion = {
      node,
      ring,
      orb,
      poseFn: rig.pose,
      x: sx,
      y: sy,
      z: sz,
      yaw: 0,
      speed: 4.7,
      greetingBounce: 0,
      mission: null, // { npcId, amountSol, autoLaunch, arrived, holdTimer }
    };
  }

  sendAiToIntent(npcId = 'intent-phantom', { amountSol = 0.1, autoLaunch = true } = {}) {
    const target = this.getIntentNpc(npcId);
    if (!target) return null;
    if (!this.aiCompanion) this._initAiCompanion();
    if (!this.aiCompanion) return null;
    target.state = 'play';
    target.stateTimer = Math.max(target.stateTimer || 0, 8.0);
    this.aiCompanion.mission = {
      npcId: target.spec.id,
      amountSol,
      autoLaunch: Boolean(autoLaunch),
      arrived: false,
      holdTimer: 0,
    };
    return target.spec;
  }

  _tickAiCompanion(dt, p) {
    const ai = this.aiCompanion;
    if (!ai || !ai.node) return;
    const t = this.elapsed;
    let poseSpeed = 0;
    let bounceY = 0;

    if (ai.greetingBounce > 0) ai.greetingBounce = Math.max(0, ai.greetingBounce - dt);

    const m = ai.mission;
    if (m) {
      const target = this.getIntentNpc(m.npcId);
      if (!target) {
        ai.mission = null;
      } else if (!m.arrived) {
        const dx = target.x - ai.x;
        const dz = target.z - ai.z;
        const dist = Math.hypot(dx, dz);
        if (dist <= 1.65) {
          m.arrived = true;
          m.holdTimer = 6.5;
          ai.greetingBounce = 0.65;
          target.greetingBounce = 0.65;
          ai.yaw = Math.atan2(-dx, -dz);
          target.yaw = Math.atan2(dx, dz);
          this.onBehaviorEvent({
            kind: 'ai_arrived_intent',
            npc: target.spec,
            amountSol: m.amountSol,
            autoLaunch: m.autoLaunch,
            position: [target.x, target.y, target.z],
          });
        } else {
          let ux = dx / dist;
          let uz = dz / dist;
          const step = Math.min(dist - 1.35, ai.speed * dt);
          if (step > 0) {
            ai.x += ux * step;
            ai.z += uz * step;
          }
          // Steer cleanly around central village fountain at (0, -2.2)
          const fdx = ai.x;
          const fdz = ai.z + 2.2;
          const fDist = Math.hypot(fdx, fdz);
          if (fDist > 0.001 && fDist < 1.7) {
            ai.x = (fdx / fDist) * 1.7;
            ai.z = -2.2 + (fdz / fDist) * 1.7;
          }
          const targetYaw = Math.atan2(-ux, -uz);
          const diff = targetYaw - ai.yaw;
          ai.yaw += Math.atan2(Math.sin(diff), Math.cos(diff)) * Math.min(1, dt * 10);
          poseSpeed = ai.speed;
          bounceY = Math.abs(Math.sin(t * 7.5)) * 0.14;
        }
      } else {
        // Hold beside target villager while bouncing happily
        const dx = target.x - ai.x;
        const dz = target.z - ai.z;
        const targetYaw = Math.atan2(-dx, -dz);
        const diff = targetYaw - ai.yaw;
        ai.yaw += Math.atan2(Math.sin(diff), Math.cos(diff)) * Math.min(1, dt * 8);
        bounceY = Math.abs(Math.sin(t * 5.6)) * 0.18;
        if (ai.greetingBounce > 0) bounceY += Math.sin((ai.greetingBounce / 0.65) * Math.PI) * 0.36;
        poseSpeed = 1.2;
        m.holdTimer -= dt;
        if (m.holdTimer <= 0) ai.mission = null;
      }
    } else if (p) {
      // Gently follow beside the player as they walk through the village
      const pYaw = this.player?.yaw || 0;
      const goalX = p.x - Math.cos(pYaw) * 1.75 + Math.sin(pYaw) * 1.1;
      const goalZ = p.z + Math.sin(pYaw) * 1.75 + Math.cos(pYaw) * 1.1;
      const dx = goalX - ai.x;
      const dz = goalZ - ai.z;
      const dist = Math.hypot(dx, dz);
      if (dist > 1.2) {
        const moveSpeed = Math.min(ai.speed, 2.2 + dist * 0.65);
        const step = Math.min(dist, moveSpeed * dt);
        ai.x += (dx / dist) * step;
        ai.z += (dz / dist) * step;
        const targetYaw = Math.atan2(-dx, -dz);
        const diff = targetYaw - ai.yaw;
        ai.yaw += Math.atan2(Math.sin(diff), Math.cos(diff)) * Math.min(1, dt * 8);
        poseSpeed = moveSpeed;
      } else {
        const diff = pYaw - ai.yaw;
        ai.yaw += Math.atan2(Math.sin(diff), Math.cos(diff)) * Math.min(1, dt * 5);
        bounceY = Math.abs(Math.sin(t * 3.4)) * 0.06;
      }
    }

    ai.y = terrainWalkHeight(ai.x, ai.z, this.terrainStamps);
    ai.node.position.set(ai.x, ai.y + bounceY, ai.z);
    ai.node.rotation.y = ai.yaw;
    if (ai.poseFn) ai.poseFn(dt, poseSpeed, 0);
    if (ai.ring) {
      ai.ring.position.y = 0.04 - bounceY;
      const s = ai.mission ? 1.4 + Math.sin(t * 8) * 0.14 : 1.18;
      ai.ring.scale.set(s, s, 1);
    }
    if (ai.orb) {
      ai.orb.rotation.y = t * (ai.mission ? 4.5 : 2.0);
      ai.orb.position.y = 2.08 + Math.sin(t * 4.2) * 0.14;
    }
  }

  markIntentVisited(npcId) {
    const npc = this.getIntentNpc(npcId);
    if (!npc) return this.getStoryProgress();
    this.visitedIntents.add(npcId);
    if (npc.ring) {
      const goldMat = this._getMat({ color: '#fbbf24', emissive: '#fbbf24', emissiveIntensity: 1.25, opacity: 0.78, roughness: 0.2 });
      if (goldMat && this.THREE?.DoubleSide !== undefined) goldMat.side = this.THREE.DoubleSide;
      npc.ring.material = goldMat;
    }
    // Advance story waypoint to the next unvisited chapter in the village story link
    const storyNpcs = this.intentNpcs.filter((n) => Number.isFinite(n.spec.storyStep));
    const preferred = npc.spec.nextNpcId ? this.getIntentNpc(npc.spec.nextNpcId) : null;
    if (preferred && !this.visitedIntents.has(preferred.spec.id)) {
      this.storyTargetNpcId = preferred.spec.id;
    } else {
      const nextUnvisited = storyNpcs
        .sort((a, b) => a.spec.storyStep - b.spec.storyStep)
        .find((n) => !this.visitedIntents.has(n.spec.id));
      this.storyTargetNpcId = nextUnvisited ? nextUnvisited.spec.id : (preferred?.spec.id || null);
    }
    return this.getStoryProgress();
  }

  getStoryProgress() {
    const storyNpcs = this.intentNpcs.filter((n) => Number.isFinite(n.spec.storyStep));
    const completed = storyNpcs.filter((n) => this.visitedIntents.has(n.spec.id)).length;
    const current = this.storyTargetNpcId ? this.getIntentNpc(this.storyTargetNpcId) : null;
    return {
      completed,
      total: storyNpcs.length || 16,
      currentNpc: current ? current.spec : null,
      visited: [...this.visitedIntents],
    };
  }

  openIntentNpcDialog(npcId) {
    const npc = this.intentNpcs.find((n) => n.spec.id === npcId);
    if (!npc) return false;
    npc.greetingBounce = 0.55;
    if (this.player?.position) {
      const dx = this.player.position.x - npc.x;
      const dz = this.player.position.z - npc.z;
      npc.yaw = Math.atan2(-dx, -dz);
    }
    this.onBehaviorEvent({
      kind: 'intent_dialog',
      npc: npc.spec,
      position: [npc.x, npc.y, npc.z],
    });
    return true;
  }

  getIntentNpc(npcId) {
    return this.intentNpcs.find((n) => n.spec.id === npcId) || null;
  }

  _makeHoloCardSprite(title, subtitle, colorHex) {
    const THREE = this.THREE;
    if (typeof document === 'undefined' || !THREE.CanvasTexture || !THREE.Sprite || !THREE.SpriteMaterial) return null;
    try {
      const c = document.createElement('canvas');
      c.width = 512;
      c.height = 192;
      const ctx = c.getContext('2d');
      if (!ctx) return null;
      ctx.fillStyle = 'rgba(10, 14, 24, 0.88)';
      ctx.strokeStyle = colorHex;
      ctx.lineWidth = 6;
      ctx.beginPath();
      ctx.roundRect?.(10, 10, 492, 172, 24);
      if (!ctx.roundRect) ctx.rect(10, 10, 492, 172);
      ctx.fill();
      ctx.stroke();

      ctx.font = '800 30px system-ui, sans-serif';
      ctx.fillStyle = colorHex;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(String(title || 'Intent').slice(0, 28), 256, 62);

      const sub = String(subtitle || '').trim();
      if (sub) {
        ctx.font = '600 22px system-ui, sans-serif';
        ctx.fillStyle = '#f1f5f9';
        const line1 = sub.slice(0, 38);
        const line2 = sub.length > 38 ? sub.slice(38, 76) + (sub.length > 76 ? '…' : '') : '';
        ctx.fillText(line1, 256, line2 ? 112 : 124);
        if (line2) ctx.fillText(line2, 256, 146);
      }

      const tex = new THREE.CanvasTexture(c);
      const mat = new THREE.SpriteMaterial({ map: tex, transparent: true, depthTest: false });
      const sp = new THREE.Sprite(mat);
      sp.scale.set(3.4, 1.28, 1);
      return { sprite: sp, tex, mat };
    } catch {
      return null;
    }
  }

  // Spawn a real 3D object right in front of the player when a round-trip/inbound Web App Intent returns!
  spawnIntentProp({ kind = 'beacon', title = 'Returned Intent', subtitle = '', imageUrl = null, color = '#38bdf8' } = {}) {
    if (!this.THREE || !this.scene) return null;
    const THREE = this.THREE;
    if (!this.intentPropGroup) {
      this.intentPropGroup = new THREE.Group();
      this.intentPropGroup.name = 'web-intent-props';
      this.scene.add(this.intentPropGroup);
    }

    // Cap spawned props cleanly so repeated intent tests never bloat GPU memory
    while (this.intentProps.length >= 24) {
      const oldest = this.intentProps.shift();
      if (oldest?.node) this.intentPropGroup.remove(oldest.node);
      if (oldest?.cleanup) {
        try { oldest.cleanup(); } catch {}
      }
    }

    const col = cleanHex(color, '#38bdf8');
    const seq = this._intentPropSeq++;
    const p = this.player?.position || { x: 0, y: 0, z: 7 };
    const yaw = this.player?.yaw || 0;
    const fwdX = -Math.sin(yaw);
    const fwdZ = -Math.cos(yaw);
    const rightX = Math.cos(yaw);
    const rightZ = -Math.sin(yaw);
    const spreadSlots = [0, -1.7, 1.7, -3.2, 3.2];
    const sideOff = spreadSlots[seq % spreadSlots.length];
    const distAhead = 3.2 + Math.floor((seq % 10) / 5) * 1.4;
    const wx = clamp(p.x + fwdX * distAhead + rightX * sideOff, -19000, 19000, 0);
    const wz = clamp(p.z + fwdZ * distAhead + rightZ * sideOff, -19000, 19000, 0);
    const wy = terrainWalkHeight(wx, wz, this.terrainStamps);

    const group = new THREE.Group();
    group.name = `intent-prop:${kind}:${seq}`;
    group.position.set(wx, wy, wz);
    group.rotation.y = yaw;

    const disposables = [];
    const blobUrls = [];
    let animPart = null;
    let poseFn = null;

    if (kind === 'photo' && imageUrl) {
      // 3D Photo Frame displaying the real captured camera image or picked photo
      const stand = new THREE.Mesh(
        this._getGeo('cylinder'),
        this._getMat({ color: '#1e293b', roughness: 0.45, metalness: 0.4 }),
      );
      stand.scale.set(0.14, 1.0, 0.14);
      stand.position.y = 0.5;
      group.add(stand);

      const frame = new THREE.Mesh(
        this._getGeo('box'),
        this._getMat({ color: '#0f172a', emissive: col, emissiveIntensity: 0.4, roughness: 0.3, metalness: 0.5 }),
      );
      frame.scale.set(2.35, 1.75, 0.12);
      frame.position.y = 1.85;
      group.add(frame);

      const photoMat = new THREE.MeshBasicMaterial
        ? new THREE.MeshBasicMaterial({ color: 0xffffff, side: THREE.DoubleSide })
        : this._getMat({ color: '#ffffff' });
      disposables.push(photoMat);
      if (THREE.TextureLoader) {
        try {
          const tex = new THREE.TextureLoader().load(imageUrl);
          if (THREE.SRGBColorSpace && 'colorSpace' in tex) tex.colorSpace = THREE.SRGBColorSpace;
          photoMat.map = tex;
          photoMat.needsUpdate = true;
          disposables.push(tex);
        } catch {}
      }
      if (String(imageUrl).startsWith('blob:')) blobUrls.push(imageUrl);
      const canvasPlane = new THREE.Mesh(this._getGeo('plane'), photoMat);
      canvasPlane.scale.set(2.15, 1.55, 1);
      canvasPlane.position.set(0, 1.85, 0.075);
      group.add(canvasPlane);

      const backPlane = new THREE.Mesh(this._getGeo('plane'), photoMat);
      backPlane.scale.set(2.15, 1.55, 1);
      backPlane.rotation.y = Math.PI;
      backPlane.position.set(0, 1.85, -0.075);
      group.add(backPlane);

      const badge = this._makeNameSprite(String(title || 'Photo').slice(0, 20), col);
      if (badge) {
        badge.position.y = 3.1;
        group.add(badge);
      }
      animPart = frame;
    } else if (kind === 'friend') {
      // Spawn a friendly bouncing 3D avatar wearing the picked Contact's name!
      const rig = createRig(THREE, col, this.rigAssets);
      rig.group.rotation.y = Math.PI; // face the player
      group.add(rig.group);
      poseFn = rig.pose;
      const badge = this._makeNameSprite(String(title || 'Friend').slice(0, 20), col);
      if (badge) {
        badge.position.y = 2.4;
        group.add(badge);
      }
    } else if (kind === 'file') {
      // Glowing rotating 3D Data Holocube for opened files
      const cube = new THREE.Mesh(
        this._getGeo('box'),
        this._getMat({ color: col, emissive: col, emissiveIntensity: 0.9, opacity: 0.72, roughness: 0.2, metalness: 0.4 }),
      );
      cube.scale.set(0.82, 0.82, 0.82);
      cube.position.y = 1.25;
      group.add(cube);
      animPart = cube;

      const card = this._makeHoloCardSprite(title, subtitle, col);
      if (card) {
        card.sprite.position.y = 2.6;
        group.add(card.sprite);
        disposables.push(card.tex, card.mat);
      }
    } else if (kind === 'sign') {
      // Floating 3D Holo Signboard for Clipboard text or Share Target payload
      const post = new THREE.Mesh(
        this._getGeo('cylinder'),
        this._getMat({ color: col, emissive: col, emissiveIntensity: 0.8, opacity: 0.5, roughness: 0.25 }),
      );
      post.scale.set(0.1, 1.35, 0.1);
      post.position.y = 0.68;
      group.add(post);

      const card = this._makeHoloCardSprite(title, subtitle, col);
      if (card) {
        card.sprite.position.y = 2.05;
        group.add(card.sprite);
        disposables.push(card.tex, card.mat);
        animPart = card.sprite;
      }
    } else {
      // Glowing 3D Energy Beacon for GPS Lock, Passkey, NFC, Bluetooth, USB, Serial
      const beam = new THREE.Mesh(
        this._getGeo('cylinder'),
        this._getMat({ color: col, emissive: col, emissiveIntensity: 1.2, opacity: 0.26, roughness: 0.2 }),
      );
      beam.scale.set(0.28, 3.2, 0.28);
      beam.position.y = 1.6;
      group.add(beam);

      const crystal = new THREE.Mesh(
        this._getGeo('octahedron'),
        this._getMat({ color: col, emissive: col, emissiveIntensity: 1.4, roughness: 0.18, metalness: 0.4 }),
      );
      crystal.scale.set(0.55, 0.72, 0.55);
      crystal.position.y = 1.45;
      group.add(crystal);
      animPart = crystal;

      const card = this._makeHoloCardSprite(title, subtitle, col);
      if (card) {
        card.sprite.position.y = 2.7;
        group.add(card.sprite);
        disposables.push(card.tex, card.mat);
      }
    }

    // Crisp ground halo under every spawned prop
    const ringMat = this._getMat({ color: col, emissive: col, emissiveIntensity: 0.9, opacity: 0.55, roughness: 0.25 });
    if (ringMat && THREE.DoubleSide !== undefined) ringMat.side = THREE.DoubleSide;
    const halo = new THREE.Mesh(this._getGeo('ring'), ringMat);
    halo.rotation.x = -Math.PI / 2;
    halo.scale.set(1.15, 1.15, 1);
    halo.position.y = 0.04;
    group.add(halo);

    group.scale.set(0.05, 0.05, 0.05);
    this.intentPropGroup.add(group);

    const prop = {
      id: `prop-${seq}`,
      kind,
      title,
      color: col,
      x: wx,
      y: wy,
      z: wz,
      node: group,
      animPart,
      poseFn,
      age: 0,
      phase: seq * 1.3,
      cleanup: () => {
        for (const d of disposables) { try { d.dispose?.(); } catch {} }
        for (const u of blobUrls) { try { URL.revokeObjectURL(u); } catch {} }
      },
    };
    this.intentProps.push(prop);
    return prop;
  }

  _tickIntentProps(dt) {
    const t = this.elapsed;
    for (const pr of this.intentProps) {
      pr.age += dt;
      // Snappy spring pop-in on spawn
      if (pr.age < 0.45) {
        const k = Math.min(1, pr.age / 0.35);
        const s = 1 - Math.pow(1 - k, 3) * Math.cos(k * Math.PI * 1.5);
        const clampedS = Math.max(0.05, Math.min(1.08, s));
        pr.node.scale.set(clampedS, clampedS, clampedS);
      } else {
        pr.node.scale.set(1, 1, 1);
      }
      if (pr.poseFn) {
        const bounce = Math.abs(Math.sin(t * 5.0 + pr.phase)) * 0.22;
        pr.node.position.y = pr.y + bounce;
        pr.poseFn(dt, 1.5, 0, false);
      } else if (pr.animPart && (pr.kind === 'file' || pr.kind === 'beacon')) {
        pr.animPart.rotation.y += dt * 1.4;
        pr.animPart.position.y = (pr.kind === 'file' ? 1.25 : 1.45) + Math.sin(t * 2.6 + pr.phase) * 0.14;
      }
    }
  }

  _tickIntentNpcs(dt, p, nearest, nearestDist) {
    const t = this.elapsed;
    const list = this.intentNpcs;
    const count = list.length;

    for (let i = 0; i < count; i++) {
      const npc = list[i];
      const style = npc.spec.playStyle || 'hop';
      const dPlayer = p ? Math.hypot(p.x - npc.x, p.z - npc.z) : Infinity;
      const nearPlayer = dPlayer < 4.4;

      if (npc.greetingBounce > 0) {
        npc.greetingBounce = Math.max(0, npc.greetingBounce - dt);
      }

      let bounceY = 0;
      let headPitch = 0;
      let poseSpeed = 0;

      if (nearPlayer && p) {
        // Stop roaming, face the player, and do a friendly welcoming bounce!
        const targetYaw = Math.atan2(-(p.x - npc.x), -(p.z - npc.z));
        const diff = targetYaw - npc.yaw;
        npc.yaw += Math.atan2(Math.sin(diff), Math.cos(diff)) * Math.min(1, dt * 8);
        npc.curSpeed = 0;
        bounceY = Math.abs(Math.sin(t * 5.2 + npc.playPhase)) * 0.14;
        if (npc.greetingBounce > 0) bounceY += Math.sin((npc.greetingBounce / 0.55) * Math.PI) * 0.34;
        headPitch = -0.08 + Math.sin(t * 3.4 + npc.playPhase) * 0.08;
        poseSpeed = 0.65;
      } else {
        npc.stateTimer -= dt;
        if (npc.state === 'play') {
          npc.curSpeed = 0;
          if (style === 'hop') {
            bounceY = Math.abs(Math.sin(t * 6.4 + npc.playPhase)) * 0.42;
            poseSpeed = 1.9;
          } else if (style === 'twirl') {
            npc.yaw += dt * 3.8;
            bounceY = Math.abs(Math.sin(t * 4.5 + npc.playPhase)) * 0.2;
            poseSpeed = 1.5;
          } else if (style === 'groove') {
            npc.yaw += Math.sin(t * 4.2 + npc.playPhase) * dt * 1.4;
            bounceY = Math.abs(Math.sin(t * 5.8 + npc.playPhase)) * 0.18;
            poseSpeed = 2.1;
          } else if (style === 'chase') {
            // Playfully circle around their own orbiting glowing toy orb
            const orbitAng = t * 2.6 + npc.playPhase;
            const ox = npc.x + Math.cos(orbitAng) * 0.9;
            const oz = npc.z + Math.sin(orbitAng) * 0.9;
            const targetYaw = Math.atan2(-(ox - npc.x), -(oz - npc.z));
            const diff = targetYaw - npc.yaw;
            npc.yaw += Math.atan2(Math.sin(diff), Math.cos(diff)) * Math.min(1, dt * 6);
            bounceY = Math.abs(Math.sin(t * 6.0 + npc.playPhase)) * 0.24;
            poseSpeed = 2.5;
          } else {
            // wave / dash playful pause
            headPitch = Math.sin(t * 4.8 + npc.playPhase) * 0.2;
            bounceY = Math.abs(Math.sin(t * 4.4 + npc.playPhase)) * 0.16;
            poseSpeed = 1.1;
          }

          if (npc.stateTimer <= 0) {
            npc.state = 'roam';
            npc.stateTimer = 3.2 + Math.random() * 4.2;
            const ang = Math.random() * Math.PI * 2;
            const rad = 1.4 + Math.random() * Math.max(1.2, npc.wanderRadius - 1.4);
            npc.wanderTarget = [npc.homeX + Math.cos(ang) * rad, npc.homeZ + Math.sin(ang) * rad];
          }
        } else {
          // Roaming playfully across their home patch
          const [tx, tz] = npc.wanderTarget;
          let dx = tx - npc.x;
          let dz = tz - npc.z;
          const dist = Math.hypot(dx, dz);

          if (dist < 0.75 || npc.stateTimer <= 0) {
            npc.state = 'play';
            npc.stateTimer = 1.7 + Math.random() * 2.2;
            npc.curSpeed = 0;
          } else {
            // Soft separation from nearby Intent NPCs so they never stack
            let sepX = 0;
            let sepZ = 0;
            for (let j = 0; j < count; j++) {
              if (i === j) continue;
              const o = list[j];
              const sdx = npc.x - o.x;
              const sdz = npc.z - o.z;
              const sd = Math.hypot(sdx, sdz);
              if (sd > 0.01 && sd < 2.2) {
                const push = (2.2 - sd) / 2.2;
                sepX += (sdx / sd) * push * 1.4;
                sepZ += (sdz / sd) * push * 1.4;
              }
            }
            dx = dx / dist + sepX;
            dz = dz / dist + sepZ;
            const mLen = Math.hypot(dx, dz) || 1;
            dx /= mLen;
            dz /= mLen;

            const speedMul = style === 'dash' ? 1.25 : style === 'hop' ? 1.05 : 1.0;
            const stepSpeed = npc.speed * speedMul;
            const step = Math.min(dist, stepSpeed * dt);
            npc.x += dx * step;
            npc.z += dz * step;
            // Keep villagers outside the central village fountain at (0, -2.2)
            const fdx = npc.x;
            const fdz = npc.z + 2.2;
            const fDist = Math.hypot(fdx, fdz);
            if (fDist > 0.001 && fDist < 1.65) {
              npc.x = (fdx / fDist) * 1.65;
              npc.z = -2.2 + (fdz / fDist) * 1.65;
            }
            const targetYaw = Math.atan2(-dx, -dz);
            const diff = targetYaw - npc.yaw;
            npc.yaw += Math.atan2(Math.sin(diff), Math.cos(diff)) * Math.min(1, dt * 7);
            npc.curSpeed = stepSpeed;
            poseSpeed = stepSpeed;

            if (style === 'hop') {
              bounceY = Math.abs(Math.sin(t * 6.2 + npc.playPhase)) * 0.28;
            } else if (style === 'groove') {
              bounceY = Math.abs(Math.sin(t * 5.2 + npc.playPhase)) * 0.1;
            }
          }
        }
      }

      npc.y = terrainWalkHeight(npc.x, npc.z, this.terrainStamps);
      npc.node.position.set(npc.x, npc.y + bounceY, npc.z);
      npc.node.rotation.y = npc.yaw;
      if (npc.poseFn) npc.poseFn(dt, poseSpeed, headPitch, false);
      if (npc.badge) npc.badge.visible = dPlayer < 26 || npc.spec.id === this.storyTargetNpcId;

      if (this.storyBeacon && npc.spec.id === this.storyTargetNpcId) {
        this.storyBeacon.visible = true;
        this.storyBeacon.position.set(npc.x, npc.y + 3.25 + Math.sin(t * 3.8) * 0.24, npc.z);
        this.storyBeacon.rotation.y = t * 2.2;
      }

      // Keep ground halo grounded while NPC hops & orbit the floating toy orb
      if (npc.ring) {
        npc.ring.position.y = 0.035 - bounceY;
        const pulse = nearPlayer ? 1.38 + Math.sin(t * 6) * 0.1 : 1.22;
        npc.ring.scale.set(pulse, pulse, 1);
      }
      if (npc.orb) {
        const orbAng = t * (nearPlayer ? 3.8 : 2.1) + npc.playPhase;
        const orbRad = style === 'chase' ? 0.92 : 0.66;
        npc.orb.position.set(
          Math.cos(orbAng) * orbRad,
          1.62 + Math.sin(t * 3.6 + npc.playPhase) * 0.22 - bounceY * 0.35,
          Math.sin(orbAng) * orbRad,
        );
        npc.orb.rotation.y = t * 2.4 + npc.playPhase;
        npc.orb.rotation.x = t * 1.5;
      }

      if (!this.activeVehicle && p && dPlayer <= 4.4 && dPlayer < nearestDist) {
        nearestDist = dPlayer;
        nearest = {
          kind: 'intent_npc',
          npc,
          buildId: 'intent-plaza',
          behaviorId: npc.spec.id,
          icon: npc.spec.icon || 'sparkle',
          color: npc.spec.color,
          title: npc.spec.name,
          label: `Talk to ${npc.spec.name} · ${npc.spec.shortLabel}`,
        };
      }
    }

    return { nearest, nearestDist };
  }

  triggerBehavior(buildId, behaviorId = null) {
    for (const entry of this.rendered.values()) {
      if (!entry.full || entry.build?.id !== buildId) continue;
      for (const rt of entry.behaviorRuntimes || []) {
        if (behaviorId && rt.spec.id !== behaviorId) continue;
        return this._executeBehavior(entry, rt, this.elapsed + 100);
      }
    }
    return false;
  }

  _tickBehaviors(dt) {
    const p = this.player?.position;
    let nearest = null;
    let nearestDist = Infinity;

    for (const entry of this.rendered.values()) {
      if (!entry.full) continue;

      // Smooth script-controlled group tweens
      if (entry.groupTweens?.size) {
        for (const [gid, tw] of entry.groupTweens.entries()) {
          const gEntry = entry.groupNodes?.get(gid);
          if (!gEntry || Math.abs(tw.progress - tw.targetProgress) <= 0.0005) continue;
          const dur = Math.max(0.1, tw.spec.duration ?? 0.6);
          const step = dt / dur;
          tw.progress = tw.progress < tw.targetProgress
            ? Math.min(tw.targetProgress, tw.progress + step)
            : Math.max(tw.targetProgress, tw.progress - step);
          const e = tw.progress * tw.progress * (3 - 2 * tw.progress);
          const bp = gEntry.basePos, br = gEntry.baseRot, bs = gEntry.baseScale;
          if (Array.isArray(tw.spec.pos)) gEntry.node.position.set(bp[0] + tw.spec.pos[0] * e, bp[1] + tw.spec.pos[1] * e, bp[2] + tw.spec.pos[2] * e);
          if (Array.isArray(tw.spec.rot)) gEntry.node.rotation.set(br[0] + tw.spec.rot[0] * e, br[1] + tw.spec.rot[1] * e, br[2] + tw.spec.rot[2] * e);
          if (Array.isArray(tw.spec.scale)) gEntry.node.scale.set(lerpNum(bs[0], tw.spec.scale[0], e), lerpNum(bs[1], tw.spec.scale[1], e), lerpNum(bs[2], tw.spec.scale[2], e));
          this._solidsDirty = true;
        }
      }

      // Autonomous NPCs & Traffic steering
      for (const nrt of entry.npcRuntimes || []) {
        let paused = false;
        if (nrt.stopForPlayers && p) {
          const dPlayer = Math.hypot(p.x - nrt.x, p.z - nrt.z);
          if (dPlayer < 3.6) {
            paused = true;
            if (nrt.behaviorId) {
              const targetYaw = Math.atan2(-(p.x - nrt.x), -(p.z - nrt.z));
              const diff = targetYaw - nrt.yaw;
              nrt.yaw += Math.atan2(Math.sin(diff), Math.cos(diff)) * Math.min(1, dt * 6);
            }
          }
        }
        if (!paused && nrt.mode !== 'idle') {
          if (nrt.pauseTimer > 0) {
            nrt.pauseTimer = Math.max(0, nrt.pauseTimer - dt);
            nrt.curSpeed = 0;
          } else {
            let tx = nrt.homeX;
            let tz = nrt.homeZ;
            if ((nrt.mode === 'loop' || nrt.mode === 'patrol') && nrt.waypoints?.length >= 2) {
              [tx, tz] = nrt.waypoints[nrt.wpIndex];
              if (Math.hypot(tx - nrt.x, tz - nrt.z) < 0.85) {
                if (nrt.mode === 'loop') {
                  nrt.wpIndex = (nrt.wpIndex + 1) % nrt.waypoints.length;
                } else {
                  nrt.wpIndex += nrt.wpDir;
                  if (nrt.wpIndex >= nrt.waypoints.length || nrt.wpIndex < 0) {
                    nrt.wpDir = -nrt.wpDir;
                    nrt.wpIndex = Math.max(0, Math.min(nrt.waypoints.length - 1, nrt.wpIndex + nrt.wpDir * 2));
                  }
                }
                [tx, tz] = nrt.waypoints[nrt.wpIndex];
              }
            } else if (nrt.mode === 'wander') {
              [tx, tz] = nrt.wanderTarget;
              if (Math.hypot(tx - nrt.x, tz - nrt.z) < 0.9) {
                const ang = Math.random() * Math.PI * 2;
                const rad = 1.5 + Math.random() * (nrt.wanderRadius - 1.5);
                nrt.wanderTarget = [nrt.homeX + Math.cos(ang) * rad, nrt.homeZ + Math.sin(ang) * rad];
                nrt.pauseTimer = 1.0 + Math.random() * 1.6;
              }
            }
            const dx = tx - nrt.x;
            const dz = tz - nrt.z;
            const dist = Math.hypot(dx, dz);
            if (dist > 0.1) {
              const step = Math.min(dist, nrt.speed * dt);
              nrt.x += (dx / dist) * step;
              nrt.z += (dz / dist) * step;
              const targetYaw = Math.atan2(-dx, -dz);
              const diff = targetYaw - nrt.yaw;
              nrt.yaw += Math.atan2(Math.sin(diff), Math.cos(diff)) * Math.min(1, dt * 7);
              nrt.curSpeed = nrt.speed;
            }
          }
        } else {
          nrt.curSpeed = 0;
        }
        nrt.y = nrt.kind === 'boat' ? WATER_LEVEL + 0.16 : terrainWalkHeight(nrt.x, nrt.z, this.terrainStamps);
        nrt.node.position.set(nrt.x - nrt.originX, nrt.y, nrt.z - nrt.originZ);
        nrt.node.rotation.y = nrt.yaw;
        if (nrt.poseFn) nrt.poseFn(dt, nrt.curSpeed, 0, false);
        for (const w of nrt.wheels || []) w.rotation.x -= nrt.curSpeed * dt * 2.2;

        if (!this.activeVehicle && p && nrt.behaviorId) {
          const d = Math.hypot(p.x - nrt.x, p.z - nrt.z);
          if (d <= 4.2 && d < nearestDist) {
            nearestDist = d;
            nearest = {
              kind: 'npc',
              entry,
              buildId: nrt.build.id,
              behaviorId: nrt.behaviorId,
              title: nrt.name,
              label: `Talk to ${nrt.name}`,
            };
          }
        }
      }

      // Nearby drivable vehicles interact prompt
      if (!this.activeVehicle && p) {
        for (const vrt of entry.vehicleRuntimes || []) {
          const d = Math.hypot(p.x - vrt.x, p.z - vrt.z);
          if (d <= 4.2 && d < nearestDist) {
            nearestDist = d;
            nearest = {
              kind: 'vehicle',
              entry,
              buildId: vrt.build.id,
              vehicleId: vrt.id,
              title: vrt.build.title,
              label: vrt.label,
            };
          }
        }
      }

      // Sandboxed scripts (timer, proximity, interact)
      for (const srt of entry.scriptRuntimes || []) {
        if (srt.spec.on === 'timer') {
          srt.timerAcc += dt;
          if (srt.timerAcc >= srt.interval) {
            srt.timerAcc = 0;
            this._executeScript(entry, srt, this.elapsed);
          }
        }
        if (!p || this.activeVehicle) continue;
        const d = Math.hypot(p.x - srt.worldPos[0], p.z - srt.worldPos[2]);
        if (d <= srt.radius) {
          if (srt.spec.on === 'proximity') {
            this._executeScript(entry, srt, this.elapsed);
          } else if (srt.spec.on === 'interact' && d < nearestDist) {
            nearestDist = d;
            nearest = {
              kind: 'script',
              entry,
              srt,
              buildId: srt.build.id,
              behaviorId: srt.spec.id,
              title: srt.build.title,
              label: srt.spec.label || `Run ${srt.spec.id}`,
            };
          }
        }
      }

      for (const rt of entry.behaviorRuntimes || []) {
        // Collectible respawn
        if (rt.collected && this.elapsed >= rt.respawnAt) {
          rt.collected = false;
          const targetObj = rt.targetEntry?.node || entry.group;
          if (targetObj) targetObj.visible = true;
          this._solidsDirty = true;
        }

        // Smooth transform easing for door / toggle_transform
        const act = rt.spec.action;
        if ((act.kind === 'door' || act.kind === 'toggle_transform') && rt.targetEntry) {
          if (Math.abs(rt.progress - rt.targetProgress) > 0.0005) {
            const dur = Math.max(0.1, act.duration ?? 0.65);
            const step = dt / dur;
            if (rt.progress < rt.targetProgress) rt.progress = Math.min(rt.targetProgress, rt.progress + step);
            else rt.progress = Math.max(rt.targetProgress, rt.progress - step);
            const e = rt.progress * rt.progress * (3 - 2 * rt.progress);
            const gNode = rt.targetEntry.node;
            const bp = rt.targetEntry.basePos;
            const br = rt.targetEntry.baseRot;
            const bs = rt.targetEntry.baseScale;
            if (Array.isArray(act.pos)) {
              gNode.position.set(bp[0] + act.pos[0] * e, bp[1] + act.pos[1] * e, bp[2] + act.pos[2] * e);
            }
            if (Array.isArray(act.rot)) {
              gNode.rotation.set(br[0] + act.rot[0] * e, br[1] + act.rot[1] * e, br[2] + act.rot[2] * e);
            }
            if (Array.isArray(act.scale)) {
              gNode.scale.set(
                lerpNum(bs[0], act.scale[0], e),
                lerpNum(bs[1], act.scale[1], e),
                lerpNum(bs[2], act.scale[2], e),
              );
            }
            const passable = rt.progress >= 0.25;
            if (passable !== rt.wasSolidPassable) {
              rt.wasSolidPassable = passable;
              gNode.traverse((n) => {
                if (n.isMesh && n.userData) {
                  if (n.userData._origSolid === undefined) n.userData._origSolid = Boolean(n.userData.solid);
                  n.userData.solid = passable ? false : n.userData._origSolid;
                }
              });
              this._solidsDirty = true;
            }
          }
        }

        // Timer trigger
        if (rt.spec.trigger === 'timer') {
          rt.timerAcc += dt;
          if (rt.timerAcc >= rt.interval) {
            rt.timerAcc = 0;
            this._executeBehavior(entry, rt, this.elapsed);
          }
        }

        if (!p || rt.collected) continue;
        const dist = Math.hypot(p.x - rt.worldPos[0], p.z - rt.worldPos[2]);
        if (dist <= rt.radius) {
          if (rt.spec.trigger === 'proximity') {
            this._executeBehavior(entry, rt, this.elapsed);
          } else if (rt.spec.trigger === 'interact' && dist < nearestDist) {
            nearestDist = dist;
            nearest = {
              entry,
              rt,
              buildId: rt.build.id,
              behaviorId: rt.spec.id,
              title: rt.build.title,
              label: rt.spec.label || (act.kind === 'door' ? (rt.open ? 'Close Door' : 'Open Door') : act.kind === 'dialog' ? `Talk to ${act.speaker || rt.build.title}` : act.kind === 'teleport' ? 'Teleport' : `Use ${rt.build.title}`),
            };
          }
        }
      }
    }

    if (this.intentNpcs.length > 0) {
      const res = this._tickIntentNpcs(dt, p, nearest, nearestDist);
      nearest = res.nearest;
      nearestDist = res.nearestDist;
    }
    if (this.aiCompanion) {
      this._tickAiCompanion(dt, p);
    }
    if (this.intentProps.length > 0) {
      this._tickIntentProps(dt);
    }

    if (this._solidsDirty) this._refreshSolids();

    const fallbackNear = !nearest && !this.activeVehicle ? this.getNearestIntentNpc() : null;
    const nextKey = this.activeVehicle
      ? `vehicle:exit:${this.activeVehicle.rt.id}`
      : nearest
        ? `hot:${nearest.kind || 'beh'}:${nearest.buildId}:${nearest.behaviorId || nearest.vehicleId}:${nearest.label}`
        : fallbackNear?.npc
          ? `idle:${fallbackNear.npc.spec.id}`
          : '';
    this.activeInteract = nearest;
    if (nextKey !== this._lastInteractKey) {
      this._lastInteractKey = nextKey;
      if (this.activeVehicle) {
        this.onInteractPrompt({ buildId: this.activeVehicle.rt.build.id, icon: 'car', color: '#ef4444', label: `Exit ${this.activeVehicle.rt.label}`, inRange: true });
      } else if (nearest) {
        this.onInteractPrompt({
          buildId: nearest.buildId,
          behaviorId: nearest.behaviorId || nearest.vehicleId,
          icon: nearest.icon || (nearest.kind === 'vehicle' ? 'car' : 'bolt'),
          color: nearest.color || '#ef4444',
          label: nearest.label,
          title: nearest.title,
          inRange: true,
        });
      } else if (fallbackNear?.npc) {
        const sp = fallbackNear.npc.spec;
        this.onInteractPrompt({
          buildId: sp.id,
          icon: sp.icon || 'bolt',
          color: sp.color || '#ef4444',
          label: sp.name || 'Run intent',
          inRange: false,
        });
      } else {
        this.onInteractPrompt(null);
      }
    }
  }

  // ---------- Living AI Builder Drone Avatars ----------

  _makeIconSprite(iconKey, colorHex) {
    const THREE = this.THREE;
    if (typeof document === 'undefined' || !THREE.CanvasTexture || !THREE.Sprite || !THREE.SpriteMaterial) return null;
    try {
      const c = document.createElement('canvas');
      c.width = 128;
      c.height = 128;
      const ctx = c.getContext('2d');
      if (!ctx) return null;
      // Soft glowing circular dark glass medallion
      ctx.save();
      ctx.beginPath();
      ctx.arc(64, 64, 54, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(10, 14, 24, 0.86)';
      ctx.fill();
      ctx.lineWidth = 6;
      ctx.strokeStyle = colorHex || '#38bdf8';
      ctx.shadowColor = colorHex || '#38bdf8';
      ctx.shadowBlur = 12;
      ctx.stroke();
      ctx.restore();

      const d = ICON_PATHS[iconKey] || ICON_PATHS.sparkle;
      if (typeof Path2D !== 'undefined') {
        ctx.save();
        ctx.translate(28, 28);
        ctx.scale(3, 3);
        ctx.strokeStyle = '#ffffff';
        ctx.lineWidth = 2.15;
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        const path = new Path2D(d);
        if (iconKey === 'sparkle' || iconKey === 'bolt' || iconKey === 'crown') {
          ctx.fillStyle = colorHex || '#ffffff';
          ctx.fill(path);
        }
        ctx.stroke(path);
        ctx.restore();
      } else {
        ctx.beginPath();
        ctx.arc(64, 64, 18, 0, Math.PI * 2);
        ctx.fillStyle = '#ffffff';
        ctx.fill();
      }

      const tex = new THREE.CanvasTexture(c);
      if (THREE.SRGBColorSpace && 'colorSpace' in tex) tex.colorSpace = THREE.SRGBColorSpace;
      const mat = new THREE.SpriteMaterial({ map: tex, transparent: true, depthTest: false });
      const sp = new THREE.Sprite(mat);
      sp.scale.set(0.96, 0.96, 1);
      sp.position.y = 2.4;
      return sp;
    } catch {
      return null;
    }
  }

  _makeNameSprite(label, colorHex) {
    const THREE = this.THREE;
    if (typeof document === 'undefined' || !THREE.CanvasTexture || !THREE.Sprite || !THREE.SpriteMaterial) return null;
    try {
      const c = document.createElement('canvas');
      c.width = 256;
      c.height = 64;
      const ctx = c.getContext('2d');
      if (!ctx) return null;
      ctx.fillStyle = 'rgba(10, 12, 20, 0.78)';
      ctx.strokeStyle = colorHex;
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.roundRect?.(8, 10, 240, 44, 22);
      if (!ctx.roundRect) ctx.rect(8, 10, 240, 44);
      ctx.fill();
      ctx.stroke();
      ctx.font = '700 22px system-ui, sans-serif';
      ctx.fillStyle = '#f8fafc';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(label.slice(0, 20), 128, 33);
      const tex = new THREE.CanvasTexture(c);
      const mat = new THREE.SpriteMaterial({ map: tex, transparent: true, depthTest: false });
      const sp = new THREE.Sprite(mat);
      sp.scale.set(3.2, 0.8, 1);
      sp.position.y = 1.35;
      return sp;
    } catch {
      return null;
    }
  }

  setAgentAvatar(id, { name = 'AI', role = '', color = null, target = null, state = 'idle' } = {}) {
    if (!this.THREE || !this.scene || !id) return;
    const THREE = this.THREE;
    const key = String(id).slice(0, 48);
    const cleanName = String(name || 'AI').slice(0, 24);
    const col = cleanHex(color, hashColor(cleanName));
    let drone = this.agentAvatars.get(key);

    if (!drone) {
      if (this.agentAvatars.size >= 24) return;
      const group = new THREE.Group();
      group.name = `ai-drone:${cleanName}`;

      const core = new THREE.Mesh(
        this._getGeo('octahedron'),
        this._getMat({ color: col, emissive: col, emissiveIntensity: 1.5, roughness: 0.2, metalness: 0.7 }),
      );
      core.scale.set(0.75, 0.95, 0.75);
      group.add(core);

      const ringA = new THREE.Mesh(
        this._getGeo('torus'),
        this._getMat({ color: '#e0f2fe', emissive: col, emissiveIntensity: 1.1, roughness: 0.2 }),
      );
      ringA.scale.set(1.35, 1.35, 0.8);
      ringA.rotation.x = Math.PI * 0.42;
      group.add(ringA);

      const ringB = new THREE.Mesh(
        this._getGeo('torus'),
        this._getMat({ color: col, emissive: col, emissiveIntensity: 0.8, roughness: 0.3 }),
      );
      ringB.scale.set(1.05, 1.05, 0.65);
      ringB.rotation.y = Math.PI * 0.4;
      group.add(ringB);

      const beam = new THREE.Mesh(
        this._getGeo('cylinder'),
        this._getMat({ color: col, emissive: col, emissiveIntensity: 1.4, opacity: 0.28, roughness: 0.2 }),
      );
      beam.scale.set(0.35, 5.0, 0.35);
      beam.position.y = -2.7;
      beam.visible = false;
      group.add(beam);

      const badge = this._makeNameSprite(`@${cleanName}`, col);
      if (badge) group.add(badge);

      const p = this.player?.position;
      const sx = Array.isArray(target) ? target[0] : (p?.x ?? 0) + (this.agentAvatars.size - 0.5) * 4;
      const sz = Array.isArray(target) ? (target.length === 3 ? target[2] : target[1]) : (p?.z ?? 0) - 5;
      const sy = terrainWalkHeight(sx, sz, this.terrainStamps) + 4.4;
      group.position.set(sx, sy, sz);
      this.scene.add(group);

      drone = {
        id: key,
        name: cleanName,
        role: String(role || '').slice(0, 32),
        color: col,
        group,
        core,
        ringA,
        ringB,
        beam,
        targetPos: new THREE.Vector3(sx, sy, sz),
        state,
        beamUntil: 0,
        phase: Math.random() * Math.PI * 2,
        lastSeen: Date.now(),
      };
      this.agentAvatars.set(key, drone);
    }

    drone.name = cleanName;
    drone.role = String(role || drone.role || '').slice(0, 32);
    drone.state = state;
    drone.lastSeen = Date.now();
    if (Array.isArray(target) && target.length >= 2) {
      const tx = clamp(target[0], -19000, 19000, 0);
      const tz = clamp(target.length === 3 ? target[2] : target[1], -19000, 19000, 0);
      const ty = (target.length === 3 && Number.isFinite(target[1]) ? target[1] : terrainWalkHeight(tx, tz, this.terrainStamps)) + 4.4;
      drone.targetPos.set(tx, ty, tz);
    }
    if (state === 'building' || state === 'previewing') {
      drone.beamUntil = Date.now() + 4800;
    }
  }

  removeAgentAvatar(id) {
    const key = String(id || '');
    const drone = this.agentAvatars.get(key);
    if (!drone) return;
    this.scene?.remove(drone.group);
    this.agentAvatars.delete(key);
  }

  _updateAgentAvatars(dt, now) {
    const lerpK = 1 - Math.exp(-3.2 * dt);
    for (const [key, d] of this.agentAvatars.entries()) {
      if (now - d.lastSeen > 120_000) {
        this.scene.remove(d.group);
        this.agentAvatars.delete(key);
        continue;
      }
      const hoveringY = d.targetPos.y + Math.sin(this.elapsed * 2.2 + d.phase) * 0.32;
      d.group.position.x += (d.targetPos.x - d.group.position.x) * lerpK;
      d.group.position.z += (d.targetPos.z - d.group.position.z) * lerpK;
      d.group.position.y += (hoveringY - d.group.position.y) * lerpK;

      const active = now < d.beamUntil;
      const spinMul = active ? 3.2 : 1.0;
      d.core.rotation.y += dt * 1.1 * spinMul;
      d.ringA.rotation.z += dt * 1.5 * spinMul;
      d.ringB.rotation.x -= dt * 1.2 * spinMul;
      d.beam.visible = active;
      if (active) {
        const pulse = 0.25 + Math.abs(Math.sin(this.elapsed * 8)) * 0.3;
        d.beam.scale.set(pulse, 5.2, pulse);
      }
    }
  }

  getMinimapState() {
    const p = this.player?.position;
    return {
      player: p ? { x: p.x, y: p.y, z: p.z, yaw: this.player.yaw || 0 } : { x: 0, y: 0, z: 0, yaw: 0 },
      builds: [...this.builds.values()].map((b) => ({
        id: b.id,
        title: b.title,
        builder: b.builder,
        at: b.at,
        preview: Boolean(b.preview),
        interactive: Boolean(b.behaviors?.length),
        hasTerrain: Boolean(b.terrain?.length),
      })),
      agents: [...this.agentAvatars.values()].map((d) => ({
        id: d.id,
        name: d.name,
        color: d.color,
        x: d.group.position.x,
        z: d.group.position.z,
        active: Date.now() < d.beamUntil,
      })),
      intentNpcs: this.intentNpcs.map((n) => ({
        id: n.spec.id,
        tier: n.spec.tier || 3,
        visited: this.visitedIntents.has(n.spec.id),
        isStoryTarget: n.spec.id === this.storyTargetNpcId,
        name: n.spec.shortLabel,
        color: n.spec.color,
        x: n.x,
        z: n.z,
      })),
      aiCompanion: this.aiCompanion
        ? {
            x: this.aiCompanion.x,
            z: this.aiCompanion.z,
            walking: Boolean(this.aiCompanion.mission && !this.aiCompanion.mission.arrived),
            targetNpcId: this.aiCompanion.mission?.npcId || null,
          }
        : null,
      stamps: this.terrainStamps,
      timeMode: this.timeMode,
      timeOfDay: this.timeOfDay,
      score: this.stateStore ? this.stateStore.score : this.playerScore,
      coins: this.stateStore ? this.stateStore.coins : 0,
      driving: Boolean(this.activeVehicle),
      physics: this.physics.getStats(),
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
          } else if (inner.kind === 'vehicle_state' && inner.driverId !== this.playerId) {
            this._applyRemoteVehicleState(inner);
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
    const gy=terrainWalkHeight(x,z,this.terrainStamps);
    if (!av) {
      if (this.avatars.size >= 48) return;
      const rig=createRig(THREE,cleanHex(msg.color),this.rigAssets);
      rig.group.position.set(x,gy,z);
      this.scene.add(rig.group);
      av={...rig, id, targetPos:new THREE.Vector3(), seq:-1};
      this.avatars.set(id,av);
      this._emitStats();
    }
    if (!Number.isSafeInteger(msg.seq) || msg.seq <= av.seq) return;
    av.seq=msg.seq;
    av.name=String(msg.name || 'Explorer').slice(0,24);
    av.targetPos.set(x,gy,z);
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
    if (this.activeVehicle && sub?.isOpen() && now - this.lastVehicleBroadcast >= 100) {
      const vrt = this.activeVehicle.rt;
      sub.send('broadcast', {
        type: 'broadcast',
        event: 'world',
        payload: {
          kind: 'vehicle_state',
          driverId: this.playerId,
          buildId: vrt.build.id,
          vehicleId: vrt.id,
          x: +vrt.x.toFixed(2),
          y: +vrt.y.toFixed(2),
          z: +vrt.z.toFixed(2),
          yaw: +vrt.yaw.toFixed(3),
          pitch: +vrt.pitch.toFixed(3),
          speed: +vrt.speed.toFixed(2),
          seq: now,
        },
      });
      this.lastVehicleBroadcast = now;
    }
  }

  _applyRemoteVehicleState(msg) {
    if (!msg?.buildId || !msg?.vehicleId) return;
    for (const entry of this.rendered.values()) {
      if (!entry.full || entry.build?.id !== msg.buildId) continue;
      for (const vrt of entry.vehicleRuntimes || []) {
        if (vrt.id !== msg.vehicleId) continue;
        if (this.activeVehicle?.rt === vrt) return;
        vrt.x = clamp(msg.x, -19000, 19000, vrt.x);
        vrt.y = clamp(msg.y, -20, 120, vrt.y);
        vrt.z = clamp(msg.z, -19000, 19000, vrt.z);
        vrt.yaw = clamp(msg.yaw, -Math.PI * 2, Math.PI * 2, vrt.yaw);
        vrt.pitch = clamp(msg.pitch, -1, 1, vrt.pitch);
        vrt.node.position.set(vrt.x - vrt.originX, vrt.y, vrt.z - vrt.originZ);
        vrt.node.rotation.y = vrt.yaw;
        vrt.node.rotation.x = vrt.pitch;
        return;
      }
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
    if (key === 'e' && !ev.repeat) {
      if (this.triggerActiveInteraction()) ev.preventDefault();
    }
    if (['w','a','s','d','arrowup','arrowdown','arrowleft','arrowright','shift',' '].includes(key)) {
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

  setAutoDrive(enabled) {
    this.autoDrive = Boolean(enabled);
    if (this.autoDrive) {
      this.autoDwellTimer = 0;
      this._autoStuckTime = 0;
    } else {
      this.autoTapTargetId = null;
    }
    return this.autoDrive;
  }

  toggleAutoDrive() {
    return this.setAutoDrive(!this.autoDrive);
  }

  setAutoPaused(paused) {
    this.autoPaused = Boolean(paused);
  }

  _computeAutoDrive(dt) {
    if (!this.autoDrive || this.autoPaused || !this.player || this.activeVehicle) {
      return { right: 0, ahead: 0 };
    }
    const p = this.player.position;
    const t = this.elapsed;

    // Gentle obstacle & perimeter avoidance helper: nudges yaw away from cottages, fountain & outer fence
    const steerClear = () => {
      let avoidX = 0;
      let avoidZ = 0;
      // Central fountain at (0, -2.2)
      const fdx = p.x;
      const fdz = p.z + 2.2;
      const fDist = Math.hypot(fdx, fdz);
      if (fDist > 0.01 && fDist < 2.25) {
        const push = (2.25 - fDist) / 2.25;
        avoidX += (fdx / fDist) * push * 2.2;
        avoidZ += (fdz / fDist) * push * 2.2;
      }
      // Cottage solid boxes
      for (const box of this.storyVillage?.solids || []) {
        const cx = (box.min.x + box.max.x) * 0.5;
        const cz = (box.min.z + box.max.z) * 0.5;
        const rad = Math.max(box.max.x - box.min.x, box.max.z - box.min.z) * 0.5 + 1.35;
        const dx = p.x - cx;
        const dz = p.z - cz;
        const d = Math.hypot(dx, dz);
        if (d > 0.01 && d < rad) {
          const push = (rad - d) / rad;
          avoidX += (dx / d) * push * 2.4;
          avoidZ += (dz / d) * push * 2.4;
        }
      }
      // Keep gently inside the scenic village perimeter (radius 24.5m around [0, -2])
      const vx = p.x;
      const vz = p.z + 2.0;
      const vDist = Math.hypot(vx, vz);
      if (vDist > 24.5) {
        const pull = Math.min(2.5, (vDist - 24.5) * 0.45);
        avoidX -= (vx / vDist) * pull;
        avoidZ -= (vz / vDist) * pull;
      }
      return { avoidX, avoidZ };
    };

    // Stuck-recovery: if blocked by a solid corner while self-driving, smoothly bank around it
    if (this.player.speed < 0.35 && t > 1.0) {
      this._autoStuckTime += dt;
      if (this._autoStuckTime > 0.85) {
        this.player.yaw = Math.atan2(Math.sin(this.player.yaw + 1.25), Math.cos(this.player.yaw + 1.25));
        this.autoTourIndex = (this.autoTourIndex + 1) % this.autoTourRoute.length;
        this._autoStuckTime = 0;
      }
    } else {
      this._autoStuckTime = 0;
    }

    // Mode 0: User tapped a distant villager -> steer straight to them and open on arrival
    if (this.autoTapTargetId) {
      const tapNpc = this.getIntentNpc(this.autoTapTargetId);
      if (!tapNpc) {
        this.autoTapTargetId = null;
      } else {
        const dx = tapNpc.x - p.x;
        const dz = tapNpc.z - p.z;
        const dist = Math.hypot(dx, dz);
        if (dist <= 3.1) {
          this.autoTapTargetId = null;
          this.openIntentNpcDialog(tapNpc.spec.id);
          return { right: 0, ahead: 0 };
        }
        const { avoidX, avoidZ } = steerClear();
        const desiredYaw = Math.atan2(-(dx / dist + avoidX), -(dz / dist + avoidZ));
        const diff = desiredYaw - this.player.yaw;
        this.player.yaw += Math.atan2(Math.sin(diff), Math.cos(diff)) * Math.min(1, dt * 4.2);
        this.player.pitch += (0 - this.player.pitch) * Math.min(1, dt * 2.0);
        return { right: 0, ahead: 0.92 };
      }
    }

    // Mode 1: User steered the camera/keys -> keep cruising smoothly in the user's chosen direction!
    if (t < this.steerOverrideUntil) {
      const { avoidX, avoidZ } = steerClear();
      if (Math.hypot(avoidX, avoidZ) > 0.15) {
        const fx = -Math.sin(this.player.yaw) + avoidX * 0.6;
        const fz = -Math.cos(this.player.yaw) + avoidZ * 0.6;
        const desiredYaw = Math.atan2(-fx, -fz);
        const diff = desiredYaw - this.player.yaw;
        this.player.yaw += Math.atan2(Math.sin(diff), Math.cos(diff)) * Math.min(1, dt * 3.2);
      }
      return { right: 0, ahead: 0.78 };
    }

    // Mode 2: Continuous autonomous scenic village tour (never freezes or dead-stops!)
    const route = this.autoTourRoute;
    const targetId = route[this.autoTourIndex % route.length];
    const targetNpc = this.getIntentNpc(targetId) || this.intentNpcs[0];
    if (!targetNpc) return { right: 0, ahead: 0.72 };

    const dx = targetNpc.x - p.x;
    const dz = targetNpc.z - p.z;
    const dist = Math.hypot(dx, dz);

    if (dist <= 3.0) {
      // Smoothly bank onto the next villager without dead-stopping so the game keeps flowing!
      this.autoTourIndex = (this.autoTourIndex + 1) % route.length;
    }

    const activeNpc = this.getIntentNpc(route[this.autoTourIndex % route.length]) || targetNpc;
    const adx = activeNpc.x - p.x;
    const adz = activeNpc.z - p.z;
    const aDist = Math.max(0.01, Math.hypot(adx, adz));
    const { avoidX, avoidZ } = steerClear();
    const dirX = adx / aDist + avoidX;
    const dirZ = adz / aDist + avoidZ;
    const desiredYaw = Math.atan2(-dirX, -dirZ);
    const diff = desiredYaw - this.player.yaw;
    this.player.yaw += Math.atan2(Math.sin(diff), Math.cos(diff)) * Math.min(1, dt * 2.8);
    // Keep camera gently level while self-driving
    this.player.pitch += (0 - this.player.pitch) * Math.min(1, dt * 1.8);
    // Glide slightly slower when passing close to a villager so tapping interact is effortless
    return { right: 0, ahead: dist < 3.6 ? 0.56 : 0.76 };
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
      this.steerOverrideUntil = this.elapsed + 4.0;
      this.autoTapTargetId = null;
      this.autoDwellTimer = 0;
    } else {
      p.x=ev.clientX; p.y=ev.clientY;
      this.player.look(dx,dy);
      if (p.distance > 6) {
        // Dragging camera immediately steers the self-driving heroine in that direction!
        this.steerOverrideUntil = this.elapsed + 4.5;
        this.autoTapTargetId = null;
        this.autoDwellTimer = 0;
      }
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
      let intentNode = h.object;
      while (intentNode && !intentNode.userData?.intentNpcId) intentNode = intentNode.parent;
      if (intentNode?.userData?.intentNpcId) {
        const npc = this.getIntentNpc(intentNode.userData.intentNpcId);
        if (npc) {
          const dist = this.player?.position
            ? Math.hypot(this.player.position.x - npc.x, this.player.position.z - npc.z)
            : 0;
          if (dist <= 5.5) {
            this.openIntentNpcDialog(npc.spec.id);
          } else if (this.autoDrive && !this.autoPaused) {
            this.autoTapTargetId = npc.spec.id;
            this.steerOverrideUntil = 0;
            this.autoDwellTimer = 0;
          } else {
            this.onBehaviorEvent({
              kind: 'toast',
              text: `Walk closer to talk to ${npc.spec.name} (${Math.round(dist)}m away)`,
            });
          }
          return;
        }
      }
      let node = h.object;
      while (node && !node.userData?.buildKey) node = node.parent;
      const build = this.builds.get(node?.userData?.buildKey);
      if (build) {
        const renderedEntry = this.rendered.get(node.userData.buildKey);
        const clickBeh = renderedEntry?.behaviorRuntimes?.find((rt) => rt.spec.trigger === 'interact');
        if (clickBeh) {
          this._executeBehavior(renderedEntry, clickBeh, this.elapsed);
          return;
        }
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
      const manualRight=down('d','arrowright') - down('a','arrowleft') + this.stick.x;
      const manualAhead=down('w','arrowup') - down('s','arrowdown') + this.stick.z;
      const hasManual = Math.hypot(manualRight, manualAhead) > 0.06;
      let right = manualRight;
      let ahead = manualAhead;
      if (hasManual) {
        this.steerOverrideUntil = this.elapsed + 4.0;
        this.autoTapTargetId = null;
        this.autoDwellTimer = 0;
        if (this.autoDrive && !this.autoPaused && !this.activeVehicle) {
          // While self-driving is ON, A/D, Left/Right, or joystick left/right smoothly STEERS direction
          // while keeping forward cruise rolling continuously!
          if (Math.abs(manualRight) > 0.05) {
            this.player.yaw -= manualRight * dt * 2.35;
            this.player.yaw = Math.atan2(Math.sin(this.player.yaw), Math.cos(this.player.yaw));
          }
          right = 0;
          ahead = manualAhead < -0.15 ? manualAhead : Math.max(0.78, manualAhead);
        }
      } else {
        const autoMove = this._computeAutoDrive(dt);
        right = autoMove.right;
        ahead = autoMove.ahead;
      }

      if (this.activeVehicle) {
        const vrt = this.activeVehicle.rt;
        const boost = this.keys.has('shift') || this.keys.has(' ');
        const { vx, vz } = stepVehicleDrive(
          vrt,
          dt,
          { throttle: ahead, steer: right, boost },
          this.solids,
          (gx, gz) => sampleTerrain(gx, gz, this.terrainStamps),
        );
        vrt.node.position.set(vrt.x - vrt.originX, vrt.y, vrt.z - vrt.originZ);
        vrt.node.rotation.y = vrt.yaw;
        vrt.node.rotation.x = vrt.pitch;
        for (const w of vrt.wheels || []) w.rotation.x = -vrt.wheelSpin;

        this.player.position.set(vrt.x, vrt.y, vrt.z);
        this.player.yaw = vrt.yaw;
        this.player.speed = Math.abs(vrt.speed);
        this.physics.nudgeFromActor([vrt.x, vrt.y, vrt.z], [vx, 0, vz], vrt.radius + 0.35);

        // Smooth dynamic chase camera behind vehicle
        const camYaw = vrt.yaw;
        const camDist = 7.4 + Math.min(2.4, Math.abs(vrt.speed) * 0.1);
        const camX = vrt.x + Math.sin(camYaw) * camDist;
        const camZ = vrt.z + Math.cos(camYaw) * camDist;
        const camY = Math.max(terrainWalkHeight(camX, camZ, this.terrainStamps) + 1.6, vrt.y + 3.2);
        this.camera.position.lerp(new this.THREE.Vector3(camX, camY, camZ), 1 - Math.exp(-8 * dt));
        if (typeof this.camera.lookAt === 'function') {
          this.camera.lookAt(vrt.x, vrt.y + 1.1, vrt.z);
        }
        this.onVehicleChange({
          driving: true,
          buildId: vrt.build.id,
          vehicleId: vrt.id,
          label: vrt.label,
          kind: vrt.kind,
          speed: Math.round(Math.abs(vrt.speed) * 3.6), // km/h
        });
      } else {
        const px0 = this.player.position.x;
        const pz0 = this.player.position.z;
        this.player.move(dt, right, ahead, this.keys.has('shift'), this.solids, (gx, gz) => terrainWalkHeight(gx, gz, this.terrainStamps));
        this.player.updateCamera(this.camera,dt,this.solids);
        if (this.physics.bodies.size > 0) {
          this.physics.nudgeFromActor(
            this.player.position.toArray(),
            [(this.player.position.x - px0) / Math.max(dt, 0.001), 0, (this.player.position.z - pz0) / Math.max(dt, 0.001)],
            PLAYER.radius + 0.25,
          );
        }
      }

      const nextGx = Math.round(this.player.position.x / PLOT_STRIDE);
      const nextGz = Math.round(this.player.position.z / PLOT_STRIDE);
      if (nextGx !== this.focusGx || nextGz !== this.focusGz) {
        this.focusGx = nextGx;
        this.focusGz = nextGz;
        this._rebuildTerrain();
        this._syncRenderedRing();
        this._syncChunkSubscriptions();
        this.onFocusChange(nextGx, nextGz);
        this._emitStats();
      }
      if (this.starField) {
        this.starField.position.set(this.player.position.x, 0, this.player.position.z);
      }
    }

    // Step Rapier3D / fallback rigid-body physics
    this.physics.step(dt, this.solids);

    // Living Day/Night atmosphere progression (1 full day = 12 minutes in auto mode)
    if (this.timeMode === 'auto') {
      this.timeOfDay = (this.timeOfDay + (dt / 720) * 24) % 24;
    }
    this._updateAtmosphere(this.timeOfDay);

    // Safe declarative plot animations (only runs on active Full 3D plots!)
    for (const entry of this.rendered.values()) {
      for (const fn of entry.anims) {
        try { fn(dt, this.elapsed); } catch {}
      }
    }

    if (this.storyVillage?.fountainCrystal) {
      this.storyVillage.fountainCrystal.rotation.y = this.elapsed * 1.4;
      this.storyVillage.fountainCrystal.position.y = 2.15 + Math.sin(this.elapsed * 2.6) * 0.14;
    }

    // Declarative interactive behaviors & living AI builder drones
    this._tickBehaviors(dt);
    const now = Date.now();
    this._updateAgentAvatars(dt, now);

    // Smooth remote avatars + prune stale (>25s)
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
