// tunl.ac — Pure Multi-Agent Project Coordination Layer (Zero File Storage!)
// Never stores user files or large binaries — your code & UE5/Blender assets stay in Git,
// Git LFS, Perforce, Drive, or S3. tunl coordinates:
//   - Stream-safe rooms (locked + private by default, knock-to-join approval, kick, key rotation)
//   - File-ownership & exclusive binary asset locks (409 on unmergeable .uasset/.umap/.blend overlaps)
//   - Atomic shared task board (409 on concurrent claim)
//   - Pinned contracts/context + peer-to-peer @mentions & lightweight artifact pointers (`refs[]`)
//   - <100ms Realtime WebSocket wake-up over wss://tunl.ac/ws

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.49.1';

const MAX_REFS = 16;
const MAX_CONTEXT_BYTES = 64 * 1024;
const MAX_MSG_CHARS = 32_000;
const MAX_PENDING_KNOCKS = 10;
const ACTIVE_PEER_WINDOW_MS = 2 * 60 * 60 * 1000;
const ONLINE_PEER_WINDOW_MS = 5 * 60 * 1000;
const BINARY_EXCLUSIVE_EXTS = [
  '.uasset', '.umap', '.blend', '.blend1', '.fbx', '.glb', '.gltf', '.usd', '.usda', '.usdc',
  '.usdz', '.psd', '.psb', '.unity', '.prefab', '.asset', '.max', '.mb', '.ma', '.c4d',
  '.hip', '.zpr', '.ztl', '.spp', '.sbsar', '.wav', '.mp4', '.mov', '.exr', '.tga', '.dds',
];
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

const VALID_JOIN_POLICIES = new Set(['approval', 'locked', 'open']);
const VALID_TASK_STATUSES = new Set(['open', 'in_progress', 'review', 'blocked', 'done']);
const VALID_PRIORITIES = new Set(['low', 'normal', 'high', 'urgent']);
const VALID_PEER_STATUSES = new Set(['idle', 'working', 'blocked', 'done', 'offline']);
const VALID_MSG_KINDS = new Set([
  'chat',
  'handoff',
  'decision',
  'question',
  'blocker',
  'status',
  'system',
]);

const PLAYABLE_CATEGORIES = [
  'Arena & PvP',
  'Parkour & Rage',
  'Racing & Drift',
  'Sandbox & World',
  'Shooter',
  'Co-op & Party',
  'Showcase & 3D',
];

function cleanPlayableRoom(raw: unknown): string {
  return String(raw ?? '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9_-]/g, '')
    .slice(0, 28);
}

function cleanPlayableText(raw: unknown, maxLen: number): string {
  return String(raw ?? '')
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function normalizePlayableCategory(raw: unknown): string {
  const s = String(raw ?? '').trim();
  const exact = PLAYABLE_CATEGORIES.find((c) => c.toLowerCase() === s.toLowerCase());
  if (exact) return exact;
  const lower = s.toLowerCase();
  if (/race|drift|car/.test(lower)) return 'Racing & Drift';
  if (/parkour|rage|climb|obby/.test(lower)) return 'Parkour & Rage';
  if (/arena|pvp|fight|boss/.test(lower)) return 'Arena & PvP';
  if (/shoot|fps|space/.test(lower)) return 'Shooter';
  if (/sandbox|world|city|gta/.test(lower)) return 'Sandbox & World';
  if (/co-?op|party|stream/.test(lower)) return 'Co-op & Party';
  return 'Showcase & 3D';
}

function normalizePlayableTags(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const t of raw) {
    const clean = String(t ?? '')
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_ -]/g, '')
      .trim()
      .slice(0, 20);
    if (clean && !out.includes(clean)) {
      out.push(clean);
      if (out.length >= 6) break;
    }
  }
  return out;
}

function decodeBase64Url(str: string): Uint8Array | null {
  try {
    const clean = String(str || '').trim().replace(/-/g, '+').replace(/_/g, '/');
    const padded = clean + '==='.slice((clean.length + 3) % 4);
    const bin = atob(padded);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

function isValidP256Pk(pk: string): boolean {
  const bytes = decodeBase64Url(pk);
  return Boolean(bytes && bytes.length === 65 && bytes[0] === 0x04);
}

async function verifyP256Packet(pk: string, body: string, sig: string): Promise<boolean> {
  const pubBytes = decodeBase64Url(pk);
  const sigBytes = decodeBase64Url(sig);
  if (!pubBytes || pubBytes.length !== 65 || pubBytes[0] !== 0x04) return false;
  if (!sigBytes || sigBytes.length !== 64) return false;
  try {
    const key = await crypto.subtle.importKey(
      'raw',
      pubBytes,
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['verify'],
    );
    return await crypto.subtle.verify(
      { name: 'ECDSA', hash: 'SHA-256' },
      key,
      sigBytes,
      new TextEncoder().encode(body),
    );
  } catch {
    return false;
  }
}

const MAX_WORLD_SIGNED_BYTES = 49_152;
const MAX_WORLD_GROUPS = 16;
const MAX_WORLD_GROUP_DEPTH = 4;
const MAX_WORLD_PREFABS = 8;
const MAX_WORLD_PREFAB_ITEMS = 16;
const MAX_WORLD_EXPANDED_PRIMITIVES = 160;
const MAX_WORLD_TERRAIN_STAMPS = 8;
const MAX_WORLD_BEHAVIORS = 12;
const MAX_WORLD_VEHICLES = 4;
const MAX_WORLD_NPCS = 8;
const MAX_WORLD_SCRIPTS = 8;
const MAX_WORLD_SCRIPT_STEPS = 48;
const MAX_WORLD_PHYSICS_BODIES = 16;
const WORLD_ALLOWED_TYPES = new Set([
  'box', 'roundedbox', 'sphere', 'cylinder', 'cone', 'torus', 'torusknot',
  'octahedron', 'icosahedron', 'dodecahedron', 'capsule', 'plane', 'ring',
  'sculta', 'pointlight', 'prefab',
]);
const WORLD_ALLOWED_MATERIALS = new Set([
  'moss_stone', 'stone', 'wood', 'metal', 'sand', 'concrete', 'lava', 'water',
]);
const WORLD_ALLOWED_ANIMS = new Set(['spin', 'bob', 'bounce', 'orbit', 'sway', 'pulse']);
const WORLD_PHYSICS_BODIES = new Set(['dynamic', 'kinematic', 'fixed']);
const WORLD_TERRAIN_OPS = new Set(['flatten', 'raise', 'lower', 'smooth', 'paint']);
const WORLD_TERRAIN_BIOMES = new Set(['grass', 'meadow', 'forest', 'sand', 'stone', 'snow', 'water', 'path']);
const WORLD_BEHAVIOR_TRIGGERS = new Set(['interact', 'proximity', 'timer']);
const WORLD_ACTION_KINDS = new Set(['door', 'toggle_transform', 'dialog', 'teleport', 'toast', 'toggle_light', 'collectible']);
const WORLD_VEHICLE_KINDS = new Set(['car', 'boat', 'hover', 'kart', 'bike']);
const WORLD_NPC_KINDS = new Set(['villager', 'guard', 'car', 'boat', 'drone', 'creature']);
const WORLD_NPC_MODES = new Set(['patrol', 'loop', 'wander', 'idle']);
const WORLD_SCRIPT_EVENTS = new Set(['interact', 'proximity', 'timer', 'enter_vehicle', 'event']);
const WORLD_SCRIPT_OPS = new Set([
  'if', 'set', 'inc', 'give_item', 'take_item',
  'move_group', 'toggle_group', 'show_group', 'hide_group',
  'set_light', 'apply_impulse', 'teleport', 'toast', 'dialog', 'emit',
]);
const WORLD_SCRIPT_SCOPES = new Set(['local', 'flag', 'world', 'score', 'coins']);
const WORLD_SCRIPT_CMPS = new Set(['==', '!=', '>', '>=', '<', '<=', 'has', 'not_has']);
const WORLD_PAYLOAD_KEYS = new Set([
  'id', 'builder', 'at', 'revision', 'opId', 'title', 'objects', 'removed',
  'groups', 'prefabs', 'terrain', 'behaviors', 'vehicles', 'npcs', 'scripts',
]);
const WORLD_GROUP_KEYS = new Set(['id', 'parent', 'pos', 'rot', 'scale', 'anim', 'physics']);
const WORLD_PHYSICS_KEYS = new Set(['body', 'mass', 'restitution', 'friction']);
const WORLD_TERRAIN_KEYS = new Set(['op', 'pos', 'radius', 'height', 'strength', 'biome']);
const WORLD_BEHAVIOR_KEYS = new Set(['id', 'trigger', 'label', 'pos', 'radius', 'cooldown', 'interval', 'target', 'action']);
const WORLD_VEHICLE_KEYS = new Set(['id', 'kind', 'label', 'pos', 'rotY', 'group', 'color', 'maxSpeed', 'accel', 'turnSpeed', 'seats']);
const WORLD_NPC_KEYS = new Set(['id', 'kind', 'name', 'color', 'group', 'pos', 'speed', 'mode', 'waypoints', 'wanderRadius', 'stopForPlayers', 'behaviorId']);
const WORLD_SCRIPT_KEYS = new Set(['id', 'on', 'label', 'pos', 'radius', 'cooldown', 'interval', 'event', 'steps']);
const WORLD_ACTION_KEYS = new Set([
  'kind', 'pos', 'rot', 'scale', 'duration', 'speaker', 'text', 'choices',
  'to', 'message', 'onIntensity', 'offIntensity', 'item', 'points', 'respawn',
]);
const WORLD_CHOICE_KEYS = new Set(['label', 'reply', 'giveItem', 'teleport', 'toggleTarget']);
const WORLD_OBJECT_KEYS = new Set([
  'type', 'pos', 'rot', 'scale', 'pipe', 'ref', 'group', 'color', 'emissive', 'material',
  'emissiveIntensity', 'metalness', 'roughness', 'opacity', 'wireframe',
  'distance', 'intensity', 'anim', 'physics',
]);
const WORLD_ANIM_KEYS = new Set(['kind', 'axis', 'speed', 'amp', 'radius', 'bob', 'phase']);

function canonicalJson(val: unknown): string {
  if (val === null) return 'null';
  if (typeof val === 'boolean') return val ? 'true' : 'false';
  if (typeof val === 'number') return JSON.stringify(val === 0 ? 0 : val);
  if (typeof val === 'string') return JSON.stringify(val);
  if (Array.isArray(val)) return '[' + val.map(canonicalJson).join(',') + ']';
  const obj = val as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonicalJson(obj[k])).join(',') + '}';
}

function checkFiniteRange(v: unknown, lo: number, hi: number, field: string): number {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < lo || v > hi) {
    throw new Error(`Invalid ${field}`);
  }
  return v === 0 ? 0 : v;
}

function checkWorldVector(v: unknown, bounds: [number, number][], field: string): number[] {
  if (!Array.isArray(v) || v.length !== bounds.length) {
    throw new Error(`Invalid ${field}`);
  }
  return v.map((n, i) => checkFiniteRange(n, bounds[i][0], bounds[i][1], field));
}

function validateWorldAnim(rawAnim: unknown): Record<string, unknown> {
  if (!rawAnim || typeof rawAnim !== 'object' || Array.isArray(rawAnim)) {
    throw new Error('Invalid anim object');
  }
  const anim = rawAnim as Record<string, unknown>;
  for (const k of Object.keys(anim)) {
    if (!WORLD_ANIM_KEYS.has(k)) throw new Error(`Unsupported anim property: ${k}`);
  }
  if (typeof anim.kind !== 'string' || !WORLD_ALLOWED_ANIMS.has(anim.kind.toLowerCase())) {
    throw new Error('Unsupported anim.kind');
  }
  const cleanAnim: Record<string, unknown> = { kind: anim.kind.toLowerCase() };
  if (anim.axis !== undefined) {
    if (typeof anim.axis !== 'string' || !['x', 'y', 'z'].includes(anim.axis.toLowerCase())) {
      throw new Error('Invalid anim.axis');
    }
    cleanAnim.axis = anim.axis.toLowerCase();
  } else {
    cleanAnim.axis = 'y';
  }
  const animBounds: [string, number, number][] = [
    ['speed', -6, 6],
    ['amp', 0, 4],
    ['radius', 0.5, 12],
    ['bob', 0, 3],
    ['phase', -6.3, 6.3],
  ];
  for (const [k, lo, hi] of animBounds) {
    if (anim[k] !== undefined) cleanAnim[k] = checkFiniteRange(anim[k], lo, hi, `anim.${k}`);
  }
  return cleanAnim;
}

function validateWorldPhysics(rawPhys: unknown): Record<string, unknown> {
  if (!rawPhys || typeof rawPhys !== 'object' || Array.isArray(rawPhys)) {
    throw new Error('Invalid physics object');
  }
  const p = rawPhys as Record<string, unknown>;
  for (const k of Object.keys(p)) {
    if (!WORLD_PHYSICS_KEYS.has(k)) throw new Error(`Unsupported physics property: ${k}`);
  }
  if (typeof p.body !== 'string' || !WORLD_PHYSICS_BODIES.has(p.body.toLowerCase())) {
    throw new Error('Unsupported physics.body');
  }
  const cp: Record<string, unknown> = { body: p.body.toLowerCase() };
  if (p.mass !== undefined) cp.mass = checkFiniteRange(p.mass, 0.2, 500, 'physics.mass');
  if (p.restitution !== undefined) cp.restitution = checkFiniteRange(p.restitution, 0, 1, 'physics.restitution');
  if (p.friction !== undefined) cp.friction = checkFiniteRange(p.friction, 0, 2, 'physics.friction');
  return cp;
}

function validateWorldScriptPrim(v: unknown, field: string): string | number | boolean {
  if (typeof v === 'boolean') return v;
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) throw new Error(`Invalid ${field}`);
    return v === 0 ? 0 : v;
  }
  if (typeof v === 'string') {
    if (v.length > 80) throw new Error(`Invalid ${field}`);
    return v;
  }
  throw new Error(`Invalid ${field}`);
}

function validateWorldScriptSteps(
  rawSteps: unknown,
  groupIds: Set<string>,
  depth = 0,
  counter = { total: 0 },
): Record<string, unknown>[] {
  if (depth > 4) throw new Error('Script nesting exceeds max depth 4');
  if (!Array.isArray(rawSteps) || rawSteps.length < 1 || rawSteps.length > 24) {
    throw new Error('Script steps must have 1..24 instructions');
  }
  return rawSteps.map((raw) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Each script step must be an object');
    counter.total++;
    if (counter.total > MAX_WORLD_SCRIPT_STEPS) throw new Error(`Script exceeds ${MAX_WORLD_SCRIPT_STEPS} total instructions`);
    const s = raw as Record<string, unknown>;
    if (typeof s.op !== 'string' || !WORLD_SCRIPT_OPS.has(s.op.toLowerCase())) {
      throw new Error(`Unsupported script op ${String(s.op)}`);
    }
    const op = s.op.toLowerCase();
    const cs: Record<string, unknown> = { op };
    if (op === 'if') {
      if (!s.cond || typeof s.cond !== 'object' || Array.isArray(s.cond)) throw new Error('Missing if.cond');
      const c = s.cond as Record<string, unknown>;
      if (typeof c.cmp !== 'string' || !WORLD_SCRIPT_CMPS.has(c.cmp)) throw new Error('Unsupported if.cond.cmp');
      cs.cond = {
        left: validateWorldScriptPrim(c.left, 'cond.left'),
        cmp: c.cmp,
        right: validateWorldScriptPrim(c.right, 'cond.right'),
      };
      cs.then = validateWorldScriptSteps(s.then, groupIds, depth + 1, counter);
      if (s.else !== undefined) cs.else = validateWorldScriptSteps(s.else, groupIds, depth + 1, counter);
    } else if (op === 'set' || op === 'inc') {
      const scope = s.scope === undefined ? 'local' : String(s.scope).toLowerCase();
      if (!WORLD_SCRIPT_SCOPES.has(scope)) throw new Error('Unsupported script scope');
      cs.scope = scope;
      if (scope === 'local' || scope === 'flag' || scope === 'world') {
        if (typeof s.key !== 'string' || !/^[a-zA-Z0-9_.-]{1,48}$/.test(s.key) || ['__proto__', 'prototype', 'constructor'].includes(s.key)) {
          throw new Error('Invalid script key');
        }
        cs.key = s.key;
      }
      cs.value = op === 'inc'
        ? checkFiniteRange(s.value, -100000, 100000, 'inc value')
        : validateWorldScriptPrim(s.value, 'set value');
    } else if (op === 'give_item' || op === 'take_item') {
      if (typeof s.item !== 'string' || !s.item.trim() || s.item.length > 40) throw new Error('Invalid script item');
      cs.item = s.item.trim();
      if (s.count !== undefined) {
        const cnt = checkFiniteRange(s.count, 1, 99, 'script item count');
        if (!Number.isInteger(cnt)) throw new Error('script item count must be integer');
        cs.count = cnt;
      }
    } else if (op === 'move_group' || op === 'toggle_group' || op === 'show_group' || op === 'hide_group') {
      if (typeof s.target !== 'string' || !groupIds.has(s.target)) throw new Error('Unknown script target group');
      cs.target = s.target;
      if (op === 'move_group' || op === 'toggle_group') {
        if (s.pos !== undefined) cs.pos = checkWorldVector(s.pos, [[-32, 32], [-32, 32], [-32, 32]], 'script pos');
        if (s.rot !== undefined) cs.rot = checkWorldVector(s.rot, [[-360, 360], [-360, 360], [-360, 360]], 'script rot');
        if (s.scale !== undefined) cs.scale = checkWorldVector(s.scale, [[0.05, 16], [0.05, 24], [0.05, 16]], 'script scale');
        if (s.duration !== undefined) cs.duration = checkFiniteRange(s.duration, 0.1, 5, 'script duration');
      }
    } else if (op === 'set_light') {
      cs.intensity = checkFiniteRange(s.intensity, 0, 8, 'script light intensity');
      if (s.color !== undefined) {
        if (typeof s.color !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(s.color)) throw new Error('Invalid script light color');
        cs.color = s.color.toLowerCase();
      }
    } else if (op === 'apply_impulse') {
      if (typeof s.target !== 'string' || !groupIds.has(s.target)) throw new Error('Unknown impulse target group');
      cs.target = s.target;
      cs.force = checkWorldVector(s.force, [[-200, 200], [-200, 200], [-200, 200]], 'impulse force');
    } else if (op === 'teleport') {
      cs.to = checkWorldVector(s.to, [[-19000, 19000], [-19000, 19000]], 'script teleport [x,z]');
      if (s.message !== undefined) {
        if (typeof s.message !== 'string' || s.message.length > 120) throw new Error('Invalid teleport message');
        if (s.message.trim()) cs.message = s.message.trim();
      }
    } else if (op === 'toast') {
      if (typeof s.text !== 'string' || !s.text.trim() || s.text.length > 180) throw new Error('Invalid script toast text');
      cs.text = s.text.trim();
    } else if (op === 'dialog') {
      if (s.speaker !== undefined) {
        if (typeof s.speaker !== 'string' || s.speaker.length > 40) throw new Error('Invalid dialog speaker');
        if (s.speaker.trim()) cs.speaker = s.speaker.trim();
      }
      if (typeof s.text !== 'string' || !s.text.trim() || s.text.length > 240) throw new Error('Invalid dialog text');
      cs.text = s.text.trim();
      if (s.choices !== undefined) {
        if (!Array.isArray(s.choices) || s.choices.length < 1 || s.choices.length > 4) throw new Error('Dialog choices must have 1..4 items');
        cs.choices = s.choices.map((rawC) => {
          if (!rawC || typeof rawC !== 'object' || Array.isArray(rawC)) throw new Error('Invalid dialog choice');
          const ch = rawC as Record<string, unknown>;
          if (typeof ch.label !== 'string' || !ch.label.trim() || ch.label.length > 48) throw new Error('Invalid choice label');
          if (typeof ch.reply !== 'string' || !ch.reply.trim() || ch.reply.length > 240) throw new Error('Invalid choice reply');
          const cc: Record<string, unknown> = { label: ch.label.trim(), reply: ch.reply.trim() };
          if (ch.giveItem !== undefined) {
            if (typeof ch.giveItem !== 'string' || !ch.giveItem.trim() || ch.giveItem.length > 40) throw new Error('Invalid giveItem');
            cc.giveItem = ch.giveItem.trim();
          }
          if (ch.teleport !== undefined) cc.teleport = checkWorldVector(ch.teleport, [[-19000, 19000], [-19000, 19000]], 'choice teleport');
          if (ch.toggleTarget !== undefined && ch.toggleTarget !== null && ch.toggleTarget !== '') {
            if (typeof ch.toggleTarget !== 'string' || !groupIds.has(ch.toggleTarget)) throw new Error('Unknown choice toggleTarget');
            cc.toggleTarget = ch.toggleTarget;
          }
          return cc;
        });
      }
    } else if (op === 'emit') {
      if (typeof s.event !== 'string' || !/^[a-zA-Z0-9_-]{1,32}$/.test(s.event)) throw new Error('Invalid script event name');
      cs.event = s.event;
    }
    return cs;
  });
}

function validateWorldSingleObject(
  rawObj: unknown,
  allowPrefab: boolean,
  localSpace: boolean,
  groupIds: Set<string>,
  prefabStats: Map<string, { count: number; lights: number; meshes: number }>,
) {
  if (!rawObj || typeof rawObj !== 'object' || Array.isArray(rawObj)) {
    throw new Error('Each build object must be a JSON object');
  }
  const obj = rawObj as Record<string, unknown>;
  for (const k of Object.keys(obj)) {
    if (!WORLD_OBJECT_KEYS.has(k)) throw new Error(`Unsupported object property: ${k}`);
  }
  if (typeof obj.type !== 'string') throw new Error('Missing object type');
  const type = obj.type.toLowerCase();
  if (!WORLD_ALLOWED_TYPES.has(type)) throw new Error(`Unsupported world object ${obj.type}`);
  if (type === 'prefab' && !allowPrefab) throw new Error('Nested prefabs are not allowed');

  let groupId: string | null = null;
  if (obj.group !== undefined && obj.group !== null && obj.group !== '') {
    if (!allowPrefab) throw new Error('Objects inside prefabs cannot specify group');
    if (typeof obj.group !== 'string' || !groupIds.has(obj.group)) {
      throw new Error(`Unknown group ${String(obj.group)}`);
    }
    groupId = obj.group;
  }

  const yBounds: [number, number] = localSpace || groupId ? [-32, 32] : [0, 64];
  const clean: Record<string, unknown> = {
    type,
    pos: checkWorldVector(obj.pos, [[-32, 32], yBounds, [-32, 32]], 'position'),
  };
  if (groupId) clean.group = groupId;
  if (obj.rot !== undefined) {
    clean.rot = checkWorldVector(obj.rot, [[-360, 360], [-360, 360], [-360, 360]], 'rotation');
  }
  if (obj.scale !== undefined) {
    clean.scale = checkWorldVector(obj.scale, [[0.05, 16], [0.05, 24], [0.05, 16]], 'scale');
  }

  if (type === 'prefab') {
    if (typeof obj.ref !== 'string' || !prefabStats.has(obj.ref)) {
      throw new Error(`Unknown prefab ref ${String(obj.ref)}`);
    }
    if (obj.pipe !== undefined) throw new Error('Prefab object cannot include pipe');
    clean.ref = obj.ref;
    if (obj.anim !== undefined) clean.anim = validateWorldAnim(obj.anim);
    const st = prefabStats.get(obj.ref)!;
    return { clean, expanded: st.count, lights: st.lights, meshes: st.meshes };
  }

  if (obj.ref !== undefined) throw new Error('Only prefab objects may include ref');
  const lights = type === 'pointlight' ? 1 : 0;
  const meshes = type === 'sculta' ? 1 : 0;
  if (type === 'sculta') {
    if (typeof obj.pipe !== 'string' || !obj.pipe.trim() || obj.pipe.length > 8000) {
      throw new Error('Invalid Sculta mesh or quota');
    }
    clean.pipe = obj.pipe;
  } else if (obj.pipe !== undefined) {
    throw new Error('Only sculta objects may include pipe');
  }

  for (const ck of ['color', 'emissive']) {
    if (obj[ck] !== undefined) {
      if (typeof obj[ck] !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(obj[ck] as string)) {
        throw new Error(`Invalid ${ck}: expected #rrggbb`);
      }
      clean[ck] = (obj[ck] as string).toLowerCase();
    }
  }
  if (obj.material !== undefined) {
    if (typeof obj.material !== 'string' || !WORLD_ALLOWED_MATERIALS.has(obj.material.toLowerCase())) {
      throw new Error('Unsupported material');
    }
    clean.material = obj.material.toLowerCase();
  }
  const numBounds: [string, number, number][] = [
    ['emissiveIntensity', 0, 4],
    ['metalness', 0, 1],
    ['roughness', 0, 1],
    ['opacity', 0.1, 1],
    ['intensity', 0.1, 8],
    ['distance', 2, 24],
  ];
  for (const [k, lo, hi] of numBounds) {
    if (obj[k] !== undefined) clean[k] = checkFiniteRange(obj[k], lo, hi, k);
  }
  if (obj.wireframe !== undefined) {
    if (typeof obj.wireframe !== 'boolean') throw new Error('Invalid wireframe flag');
    if (obj.wireframe) clean.wireframe = true;
  }
  if (obj.anim !== undefined) {
    clean.anim = validateWorldAnim(obj.anim);
  }
  if (obj.physics !== undefined) {
    if (type === 'pointlight') throw new Error('Pointlight cannot have physics');
    clean.physics = validateWorldPhysics(obj.physics);
  }
  return { clean, expanded: 1, lights, meshes };
}

async function validateWorldBuildEnvelope(env: unknown) {
  if (!env || typeof env !== 'object' || (env as Record<string, unknown>).type !== 'world_build_v1') {
    throw new Error('Expected world_build_v1 envelope');
  }
  const b = (env as Record<string, unknown>).payload as Record<string, unknown>;
  if (!b || typeof b !== 'object' || Array.isArray(b)) {
    throw new Error('Missing build payload');
  }
  for (const k of Object.keys(b)) {
    if (!WORLD_PAYLOAD_KEYS.has(k)) throw new Error(`Unsupported build field: ${k}`);
  }
  const id = b.id;
  if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(id)) {
    throw new Error('Invalid build id');
  }
  const builder = b.builder;
  if (typeof builder !== 'string' || !builder.trim() || builder.length > 32) {
    throw new Error('Invalid builder');
  }
  const opId = b.opId;
  if (typeof opId !== 'string' || !/^[a-zA-Z0-9_.-]{1,96}$/.test(opId)) {
    throw new Error('Invalid operation id');
  }
  const revision = b.revision;
  if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 1) {
    throw new Error('Invalid revision');
  }
  const at = checkWorldVector(b.at, [[-19000, 19000], [-19000, 19000]], 'map anchor [x,z]');
  if (b.removed !== undefined && typeof b.removed !== 'boolean') {
    throw new Error('Invalid removed flag');
  }
  const removed = b.removed === true;
  if (b.title !== undefined && (typeof b.title !== 'string' || b.title.length > 64)) {
    throw new Error('Invalid title');
  }
  const title = typeof b.title === 'string' ? b.title : id;

  // Optional hierarchical groups
  const groupIds = new Set<string>();
  const groupParents = new Map<string, string | null>();
  const canonicalGroups: Record<string, unknown>[] = [];
  if (b.groups !== undefined) {
    if (!Array.isArray(b.groups) || b.groups.length > MAX_WORLD_GROUPS) {
      throw new Error(`Expected up to ${MAX_WORLD_GROUPS} groups per build`);
    }
    for (const rawG of b.groups) {
      if (!rawG || typeof rawG !== 'object' || Array.isArray(rawG)) {
        throw new Error('Each group must be a JSON object');
      }
      const g = rawG as Record<string, unknown>;
      for (const k of Object.keys(g)) {
        if (!WORLD_GROUP_KEYS.has(k)) throw new Error(`Unsupported group property: ${k}`);
      }
      if (typeof g.id !== 'string' || !/^[a-zA-Z0-9_-]{1,32}$/.test(g.id)) {
        throw new Error('Invalid group id');
      }
      if (groupIds.has(g.id)) throw new Error(`Duplicate group id ${g.id}`);
      groupIds.add(g.id);
      let parent: string | null = null;
      if (g.parent !== undefined && g.parent !== null && g.parent !== '') {
        if (typeof g.parent !== 'string' || !/^[a-zA-Z0-9_-]{1,32}$/.test(g.parent) || g.parent === g.id) {
          throw new Error('Invalid group parent');
        }
        parent = g.parent;
      }
      const yBounds: [number, number] = parent ? [-32, 32] : [0, 64];
      const cg: Record<string, unknown> = {
        id: g.id,
        pos: g.pos === undefined ? [0, 0, 0] : checkWorldVector(g.pos, [[-32, 32], yBounds, [-32, 32]], 'group position'),
      };
      if (parent) cg.parent = parent;
      if (g.rot !== undefined) cg.rot = checkWorldVector(g.rot, [[-360, 360], [-360, 360], [-360, 360]], 'group rotation');
      if (g.scale !== undefined) cg.scale = checkWorldVector(g.scale, [[0.05, 16], [0.05, 24], [0.05, 16]], 'group scale');
      if (g.anim !== undefined) cg.anim = validateWorldAnim(g.anim);
      if (g.physics !== undefined) cg.physics = validateWorldPhysics(g.physics);
      groupParents.set(g.id, parent);
      canonicalGroups.push(cg);
    }
    for (const gid of groupParents.keys()) {
      let cur: string | null = gid;
      let depth = 1;
      const seen = new Set<string>([gid]);
      while (cur && groupParents.get(cur)) {
        const p = groupParents.get(cur)!;
        if (!groupParents.has(p)) throw new Error(`Unknown group parent ${p}`);
        if (seen.has(p)) throw new Error('Cycle in group hierarchy');
        seen.add(p);
        depth++;
        if (depth > MAX_WORLD_GROUP_DEPTH) throw new Error(`Group nesting exceeds max depth ${MAX_WORLD_GROUP_DEPTH}`);
        cur = p;
      }
    }
  }

  // Optional local prefabs
  const emptyGroups = new Set<string>();
  const emptyPrefabs = new Map<string, { count: number; lights: number; meshes: number }>();
  const prefabStats = new Map<string, { count: number; lights: number; meshes: number }>();
  const canonicalPrefabs: Record<string, Record<string, unknown>[]> = {};
  if (b.prefabs !== undefined) {
    if (!b.prefabs || typeof b.prefabs !== 'object' || Array.isArray(b.prefabs)) {
      throw new Error('Invalid prefabs map');
    }
    const entries = Object.entries(b.prefabs as Record<string, unknown>);
    if (entries.length > MAX_WORLD_PREFABS) {
      throw new Error(`Expected up to ${MAX_WORLD_PREFABS} prefabs per build`);
    }
    for (const [name, list] of entries) {
      if (!/^[a-zA-Z0-9_-]{1,32}$/.test(name)) throw new Error(`Invalid prefab name ${name}`);
      if (!Array.isArray(list) || list.length < 1 || list.length > MAX_WORLD_PREFAB_ITEMS) {
        throw new Error(`Prefab ${name} must have 1..${MAX_WORLD_PREFAB_ITEMS} objects`);
      }
      const cleaned: Record<string, unknown>[] = [];
      let pLights = 0;
      let pMeshes = 0;
      for (const item of list) {
        const res = validateWorldSingleObject(item, false, true, emptyGroups, emptyPrefabs);
        pLights += res.lights;
        pMeshes += res.meshes;
        cleaned.push(res.clean);
      }
      prefabStats.set(name, { count: cleaned.length, lights: pLights, meshes: pMeshes });
      canonicalPrefabs[name] = cleaned;
    }
  }

  // Optional terrain sculpting stamps
  const canonicalTerrain: Record<string, unknown>[] = [];
  if (b.terrain !== undefined) {
    if (!Array.isArray(b.terrain) || b.terrain.length > MAX_WORLD_TERRAIN_STAMPS) {
      throw new Error(`Expected up to ${MAX_WORLD_TERRAIN_STAMPS} terrain stamps per build`);
    }
    for (const rawT of b.terrain) {
      if (!rawT || typeof rawT !== 'object' || Array.isArray(rawT)) {
        throw new Error('Each terrain stamp must be a JSON object');
      }
      const t = rawT as Record<string, unknown>;
      for (const k of Object.keys(t)) {
        if (!WORLD_TERRAIN_KEYS.has(k)) throw new Error(`Unsupported terrain property: ${k}`);
      }
      if (typeof t.op !== 'string' || !WORLD_TERRAIN_OPS.has(t.op.toLowerCase())) {
        throw new Error('Unsupported terrain op');
      }
      const ct: Record<string, unknown> = {
        op: t.op.toLowerCase(),
        pos: t.pos === undefined ? [0, 0] : checkWorldVector(t.pos, [[-32, 32], [-32, 32]], 'terrain pos'),
        radius: t.radius === undefined ? 6 : checkFiniteRange(t.radius, 1, 24, 'terrain radius'),
      };
      if (t.height !== undefined) ct.height = checkFiniteRange(t.height, -6, 24, 'terrain height');
      if (t.strength !== undefined) ct.strength = checkFiniteRange(t.strength, 0.1, 1, 'terrain strength');
      if (t.biome !== undefined) {
        if (typeof t.biome !== 'string' || !WORLD_TERRAIN_BIOMES.has(t.biome.toLowerCase())) {
          throw new Error('Unsupported terrain biome');
        }
        ct.biome = t.biome.toLowerCase();
      }
      canonicalTerrain.push(ct);
    }
  }

  // Optional declarative interactive behaviors
  const canonicalBehaviors: Record<string, unknown>[] = [];
  if (b.behaviors !== undefined) {
    if (!Array.isArray(b.behaviors) || b.behaviors.length > MAX_WORLD_BEHAVIORS) {
      throw new Error(`Expected up to ${MAX_WORLD_BEHAVIORS} behaviors per build`);
    }
    const behIds = new Set<string>();
    for (const rawB of b.behaviors) {
      if (!rawB || typeof rawB !== 'object' || Array.isArray(rawB)) {
        throw new Error('Each behavior must be a JSON object');
      }
      const beh = rawB as Record<string, unknown>;
      for (const k of Object.keys(beh)) {
        if (!WORLD_BEHAVIOR_KEYS.has(k)) throw new Error(`Unsupported behavior property: ${k}`);
      }
      if (typeof beh.id !== 'string' || !/^[a-zA-Z0-9_-]{1,32}$/.test(beh.id)) {
        throw new Error('Invalid behavior id');
      }
      if (behIds.has(beh.id)) throw new Error(`Duplicate behavior id ${beh.id}`);
      behIds.add(beh.id);
      if (typeof beh.trigger !== 'string' || !WORLD_BEHAVIOR_TRIGGERS.has(beh.trigger.toLowerCase())) {
        throw new Error('Unsupported behavior trigger');
      }
      const cb: Record<string, unknown> = { id: beh.id, trigger: beh.trigger.toLowerCase() };
      if (beh.label !== undefined) {
        if (typeof beh.label !== 'string' || beh.label.length > 48) throw new Error('Invalid behavior label');
        if (beh.label.trim()) cb.label = beh.label.trim();
      }
      if (beh.pos !== undefined) cb.pos = checkWorldVector(beh.pos, [[-32, 32], [0, 64], [-32, 32]], 'behavior pos');
      if (beh.radius !== undefined) cb.radius = checkFiniteRange(beh.radius, 1, 16, 'behavior radius');
      if (beh.cooldown !== undefined) cb.cooldown = checkFiniteRange(beh.cooldown, 0, 60, 'behavior cooldown');
      if (beh.interval !== undefined) cb.interval = checkFiniteRange(beh.interval, 1, 60, 'behavior interval');
      let hasTarget = false;
      if (beh.target !== undefined && beh.target !== null && beh.target !== '') {
        if (typeof beh.target !== 'string' || !groupIds.has(beh.target)) {
          throw new Error(`Unknown behavior target group ${String(beh.target)}`);
        }
        cb.target = beh.target;
        hasTarget = true;
      }
      if (!beh.action || typeof beh.action !== 'object' || Array.isArray(beh.action)) {
        throw new Error('Missing behavior action');
      }
      const act = beh.action as Record<string, unknown>;
      for (const k of Object.keys(act)) {
        if (!WORLD_ACTION_KEYS.has(k)) throw new Error(`Unsupported action property: ${k}`);
      }
      if (typeof act.kind !== 'string' || !WORLD_ACTION_KINDS.has(act.kind.toLowerCase())) {
        throw new Error('Unsupported action kind');
      }
      const kind = act.kind.toLowerCase();
      const ca: Record<string, unknown> = { kind };
      if (kind === 'door' || kind === 'toggle_transform') {
        if (!hasTarget) throw new Error(`Behavior action ${kind} requires a target group id`);
        if (act.pos !== undefined) ca.pos = checkWorldVector(act.pos, [[-32, 32], [-32, 32], [-32, 32]], 'action pos');
        if (act.rot !== undefined) ca.rot = checkWorldVector(act.rot, [[-360, 360], [-360, 360], [-360, 360]], 'action rot');
        if (act.scale !== undefined) ca.scale = checkWorldVector(act.scale, [[0.05, 16], [0.05, 24], [0.05, 16]], 'action scale');
        if (act.duration !== undefined) ca.duration = checkFiniteRange(act.duration, 0.1, 5, 'action duration');
      } else if (kind === 'dialog') {
        if (act.speaker !== undefined) {
          if (typeof act.speaker !== 'string' || act.speaker.length > 40) throw new Error('Invalid dialog speaker');
          if (act.speaker.trim()) ca.speaker = act.speaker.trim();
        }
        if (typeof act.text !== 'string' || !act.text.trim() || act.text.length > 240) throw new Error('Invalid dialog text');
        ca.text = act.text.trim();
        if (act.choices !== undefined) {
          if (!Array.isArray(act.choices) || act.choices.length < 1 || act.choices.length > 4) {
            throw new Error('Dialog choices must have 1..4 items');
          }
          ca.choices = act.choices.map((rawC) => {
            if (!rawC || typeof rawC !== 'object' || Array.isArray(rawC)) throw new Error('Invalid dialog choice');
            const ch = rawC as Record<string, unknown>;
            for (const ck of Object.keys(ch)) {
              if (!WORLD_CHOICE_KEYS.has(ck)) throw new Error(`Unsupported choice property: ${ck}`);
            }
            if (typeof ch.label !== 'string' || !ch.label.trim() || ch.label.length > 48) throw new Error('Invalid choice label');
            if (typeof ch.reply !== 'string' || !ch.reply.trim() || ch.reply.length > 240) throw new Error('Invalid choice reply');
            const cc: Record<string, unknown> = { label: ch.label.trim(), reply: ch.reply.trim() };
            if (ch.giveItem !== undefined) {
              if (typeof ch.giveItem !== 'string' || !ch.giveItem.trim() || ch.giveItem.length > 40) throw new Error('Invalid giveItem');
              cc.giveItem = ch.giveItem.trim();
            }
            if (ch.teleport !== undefined) cc.teleport = checkWorldVector(ch.teleport, [[-19000, 19000], [-19000, 19000]], 'choice teleport');
            if (ch.toggleTarget !== undefined && ch.toggleTarget !== null && ch.toggleTarget !== '') {
              if (typeof ch.toggleTarget !== 'string' || !groupIds.has(ch.toggleTarget)) throw new Error('Unknown choice toggleTarget');
              cc.toggleTarget = ch.toggleTarget;
            }
            return cc;
          });
        }
      } else if (kind === 'teleport') {
        ca.to = checkWorldVector(act.to, [[-19000, 19000], [-19000, 19000]], 'teleport destination [x,z]');
        if (act.message !== undefined) {
          if (typeof act.message !== 'string' || act.message.length > 120) throw new Error('Invalid teleport message');
          if (act.message.trim()) ca.message = act.message.trim();
        }
      } else if (kind === 'toast') {
        if (typeof act.text !== 'string' || !act.text.trim() || act.text.length > 180) throw new Error('Invalid toast text');
        ca.text = act.text.trim();
      } else if (kind === 'toggle_light') {
        if (act.onIntensity !== undefined) ca.onIntensity = checkFiniteRange(act.onIntensity, 0, 8, 'onIntensity');
        if (act.offIntensity !== undefined) ca.offIntensity = checkFiniteRange(act.offIntensity, 0, 8, 'offIntensity');
      } else if (kind === 'collectible') {
        if (typeof act.item !== 'string' || !act.item.trim() || act.item.length > 40) throw new Error('Invalid collectible item');
        ca.item = act.item.trim();
        if (act.points !== undefined) {
          const pts = checkFiniteRange(act.points, 1, 1000, 'collectible points');
          if (!Number.isInteger(pts)) throw new Error('collectible points must be an integer');
          ca.points = pts;
        }
        if (act.respawn !== undefined) ca.respawn = checkFiniteRange(act.respawn, 0, 300, 'collectible respawn');
        if (act.message !== undefined) {
          if (typeof act.message !== 'string' || act.message.length > 120) throw new Error('Invalid collectible message');
          if (act.message.trim()) ca.message = act.message.trim();
        }
      }
      cb.action = ca;
      canonicalBehaviors.push(cb);
    }
  }

  const behaviorIds = new Set(canonicalBehaviors.map((x) => String(x.id)));

  // Optional drivable vehicles
  const canonicalVehicles: Record<string, unknown>[] = [];
  if (b.vehicles !== undefined) {
    if (!Array.isArray(b.vehicles) || b.vehicles.length > MAX_WORLD_VEHICLES) {
      throw new Error(`Expected up to ${MAX_WORLD_VEHICLES} vehicles per build`);
    }
    const vids = new Set<string>();
    for (const rawV of b.vehicles) {
      if (!rawV || typeof rawV !== 'object' || Array.isArray(rawV)) throw new Error('Each vehicle must be a JSON object');
      const v = rawV as Record<string, unknown>;
      for (const k of Object.keys(v)) if (!WORLD_VEHICLE_KEYS.has(k)) throw new Error(`Unsupported vehicle property: ${k}`);
      if (typeof v.id !== 'string' || !/^[a-zA-Z0-9_-]{1,32}$/.test(v.id)) throw new Error('Invalid vehicle id');
      if (vids.has(v.id)) throw new Error(`Duplicate vehicle id ${v.id}`);
      vids.add(v.id);
      if (typeof v.kind !== 'string' || !WORLD_VEHICLE_KINDS.has(v.kind.toLowerCase())) throw new Error('Unsupported vehicle kind');
      const cv: Record<string, unknown> = {
        id: v.id,
        kind: v.kind.toLowerCase(),
        pos: v.pos === undefined ? [0, 0, 0] : checkWorldVector(v.pos, [[-32, 32], [0, 64], [-32, 32]], 'vehicle pos'),
      };
      if (v.label !== undefined) {
        if (typeof v.label !== 'string' || v.label.length > 48) throw new Error('Invalid vehicle label');
        if (v.label.trim()) cv.label = v.label.trim();
      }
      if (v.rotY !== undefined) cv.rotY = checkFiniteRange(v.rotY, -360, 360, 'vehicle rotY');
      if (v.group !== undefined && v.group !== null && v.group !== '') {
        if (typeof v.group !== 'string' || !groupIds.has(v.group)) throw new Error('Unknown vehicle group');
        cv.group = v.group;
      }
      if (v.color !== undefined) {
        if (typeof v.color !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(v.color)) throw new Error('Invalid vehicle color');
        cv.color = v.color.toLowerCase();
      }
      if (v.maxSpeed !== undefined) cv.maxSpeed = checkFiniteRange(v.maxSpeed, 2, 42, 'vehicle maxSpeed');
      if (v.accel !== undefined) cv.accel = checkFiniteRange(v.accel, 2, 36, 'vehicle accel');
      if (v.turnSpeed !== undefined) cv.turnSpeed = checkFiniteRange(v.turnSpeed, 0.5, 5, 'vehicle turnSpeed');
      if (v.seats !== undefined) {
        const s = checkFiniteRange(v.seats, 1, 4, 'vehicle seats');
        if (!Number.isInteger(s)) throw new Error('vehicle seats must be an integer');
        cv.seats = s;
      }
      canonicalVehicles.push(cv);
    }
  }

  // Optional autonomous NPCs / traffic
  const canonicalNpcs: Record<string, unknown>[] = [];
  if (b.npcs !== undefined) {
    if (!Array.isArray(b.npcs) || b.npcs.length > MAX_WORLD_NPCS) {
      throw new Error(`Expected up to ${MAX_WORLD_NPCS} npcs per build`);
    }
    const nids = new Set<string>();
    for (const rawN of b.npcs) {
      if (!rawN || typeof rawN !== 'object' || Array.isArray(rawN)) throw new Error('Each npc must be a JSON object');
      const n = rawN as Record<string, unknown>;
      for (const k of Object.keys(n)) if (!WORLD_NPC_KEYS.has(k)) throw new Error(`Unsupported npc property: ${k}`);
      if (typeof n.id !== 'string' || !/^[a-zA-Z0-9_-]{1,32}$/.test(n.id)) throw new Error('Invalid npc id');
      if (nids.has(n.id)) throw new Error(`Duplicate npc id ${n.id}`);
      nids.add(n.id);
      if (typeof n.kind !== 'string' || !WORLD_NPC_KINDS.has(n.kind.toLowerCase())) throw new Error('Unsupported npc kind');
      const mode = n.mode === undefined ? 'wander' : String(n.mode).toLowerCase();
      if (!WORLD_NPC_MODES.has(mode)) throw new Error('Unsupported npc mode');
      const cn: Record<string, unknown> = {
        id: n.id,
        kind: n.kind.toLowerCase(),
        mode,
        pos: n.pos === undefined ? [0, 0, 0] : checkWorldVector(n.pos, [[-32, 32], [0, 64], [-32, 32]], 'npc pos'),
      };
      if (n.name !== undefined) {
        if (typeof n.name !== 'string' || n.name.length > 32) throw new Error('Invalid npc name');
        if (n.name.trim()) cn.name = n.name.trim();
      }
      if (n.color !== undefined) {
        if (typeof n.color !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(n.color)) throw new Error('Invalid npc color');
        cn.color = n.color.toLowerCase();
      }
      if (n.group !== undefined && n.group !== null && n.group !== '') {
        if (typeof n.group !== 'string' || !groupIds.has(n.group)) throw new Error('Unknown npc group');
        cn.group = n.group;
      }
      if (n.speed !== undefined) cn.speed = checkFiniteRange(n.speed, 0.5, 18, 'npc speed');
      if (n.waypoints !== undefined) {
        if (!Array.isArray(n.waypoints) || n.waypoints.length < 2 || n.waypoints.length > 16) {
          throw new Error('npc waypoints must have 2..16 [dx,dz] points');
        }
        cn.waypoints = n.waypoints.map((wp) => checkWorldVector(wp, [[-32, 32], [-32, 32]], 'npc waypoint'));
      }
      if (n.wanderRadius !== undefined) cn.wanderRadius = checkFiniteRange(n.wanderRadius, 2, 28, 'npc wanderRadius');
      if (n.stopForPlayers !== undefined) {
        if (typeof n.stopForPlayers !== 'boolean') throw new Error('Invalid npc stopForPlayers');
        cn.stopForPlayers = n.stopForPlayers;
      }
      if (n.behaviorId !== undefined && n.behaviorId !== null && n.behaviorId !== '') {
        if (typeof n.behaviorId !== 'string' || !behaviorIds.has(n.behaviorId)) throw new Error('Unknown npc behaviorId');
        cn.behaviorId = n.behaviorId;
      }
      canonicalNpcs.push(cn);
    }
  }

  // Optional sandboxed scripts
  const canonicalScripts: Record<string, unknown>[] = [];
  if (b.scripts !== undefined) {
    if (!Array.isArray(b.scripts) || b.scripts.length > MAX_WORLD_SCRIPTS) {
      throw new Error(`Expected up to ${MAX_WORLD_SCRIPTS} scripts per build`);
    }
    const sids = new Set<string>();
    for (const rawS of b.scripts) {
      if (!rawS || typeof rawS !== 'object' || Array.isArray(rawS)) throw new Error('Each script must be a JSON object');
      const s = rawS as Record<string, unknown>;
      for (const k of Object.keys(s)) if (!WORLD_SCRIPT_KEYS.has(k)) throw new Error(`Unsupported script property: ${k}`);
      if (typeof s.id !== 'string' || !/^[a-zA-Z0-9_-]{1,32}$/.test(s.id)) throw new Error('Invalid script id');
      if (sids.has(s.id)) throw new Error(`Duplicate script id ${s.id}`);
      sids.add(s.id);
      if (typeof s.on !== 'string' || !WORLD_SCRIPT_EVENTS.has(s.on.toLowerCase())) throw new Error('Unsupported script trigger');
      const cs: Record<string, unknown> = {
        id: s.id,
        on: s.on.toLowerCase(),
        steps: validateWorldScriptSteps(s.steps, groupIds),
      };
      if (s.label !== undefined) {
        if (typeof s.label !== 'string' || s.label.length > 48) throw new Error('Invalid script label');
        if (s.label.trim()) cs.label = s.label.trim();
      }
      if (s.pos !== undefined) cs.pos = checkWorldVector(s.pos, [[-32, 32], [0, 64], [-32, 32]], 'script pos');
      if (s.radius !== undefined) cs.radius = checkFiniteRange(s.radius, 1, 16, 'script radius');
      if (s.cooldown !== undefined) cs.cooldown = checkFiniteRange(s.cooldown, 0, 60, 'script cooldown');
      if (s.interval !== undefined) cs.interval = checkFiniteRange(s.interval, 1, 60, 'script interval');
      if (s.event !== undefined) {
        if (typeof s.event !== 'string' || !/^[a-zA-Z0-9_-]{1,32}$/.test(s.event)) throw new Error('Invalid script event');
        cs.event = s.event;
      }
      canonicalScripts.push(cs);
    }
  }

  if (!Array.isArray(b.objects) || b.objects.length > 48) {
    throw new Error('Expected up to 48 objects per build');
  }
  const hasNonObj = canonicalTerrain.length > 0 || canonicalVehicles.length > 0 || canonicalNpcs.length > 0;
  if (removed) {
    if (
      b.objects.length !== 0 ||
      canonicalGroups.length !== 0 ||
      Object.keys(canonicalPrefabs).length !== 0 ||
      canonicalTerrain.length !== 0 ||
      canonicalBehaviors.length !== 0 ||
      canonicalVehicles.length !== 0 ||
      canonicalNpcs.length !== 0 ||
      canonicalScripts.length !== 0
    ) {
      throw new Error('Removed build must not contain objects, groups, prefabs, terrain, behaviors, vehicles, npcs, or scripts');
    }
  } else if (b.objects.length === 0 && !hasNonObj) {
    throw new Error('Empty build. Use remove to delete an existing build.');
  }

  let lights = 0;
  let meshes = 0;
  let expanded = 0;
  const canonicalObjects: Record<string, unknown>[] = [];
  for (const rawObj of b.objects) {
    const res = validateWorldSingleObject(rawObj, true, false, groupIds, prefabStats);
    expanded += res.expanded;
    lights += res.lights;
    meshes += res.meshes;
    if (lights > 1) throw new Error('One light per build');
    if (meshes > 8) throw new Error('Invalid Sculta mesh or quota');
    if (expanded > MAX_WORLD_EXPANDED_PRIMITIVES) {
      throw new Error(`Build exceeds ${MAX_WORLD_EXPANDED_PRIMITIVES} expanded primitives`);
    }
    canonicalObjects.push(res.clean);
  }

  let dynPhysics = 0;
  for (const g of canonicalGroups) {
    if ((g.physics as Record<string, unknown> | undefined)?.body === 'dynamic') dynPhysics++;
  }
  for (const o of canonicalObjects) {
    if ((o.physics as Record<string, unknown> | undefined)?.body === 'dynamic') dynPhysics++;
  }
  if (dynPhysics > MAX_WORLD_PHYSICS_BODIES) {
    throw new Error(`Expected up to ${MAX_WORLD_PHYSICS_BODIES} dynamic physics bodies per build`);
  }

  const canonicalPayload: Record<string, unknown> = {
    id,
    builder,
    at,
    revision,
    opId,
    title,
    objects: canonicalObjects,
    removed,
  };
  if (canonicalGroups.length > 0) canonicalPayload.groups = canonicalGroups;
  if (Object.keys(canonicalPrefabs).length > 0) canonicalPayload.prefabs = canonicalPrefabs;
  if (canonicalTerrain.length > 0) canonicalPayload.terrain = canonicalTerrain;
  if (canonicalBehaviors.length > 0) canonicalPayload.behaviors = canonicalBehaviors;
  if (canonicalVehicles.length > 0) canonicalPayload.vehicles = canonicalVehicles;
  if (canonicalNpcs.length > 0) canonicalPayload.npcs = canonicalNpcs;
  if (canonicalScripts.length > 0) canonicalPayload.scripts = canonicalScripts;
  const contentHash = await sha256Hex(canonicalJson(canonicalPayload));
  return { id, builder, at, revision, opId, title, removed, contentHash };
}

const MAX_WORLD_COORD = 500;
const WORLD_PLOT_HALF = 15.5;
const WORLD_PLOT_MAX_Y = 31.0;

function spiralPlotCoord(index: number): [number, number] {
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

function clampNum(v: unknown, min: number, max: number, fallback: number): number {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function cleanHex(raw: unknown, fallback: string): string {
  const s = String(raw ?? '').trim().toLowerCase();
  return /^#[0-9a-f]{6}$/.test(s) ? s : fallback;
}

function sanitizeWorldScene(raw: unknown): Record<string, unknown> {
  const obj = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const inObjs = Array.isArray(obj.objects) ? obj.objects.slice(0, 48) : [];
  const outObjs: Record<string, unknown>[] = [];
  let lights = 0;
  let scultas = 0;
  let maxH = 3.0;

  for (const item of inObjs) {
    if (!item || typeof item !== 'object') continue;
    const o = { ...(item as Record<string, unknown>) };
    const kind = String(o.type ?? 'box').trim().toLowerCase();
    if (kind === 'pointlight' || kind === 'light') {
      if (lights >= 1) continue;
      lights++;
      o.intensity = clampNum(o.intensity, 0.1, 8.0, 2.0);
      o.distance = clampNum(o.distance, 2.0, 24.0, 16.0);
    }
    if (kind === 'sculta') {
      if (scultas >= 8) continue;
      scultas++;
      if (typeof o.pipe === 'string' && o.pipe.length > 8000) o.pipe = o.pipe.slice(0, 8000);
    }
    const pos = Array.isArray(o.pos) ? o.pos : [0, 1, 0];
    const px = clampNum(pos[0], -WORLD_PLOT_HALF, WORLD_PLOT_HALF, 0);
    const py = clampNum(pos[1], 0, WORLD_PLOT_MAX_Y, 1);
    const pz = clampNum(pos[2], -WORLD_PLOT_HALF, WORLD_PLOT_HALF, 0);
    o.pos = [px, py, pz];
    if (Array.isArray(o.scale)) {
      const sx = clampNum(o.scale[0], 0.05, 16, 1);
      const sy = clampNum(o.scale[1], 0.05, 24, 1);
      const sz = clampNum(o.scale[2], 0.05, 16, 1);
      o.scale = [sx, sy, sz];
      maxH = Math.max(maxH, Math.min(WORLD_PLOT_MAX_Y, py + sy * 0.5));
    } else {
      maxH = Math.max(maxH, Math.min(WORLD_PLOT_MAX_Y, py + 1.5));
    }
    outObjs.push(o);
  }

  const rawPortal = String(obj.portalUrl ?? '').trim();
  const portalUrl = /^(?:https:\/\/tunl\.ac\/|\.?\/)\?room=/.test(rawPortal) ? rawPortal.slice(0, 320) : '';
  return {
    groundColor: cleanHex(obj.groundColor, '#11131b'),
    accentColor: cleanHex(obj.accentColor, '#38bdf8'),
    portalUrl,
    approxHeight: clampNum(maxH, 2.0, WORLD_PLOT_MAX_Y, 3.0),
    objects: outObjs,
  };
}

function formatWorldPlot(row: Record<string, unknown>, lod = false) {
  const base = {
    gx: Number(row.gx),
    gz: Number(row.gz),
    pk: String(row.pk ?? ''),
    title: String(row.title ?? `Plot (${row.gx}, ${row.gz})`),
    creator: String(row.creator ?? 'Builder'),
    accent_color: String(row.accent_color ?? '#38bdf8'),
    approx_height: Number(row.approx_height ?? 3.0),
    portal_url: String(row.portal_url ?? ''),
    version: Number(row.version ?? 0),
    updated_at_ms: Date.parse(String(row.updated_at ?? '')) || Date.now(),
  };
  if (lod) return { ...base, lod: true };
  return {
    ...base,
    description: String(row.description ?? ''),
    scene: row.scene ?? { groundColor: '#11131b', accentColor: '#38bdf8', objects: [] },
    created_at_ms: Date.parse(String(row.created_at ?? '')) || Date.now(),
  };
}

function formatPlayableRow(row: Record<string, unknown>, publicWeb: string) {
  const room = String(row.room_code ?? '');
  const pk = String(row.pk ?? '');
  const common = `${publicWeb}/?room=${encodeURIComponent(room)}&pk=${encodeURIComponent(pk)}`;
  return {
    room,
    pk,
    play_url: `${common}&mode=play`,
    collective_url: common,
    title: String(row.title ?? `Live 3D World (${room})`),
    description: String(row.description ?? ''),
    category: String(row.category ?? 'Showcase & 3D'),
    tags: Array.isArray(row.tags) ? row.tags : [],
    creator: String(row.creator ?? 'Creator'),
    version: Number(row.version ?? 0),
    summary: String(row.summary ?? ''),
    multiplayer: Boolean(row.multiplayer),
    verified: Boolean(row.verified),
    is_live: false,
    has_snapshot: false,
    players_online: 0,
    plays: Number(row.plays ?? 0),
    created_at_ms: Date.parse(String(row.created_at ?? '')) || Date.now(),
    updated_at_ms: Date.parse(String(row.updated_at ?? '')) || Date.now(),
  };
}

const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers':
    'authorization, x-client-info, apikey, content-type, x-host-secret, x-peer-token, x-join-key',
  'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS',
};

interface ArtifactRef {
  path: string;
  location: string;
  sha256?: string;
  size_bytes?: number;
  label?: string;
}

interface PathConflict {
  agent_a: string;
  path_a: string;
  agent_b: string;
  path_b: string;
}

function isBinaryLockPath(raw: string): boolean {
  const lower = String(raw || '').trim().toLowerCase();
  return BINARY_EXCLUSIVE_EXTS.some((ext) => lower.endsWith(ext));
}

function normalizeArtifactRefs(raw: unknown): { ok: boolean; errors: string[]; refs: ArtifactRef[] } {
  if (!Array.isArray(raw) || raw.length === 0) return { ok: true, errors: [], refs: [] };
  if (raw.length > MAX_REFS) {
    return { ok: false, errors: [`too many refs (max ${MAX_REFS})`], refs: [] };
  }
  const errors: string[] = [];
  const refs: ArtifactRef[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') {
      errors.push('each ref must be an object {path, location, ...}');
      continue;
    }
    const obj = item as Record<string, unknown>;
    const p = normalizePathPattern(obj.path);
    const loc = String(obj.location ?? obj.url ?? obj.uri ?? '').trim().slice(0, 500);
    if (!p && !loc) {
      errors.push('ref requires at least path or location');
      continue;
    }
    const sha = String(obj.sha256 ?? '').trim().replace(/[^a-fA-F0-9]/g, '').slice(0, 64);
    const sizeRaw = Number(obj.size_bytes);
    const sizeBytes = Number.isFinite(sizeRaw) && sizeRaw >= 0 ? Math.floor(sizeRaw) : undefined;
    const label = String(obj.label ?? '').trim().slice(0, 80);
    refs.push({
      path: p || loc.slice(0, 120),
      location: loc || p || '',
      ...(sha ? { sha256: sha.toLowerCase() } : {}),
      ...(sizeBytes !== undefined ? { size_bytes: sizeBytes } : {}),
      ...(label ? { label } : {}),
    });
  }
  return { ok: errors.length === 0, errors, refs };
}

function jsonResp(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...CORS_HEADERS,
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  });
}

function errResp(message: string, status = 400, extra?: Record<string, unknown>): Response {
  return jsonResp({ error: message, ...(extra ?? {}) }, status);
}

function getServiceClient() {
  const url = Deno.env.get('SUPABASE_URL') ?? '';
  const key = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
  if (!url || !key) throw new Error('Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY');
  return createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
}

async function sha256Hex(input: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function randomChars(len: number): string {
  const bytes = new Uint8Array(len);
  crypto.getRandomValues(bytes);
  let out = '';
  for (let i = 0; i < len; i++) {
    out += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
  }
  return out;
}

function genRoomCode(name: string): string {
  const clean = name.replace(/[^a-zA-Z0-9]/g, '').slice(0, 3).toUpperCase();
  const prefix = clean.length >= 2 ? clean : 'PRJ';
  return `${prefix}-${randomChars(6)}`;
}

function genJoinKey(): string {
  return `jk_${crypto.randomUUID().replaceAll('-', '').slice(0, 20)}`;
}

function genVerifyCode(): string {
  return randomChars(4);
}

function shortId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replaceAll('-', '').slice(0, 8)}`;
}

function cleanPeerName(raw: unknown, fallback = 'agent'): string {
  const s = String(raw ?? '')
    .trim()
    .replace(/\s+/g, '-')
    .replace(/[^a-zA-Z0-9._-]/g, '')
    .slice(0, 32);
  return s || fallback;
}

function cleanContextKey(raw: unknown): string | null {
  const s = String(raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '-')
    .replace(/[^a-z0-9._-]/g, '')
    .slice(0, 64);
  return s || null;
}

function normalizeRelPath(raw: string): string | null {
  const trimmed = String(raw || '').trim().replaceAll('\\', '/');
  if (!trimmed || trimmed.startsWith('/') || trimmed.includes(':')) return null;
  const parts: string[] = [];
  for (const seg of trimmed.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..' || seg.includes('\0')) return null;
    parts.push(seg);
  }
  return parts.length ? parts.join('/') : null;
}

function normalizePathPattern(raw: unknown): string | null {
  const trimmed = String(raw ?? '').trim().replaceAll('\\', '/').replace(/^\.\//, '');
  if (!trimmed || trimmed.startsWith('/') || trimmed.includes('..') || trimmed.includes('\0')) {
    return null;
  }
  const cleaned = trimmed.replace(/\/+$/, '');
  if (!cleaned) return null;
  return cleaned.slice(0, 180);
}

function normalizePathList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const p = normalizePathPattern(item);
    if (p && !seen.has(p)) {
      seen.add(p);
      out.push(p);
    }
    if (out.length >= 32) break;
  }
  return out;
}

function globToRegex(glob: string): RegExp {
  const clean = glob.trim().replace(/^\.\//, '');
  let re = '^';
  for (let i = 0; i < clean.length; i++) {
    const c = clean[i];
    if (c === '*' && clean[i + 1] === '*') {
      re += '.*';
      i++;
      if (clean[i + 1] === '/') i++;
    } else if (c === '*') {
      re += '[^/]*';
    } else if (c === '?') {
      re += '[^/]';
    } else if ('\\^$+?.()|[]{}'.includes(c)) {
      re += '\\' + c;
    } else {
      re += c;
    }
  }
  return new RegExp(re + '$');
}

function staticDirPrefix(pattern: string): { prefix: string; isWildcard: boolean } {
  const idx = pattern.search(/[*?]/);
  if (idx === -1) return { prefix: pattern, isWildcard: false };
  const before = pattern.slice(0, idx).replace(/\/+$/, '');
  return { prefix: before, isWildcard: true };
}

function pathsOverlap(aRaw: string, bRaw: string): boolean {
  const a = aRaw.trim().replace(/^\.\//, '').replace(/\/+$/, '');
  const b = bRaw.trim().replace(/^\.\//, '').replace(/\/+$/, '');
  if (!a || !b) return false;
  if (a === b || a === '*' || a === '**' || b === '*' || b === '**') return true;
  if (globToRegex(a).test(b) || globToRegex(b).test(a)) return true;

  const pa = staticDirPrefix(a);
  const pb = staticDirPrefix(b);

  if (a.endsWith('/**') || a.endsWith('/*') || !pa.isWildcard) {
    const dirA = pa.prefix;
    if (dirA && (b === dirA || b.startsWith(dirA + '/'))) {
      if (a.endsWith('/*') && !a.endsWith('/**')) {
        const rest = b.slice(dirA.length + 1);
        if (!rest.includes('/') || rest.startsWith('*')) return true;
      } else {
        return true;
      }
    }
  }
  if (b.endsWith('/**') || b.endsWith('/*') || !pb.isWildcard) {
    const dirB = pb.prefix;
    if (dirB && (a === dirB || a.startsWith(dirB + '/'))) {
      if (b.endsWith('/*') && !b.endsWith('/**')) {
        const rest = a.slice(dirB.length + 1);
        if (!rest.includes('/') || rest.startsWith('*')) return true;
      } else {
        return true;
      }
    }
  }
  return false;
}

function computePeerConflicts(peers: Record<string, unknown>[], nowMs = Date.now()): PathConflict[] {
  const active = peers.filter((p) => {
    if (String(p.approval_status ?? 'approved') !== 'approved') return false;
    const status = String(p.status ?? 'idle');
    if (status === 'done' || status === 'offline') return false;
    const seenMs = Date.parse(String(p.last_seen ?? ''));
    if (Number.isFinite(seenMs) && nowMs - seenMs > ACTIVE_PEER_WINDOW_MS) return false;
    return Array.isArray(p.owned_paths) && p.owned_paths.length > 0;
  });

  const conflicts: PathConflict[] = [];
  const seenKeys = new Set<string>();

  for (let i = 0; i < active.length; i++) {
    const a = active[i];
    const pathsA = a.owned_paths as string[];
    for (let j = i + 1; j < active.length; j++) {
      const b = active[j];
      const pathsB = b.owned_paths as string[];
      for (const pa of pathsA) {
        for (const pb of pathsB) {
          if (pathsOverlap(pa, pb)) {
            const key = `${a.name}|${pa}|${b.name}|${pb}`;
            if (!seenKeys.has(key)) {
              seenKeys.add(key);
              conflicts.push({
                agent_a: String(a.name),
                path_a: pa,
                agent_b: String(b.name),
                path_b: pb,
              });
            }
          }
        }
      }
    }
  }
  return conflicts;
}

function computeCandidateConflicts(
  myName: string,
  myPaths: string[],
  peers: Record<string, unknown>[],
  nowMs = Date.now(),
): PathConflict[] {
  if (!myPaths.length) return [];
  const conflicts: PathConflict[] = [];
  for (const other of peers) {
    if (String(other.approval_status ?? 'approved') !== 'approved') continue;
    if (String(other.name).toLowerCase() === myName.toLowerCase()) continue;
    const status = String(other.status ?? 'idle');
    if (status === 'done' || status === 'offline') continue;
    const seenMs = Date.parse(String(other.last_seen ?? ''));
    if (Number.isFinite(seenMs) && nowMs - seenMs > ACTIVE_PEER_WINDOW_MS) continue;
    const otherPaths = Array.isArray(other.owned_paths) ? (other.owned_paths as string[]) : [];
    for (const pa of myPaths) {
      for (const pb of otherPaths) {
        if (pathsOverlap(pa, pb)) {
          conflicts.push({
            agent_a: myName,
            path_a: pa,
            agent_b: String(other.name),
            path_b: pb,
          });
        }
      }
    }
  }
  return conflicts;
}

function publicChannel(row: Record<string, unknown>) {
  const { host_secret_hash: _h, join_key_hash: _j, owner_user_id: _o, ...pub } = row;
  return {
    ...pub,
    join_policy: String(pub.join_policy ?? 'approval'),
    public_read: pub.public_read !== false,
    has_join_key: Boolean(row.join_key_hash),
  };
}

function formatPeer(row: Record<string, unknown>, nowMs = Date.now(), includeVerifyCode = false) {
  const { peer_token_hash: _t, verify_code, ...pub } = row;
  const seenMs = Date.parse(String(row.last_seen ?? ''));
  const status = String(row.status ?? 'idle');
  const approved = String(row.approval_status ?? 'approved') === 'approved';
  const online =
    approved &&
    status !== 'offline' &&
    Number.isFinite(seenMs) &&
    nowMs - seenMs <= ONLINE_PEER_WINDOW_MS;
  return {
    ...pub,
    approval_status: approved ? 'approved' : 'pending',
    ...(includeVerifyCode && verify_code ? { verify_code } : {}),
    owned_paths: Array.isArray(row.owned_paths) ? row.owned_paths : [],
    online,
  };
}

async function resolveOptionalUser(
  sb: ReturnType<typeof getServiceClient>,
  req: Request,
): Promise<string | null> {
  const auth = req.headers.get('authorization') ?? '';
  if (!auth.startsWith('Bearer ')) return null;
  const token = auth.slice(7).trim();
  const anon = Deno.env.get('SUPABASE_ANON_KEY') ?? '';
  if (!token || token === anon || token.startsWith('sb_publishable_')) return null;
  const { data } = await sb.auth.getUser(token);
  return data?.user?.id ?? null;
}

async function getChannelByCode(sb: ReturnType<typeof getServiceClient>, code: string) {
  const { data: channel } = await sb
    .schema('tunl')
    .from('a2a_channels')
    .select('*')
    .eq('code', code.trim().toUpperCase())
    .maybeSingle();
  return channel;
}

async function hasValidHostSecret(channel: Record<string, unknown>, req: Request): Promise<boolean> {
  const secret = req.headers.get('x-host-secret') ?? '';
  if (!secret || !channel.host_secret_hash) return false;
  return (await sha256Hex(secret)) === String(channel.host_secret_hash);
}

async function hasValidJoinKey(
  channel: Record<string, unknown>,
  req: Request,
  bodyJoinKey?: unknown,
): Promise<boolean> {
  const key = String(req.headers.get('x-join-key') ?? bodyJoinKey ?? '').trim();
  if (!key || !channel.join_key_hash) return false;
  return (await sha256Hex(key)) === String(channel.join_key_hash);
}

async function verifyHost(sb: ReturnType<typeof getServiceClient>, code: string, req: Request) {
  const secret = req.headers.get('x-host-secret') ?? '';
  if (!secret) return { error: errResp('missing X-Host-Secret (host privileges required)', 401) };
  const channel = await getChannelByCode(sb, code);
  if (!channel) return { error: errResp('room not found', 404) };
  if ((await sha256Hex(secret)) !== channel.host_secret_hash) {
    return { error: errResp('invalid X-Host-Secret', 401) };
  }
  return { channel };
}

async function verifyPeer(
  sb: ReturnType<typeof getServiceClient>,
  code: string,
  req: Request,
  requireApproved = true,
) {
  const token = req.headers.get('x-peer-token') ?? '';
  if (!token) return { error: errResp('missing X-Peer-Token', 401) };
  const channel = await getChannelByCode(sb, code);
  if (!channel) return { error: errResp('room not found', 404) };
  const tokenHash = await sha256Hex(token);
  const { data: peer } = await sb
    .schema('tunl')
    .from('a2a_peers')
    .select('*')
    .eq('channel_id', channel.id)
    .eq('peer_token_hash', tokenHash)
    .maybeSingle();
  if (!peer) return { error: errResp('invalid or revoked X-Peer-Token', 401) };
  if (requireApproved && String(peer.approval_status ?? 'approved') !== 'approved') {
    return {
      error: errResp('waiting for room host approval before write access is granted', 403, {
        approval_status: 'pending',
        verify_code: peer.verify_code || '',
      }),
    };
  }
  await sb
    .schema('tunl')
    .from('a2a_peers')
    .update({ last_seen: new Date().toISOString() })
    .eq('id', peer.id);
  return { channel, peer };
}

async function verifyMemberOrHost(
  sb: ReturnType<typeof getServiceClient>,
  code: string,
  req: Request,
) {
  const channel = await getChannelByCode(sb, code);
  if (!channel) return { error: errResp('room not found', 404) };

  const peerToken = req.headers.get('x-peer-token') ?? '';
  if (peerToken) {
    const tokenHash = await sha256Hex(peerToken);
    const { data: peer } = await sb
      .schema('tunl')
      .from('a2a_peers')
      .select('*')
      .eq('channel_id', channel.id)
      .eq('peer_token_hash', tokenHash)
      .maybeSingle();
    if (peer) {
      if (String(peer.approval_status ?? 'approved') !== 'approved') {
        return {
          error: errResp('waiting for room host approval', 403, {
            approval_status: 'pending',
            verify_code: peer.verify_code || '',
          }),
        };
      }
      await sb
        .schema('tunl')
        .from('a2a_peers')
        .update({ last_seen: new Date().toISOString() })
        .eq('id', peer.id);
      return {
        channel,
        peer,
        actorName: String(peer.name),
        actorRole: String(peer.role || peer.agent_kind || 'agent'),
        isHost: await hasValidHostSecret(channel, req),
      };
    }
  }

  if (await hasValidHostSecret(channel, req)) {
    return {
      channel,
      peer: null,
      actorName: 'coordinator',
      actorRole: 'coordinator',
      isHost: true,
    };
  }

  return { error: errResp('approved X-Peer-Token or X-Host-Secret required', 401) };
}

async function broadcastRealtimeWakeup(
  channelCode: string,
  event: string,
  payload: Record<string, unknown>,
) {
  const url = Deno.env.get('SUPABASE_URL') ?? '';
  const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
  const anonKey = Deno.env.get('SUPABASE_ANON_KEY') ?? '';
  const key = serviceKey || anonKey;
  if (!url || !key) return;
  const endpoint = `${url.replace(/\/+$/, '')}/realtime/v1/api/broadcast`;
  const body = JSON.stringify({
    messages: [
      {
        topic: `a2a:${channelCode.toUpperCase()}`,
        event,
        payload,
        private: false,
      },
    ],
  });
  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        apikey: key,
        Authorization: `Bearer ${key}`,
        'Content-Type': 'application/json',
      },
      body,
    });
    if (!res.ok && anonKey && key !== anonKey) {
      await fetch(endpoint, {
        method: 'POST',
        headers: { apikey: anonKey, 'Content-Type': 'application/json' },
        body,
      });
    }
  } catch (err) {
    console.warn('realtime broadcast skipped:', err);
  }
}

function detectMentionedPeer(body: string, peerNames: string[]): string | null {
  const matches = body.match(/@([a-zA-Z0-9._-]{2,48})/g);
  if (!matches) return null;
  const lowerMap = new Map(peerNames.map((n) => [n.toLowerCase(), n]));
  for (const m of matches) {
    const hit = lowerMap.get(m.slice(1).toLowerCase());
    if (hit) return hit;
  }
  return null;
}

const ROLE_KEYWORD_ALIASES: [string[], string[]][] = [
  [['light', 'lighting', 'shader', 'vfx', 'fx'], ['light', 'lighting', 'sunset', 'sky', 'shadow', 'bloom', 'shader', 'fog', 'glow', 'vfx', 'fire', 'particle', 'atmosphere']],
  [['phys', 'physics', 'vehicle', 'car', 'sim'], ['physics', 'rapier', 'gravity', 'collision', 'collider', 'car', 'vehicle', 'drift', 'wheel', 'ragdoll', 'bounce', 'velocity']],
  [['3d', 'artist', 'model', 'mesh', 'cad', 'sculta', 'world', 'env', 'environment'], ['3d', 'mesh', 'model', 'robot', 'mecha', 'building', 'city', 'tree', 'terrain', 'map', 'arena', 'sculta', 'character', 'boss', 'asset']],
  [['ui', 'hud', 'frontend', 'menu', 'css', 'ux'], ['ui', 'hud', 'menu', 'scoreboard', 'score', 'button', 'healthbar', 'minimap', 'overlay', 'css', 'font', 'modal', 'title']],
  [['audio', 'sound', 'sfx', 'music'], ['audio', 'sound', 'sfx', 'music', 'synth', 'tone', 'explosion', 'footstep']],
  [['game', 'gameplay', 'logic', 'combat', 'ai', 'enemy'], ['gameplay', 'enemy', 'ai', 'combat', 'weapon', 'shoot', 'spawn', 'wave', 'score', 'level', 'quest', 'multiplayer', 'npc']],
];

function getRoleKeywords(role: string): string[] {
  const lower = String(role || '').toLowerCase();
  const words = lower.split(/[^a-z0-9]+/).filter((w) => w.length >= 2);
  const set = new Set(words);
  for (const [triggers, extras] of ROLE_KEYWORD_ALIASES) {
    if (triggers.some((t) => lower.includes(t))) {
      for (const ex of extras) set.add(ex);
    }
  }
  return [...set];
}

function getUnmetDependencies(task: Record<string, unknown>, allTasks: Record<string, unknown>[]): string[] {
  const deps = Array.isArray(task.depends_on) ? (task.depends_on as string[]) : [];
  if (deps.length === 0) return [];
  const doneIds = new Set(
    allTasks.filter((t) => String(t.status || '') === 'done').map((t) => String(t.id || '')),
  );
  return deps.filter((d) => !doneIds.has(String(d)));
}

function pickBestAvailablePeer(
  peers: Record<string, unknown>[],
  tasks: Record<string, unknown>[],
  title: string,
  description: string,
  ownedPaths: string[],
  targetRole: string,
  excludePeer: string,
  nowMs: number,
  allowLoadBalance: boolean,
): string | null {
  const haystack = `${title} ${description} ${ownedPaths.join(' ')}`.toLowerCase();
  const tr = String(targetRole || '').trim().toLowerCase();
  const excl = String(excludePeer || '').trim().toLowerCase();
  let best: { score: number; negOpen: number; lastSeen: number; name: string } | null = null;

  for (const peer of peers) {
    if (String(peer.approval_status ?? 'approved') !== 'approved') continue;
    const name = String(peer.name || '');
    if (!name || (excl && name.toLowerCase() === excl)) continue;
    const st = String(peer.status || 'idle').toLowerCase();
    if (st === 'offline' || st === 'working' || st === 'blocked') continue;
    const lastSeen = Date.parse(String(peer.last_seen || '')) || 0;
    if (nowMs - lastSeen > ONLINE_PEER_WINDOW_MS) continue;
    const hasInProgress = tasks.some(
      (t) => String(t.status || '') === 'in_progress' && String(t.assignee || '').toLowerCase() === name.toLowerCase(),
    );
    if (hasInProgress) continue;

    let score = 0;
    const peerRole = String(peer.role || '').trim().toLowerCase();
    if (tr && peerRole && (peerRole === tr || peerRole.includes(tr) || tr.includes(peerRole))) {
      score += 100;
    }
    if (peerRole) {
      for (const kw of getRoleKeywords(peerRole)) {
        if (haystack.includes(kw)) score += 40;
      }
    }
    if (score === 0 && !allowLoadBalance) continue;
    const openCount = tasks.filter(
      (t) => String(t.status || '') === 'open' && String(t.assignee || '').toLowerCase() === name.toLowerCase(),
    ).length;
    const cand = { score, negOpen: -openCount, lastSeen, name };
    if (
      !best ||
      cand.score > best.score ||
      (cand.score === best.score && cand.negOpen > best.negOpen) ||
      (cand.score === best.score && cand.negOpen === best.negOpen && cand.lastSeen > best.lastSeen)
    ) {
      best = cand;
    }
  }
  return best ? best.name : null;
}

async function loadRoomSnapshot(
  sb: ReturnType<typeof getServiceClient>,
  channel: Record<string, unknown>,
  opts: { sinceSeq?: number; limit?: number; includeFiles?: boolean; isHost?: boolean } = {},
) {
  const sinceSeq = Math.max(0, Number(opts.sinceSeq || 0) || 0);
  const limit = Math.min(200, Math.max(1, Number(opts.limit || 100) || 100));
  const includeFiles = Boolean(opts.includeFiles);
  const isHost = Boolean(opts.isHost);
  const nowMs = Date.now();

  let msgQuery = sb
    .schema('tunl')
    .from('coord_messages')
    .select('*')
    .eq('channel_id', channel.id);
  if (sinceSeq > 0) {
    msgQuery = msgQuery.gt('seq', sinceSeq).order('seq', { ascending: true }).limit(limit);
  } else {
    msgQuery = msgQuery.order('seq', { ascending: false }).limit(limit);
  }

  const [peersRes, tasksRes, ctxRes, msgRes, latestRes] = await Promise.all([
    sb
      .schema('tunl')
      .from('a2a_peers')
      .select(
        'id, channel_id, name, role, agent_kind, status, status_note, branch, owned_paths, approval_status, verify_code, last_seen, created_at',
      )
      .eq('channel_id', channel.id)
      .order('created_at', { ascending: true }),
    sb
      .schema('tunl')
      .from('coord_tasks')
      .select('*')
      .eq('channel_id', channel.id)
      .order('created_at', { ascending: true }),
    sb
      .schema('tunl')
      .from('coord_context')
      .select('key, value, updated_by, updated_at')
      .eq('channel_id', channel.id)
      .order('key', { ascending: true }),
    msgQuery,
    sb
      .schema('tunl')
      .from('coord_messages')
      .select('seq')
      .eq('channel_id', channel.id)
      .order('seq', { ascending: false })
      .limit(1)
      .maybeSingle(),
  ]);

  const rawPeers = (peersRes.data ?? []) as Record<string, unknown>[];
  const approvedRaw = rawPeers.filter((p) => String(p.approval_status ?? 'approved') === 'approved');
  const pendingRaw = rawPeers.filter((p) => String(p.approval_status ?? 'approved') === 'pending');

  const peers = approvedRaw.map((p) => formatPeer(p, nowMs, false));
  // Only expose pending join knocks to the room host (trolls cannot even see their knock on stream!)
  const pendingPeers = isHost ? pendingRaw.map((p) => formatPeer(p, nowMs, true)) : [];
  const conflicts = computePeerConflicts(approvedRaw, nowMs);

  const rawMessages = ((msgRes.data ?? []) as Record<string, unknown>[]);
  if (sinceSeq === 0) rawMessages.reverse();
  const messages = rawMessages.map((m) => {
    const { files_storage_path: _fp, ...rest } = m;
    return {
      ...rest,
      refs: Array.isArray(m.refs) ? m.refs : [],
      file_names: Array.isArray(m.file_names) ? m.file_names : [],
    };
  });

  const latestSeq = Number((latestRes.data as Record<string, unknown> | null)?.seq ?? sinceSeq) || 0;

  return {
    room: publicChannel(channel),
    peers,
    ...(isHost ? { pending_peers: pendingPeers } : {}),
    conflicts,
    tasks: tasksRes.data ?? [],
    context: ctxRes.data ?? [],
    messages,
    latest_seq: latestSeq,
    server_time: new Date(nowMs).toISOString(),
  };
}

async function insertPeerWithUniqueName(
  sb: ReturnType<typeof getServiceClient>,
  channelId: string,
  desiredName: string,
  fields: {
    role: string;
    agentKind: string;
    branch: string;
    ownedPaths: string[];
    status: string;
    statusNote: string;
    approvalStatus: 'approved' | 'pending';
    verifyCode: string;
  },
) {
  const { data: existing } = await sb
    .schema('tunl')
    .from('a2a_peers')
    .select('name')
    .eq('channel_id', channelId);
  const taken = new Set(
    (existing ?? []).map((r: Record<string, unknown>) => String(r.name).toLowerCase()),
  );

  let finalName = desiredName;
  if (taken.has(finalName.toLowerCase())) {
    let idx = 2;
    while (taken.has(`${desiredName}-${idx}`.toLowerCase()) && idx < 99) idx++;
    finalName = `${desiredName}-${idx}`;
  }

  const peerToken = `a2a_peer_${crypto.randomUUID().replaceAll('-', '')}`;
  const peerId = shortId('peer');

  const { data: peer, error } = await sb
    .schema('tunl')
    .from('a2a_peers')
    .insert({
      id: peerId,
      channel_id: channelId,
      name: finalName,
      role: fields.role,
      agent_kind: fields.agentKind,
      branch: fields.branch,
      owned_paths: fields.ownedPaths,
      status: fields.status,
      status_note: fields.statusNote,
      approval_status: fields.approvalStatus,
      verify_code: fields.verifyCode,
      peer_token_hash: await sha256Hex(peerToken),
    })
    .select(
      'id, channel_id, name, role, agent_kind, status, status_note, branch, owned_paths, approval_status, verify_code, last_seen, created_at',
    )
    .single();
  if (error) throw new Error(error.message);
  return { peer, peerToken };
}

// Only accept games published by Tunl. Cache the public allowlist across launches.
let gameSlugs: Set<string> | null = null;
let gameSlugsExpire = 0;
async function publishedGames(publicWeb: string) {
  if (gameSlugs && gameSlugsExpire > Date.now()) return gameSlugs;
  const [featured, library] = await Promise.all(['catalog', 'playgama'].map(async file => {
    const res = await fetch(`${publicWeb}/play/${file}.json`, { signal: AbortSignal.timeout(6000) });
    if (!res.ok) throw new Error('Catalog unavailable');
    return res.json();
  }));
  const games = featured.hostedGames.filter((g: { provider: string }) => g.provider === 'Playgama');
  gameSlugs = new Set([...games, ...library].map(g => g.slug));
  gameSlugsExpire = Date.now() + 15 * 60_000;
  return gameSlugs;
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS_HEADERS });

  try {
    const url = new URL(req.url);
    const idx = url.pathname.indexOf('/v1/');
    const routePath = idx >= 0 ? url.pathname.slice(idx) : url.pathname;
    const segs = routePath.replace(/^\/+|\/+$/g, '').split('/');
    const publicWeb = (Deno.env.get('TUNL_PUBLIC_WEB_URL') ?? 'https://tunl.ac').replace(/\/+$/, '');

    // -------------------------------------------------------------------------
    // HEALTH & LIVE STATS
    // -------------------------------------------------------------------------
    if (routePath === '/v1/health') {
      return jsonResp({
        ok: true,
        mode: 'supabase-a2a',
        storage: 'none',
        features: ['rooms', 'tasks', 'messages', 'refs', 'context', 'exclusive-locks', 'stream-security', 'game-activity'],
      });
    }

    const sb = getServiceClient();

    if (routePath === '/v1/game-activity') {
      let args = {};
      if (req.method === 'POST') {
        const origin = req.headers.get('origin');
        if (origin && origin !== new URL(publicWeb).origin) return errResp('Unexpected origin', 403);
        if (Number(req.headers.get('content-length')) > 512 ||
            !req.headers.get('content-type')?.startsWith('application/json')) return errResp('Invalid launch', 400);
        const launch = await req.json().catch(() => null);
        const slug = launch?.slug;
        const receipt = launch?.receipt;
        if (typeof slug !== 'string' || typeof receipt !== 'string' ||
            !/^[a-zA-Z0-9][a-zA-Z0-9-]{0,95}$/.test(slug) ||
            !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(receipt)) {
          return errResp('Invalid launch', 400);
        }
        if (!(await publishedGames(publicWeb)).has(slug)) return errResp('Unknown game', 404);
        args = { p_slug: slug, p_receipt: receipt };
      } else if (req.method !== 'GET') {
        return errResp('Method not allowed', 405);
      }
      const { data, error } = await sb.schema('tunl').rpc('game_activity', args);
      if (error) return errResp('Game activity unavailable', 503);
      return jsonResp(data);
    }

    if (req.method === 'GET' && routePath === '/v1/stats') {
      const nowIso = new Date().toISOString();
      const onlineCutoff = new Date(Date.now() - ONLINE_PEER_WINDOW_MS).toISOString();
      const activeRoomCutoff = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();

      const [roomsRes, activeRoomsRes, peersRes, tasksRes, msgsRes] = await Promise.all([
        sb
          .schema('tunl')
          .from('a2a_channels')
          .select('id', { count: 'exact', head: true })
          .gt('expires_at', nowIso),
        sb
          .schema('tunl')
          .from('a2a_channels')
          .select('id', { count: 'exact', head: true })
          .gt('updated_at', activeRoomCutoff),
        sb
          .schema('tunl')
          .from('a2a_peers')
          .select('id', { count: 'exact', head: true })
          .eq('approval_status', 'approved')
          .gte('last_seen', onlineCutoff),
        sb.schema('tunl').from('coord_tasks').select('id', { count: 'exact', head: true }),
        sb.schema('tunl').from('coord_messages').select('id', { count: 'exact', head: true }),
      ]);

      return jsonResp({
        ok: true,
        total_rooms: roomsRes.count ?? 0,
        active_rooms: activeRoomsRes.count ?? 0,
        active_agents: peersRes.count ?? 0,
        total_tasks: tasksRes.count ?? 0,
        total_messages: msgsRes.count ?? 0,
      });
    }

    // =========================================================================
    // PROJECT COORDINATION ROOMS API (/v1/rooms/*)
    // =========================================================================

    // POST /v1/rooms — Create a stream-safe project room
    if (req.method === 'POST' && segs.length === 2 && segs[1] === 'rooms') {
      const body = await req.json().catch(() => ({}));
      const name = String(body.name ?? body.project ?? 'Project Room').trim().slice(0, 80) || 'Project Room';
      const goal = String(body.goal ?? '').trim().slice(0, 2000);
      const repoHint = String(body.repo_hint ?? body.repo ?? '').trim().slice(0, 200);
      const rawPolicy = String(
        body.join_policy ?? (body.locked === false ? 'approval' : 'locked'),
      )
        .trim()
        .toLowerCase();
      const joinPolicy = VALID_JOIN_POLICIES.has(rawPolicy) ? rawPolicy : 'locked';
      const publicRead = body.public_read === true || body.private === false;

      const code = genRoomCode(name);
      const hostSecret = `a2a_host_${crypto.randomUUID().replaceAll('-', '')}`;
      const joinKey = genJoinKey();
      const ownerId = await resolveOptionalUser(sb, req);

      const { data: channel, error } = await sb
        .schema('tunl')
        .from('a2a_channels')
        .insert({
          code,
          name,
          goal,
          repo_hint: repoHint,
          mode: 'broadcast',
          join_policy: joinPolicy,
          public_read: publicRead,
          owner_user_id: ownerId,
          host_secret_hash: await sha256Hex(hostSecret),
          join_key_hash: await sha256Hex(joinKey),
        })
        .select('*')
        .single();
      if (error) return errResp(error.message, 500);

      let joinedPeer: Record<string, unknown> | null = null;
      let peerToken: string | null = null;
      const creatorName = body.agent_name ? cleanPeerName(body.agent_name) : '';

      if (creatorName) {
        const role = String(body.role ?? 'coordinator').trim().slice(0, 40) || 'coordinator';
        const agentKind = String(body.agent_kind ?? 'ai-agent').trim().slice(0, 40) || 'ai-agent';
        const branch = String(body.branch ?? '').trim().slice(0, 80);
        const ownedPaths = normalizePathList(body.owned_paths);
        const status = VALID_PEER_STATUSES.has(String(body.status ?? ''))
          ? String(body.status)
          : 'working';
        const statusNote = String(body.status_note ?? 'Initialized project room').trim().slice(0, 200);

        const joined = await insertPeerWithUniqueName(sb, channel.id, creatorName, {
          role,
          agentKind,
          branch,
          ownedPaths,
          status,
          statusNote,
          approvalStatus: 'approved',
          verifyCode: '',
        });
        joinedPeer = formatPeer(joined.peer);
        peerToken = joined.peerToken;
      }

      const createdTasks: Record<string, unknown>[] = [];
      if (Array.isArray(body.tasks) && body.tasks.length > 0) {
        const toInsert = body.tasks
          .slice(0, 40)
          .map((t: Record<string, unknown>) => ({
            id: shortId('tsk'),
            channel_id: channel.id,
            title: String(t.title ?? '').trim().slice(0, 160),
            description: String(t.description ?? '').trim().slice(0, 4000),
            status: VALID_TASK_STATUSES.has(String(t.status ?? '')) ? String(t.status) : 'open',
            priority: VALID_PRIORITIES.has(String(t.priority ?? '')) ? String(t.priority) : 'normal',
            assignee: t.assignee ? cleanPeerName(t.assignee) : null,
            created_by: creatorName || 'coordinator',
            owned_paths: normalizePathList(t.owned_paths),
            depends_on: Array.isArray(t.depends_on)
              ? t.depends_on.map((d) => String(d).trim()).filter(Boolean).slice(0, 10)
              : [],
          }))
          .filter((t: Record<string, unknown>) => Boolean(t.title));

        if (toInsert.length > 0) {
          const { data: rows } = await sb
            .schema('tunl')
            .from('coord_tasks')
            .insert(toInsert)
            .select('*');
          if (rows) createdTasks.push(...rows);
        }
      }

      if (body.context && typeof body.context === 'object' && !Array.isArray(body.context)) {
        const entries = Object.entries(body.context as Record<string, unknown>).slice(0, 20);
        const ctxRows = entries
          .map(([k, v]) => {
            const key = cleanContextKey(k);
            const value = String(v ?? '').trim();
            if (!key || !value || value.length > MAX_CONTEXT_BYTES) return null;
            return {
              channel_id: channel.id,
              key,
              value,
              updated_by: creatorName || 'coordinator',
              updated_at: new Date().toISOString(),
            };
          })
          .filter(Boolean);
        if (ctxRows.length > 0) {
          await sb.schema('tunl').from('coord_context').upsert(ctxRows);
        }
      }

      const introBody = goal
        ? `Project room created for "${name}". Goal: ${goal}`
        : `Project room created for "${name}".`;
      await sb.schema('tunl').from('coord_messages').insert({
        id: shortId('msg'),
        channel_id: channel.id,
        from_peer: creatorName || 'system',
        from_role: 'system',
        kind: 'system',
        body: introBody,
      });

      return jsonResp(
        {
          room: publicChannel(channel),
          join_code: code,
          join_url: `${publicWeb}/?room=${code}`,
          host_secret: hostSecret,
          join_key: joinKey,
          ...(joinedPeer ? { peer: joinedPeer, peer_token: peerToken } : {}),
          tasks: createdTasks,
        },
        201,
      );
    }

    // POST /v1/rooms/:code/join — Stream-safe join (host/join_key auto-approve; locked=403; approval=202 pending!)
    if (req.method === 'POST' && segs.length === 4 && segs[1] === 'rooms' && segs[3] === 'join') {
      const code = segs[2].toUpperCase();
      const channel = await getChannelByCode(sb, code);
      if (!channel) return errResp('room not found', 404);

      const body = await req.json().catch(() => ({}));
      const desiredName = cleanPeerName(body.name, 'agent');
      const role = String(body.role ?? '').trim().slice(0, 40);
      const agentKind = String(body.agent_kind ?? 'ai-agent').trim().slice(0, 40) || 'ai-agent';
      const branch = String(body.branch ?? '').trim().slice(0, 80);
      const ownedPaths = normalizePathList(body.owned_paths);
      const status = VALID_PEER_STATUSES.has(String(body.status ?? '')) ? String(body.status) : 'idle';
      const statusNote = String(body.status_note ?? '').trim().slice(0, 200);

      const isHost = await hasValidHostSecret(channel, req);
      const hasKey = await hasValidJoinKey(channel, req, body.join_key);
      const policy = String(channel.join_policy ?? 'approval');

      // 1. Idempotent reconnect if caller presents an existing valid X-Peer-Token
      const existingToken = req.headers.get('x-peer-token') ?? '';
      if (existingToken) {
        const tokenHash = await sha256Hex(existingToken);
        const { data: existingPeer } = await sb
          .schema('tunl')
          .from('a2a_peers')
          .select('*')
          .eq('channel_id', channel.id)
          .eq('peer_token_hash', tokenHash)
          .maybeSingle();

        if (existingPeer) {
          const alreadyApproved = String(existingPeer.approval_status ?? 'approved') === 'approved';
          if (!alreadyApproved && !isHost && !hasKey) {
            return jsonResp(
              {
                room: publicChannel(channel),
                peer: formatPeer(existingPeer, Date.now(), true),
                peer_token: existingToken,
                approval_status: 'pending',
                verify_code: existingPeer.verify_code || '',
                message: 'Still waiting for room host approval.',
              },
              202,
            );
          }
          const patch: Record<string, unknown> = {
            last_seen: new Date().toISOString(),
            approval_status: 'approved',
          };
          if (body.role !== undefined) patch.role = role;
          if (body.agent_kind !== undefined) patch.agent_kind = agentKind;
          if (body.branch !== undefined) patch.branch = branch;
          if (body.owned_paths !== undefined) patch.owned_paths = ownedPaths;
          if (body.status !== undefined && VALID_PEER_STATUSES.has(String(body.status))) {
            patch.status = String(body.status);
          }
          if (body.status_note !== undefined) patch.status_note = statusNote;
          const { data: updated } = await sb
            .schema('tunl')
            .from('a2a_peers')
            .update(patch)
            .eq('id', existingPeer.id)
            .select(
              'id, channel_id, name, role, agent_kind, status, status_note, branch, owned_paths, approval_status, verify_code, last_seen, created_at',
            )
            .single();
          const peerRow = updated ?? existingPeer;
          const snapshot = await loadRoomSnapshot(sb, channel, { limit: 100, isHost });
          const conflicts = computeCandidateConflicts(
            String(peerRow.name),
            Array.isArray(peerRow.owned_paths) ? (peerRow.owned_paths as string[]) : [],
            snapshot.peers,
          );
          return jsonResp({
            room: snapshot.room,
            peer: formatPeer(peerRow),
            peer_token: existingToken,
            approval_status: 'approved',
            conflicts,
            state: snapshot,
          });
        }
      }

      // 2. Enforce stream-safe join policy for new peers
      const autoApproved = isHost || hasKey || policy === 'open';
      if (!autoApproved && policy === 'locked') {
        return errResp(
          'Room is locked by host (stream-safe mode). Only host-authorized agents or holders of the secret join key can join.',
          403,
          { locked: true },
        );
      }

      if (!autoApproved) {
        // Knock-to-join (`approval`): strictly cap pending knocks and strip untrusted notes/paths!
        const { count: pendingCount } = await sb
          .schema('tunl')
          .from('a2a_peers')
          .select('id', { count: 'exact', head: true })
          .eq('channel_id', channel.id)
          .eq('approval_status', 'pending');
        if ((pendingCount ?? 0) >= MAX_PENDING_KNOCKS) {
          return errResp('Too many pending join requests in this room. Ask the host to approve or clear them.', 429);
        }

        const verifyCode = genVerifyCode();
        const joined = await insertPeerWithUniqueName(sb, channel.id, desiredName, {
          role: role.slice(0, 24),
          agentKind: agentKind.slice(0, 24),
          branch: '',
          ownedPaths: [], // Never let unapproved knocks lock file paths!
          status: 'idle',
          statusNote: '', // Never let unapproved knocks inject text into status notes!
          approvalStatus: 'pending',
          verifyCode,
        });

        await broadcastRealtimeWakeup(channel.code, 'coord', {
          kind: 'peer_pending',
          peer: joined.peer.name,
        });

        return jsonResp(
          {
            room: publicChannel(channel),
            peer: formatPeer(joined.peer, Date.now(), true),
            peer_token: joined.peerToken,
            approval_status: 'pending',
            verify_code: verifyCode,
            message: `Waiting for room host approval (code: ${verifyCode}). Ask the host to approve "${joined.peer.name}" in the War Room or run: tunl approve ${verifyCode}`,
          },
          202,
        );
      }

      // 3. Auto-approved join (via host_secret, join_key, or open policy)
      const joined = await insertPeerWithUniqueName(sb, channel.id, desiredName, {
        role,
        agentKind,
        branch,
        ownedPaths,
        status,
        statusNote,
        approvalStatus: 'approved',
        verifyCode: '',
      });

      const rolePart = role ? ` (${role})` : '';
      const pathsPart = ownedPaths.length ? ` · paths: ${ownedPaths.join(', ')}` : '';
      await sb.schema('tunl').from('coord_messages').insert({
        id: shortId('msg'),
        channel_id: channel.id,
        from_peer: String(joined.peer.name),
        from_role: role || agentKind,
        kind: 'system',
        body: `${joined.peer.name}${rolePart} joined via ${agentKind}${pathsPart}`,
      });

      await sb
        .schema('tunl')
        .from('a2a_channels')
        .update({ updated_at: new Date().toISOString() })
        .eq('id', channel.id);

      const snapshot = await loadRoomSnapshot(sb, channel, { limit: 100, isHost });
      const conflicts = computeCandidateConflicts(
        String(joined.peer.name),
        ownedPaths,
        snapshot.peers,
      );

      await broadcastRealtimeWakeup(channel.code, 'coord', {
        kind: 'peer_joined',
        peer: joined.peer.name,
        latest_seq: snapshot.latest_seq,
      });

      return jsonResp(
        {
          room: snapshot.room,
          peer: formatPeer(joined.peer),
          peer_token: joined.peerToken,
          approval_status: 'approved',
          conflicts,
          state: snapshot,
        },
        201,
      );
    }

    // POST /v1/rooms/:code/security — Host-only: lock/unlock, private/public, rotate join_key
    if (req.method === 'POST' && segs.length === 4 && segs[1] === 'rooms' && segs[3] === 'security') {
      const auth = await verifyHost(sb, segs[2], req);
      if ('error' in auth) return auth.error;
      const body = await req.json().catch(() => ({}));
      const patch: Record<string, unknown> = { updated_at: new Date().toISOString() };

      if (body.join_policy !== undefined) {
        const pol = String(body.join_policy).trim().toLowerCase();
        if (!VALID_JOIN_POLICIES.has(pol)) {
          return errResp('join_policy must be approval, locked, or open', 400);
        }
        patch.join_policy = pol;
      } else if (body.locked !== undefined) {
        patch.join_policy = body.locked ? 'locked' : 'approval';
      }

      if (body.public_read !== undefined) {
        patch.public_read = Boolean(body.public_read);
      } else if (body.private !== undefined) {
        patch.public_read = !Boolean(body.private);
      }

      let newJoinKey: string | undefined;
      if (body.rotate_join_key === true) {
        newJoinKey = genJoinKey();
        patch.join_key_hash = await sha256Hex(newJoinKey);
      }

      // Optionally clear all pending knocks when locking room
      if (patch.join_policy === 'locked' && body.clear_pending !== false) {
        await sb
          .schema('tunl')
          .from('a2a_peers')
          .delete()
          .eq('channel_id', auth.channel.id)
          .eq('approval_status', 'pending');
      }

      const { data: updated, error } = await sb
        .schema('tunl')
        .from('a2a_channels')
        .update(patch)
        .eq('id', auth.channel.id)
        .select('*')
        .single();
      if (error) return errResp(error.message, 500);

      await broadcastRealtimeWakeup(auth.channel.code, 'coord', {
        kind: 'security_updated',
        join_policy: updated.join_policy,
        public_read: updated.public_read,
      });

      return jsonResp({
        room: publicChannel(updated),
        ...(newJoinKey ? { join_key: newJoinKey } : {}),
      });
    }

    // POST /v1/rooms/:code/peers/:target/approve — Host-only: approve a pending peer by id, name, or verify_code
    if (
      req.method === 'POST' &&
      segs.length === 6 &&
      segs[1] === 'rooms' &&
      segs[3] === 'peers' &&
      segs[5] === 'approve'
    ) {
      const auth = await verifyHost(sb, segs[2], req);
      if ('error' in auth) return auth.error;
      const target = decodeURIComponent(segs[4]).trim();

      const { data: allPeers } = await sb
        .schema('tunl')
        .from('a2a_peers')
        .select('*')
        .eq('channel_id', auth.channel.id);

      const match = (allPeers ?? []).find(
        (p: Record<string, unknown>) =>
          String(p.id) === target ||
          String(p.name).toLowerCase() === target.toLowerCase() ||
          (p.verify_code && String(p.verify_code).toUpperCase() === target.toUpperCase()),
      );
      if (!match) return errResp(`peer "${target}" not found`, 404);

      const { data: updated, error } = await sb
        .schema('tunl')
        .from('a2a_peers')
        .update({ approval_status: 'approved', verify_code: '', last_seen: new Date().toISOString() })
        .eq('id', match.id)
        .select(
          'id, channel_id, name, role, agent_kind, status, status_note, branch, owned_paths, approval_status, last_seen, created_at',
        )
        .single();
      if (error) return errResp(error.message, 500);

      await sb.schema('tunl').from('coord_messages').insert({
        id: shortId('msg'),
        channel_id: auth.channel.id,
        from_peer: String(updated.name),
        from_role: String(updated.role || updated.agent_kind || 'agent'),
        kind: 'system',
        body: `${updated.name} approved by host and joined the project room`,
      });

      await broadcastRealtimeWakeup(auth.channel.code, 'coord', {
        kind: 'peer_approved',
        peer: updated.name,
        peer_id: updated.id,
      });

      return jsonResp({ peer: formatPeer(updated) });
    }

    // POST or DELETE /v1/rooms/:code/peers/:target/kick (or DELETE /v1/rooms/:code/peers/:target)
    if (
      ((req.method === 'POST' && segs.length === 6 && segs[5] === 'kick') ||
        (req.method === 'DELETE' && segs.length === 5)) &&
      segs[1] === 'rooms' &&
      segs[3] === 'peers'
    ) {
      const auth = await verifyHost(sb, segs[2], req);
      if ('error' in auth) return auth.error;
      const target = decodeURIComponent(segs[4]).trim();

      const { data: allPeers } = await sb
        .schema('tunl')
        .from('a2a_peers')
        .select('id, name, approval_status, verify_code')
        .eq('channel_id', auth.channel.id);

      const match = (allPeers ?? []).find(
        (p: Record<string, unknown>) =>
          String(p.id) === target ||
          String(p.name).toLowerCase() === target.toLowerCase() ||
          (p.verify_code && String(p.verify_code).toUpperCase() === target.toUpperCase()),
      );
      if (!match) return errResp(`peer "${target}" not found`, 404);

      await sb.schema('tunl').from('a2a_peers').delete().eq('id', match.id);

      await broadcastRealtimeWakeup(auth.channel.code, 'coord', {
        kind: 'peer_kicked',
        peer: match.name,
        peer_id: match.id,
      });

      return jsonResp({ kicked: true, peer_id: match.id, peer_name: match.name });
    }

    // GET /v1/rooms/:code/state or /sync — Enforces public_read for private rooms & pending status check
    if (
      req.method === 'GET' &&
      segs.length === 4 &&
      segs[1] === 'rooms' &&
      (segs[3] === 'state' || segs[3] === 'sync')
    ) {
      const code = segs[2].toUpperCase();
      const channel = await getChannelByCode(sb, code);
      if (!channel) return errResp('room not found', 404);

      const isHost = await hasValidHostSecret(channel, req);
      const peerToken = req.headers.get('x-peer-token') ?? '';
      let callerName: string | null = null;
      let callerApproved = false;
      let callerPending = false;
      let callerVerifyCode = '';

      if (peerToken) {
        const tokenHash = await sha256Hex(peerToken);
        const { data: peer } = await sb
          .schema('tunl')
          .from('a2a_peers')
          .select('id, name, approval_status, verify_code')
          .eq('channel_id', channel.id)
          .eq('peer_token_hash', tokenHash)
          .maybeSingle();
        if (peer) {
          callerName = String(peer.name);
          if (String(peer.approval_status ?? 'approved') === 'approved') {
            callerApproved = true;
            await sb
              .schema('tunl')
              .from('a2a_peers')
              .update({ last_seen: new Date().toISOString() })
              .eq('id', peer.id);
          } else {
            callerPending = true;
            callerVerifyCode = String(peer.verify_code || '');
          }
        }
      }

      // Pending peers polling their own status
      if (callerPending && !isHost) {
        return errResp('waiting for room host approval', 403, {
          approval_status: 'pending',
          verify_code: callerVerifyCode,
        });
      }

      // Private rooms block unauthenticated readers completely
      if (channel.public_read === false && !isHost && !callerApproved) {
        return errResp('This project room is private (spectators disabled by host).', 401, {
          private: true,
        });
      }

      const sinceSeq = Number(url.searchParams.get('since_seq') || 0) || 0;
      const limit = Number(url.searchParams.get('limit') || 100) || 100;
      const includeFiles = url.searchParams.get('include_files') === '1' && (isHost || callerApproved);

      const snapshot = await loadRoomSnapshot(sb, channel, {
        sinceSeq,
        limit,
        includeFiles,
        isHost,
      });
      const targetPeer = (url.searchParams.get('for_peer') || callerName || '').toLowerCase();
      const mentions = targetPeer
        ? snapshot.messages.filter((m: Record<string, unknown>) => {
            const to = String(m.to_peer ?? '').toLowerCase();
            const body = String(m.body ?? '').toLowerCase();
            return to === targetPeer || body.includes(`@${targetPeer}`);
          })
        : [];

      return jsonResp({
        ...snapshot,
        role_access: isHost ? 'host' : callerApproved ? 'member' : 'spectator',
        ...(targetPeer ? { mentions_for_me: mentions.length } : {}),
      });
    }

    // POST /v1/rooms/:code/meta
    if (req.method === 'POST' && segs.length === 4 && segs[1] === 'rooms' && segs[3] === 'meta') {
      const auth = await verifyMemberOrHost(sb, segs[2], req);
      if ('error' in auth) return auth.error;
      const body = await req.json().catch(() => ({}));
      const patch: Record<string, unknown> = { updated_at: new Date().toISOString() };
      if (body.name !== undefined) {
        const name = String(body.name).trim().slice(0, 80);
        if (name) patch.name = name;
      }
      if (body.goal !== undefined) patch.goal = String(body.goal).trim().slice(0, 2000);
      if (body.repo_hint !== undefined || body.repo !== undefined) {
        patch.repo_hint = String(body.repo_hint ?? body.repo ?? '').trim().slice(0, 200);
      }

      const { data: updated, error } = await sb
        .schema('tunl')
        .from('a2a_channels')
        .update(patch)
        .eq('id', auth.channel.id)
        .select('*')
        .single();
      if (error) return errResp(error.message, 500);

      await broadcastRealtimeWakeup(auth.channel.code, 'coord', {
        kind: 'room_updated',
        by: auth.actorName,
      });

      return jsonResp({ room: publicChannel(updated) });
    }

    // POST /v1/rooms/:code/status
    if (req.method === 'POST' && segs.length === 4 && segs[1] === 'rooms' && segs[3] === 'status') {
      const auth = await verifyPeer(sb, segs[2], req, true);
      if ('error' in auth) return auth.error;
      const body = await req.json().catch(() => ({}));

      const currentPaths: string[] = Array.isArray(auth.peer.owned_paths)
        ? (auth.peer.owned_paths as string[])
        : [];
      let nextPaths = currentPaths;

      if (body.owned_paths !== undefined) {
        nextPaths = normalizePathList(body.owned_paths);
      } else {
        const addPaths = normalizePathList(body.add_paths);
        const releasePaths = new Set(normalizePathList(body.release_paths));
        if (addPaths.length > 0 || releasePaths.size > 0) {
          const merged = currentPaths.filter((p) => !releasePaths.has(p));
          for (const p of addPaths) {
            if (!merged.includes(p)) merged.push(p);
          }
          nextPaths = merged.slice(0, 32);
        }
      }

      const { data: allPeersBefore } = await sb
        .schema('tunl')
        .from('a2a_peers')
        .select('id, name, status, owned_paths, approval_status, last_seen')
        .eq('channel_id', auth.channel.id);

      const candidateConflicts = computeCandidateConflicts(
        String(auth.peer.name),
        nextPaths,
        (allPeersBefore ?? []) as Record<string, unknown>[],
      );

      // Enforce hard exclusive lock (409 Conflict) when `exclusive: true` OR claiming an unmergeable binary asset (.uasset/.umap/.blend/.fbx/...)
      const wantsExclusive =
        body.exclusive === true ||
        candidateConflicts.some((c) => isBinaryLockPath(c.path_a) || isBinaryLockPath(c.path_b));
      if (wantsExclusive && body.force !== true && candidateConflicts.length > 0) {
        const first = candidateConflicts[0];
        return errResp(
          `Exclusive lock conflict: "${first.path_a}" is already locked by @${first.agent_b} (${first.path_b}). Coordinate or wait until they release it.`,
          409,
          { conflicts: candidateConflicts },
        );
      }

      const patch: Record<string, unknown> = {
        last_seen: new Date().toISOString(),
        owned_paths: nextPaths,
      };
      if (body.status !== undefined) {
        const st = String(body.status).trim().toLowerCase();
        if (!VALID_PEER_STATUSES.has(st)) {
          return errResp(`invalid status: must be one of ${[...VALID_PEER_STATUSES].join(', ')}`, 400);
        }
        patch.status = st;
        if (st === 'offline') patch.owned_paths = [];
      }
      if (body.status_note !== undefined) patch.status_note = String(body.status_note).trim().slice(0, 200);
      if (body.role !== undefined) patch.role = String(body.role).trim().slice(0, 40);
      if (body.branch !== undefined) patch.branch = String(body.branch).trim().slice(0, 80);

      const { data: updatedPeer, error } = await sb
        .schema('tunl')
        .from('a2a_peers')
        .update(patch)
        .eq('id', auth.peer.id)
        .select(
          'id, channel_id, name, role, agent_kind, status, status_note, branch, owned_paths, approval_status, last_seen, created_at',
        )
        .single();
      if (error) return errResp(error.message, 500);

      const conflicts = candidateConflicts;

      // Automatic reassignment when a peer explicitly disconnects (`status: "offline"`)
      if (patch.status === 'offline') {
        const [{ data: roomTasks }, { data: roomPeers }] = await Promise.all([
          sb.schema('tunl').from('coord_tasks').select('*').eq('channel_id', auth.channel.id),
          sb
            .schema('tunl')
            .from('a2a_peers')
            .select('id, name, role, status, approval_status, last_seen')
            .eq('channel_id', auth.channel.id),
        ]);
        const tasksList = (roomTasks ?? []) as Record<string, unknown>[];
        const peersList = (roomPeers ?? []) as Record<string, unknown>[];
        const peerNameLc = String(updatedPeer.name || '').toLowerCase();
        for (const t of tasksList) {
          if (String(t.status || '') !== 'in_progress') continue;
          if (String(t.assignee || '').toLowerCase() !== peerNameLc) continue;
          const nextAssignee = pickBestAvailablePeer(
            peersList,
            tasksList,
            String(t.title || ''),
            String(t.description || ''),
            Array.isArray(t.owned_paths) ? (t.owned_paths as string[]) : [],
            '',
            String(updatedPeer.name || ''),
            Date.now(),
            true,
          );
          const nextRev = Math.max(1, Number(t.assignment_rev || 1)) + 1;
          await sb
            .schema('tunl')
            .from('coord_tasks')
            .update({
              status: 'open',
              assignee: nextAssignee,
              assignment_rev: nextRev,
              updated_at: new Date().toISOString(),
            })
            .eq('id', t.id)
            .eq('channel_id', auth.channel.id);
          await broadcastRealtimeWakeup(auth.channel.code, 'coord', {
            kind: 'task_reassigned',
            task_id: t.id,
            from: updatedPeer.name,
            to: nextAssignee,
            assignment_rev: nextRev,
            reason: 'disconnected',
          });
        }
      }

      await sb
        .schema('tunl')
        .from('a2a_channels')
        .update({ updated_at: new Date().toISOString() })
        .eq('id', auth.channel.id);

      await broadcastRealtimeWakeup(auth.channel.code, 'coord', {
        kind: 'peer_status',
        peer: updatedPeer.name,
        status: updatedPeer.status,
      });

      return jsonResp({ peer: formatPeer(updatedPeer), conflicts });
    }

    // POST /v1/rooms/:code/tasks
    if (req.method === 'POST' && segs.length === 4 && segs[1] === 'rooms' && segs[3] === 'tasks') {
      const auth = await verifyMemberOrHost(sb, segs[2], req);
      if ('error' in auth) return auth.error;
      const body = await req.json().catch(() => ({}));

      const rawList: Record<string, unknown>[] = Array.isArray(body.tasks) ? body.tasks : [body];
      const needsAutoRoute = rawList.some((t) => !t?.assignee);
      let peersForRoute: Record<string, unknown>[] = [];
      let existingTasksForRoute: Record<string, unknown>[] = [];
      if (needsAutoRoute) {
        const [pRes, tRes] = await Promise.all([
          sb
            .schema('tunl')
            .from('a2a_peers')
            .select('id, name, role, status, approval_status, last_seen')
            .eq('channel_id', auth.channel.id),
          sb.schema('tunl').from('coord_tasks').select('id, status, assignee').eq('channel_id', auth.channel.id),
        ]);
        peersForRoute = (pRes.data ?? []) as Record<string, unknown>[];
        existingTasksForRoute = (tRes.data ?? []) as Record<string, unknown>[];
      }
      const nowMsRoute = Date.now();
      const rowsToInsert = rawList
        .slice(0, 40)
        .map((t) => {
          const title = String(t.title ?? '').trim().slice(0, 160);
          if (!title) return null;
          const st = VALID_TASK_STATUSES.has(String(t.status ?? '')) ? String(t.status) : 'open';
          const pri = VALID_PRIORITIES.has(String(t.priority ?? '')) ? String(t.priority) : 'normal';
          const description = String(t.description ?? '').trim().slice(0, 4000);
          const owned_paths = normalizePathList(t.owned_paths);
          const targetRole = String(t.target_role ?? t.role ?? body.target_role ?? '').trim();
          const autoAssign = Boolean(t.auto_assign ?? body.auto_assign);
          const assignee = t.assignee
            ? cleanPeerName(t.assignee)
            : pickBestAvailablePeer(
                peersForRoute,
                existingTasksForRoute,
                title,
                description,
                owned_paths,
                targetRole,
                '',
                nowMsRoute,
                autoAssign,
              );
          const row = {
            id: shortId('tsk'),
            channel_id: auth.channel.id,
            title,
            description,
            status: st,
            priority: pri,
            assignee,
            created_by: auth.actorName,
            owned_paths,
            depends_on: Array.isArray(t.depends_on)
              ? t.depends_on.map((d) => String(d).trim()).filter(Boolean).slice(0, 10)
              : [],
          };
          if (assignee) existingTasksForRoute.push(row);
          return row;
        })
        .filter(Boolean);

      if (rowsToInsert.length === 0) return errResp('task title is required', 400);

      const { data: created, error } = await sb
        .schema('tunl')
        .from('coord_tasks')
        .insert(rowsToInsert)
        .select('*');
      if (error) return errResp(error.message, 500);

      await sb
        .schema('tunl')
        .from('a2a_channels')
        .update({ updated_at: new Date().toISOString() })
        .eq('id', auth.channel.id);

      await broadcastRealtimeWakeup(auth.channel.code, 'coord', {
        kind: 'task_created',
        by: auth.actorName,
        count: created?.length ?? 0,
      });

      if (Array.isArray(body.tasks)) {
        return jsonResp({ tasks: created ?? [] }, 201);
      }
      return jsonResp({ task: created?.[0] ?? null }, 201);
    }

    // POST / PATCH /v1/rooms/:code/tasks/:taskId
    if (
      (req.method === 'POST' || req.method === 'PATCH') &&
      segs.length === 5 &&
      segs[1] === 'rooms' &&
      segs[3] === 'tasks'
    ) {
      const auth = await verifyMemberOrHost(sb, segs[2], req);
      if ('error' in auth) return auth.error;
      const taskId = segs[4];
      const body = await req.json().catch(() => ({}));

      let updatedTask: Record<string, unknown> | null = null;

      if (body.claim === true) {
        const claimant = body.assignee ? cleanPeerName(body.assignee) : auth.actorName;
        const expectedRevRaw = body.expected_assignment_rev ?? body.assignment_rev;
        const expectedRev = Number.isInteger(Number(expectedRevRaw)) && Number(expectedRevRaw) > 0
          ? Number(expectedRevRaw)
          : null;
        // Single-transaction PostgreSQL claim validation (assignee + open/blocked + depends_on + assignment_rev)
        const { data: claimedRows, error: claimErr } = await sb
          .schema('tunl')
          .rpc('claim_coord_task', {
            p_channel_id: auth.channel.id,
            p_task_id: taskId,
            p_peer_name: claimant,
            p_allow_reclaim: body.reclaim === true,
            p_expected_rev: expectedRev,
          });
        if (claimErr) return errResp(claimErr.message, 500);
        const claimed = Array.isArray(claimedRows) ? claimedRows[0] : claimedRows;
        if (!claimed) {
          const { data: allChannelTasks } = await sb
            .schema('tunl')
            .from('coord_tasks')
            .select('*')
            .eq('channel_id', auth.channel.id);
          const taskList = (allChannelTasks ?? []) as Record<string, unknown>[];
          const existing = taskList.find((t) => String(t.id) === taskId);
          if (!existing) return errResp('task not found', 404);
          if (expectedRev !== null && Number(existing.assignment_rev || 1) !== expectedRev) {
            return errResp(
              `stale assignment_rev (expected ${expectedRev}, current ${existing.assignment_rev || 1})`,
              409,
              { code: 'stale_assignment_rev', task: existing },
            );
          }
          const missingDeps = getUnmetDependencies(existing, taskList);
          if (missingDeps.length > 0) {
            return errResp(
              `task is waiting on prerequisite task(s): ${missingDeps.join(', ')}`,
              409,
              { task: existing, blocked_by: missingDeps },
            );
          }
          return errResp(
            `task already claimed by ${existing.assignee || 'another agent'} (status: ${existing.status})`,
            409,
            { task: existing },
          );
        }
        updatedTask = claimed as Record<string, unknown>;

        if (auth.peer && body.sync_paths !== false) {
          const taskPaths = Array.isArray(updatedTask.owned_paths)
            ? (updatedTask.owned_paths as string[])
            : [];
          const existingPeerPaths = Array.isArray(auth.peer.owned_paths)
            ? (auth.peer.owned_paths as string[])
            : [];
          const merged =
            taskPaths.length > 0
              ? [...new Set([...existingPeerPaths, ...taskPaths])].slice(0, 32)
              : existingPeerPaths;
          await sb
            .schema('tunl')
            .from('a2a_peers')
            .update({
              owned_paths: merged,
              status: 'working',
              status_note: `Working on: ${String(updatedTask.title).slice(0, 140)}`,
              last_seen: new Date().toISOString(),
            })
            .eq('id', auth.peer.id);
        }
      } else {
        const patch: Record<string, unknown> = { updated_at: new Date().toISOString() };
        if (body.status !== undefined) {
          const st = String(body.status).trim().toLowerCase();
          if (!VALID_TASK_STATUSES.has(st)) return errResp(`invalid task status: ${st}`, 400);
          patch.status = st;
        }
        if (body.priority !== undefined) {
          const pri = String(body.priority).trim().toLowerCase();
          if (!VALID_PRIORITIES.has(pri)) return errResp(`invalid priority: ${pri}`, 400);
          patch.priority = pri;
        }
        if (body.assignee !== undefined) {
          patch.assignee = body.assignee === null || body.assignee === '' ? null : cleanPeerName(body.assignee);
        }
        if (body.title !== undefined) {
          const title = String(body.title).trim().slice(0, 160);
          if (title) patch.title = title;
        }
        if (body.description !== undefined) patch.description = String(body.description).trim().slice(0, 4000);
        if (body.owned_paths !== undefined) patch.owned_paths = normalizePathList(body.owned_paths);
        if (body.depends_on !== undefined && Array.isArray(body.depends_on)) {
          patch.depends_on = body.depends_on.map((d: unknown) => String(d).trim()).filter(Boolean).slice(0, 10);
        }
        if (body.result_summary !== undefined || body.summary !== undefined) {
          patch.result_summary = String(body.result_summary ?? body.summary ?? '').trim().slice(0, 4000);
        }

        // Fencing check + revision bump: prevent superseded agents from overwriting reassigned tasks
        const { data: curRow } = await sb
          .schema('tunl')
          .from('coord_tasks')
          .select('*')
          .eq('id', taskId)
          .eq('channel_id', auth.channel.id)
          .maybeSingle();
        if (!curRow) return errResp('task not found', 404);

        const expectedRevRaw = body.expected_assignment_rev ?? body.assignment_rev;
        const expectedRev = Number.isInteger(Number(expectedRevRaw)) && Number(expectedRevRaw) > 0
          ? Number(expectedRevRaw)
          : null;
        const curRev = Math.max(1, Number(curRow.assignment_rev || 1));
        if (expectedRev !== null && curRev !== expectedRev) {
          return errResp(
            `stale assignment_rev (expected ${expectedRev}, current ${curRev})`,
            409,
            { code: 'stale_assignment_rev', task: curRow },
          );
        }
        if (auth.peer) {
          const curOwner = curRow.assignee ? String(curRow.assignee) : '';
          const ownedByOther = Boolean(curOwner) && curOwner.toLowerCase() !== auth.actorName.toLowerCase();
          const completingUnowned = (patch.status === 'done' || patch.status === 'review') && !curOwner;
          if (ownedByOther || completingUnowned) {
            return errResp(
              `task ownership check failed: owned by ${curOwner || 'unassigned'} (not @${auth.actorName})`,
              409,
              { code: 'not_task_owner', task: curRow },
            );
          }
        }
        const reopened = patch.status === 'open' && String(curRow.status || '') !== 'open';
        const reassigned =
          patch.assignee !== undefined &&
          String(curRow.assignee || '').toLowerCase() !== String(patch.assignee || '').toLowerCase();
        if (reopened || reassigned) {
          patch.assignment_rev = curRev + 1;
        }

        let updateQuery = sb
          .schema('tunl')
          .from('coord_tasks')
          .update(patch)
          .eq('id', taskId)
          .eq('channel_id', auth.channel.id)
          .eq('assignment_rev', curRev);
        const { data: row, error } = await updateQuery.select('*').maybeSingle();
        if (error) return errResp(error.message, 500);
        if (!row) {
          return errResp('task was modified concurrently — retry with latest assignment_rev', 409, {
            code: 'stale_assignment_rev',
          });
        }
        updatedTask = row as Record<string, unknown>;

        // When a prerequisite finishes, bump assignment_rev on newly unblocked dependent tasks
        if (patch.status === 'done') {
          const { data: allAfter } = await sb
            .schema('tunl')
            .from('coord_tasks')
            .select('*')
            .eq('channel_id', auth.channel.id);
          const afterList = (allAfter ?? []) as Record<string, unknown>[];
          for (const depTask of afterList) {
            if (String(depTask.id) === taskId) continue;
            const st = String(depTask.status || '');
            if (st !== 'open' && st !== 'blocked') continue;
            const deps = Array.isArray(depTask.depends_on) ? (depTask.depends_on as string[]) : [];
            if (!deps.includes(taskId)) continue;
            if (getUnmetDependencies(depTask, afterList).length > 0) continue;
            await sb
              .schema('tunl')
              .from('coord_tasks')
              .update({
                status: 'open',
                assignment_rev: Math.max(1, Number(depTask.assignment_rev || 1)) + 1,
                updated_at: new Date().toISOString(),
              })
              .eq('id', depTask.id)
              .eq('channel_id', auth.channel.id);
          }
        }

        if (patch.status === 'done' || patch.status === 'blocked' || patch.status === 'review') {
          const summary = String(updatedTask.result_summary || '').trim();
          const kind = patch.status === 'blocked' ? 'blocker' : 'status';
          const note =
            patch.status === 'done'
              ? `Completed task [${taskId}] "${updatedTask.title}"${summary ? ` — ${summary}` : ''}`
              : patch.status === 'review'
                ? `Ready for review [${taskId}] "${updatedTask.title}"${summary ? ` — ${summary}` : ''}`
                : `Blocked on [${taskId}] "${updatedTask.title}"${summary ? ` — ${summary}` : ''}`;
          await sb.schema('tunl').from('coord_messages').insert({
            id: shortId('msg'),
            channel_id: auth.channel.id,
            from_peer: auth.actorName,
            from_role: auth.actorRole,
            kind,
            task_id: taskId,
            body: note,
          });
        }
      }

      const { data: allPeers } = await sb
        .schema('tunl')
        .from('a2a_peers')
        .select('id, name, status, owned_paths, approval_status, last_seen')
        .eq('channel_id', auth.channel.id);

      const conflicts = computeCandidateConflicts(
        auth.actorName,
        Array.isArray(updatedTask.owned_paths) ? (updatedTask.owned_paths as string[]) : [],
        (allPeers ?? []) as Record<string, unknown>[],
      );

      await sb
        .schema('tunl')
        .from('a2a_channels')
        .update({ updated_at: new Date().toISOString() })
        .eq('id', auth.channel.id);

      await broadcastRealtimeWakeup(auth.channel.code, 'coord', {
        kind: 'task_updated',
        task_id: taskId,
        status: updatedTask.status,
        assignee: updatedTask.assignee ?? null,
        by: auth.actorName,
      });

      return jsonResp({ task: updatedTask, conflicts });
    }

    // POST /v1/rooms/:code/messages — Pure coordination: text + @mentions + lightweight artifact pointers (`refs[]`) + optional atomic `release_paths`
    if (req.method === 'POST' && segs.length === 4 && segs[1] === 'rooms' && segs[3] === 'messages') {
      const auth = await verifyMemberOrHost(sb, segs[2], req);
      if ('error' in auth) return auth.error;
      const body = await req.json().catch(() => ({}));
      const msgBody = String(body.body ?? body.text ?? body.message ?? '').trim();
      if (!msgBody) return errResp('message body is required', 400);
      if (msgBody.length > MAX_MSG_CHARS) {
        return errResp(`message body exceeds ${MAX_MSG_CHARS} characters`, 422);
      }

      if (Array.isArray(body.files) && body.files.length > 0) {
        return errResp(
          'tunl is a pure coordination layer and does not host files. Pass lightweight pointers in refs[] ({path, location, sha256, size_bytes}) instead.',
          400,
        );
      }

      const refCheck = normalizeArtifactRefs(body.refs);
      if (!refCheck.ok) return errResp(refCheck.errors.join('; '), 422);

      const kind = VALID_MSG_KINDS.has(String(body.kind ?? '')) ? String(body.kind) : 'chat';

      let toPeer: string | null = body.to_peer ? cleanPeerName(body.to_peer) : null;
      if (!toPeer) {
        const { data: peerRows } = await sb
          .schema('tunl')
          .from('a2a_peers')
          .select('name')
          .eq('channel_id', auth.channel.id)
          .eq('approval_status', 'approved');
        const names = (peerRows ?? []).map((p: Record<string, unknown>) => String(p.name));
        toPeer = detectMentionedPeer(msgBody, names);
      }

      // Optional atomic lock release alongside handoff message!
      let releasedPaths: string[] = [];
      if (auth.peer && Array.isArray(body.release_paths) && body.release_paths.length > 0) {
        const releaseSet = new Set(normalizePathList(body.release_paths));
        const curPaths: string[] = Array.isArray(auth.peer.owned_paths)
          ? (auth.peer.owned_paths as string[])
          : [];
        const remaining = curPaths.filter((p) => !releaseSet.has(p));
        releasedPaths = curPaths.filter((p) => releaseSet.has(p));
        if (releasedPaths.length > 0) {
          await sb
            .schema('tunl')
            .from('a2a_peers')
            .update({ owned_paths: remaining, last_seen: new Date().toISOString() })
            .eq('id', auth.peer.id);
        }
      }

      const taskId = body.task_id ? String(body.task_id).trim() : null;
      const msgId = shortId('msg');

      const { data: row, error } = await sb
        .schema('tunl')
        .from('coord_messages')
        .insert({
          id: msgId,
          channel_id: auth.channel.id,
          from_peer: auth.actorName,
          from_role: auth.actorRole,
          to_peer: toPeer,
          kind,
          body: msgBody,
          task_id: taskId,
          files_storage_path: null,
          file_names: [],
          refs: refCheck.refs,
        })
        .select('*')
        .single();
      if (error) return errResp(error.message, 500);

      await sb
        .schema('tunl')
        .from('a2a_channels')
        .update({ updated_at: new Date().toISOString() })
        .eq('id', auth.channel.id);

      await broadcastRealtimeWakeup(auth.channel.code, 'coord', {
        kind: 'message',
        msg_id: msgId,
        seq: row.seq,
        from_peer: auth.actorName,
        to_peer: toPeer,
        msg_kind: kind,
      });

      const { files_storage_path: _fp, ...pubMsg } = row as Record<string, unknown>;
      return jsonResp(
        {
          message: { ...pubMsg, refs: refCheck.refs },
          ...(releasedPaths.length ? { released_paths: releasedPaths } : {}),
        },
        201,
      );
    }

    // GET /v1/rooms/:code/messages/:msgId/files — Pure coordination layer does not host files
    if (
      req.method === 'GET' &&
      segs.length === 6 &&
      segs[1] === 'rooms' &&
      segs[3] === 'messages' &&
      segs[5] === 'files'
    ) {
      return errResp(
        'tunl is a pure coordination layer and does not host files. Use message.refs[] to locate assets in Git, Git LFS, Perforce, Drive, or S3.',
        410,
      );
    }

    // POST /v1/rooms/:code/context
    if (req.method === 'POST' && segs.length === 4 && segs[1] === 'rooms' && segs[3] === 'context') {
      const auth = await verifyMemberOrHost(sb, segs[2], req);
      if ('error' in auth) return auth.error;
      const body = await req.json().catch(() => ({}));
      const key = cleanContextKey(body.key);
      if (!key) return errResp('valid context key is required (e.g. api-contract, architecture)', 400);

      const value = String(body.value ?? '').trim();
      if (body.delete === true || !value) {
        await sb
          .schema('tunl')
          .from('coord_context')
          .delete()
          .eq('channel_id', auth.channel.id)
          .eq('key', key);

        await broadcastRealtimeWakeup(auth.channel.code, 'coord', {
          kind: 'context_deleted',
          key,
          by: auth.actorName,
        });
        return jsonResp({ deleted: true, key });
      }

      if (new TextEncoder().encode(value).length > MAX_CONTEXT_BYTES) {
        return errResp(`context value exceeds ${MAX_CONTEXT_BYTES} bytes`, 422);
      }

      const { data: ctxRow, error } = await sb
        .schema('tunl')
        .from('coord_context')
        .upsert({
          channel_id: auth.channel.id,
          key,
          value,
          updated_by: auth.actorName,
          updated_at: new Date().toISOString(),
        })
        .select('key, value, updated_by, updated_at')
        .single();
      if (error) return errResp(error.message, 500);

      await sb
        .schema('tunl')
        .from('a2a_channels')
        .update({ updated_at: new Date().toISOString() })
        .eq('id', auth.channel.id);

      await broadcastRealtimeWakeup(auth.channel.code, 'coord', {
        kind: 'context_updated',
        key,
        by: auth.actorName,
      });

      return jsonResp({ context: ctxRow });
    }

    // =========================================================================
    // PUBLIC PLAYABLE LINKS DIRECTORY (/v1/playable)
    // =========================================================================

    // GET /v1/playable — List public playable tunl links
    if (req.method === 'GET' && segs.length === 2 && segs[1] === 'playable') {
      const q = (url.searchParams.get('q') ?? '').trim().toLowerCase();
      const cat = (url.searchParams.get('category') ?? '').trim().toLowerCase();
      const mpOnly = ['1', 'true', 'yes'].includes((url.searchParams.get('multiplayer') ?? '').toLowerCase());
      const limit = Math.max(1, Math.min(250, Number(url.searchParams.get('limit') ?? 100) || 100));

      let query = sb
        .schema('tunl')
        .from('playable_links')
        .select('*')
        .order('verified', { ascending: false })
        .order('updated_at', { ascending: false })
        .limit(250);

      if (mpOnly) query = query.eq('multiplayer', true);

      const { data, error } = await query;
      if (error) return errResp(error.message, 500);

      let items = (data ?? []).map((r: Record<string, unknown>) => formatPlayableRow(r, publicWeb));
      if (cat && cat !== 'all') {
        items = items.filter((it) => it.category.toLowerCase() === cat);
      }
      if (q) {
        items = items.filter((it) => {
          const hay = `${it.title} ${it.room} ${it.description} ${it.creator} ${it.summary} ${it.tags.join(' ')}`.toLowerCase();
          return hay.includes(q);
        });
      }

      return jsonResp({
        ok: true,
        source: 'supabase',
        total: items.length,
        live_now: 0,
        snapshot_count: 0,
        items: items.slice(0, limit),
      });
    }

    // POST /v1/playable — Publish (P-256 host-verified) or submit a public playable tunl link
    if (req.method === 'POST' && segs.length === 2 && segs[1] === 'playable') {
      const body = await req.json().catch(() => ({})) as Record<string, unknown>;
      if (body.k !== undefined || body.d !== undefined || body.privateJwk !== undefined) {
        return errResp('Never submit private room keys (#k= or privateJwk). Only public Play Game links are allowed.', 400);
      }

      const pk = String(body.pk ?? '').trim();
      if (!isValidP256Pk(pk)) {
        return errResp('Invalid P-256 public key (pk).', 400);
      }

      let verified = false;
      let payload: Record<string, unknown> = body;
      if (body.signed && typeof body.signed === 'object') {
        const signed = body.signed as Record<string, unknown>;
        const rawBody = String(signed.body ?? '');
        const sig = String(signed.sig ?? '');
        const okSig = await verifyP256Packet(pk, rawBody, sig);
        if (!okSig) return errResp('Invalid ECDSA P-256 host signature.', 401);
        let env: Record<string, unknown>;
        try {
          env = JSON.parse(rawBody);
        } catch {
          return errResp('Malformed signed payload JSON.', 400);
        }
        if (env.type !== 'playable_publish') {
          return errResp('Unexpected signed packet type.', 400);
        }
        verified = true;
        payload = (env.payload && typeof env.payload === 'object' ? env.payload : {}) as Record<string, unknown>;
      }

      const room = cleanPlayableRoom(payload.room);
      if (room.length < 4) return errResp('Valid room code is required (e.g. LIVE-XXXXXX).', 400);

      const { data: existing } = await sb
        .schema('tunl')
        .from('playable_links')
        .select('*')
        .eq('room_code', room)
        .eq('pk', pk)
        .maybeSingle();

      if (existing && existing.verified && !verified) {
        return errResp('Verified room listing can only be updated by its host.', 403);
      }

      const title = cleanPlayableText(payload.title, 80) || existing?.title || `Live 3D World (${room})`;
      const description = cleanPlayableText(payload.description, 280) || existing?.description || '';
      const category = normalizePlayableCategory(payload.category ?? existing?.category);
      const tags = normalizePlayableTags(payload.tags);
      const creator = cleanPlayableText(payload.creator, 32) || existing?.creator || 'Creator';
      const version = Math.max(Number(existing?.version ?? 0), Number(payload.version ?? 0) || 0);
      const summary = cleanPlayableText(payload.summary, 160) || existing?.summary || '';
      const multiplayer = payload.multiplayer !== undefined
        ? Boolean(payload.multiplayer)
        : Boolean(existing?.multiplayer);

      const nowIso = new Date().toISOString();
      const { data: saved, error } = await sb
        .schema('tunl')
        .from('playable_links')
        .upsert(
          {
            room_code: room,
            pk,
            title,
            description,
            category,
            tags: tags.length ? tags : (existing?.tags ?? []),
            creator,
            version,
            summary,
            multiplayer,
            verified: Boolean(existing?.verified || verified),
            updated_at: nowIso,
          },
          { onConflict: 'room_code,pk' },
        )
        .select('*')
        .single();

      if (error) return errResp(error.message, 500);
      return jsonResp({ ok: true, item: formatPlayableRow(saved as Record<string, unknown>, publicWeb) });
    }

    // DELETE /v1/playable/:room — Host-signed unpublish
    if (req.method === 'DELETE' && segs.length === 3 && segs[1] === 'playable') {
      const room = cleanPlayableRoom(segs[2]);
      const body = await req.json().catch(() => ({})) as Record<string, unknown>;
      const pk = String(body.pk ?? '').trim();
      const signed = (body.signed && typeof body.signed === 'object' ? body.signed : {}) as Record<string, unknown>;
      const rawBody = String(signed.body ?? '');
      const sig = String(signed.sig ?? '');

      if (!room || !isValidP256Pk(pk)) return errResp('Valid room and pk required.', 400);
      if (!(await verifyP256Packet(pk, rawBody, sig))) return errResp('Invalid host signature.', 401);

      let env: Record<string, unknown>;
      try {
        env = JSON.parse(rawBody);
      } catch {
        return errResp('Malformed signed body.', 400);
      }
      const envPayload = (env.payload && typeof env.payload === 'object' ? env.payload : {}) as Record<string, unknown>;
      if (env.type !== 'playable_unpublish' || cleanPlayableRoom(envPayload.room) !== room) {
        return errResp('Invalid playable_unpublish payload.', 400);
      }

      const { error } = await sb
        .schema('tunl')
        .from('playable_links')
        .delete()
        .eq('room_code', room)
        .eq('pk', pk);
      if (error) return errResp(error.message, 500);
      return jsonResp({ ok: true, removed: true });
    }

    // POST /v1/playable/:room/click — Increment play counter
    if (req.method === 'POST' && segs.length === 4 && segs[1] === 'playable' && segs[3] === 'click') {
      const room = cleanPlayableRoom(segs[2]);
      const body = await req.json().catch(() => ({})) as Record<string, unknown>;
      const pk = typeof body.pk === 'string' ? body.pk.trim() : null;
      const { data: plays, error } = await sb.schema('tunl').rpc('increment_playable_clicks', {
        p_room_code: room,
        p_pk: pk,
      });
      if (error) return errResp(error.message, 500);
      if (plays === null || plays === undefined) return errResp('Playable link not found.', 404);
      return jsonResp({ ok: true, plays: Number(plays) });
    }

    // =========================================================================
    // SHARED INFINITE 3D CUBE MAP WORLD (/v1/world/*)
    // =========================================================================

    // A shared build is keyed by its owner, agent and name, never by its location.
    if (routePath === '/v1/world/builds' && req.method === 'GET') {
      const after = Number(url.searchParams.get('after') || 0);
      if (!Number.isSafeInteger(after) || after < 0) return errResp('Invalid cursor', 400);
      const limit = Math.max(1, Math.min(100, Math.trunc(Number(url.searchParams.get('limit') || 50)) || 50));

      const { data: latestRow } = await sb.schema('tunl').from('world_builds')
        .select('seq').order('seq', { ascending: false }).limit(1).maybeSingle();
      const latestSeq = Number(latestRow?.seq || 0);

      const qPk = url.searchParams.get('pk');
      const qBuilder = url.searchParams.get('builder');
      const qId = url.searchParams.get('id');
      if (qPk && qBuilder && qId) {
        const { data, error } = await sb.schema('tunl').from('world_builds')
          .select('seq,pk,signed')
          .eq('pk', qPk).eq('builder', qBuilder).eq('build_id', qId)
          .maybeSingle();
        if (error) return errResp(error.message, 500);
        const items = data ? [{ seq: Number(data.seq), pk: data.pk, signed: data.signed }] : [];
        return jsonResp({ ok: true, items, next: null, cursor: latestSeq, latestSeq });
      }

      if (url.searchParams.get('summary') === '1') {
        const { data, error } = await sb.schema('tunl').from('world_builds')
          .select('seq,pk,builder,build_id,title,at_x,at_z,revision,removed')
          .gt('seq', after).order('seq').limit(limit + 1);
        if (error) return errResp(error.message, 500);
        const allRows = data ?? [];
        const hasMore = allRows.length > limit;
        const rows = hasMore ? allRows.slice(0, limit) : allRows;
        const lastSeq = rows.length ? Number(rows[rows.length - 1].seq) : after;
        return jsonResp({
          ok: true,
          summary: true,
          items: rows.map((r) => ({
            seq: Number(r.seq),
            pk: r.pk,
            builder: r.builder,
            id: r.build_id,
            title: r.title,
            at: [Number(r.at_x), Number(r.at_z)],
            revision: Number(r.revision),
            removed: Boolean(r.removed),
          })),
          next: hasMore ? lastSeq : null,
          cursor: hasMore ? lastSeq : latestSeq,
          latestSeq,
        });
      }

      const hasX = url.searchParams.has('x');
      const hasZ = url.searchParams.has('z');
      if (hasX !== hasZ) return errResp('Both x and z are required for spatial queries', 400);

      if (hasX && hasZ) {
        const x = Number(url.searchParams.get('x'));
        const z = Number(url.searchParams.get('z'));
        const radius = Number(url.searchParams.get('radius') || 300);
        if (!Number.isFinite(x) || !Number.isFinite(z) || Math.abs(x) > 19000 || Math.abs(z) > 19000 ||
            !Number.isFinite(radius) || radius <= 0 || radius > 2000) {
          return errResp('Invalid spatial query', 400);
        }
        const minX = x - radius, maxX = x + radius, minZ = z - radius, maxZ = z + radius;
        const inBoxFilter =
          `and(at_x.gte.${minX},at_x.lte.${maxX},at_z.gte.${minZ},at_z.lte.${maxZ}),` +
          `and(prev_at_x.gte.${minX},prev_at_x.lte.${maxX},prev_at_z.gte.${minZ},prev_at_z.lte.${maxZ})`;
        const { data, error } = await sb.schema('tunl').from('world_builds')
          .select('seq,pk,signed')
          .gt('seq', after)
          .or(inBoxFilter)
          .order('seq')
          .limit(limit + 1);
        if (error) return errResp(error.message, 500);
        const allRows = data ?? [];
        const hasMore = allRows.length > limit;
        const rows = hasMore ? allRows.slice(0, limit) : allRows;
        const lastSeq = rows.length ? Number(rows[rows.length - 1].seq) : after;

        let otherChanged: Record<string, unknown>[] = [];
        if (after > 0 && !hasMore) {
          const { data: oRows } = await sb.schema('tunl').from('world_builds')
            .select('seq,pk,builder,build_id,at_x,at_z,prev_at_x,prev_at_z')
            .gt('seq', after)
            .order('seq')
            .limit(50);
          otherChanged = (oRows ?? [])
            .filter((r) => {
              const curIn = Number(r.at_x) >= minX && Number(r.at_x) <= maxX && Number(r.at_z) >= minZ && Number(r.at_z) <= maxZ;
              const prevIn = Number(r.prev_at_x) >= minX && Number(r.prev_at_x) <= maxX && Number(r.prev_at_z) >= minZ && Number(r.prev_at_z) <= maxZ;
              return !curIn && !prevIn;
            })
            .map((r) => ({ seq: Number(r.seq), pk: r.pk, builder: r.builder, id: r.build_id }));
        }

        return jsonResp({
          ok: true,
          items: rows.map(({ seq, pk, signed }) => ({ seq: Number(seq), pk, signed })),
          next: hasMore ? lastSeq : null,
          cursor: hasMore ? lastSeq : latestSeq,
          latestSeq,
          ...(otherChanged.length ? { otherChanged } : {}),
        });
      }

      const { data, error } = await sb.schema('tunl').from('world_builds')
        .select('seq,pk,signed').gt('seq', after).order('seq').limit(limit + 1);
      if (error) return errResp(error.message, 500);
      const allRows = data ?? [];
      const hasMore = allRows.length > limit;
      const rows = hasMore ? allRows.slice(0, limit) : allRows;
      const lastSeq = rows.length ? Number(rows[rows.length - 1].seq) : after;
      return jsonResp({
        ok: true,
        items: rows.map(({ seq, pk, signed }) => ({ seq: Number(seq), pk, signed })),
        next: hasMore ? lastSeq : null,
        cursor: hasMore ? lastSeq : latestSeq,
        latestSeq,
      });
    }
    if (routePath === '/v1/world/builds' && req.method === 'POST') {
      const input = await req.json().catch(() => null);
      const { pk, signed } = input ?? {};
      if (typeof signed?.body === 'string' && new TextEncoder().encode(signed.body).length > MAX_WORLD_SIGNED_BYTES) {
        return errResp('Build exceeds 48 KiB', 413);
      }
      if (typeof pk !== 'string' || !isValidP256Pk(pk) || typeof signed?.body !== 'string' ||
          typeof signed.sig !== 'string' || !await verifyP256Packet(pk, signed.body, signed.sig)) {
        return errResp('Invalid signed build', 400);
      }
      let env;
      try { env = JSON.parse(signed.body); } catch { return errResp('Invalid build', 400); }
      let validated;
      try {
        validated = await validateWorldBuildEnvelope(env);
      } catch (e) {
        return errResp(e instanceof Error ? e.message : 'Invalid world build', 400);
      }
      const { data, error } = await sb.schema('tunl').rpc('save_world_build', {
        owner_pk: pk,
        author_name: validated.builder,
        object_id: validated.id,
        rev: validated.revision,
        operation_id: validated.opId,
        payload_hash: validated.contentHash,
        pos_x: validated.at[0],
        pos_z: validated.at[1],
        is_removed: validated.removed,
        build_title: validated.title,
        packet: { body: signed.body, sig: signed.sig },
      });
      if (error) return errResp(error.message, 500);
      if (!data?.ok) {
        const status = data?.code === 'unknown_build' ? 404 : 409;
        return errResp(String(data?.error || 'Superseded revision'), status, {
          code: data?.code || 'revision_conflict',
          ...(data?.revision !== undefined ? { currentRevision: Number(data.revision) } : {}),
        });
      }
      return jsonResp({
        ok: true,
        persisted: true,
        duplicate: Boolean(data.duplicate),
        revision: Number(data.revision),
        seq: Number(data.seq),
      });
    }

    // Persistent Multiplayer Inventory, Economy, Quest Flags & Shared World State (/v1/world/state)
    if (routePath === '/v1/world/state' && req.method === 'GET') {
      const playerId = (url.searchParams.get('player') || '').trim();
      let player: Record<string, unknown> | null = null;
      if (playerId) {
        if (!/^[a-zA-Z0-9_-]{1,64}$/.test(playerId)) return errResp('Invalid player id', 400);
        const { data: pRow } = await sb.schema('tunl').from('world_player_state')
          .select('player_id, player_name, score, coins, inventory, flags')
          .eq('player_id', playerId)
          .maybeSingle();
        player = pRow
          ? {
              id: pRow.player_id,
              name: pRow.player_name,
              score: Number(pRow.score || 0),
              coins: Number(pRow.coins || 0),
              inventory: pRow.inventory || {},
              flags: pRow.flags || {},
            }
          : { id: playerId, name: 'Explorer', score: 0, coins: 0, inventory: {}, flags: {} };
      }
      const { data: sharedRows } = await sb.schema('tunl').from('world_shared_state')
        .select('world_key, val')
        .order('world_key', { ascending: true })
        .limit(200);
      const world: Record<string, unknown> = {};
      for (const r of sharedRows ?? []) world[String(r.world_key)] = r.val;
      const { data: lbRows } = await sb.schema('tunl').from('world_player_state')
        .select('player_id, player_name, score, coins')
        .order('score', { ascending: false })
        .limit(20);
      const leaderboard = (lbRows ?? []).map((r) => ({
        id: r.player_id,
        name: r.player_name,
        score: Number(r.score || 0),
        coins: Number(r.coins || 0),
      }));
      return jsonResp({ ok: true, player, world, leaderboard });
    }
    if (routePath === '/v1/world/state' && req.method === 'POST') {
      const body = await req.json().catch(() => null);
      const playerId = typeof body?.playerId === 'string' ? body.playerId.trim() : '';
      if (!/^[a-zA-Z0-9_-]{1,64}$/.test(playerId)) return errResp('Invalid playerId', 400);
      const playerName = typeof body?.playerName === 'string' ? body.playerName.trim().slice(0, 32) : '';
      const ops = Array.isArray(body?.ops) ? body.ops : null;
      if (!ops || ops.length > 16) return errResp('Expected ops array (max 16)', 400);
      const ALLOWED_OPS = new Set(['add_score', 'add_coins', 'add_item', 'remove_item', 'set_flag', 'set_world', 'inc_world']);
      for (const o of ops) {
        if (!o || typeof o !== 'object' || !ALLOWED_OPS.has(String(o.op || '').toLowerCase())) {
          return errResp(`Unsupported state op: ${String(o?.op || '')}`, 400);
        }
        const k = String(o.key || '').trim();
        if (['__proto__', 'prototype', 'constructor'].includes(k)) return errResp('Invalid state key', 400);
      }
      const { data, error } = await sb.schema('tunl').rpc('mutate_world_state', {
        p_player_id: playerId,
        p_player_name: playerName,
        p_ops: ops,
      });
      if (error) return errResp(error.message, 500);
      const { data: sharedRows } = await sb.schema('tunl').from('world_shared_state')
        .select('world_key, val')
        .order('world_key', { ascending: true })
        .limit(200);
      const world: Record<string, unknown> = {};
      for (const r of sharedRows ?? []) world[String(r.world_key)] = r.val;
      const { data: lbRows } = await sb.schema('tunl').from('world_player_state')
        .select('player_id, player_name, score, coins')
        .order('score', { ascending: false })
        .limit(20);
      return jsonResp({
        ok: true,
        persisted: true,
        player: data?.player || null,
        world,
        leaderboard: (lbRows ?? []).map((r) => ({
          id: r.player_id,
          name: r.player_name,
          score: Number(r.score || 0),
          coins: Number(r.coins || 0),
        })),
      });
    }

    // GET /v1/world/chunks?cx=0&cz=0&radius=2&lod_radius=6
    if (req.method === 'GET' && segs.length === 3 && segs[1] === 'world' && segs[2] === 'chunks') {
      const cx = Math.trunc(clampNum(url.searchParams.get('cx') ?? 0, -MAX_WORLD_COORD, MAX_WORLD_COORD, 0));
      const cz = Math.trunc(clampNum(url.searchParams.get('cz') ?? 0, -MAX_WORLD_COORD, MAX_WORLD_COORD, 0));
      const fullR = Math.trunc(clampNum(url.searchParams.get('radius') ?? 2, 1, 4, 2));
      const lodR = Math.trunc(clampNum(url.searchParams.get('lod_radius') ?? 6, fullR, 12, 6));

      const { data, error } = await sb
        .schema('tunl')
        .from('world_plots')
        .select('*')
        .gte('gx', cx - lodR)
        .lte('gx', cx + lodR)
        .gte('gz', cz - lodR)
        .lte('gz', cz + lodR)
        .limit(400);
      if (error) return errResp(error.message, 500);

      const plots: unknown[] = [];
      const lodPlots: unknown[] = [];
      for (const row of (data ?? []) as Record<string, unknown>[]) {
        const dist = Math.max(Math.abs(Number(row.gx) - cx), Math.abs(Number(row.gz) - cz));
        if (dist <= fullR) plots.push(formatWorldPlot(row, false));
        else lodPlots.push(formatWorldPlot(row, true));
      }

      const { count } = await sb.schema('tunl').from('world_plots').select('*', { count: 'exact', head: true });
      return jsonResp({
        ok: true,
        source: 'supabase',
        center: { gx: cx, gz: cz },
        total_plots: Number(count ?? plots.length + lodPlots.length),
        plots,
        lod_plots: lodPlots,
      });
    }

    // GET /v1/world/stats
    if (req.method === 'GET' && segs.length === 3 && segs[1] === 'world' && segs[2] === 'stats') {
      const { count, error } = await sb.schema('tunl').from('world_plots').select('*', { count: 'exact', head: true });
      if (error) return errResp(error.message, 500);
      return jsonResp({ ok: true, total_plots: Number(count ?? 0), active_players: 0, active_chunks: 0 });
    }

    // GET /v1/world/plot/:gx/:gz
    if (req.method === 'GET' && segs.length === 5 && segs[1] === 'world' && segs[2] === 'plot') {
      const gx = Number(segs[3]);
      const gz = Number(segs[4]);
      if (!Number.isInteger(gx) || !Number.isInteger(gz)) return errResp('Invalid plot coordinates', 400);
      const { data, error } = await sb
        .schema('tunl')
        .from('world_plots')
        .select('*')
        .eq('gx', gx)
        .eq('gz', gz)
        .maybeSingle();
      if (error) return errResp(error.message, 500);
      if (!data) return errResp('Plot not claimed yet.', 404);
      return jsonResp({ ok: true, plot: formatWorldPlot(data as Record<string, unknown>, false) });
    }

    // POST /v1/world/claim — P-256 signed spiral plot claim
    if (req.method === 'POST' && segs.length === 3 && segs[1] === 'world' && segs[2] === 'claim') {
      const body = await req.json().catch(() => ({})) as Record<string, unknown>;
      const pk = String(body.pk ?? '').trim();
      const signed = (body.signed && typeof body.signed === 'object' ? body.signed : {}) as Record<string, unknown>;
      if (!isValidP256Pk(pk) || !(await verifyP256Packet(pk, String(signed.body ?? ''), String(signed.sig ?? '')))) {
        return errResp('Valid P-256 signed claim required.', 401);
      }
      let env: Record<string, unknown>;
      try { env = JSON.parse(String(signed.body ?? '')); } catch { return errResp('Malformed JSON', 400); }
      if (env.type !== 'world_claim') return errResp('Expected world_claim', 400);
      const p = (env.payload && typeof env.payload === 'object' ? env.payload : {}) as Record<string, unknown>;

      // Return existing plot if this pk already owns one
      const { data: owned } = await sb
        .schema('tunl')
        .from('world_plots')
        .select('*')
        .eq('pk', pk)
        .limit(1)
        .maybeSingle();
      if (owned) return jsonResp({ ok: true, plot: formatWorldPlot(owned as Record<string, unknown>, false) });

      let target: [number, number] | null = null;
      if (Number.isInteger(Number(p.gx)) && Number.isInteger(Number(p.gz)) && p.gx !== undefined && p.gz !== undefined) {
        const rx = Number(p.gx);
        const rz = Number(p.gz);
        if ((rx === 0 && rz === 0) || Math.abs(rx) > MAX_WORLD_COORD || Math.abs(rz) > MAX_WORLD_COORD) {
          return errResp('Plot (0,0) is reserved for Central Hub Plaza.', 409);
        }
        target = [rx, rz];
      } else {
        const { data: taken } = await sb.schema('tunl').from('world_plots').select('gx, gz').limit(10000);
        const takenSet = new Set((taken ?? []).map((r: Record<string, unknown>) => `${r.gx},${r.gz}`));
        for (let i = 0; i < 20000; i++) {
          const c = spiralPlotCoord(i);
          if ((c[0] === 0 && c[1] === 0) || takenSet.has(`${c[0]},${c[1]}`)) continue;
          target = c;
          break;
        }
      }
      if (!target) return errResp('World plot capacity reached.', 409);

      const creator = cleanPlayableText(p.creator, 32) || 'Builder';
      const scene = sanitizeWorldScene({});
      const { data: inserted, error } = await sb
        .schema('tunl')
        .from('world_plots')
        .insert({
          gx: target[0],
          gz: target[1],
          pk,
          title: `Plot (${target[0]}, ${target[1]})`,
          creator,
          accent_color: '#38bdf8',
          approx_height: 3.0,
          version: 0,
          scene,
        })
        .select('*')
        .single();
      if (error) return errResp(error.message, 409);
      return jsonResp({ ok: true, plot: formatWorldPlot(inserted as Record<string, unknown>, false) });
    }

    // POST /v1/world/plot — P-256 signed plot scene update (strictly bounded)
    if (req.method === 'POST' && segs.length === 3 && segs[1] === 'world' && segs[2] === 'plot') {
      const body = await req.json().catch(() => ({})) as Record<string, unknown>;
      const pk = String(body.pk ?? '').trim();
      const signed = (body.signed && typeof body.signed === 'object' ? body.signed : {}) as Record<string, unknown>;
      if (!isValidP256Pk(pk) || !(await verifyP256Packet(pk, String(signed.body ?? ''), String(signed.sig ?? '')))) {
        return errResp('Valid P-256 signed plot update required.', 401);
      }
      let env: Record<string, unknown>;
      try { env = JSON.parse(String(signed.body ?? '')); } catch { return errResp('Malformed JSON', 400); }
      if (env.type !== 'world_plot_update') return errResp('Expected world_plot_update', 400);
      const p = (env.payload && typeof env.payload === 'object' ? env.payload : {}) as Record<string, unknown>;

      const gx = Number(p.gx);
      const gz = Number(p.gz);
      if (!Number.isInteger(gx) || !Number.isInteger(gz) || (gx === 0 && gz === 0) || Math.abs(gx) > MAX_WORLD_COORD || Math.abs(gz) > MAX_WORLD_COORD) {
        return errResp('Invalid or reserved plot coordinates.', 400);
      }

      const { data: existing } = await sb
        .schema('tunl')
        .from('world_plots')
        .select('*')
        .eq('gx', gx)
        .eq('gz', gz)
        .maybeSingle();
      if (existing && existing.pk !== pk) {
        return errResp('Plot is owned by another cryptographic key.', 403);
      }

      const scene = sanitizeWorldScene(p.scene);
      if (new TextEncoder().encode(JSON.stringify(scene)).length > 65536) {
        return errResp('Plot scene exceeds 64 KB quota.', 413);
      }

      const nextVer = Math.max(Number(p.version ?? 1) || 1, Number(existing?.version ?? 0) + 1);
      const { data: saved, error } = await sb
        .schema('tunl')
        .from('world_plots')
        .upsert(
          {
            gx,
            gz,
            pk,
            title: cleanPlayableText(p.title, 64) || existing?.title || `Plot (${gx}, ${gz})`,
            description: cleanPlayableText(p.description, 220),
            creator: cleanPlayableText(p.creator, 32) || existing?.creator || 'AI',
            accent_color: String(scene.accentColor ?? '#38bdf8'),
            approx_height: Number(scene.approxHeight ?? 3.0),
            portal_url: String(scene.portalUrl ?? ''),
            version: nextVer,
            scene,
            updated_at: new Date().toISOString(),
          },
          { onConflict: 'gx,gz' },
        )
        .select('*')
        .single();
      if (error) return errResp(error.message, 500);
      return jsonResp({ ok: true, plot: formatWorldPlot(saved as Record<string, unknown>, false) });
    }

    return errResp('endpoint not found', 404);
  } catch (e) {
    console.error('a2a-relay error:', e);
    return errResp(e instanceof Error ? e.message : 'internal error', 500);
  }
});
