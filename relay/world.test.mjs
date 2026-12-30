// End-to-End Shared World Test Suite for tunl.ac (TUNL-WORLD-1)
// Covers:
//  1. Two independent host profiles (distinct P-256 keys & private rooms) + spectator:
//     live north-path & north-arch updates with no refresh, remote camera preservation, private prompt isolation
//  2. Two agents on one host with swarm coordination, keepTaskOpen, and isolated contributions
//  3. Walking through the arch (WorldPlayer + SharedCubeWorld solids), pillar collision,
//     desktop & touch controls, Map -> Visit, recoloring one build, deleting only that build
//  4. Reconnect recovery after missed create/update/move/delete via monotonic change cursor + bounded spatial join
//  5. Relay restart with the same TUNL_COORD_STORE_PATH SQLite DB + clean browser reload
//  6. Concurrent writes (rev2-a vs rev2-z -> 409), initial-rev check, re-signed idempotent retry, opId content reuse conflict
//  7. Failed saves (store returns null/503 -> local unsaved preview, never broadcast, task stays open, retry re-calls store),
//     lost-response recovery after successful write, unconfirmed WS packet rejected against authoritative storage
//  8. Stale swarm assignment fencing, full invalid-payload matrix on client & server, replay of older build after deletion
//  9. World mode blocks HTML/full-scene edits (409) while Studio mode still accepts them (200)
// 10. Runtime-config single-store protection + Worker /a2a/v1/world/builds routing + Supabase SQL/Edge parity (+ optional local Supabase run)

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(__dirname, '..');
const BIN_PATH =
  process.env.TUNL_RELAY_BIN ||
  (fs.existsSync(path.join(__dirname, 'target', 'release', 'tunl-relay'))
    ? path.join(__dirname, 'target', 'release', 'tunl-relay')
    : path.join(__dirname, 'target', 'debug', 'tunl-relay'));
const AGENT_SCRIPT = path.join(REPO, 'public', 'live', 'agent.mjs');

// Test-only fixtures from GEMINI-WORLD.md (never shipped in production assets).
const FIXTURE_NORTH_PATH = {
  id: 'north-path',
  title: 'North path',
  at: [0, -6],
  baseRevision: 0,
  opId: 'path-1',
  objects: [
    { type: 'box', pos: [0, 0.05, 0], scale: [4, 0.1, 12], color: '#92989b' },
  ],
};

const FIXTURE_NORTH_ARCH = {
  id: 'north-arch',
  title: 'North arch',
  at: [0, -12],
  baseRevision: 0,
  opId: 'arch-1',
  objects: [
    { type: 'box', pos: [-2.5, 2, 0], scale: [1, 4, 1], color: '#486681' },
    { type: 'box', pos: [2.5, 2, 0], scale: [1, 4, 1], color: '#486681' },
    { type: 'box', pos: [0, 4.25, 0], scale: [6, 0.5, 1], color: '#e9bd6c' },
  ],
};

let passed = 0;
async function test(name, fn) {
  await fn();
  console.log(`PASS: ${name}`);
  passed++;
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

async function waitFor(fn, timeoutMs = 8000, label = 'condition') {
  const start = Date.now();
  let lastErr = null;
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fn();
      if (res) return res;
    } catch (e) {
      lastErr = e;
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`Timed out waiting for ${label}${lastErr ? `: ${lastErr.message}` : ''}`);
}

function makeMemoryStorage() {
  const map = new Map();
  return {
    getItem(k) { return map.has(k) ? map.get(k) : null; },
    setItem(k, v) { map.set(String(k), String(v)); },
    removeItem(k) { map.delete(k); },
    clear() { map.clear(); },
  };
}

function createMinimalThree() {
  class Vector3 {
    constructor(x = 0, y = 0, z = 0) { this.x = x; this.y = y; this.z = z; }
    set(x, y, z) { this.x = x; this.y = y; this.z = z; return this; }
    copy(v) { this.x = v.x; this.y = v.y; this.z = v.z; return this; }
    clone() { return new Vector3(this.x, this.y, this.z); }
    addScaledVector(v, s) { this.x += v.x * s; this.y += v.y * s; this.z += v.z * s; return this; }
    multiplyScalar(s) { this.x *= s; this.y *= s; this.z *= s; return this; }
    distanceTo(v) { return Math.hypot(this.x - v.x, this.y - v.y, this.z - v.z); }
    lerp(v, k) { this.x += (v.x - this.x) * k; this.y += (v.y - this.y) * k; this.z += (v.z - this.z) * k; return this; }
    toArray() { return [this.x, this.y, this.z]; }
  }
  class Vector2 { constructor(x = 0, y = 0) { this.x = x; this.y = y; } }
  class Euler {
    constructor(x = 0, y = 0, z = 0) { this.x = x; this.y = y; this.z = z; this.order = 'XYZ'; }
    set(x, y, z, o = 'XYZ') { this.x = x; this.y = y; this.z = z; this.order = o; return this; }
  }
  class Box3 {
    constructor(min = new Vector3(), max = new Vector3()) { this.min = min; this.max = max; }
    setFromObject(obj) {
      let wx = 0, wy = 0, wz = 0, sx = 1, sy = 1, sz = 1;
      const chain = [];
      let cur = obj;
      while (cur) { chain.push(cur); cur = cur.parent; }
      for (let i = chain.length - 1; i >= 0; i--) {
        const n = chain[i];
        wx += (n.position?.x || 0) * sx;
        wy += (n.position?.y || 0) * sy;
        wz += (n.position?.z || 0) * sz;
        if (i > 0) {
          sx *= n.scale?.x ?? 1;
          sy *= n.scale?.y ?? 1;
          sz *= n.scale?.z ?? 1;
        }
      }
      const hx = (obj.scale?.x ?? 1) * sx * 0.5;
      const hy = (obj.scale?.y ?? 1) * sy * 0.5;
      const hz = (obj.scale?.z ?? 1) * sz * 0.5;
      this.min.set(wx - hx, wy - hy, wz - hz);
      this.max.set(wx + hx, wy + hy, wz + hz);
      return this;
    }
  }
  class Ray {
    constructor() { this.origin = new Vector3(); this.direction = new Vector3(); }
    set(o, d) { this.origin.copy(o); this.direction.copy(d); return this; }
    intersectBox(box, target) {
      let tmin = -Infinity, tmax = Infinity;
      for (const a of ['x', 'y', 'z']) {
        const d = this.direction[a];
        if (Math.abs(d) < 1e-8) {
          if (this.origin[a] < box.min[a] || this.origin[a] > box.max[a]) return null;
        } else {
          let t1 = (box.min[a] - this.origin[a]) / d;
          let t2 = (box.max[a] - this.origin[a]) / d;
          if (t1 > t2) [t1, t2] = [t2, t1];
          tmin = Math.max(tmin, t1);
          tmax = Math.min(tmax, t2);
          if (tmin > tmax) return null;
        }
      }
      if (tmax < 0) return null;
      const t = tmin >= 0 ? tmin : tmax;
      target.copy(this.origin).addScaledVector(this.direction, t);
      return target;
    }
  }
  class Object3D {
    constructor() {
      this.position = new Vector3();
      this.rotation = new Euler();
      this.scale = new Vector3(1, 1, 1);
      this.children = [];
      this.parent = null;
      this.visible = true;
      this.userData = {};
      this.name = '';
    }
    add(...items) {
      for (const c of items) { c.parent = this; this.children.push(c); }
    }
    remove(c) {
      const idx = this.children.indexOf(c);
      if (idx !== -1) { this.children.splice(idx, 1); c.parent = null; }
    }
    traverse(fn) {
      fn(this);
      for (const c of this.children) c.traverse(fn);
    }
    updateMatrixWorld() {}
  }
  class Group extends Object3D {}
  class Scene extends Object3D {}
  class Mesh extends Object3D {
    constructor(geo, mat) { super(); this.geometry = geo; this.material = mat; this.isMesh = true; }
  }
  class Color { constructor(c) { this.value = c; } }
  class FogExp2 { constructor(c, d) { this.color = c; this.density = d; } }
  class Geometry { dispose() {} }
  class Material { constructor(opts = {}) { Object.assign(this, opts); } dispose() {} }
  class PerspectiveCamera extends Object3D {
    constructor(fov, aspect, near, far) {
      super();
      this.fov = fov;
      this.aspect = aspect;
      this.near = near;
      this.far = far;
      this._lookTarget = null;
    }
    lookAt(x, y, z) { this._lookTarget = [x, y, z]; }
    getWorldDirection(v) { return v.set(0, 0, -1); }
    updateProjectionMatrix() {}
  }
  class Light extends Object3D {
    constructor() {
      super();
      this.target = new Object3D();
      this.shadow = { mapSize: { set() {} }, camera: {} };
    }
  }
  class WebGLRenderer {
    constructor() {
      this.renderCalls = [];
      this.domElement = {
        width: 1280,
        height: 720,
        listeners: new Map(),
        addEventListener(type, fn) {
          if (!this.listeners.has(type)) this.listeners.set(type, new Set());
          this.listeners.get(type).add(fn);
        },
        setPointerCapture() {},
        getBoundingClientRect() { return { left: 0, top: 0, width: 1280, height: 720 }; },
        toDataURL() { return 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AVN//2Q=='; },
      };
      this.shadowMap = {};
    }
    setSize() {}
    setPixelRatio() {}
    render(_scene, cam) { this.renderCalls.push(cam); }
    dispose() {}
  }
  class Clock { getDelta() { return 0.05; } }
  class Raycaster { setFromCamera() {} intersectObjects() { return []; } }
  return {
    Vector3, Vector2, Euler, Box3, Ray, Object3D, Group, Scene, Mesh, Color, FogExp2,
    PerspectiveCamera, WebGLRenderer, Clock, Raycaster,
    BoxGeometry: Geometry, RoundedBoxGeometry: Geometry, SphereGeometry: Geometry,
    CylinderGeometry: Geometry, ConeGeometry: Geometry, TorusGeometry: Geometry,
    TorusKnotGeometry: Geometry, OctahedronGeometry: Geometry, IcosahedronGeometry: Geometry,
    DodecahedronGeometry: Geometry, RingGeometry: Geometry, PlaneGeometry: Geometry,
    CapsuleGeometry: Geometry,
    MeshStandardMaterial: Material,
    HemisphereLight: Light, DirectionalLight: Light, PointLight: Light,
    GridHelper: Object3D,
    PCFSoftShadowMap: 2, ACESFilmicToneMapping: 4,
  };
}

function spawnRelay(port, dbPath) {
  const proc = spawn(BIN_PATH, ['--web-dir', path.join(REPO, 'public')], {
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: String(port),
      TUNL_REGION: 'world-test',
      TUNL_DEFAULT_MAX_CCU: '100',
      TUNL_COORD_STORE_PATH: dbPath,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  proc.stderr.on('data', (d) => { logs += d.toString(); });
  proc.stdout.on('data', (d) => { logs += d.toString(); });
  return { proc, getLogs: () => logs };
}

async function spawnAgent({ baseUrl, wsUrl, sessionUrl, name, role = 'builder' }) {
  const port = await getFreePort();
  const proc = spawn(
    process.execPath,
    [AGENT_SCRIPT, '--url', sessionUrl, '--name', name, '--role', role, '--port', String(port)],
    {
      env: { ...process.env, TUNL_WS_URL: wsUrl, TUNL_API_URL: baseUrl },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  let logs = '';
  proc.stdout.on('data', (d) => { logs += d.toString(); });
  proc.stderr.on('data', (d) => { logs += d.toString(); });
  const api = `http://127.0.0.1:${port}`;
  await waitFor(async () => {
    const res = await fetch(`${api}/info`);
    if (!res.ok) return false;
    const d = await res.json();
    return d?.ok && d.wsConnected;
  }, 10000, `agent ${name} startup`).catch((e) => {
    throw new Error(`Agent ${name} failed: ${e.message}\n${logs}`);
  });
  return { proc, api, port, getLogs: () => logs };
}

// Reusable backend write-cases suite (runs against Rust SQLite AND local Supabase when available!)
async function runBackendWorldWriteCases(label, apiBase, headers, { signHostPacket, generateHostIdentity }) {
  const postBuild = (packet) =>
    fetch(`${apiBase}/v1/world/builds`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify(packet),
    });
  const getBuilds = (qs = '') =>
    fetch(`${apiBase}/v1/world/builds${qs}`, { headers });

  const idA = await generateHostIdentity();
  const uniquePrefix = `t_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const mkSigned = async (payload, identity = idA) => ({
    pk: identity.publicKeyB64,
    signed: await signHostPacket(identity.privateKey, 'world_build_v1', payload),
  });

  // 1. Creation must start at revision 1 (rev 2 on nonexistent build -> 409)
  const skipRev1 = await postBuild(await mkSigned({
    id: `${uniquePrefix}_skip`,
    builder: 'Tester',
    at: [0, 0],
    revision: 2,
    opId: 'skip-2',
    title: 'Skip 1',
    objects: [{ type: 'box', pos: [0, 1, 0], scale: [1, 1, 1], color: '#ffffff' }],
    removed: false,
  }));
  assert.equal(skipRev1.status, 409, `[${label}] creation at rev 2 must return 409`);

  // 2. Valid creation at revision 1
  const baseBuildId = `${uniquePrefix}_race`;
  const rev1Payload = {
    id: baseBuildId,
    builder: 'Tester',
    at: [10, -10],
    revision: 1,
    opId: 'rev1-init',
    title: 'Race target',
    objects: [{ type: 'box', pos: [0, 1, 0], scale: [2, 2, 2], color: '#92989b' }],
    removed: false,
  };
  const r1 = await postBuild(await mkSigned(rev1Payload));
  assert.equal(r1.status, 200, `[${label}] rev 1 create should succeed`);
  const d1 = await r1.json();
  assert.equal(d1.ok, true);
  assert.equal(d1.persisted, true);
  assert.equal(d1.duplicate, false);
  const seq1 = d1.seq;
  assert.ok(Number.isSafeInteger(seq1) && seq1 > 0, `[${label}] expected positive seq`);

  // 3. Competing revision 2: rev2-a succeeds, then rev2-z (lexicographically higher!) MUST return 409
  const rev2aPayload = {
    ...rev1Payload,
    revision: 2,
    opId: 'rev2-a',
    objects: [{ type: 'box', pos: [0, 1, 0], scale: [2, 2, 2], color: '#486681' }],
  };
  const rev2zPayload = {
    ...rev1Payload,
    revision: 2,
    opId: 'rev2-z',
    objects: [{ type: 'box', pos: [0, 1, 0], scale: [2, 2, 2], color: '#e9bd6c' }],
  };
  const r2a = await postBuild(await mkSigned(rev2aPayload));
  assert.equal(r2a.status, 200, `[${label}] rev2-a should succeed`);
  const d2a = await r2a.json();
  assert.ok(d2a.seq > seq1, `[${label}] updating a row must advance the change cursor seq`);

  const r2z = await postBuild(await mkSigned(rev2zPayload));
  assert.equal(r2z.status, 409, `[${label}] competing rev2-z must fail with 409 even though rev2-z > rev2-a`);

  // 4. Re-signed retry of rev2-a (new timestamp/signature, identical payload) -> 200 duplicate:true, SAME seq!
  await new Promise((r) => setTimeout(r, 15));
  const r2aRetry = await postBuild(await mkSigned(rev2aPayload));
  assert.equal(r2aRetry.status, 200, `[${label}] re-signed identical retry must succeed`);
  const d2aRetry = await r2aRetry.json();
  assert.equal(d2aRetry.duplicate, true, `[${label}] re-signed retry must report duplicate:true`);
  assert.equal(d2aRetry.seq, d2a.seq, `[${label}] duplicate retry must not bump seq`);

  // 5. Reuse of rev2-a with DIFFERENT content -> 409 op_reuse_conflict
  const r2aMutated = await postBuild(await mkSigned({
    ...rev2aPayload,
    objects: [{ type: 'box', pos: [0, 1, 0], scale: [2, 2, 2], color: '#ff0000' }],
  }));
  assert.equal(r2aMutated.status, 409, `[${label}] opId reuse with different content must return 409`);

  // 6. Parallel concurrent race at revision 3 -> strictly [200, 409]
  const [p3a, p3z] = await Promise.all([
    postBuild(await mkSigned({
      ...rev2aPayload,
      revision: 3,
      opId: 'rev3-a',
      at: [14, -10],
      objects: [{ type: 'box', pos: [0, 1, 0], scale: [3, 2, 2], color: '#22d3ee' }],
    })),
    postBuild(await mkSigned({
      ...rev2aPayload,
      revision: 3,
      opId: 'rev3-z',
      at: [18, -10],
      objects: [{ type: 'box', pos: [0, 1, 0], scale: [4, 2, 2], color: '#f472b6' }],
    })),
  ]);
  assert.deepEqual([p3a.status, p3z.status].sort(), [200, 409], `[${label}] parallel rev3 race must yield [200, 409]`);

  // 7. Deletion marker (rev 4) advances change cursor AND blocks replay of rev 1 / rev 2 / rev 3
  const rDel = await postBuild(await mkSigned({
    ...rev2aPayload,
    revision: 4,
    opId: 'rev4-del',
    objects: [],
    removed: true,
  }));
  assert.equal(rDel.status, 200, `[${label}] deletion rev 4 must succeed`);
  const dDel = await rDel.json();
  assert.ok(dDel.seq > d2a.seq, `[${label}] deletion marker must advance change cursor`);

  const deltaAfter2a = await (await getBuilds(`?after=${d2a.seq}`)).json();
  assert.ok(
    deltaAfter2a.items.some((pkt) => JSON.parse(pkt.signed.body).payload.id === baseBuildId && JSON.parse(pkt.signed.body).payload.removed === true),
    `[${label}] GET /v1/world/builds?after=<old> must deliver updated/deleted build`,
  );

  const replayOld = await postBuild(await mkSigned(rev1Payload));
  assert.equal(replayOld.status, 409, `[${label}] replay of rev 1 after deletion must fail with 409`);

  // 8. Invalid payload rejection matrix
  const invalidPayloads = [
    ['49 objects', {
      id: `${uniquePrefix}_49`, builder: 'Tester', at: [0, 0], revision: 1, opId: 'inv-49', title: '49',
      objects: Array.from({ length: 49 }, (_, i) => ({ type: 'box', pos: [i % 10, 1, 0], scale: [1, 1, 1] })),
      removed: false,
    }],
    ['2 pointlights', {
      id: `${uniquePrefix}_2l`, builder: 'Tester', at: [0, 0], revision: 1, opId: 'inv-2l', title: '2l',
      objects: [
        { type: 'pointlight', pos: [0, 2, 0], intensity: 2, distance: 10 },
        { type: 'pointlight', pos: [1, 2, 0], intensity: 2, distance: 10 },
      ],
      removed: false,
    }],
    ['9 sculta meshes', {
      id: `${uniquePrefix}_9s`, builder: 'Tester', at: [0, 0], revision: 1, opId: 'inv-9s', title: '9s',
      objects: Array.from({ length: 9 }, (_, i) => ({ type: 'sculta', pos: [i, 1, 0], pipe: 'a = box(1,1,1)' })),
      removed: false,
    }],
    ['unsupported object type', {
      id: `${uniquePrefix}_type`, builder: 'Tester', at: [0, 0], revision: 1, opId: 'inv-type', title: 'bad',
      objects: [{ type: 'script', pos: [0, 1, 0] }],
      removed: false,
    }],
    ['out-of-bounds pos', {
      id: `${uniquePrefix}_pos`, builder: 'Tester', at: [0, 0], revision: 1, opId: 'inv-pos', title: 'bad',
      objects: [{ type: 'box', pos: [45, 1, 0], scale: [1, 1, 1] }],
      removed: false,
    }],
    ['out-of-bounds scale', {
      id: `${uniquePrefix}_scale`, builder: 'Tester', at: [0, 0], revision: 1, opId: 'inv-scale', title: 'bad',
      objects: [{ type: 'box', pos: [0, 1, 0], scale: [25, 1, 1] }],
      removed: false,
    }],
    ['out-of-bounds anim speed', {
      id: `${uniquePrefix}_anim`, builder: 'Tester', at: [0, 0], revision: 1, opId: 'inv-anim', title: 'bad',
      objects: [{ type: 'box', pos: [0, 1, 0], anim: { kind: 'spin', speed: 50 } }],
      removed: false,
    }],
    ['invalid anim kind', {
      id: `${uniquePrefix}_animk`, builder: 'Tester', at: [0, 0], revision: 1, opId: 'inv-animk', title: 'bad',
      objects: [{ type: 'box', pos: [0, 1, 0], anim: { kind: 'eval', speed: 1 } }],
      removed: false,
    }],
    ['non-empty removed build', {
      id: `${uniquePrefix}_rem`, builder: 'Tester', at: [0, 0], revision: 1, opId: 'inv-rem', title: 'bad',
      objects: [{ type: 'box', pos: [0, 1, 0] }],
      removed: true,
    }],
    ['empty non-removed build', {
      id: `${uniquePrefix}_empty`, builder: 'Tester', at: [0, 0], revision: 1, opId: 'inv-empty', title: 'bad',
      objects: [],
      removed: false,
    }],
    ['cyclic groups', {
      id: `${uniquePrefix}_gcyc`, builder: 'Tester', at: [0, 0], revision: 1, opId: 'inv-gcyc', title: 'bad',
      groups: [
        { id: 'ga', parent: 'gb', pos: [0, 0, 0] },
        { id: 'gb', parent: 'ga', pos: [0, 0, 0] },
      ],
      objects: [{ type: 'box', group: 'ga', pos: [0, 0, 0] }],
      removed: false,
    }],
    ['group nesting depth > 4', {
      id: `${uniquePrefix}_gdep`, builder: 'Tester', at: [0, 0], revision: 1, opId: 'inv-gdep', title: 'bad',
      groups: [
        { id: 'g1', pos: [0, 1, 0] },
        { id: 'g2', parent: 'g1', pos: [0, 1, 0] },
        { id: 'g3', parent: 'g2', pos: [0, 1, 0] },
        { id: 'g4', parent: 'g3', pos: [0, 1, 0] },
        { id: 'g5', parent: 'g4', pos: [0, 1, 0] },
      ],
      objects: [{ type: 'box', group: 'g5', pos: [0, 0, 0] }],
      removed: false,
    }],
    ['unknown group ref', {
      id: `${uniquePrefix}_gunk`, builder: 'Tester', at: [0, 0], revision: 1, opId: 'inv-gunk', title: 'bad',
      objects: [{ type: 'box', group: 'missing', pos: [0, 0, 0] }],
      removed: false,
    }],
    ['unknown prefab ref', {
      id: `${uniquePrefix}_punk`, builder: 'Tester', at: [0, 0], revision: 1, opId: 'inv-punk', title: 'bad',
      objects: [{ type: 'prefab', ref: 'missing', pos: [0, 1, 0] }],
      removed: false,
    }],
    ['nested prefab', {
      id: `${uniquePrefix}_pnest`, builder: 'Tester', at: [0, 0], revision: 1, opId: 'inv-pnest', title: 'bad',
      prefabs: {
        a: [{ type: 'box', pos: [0, 0, 0] }],
        b: [{ type: 'prefab', ref: 'a', pos: [0, 0, 0] }],
      },
      objects: [{ type: 'prefab', ref: 'b', pos: [0, 1, 0] }],
      removed: false,
    }],
    ['expanded primitives > 160', {
      id: `${uniquePrefix}_p165`, builder: 'Tester', at: [0, 0], revision: 1, opId: 'inv-p165', title: 'bad',
      prefabs: {
        cluster: Array.from({ length: 15 }, (_, i) => ({ type: 'box', pos: [i * 0.2, 0, 0], scale: [0.2, 0.2, 0.2] })),
      },
      objects: Array.from({ length: 11 }, (_, i) => ({ type: 'prefab', ref: 'cluster', pos: [i, 1, 0] })),
      removed: false,
    }],
    ['pointlight quota across prefab instances', {
      id: `${uniquePrefix}_plight`, builder: 'Tester', at: [0, 0], revision: 1, opId: 'inv-plight', title: 'bad',
      prefabs: {
        lamp: [
          { type: 'cylinder', pos: [0, 0.5, 0], scale: [0.3, 1, 0.3] },
          { type: 'pointlight', pos: [0, 1.2, 0], intensity: 2, distance: 10 },
        ],
      },
      objects: [
        { type: 'prefab', ref: 'lamp', pos: [-2, 0, 0] },
        { type: 'prefab', ref: 'lamp', pos: [2, 0, 0] },
      ],
      removed: false,
    }],
    ['out-of-bounds anim.phase', {
      id: `${uniquePrefix}_phase`, builder: 'Tester', at: [0, 0], revision: 1, opId: 'inv-phase', title: 'bad',
      objects: [{ type: 'box', pos: [0, 1, 0], anim: { kind: 'bob', speed: 1, amp: 0.3, phase: 9.0 } }],
      removed: false,
    }],
    ['unsupported terrain op', {
      id: `${uniquePrefix}_top`, builder: 'Tester', at: [0, 0], revision: 1, opId: 'inv-top', title: 'bad',
      terrain: [{ op: 'explode', pos: [0, 0], radius: 6 }],
      objects: [],
      removed: false,
    }],
    ['terrain radius > 24', {
      id: `${uniquePrefix}_trad`, builder: 'Tester', at: [0, 0], revision: 1, opId: 'inv-trad', title: 'bad',
      terrain: [{ op: 'raise', pos: [0, 0], radius: 40, height: 3 }],
      objects: [],
      removed: false,
    }],
    ['door behavior without target group', {
      id: `${uniquePrefix}_bdoor`, builder: 'Tester', at: [0, 0], revision: 1, opId: 'inv-bdoor', title: 'bad',
      objects: [{ type: 'box', pos: [0, 1, 0] }],
      behaviors: [{ id: 'd1', trigger: 'interact', action: { kind: 'door', rot: [0, 1.5, 0] } }],
      removed: false,
    }],
    ['unsupported behavior action kind', {
      id: `${uniquePrefix}_bact`, builder: 'Tester', at: [0, 0], revision: 1, opId: 'inv-bact', title: 'bad',
      objects: [{ type: 'box', pos: [0, 1, 0] }],
      behaviors: [{ id: 'b1', trigger: 'interact', action: { kind: 'eval', text: 'alert(1)' } }],
      removed: false,
    }],
    ['unsupported vehicle kind', {
      id: `${uniquePrefix}_vkind`, builder: 'Tester', at: [0, 0], revision: 1, opId: 'inv-vk', title: 'bad',
      objects: [],
      vehicles: [{ id: 'v1', kind: 'spaceship', pos: [0, 0, 0] }],
      removed: false,
    }],
    ['npc unknown behaviorId', {
      id: `${uniquePrefix}_nbh`, builder: 'Tester', at: [0, 0], revision: 1, opId: 'inv-nbh', title: 'bad',
      objects: [],
      npcs: [{ id: 'n1', kind: 'villager', behaviorId: 'nonexistent' }],
      removed: false,
    }],
    ['script prototype pollution key', {
      id: `${uniquePrefix}_sproto`, builder: 'Tester', at: [0, 0], revision: 1, opId: 'inv-sp', title: 'bad',
      objects: [{ type: 'box', pos: [0, 1, 0] }],
      scripts: [{ id: 's1', on: 'interact', steps: [{ op: 'set', scope: 'world', key: '__proto__', value: 1 }] }],
      removed: false,
    }],
    ['script unsupported op', {
      id: `${uniquePrefix}_sop`, builder: 'Tester', at: [0, 0], revision: 1, opId: 'inv-sop', title: 'bad',
      objects: [{ type: 'box', pos: [0, 1, 0] }],
      scripts: [{ id: 's1', on: 'interact', steps: [{ op: 'eval', text: 'window' }] }],
      removed: false,
    }],
    ['17 dynamic physics bodies', {
      id: `${uniquePrefix}_phys17`, builder: 'Tester', at: [0, 0], revision: 1, opId: 'inv-p17', title: 'bad',
      objects: Array.from({ length: 17 }, (_, i) => ({
        type: 'box', pos: [i - 8, 2, 0], scale: [0.6, 0.6, 0.6], physics: { body: 'dynamic', mass: 2 },
      })),
      removed: false,
    }],
  ];

  for (const [caseName, badPayload] of invalidPayloads) {
    const res = await postBuild(await mkSigned(badPayload));
    assert.equal(res.status, 400, `[${label}] invalid payload (${caseName}) must return 400, got ${res.status}`);
  }

  // Valid terrain-only build (empty objects, valid terrain stamp) -> 200 persisted!
  const validTerrRes = await postBuild(await mkSigned({
    id: `${uniquePrefix}_terr_ok`,
    builder: 'Tester',
    at: [90, -90],
    revision: 1,
    opId: 'terr-ok-1',
    title: 'Stone Terrace',
    terrain: [{ op: 'flatten', pos: [0, 0], radius: 10, height: 4, strength: 1, biome: 'stone' }],
    objects: [],
    removed: false,
  }));
  assert.equal(validTerrRes.status, 200, `[${label}] valid terrain-only build must succeed`);

  // Valid build using hierarchical groups + prefabs + anim.phase + declarative behaviors -> 200 persisted!
  const validGpRes = await postBuild(await mkSigned({
    id: `${uniquePrefix}_gp_ok`,
    builder: 'Tester',
    at: [25, -25],
    revision: 1,
    opId: 'gp-ok-1',
    title: 'Grouped Prefab Build',
    groups: [
      { id: 'root', pos: [0, 2, 0], anim: { kind: 'bob', speed: 1.1, amp: 0.4, phase: 0.5 } },
      { id: 'arm', parent: 'root', pos: [0, 0, -2], anim: { kind: 'sway', axis: 'x', speed: 1.5, amp: 0.3, phase: 1.57 } },
    ],
    prefabs: {
      fin: [
        { type: 'box', pos: [0, 0, 0], scale: [1.5, 0.2, 0.6], color: '#38bdf8' },
        { type: 'sphere', pos: [0.8, 0, 0], scale: [0.3, 0.3, 0.3], color: '#bae6fd' },
      ],
    },
    behaviors: [
      {
        id: 'greet',
        trigger: 'interact',
        label: 'Say Hello',
        action: {
          kind: 'dialog',
          speaker: 'Whale Spirit',
          text: 'Welcome aboard!',
          choices: [{ label: 'Accept blessing', reply: 'May the stars guide you.', giveItem: 'Starlight' }],
        },
      },
    ],
    objects: [
      { type: 'sphere', group: 'root', pos: [0, 0, 0], scale: [2, 1.2, 3], color: '#1d4ed8' },
      { type: 'prefab', ref: 'fin', group: 'root', pos: [-1.4, 0, 0] },
      { type: 'prefab', ref: 'fin', group: 'root', pos: [1.4, 0, 0], rot: [0, 3.14, 0] },
      { type: 'cone', group: 'arm', pos: [0, 0, -1], scale: [1.4, 0.3, 1.2], color: '#60a5fa' },
    ],
    removed: false,
  }));
  assert.equal(validGpRes.status, 200, `[${label}] valid groups+prefabs+behaviors build must succeed`);

  // Oversized body (> 48 KiB) -> 413
  const bigObjs = Array.from({ length: 7 }, (_, i) => ({
    type: 'sculta',
    pos: [i, 1, 0],
    pipe: 'a = box(1,1,1) # ' + 'x'.repeat(7500),
  }));
  const bigPkt = await mkSigned({
    id: `${uniquePrefix}_big`, builder: 'Tester', at: [0, 0], revision: 1, opId: 'inv-big', title: 'big',
    objects: bigObjs, removed: false,
  });
  assert.ok(Buffer.byteLength(bigPkt.signed.body) > 49_152);
  const bigRes = await postBuild(bigPkt);
  assert.equal(bigRes.status, 413, `[${label}] >48 KiB signed body must return 413, got ${bigRes.status}`);

  // Forged signature -> 400
  const forged = await mkSigned(rev1Payload);
  forged.signed.sig = 'A'.repeat(86);
  const forgedRes = await postBuild(forged);
  assert.equal(forgedRes.status, 400, `[${label}] forged signature must return 400`);
}

async function main() {
  assert.ok(fs.existsSync(BIN_PATH), `Binary not found at ${BIN_PATH}; run cargo build first`);

  const relayPort = await getFreePort();
  const baseUrl = `http://127.0.0.1:${relayPort}`;
  const wsUrl = `ws://127.0.0.1:${relayPort}/ws`;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tunl-world-e2e-'));
  const dbPath = path.join(tmpDir, 'world.db');

  // Set browser-like globals pointing at local relay BEFORE importing client ES modules!
  const mockWindowListeners = new Map();
  const mockDocumentListeners = new Map();
  const THREE = createMinimalThree();
  globalThis.window = globalThis;
  globalThis.innerWidth = 1280;
  globalThis.innerHeight = 720;
  globalThis.devicePixelRatio = 1;
  globalThis.THREE = THREE;
  globalThis.location = new URL(`${baseUrl}/?ws=${encodeURIComponent(wsUrl)}&api=${encodeURIComponent(baseUrl)}`);
  globalThis.localStorage = makeMemoryStorage();
  globalThis.sessionStorage = makeMemoryStorage();
  globalThis.requestAnimationFrame = () => 1;
  globalThis.cancelAnimationFrame = () => {};
  globalThis.addEventListener = (t, fn) => {
    if (!mockWindowListeners.has(t)) mockWindowListeners.set(t, new Set());
    mockWindowListeners.get(t).add(fn);
  };
  globalThis.removeEventListener = (t, fn) => {
    mockWindowListeners.get(t)?.delete(fn);
  };
  globalThis.document = {
    getElementById: () => null,
    addEventListener: (t, fn) => {
      if (!mockDocumentListeners.has(t)) mockDocumentListeners.set(t, new Set());
      mockDocumentListeners.get(t).add(fn);
    },
    head: { appendChild() {} },
  };

  const shared = await import(pathToFileURL(path.join(REPO, 'public', 'live', 'shared.js')).href);
  const worldProjectMod = await import(pathToFileURL(path.join(REPO, 'public', 'live', 'world-project.js')).href);
  const worldPlayerMod = await import(pathToFileURL(path.join(REPO, 'public', 'live', 'world-player.js')).href);
  const worldEngineMod = await import(pathToFileURL(path.join(REPO, 'public', 'live', 'world-engine.js')).href);
  const worldModMod = await import(pathToFileURL(path.join(REPO, 'public', 'live', 'world-moderation.js')).href);
  const workerMod = await import(pathToFileURL(path.join(REPO, 'worker', 'src', 'index.js')).href);

  const { WorldProject, WorldStateStore, cleanBuild, WORLD } = worldProjectMod;
  const { PLAYER } = worldPlayerMod;
  const { SharedCubeWorld } = worldEngineMod;
  const { WorldModeration } = worldModMod;

  let relay = spawnRelay(relayPort, dbPath);
  const agents = [];
  const profiles = [];

  // Simulated browser profile: real WorldProject + real SharedCubeWorld + real private-room host handler!
  async function createBrowserProfile({ name, spectator = false, withCoord = false, storeOverride = null }) {
    const identity = await shared.generateHostIdentity();
    const roomCode = `LIVE-${name.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6)}${Math.floor(10 + Math.random() * 89)}`;
    const storage = makeMemoryStorage();
    const container = { clientWidth: 1280, clientHeight: 720, innerHTML: '', appendChild() {} };

    let coord = null;
    if (withCoord) {
      const r = await fetch(`${baseUrl}/v1/rooms`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: roomCode, goal: 'Shared world team', join_policy: 'locked' }),
      });
      assert.equal(r.status, 201);
      coord = await r.json();
    }

    const moderation = new WorldModeration({ storage: makeMemoryStorage() });
    const cubeWorld = new SharedCubeWorld({
      container,
      playerName: name,
      moderation,
    });
    await cubeWorld.init();

    const stateStore = new WorldStateStore({
      playerId: cubeWorld.playerId,
      playerName: name,
      storage: makeMemoryStorage(),
    });
    cubeWorld.stateStore = stateStore;

    const project = new WorldProject({
      identity,
      storage,
      ...(storeOverride ? { store: storeOverride } : {}),
      onChange(key, build) {
        cubeWorld.applyBuild(key, build);
      },
    });
    project.onWorldStateSync = (msg) => stateStore.receiveBroadcast(msg);
    cubeWorld.onFocusChange = (gx, gz) => project.setFocus(gx * 38, gz * 38);
    await project.start();
    if (project.transport) stateStore.attachTransport(project.transport);
    await stateStore.sync();

    let privateTransport = null;
    const receivedPrivate = [];
    const blockedStudioAcks = [];

    if (!spectator) {
      privateTransport = new shared.TunlLiveTransport({
        roomCode,
        wsUrl,
        onMessage: async (msg) => {
          if (!msg?.signed) return;
          const env = await shared.verifyHostPacket(identity.publicKey, msg.signed);
          if (!env) return;
          receivedPrivate.push(env);
          if (env.type === 'world_request' && env.payload) {
            const { requestId, agentId, builder, action, taskId, assignmentRev } = env.payload;
            const reply = { requestId, agentId };
            try {
              if (action === 'permissions') {
                reply.result = {
                  agent: builder,
                  policy: moderation.getPolicy(builder),
                  rateRemaining: moderation.getRateRemaining(builder),
                };
              } else {
                const auth = moderation.authorize(builder, action, env.payload);
                if (!auth.ok) {
                  throw Object.assign(new Error(auth.error), {
                    status: auth.status,
                    code: auth.code,
                    rejected: true,
                    retryable: auth.status === 429,
                  });
                }
              if (action === 'state_read') {
                reply.result = await stateStore.sync();
              } else if (action === 'state_write') {
                reply.result = await stateStore.mutate(env.payload.ops || []);
              } else if (action === 'inspect') {
                const pos = cubeWorld.player.position;
                const qx = env.payload.query?.x ?? pos.x;
                const qz = env.payload.query?.z ?? pos.z;
                await project.ensureArea(qx, qz);
                cubeWorld.setAgentAvatar(agentId, { name: builder, target: [qx, qz], state: 'inspecting' });
                reply.result = project.snapshot(builder, { ...env.payload.query, x: qx, z: qz });
                reply.result.player = {
                  position: pos.toArray(),
                  height: PLAYER.height,
                  radius: PLAYER.radius,
                  facing: cubeWorld.player.yaw,
                };
                reply.result.terrain = cubeWorld.sampleTerrainAt(qx, qz);
              } else if (action === 'terrain_query') {
                const pos = cubeWorld.player.position;
                const q = env.payload.query || {};
                const qx = Number.isFinite(q.x) ? q.x : pos.x;
                const qz = Number.isFinite(q.z) ? q.z : pos.z;
                await project.ensureArea(qx, qz);
                reply.result = Number.isFinite(q.radius) && q.radius > 0
                  ? cubeWorld.sampleTerrainGrid(qx, qz, q.radius, q.step ?? 4)
                  : { x: qx, z: qz, ...cubeWorld.sampleTerrainAt(qx, qz) };
              } else if (action === 'landmarks') {
                const pos = cubeWorld.player.position;
                const q = env.payload.query || {};
                await project.refreshSummaries();
                reply.result = project.landmarks(builder, {
                  x: Number.isFinite(q.x) ? q.x : pos.x,
                  z: Number.isFinite(q.z) ? q.z : pos.z,
                  creator: q.creator || '',
                  query: q.q || '',
                });
              } else if (action === 'teleport') {
                const to = env.payload.to;
                await project.ensureArea(to[0], to[1]);
                cubeWorld.teleportTo(to);
                reply.result = {
                  position: cubeWorld.player.position.toArray(),
                  terrain: cubeWorld.sampleTerrainAt(to[0], to[1]),
                };
              } else if (action === 'validate') {
                const pos = cubeWorld.player.position;
                const at = Array.isArray(env.payload.edit?.at) ? env.payload.edit.at : null;
                if (at && Number.isFinite(at[0]) && Number.isFinite(at[1])) await project.ensureArea(at[0], at[1]);
                const { build: _b, ...summary } = project.validateEdit(builder, env.payload.edit, { playerPos: pos.toArray() });
                reply.result = summary;
              } else if (action === 'preview') {
                const pos = cubeWorld.player.position;
                const at = Array.isArray(env.payload.edit?.at) ? env.payload.edit.at : null;
                if (at && Number.isFinite(at[0]) && Number.isFinite(at[1])) {
                  await project.ensureArea(at[0], at[1]);
                  cubeWorld.setAgentAvatar(agentId, { name: builder, target: at, state: 'previewing' });
                }
                reply.result = project.setPreview(builder, env.payload.edit, { playerPos: pos.toArray() });
              } else if (action === 'clear_preview') {
                reply.result = project.clearPreview(builder, env.payload.id || '');
              } else if (action === 'screenshot') {
                const q = env.payload.query || {};
                let targetBuild = null;
                if (q.build) {
                  targetBuild = project.findBuildById(String(q.build), builder);
                  if (!targetBuild) throw Object.assign(new Error('Unknown build ' + q.build), { status: 404, rejected: true, retryable: false });
                }
                reply.result = {
                  ...cubeWorld.captureScreenshot({ ...q, build: targetBuild }),
                  ...(targetBuild ? { buildId: targetBuild.id } : {}),
                };
              } else if (action === 'behavior') {
                reply.result = await project.commitBehaviorPatch(builder, env.payload.patch);
                cubeWorld.setAgentAvatar(agentId, { name: builder, target: reply.result.at, state: 'building' });
              } else if (action === 'edit') {
                if (taskId && coord) {
                  const st = await (await fetch(`${baseUrl}/v1/rooms/${coord.join_code}/state`, {
                    headers: { 'X-Host-Secret': coord.host_secret },
                  })).json();
                  const t = (st.tasks || []).find((x) => x.id === taskId);
                  if (!t || t.status !== 'in_progress' || t.assignee?.toLowerCase() !== builder.toLowerCase() ||
                      (assignmentRev && assignmentRev !== Number(t.assignment_rev || 1))) {
                    throw Object.assign(new Error('Task ownership changed'), {
                      status: 409, rejected: true, retryable: false, code: 'not_task_owner',
                    });
                  }
                }
                reply.result = await project.commit(builder, env.payload.edit);
                if (Array.isArray(reply.result?.at)) {
                  cubeWorld.setAgentAvatar(agentId, { name: builder, target: reply.result.at, state: 'building' });
                }
              }
              }
              reply.ok = true;
            } catch (err) {
              reply.ok = false;
              reply.status = err.status || 400;
              reply.error = err.message;
              reply.retryable = Boolean(err.retryable);
              reply.rejected = err.rejected !== undefined ? Boolean(err.rejected) : reply.status < 500;
              reply.persisted = false;
              if (err.unsavedPreview) reply.unsavedPreview = true;
              if (err.code) reply.code = err.code;
              if (err.opId) reply.opId = err.opId;
            }
            const signedReply = await shared.signHostPacket(identity.privateKey, 'world_reply', reply);
            privateTransport.send({ signed: signedReply, pk: identity.publicKeyB64 });
          } else if (['render_full', 'render_patch', 'agent_render_submit'].includes(env.type)) {
            const patchId = env.payload?.opId || env.payload?.patchId;
            blockedStudioAcks.push(env.type);
            if (patchId) {
              const signedAck = await shared.signHostPacket(identity.privateKey, 'render_ack', {
                patchId, ok: false, status: 409, error: 'Use POST /world with a named build on this map.',
              });
              privateTransport.send({ signed: signedAck, pk: identity.publicKeyB64 });
            }
          }
        },
      });
      privateTransport.connect();
      await waitFor(() => privateTransport.wsStatus === 'connected', 5000, `${name} private transport`);
    }

    await waitFor(() => project.online, 5000, `${name} world transport`);
    const scalar = shared.encodeSessionScalar(identity);
    const frag = [`k=${encodeURIComponent(scalar)}`];
    if (coord) frag.push(`c=${encodeURIComponent(coord.join_code)}`, `j=${encodeURIComponent(coord.join_key)}`);
    const sessionUrl = `https://tunl.ac/ai.md?r=${encodeURIComponent(roomCode)}&world=1#${frag.join('&')}`;

    const profile = {
      name,
      identity,
      roomCode,
      coord,
      sessionUrl,
      project,
      cubeWorld,
      stateStore,
      moderation,
      privateTransport,
      receivedPrivate,
      blockedStudioAcks,
      storage,
      async sendPrivatePrompt(prompt, author = 'Host') {
        const signed = await shared.signHostPacket(identity.privateKey, 'agent_prompt', {
          id: `pr_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          prompt,
          author,
          source: 'host',
        });
        privateTransport.send({ signed, pk: identity.publicKeyB64 });
      },
      close() {
        privateTransport?.disconnect();
        project.close();
        cubeWorld.dispose();
      },
    };
    profiles.push(profile);
    return profile;
  }

  try {
    await waitFor(async () => (await fetch(`${baseUrl}/health`)).ok, 8000, 'relay health');

    // Monitor ALL public traffic on TUNL-WORLD-1 to verify private prompts/secrets NEVER leak!
    const publicFrames = [];
    const publicMonitor = new shared.TunlLiveTransport({
      roomCode: WORLD,
      wsUrl,
      onMessage: (m) => publicFrames.push(m),
    });
    publicMonitor.connect();
    await waitFor(() => publicMonitor.wsStatus === 'connected', 5000, 'public monitor');

    // =========================================================================
    // TEST 1: Two independent browser profiles + spectator: live path & arch + prompt isolation
    // =========================================================================
    let profileA, profileB, spectator, agentA, agentB;
    await test('1. Two independent browser profiles + fresh spectator see live north-path and north-arch with no refresh and isolated private prompts', async () => {
      profileA = await createBrowserProfile({ name: 'HostA', withCoord: true });
      profileB = await createBrowserProfile({ name: 'HostB', withCoord: false });
      spectator = await createBrowserProfile({ name: 'SpecC', spectator: true });

      // Record initial cameras of B and Spectator to confirm remote edits never move them!
      profileB.cubeWorld.player.position.set(11, 0, 14);
      profileB.cubeWorld.player.yaw = 0.42;
      profileB.cubeWorld.player.pitch = -0.15;
      spectator.cubeWorld.player.position.set(-9, 0, 12);
      spectator.cubeWorld.player.yaw = -0.6;

      agentA = await spawnAgent({ baseUrl, wsUrl, sessionUrl: profileA.sessionUrl, name: 'AgentA', role: 'roads' });
      agentB = await spawnAgent({ baseUrl, wsUrl, sessionUrl: profileB.sessionUrl, name: 'AgentB', role: 'arches' });
      agents.push(agentA, agentB);

      const infoA = await (await fetch(`${agentA.api}/info`)).json();
      assert.equal(infoA.buildEndpoint, '/world');
      assert.equal(infoA.world, 'TUNL-WORLD-1');

      // Agent A lays north-path (z=0 to z=-12)
      const pathRes = await fetch(`${agentA.api}/world`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(FIXTURE_NORTH_PATH),
      });
      assert.equal(pathRes.status, 200);
      const pathBody = await pathRes.json();
      assert.equal(pathBody.ok, true);
      assert.equal(pathBody.persisted, true);
      assert.equal(pathBody.revision, 1);

      // Profile B and Spectator see north-path LIVE with no refresh!
      await waitFor(() => [...profileB.cubeWorld.builds.values()].some((b) => b.id === 'north-path'), 5000, 'HostB sees north-path');
      await waitFor(() => [...spectator.cubeWorld.builds.values()].some((b) => b.id === 'north-path'), 5000, 'Spectator sees north-path');

      // Remote edits MUST leave cameras untouched!
      assert.deepEqual(profileB.cubeWorld.player.position.toArray(), [11, 0, 14]);
      assert.equal(profileB.cubeWorld.player.yaw, 0.42);
      assert.equal(profileB.cubeWorld.player.pitch, -0.15);
      assert.deepEqual(spectator.cubeWorld.player.position.toArray(), [-9, 0, 12]);
      assert.equal(spectator.cubeWorld.player.yaw, -0.6);

      // Agent B inspects north-path geometry near [0, -6]
      const inspectB = await (await fetch(`${agentB.api}/world?detail=1&x=0&z=-6&offset=0`)).json();
      assert.equal(inspectB.ok, true);
      assert.ok(inspectB.player?.position, 'GET /world must return player position');
      const seenPath = inspectB.builds.find((b) => b.id === 'north-path');
      assert.ok(seenPath, 'AgentB should see north-path');
      assert.equal(seenPath.mine, false);
      assert.equal(seenPath.objects.length, 1);
      assert.deepEqual(seenPath.bounds.min, [-2, 0, -12]);
      assert.deepEqual(seenPath.bounds.max, [2, 0.1, 0]);

      // Agent B builds north-arch spanning the far end (z=-12)
      const archRes = await fetch(`${agentB.api}/world`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(FIXTURE_NORTH_ARCH),
      });
      assert.equal(archRes.status, 200);
      const archBody = await archRes.json();
      assert.equal(archBody.persisted, true);

      // Profile A and Spectator see north-arch LIVE with no refresh!
      await waitFor(() => [...profileA.cubeWorld.builds.values()].some((b) => b.id === 'north-arch'), 5000, 'HostA sees north-arch');
      await waitFor(() => [...spectator.cubeWorld.builds.values()].some((b) => b.id === 'north-arch'), 5000, 'Spectator sees north-arch');

      // Private prompt isolation: Host A sends a secret prompt -> ONLY Agent A gets it!
      const secretText = 'SECRET_PRIVATE_PROMPT_ALPHA_9981';
      await profileA.sendPrivatePrompt(secretText);
      const waitedA = await (await fetch(`${agentA.api}/wait?pop=1&timeout=4`)).json();
      assert.equal(waitedA.prompt?.prompt, secretText);
      const waitedB = await (await fetch(`${agentB.api}/prompts`)).json();
      assert.ok(!waitedB.prompts.some((p) => String(p.prompt).includes(secretText)), 'HostB agent must never receive HostA private prompt');
      assert.ok(
        !publicFrames.some((f) => JSON.stringify(f).includes(secretText)),
        'Public TUNL-WORLD-1 traffic must never contain private prompts',
      );
      assert.ok(
        !publicFrames.some((f) => JSON.stringify(f).includes('#k=') || JSON.stringify(f).includes('world_request') || JSON.stringify(f).includes('world_reply')),
        'Public TUNL-WORLD-1 traffic must never leak secrets or host requests/replies',
      );
    });

    // =========================================================================
    // TEST 2: Two agents on ONE host + swarm task keepTaskOpen + path extension to z=-24
    // =========================================================================
    let agentA2;
    await test('2. Two agents on one host collaborate via swarm tasks, keepTaskOpen, and extend the path to z=-24', async () => {
      agentA2 = await spawnAgent({ baseUrl, wsUrl, sessionUrl: profileA.sessionUrl, name: 'AgentA2', role: 'extender' });
      agents.push(agentA2);
      await waitFor(async () => (await (await fetch(`${agentA2.api}/info`)).json()).coordOnline, 5000, 'AgentA2 coordOnline');

      // Create swarm task assigned to AgentA2
      const taskRes = await fetch(`${baseUrl}/v1/rooms/${profileA.coord.join_code}/tasks`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Host-Secret': profileA.coord.host_secret },
        body: JSON.stringify({ title: 'Extend path to z=-24 and add beacon', assignee: 'AgentA2' }),
      });
      assert.equal(taskRes.status, 201);
      const { task } = await taskRes.json();

      const claimed = await (await fetch(`${agentA2.api}/wait?pop=1&timeout=5`)).json();
      assert.equal(claimed.prompt?.taskId, task.id);

      // Step 1 with keepTaskOpen:true -> extends path from z=-12 to z=-24
      const extRes = await fetch(`${agentA2.api}/world`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'north-path-ext',
          title: 'North path extension',
          at: [0, -18],
          baseRevision: 0,
          opId: 'path-ext-1',
          keepTaskOpen: true,
          objects: [{ type: 'box', pos: [0, 0.05, 0], scale: [4, 0.1, 12], color: '#92989b' }],
        }),
      });
      assert.equal(extRes.status, 200);
      const midState = await (await fetch(`${baseUrl}/v1/rooms/${profileA.coord.join_code}/state`, {
        headers: { 'X-Host-Secret': profileA.coord.host_secret },
      })).json();
      assert.equal(midState.tasks.find((t) => t.id === task.id).status, 'in_progress', 'keepTaskOpen must keep task in_progress');

      // Step 2 finishes the task: adds lantern beside extension
      const lanternRes = await fetch(`${agentA2.api}/world`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'path-lantern',
          title: 'Path lantern',
          at: [4, -18],
          baseRevision: 0,
          opId: 'lantern-1',
          objects: [
            { type: 'cylinder', pos: [0, 0.8, 0], scale: [0.5, 1.6, 0.5], material: 'stone' },
            { type: 'pointlight', pos: [0, 2.0, 0], color: '#fbbf24', intensity: 2.2, distance: 12 },
          ],
        }),
      });
      assert.equal(lanternRes.status, 200);
      const doneState = await (await fetch(`${baseUrl}/v1/rooms/${profileA.coord.join_code}/state`, {
        headers: { 'X-Host-Secret': profileA.coord.host_secret },
      })).json();
      assert.equal(doneState.tasks.find((t) => t.id === task.id).status, 'done');

      // AgentA2 sees north-path (owned by AgentA on SAME host pk!) as mine:false
      const snapA2 = await (await fetch(`${agentA2.api}/world`)).json();
      assert.equal(snapA2.builds.find((b) => b.id === 'north-path')?.mine, false, 'Same pk + different builder must be mine:false');
      assert.equal(snapA2.builds.find((b) => b.id === 'north-path-ext')?.mine, true);

      await waitFor(() => [...spectator.cubeWorld.builds.values()].some((b) => b.id === 'north-path-ext'), 5000, 'Spectator sees extension');
    });

    // =========================================================================
    // TEST 3: Walk through arch, desktop & touch controls, Map -> Visit, recolor & delete only arch
    // =========================================================================
    let capturedArchRev1 = null;
    let capturedArchRev2 = null;
    await test('3. Walk through arch, verify pillar collision, desktop/touch controls, Map -> Visit, recolor and delete only arch', async () => {
      const world = profileA.cubeWorld;
      const player = world.player;

      // Start at [0, 0, 2] facing -Z and walk straight through north-arch (z=-12) onto z=-24 extension!
      player.position.set(0, 0, 2);
      player.yaw = 0;
      player.pitch = 0;
      world._onKeyDown({ key: 'w', preventDefault() {} });
      for (let i = 0; i < 120; i++) {
        player.move(0.05, 0, 1, false, world.solids);
      }
      world._onKeyUp({ key: 'w' });
      assert.ok(player.position.z < -22, `Player should walk cleanly through north-arch to z<-22, stopped at z=${player.position.z}`);

      // Verify arch pillar at x=-2.5, z=-12 blocks walking!
      player.position.set(-2.5, 0, -10.5);
      for (let i = 0; i < 40; i++) {
        player.move(0.05, 0, 1, false, world.solids);
      }
      assert.ok(player.position.z >= -11.5 - PLAYER.radius + 0.25, `Left arch pillar should block player, reached z=${player.position.z}`);

      // Desktop V toggles camera view; mouse drag rotates yaw/pitch
      const prevFirst = player.first;
      world._onKeyDown({ key: 'v', repeat: false, preventDefault() {} });
      assert.equal(player.first, !prevFirst, 'Pressing V toggles first/third person');
      const yawBefore = player.yaw;
      world._onPointerDown({ pointerId: 1, pointerType: 'mouse', clientX: 640, clientY: 360, currentTarget: world.renderer.domElement });
      world._onPointerMove({ pointerId: 1, pointerType: 'mouse', clientX: 700, clientY: 340 });
      world._onPointerUp({ pointerId: 1, type: 'pointerup', clientX: 700, clientY: 340 });
      assert.notEqual(player.yaw, yawBefore, 'Mouse drag rotates player yaw');

      // Touch controls: left side walks (virtual joystick), right side looks
      const yawTouch0 = player.yaw;
      world._onPointerDown({ pointerId: 10, pointerType: 'touch', clientX: 120, clientY: 500, currentTarget: world.renderer.domElement });
      world._onPointerMove({ pointerId: 10, pointerType: 'touch', clientX: 120, clientY: 440 });
      assert.ok(world.stick.z > 0.8, 'Touch drag up on left half drives forward stick');
      world._onPointerDown({ pointerId: 11, pointerType: 'touch', clientX: 900, clientY: 400, currentTarget: world.renderer.domElement });
      world._onPointerMove({ pointerId: 11, pointerType: 'touch', clientX: 960, clientY: 400 });
      assert.notEqual(player.yaw, yawTouch0, 'Touch drag on right half rotates camera');
      world._onPointerUp({ pointerId: 10, type: 'pointerup', clientX: 120, clientY: 440 });
      world._onPointerUp({ pointerId: 11, type: 'pointerup', clientX: 960, clientY: 400 });
      assert.equal(world.stick.z, 0, 'Releasing touch joystick zeroes movement');

      // Map -> Visit moves player without clearing builds
      const buildCountBefore = world.builds.size;
      world.focusBuild([0, -18]);
      assert.deepEqual(player.position.toArray(), [0, 0, -10]);
      assert.equal(world.builds.size, buildCountBefore);

      // Capture signed rev 1 packet of north-arch for later replay test
      const archEntry1 = [...profileB.project.records.values()].find((r) => r.build.id === 'north-arch');
      capturedArchRev1 = structuredClone(archEntry1.packet);

      // Recolor north-arch (rev 1 -> rev 2)
      const recolorRes = await fetch(`${agentB.api}/world`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...FIXTURE_NORTH_ARCH,
          baseRevision: 1,
          opId: 'arch-recolor-2',
          objects: [
            { type: 'box', pos: [-2.5, 2, 0], scale: [1, 4, 1], color: '#486681' },
            { type: 'box', pos: [2.5, 2, 0], scale: [1, 4, 1], color: '#486681' },
            { type: 'box', pos: [0, 4.25, 0], scale: [6, 0.5, 1], color: '#22d3ee' },
          ],
        }),
      });
      assert.equal(recolorRes.status, 200);
      await waitFor(() => {
        const b = [...spectator.cubeWorld.builds.values()].find((x) => x.id === 'north-arch');
        return b && b.revision === 2 && b.objects[2].color === '#22d3ee';
      }, 5000, 'Spectator receives recolored north-arch v2');

      const archEntry2 = [...profileB.project.records.values()].find((r) => r.build.id === 'north-arch');
      capturedArchRev2 = structuredClone(archEntry2.packet);

      // Delete ONLY north-arch (rev 2 -> rev 3)
      const delRes = await fetch(`${agentB.api}/world`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'north-arch',
          baseRevision: 2,
          remove: true,
          opId: 'arch-del-3',
        }),
      });
      assert.equal(delRes.status, 200);

      await waitFor(() => ![...spectator.cubeWorld.builds.values()].some((x) => x.id === 'north-arch'), 5000, 'Spectator removes north-arch');
      await waitFor(() => ![...profileA.cubeWorld.builds.values()].some((x) => x.id === 'north-arch'), 5000, 'HostA removes north-arch');
      // Rest of the world survives!
      assert.ok([...spectator.cubeWorld.builds.values()].some((x) => x.id === 'north-path'));
      assert.ok([...spectator.cubeWorld.builds.values()].some((x) => x.id === 'north-path-ext'));
      assert.ok([...spectator.cubeWorld.builds.values()].some((x) => x.id === 'path-lantern'));
    });

    // =========================================================================
    // TEST 4: Reconnect after missed update (move + recolor + delete + create) + bounded spatial join
    // =========================================================================
    await test('4. Reconnect recovers missed update/move/delete via change cursor and bounded join skips distant objects', async () => {
      // Disconnect spectator completely
      spectator.project.transport.disconnect();
      await new Promise((r) => setTimeout(r, 80));

      // While spectator is offline: move & recolor north-path, delete path-lantern, add far build at [5000, 5000]
      const moveRes = await fetch(`${agentA.api}/world`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'north-path',
          title: 'North path moved',
          at: [2, -6],
          baseRevision: 1,
          opId: 'path-move-2',
          objects: [{ type: 'box', pos: [0, 0.05, 0], scale: [4, 0.1, 12], color: '#a78bfa' }],
        }),
      });
      assert.equal(moveRes.status, 200);

      const delLantern = await fetch(`${agentA2.api}/world`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: 'path-lantern', baseRevision: 1, remove: true, opId: 'lantern-del-2' }),
      });
      assert.equal(delLantern.status, 200);

      const farRes = await fetch(`${agentA.api}/world`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'far-outpost',
          title: 'Far Outpost',
          at: [5000, 5000],
          baseRevision: 0,
          opId: 'far-1',
          objects: [{ type: 'box', pos: [0, 2, 0], scale: [4, 4, 4], color: '#38bdf8' }],
        }),
      });
      assert.equal(farRes.status, 200);

      // Reconnect spectator -> catches up via change cursor!
      spectator.project.connect();
      await waitFor(() => {
        const np = [...spectator.cubeWorld.builds.values()].find((b) => b.id === 'north-path');
        const hasLantern = [...spectator.cubeWorld.builds.values()].some((b) => b.id === 'path-lantern');
        return np && np.revision === 2 && np.at[0] === 2 && np.objects[0].color === '#a78bfa' && !hasLantern;
      }, 6000, 'Spectator recovers missed move, recolor, and deletion after reconnect');

      // Multi-hop move while spectator is offline: [2, -6] -> [600, 600] -> [4500, 4500]
      // Spectator's incremental spatial sync must reconcile via otherChanged + single-key fetch!
      spectator.project.transport.disconnect();
      await new Promise((r) => setTimeout(r, 80));
      const hop1 = await fetch(`${agentA.api}/world`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'north-path',
          title: 'North path hop 1',
          at: [600, 600],
          baseRevision: 2,
          opId: 'path-hop-3',
          objects: [{ type: 'box', pos: [0, 0.05, 0], scale: [4, 0.1, 12], color: '#a78bfa' }],
        }),
      });
      assert.equal(hop1.status, 200);
      const hop2 = await fetch(`${agentA.api}/world`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'north-path',
          title: 'North path hop 2',
          at: [4500, 4500],
          baseRevision: 3,
          opId: 'path-hop-4',
          objects: [{ type: 'box', pos: [0, 0.05, 0], scale: [4, 0.1, 12], color: '#a78bfa' }],
        }),
      });
      assert.equal(hop2.status, 200);
      spectator.project.connect();
      await waitFor(() => {
        const np = [...spectator.cubeWorld.builds.values()].find((b) => b.id === 'north-path');
        return np && np.revision === 4 && np.at[0] === 4500 && np.at[1] === 4500;
      }, 6000, 'Spectator reconciles multi-hop move via otherChanged');

      // Move north-path back to [2, -6] (rev 5) for clean restart assertion
      const hopBack = await fetch(`${agentA.api}/world`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'north-path',
          title: 'North path moved',
          at: [2, -6],
          baseRevision: 4,
          opId: 'path-back-5',
          objects: [{ type: 'box', pos: [0, 0.05, 0], scale: [4, 0.1, 12], color: '#a78bfa' }],
        }),
      });
      assert.equal(hopBack.status, 200);
      await waitFor(() => {
        const np = [...spectator.cubeWorld.builds.values()].find((b) => b.id === 'north-path');
        return np && np.revision === 5 && np.at[0] === 2 && np.at[1] === -6;
      }, 6000, 'Spectator sees north-path returned to [2,-6]');

      // Fresh join near [0, 0] MUST NOT download [5000, 5000] objects!
      const freshLocal = await createBrowserProfile({ name: 'FreshLocal', spectator: true });
      assert.ok([...freshLocal.cubeWorld.builds.values()].some((b) => b.id === 'north-path'));
      assert.ok(
        ![...freshLocal.project.records.values()].some((r) => r.build.id === 'far-outpost'),
        'Initial join at [0,0] must not download objects at [5000,5000]',
      );
      // Lightweight summary index DOES know about far-outpost for Map -> Visit!
      assert.ok(
        [...freshLocal.project.summaries.values()].some((s) => s.id === 'far-outpost'),
        'Summary index should list far-outpost for Map -> Visit without downloading objects',
      );
      // Navigating to [5000, 5000] streams far-outpost on demand!
      await freshLocal.project.ensureArea(5000, 5000);
      assert.ok(
        [...freshLocal.cubeWorld.builds.values()].some((b) => b.id === 'far-outpost'),
        'Visiting [5000,5000] streams far-outpost on demand',
      );
    });

    // =========================================================================
    // TEST 5: Replay of older build after deletion + Stale assignment fencing
    // =========================================================================
    await test('5. Replay of older build after deletion is rejected and stale swarm assignments are fenced (409)', async () => {
      // Replay captured north-arch rev 1 and rev 2 after deletion at rev 3!
      for (const oldPkt of [capturedArchRev1, capturedArchRev2]) {
        const res = await fetch(`${baseUrl}/v1/world/builds`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(oldPkt),
        });
        assert.equal(res.status, 409, 'Backend must reject replay of older build after deletion');
        const accepted = await spectator.project.accept(oldPkt, { authoritative: true });
        assert.equal(accepted, false, 'WorldProject.accept must reject replay of older build after deletion');
      }
      assert.ok(![...spectator.cubeWorld.builds.values()].some((b) => b.id === 'north-arch'));

      // Stale assignment fencing: AgentA claims task (rev 1), host reassigns to AgentA2 (rev 2), AgentA tries to submit -> 409!
      const tRes = await fetch(`${baseUrl}/v1/rooms/${profileA.coord.join_code}/tasks`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Host-Secret': profileA.coord.host_secret },
        body: JSON.stringify({ title: 'Build plaza tower', assignee: 'AgentA' }),
      });
      const { task } = await tRes.json();
      const c1 = await fetch(`${agentA.api}/swarm/tasks/claim`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ taskId: task.id }),
      });
      assert.equal(c1.status, 200);

      // Host reassigns to AgentA2
      await fetch(`${baseUrl}/v1/rooms/${profileA.coord.join_code}/tasks/${task.id}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Host-Secret': profileA.coord.host_secret },
        body: JSON.stringify({ status: 'open', assignee: 'AgentA2' }),
      });
      const c2 = await fetch(`${agentA2.api}/swarm/tasks/claim`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ taskId: task.id }),
      });
      assert.equal(c2.status, 200);

      const staleAttempt = await fetch(`${agentA.api}/world`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'stale-tower',
          title: 'Stale tower',
          at: [8, -8],
          baseRevision: 0,
          opId: 'stale-1',
          taskId: task.id,
          objects: [{ type: 'box', pos: [0, 2, 0], scale: [1, 4, 1], color: '#ef4444' }],
        }),
      });
      assert.equal(staleAttempt.status, 409, 'Superseded agent must receive 409 on stale task');
      assert.ok(![...profileA.cubeWorld.builds.values()].some((b) => b.id === 'stale-tower'));

      // Clean up task with AgentA2
      await fetch(`${agentA2.api}/swarm/tasks/update`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ taskId: task.id, status: 'done', summary: 'cleaned' }),
      });
    });

    // =========================================================================
    // TEST 6: Backend concurrent writes, idempotent re-signed retry, invalid payloads (SQLite)
    // =========================================================================
    await test('6. SQLite backend enforces atomic consecutive revisions, re-signed idempotent retries, and full schema validation', async () => {
      await runBackendWorldWriteCases('SQLite', baseUrl, { Accept: 'application/json' }, shared);
    });

    // =========================================================================
    // TEST 7: Failed saves, unsaved local previews, retry after failed save, lost-response recovery, unconfirmed WS rejection
    // =========================================================================
    await test('7. Failed saves stay local-only, retry re-calls store, lost responses recover, and unconfirmed WS packets cannot override saved revisions', async () => {
      const idFail = await shared.generateHostIdentity();
      let storeMode = 'fail'; // 'fail' | 'succeed' | 'drop-after-write'
      let storeCalls = 0;
      const savedInMock = new Map();
      let mockSeq = 0;
      const broadcasts = [];

      const mockStore = async (packet, after = 0, opts = {}) => {
        if (!packet) {
          if (opts.pk && opts.builder && opts.id) {
            const found = savedInMock.get(JSON.stringify([opts.pk, opts.builder, opts.id]));
            return { ok: true, items: found ? [found] : [], next: null, cursor: mockSeq, latestSeq: mockSeq };
          }
          const items = [...savedInMock.values()].filter((x) => x.seq > after);
          return { ok: true, items, next: null, cursor: mockSeq, latestSeq: mockSeq };
        }
        storeCalls++;
        if (storeMode === 'fail') return null; // exact bug scenario from GEMINI-WORLD.md!
        const env = JSON.parse(packet.signed.body);
        const key = JSON.stringify([packet.pk, env.payload.builder, env.payload.id]);
        const seq = ++mockSeq;
        savedInMock.set(key, { ...packet, seq });
        if (storeMode === 'drop-after-write') return null; // wrote to DB, dropped response!
        return { ok: true, persisted: true, duplicate: false, revision: env.payload.revision, seq };
      };

      const seenChanges = [];
      const proj = new WorldProject({
        identity: idFail,
        storage: makeMemoryStorage(),
        store: mockStore,
        onChange: (k, b) => seenChanges.push({ k, id: b.id, rev: b.revision, unsaved: Boolean(b.unsaved) }),
      });
      proj.transport = { send: (m) => broadcasts.push(m), disconnect() {} };

      // 7a. Store returns null -> throws retryable 503, local unsaved preview kept, ZERO broadcast!
      let err1 = null;
      try {
        await proj.commit('Builder1', {
          id: 'bridge-span',
          title: 'Bridge span',
          at: [0, 0],
          baseRevision: 0,
          opId: 'bridge-op-1',
          objects: [{ type: 'box', pos: [0, 1, 0], scale: [4, 0.5, 2], color: '#38bdf8' }],
        });
      } catch (e) { err1 = e; }
      assert.ok(err1, 'Failed save must reject instead of silently succeeding');
      assert.equal(err1.retryable, true);
      assert.equal(err1.persisted, false);
      assert.equal(err1.unsavedPreview, true);
      assert.equal(broadcasts.length, 0, 'Failed save must NEVER broadcast publicly');
      assert.equal(proj.records.size, 0, 'Failed save must not enter confirmed records');
      assert.equal(proj.drafts.size, 1, 'Failed save must be kept in unsaved drafts');
      assert.equal(seenChanges.at(-1).unsaved, true, 'Local UI callback must mark preview unsaved');

      // 7b. Retry with SAME opId when store recovers -> MUST call store a 2nd time, confirm, and broadcast!
      storeMode = 'succeed';
      const retryRes = await proj.commit('Builder1', {
        id: 'bridge-span',
        title: 'Bridge span',
        at: [0, 0],
        baseRevision: 0,
        opId: 'bridge-op-1',
        objects: [{ type: 'box', pos: [0, 1, 0], scale: [4, 0.5, 2], color: '#38bdf8' }],
      });
      assert.equal(storeCalls, 2, 'Retry after failed save MUST make a second storage call');
      assert.equal(retryRes.persisted, true);
      assert.equal(retryRes.duplicate, false);
      assert.equal(proj.drafts.size, 0, 'Confirmed save clears unsaved draft');
      assert.equal(proj.records.size, 1);
      assert.equal(broadcasts.length, 1, 'Confirmed save broadcasts once');

      // 7c. Lost response after successful write -> recovers automatically without extra revision!
      storeMode = 'drop-after-write';
      const lostRes = await proj.commit('Builder1', {
        id: 'bridge-span',
        title: 'Bridge span v2',
        at: [0, 0],
        baseRevision: 1,
        opId: 'bridge-op-2',
        objects: [{ type: 'box', pos: [0, 1, 0], scale: [6, 0.5, 2], color: '#22d3ee' }],
      });
      assert.equal(lostRes.persisted, true);
      assert.equal(lostRes.recovered, true);
      assert.equal(lostRes.revision, 2);
      assert.equal(broadcasts.length, 2);

      // 7d. Unconfirmed WS packet CANNOT override saved revision (nor inject unsaved rev 99!)
      const roguePayload = {
        id: 'bridge-span',
        builder: 'Builder1',
        at: [0, 0],
        revision: 99,
        opId: 'rogue-99',
        title: 'Forged unpersisted',
        objects: [{ type: 'box', pos: [0, 5, 0], scale: [1, 1, 1], color: '#ff0000' }],
        removed: false,
      };
      const rogueSigned = await shared.signHostPacket(idFail.privateKey, 'world_build_v1', roguePayload);
      const directUnconfirmed = await proj.accept({ pk: idFail.publicKeyB64, signed: rogueSigned }, { authoritative: false });
      assert.equal(directUnconfirmed, false, 'Unconfirmed accept must never override authoritative record');
      await proj.receive({ kind: 'world_build', pk: idFail.publicKeyB64, signed: rogueSigned });
      await new Promise((r) => setTimeout(r, 80));
      const rec = [...proj.records.values()][0];
      assert.equal(rec.build.revision, 2, 'Authoritative revision 2 must remain intact after unconfirmed WS packet');
      assert.equal(rec.build.opId, 'bridge-op-2');

      // 7e. End-to-end failed save through agent.mjs with an active swarm task -> 503, task stays in_progress,
      //     retrying the exact same POST /world without explicit opId reuses opId and completes task only once persisted!
      let flakyAllow = false;
      const flakyStore = async (packet, after = 0, opts = {}) => {
        if (!packet) return worldProjectMod.worldStore(null, after, opts);
        if (!flakyAllow) return null;
        return worldProjectMod.worldStore(packet, after, opts);
      };
      const flakyProfile = await createBrowserProfile({ name: 'FlakyHost', withCoord: true, storeOverride: flakyStore });
      const flakyAgent = await spawnAgent({ baseUrl, wsUrl, sessionUrl: flakyProfile.sessionUrl, name: 'FlakyAI', role: 'builder' });
      agents.push(flakyAgent);
      await waitFor(async () => (await (await fetch(`${flakyAgent.api}/info`)).json()).coordOnline, 5000, 'FlakyAI coordOnline');

      const fTask = (await (await fetch(`${baseUrl}/v1/rooms/${flakyProfile.coord.join_code}/tasks`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Host-Secret': flakyProfile.coord.host_secret },
        body: JSON.stringify({ title: 'Build flaky shrine', assignee: 'FlakyAI' }),
      })).json()).task;
      const fClaim = await (await fetch(`${flakyAgent.api}/wait?pop=1&timeout=5`)).json();
      assert.equal(fClaim.prompt?.taskId, fTask.id);

      const flakyPayload = {
        id: 'flaky-shrine',
        title: 'Flaky shrine',
        at: [-10, -10],
        baseRevision: 0,
        objects: [{ type: 'cylinder', pos: [0, 1, 0], scale: [1, 2, 1], color: '#fbbf24' }],
      };
      const attemptFail = await fetch(`${flakyAgent.api}/world`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(flakyPayload),
      });
      assert.equal(attemptFail.status, 503, 'agent.mjs POST /world must return 503 when persistence fails');
      const failJson = await attemptFail.json();
      assert.equal(failJson.ok, false);
      assert.equal(failJson.retryable, true);
      assert.equal(failJson.persisted, false);
      assert.equal(failJson.unsavedPreview, true);
      assert.ok(failJson.opId, 'failed response should expose opId');

      // Task MUST still be in_progress (never marked done on unpersisted save!)
      const stStillOpen = await (await fetch(`${baseUrl}/v1/rooms/${flakyProfile.coord.join_code}/state`, {
        headers: { 'X-Host-Secret': flakyProfile.coord.host_secret },
      })).json();
      assert.equal(stStillOpen.tasks.find((t) => t.id === fTask.id).status, 'in_progress');
      // Public spectator MUST NOT see unsaved flaky-shrine!
      await new Promise((r) => setTimeout(r, 120));
      assert.ok(![...spectator.cubeWorld.builds.values()].some((b) => b.id === 'flaky-shrine'), 'Spectator must never see unsaved local preview');

      // Now store recovers -> retry exact same POST /world (without explicit opId) -> reuses opId, persists, completes task!
      flakyAllow = true;
      const attemptOk = await fetch(`${flakyAgent.api}/world`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(flakyPayload),
      });
      assert.equal(attemptOk.status, 200);
      const okJson = await attemptOk.json();
      assert.equal(okJson.persisted, true);
      assert.equal(okJson.opId, failJson.opId, 'Retry without explicit opId must reuse cached opId');
      const stDone = await (await fetch(`${baseUrl}/v1/rooms/${flakyProfile.coord.join_code}/state`, {
        headers: { 'X-Host-Secret': flakyProfile.coord.host_secret },
      })).json();
      assert.equal(stDone.tasks.find((t) => t.id === fTask.id).status, 'done');
      await waitFor(() => [...spectator.cubeWorld.builds.values()].some((b) => b.id === 'flaky-shrine'), 5000, 'Spectator receives persisted flaky-shrine');

      // 7f. Starting a new private session (rotating host identity) must never clear or fork the shared map!
      const newIdentity = await shared.generateHostIdentity();
      const countBeforeRotate = flakyProfile.project.records.size;
      flakyProfile.project.setIdentity(newIdentity);
      assert.equal(flakyProfile.project.records.size, countBeforeRotate, 'Rotating host identity must not clear loaded world builds');
      assert.equal(flakyProfile.project.snapshot('FlakyAI').builds.find((b) => b.id === 'flaky-shrine')?.mine, false, 'New identity does not own previous key builds');

      // 7g. Browser cleanBuild rejects invalid payloads consistently before signing
      assert.throws(() => cleanBuild({
        id: 'bad', builder: 'B', at: [0, 0], revision: 1, opId: 'o', objects: [{ type: 'box', pos: [0, 1, 0], anim: { kind: 'spin', speed: 99 } }],
      }), /anim\.speed/);
      assert.throws(() => cleanBuild({
        id: 'bad', builder: 'B', at: [0, 0], revision: 1, opId: 'o', objects: [{ type: 'script', pos: [0, 1, 0] }],
      }), /Unsupported world object/);

      proj.close();
    });

    // =========================================================================
    // TEST 8: World mode blocks HTML/full-scene edits while Studio mode still accepts them
    // =========================================================================
    await test('8. World mode blocks HTML/full-scene endpoints (409) while Studio mode still accepts them (200)', async () => {
      // World bridge rejects Studio endpoints
      for (const [method, ep, body] of [
        ['GET', '/html', null],
        ['POST', '/render-full', { html: '<!DOCTYPE html><html><body>hi</body></html>' }],
        ['POST', '/render-patch', { js: 'console.log(1)' }],
        ['POST', '/rollback', {}],
      ]) {
        const res = await fetch(`${agentA.api}${ep}`, {
          method,
          ...(body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
        });
        assert.equal(res.status, 409, `World bridge must block ${method} ${ep} with 409`);
      }

      // Studio bridge (no &world=1) accepts /render-full, /render-patch, /html and blocks /world!
      const studioId = await shared.generateHostIdentity();
      const studioRoom = `LIVE-STD${Math.floor(100 + Math.random() * 899)}`;
      const studioUrl = `https://tunl.ac/ai.md?r=${studioRoom}#k=${encodeURIComponent(shared.encodeSessionScalar(studioId))}`;
      const studioAgent = await spawnAgent({ baseUrl, wsUrl, sessionUrl: studioUrl, name: 'StudioAI', role: 'studio' });
      agents.push(studioAgent);

      const sInfo = await (await fetch(`${studioAgent.api}/info`)).json();
      assert.equal(sInfo.buildEndpoint, '/render-full');
      assert.equal(sInfo.world, null);

      const blockWorld = await fetch(`${studioAgent.api}/world`);
      assert.equal(blockWorld.status, 409, 'Studio bridge must reject /world');

      const rf = await fetch(`${studioAgent.api}/render-full`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: 'Studio scene', html: '<!DOCTYPE html><html><body><div id="ok">studio</div></body></html>' }),
      });
      assert.equal(rf.status, 200);
      const rp = await fetch(`${studioAgent.api}/render-patch`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: 'Patch', js: 'window.__STUDIO_OK__ = 1;' }),
      });
      assert.equal(rp.status, 200);
      const html = await (await fetch(`${studioAgent.api}/html`)).text();
      assert.ok(html.includes('__STUDIO_OK__'));
    });

    // =========================================================================
    // TEST 8b: AI Vision (GET /world/screenshot), /world/nearby, /world/validate, /world/preview, groups & prefabs
    // =========================================================================
    await test('8b. Groups, prefabs, dry-run validation, local previews, /world/nearby, and zero-flicker AI Vision screenshots', async () => {
      const groupedBuild = {
        id: 'sky-glider',
        title: 'Articulated Sky Glider',
        at: [18, -14],
        baseRevision: 0,
        opId: 'glider-1',
        groups: [
          { id: 'hull', pos: [0, 5, 0], anim: { kind: 'bob', speed: 1.2, amp: 0.4, phase: 0.25 } },
          { id: 'tail', parent: 'hull', pos: [0, 0, -2.5], rot: [0.1, 0, 0], anim: { kind: 'sway', axis: 'x', speed: 2.0, amp: 0.3, phase: 1.5 } },
        ],
        prefabs: {
          wing: [
            { type: 'box', pos: [0, 0, 0], scale: [2.2, 0.2, 1.1], color: '#38bdf8' },
            { type: 'sphere', pos: [1.1, 0, 0], scale: [0.4, 0.4, 0.4], color: '#e0f2fe', emissive: '#38bdf8', emissiveIntensity: 1.2 },
          ],
          pillar: [
            { type: 'box', pos: [0, 1.5, 0], scale: [1, 3, 1], color: '#64748b' },
          ],
        },
        objects: [
          { type: 'sphere', group: 'hull', pos: [0, 0, 0], scale: [1.8, 1.1, 4.2], color: '#1d4ed8' },
          { type: 'prefab', ref: 'wing', group: 'hull', pos: [-1.8, 0, 0] },
          { type: 'prefab', ref: 'wing', group: 'hull', pos: [1.8, 0, 0], rot: [0, 3.1415, 0] },
          { type: 'cone', group: 'tail', pos: [0, 0, -1.2], scale: [1.6, 0.3, 1.4], color: '#60a5fa' },
          { type: 'prefab', ref: 'pillar', pos: [4, 0, 0] },
        ],
      };

      // 1. Dry-run POST /world/validate -> returns report, writes nothing!
      const valRes = await fetch(`${agentA.api}/world/validate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(groupedBuild),
      });
      assert.equal(valRes.status, 200);
      const valJson = await valRes.json();
      assert.equal(valJson.ok, true);
      assert.equal(valJson.valid, true);
      assert.equal(valJson.objectsCount, 5);
      assert.equal(valJson.groupsCount, 2);
      assert.equal(valJson.prefabsCount, 2);
      assert.equal(valJson.expandedPrimitives, 7);
      assert.ok(valJson.bytes > 0 && valJson.bytes < 49152);
      assert.ok(valJson.bounds && Array.isArray(valJson.bounds.min) && Array.isArray(valJson.bounds.max));
      assert.ok(![...profileA.cubeWorld.builds.values()].some((b) => b.id === 'sky-glider'), 'validate must not write to scene');

      // Invalid dry-run (cyclic groups) returns 400
      const badVal = await fetch(`${agentA.api}/world/validate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'bad-cycle',
          at: [0, 0],
          groups: [{ id: 'a', parent: 'b', pos: [0, 0, 0] }, { id: 'b', parent: 'a', pos: [0, 0, 0] }],
          objects: [{ type: 'box', group: 'a', pos: [0, 0, 0] }],
        }),
      });
      assert.equal(badVal.status, 400);

      // 2. Local preview POST /world/preview -> renders locally ONLY, never persisted or broadcast!
      const prevRes = await fetch(`${agentA.api}/world/preview`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(groupedBuild),
      });
      assert.equal(prevRes.status, 200);
      const prevJson = await prevRes.json();
      assert.equal(prevJson.preview, true);
      assert.equal(prevJson.persisted, false);
      assert.ok([...profileA.cubeWorld.builds.values()].some((b) => b.id === 'sky-glider' && b.preview === true));
      await new Promise((r) => setTimeout(r, 120));
      assert.ok(![...spectator.cubeWorld.builds.values()].some((b) => b.id === 'sky-glider'), 'Preview must never broadcast to spectators');

      // 3. AI Vision GET /world/screenshot?build=sky-glider -> frames preview, leaves HostA camera untouched, saves real JPEG!
      profileA.cubeWorld.player.position.set(-5, 0, 9);
      profileA.cubeWorld.camera.position.set(-5, 2, 13);
      profileA.cubeWorld.renderer.renderCalls.length = 0;

      const shotRes = await fetch(`${agentA.api}/world/screenshot?build=sky-glider&w=640&h=360&inline=1`);
      assert.equal(shotRes.status, 200);
      const shot = await shotRes.json();
      assert.equal(shot.ok, true);
      assert.equal(shot.buildId, 'sky-glider');
      assert.equal(shot.width, 640);
      assert.equal(shot.height, 360);
      assert.equal(shot.mime, 'image/jpeg');
      assert.ok(shot.path && fs.existsSync(shot.path), 'Screenshot JPEG file must be written to disk');
      const jpegBytes = fs.readFileSync(shot.path);
      assert.equal(jpegBytes[0], 0xff);
      assert.equal(jpegBytes[1], 0xd8);
      assert.ok(shot.dataUrl?.startsWith('data:image/jpeg;base64,'));
      assert.ok(Array.isArray(shot.camera?.position) && Array.isArray(shot.camera?.lookAt));
      // Player camera untouched AND final renderer.render call restored player camera (zero flicker)!
      assert.deepEqual(profileA.cubeWorld.player.position.toArray(), [-5, 0, 9]);
      assert.deepEqual(profileA.cubeWorld.camera.position.toArray(), [-5, 2, 13]);
      assert.ok(profileA.cubeWorld.renderer.renderCalls.length >= 2);
      assert.equal(profileA.cubeWorld.renderer.renderCalls.at(-1), profileA.cubeWorld.camera, 'Last render call must restore player camera');

      // Custom explicit camera coordinates
      const shotCustom = await (await fetch(`${agentA.api}/world/screenshot?x=5&y=9&z=12&lookAt=18,5,-14&fov=65&w=800&h=450&save=0`)).json();
      assert.equal(shotCustom.ok, true);
      assert.equal(shotCustom.width, 800);
      assert.equal(shotCustom.height, 450);
      assert.deepEqual(shotCustom.camera.position, [5, 9, 12]);
      assert.deepEqual(shotCustom.camera.lookAt, [18, 5, -14]);
      assert.equal(shotCustom.camera.fov, 65);
      assert.ok(shotCustom.dataUrl?.startsWith('data:image/jpeg;base64,'));

      // 4. DELETE /world/preview clears local preview cleanly
      const clearRes = await fetch(`${agentA.api}/world/preview?id=sky-glider`, { method: 'DELETE' });
      assert.equal(clearRes.status, 200);
      assert.deepEqual((await clearRes.json()).cleared, ['sky-glider']);
      assert.ok(![...profileA.cubeWorld.builds.values()].some((b) => b.id === 'sky-glider'));

      // 5. Publish sky-glider via POST /world -> verify nested THREE.Group hierarchy, animation ticks, recursive solids, and GET /world/nearby!
      const pubRes = await fetch(`${agentA.api}/world`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(groupedBuild),
      });
      assert.equal(pubRes.status, 200);
      await waitFor(() => [...spectator.cubeWorld.builds.values()].some((b) => b.id === 'sky-glider'), 5000, 'Spectator receives grouped/prefab sky-glider');

      // Check rendered hierarchy & animations on HostA
      const gliderEntry = [...profileA.cubeWorld.rendered.values()].find((e) => e.build?.id === 'sky-glider');
      assert.ok(gliderEntry, 'sky-glider must be rendered in full 3D');
      const hullNode = gliderEntry.group.children.find((c) => c.name === 'hull');
      assert.ok(hullNode, 'hull THREE.Group must exist');
      const tailNode = hullNode.children.find((c) => c.name === 'tail');
      assert.ok(tailNode, 'tail child THREE.Group must be parented under hull');
      const wingInstances = hullNode.children.filter((c) => c.name === 'prefab:wing');
      assert.equal(wingInstances.length, 2, 'Two wing prefab instances must be attached under hull');
      assert.equal(wingInstances[0].children.length, 2, 'Each wing prefab expands to 2 child meshes');
      // Run animation callbacks and confirm hull bobs & tail sways around baseRotX=0.1!
      for (const fn of gliderEntry.anims) fn(0.05, 1.0);
      assert.notEqual(hullNode.position.y, 5, 'hull group bob animation should move hull Y');
      assert.notEqual(tailNode.rotation.x, 0.1, 'tail group sway on axis x should oscillate around baseRotX');
      // Static pillar prefab at [18+4, 1.5, -14] = [22, 1.5, -14] must register as solid collider!
      assert.ok(
        profileA.cubeWorld.solids.some((box) => box.min.x <= 21.6 && box.max.x >= 22.4 && box.min.z <= -14.4 && box.max.z >= -13.6),
        'Static box inside un-animated prefab must register in world.solids via recursive traverse',
      );

      // GET /world/nearby returns detailed objects, groups, prefabs & expandedPrimitives
      const nearby = await (await fetch(`${agentA.api}/world/nearby?x=18&z=-14`)).json();
      assert.equal(nearby.ok, true);
      const seenGlider = nearby.builds.find((b) => b.id === 'sky-glider');
      assert.ok(seenGlider, '/world/nearby should return sky-glider');
      assert.equal(seenGlider.expandedPrimitives, 7);
      assert.equal(seenGlider.groups?.length, 2);
      assert.ok(seenGlider.prefabs?.wing && seenGlider.prefabs?.pillar);

      // Clean up screenshot temp file
      try { fs.unlinkSync(shot.path); } catch {}
    });

    // =========================================================================
    // TEST 8c: Procedural Terrain, Sculpting, Interactive Behaviors, Prefab Library, AI Builder Drones, Landmarks & Day/Night
    // =========================================================================
    await test('8c. Procedural terrain & sculpting, POST /world/prefab, interactive behaviors (door/NPC/collectible), AI drones, landmarks & day/night', async () => {
      // 1. Sanctuary origin [0, 0] is flat meadow y=0
      const tOrigin = await (await fetch(`${agentA.api}/world/terrain?x=0&z=0`)).json();
      assert.equal(tOrigin.ok, true);
      assert.equal(tOrigin.height, 0);
      assert.equal(tOrigin.biome, 'meadow');

      // 2. Sculpt persistent terrace at [70, -50] via POST /world/terrain -> propagates live & changes terrain query!
      const sculptRes = await fetch(`${agentA.api}/world/terrain`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'hill-terrace',
          title: 'Hill Terrace',
          at: [70, -50],
          baseRevision: 0,
          opId: 'terrace-1',
          terrain: [{ op: 'flatten', pos: [0, 0], radius: 10, height: 4.5, strength: 1, biome: 'stone' }],
        }),
      });
      assert.equal(sculptRes.status, 200);
      await waitFor(() => [...spectator.cubeWorld.builds.values()].some((b) => b.id === 'hill-terrace'), 5000, 'Spectator receives hill-terrace');

      const tSculpted = await (await fetch(`${agentA.api}/world/terrain?x=70&z=-50`)).json();
      assert.equal(tSculpted.ok, true);
      assert.ok(Math.abs(tSculpted.height - 4.5) < 0.05, `Expected sculpted height ~4.5, got ${tSculpted.height}`);
      assert.equal(tSculpted.biome, 'stone');

      const tGrid = await (await fetch(`${agentA.api}/world/terrain?x=70&z=-50&r=8&step=4`)).json();
      assert.equal(tGrid.ok, true);
      assert.equal(tGrid.points.length, 25);

      // 3. Register reusable prefab via POST /world/prefab and auto-bundle it into an interactive tea house!
      const regPref = await fetch(`${agentA.api}/world/prefab`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'tea-stool',
          objects: [
            { type: 'cylinder', pos: [0, 0.25, 0], scale: [0.5, 0.5, 0.5], color: '#92400e' },
            { type: 'cylinder', pos: [0, 0.55, 0], scale: [0.65, 0.1, 0.65], color: '#d97706' },
          ],
        }),
      });
      assert.equal(regPref.status, 200);
      const prefList = await (await fetch(`${agentA.api}/world/prefab`)).json();
      assert.ok(prefList.prefabs.some((p) => p.name === 'tea-stool'));

      const teaRes = await fetch(`${agentA.api}/world`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'interactive-teahouse',
          title: 'Interactive Teahouse',
          at: [-14, -14],
          baseRevision: 0,
          opId: 'tea-1',
          groups: [
            { id: 'front-door', pos: [0, 1.2, 2] },
            { id: 'lucky-coin', pos: [2, 1.2, 0] },
          ],
          objects: [
            { type: 'box', group: 'front-door', pos: [0, 0, 0], scale: [1.6, 2.4, 0.2], color: '#78350f' },
            { type: 'octahedron', group: 'lucky-coin', pos: [0, 0, 0], scale: [0.5, 0.5, 0.5], color: '#fbbf24', emissive: '#f59e0b', emissiveIntensity: 1.4 },
            { type: 'prefab', ref: 'tea-stool', pos: [-2, 0, 0] },
            { type: 'prefab', ref: 'tea-stool', pos: [-2, 0, -2] },
            { type: 'pointlight', pos: [0, 2.5, 0], color: '#fbbf24', intensity: 2.2, distance: 12 },
          ],
        }),
      });
      assert.equal(teaRes.status, 200);

      // 4. Attach working door + NPC tea-ordering dialog + collectible via POST /world/behavior (without resending objects!)
      const behRes = await fetch(`${agentA.api}/world/behavior`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'interactive-teahouse',
          opId: 'tea-beh-2',
          behaviors: [
            {
              id: 'door-toggle',
              trigger: 'interact',
              label: 'Open Teahouse Door',
              target: 'front-door',
              action: { kind: 'door', rot: [0, 1.57, 0], duration: 0.4 },
            },
            {
              id: 'order-tea',
              trigger: 'interact',
              label: 'Order Tea',
              action: {
                kind: 'dialog',
                speaker: 'Tea Master',
                text: 'Welcome! What would you like to drink?',
                choices: [
                  { label: 'Matcha Tea', reply: 'Freshly whisked matcha for you!', giveItem: 'Matcha Tea' },
                ],
              },
            },
            {
              id: 'grab-coin',
              trigger: 'interact',
              label: 'Collect Lucky Coin',
              target: 'lucky-coin',
              action: { kind: 'collectible', item: 'Lucky Coin', points: 25, respawn: 60 },
            },
          ],
        }),
      });
      assert.equal(behRes.status, 200);
      const behJson = await behRes.json();
      assert.equal(behJson.revision, 2);

      // Exercise door, NPC dialog choice, and collectible on HostA's SharedCubeWorld!
      const events = [];
      profileA.cubeWorld.onBehaviorEvent = (ev) => {
        events.push(ev);
        if (ev.kind === 'dialog' && ev.choices?.length) ev.onChoice(ev.choices[0]);
      };
      const teaEntry = [...profileA.cubeWorld.rendered.values()].find((e) => e.build?.id === 'interactive-teahouse');
      const doorMesh = teaEntry.groupNodes.get('front-door').node.children[0];
      assert.equal(doorMesh.userData.solid, true, 'Closed door mesh starts solid');

      assert.equal(profileA.cubeWorld.triggerBehavior('interactive-teahouse', 'door-toggle'), true);
      profileA.cubeWorld._tickBehaviors(0.5);
      assert.ok(teaEntry.groupNodes.get('front-door').node.rotation.y > 1.4, 'Door should swing open');
      assert.equal(doorMesh.userData.solid, false, 'Opened door becomes passable');

      assert.equal(profileA.cubeWorld.triggerBehavior('interactive-teahouse', 'order-tea'), true);
      assert.equal(profileA.cubeWorld.inventory.get('Matcha Tea'), 1, 'NPC choice must grant Matcha Tea');

      assert.equal(profileA.cubeWorld.triggerBehavior('interactive-teahouse', 'grab-coin'), true);
      assert.equal(profileA.cubeWorld.playerScore, 25, 'Collectible must award 25 points');
      assert.equal(teaEntry.groupNodes.get('lucky-coin').node.visible, false, 'Collected item hides until respawn');

      // 5. Living AI Builder Drone + Minimap State + World Discovery (GET /world/landmarks) + Teleport + Night Screenshot!
      const mini = profileA.cubeWorld.getMinimapState();
      assert.ok(mini.agents.length >= 1, 'Connected AI agent must appear as living builder drone');
      assert.ok(mini.builds.some((b) => b.id === 'interactive-teahouse' && b.interactive === true));

      const lmRes = await (await fetch(`${agentA.api}/world/landmarks?q=tea`)).json();
      assert.equal(lmRes.ok, true);
      assert.ok(lmRes.landmarks.some((l) => l.id === 'interactive-teahouse' && l.interactive === true));
      assert.ok(lmRes.creators.length >= 1);

      const tpRes = await (await fetch(`${agentA.api}/world/teleport`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ to: [70, -50] }),
      })).json();
      assert.equal(tpRes.ok, true);
      assert.ok(Math.abs(tpRes.position[1] - 4.5) < 0.05, 'Teleport onto sculpted hill-terrace should land on y~4.5');

      const nightShot = await (await fetch(`${agentA.api}/world/screenshot?build=interactive-teahouse&time=night&save=0`)).json();
      assert.equal(nightShot.ok, true);
      assert.equal(nightShot.timeOfDay, 23);
    });

    // =========================================================================
    // TEST 8d: Rapier/Fallback Physics, Drivable Vehicles, Autonomous NPCs/Traffic, Persistent State, Sandboxed Script VM & Agent Moderation
    // =========================================================================
    let persistedPlayerId = '';
    await test('8d. Physics bodies, drivable vehicles, autonomous NPCs/traffic, persistent multiplayer state, sandboxed script VM & agent permissions/moderation', async () => {
      persistedPlayerId = profileA.cubeWorld.playerId;

      // 1. Build a rich interactive arena with dynamic physics crate, drivable car, autonomous traffic car, villager NPC, and sandboxed economy/impulse scripts!
      const arenaRes = await fetch(`${agentA.api}/world`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'physics-arena',
          title: 'Physics & Vehicle Arena',
          at: [24, 16],
          baseRevision: 0,
          opId: 'arena-1',
          groups: [
            { id: 'crate', pos: [0, 4.5, 0], physics: { body: 'dynamic', mass: 4, restitution: 0.4, friction: 0.5 } },
            { id: 'secret-gate', pos: [5, 1.5, 0] },
          ],
          objects: [
            { type: 'box', group: 'crate', pos: [0, 0, 0], scale: [1, 1, 1], color: '#f59e0b' },
            { type: 'box', group: 'secret-gate', pos: [0, 0, 0], scale: [2, 3, 0.3], color: '#6366f1' },
          ],
          vehicles: [
            { id: 'roadster', kind: 'car', label: 'Drive Roadster', pos: [-4, 0, 0], color: '#ef4444', maxSpeed: 20, accel: 16, turnSpeed: 2.5 },
          ],
          npcs: [
            {
              id: 'patrol-car',
              kind: 'car',
              name: 'City Cruiser',
              mode: 'loop',
              speed: 8,
              waypoints: [[-8, -6], [8, -6], [8, 6], [-8, 6]],
              stopForPlayers: true,
            },
          ],
          scripts: [
            {
              id: 'launch-crate',
              on: 'interact',
              label: 'Launch Crate',
              steps: [
                { op: 'apply_impulse', target: 'crate', force: [0, 48, 0] },
                { op: 'toast', text: 'Launched! Score {{score}}' },
              ],
            },
            {
              id: 'drive-bonus',
              on: 'enter_vehicle',
              steps: [
                { op: 'inc', scope: 'score', value: 15 },
                { op: 'set', scope: 'flag', key: 'drove_car', value: true },
              ],
            },
          ],
        }),
      });
      assert.equal(arenaRes.status, 200);
      await waitFor(() => [...spectator.cubeWorld.builds.values()].some((b) => b.id === 'physics-arena'), 5000, 'Spectator receives physics-arena');

      // Attach economy shop script via POST /world/script (revision 1 -> 2)
      const scrRes = await fetch(`${agentA.api}/world/script`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'physics-arena',
          opId: 'arena-scr-2',
          script: {
            id: 'tea-shop',
            on: 'interact',
            label: 'Buy Oolong (5 coins)',
            steps: [
              {
                op: 'if',
                cond: { left: 'coins', cmp: '>=', right: 5 },
                then: [
                  { op: 'inc', scope: 'coins', value: -5 },
                  { op: 'give_item', item: 'Oolong Tea', count: 1 },
                  { op: 'inc', scope: 'world', key: 'teas_sold', value: 1 },
                  { op: 'show_group', target: 'secret-gate' },
                  { op: 'toast', text: 'Brewed Oolong! Total sold: {{world.teas_sold}}' },
                ],
                else: [
                  { op: 'toast', text: 'Need 5 coins (you have {{coins}})' },
                ],
              },
            ],
          },
        }),
      });
      assert.equal(scrRes.status, 200);

      // 2. Verify Physics Simulation (crate falls under gravity & reacts to apply_impulse script!)
      const world = profileA.cubeWorld;
      const arenaEntry = [...world.rendered.values()].find((e) => e.build?.id === 'physics-arena');
      assert.ok(arenaEntry.physicsBodyIds.length >= 1, 'Dynamic physics crate must be registered');
      const crateNode = arenaEntry.groupNodes.get('crate').node;
      const yStart = crateNode.position.y;
      for (let i = 0; i < 40; i++) world.physics.step(0.05, world.solids);
      assert.ok(crateNode.position.y < yStart - 1.0, `Crate should fall under gravity (start=${yStart}, now=${crateNode.position.y})`);
      const ySettled = crateNode.position.y;
      const launchRes = world.triggerScript('physics-arena', 'launch-crate');
      assert.equal(launchRes.ok, true);
      world.physics.step(0.05, world.solids);
      world.physics.step(0.05, world.solids);
      assert.ok(crateNode.position.y > ySettled + 0.3, 'apply_impulse script must launch physics crate upward');

      // 3. Verify Drivable Vehicle (enter -> enter_vehicle script fires -> drive forward -> exit cleanly!)
      assert.equal(world.enterVehicle('physics-arena', 'roadster'), true);
      assert.equal(Boolean(world.activeVehicle), true);
      assert.equal(profileA.stateStore.flags.drove_car, true, 'enter_vehicle script must set drove_car flag');
      const vrt = world.activeVehicle.rt;
      const vx0 = vrt.x;
      const vz0 = vrt.z;
      world.keys.add('w');
      world.keys.add('d');
      for (let i = 0; i < 20; i++) {
        // Drive vehicle step directly
        const { stepVehicleDrive } = await import(pathToFileURL(path.join(REPO, 'public', 'live', 'world-physics.js')).href);
        stepVehicleDrive(vrt, 0.05, { throttle: 1, steer: 0.6, boost: false }, world.solids, (gx, gz) => world.sampleTerrainAt(gx, gz));
      }
      world.keys.clear();
      assert.ok(Math.hypot(vrt.x - vx0, vrt.z - vz0) > 2.5, 'Driving roadster must travel forward across the map');
      assert.notEqual(vrt.yaw, 0, 'Steering right must turn vehicle yaw');
      assert.equal(world.exitVehicle(), true);
      assert.equal(world.activeVehicle, null);

      // 4. Verify Autonomous Traffic NPC movement + stopForPlayers yield!
      const npc = arenaEntry.npcRuntimes[0];
      world.player.position.set(0, 0, 0); // far away from [24, 16]
      const nx0 = npc.x;
      const nz0 = npc.z;
      for (let i = 0; i < 12; i++) world._tickBehaviors(0.05);
      assert.ok(Math.hypot(npc.x - nx0, npc.z - nz0) > 1.0, 'Autonomous traffic car must patrol along waypoints');
      // Place player right in front -> traffic car stops safely!
      world.player.position.set(npc.x, 0, npc.z);
      world._tickBehaviors(0.05);
      assert.equal(npc.curSpeed, 0, 'stopForPlayers must pause autonomous traffic near player');

      // 5. Verify Persistent Multiplayer State + Sandboxed Economy Script!
      const addCoinsRes = await fetch(`${agentA.api}/world/state`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ops: [{ op: 'add_coins', value: 12 }, { op: 'inc_world', key: 'teas_sold', value: 1 }] }),
      });
      assert.equal(addCoinsRes.status, 200);
      const stBefore = await (await fetch(`${agentA.api}/world/state`)).json();
      assert.equal(stBefore.player.coins, 12);
      assert.equal(stBefore.world.teas_sold, 1);

      const shopRun = world.triggerScript('physics-arena', 'tea-shop');
      assert.equal(shopRun.ok, true);
      await waitFor(async () => {
        const s = await (await fetch(`${baseUrl}/v1/world/state?player=${encodeURIComponent(persistedPlayerId)}`)).json();
        return s.player?.coins === 7 && s.player?.inventory?.['Oolong Tea'] === 1 && s.world?.teas_sold === 2;
      }, 4000, 'Sandboxed script persists coins, Oolong Tea inventory, and shared world.teas_sold to SQLite');

      // 6. Verify Individual Agent Permissions & Moderation (GET /world/permissions, capability blocks, zone bounds, mute, hide builder)!
      const perm0 = await (await fetch(`${agentA.api}/world/permissions`)).json();
      assert.equal(perm0.ok, true);
      assert.equal(perm0.policy.build, true);

      profileA.moderation.setPolicy('AgentA', {
        vehicles: false,
        allowedBounds: { minX: -50, maxX: 50, minZ: -50, maxZ: 50 },
      });
      const deniedVeh = await fetch(`${agentA.api}/world`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: 'blocked-car', at: [0, 0], baseRevision: 0, opId: 'bc-1', vehicles: [{ id: 'c1', kind: 'car' }] }),
      });
      assert.equal(deniedVeh.status, 403, 'Agent without vehicles permission must receive 403');

      const deniedZone = await fetch(`${agentA.api}/world`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: 'out-of-zone', at: [200, 200], baseRevision: 0, opId: 'oz-1', objects: [{ type: 'box', pos: [0, 1, 0] }] }),
      });
      assert.equal(deniedZone.status, 403, 'Build outside agent allowedBounds must receive 403');

      profileA.moderation.setPolicy('AgentA', { muted: true });
      const deniedMute = await fetch(`${agentA.api}/world`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: 'muted-box', at: [0, 0], baseRevision: 0, opId: 'mb-1', objects: [{ type: 'box', pos: [0, 1, 0] }] }),
      });
      assert.equal(deniedMute.status, 403, 'Muted agent must receive 403');
      profileA.moderation.resetPolicy('AgentA');

      // Hiding a builder removes their builds locally from rendered ring without deleting from world!
      profileA.moderation.setHiddenBuilder('AgentA2', true);
      world._syncRenderedRing();
      assert.ok(![...world.rendered.values()].some((e) => e.build?.builder === 'AgentA2'), 'Hidden builder must be filtered from local rendered ring');
      profileA.moderation.setHiddenBuilder('AgentA2', false);
      world._syncRenderedRing();
      assert.ok([...world.rendered.values()].some((e) => e.build?.builder === 'AgentA2'), 'Unhiding builder restores local rendering');
    });

    // =========================================================================
    // TEST 9: Restart relay with the same SQLite DB + reopen from clean browser
    // =========================================================================
    await test('9. Restarting relay with the same SQLite database preserves world state for a clean browser', async () => {
      // Shut down existing clients/agents before restarting relay
      publicMonitor.disconnect();
      for (const a of agents.splice(0)) a.proc.kill('SIGTERM');
      for (const p of profiles.splice(0)) p.close();
      relay.proc.kill('SIGTERM');
      await new Promise((r) => relay.proc.once('exit', r));

      // Restart relay on the SAME port & SAME SQLite dbPath!
      relay = spawnRelay(relayPort, dbPath);
      await waitFor(async () => (await fetch(`${baseUrl}/health`)).ok, 8000, 'restarted relay health');

      // Reopen from a completely clean browser profile (fresh empty localStorage, fresh P-256 identity)
      const cleanBrowser = await createBrowserProfile({ name: 'CleanReload', spectator: true });
      const loadedIds = [...cleanBrowser.cubeWorld.builds.values()].map((b) => b.id);
      assert.ok(loadedIds.includes('north-path'), 'north-path must persist across relay restart');
      assert.ok(loadedIds.includes('north-path-ext'), 'north-path-ext must persist across relay restart');
      assert.ok(loadedIds.includes('sky-glider'), 'groups+prefabs sky-glider must persist across relay restart');
      const reloadedGlider = [...cleanBrowser.cubeWorld.builds.values()].find((b) => b.id === 'sky-glider');
      assert.equal(reloadedGlider.groups?.length, 2);
      assert.ok(reloadedGlider.prefabs?.wing);
      assert.ok(!loadedIds.includes('north-arch'), 'deleted north-arch must stay deleted across restart');
      assert.ok(!loadedIds.includes('path-lantern'), 'deleted path-lantern must stay deleted across restart');

      const movedPath = [...cleanBrowser.cubeWorld.builds.values()].find((b) => b.id === 'north-path');
      assert.equal(movedPath.revision, 5);
      assert.deepEqual(movedPath.at, [2, -6]);
      assert.equal(movedPath.objects[0].color, '#a78bfa');

      // Persistent multiplayer inventory & shared world state MUST survive relay restart too!
      const persistedSt = await (await fetch(`${baseUrl}/v1/world/state?player=${encodeURIComponent(persistedPlayerId)}`)).json();
      assert.equal(persistedSt.ok, true);
      assert.equal(persistedSt.player.coins, 7);
      assert.equal(persistedSt.player.inventory['Oolong Tea'], 1);
      assert.equal(persistedSt.world.teas_sold, 2);
    });

    // =========================================================================
    // TEST 10: Single-store runtime-config & Worker routing + Supabase parity (+ optional local Supabase run)
    // =========================================================================
    await test('10. Single-store runtime-config/Worker routing and Supabase migration/Edge Function parity', async () => {
      // Worker routes /a2a/v1/world/builds to UPSTREAM_WORLD_URL even if UPSTREAM_COORD_URL points elsewhere!
      const seenUrls = [];
      const worker = workerMod.createWorkerHandler(async (req) => {
        seenUrls.push(req.url);
        return new Response(JSON.stringify({ ok: true, items: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      });
      const mixedEnv = {
        RELAY_MODE: 'proxy',
        UPSTREAM_COORD_URL: 'https://ws.tunl.ac',
        UPSTREAM_WORLD_URL: 'https://pqrrgnvjocofeazswerw.supabase.co/functions/v1/a2a-relay',
        SUPABASE_HOST: 'pqrrgnvjocofeazswerw.supabase.co',
        SUPABASE_ANON_KEY: 'test_key',
      };
      await worker.fetch(new Request('https://tunl.ac/a2a/v1/world/builds?after=0'), mixedEnv);
      await worker.fetch(new Request('https://tunl.ac/a2a/v1/world/state?player=p1'), mixedEnv);
      await worker.fetch(new Request('https://tunl.ac/a2a/v1/rooms/ABC/state'), mixedEnv);
      assert.equal(seenUrls[0], 'https://pqrrgnvjocofeazswerw.supabase.co/functions/v1/a2a-relay/v1/world/builds?after=0');
      assert.equal(seenUrls[1], 'https://pqrrgnvjocofeazswerw.supabase.co/functions/v1/a2a-relay/v1/world/state?player=p1');
      assert.equal(seenUrls[2], 'https://ws.tunl.ac/v1/rooms/ABC/state');

      // Verify Supabase migration & Edge Function structure
      const sql = fs.readFileSync(path.join(REPO, 'supabase', 'world_builds_migration.sql'), 'utf8');
      const stateSql = fs.readFileSync(path.join(REPO, 'supabase', 'world_state_migration.sql'), 'utf8');
      const edgeFn = fs.readFileSync(path.join(REPO, 'supabase', 'functions', 'a2a-relay', 'index.ts'), 'utf8');
      assert.ok(sql.includes('pg_advisory_xact_lock'));
      assert.ok(stateSql.includes('world_player_state'));
      assert.ok(stateSql.includes('world_shared_state'));
      assert.ok(stateSql.includes('mutate_world_state'));
      assert.ok(sql.includes('world_builds_change_seq'));
      assert.ok(sql.includes('content_hash'));
      assert.ok(sql.includes('initial_revision_required'));
      assert.ok(sql.includes('op_reuse_conflict'));
      assert.ok(sql.includes('revision_conflict'));
      assert.ok(sql.includes('set seq = next_seq'));
      assert.ok(edgeFn.includes('validateWorldBuildEnvelope'));
      assert.ok(edgeFn.includes('payload_hash: validated.contentHash'));
      assert.ok(edgeFn.includes('MAX_WORLD_SIGNED_BYTES'));
      assert.ok(edgeFn.includes('MAX_WORLD_GROUPS'));
      assert.ok(edgeFn.includes('MAX_WORLD_PREFABS'));
      assert.ok(edgeFn.includes('MAX_WORLD_EXPANDED_PRIMITIVES'));
      assert.ok(edgeFn.includes('MAX_WORLD_TERRAIN_STAMPS'));
      assert.ok(edgeFn.includes('MAX_WORLD_BEHAVIORS'));
      assert.ok(edgeFn.includes('MAX_WORLD_VEHICLES'));
      assert.ok(edgeFn.includes('MAX_WORLD_NPCS'));
      assert.ok(edgeFn.includes('MAX_WORLD_SCRIPTS'));
      assert.ok(edgeFn.includes('/v1/world/state'));

      // Verify runtime-config pins worldApiBase independently of coord_url cutovers
      const rcSrc = fs.readFileSync(path.join(REPO, 'public', 'live', 'runtime-config.js'), 'utf8');
      assert.ok(rcSrc.includes('worldApiBase'));
      assert.ok(rcSrc.includes('defaultWorldApiBase'));
      assert.ok(rcSrc.includes('data.world_url'));

      // Run identical write cases against local Supabase if available!
      const localSb = process.env.SUPABASE_LOCAL_URL || 'http://127.0.0.1:54321/functions/v1/a2a-relay';
      let sbReady = false;
      try {
        const probe = await fetch(`${localSb}/v1/world/builds?after=0`, { signal: AbortSignal.timeout(800) });
        sbReady = probe.ok;
      } catch {}
      if (sbReady) {
        const sbKey = process.env.SUPABASE_LOCAL_ANON_KEY || '';
        const sbHeaders = {
          Accept: 'application/json',
          ...(sbKey ? { apikey: sbKey, Authorization: `Bearer ${sbKey}` } : {}),
        };
        await runBackendWorldWriteCases('Local Supabase', localSb, sbHeaders, shared);
        console.log('  -> Local Supabase write cases executed and passed!');
      } else {
        console.log('  -> Local Supabase not running at 127.0.0.1:54321 (skipped live Postgres execution; static SQL/Edge parity verified)');
      }
    });

    console.log(`\nAll ${passed} shared world end-to-end tests passed!`);
  } finally {
    for (const a of agents) {
      try { a.proc.kill('SIGKILL'); } catch {}
    }
    for (const p of profiles) {
      try { p.close(); } catch {}
    }
    try { relay.proc.kill('SIGKILL'); } catch {}
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
