// The public map carries only signed, declarative builds. Invites, prompts, tasks
// and host replies stay on the private session transport.
import { TunlLiveTransport, importHostPublicKey, signHostPacket, verifyHostPacket } from './shared.js';
import { getRuntimeConfig, isSupabaseUrl, resolveRuntimeConfig } from './runtime-config.js';
import { COORD_ANON_KEY, isValidP256PublicKey } from './playable-directory.js';

export const WORLD = 'TUNL-WORLD-1';
const CACHE = 'tunl_world_builds_v1';
const MAX_SIGNED_BODY_BYTES = 49_152;
const MAX_OBJECTS = 48;
const MAX_GROUPS = 16;
const MAX_GROUP_DEPTH = 4;
const MAX_PREFABS = 8;
const MAX_PREFAB_ITEMS = 16;
const MAX_EXPANDED_PRIMITIVES = 160;
const MAX_TERRAIN_STAMPS = 8;
const MAX_BEHAVIORS = 12;
const MAX_VEHICLES = 4;
const MAX_NPCS = 8;
const MAX_SCRIPTS = 8;
const MAX_SCRIPT_STEPS = 48;
const MAX_PHYSICS_BODIES = 16;
const MAX_SCULTA_MESHES = 8;
const MAX_POINT_LIGHTS = 1;
const DEFAULT_RADIUS = 300;
const AREA_CELL = 150;

const ALLOWED_TYPES = new Set(
  'box roundedbox sphere cylinder cone torus torusknot octahedron icosahedron dodecahedron capsule plane ring sculta pointlight prefab'.split(' '),
);
const ALLOWED_MATERIALS = new Set(
  'moss_stone stone wood metal sand concrete lava water'.split(' '),
);
const ALLOWED_ANIM_KINDS = new Set('spin bob bounce orbit sway pulse'.split(' '));
const ALLOWED_PHYSICS_BODIES = new Set('dynamic kinematic fixed'.split(' '));
const ALLOWED_TERRAIN_OPS = new Set('flatten raise lower smooth paint'.split(' '));
const ALLOWED_TERRAIN_BIOMES = new Set('grass meadow forest sand stone snow water path'.split(' '));
const ALLOWED_BEHAVIOR_TRIGGERS = new Set('interact proximity timer'.split(' '));
const ALLOWED_ACTION_KINDS = new Set('door toggle_transform dialog teleport toast toggle_light collectible'.split(' '));
const ALLOWED_VEHICLE_KINDS = new Set('car boat hover kart bike'.split(' '));
const ALLOWED_NPC_KINDS = new Set('villager guard car boat drone creature'.split(' '));
const ALLOWED_NPC_MODES = new Set('patrol loop wander idle'.split(' '));
const ALLOWED_SCRIPT_EVENTS = new Set('interact proximity timer enter_vehicle event'.split(' '));
const ALLOWED_SCRIPT_OPS = new Set([
  'if', 'set', 'inc', 'give_item', 'take_item',
  'move_group', 'toggle_group', 'show_group', 'hide_group',
  'set_light', 'apply_impulse', 'teleport', 'toast', 'dialog', 'emit',
]);
const ALLOWED_SCRIPT_SCOPES = new Set('local flag world score coins'.split(' '));
const ALLOWED_SCRIPT_CMPS = new Set(['==', '!=', '>', '>=', '<', '<=', 'has', 'not_has']);
const FORBIDDEN_SCRIPT_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
const ALLOWED_PAYLOAD_KEYS = new Set([
  'id', 'builder', 'at', 'revision', 'opId', 'title', 'objects', 'removed',
  'groups', 'prefabs', 'terrain', 'behaviors', 'vehicles', 'npcs', 'scripts',
]);
const ALLOWED_GROUP_KEYS = new Set(['id', 'parent', 'pos', 'rot', 'scale', 'anim', 'physics']);
const ALLOWED_PHYSICS_KEYS = new Set(['body', 'mass', 'restitution', 'friction']);
const ALLOWED_TERRAIN_KEYS = new Set(['op', 'pos', 'radius', 'height', 'strength', 'biome']);
const ALLOWED_BEHAVIOR_KEYS = new Set(['id', 'trigger', 'label', 'pos', 'radius', 'cooldown', 'interval', 'target', 'action']);
const ALLOWED_VEHICLE_KEYS = new Set(['id', 'kind', 'label', 'pos', 'rotY', 'group', 'color', 'maxSpeed', 'accel', 'turnSpeed', 'seats']);
const ALLOWED_NPC_KEYS = new Set(['id', 'kind', 'name', 'color', 'group', 'pos', 'speed', 'mode', 'waypoints', 'wanderRadius', 'stopForPlayers', 'behaviorId']);
const ALLOWED_SCRIPT_KEYS = new Set(['id', 'on', 'label', 'pos', 'radius', 'cooldown', 'interval', 'event', 'steps']);
const ALLOWED_ACTION_KEYS = new Set([
  'kind', 'pos', 'rot', 'scale', 'duration', 'speaker', 'text', 'choices',
  'to', 'message', 'onIntensity', 'offIntensity', 'item', 'points', 'respawn',
]);
const ALLOWED_CHOICE_KEYS = new Set(['label', 'reply', 'giveItem', 'teleport', 'toggleTarget']);
const ALLOWED_OBJECT_KEYS = new Set([
  'type', 'pos', 'rot', 'scale', 'pipe', 'ref', 'group', 'color', 'emissive', 'material',
  'emissiveIntensity', 'metalness', 'roughness', 'opacity', 'wireframe',
  'distance', 'intensity', 'anim', 'physics',
]);
const ALLOWED_ANIM_KEYS = new Set(['kind', 'axis', 'speed', 'amp', 'radius', 'bob', 'phase']);

const bytes = (str) => new TextEncoder().encode(str).length;
export const keyOf = (pk, b) => JSON.stringify([pk, b.builder, b.id]);

function check(ok, message, status = 400, extra = {}) {
  if (!ok) {
    throw Object.assign(new Error(message), {
      status,
      rejected: status >= 400 && status < 500,
      retryable: status >= 500,
      ...extra,
    });
  }
}

function normNum(n) {
  return n === 0 ? 0 : n;
}

function checkFiniteRange(v, lo, hi, field) {
  check(typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi, 'Invalid ' + field);
  return normNum(v);
}

function vector(v, bounds, field) {
  check(
    Array.isArray(v) &&
      v.length === bounds.length &&
      v.every((n, i) => typeof n === 'number' && Number.isFinite(n) && n >= bounds[i][0] && n <= bounds[i][1]),
    'Invalid ' + field,
  );
  return v.map(normNum);
}

export function canonicalJson(val) {
  if (val === null) return 'null';
  if (typeof val === 'boolean') return val ? 'true' : 'false';
  if (typeof val === 'number') return JSON.stringify(val === 0 ? 0 : val);
  if (typeof val === 'string') return JSON.stringify(val);
  if (Array.isArray(val)) return '[' + val.map(canonicalJson).join(',') + ']';
  const keys = Object.keys(val).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonicalJson(val[k])).join(',') + '}';
}

export async function sha256Hex(str) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(str));
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('');
}

function cleanAnim(rawAnim, { strict = false } = {}) {
  check(rawAnim && typeof rawAnim === 'object' && !Array.isArray(rawAnim), 'Invalid anim object');
  if (strict) {
    for (const k of Object.keys(rawAnim)) {
      check(ALLOWED_ANIM_KEYS.has(k), 'Unsupported anim property ' + k);
    }
  }
  check(
    typeof rawAnim.kind === 'string' && ALLOWED_ANIM_KINDS.has(rawAnim.kind.toLowerCase()),
    'Unsupported anim.kind',
  );
  const anim = { kind: rawAnim.kind.toLowerCase() };
  if (rawAnim.axis !== undefined) {
    check(
      typeof rawAnim.axis === 'string' && ['x', 'y', 'z'].includes(rawAnim.axis.toLowerCase()),
      'Invalid anim.axis',
    );
    anim.axis = rawAnim.axis.toLowerCase();
  } else {
    anim.axis = 'y';
  }
  const animBounds = [
    ['speed', -6, 6],
    ['amp', 0, 4],
    ['radius', 0.5, 12],
    ['bob', 0, 3],
    ['phase', -6.3, 6.3],
  ];
  for (const [k, lo, hi] of animBounds) {
    if (rawAnim[k] !== undefined) {
      anim[k] = checkFiniteRange(rawAnim[k], lo, hi, 'anim.' + k);
    }
  }
  return anim;
}

function cleanPhysics(rawPhys, { strict = false } = {}) {
  check(rawPhys && typeof rawPhys === 'object' && !Array.isArray(rawPhys), 'Invalid physics object');
  if (strict) {
    for (const k of Object.keys(rawPhys)) {
      check(ALLOWED_PHYSICS_KEYS.has(k), 'Unsupported physics property ' + k);
    }
  }
  check(typeof rawPhys.body === 'string' && ALLOWED_PHYSICS_BODIES.has(rawPhys.body.toLowerCase()), 'Unsupported physics.body');
  const out = { body: rawPhys.body.toLowerCase() };
  if (rawPhys.mass !== undefined) out.mass = checkFiniteRange(rawPhys.mass, 0.2, 500, 'physics.mass');
  if (rawPhys.restitution !== undefined) out.restitution = checkFiniteRange(rawPhys.restitution, 0, 1, 'physics.restitution');
  if (rawPhys.friction !== undefined) out.friction = checkFiniteRange(rawPhys.friction, 0, 2, 'physics.friction');
  return out;
}

function cleanGroups(input, { strict = false } = {}) {
  if (input === undefined) return [];
  check(Array.isArray(input) && input.length <= MAX_GROUPS, `Expected up to ${MAX_GROUPS} groups per build`);
  const ids = new Set();
  const byId = new Map();
  const cleaned = input.map((g) => {
    check(g && typeof g === 'object' && !Array.isArray(g), 'Each group must be an object');
    if (strict) {
      for (const k of Object.keys(g)) {
        check(ALLOWED_GROUP_KEYS.has(k), 'Unsupported group property ' + k);
      }
    }
    check(typeof g.id === 'string' && /^[a-zA-Z0-9_-]{1,32}$/.test(g.id), 'Invalid group id');
    check(!ids.has(g.id), 'Duplicate group id ' + g.id);
    ids.add(g.id);

    const hasParent = g.parent !== undefined && g.parent !== null && g.parent !== '';
    if (hasParent) {
      check(typeof g.parent === 'string' && /^[a-zA-Z0-9_-]{1,32}$/.test(g.parent), 'Invalid group parent');
      check(g.parent !== g.id, 'Group cannot parent itself');
    }
    const yBounds = hasParent ? [-32, 32] : [0, 64];
    const item = {
      id: g.id,
      pos: vector(g.pos === undefined ? [0, 0, 0] : g.pos, [[-32, 32], yBounds, [-32, 32]], 'group position'),
    };
    if (hasParent) item.parent = g.parent;
    if (g.rot !== undefined) item.rot = vector(g.rot, [[-360, 360], [-360, 360], [-360, 360]], 'group rotation');
    if (g.scale !== undefined) item.scale = vector(g.scale, [[0.05, 16], [0.05, 24], [0.05, 16]], 'group scale');
    if (g.anim !== undefined) item.anim = cleanAnim(g.anim, { strict });
    if (g.physics !== undefined) item.physics = cleanPhysics(g.physics, { strict });
    byId.set(item.id, item);
    return item;
  });

  // Verify parent references exist, contain no cycles, and respect max depth.
  for (const g of cleaned) {
    let cur = g;
    let depth = 1;
    const seen = new Set([g.id]);
    while (cur.parent) {
      const p = byId.get(cur.parent);
      check(Boolean(p), 'Unknown group parent ' + cur.parent);
      check(!seen.has(p.id), 'Cycle in group hierarchy');
      seen.add(p.id);
      depth++;
      check(depth <= MAX_GROUP_DEPTH, `Group nesting exceeds max depth ${MAX_GROUP_DEPTH}`);
      cur = p;
    }
  }
  return cleaned;
}

function cleanSingleObject(obj, { strict = false, allowPrefab = true, localSpace = false, groupIds = null, prefabMap = null } = {}) {
  check(obj && typeof obj === 'object' && !Array.isArray(obj), 'Each build object must be an object');
  if (strict) {
    for (const k of Object.keys(obj)) {
      check(ALLOWED_OBJECT_KEYS.has(k), 'Unsupported object property ' + k);
    }
  }
  check(typeof obj.type === 'string', 'Missing world object type');
  const type = obj.type.toLowerCase();
  check(ALLOWED_TYPES.has(type), 'Unsupported world object ' + obj.type);
  if (type === 'prefab') {
    check(allowPrefab, 'Nested prefabs are not allowed');
  }

  let groupId = null;
  if (obj.group !== undefined && obj.group !== null && obj.group !== '') {
    check(allowPrefab, 'Objects inside prefabs cannot specify group');
    check(typeof obj.group === 'string' && groupIds?.has(obj.group), 'Unknown group ' + obj.group);
    groupId = obj.group;
  }

  const yBounds = localSpace || groupId ? [-32, 32] : [0, 64];
  const posInput = obj.pos === undefined ? (localSpace || groupId ? [0, 0, 0] : [0, 1, 0]) : obj.pos;
  const item = { type, pos: vector(posInput, [[-32, 32], yBounds, [-32, 32]], 'position') };
  if (groupId) item.group = groupId;

  if (obj.rot !== undefined) {
    item.rot = vector(obj.rot, [[-360, 360], [-360, 360], [-360, 360]], 'rotation');
  }
  if (obj.scale !== undefined) {
    item.scale = vector(obj.scale, [[0.05, 16], [0.05, 24], [0.05, 16]], 'scale');
  }

  if (type === 'prefab') {
    check(typeof obj.ref === 'string' && prefabMap?.has(obj.ref), 'Unknown prefab ref ' + obj.ref);
    item.ref = obj.ref;
    check(obj.pipe === undefined, 'Prefab object cannot include pipe');
    if (obj.anim !== undefined) item.anim = cleanAnim(obj.anim, { strict });
    return item;
  }

  check(obj.ref === undefined, 'Only prefab objects may include ref');
  if (type === 'sculta') {
    check(
      typeof obj.pipe === 'string' && obj.pipe.trim().length > 0 && obj.pipe.length <= 8000,
      'Invalid Sculta mesh or quota',
    );
    item.pipe = obj.pipe;
  } else if (obj.pipe !== undefined) {
    check(false, 'Only sculta objects may include pipe');
  }

  for (const k of ['color', 'emissive']) {
    if (obj[k] !== undefined) {
      check(typeof obj[k] === 'string' && /^#[0-9a-fA-F]{6}$/.test(obj[k]), 'Invalid ' + k + ': expected #rrggbb');
      item[k] = obj[k].toLowerCase();
    }
  }
  if (obj.material !== undefined) {
    check(
      typeof obj.material === 'string' && ALLOWED_MATERIALS.has(obj.material.toLowerCase()),
      'Unsupported material ' + obj.material,
    );
    item.material = obj.material.toLowerCase();
  }

  const numBounds = [
    ['emissiveIntensity', 0, 4],
    ['metalness', 0, 1],
    ['roughness', 0, 1],
    ['opacity', 0.1, 1],
    ['intensity', 0.1, 8],
    ['distance', 2, 24],
  ];
  for (const [k, lo, hi] of numBounds) {
    if (obj[k] !== undefined) {
      item[k] = checkFiniteRange(obj[k], lo, hi, k);
    }
  }

  if (obj.wireframe !== undefined) {
    check(typeof obj.wireframe === 'boolean', 'Invalid wireframe flag');
    if (obj.wireframe) item.wireframe = true;
  }

  if (obj.anim !== undefined) {
    item.anim = cleanAnim(obj.anim, { strict });
  }
  if (obj.physics !== undefined) {
    check(type !== 'pointlight', 'Pointlight cannot have physics');
    item.physics = cleanPhysics(obj.physics, { strict });
  }
  return item;
}

function cleanPrefabs(input, { strict = false } = {}) {
  if (input === undefined) return { prefabs: null, prefabMap: new Map() };
  check(input && typeof input === 'object' && !Array.isArray(input), 'Invalid prefabs map');
  const entries = Object.entries(input);
  check(entries.length <= MAX_PREFABS, `Expected up to ${MAX_PREFABS} prefabs per build`);
  if (entries.length === 0) return { prefabs: null, prefabMap: new Map() };

  const prefabs = {};
  const prefabMap = new Map();
  for (const [name, list] of entries) {
    check(/^[a-zA-Z0-9_-]{1,32}$/.test(name), 'Invalid prefab name ' + name);
    check(Array.isArray(list) && list.length >= 1 && list.length <= MAX_PREFAB_ITEMS, `Prefab ${name} must have 1..${MAX_PREFAB_ITEMS} objects`);
    const cleaned = list.map((o) => cleanSingleObject(o, { strict, allowPrefab: false, localSpace: true }));
    prefabs[name] = cleaned;
    prefabMap.set(name, cleaned);
  }
  return { prefabs, prefabMap };
}

function cleanTerrain(input, { strict = false } = {}) {
  if (input === undefined) return [];
  check(Array.isArray(input) && input.length <= MAX_TERRAIN_STAMPS, `Expected up to ${MAX_TERRAIN_STAMPS} terrain stamps per build`);
  return input.map((raw) => {
    check(raw && typeof raw === 'object' && !Array.isArray(raw), 'Each terrain stamp must be an object');
    if (strict) {
      for (const k of Object.keys(raw)) {
        check(ALLOWED_TERRAIN_KEYS.has(k), 'Unsupported terrain property ' + k);
      }
    }
    check(typeof raw.op === 'string' && ALLOWED_TERRAIN_OPS.has(raw.op.toLowerCase()), 'Unsupported terrain op');
    const item = {
      op: raw.op.toLowerCase(),
      pos: vector(raw.pos === undefined ? [0, 0] : raw.pos, [[-32, 32], [-32, 32]], 'terrain pos'),
      radius: raw.radius === undefined ? 6 : checkFiniteRange(raw.radius, 1, 24, 'terrain radius'),
    };
    if (raw.height !== undefined) item.height = checkFiniteRange(raw.height, -6, 24, 'terrain height');
    if (raw.strength !== undefined) item.strength = checkFiniteRange(raw.strength, 0.1, 1, 'terrain strength');
    if (raw.biome !== undefined) {
      check(typeof raw.biome === 'string' && ALLOWED_TERRAIN_BIOMES.has(raw.biome.toLowerCase()), 'Unsupported terrain biome');
      item.biome = raw.biome.toLowerCase();
    }
    return item;
  });
}

function cleanBehaviors(input, { strict = false, groupIds = new Set() } = {}) {
  if (input === undefined) return [];
  check(Array.isArray(input) && input.length <= MAX_BEHAVIORS, `Expected up to ${MAX_BEHAVIORS} behaviors per build`);
  const ids = new Set();
  return input.map((raw) => {
    check(raw && typeof raw === 'object' && !Array.isArray(raw), 'Each behavior must be an object');
    if (strict) {
      for (const k of Object.keys(raw)) {
        check(ALLOWED_BEHAVIOR_KEYS.has(k), 'Unsupported behavior property ' + k);
      }
    }
    check(typeof raw.id === 'string' && /^[a-zA-Z0-9_-]{1,32}$/.test(raw.id), 'Invalid behavior id');
    check(!ids.has(raw.id), 'Duplicate behavior id ' + raw.id);
    ids.add(raw.id);

    check(typeof raw.trigger === 'string' && ALLOWED_BEHAVIOR_TRIGGERS.has(raw.trigger.toLowerCase()), 'Unsupported behavior trigger');
    const trigger = raw.trigger.toLowerCase();
    const item = { id: raw.id, trigger };

    if (raw.label !== undefined) {
      check(typeof raw.label === 'string' && raw.label.length <= 48, 'Invalid behavior label');
      const trimmed = raw.label.trim();
      if (trimmed) item.label = trimmed;
    }
    if (raw.pos !== undefined) {
      item.pos = vector(raw.pos, [[-32, 32], [0, 64], [-32, 32]], 'behavior pos');
    }
    if (raw.radius !== undefined) item.radius = checkFiniteRange(raw.radius, 1, 16, 'behavior radius');
    if (raw.cooldown !== undefined) item.cooldown = checkFiniteRange(raw.cooldown, 0, 60, 'behavior cooldown');
    if (raw.interval !== undefined) item.interval = checkFiniteRange(raw.interval, 1, 60, 'behavior interval');
    if (raw.target !== undefined && raw.target !== null && raw.target !== '') {
      check(typeof raw.target === 'string' && groupIds.has(raw.target), 'Unknown behavior target group ' + raw.target);
      item.target = raw.target;
    }

    const act = raw.action;
    check(act && typeof act === 'object' && !Array.isArray(act), 'Missing behavior action');
    if (strict) {
      for (const k of Object.keys(act)) {
        check(ALLOWED_ACTION_KEYS.has(k), 'Unsupported action property ' + k);
      }
    }
    check(typeof act.kind === 'string' && ALLOWED_ACTION_KINDS.has(act.kind.toLowerCase()), 'Unsupported action kind');
    const kind = act.kind.toLowerCase();
    const cleanAct = { kind };

    if (kind === 'door' || kind === 'toggle_transform') {
      check(Boolean(item.target), `Behavior action ${kind} requires a target group id`);
      if (act.pos !== undefined) cleanAct.pos = vector(act.pos, [[-32, 32], [-32, 32], [-32, 32]], 'action pos');
      if (act.rot !== undefined) cleanAct.rot = vector(act.rot, [[-360, 360], [-360, 360], [-360, 360]], 'action rot');
      if (act.scale !== undefined) cleanAct.scale = vector(act.scale, [[0.05, 16], [0.05, 24], [0.05, 16]], 'action scale');
      if (act.duration !== undefined) cleanAct.duration = checkFiniteRange(act.duration, 0.1, 5, 'action duration');
    } else if (kind === 'dialog') {
      if (act.speaker !== undefined) {
        check(typeof act.speaker === 'string' && act.speaker.length <= 40, 'Invalid dialog speaker');
        if (act.speaker.trim()) cleanAct.speaker = act.speaker.trim();
      }
      check(typeof act.text === 'string' && act.text.trim().length > 0 && act.text.length <= 240, 'Invalid dialog text');
      cleanAct.text = act.text.trim();
      if (act.choices !== undefined) {
        check(Array.isArray(act.choices) && act.choices.length >= 1 && act.choices.length <= 4, 'Dialog choices must have 1..4 items');
        cleanAct.choices = act.choices.map((ch) => {
          check(ch && typeof ch === 'object' && !Array.isArray(ch), 'Invalid dialog choice');
          if (strict) {
            for (const ck of Object.keys(ch)) check(ALLOWED_CHOICE_KEYS.has(ck), 'Unsupported choice property ' + ck);
          }
          check(typeof ch.label === 'string' && ch.label.trim().length > 0 && ch.label.length <= 48, 'Invalid choice label');
          check(typeof ch.reply === 'string' && ch.reply.trim().length > 0 && ch.reply.length <= 240, 'Invalid choice reply');
          const cc = { label: ch.label.trim(), reply: ch.reply.trim() };
          if (ch.giveItem !== undefined) {
            check(typeof ch.giveItem === 'string' && ch.giveItem.trim().length > 0 && ch.giveItem.length <= 40, 'Invalid giveItem');
            cc.giveItem = ch.giveItem.trim();
          }
          if (ch.teleport !== undefined) {
            cc.teleport = vector(ch.teleport, [[-19000, 19000], [-19000, 19000]], 'choice teleport');
          }
          if (ch.toggleTarget !== undefined && ch.toggleTarget !== null && ch.toggleTarget !== '') {
            check(typeof ch.toggleTarget === 'string' && groupIds.has(ch.toggleTarget), 'Unknown choice toggleTarget ' + ch.toggleTarget);
            cc.toggleTarget = ch.toggleTarget;
          }
          return cc;
        });
      }
    } else if (kind === 'teleport') {
      cleanAct.to = vector(act.to, [[-19000, 19000], [-19000, 19000]], 'teleport destination [x,z]');
      if (act.message !== undefined) {
        check(typeof act.message === 'string' && act.message.length <= 120, 'Invalid teleport message');
        if (act.message.trim()) cleanAct.message = act.message.trim();
      }
    } else if (kind === 'toast') {
      check(typeof act.text === 'string' && act.text.trim().length > 0 && act.text.length <= 180, 'Invalid toast text');
      cleanAct.text = act.text.trim();
    } else if (kind === 'toggle_light') {
      if (act.onIntensity !== undefined) cleanAct.onIntensity = checkFiniteRange(act.onIntensity, 0, 8, 'onIntensity');
      if (act.offIntensity !== undefined) cleanAct.offIntensity = checkFiniteRange(act.offIntensity, 0, 8, 'offIntensity');
    } else if (kind === 'collectible') {
      check(typeof act.item === 'string' && act.item.trim().length > 0 && act.item.length <= 40, 'Invalid collectible item');
      cleanAct.item = act.item.trim();
      if (act.points !== undefined) {
        const pts = checkFiniteRange(act.points, 1, 1000, 'collectible points');
        check(Number.isInteger(pts), 'collectible points must be an integer');
        cleanAct.points = pts;
      }
      if (act.respawn !== undefined) cleanAct.respawn = checkFiniteRange(act.respawn, 0, 300, 'collectible respawn');
      if (act.message !== undefined) {
        check(typeof act.message === 'string' && act.message.length <= 120, 'Invalid collectible message');
        if (act.message.trim()) cleanAct.message = act.message.trim();
      }
    }

    item.action = cleanAct;
    return item;
  });
}

function cleanVehicles(input, { strict = false, groupIds = new Set() } = {}) {
  if (input === undefined) return [];
  check(Array.isArray(input) && input.length <= MAX_VEHICLES, `Expected up to ${MAX_VEHICLES} vehicles per build`);
  const ids = new Set();
  return input.map((raw) => {
    check(raw && typeof raw === 'object' && !Array.isArray(raw), 'Each vehicle must be an object');
    if (strict) {
      for (const k of Object.keys(raw)) check(ALLOWED_VEHICLE_KEYS.has(k), 'Unsupported vehicle property ' + k);
    }
    check(typeof raw.id === 'string' && /^[a-zA-Z0-9_-]{1,32}$/.test(raw.id), 'Invalid vehicle id');
    check(!ids.has(raw.id), 'Duplicate vehicle id ' + raw.id);
    ids.add(raw.id);
    check(typeof raw.kind === 'string' && ALLOWED_VEHICLE_KINDS.has(raw.kind.toLowerCase()), 'Unsupported vehicle kind');
    const item = {
      id: raw.id,
      kind: raw.kind.toLowerCase(),
      pos: vector(raw.pos === undefined ? [0, 0, 0] : raw.pos, [[-32, 32], [0, 64], [-32, 32]], 'vehicle pos'),
    };
    if (raw.label !== undefined) {
      check(typeof raw.label === 'string' && raw.label.length <= 48, 'Invalid vehicle label');
      if (raw.label.trim()) item.label = raw.label.trim();
    }
    if (raw.rotY !== undefined) item.rotY = checkFiniteRange(raw.rotY, -360, 360, 'vehicle rotY');
    if (raw.group !== undefined && raw.group !== null && raw.group !== '') {
      check(typeof raw.group === 'string' && groupIds.has(raw.group), 'Unknown vehicle group ' + raw.group);
      item.group = raw.group;
    }
    if (raw.color !== undefined) {
      check(typeof raw.color === 'string' && /^#[0-9a-fA-F]{6}$/.test(raw.color), 'Invalid vehicle color');
      item.color = raw.color.toLowerCase();
    }
    if (raw.maxSpeed !== undefined) item.maxSpeed = checkFiniteRange(raw.maxSpeed, 2, 42, 'vehicle maxSpeed');
    if (raw.accel !== undefined) item.accel = checkFiniteRange(raw.accel, 2, 36, 'vehicle accel');
    if (raw.turnSpeed !== undefined) item.turnSpeed = checkFiniteRange(raw.turnSpeed, 0.5, 5, 'vehicle turnSpeed');
    if (raw.seats !== undefined) {
      const s = checkFiniteRange(raw.seats, 1, 4, 'vehicle seats');
      check(Number.isInteger(s), 'vehicle seats must be an integer');
      item.seats = s;
    }
    return item;
  });
}

function cleanNpcs(input, { strict = false, groupIds = new Set(), behaviorIds = new Set() } = {}) {
  if (input === undefined) return [];
  check(Array.isArray(input) && input.length <= MAX_NPCS, `Expected up to ${MAX_NPCS} npcs per build`);
  const ids = new Set();
  return input.map((raw) => {
    check(raw && typeof raw === 'object' && !Array.isArray(raw), 'Each npc must be an object');
    if (strict) {
      for (const k of Object.keys(raw)) check(ALLOWED_NPC_KEYS.has(k), 'Unsupported npc property ' + k);
    }
    check(typeof raw.id === 'string' && /^[a-zA-Z0-9_-]{1,32}$/.test(raw.id), 'Invalid npc id');
    check(!ids.has(raw.id), 'Duplicate npc id ' + raw.id);
    ids.add(raw.id);
    check(typeof raw.kind === 'string' && ALLOWED_NPC_KINDS.has(raw.kind.toLowerCase()), 'Unsupported npc kind');
    const mode = raw.mode === undefined ? 'wander' : String(raw.mode).toLowerCase();
    check(ALLOWED_NPC_MODES.has(mode), 'Unsupported npc mode');
    const item = {
      id: raw.id,
      kind: raw.kind.toLowerCase(),
      mode,
      pos: vector(raw.pos === undefined ? [0, 0, 0] : raw.pos, [[-32, 32], [0, 64], [-32, 32]], 'npc pos'),
    };
    if (raw.name !== undefined) {
      check(typeof raw.name === 'string' && raw.name.length <= 32, 'Invalid npc name');
      if (raw.name.trim()) item.name = raw.name.trim();
    }
    if (raw.color !== undefined) {
      check(typeof raw.color === 'string' && /^#[0-9a-fA-F]{6}$/.test(raw.color), 'Invalid npc color');
      item.color = raw.color.toLowerCase();
    }
    if (raw.group !== undefined && raw.group !== null && raw.group !== '') {
      check(typeof raw.group === 'string' && groupIds.has(raw.group), 'Unknown npc group ' + raw.group);
      item.group = raw.group;
    }
    if (raw.speed !== undefined) item.speed = checkFiniteRange(raw.speed, 0.5, 18, 'npc speed');
    if (raw.waypoints !== undefined) {
      check(Array.isArray(raw.waypoints) && raw.waypoints.length >= 2 && raw.waypoints.length <= 16, 'npc waypoints must have 2..16 [dx,dz] points');
      item.waypoints = raw.waypoints.map((wp) => vector(wp, [[-32, 32], [-32, 32]], 'npc waypoint'));
    }
    if (raw.wanderRadius !== undefined) item.wanderRadius = checkFiniteRange(raw.wanderRadius, 2, 28, 'npc wanderRadius');
    if (raw.stopForPlayers !== undefined) {
      check(typeof raw.stopForPlayers === 'boolean', 'Invalid npc stopForPlayers');
      item.stopForPlayers = raw.stopForPlayers;
    }
    if (raw.behaviorId !== undefined && raw.behaviorId !== null && raw.behaviorId !== '') {
      check(typeof raw.behaviorId === 'string' && behaviorIds.has(raw.behaviorId), 'Unknown npc behaviorId ' + raw.behaviorId);
      item.behaviorId = raw.behaviorId;
    }
    return item;
  });
}

function cleanScriptPrimitive(val, field) {
  if (typeof val === 'boolean') return val;
  if (typeof val === 'number') {
    check(Number.isFinite(val), 'Invalid ' + field);
    return normNum(val);
  }
  if (typeof val === 'string') {
    check(val.length <= 80, 'Invalid ' + field);
    return val;
  }
  check(false, 'Invalid ' + field);
}

function cleanScriptSteps(steps, { strict = false, groupIds = new Set(), depth = 0, counter = { total: 0 } } = {}) {
  check(depth <= 4, 'Script nesting exceeds max depth 4');
  check(Array.isArray(steps) && steps.length >= 1 && steps.length <= 24, 'Script steps must have 1..24 instructions');
  return steps.map((raw) => {
    check(raw && typeof raw === 'object' && !Array.isArray(raw), 'Each script step must be an object');
    counter.total++;
    check(counter.total <= MAX_SCRIPT_STEPS, `Script exceeds ${MAX_SCRIPT_STEPS} total instructions`);
    check(typeof raw.op === 'string' && ALLOWED_SCRIPT_OPS.has(raw.op.toLowerCase()), 'Unsupported script op ' + raw.op);
    const op = raw.op.toLowerCase();
    const out = { op };

    if (op === 'if') {
      const c = raw.cond;
      check(c && typeof c === 'object' && !Array.isArray(c), 'Missing if.cond');
      check(typeof c.cmp === 'string' && ALLOWED_SCRIPT_CMPS.has(c.cmp), 'Unsupported if.cond.cmp');
      const cleanCond = {
        left: cleanScriptPrimitive(c.left, 'cond.left'),
        cmp: c.cmp,
        right: cleanScriptPrimitive(c.right, 'cond.right'),
      };
      out.cond = cleanCond;
      out.then = cleanScriptSteps(raw.then, { strict, groupIds, depth: depth + 1, counter });
      if (raw.else !== undefined) {
        out.else = cleanScriptSteps(raw.else, { strict, groupIds, depth: depth + 1, counter });
      }
    } else if (op === 'set' || op === 'inc') {
      const scope = raw.scope === undefined ? 'local' : String(raw.scope).toLowerCase();
      check(ALLOWED_SCRIPT_SCOPES.has(scope), 'Unsupported script scope');
      out.scope = scope;
      if (scope === 'local' || scope === 'flag' || scope === 'world') {
        check(
          typeof raw.key === 'string' && /^[a-zA-Z0-9_.-]{1,48}$/.test(raw.key) && !FORBIDDEN_SCRIPT_KEYS.has(raw.key),
          'Invalid script key',
        );
        out.key = raw.key;
      }
      out.value = op === 'inc'
        ? checkFiniteRange(raw.value, -100000, 100000, 'inc value')
        : cleanScriptPrimitive(raw.value, 'set value');
    } else if (op === 'give_item' || op === 'take_item') {
      check(typeof raw.item === 'string' && raw.item.trim().length > 0 && raw.item.length <= 40, 'Invalid script item');
      out.item = raw.item.trim();
      if (raw.count !== undefined) {
        const cnt = checkFiniteRange(raw.count, 1, 99, 'script item count');
        check(Number.isInteger(cnt), 'script item count must be integer');
        out.count = cnt;
      }
    } else if (op === 'move_group' || op === 'toggle_group' || op === 'show_group' || op === 'hide_group') {
      check(typeof raw.target === 'string' && groupIds.has(raw.target), 'Unknown script target group ' + raw.target);
      out.target = raw.target;
      if (op === 'move_group' || op === 'toggle_group') {
        if (raw.pos !== undefined) out.pos = vector(raw.pos, [[-32, 32], [-32, 32], [-32, 32]], 'script pos');
        if (raw.rot !== undefined) out.rot = vector(raw.rot, [[-360, 360], [-360, 360], [-360, 360]], 'script rot');
        if (raw.scale !== undefined) out.scale = vector(raw.scale, [[0.05, 16], [0.05, 24], [0.05, 16]], 'script scale');
        if (raw.duration !== undefined) out.duration = checkFiniteRange(raw.duration, 0.1, 5, 'script duration');
      }
    } else if (op === 'set_light') {
      out.intensity = checkFiniteRange(raw.intensity, 0, 8, 'script light intensity');
      if (raw.color !== undefined) {
        check(typeof raw.color === 'string' && /^#[0-9a-fA-F]{6}$/.test(raw.color), 'Invalid script light color');
        out.color = raw.color.toLowerCase();
      }
    } else if (op === 'apply_impulse') {
      check(typeof raw.target === 'string' && groupIds.has(raw.target), 'Unknown impulse target group ' + raw.target);
      out.target = raw.target;
      out.force = vector(raw.force, [[-200, 200], [-200, 200], [-200, 200]], 'impulse force');
    } else if (op === 'teleport') {
      out.to = vector(raw.to, [[-19000, 19000], [-19000, 19000]], 'script teleport [x,z]');
      if (raw.message !== undefined) {
        check(typeof raw.message === 'string' && raw.message.length <= 120, 'Invalid teleport message');
        if (raw.message.trim()) out.message = raw.message.trim();
      }
    } else if (op === 'toast') {
      check(typeof raw.text === 'string' && raw.text.trim().length > 0 && raw.text.length <= 180, 'Invalid script toast text');
      out.text = raw.text.trim();
    } else if (op === 'dialog') {
      if (raw.speaker !== undefined) {
        check(typeof raw.speaker === 'string' && raw.speaker.length <= 40, 'Invalid dialog speaker');
        if (raw.speaker.trim()) out.speaker = raw.speaker.trim();
      }
      check(typeof raw.text === 'string' && raw.text.trim().length > 0 && raw.text.length <= 240, 'Invalid dialog text');
      out.text = raw.text.trim();
      if (raw.choices !== undefined) {
        check(Array.isArray(raw.choices) && raw.choices.length >= 1 && raw.choices.length <= 4, 'Dialog choices must have 1..4 items');
        out.choices = raw.choices.map((ch) => {
          check(ch && typeof ch === 'object' && !Array.isArray(ch), 'Invalid dialog choice');
          check(typeof ch.label === 'string' && ch.label.trim().length > 0 && ch.label.length <= 48, 'Invalid choice label');
          check(typeof ch.reply === 'string' && ch.reply.trim().length > 0 && ch.reply.length <= 240, 'Invalid choice reply');
          const cc = { label: ch.label.trim(), reply: ch.reply.trim() };
          if (ch.giveItem !== undefined) {
            check(typeof ch.giveItem === 'string' && ch.giveItem.trim().length > 0 && ch.giveItem.length <= 40, 'Invalid giveItem');
            cc.giveItem = ch.giveItem.trim();
          }
          if (ch.teleport !== undefined) cc.teleport = vector(ch.teleport, [[-19000, 19000], [-19000, 19000]], 'choice teleport');
          if (ch.toggleTarget !== undefined && ch.toggleTarget !== null && ch.toggleTarget !== '') {
            check(typeof ch.toggleTarget === 'string' && groupIds.has(ch.toggleTarget), 'Unknown choice toggleTarget');
            cc.toggleTarget = ch.toggleTarget;
          }
          return cc;
        });
      }
    } else if (op === 'emit') {
      check(typeof raw.event === 'string' && /^[a-zA-Z0-9_-]{1,32}$/.test(raw.event), 'Invalid script event name');
      out.event = raw.event;
    }
    return out;
  });
}

function cleanScripts(input, { strict = false, groupIds = new Set() } = {}) {
  if (input === undefined) return [];
  check(Array.isArray(input) && input.length <= MAX_SCRIPTS, `Expected up to ${MAX_SCRIPTS} scripts per build`);
  const ids = new Set();
  return input.map((raw) => {
    check(raw && typeof raw === 'object' && !Array.isArray(raw), 'Each script must be an object');
    if (strict) {
      for (const k of Object.keys(raw)) check(ALLOWED_SCRIPT_KEYS.has(k), 'Unsupported script property ' + k);
    }
    check(typeof raw.id === 'string' && /^[a-zA-Z0-9_-]{1,32}$/.test(raw.id), 'Invalid script id');
    check(!ids.has(raw.id), 'Duplicate script id ' + raw.id);
    ids.add(raw.id);
    check(typeof raw.on === 'string' && ALLOWED_SCRIPT_EVENTS.has(raw.on.toLowerCase()), 'Unsupported script trigger');
    const item = {
      id: raw.id,
      on: raw.on.toLowerCase(),
      steps: cleanScriptSteps(raw.steps, { strict, groupIds }),
    };
    if (raw.label !== undefined) {
      check(typeof raw.label === 'string' && raw.label.length <= 48, 'Invalid script label');
      if (raw.label.trim()) item.label = raw.label.trim();
    }
    if (raw.pos !== undefined) item.pos = vector(raw.pos, [[-32, 32], [0, 64], [-32, 32]], 'script pos');
    if (raw.radius !== undefined) item.radius = checkFiniteRange(raw.radius, 1, 16, 'script radius');
    if (raw.cooldown !== undefined) item.cooldown = checkFiniteRange(raw.cooldown, 0, 60, 'script cooldown');
    if (raw.interval !== undefined) item.interval = checkFiniteRange(raw.interval, 1, 60, 'script interval');
    if (raw.event !== undefined) {
      check(typeof raw.event === 'string' && /^[a-zA-Z0-9_-]{1,32}$/.test(raw.event), 'Invalid script event');
      item.event = raw.event;
    }
    return item;
  });
}

export function cleanObjects(input, { strict = false, groupIds = new Set(), prefabMap = new Map() } = {}) {
  check(Array.isArray(input) && input.length <= MAX_OBJECTS, `Expected up to ${MAX_OBJECTS} objects per build`);
  let lights = 0;
  let meshes = 0;
  let expanded = 0;
  const out = input.map((obj) => {
    const item = cleanSingleObject(obj, { strict, allowPrefab: true, localSpace: false, groupIds, prefabMap });
    if (item.type === 'prefab') {
      const tpl = prefabMap.get(item.ref);
      for (const child of tpl) {
        expanded++;
        if (child.type === 'pointlight') lights++;
        if (child.type === 'sculta') meshes++;
      }
    } else {
      expanded++;
      if (item.type === 'pointlight') lights++;
      if (item.type === 'sculta') meshes++;
    }
    check(lights <= MAX_POINT_LIGHTS, 'One light per build');
    check(meshes <= MAX_SCULTA_MESHES, 'Invalid Sculta mesh or quota');
    check(expanded <= MAX_EXPANDED_PRIMITIVES, `Build exceeds ${MAX_EXPANDED_PRIMITIVES} expanded primitives`);
    return item;
  });
  return out;
}

export function countExpandedPrimitives(build) {
  if (!build || !Array.isArray(build.objects)) return 0;
  let total = 0;
  for (const obj of build.objects) {
    if (obj.type === 'prefab' && build.prefabs?.[obj.ref]) {
      total += build.prefabs[obj.ref].length;
    } else {
      total += 1;
    }
  }
  return total;
}

export function cleanBuild(b, { strict = false } = {}) {
  check(b && typeof b === 'object' && !Array.isArray(b), 'Invalid build');
  if (strict) {
    for (const k of Object.keys(b)) {
      check(ALLOWED_PAYLOAD_KEYS.has(k), 'Unsupported build field ' + k);
    }
  }
  check(typeof b.id === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(b.id), 'Use a short build id with letters, numbers, _ or -');
  check(typeof b.builder === 'string' && b.builder.trim().length > 0 && b.builder.length <= 32, 'Invalid builder');
  check(typeof b.opId === 'string' && /^[a-zA-Z0-9_.-]{1,96}$/.test(b.opId), 'Invalid operation id');
  check(typeof b.revision === 'number' && Number.isSafeInteger(b.revision) && b.revision > 0, 'Invalid revision');
  check(b.removed === undefined || typeof b.removed === 'boolean', 'Invalid removed flag');
  const removed = b.removed === true;
  if (b.title !== undefined) {
    check(typeof b.title === 'string' && b.title.length <= 64, 'Invalid title');
  }
  const at = vector(b.at, [[-19000, 19000], [-19000, 19000]], 'map anchor [x,z]');
  const groups = cleanGroups(b.groups, { strict });
  const { prefabs, prefabMap } = cleanPrefabs(b.prefabs, { strict });
  const groupIds = new Set(groups.map((g) => g.id));
  const terrain = cleanTerrain(b.terrain, { strict });
  const behaviors = cleanBehaviors(b.behaviors, { strict, groupIds });
  const behaviorIds = new Set(behaviors.map((bh) => bh.id));
  const vehicles = cleanVehicles(b.vehicles, { strict, groupIds });
  const npcs = cleanNpcs(b.npcs, { strict, groupIds, behaviorIds });
  const scripts = cleanScripts(b.scripts, { strict, groupIds });
  const hasNonObjectContent = terrain.length > 0 || vehicles.length > 0 || npcs.length > 0;
  const objects = cleanObjects(b.objects === undefined && hasNonObjectContent ? [] : b.objects, { strict, groupIds, prefabMap });

  let dynamicPhysicsCount = 0;
  for (const g of groups) if (g.physics?.body === 'dynamic') dynamicPhysicsCount++;
  for (const o of objects) if (o.physics?.body === 'dynamic') dynamicPhysicsCount++;
  check(dynamicPhysicsCount <= MAX_PHYSICS_BODIES, `Expected up to ${MAX_PHYSICS_BODIES} dynamic physics bodies per build`);

  if (removed) {
    check(objects.length === 0, 'Removed build must not contain objects');
    check(
      groups.length === 0 && !prefabs && terrain.length === 0 && behaviors.length === 0 &&
        vehicles.length === 0 && npcs.length === 0 && scripts.length === 0,
      'Removed build must not contain objects, groups, prefabs, terrain, behaviors, vehicles, npcs, or scripts',
    );
  } else {
    check(objects.length > 0 || hasNonObjectContent, 'Empty build. Use remove to delete an existing build.');
  }
  const result = {
    id: b.id,
    builder: b.builder,
    at,
    revision: b.revision,
    opId: b.opId,
    title: String(b.title || b.id).slice(0, 64),
    objects,
    removed,
  };
  if (groups.length > 0) result.groups = groups;
  if (prefabs) result.prefabs = prefabs;
  if (terrain.length > 0) result.terrain = terrain;
  if (behaviors.length > 0) result.behaviors = behaviors;
  if (vehicles.length > 0) result.vehicles = vehicles;
  if (npcs.length > 0) result.npcs = npcs;
  if (scripts.length > 0) result.scripts = scripts;
  return result;
}

export function computeBuildBounds(build) {
  if (!build || build.removed) return null;
  const hasObjects = Array.isArray(build.objects) && build.objects.length > 0;
  const hasTerrain = Array.isArray(build.terrain) && build.terrain.length > 0;
  const hasVehicles = Array.isArray(build.vehicles) && build.vehicles.length > 0;
  const hasNpcs = Array.isArray(build.npcs) && build.npcs.length > 0;
  if (!hasObjects && !hasTerrain && !hasVehicles && !hasNpcs) return null;
  const [ax, az] = build.at;
  const groupMap = new Map((build.groups || []).map((g) => [g.id, g]));
  const groupOffset = (gid) => {
    let ox = 0, oy = 0, oz = 0, sx = 1, sy = 1, sz = 1;
    const chain = [];
    let cur = gid ? groupMap.get(gid) : null;
    while (cur) {
      chain.push(cur);
      cur = cur.parent ? groupMap.get(cur.parent) : null;
    }
    for (let i = chain.length - 1; i >= 0; i--) {
      const g = chain[i];
      const gp = g.pos || [0, 0, 0];
      const gs = g.scale || [1, 1, 1];
      ox += gp[0] * sx;
      oy += gp[1] * sy;
      oz += gp[2] * sz;
      sx *= gs[0];
      sy *= gs[1];
      sz *= gs[2];
    }
    return { ox, oy, oz, sx, sy, sz };
  };

  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  const include = (wx, wy, wz, hx, hy, hz) => {
    minX = Math.min(minX, wx - hx);
    maxX = Math.max(maxX, wx + hx);
    minY = Math.min(minY, Math.max(0, wy - hy));
    maxY = Math.max(maxY, wy + hy);
    minZ = Math.min(minZ, wz - hz);
    maxZ = Math.max(maxZ, wz + hz);
  };

  for (const obj of build.objects || []) {
    const go = groupOffset(obj.group);
    const [dx, py, dz] = obj.pos || [0, 0, 0];
    const [osx, osy, osz] = obj.scale || [1, 1, 1];
    const baseWx = ax + go.ox + dx * go.sx;
    const baseWy = go.oy + py * go.sy;
    const baseWz = az + go.oz + dz * go.sz;

    if (obj.type === 'prefab' && Array.isArray(build.prefabs?.[obj.ref])) {
      for (const child of build.prefabs[obj.ref]) {
        const [cdx, cpy, cdz] = child.pos || [0, 0, 0];
        const [csx, csy, csz] = child.scale || [1, 1, 1];
        const cx = baseWx + cdx * osx * go.sx;
        const cy = baseWy + cpy * osy * go.sy;
        const cz = baseWz + cdz * osz * go.sz;
        const hx = child.type === 'pointlight' ? 0.25 : csx * osx * go.sx * 0.5;
        const hy = child.type === 'pointlight' ? 0.25 : csy * osy * go.sy * 0.5;
        const hz = child.type === 'pointlight' ? 0.25 : csz * osz * go.sz * 0.5;
        include(cx, cy, cz, hx, hy, hz);
      }
      continue;
    }

    const hx = obj.type === 'pointlight' ? 0.25 : osx * go.sx * 0.5;
    const hy = obj.type === 'pointlight' ? 0.25 : osy * go.sy * 0.5;
    const hz = obj.type === 'pointlight' ? 0.25 : osz * go.sz * 0.5;
    include(baseWx, baseWy, baseWz, hx, hy, hz);
  }
  if (!hasObjects && hasTerrain) {
    for (const s of build.terrain) {
      const [dx, dz] = s.pos || [0, 0];
      const r = s.radius || 6;
      const h = Math.max(1.5, Number(s.height) || 1.5);
      include(ax + dx, h * 0.5, az + dz, r, h * 0.5, r);
    }
  }
  if (!hasObjects && (hasVehicles || hasNpcs)) {
    for (const v of build.vehicles || []) {
      const [dx, py, dz] = v.pos || [0, 0, 0];
      include(ax + dx, py + 1, az + dz, 2, 1.2, 2.5);
    }
    for (const n of build.npcs || []) {
      const [dx, py, dz] = n.pos || [0, 0, 0];
      include(ax + dx, py + 1, az + dz, 1.5, 1.2, 1.5);
    }
  }
  if (!Number.isFinite(minX)) return null;
  const round = (n) => Math.round(n * 1000) / 1000;
  return {
    min: [round(minX), round(minY), round(minZ)],
    max: [round(maxX), round(maxY), round(maxZ)],
  };
}

function boxesOverlap(a, b) {
  if (!a || !b) return false;
  return (
    a.min[0] < b.max[0] && a.max[0] > b.min[0] &&
    a.min[1] < b.max[1] && a.max[1] > b.min[1] &&
    a.min[2] < b.max[2] && a.max[2] > b.min[2]
  );
}

export async function worldStore(packet, after = 0, opts = {}) {
  if (!getRuntimeConfig().resolved) {
    await resolveRuntimeConfig();
  }
  const cfg = getRuntimeConfig();
  const base = (cfg.worldApiBase || cfg.coordApiBase).replace(/\/+$/, '');
  const headers = { Accept: 'application/json' };
  if (isSupabaseUrl(base)) {
    headers.apikey = COORD_ANON_KEY;
    headers.Authorization = 'Bearer ' + COORD_ANON_KEY;
  }
  if (packet) headers['Content-Type'] = 'application/json';

  let query = '';
  if (!packet) {
    const qp = new URLSearchParams();
    if (opts.pk && opts.builder && opts.id) {
      qp.set('pk', opts.pk);
      qp.set('builder', opts.builder);
      qp.set('id', opts.id);
    } else {
      qp.set('after', String(Math.max(0, Math.trunc(Number(after) || 0))));
      if (opts.summary) {
        qp.set('summary', '1');
      } else if (Number.isFinite(opts.x) && Number.isFinite(opts.z)) {
        qp.set('x', String(opts.x));
        qp.set('z', String(opts.z));
        if (Number.isFinite(opts.radius)) qp.set('radius', String(opts.radius));
      }
      if (Number.isFinite(opts.limit)) qp.set('limit', String(opts.limit));
    }
    query = '?' + qp.toString();
  }

  try {
    const res = await fetch(base + '/v1/world/builds' + query, {
      headers,
      method: packet ? 'POST' : 'GET',
      body: packet ? JSON.stringify(packet) : undefined,
      cache: 'no-store',
      signal: AbortSignal.timeout(4500),
    });
    const data = await res.json().catch(() => null);
    if (res.ok && data?.ok) {
      return {
        ...data,
        ok: true,
        persisted: data.persisted === true,
        duplicate: Boolean(data.duplicate),
      };
    }
    const rejected = res.status >= 400 && res.status < 500 && res.status !== 429;
    return {
      ok: false,
      status: res.status,
      rejected,
      conflict: res.status === 409,
      retryable: !rejected,
      persisted: false,
      code: data?.code,
      currentRevision: data?.currentRevision,
      error: data?.error || ('World storage HTTP ' + res.status),
    };
  } catch (err) {
    return {
      ok: false,
      status: 503,
      rejected: false,
      conflict: false,
      retryable: true,
      persisted: false,
      error: err?.name === 'TimeoutError' ? 'World storage timed out' : 'World storage unreachable',
    };
  }
}

export async function worldStateApi(mutation = null, playerId = '') {
  if (!getRuntimeConfig().resolved) {
    await resolveRuntimeConfig();
  }
  const cfg = getRuntimeConfig();
  const base = (cfg.worldApiBase || cfg.coordApiBase).replace(/\/+$/, '');
  const headers = { Accept: 'application/json' };
  if (isSupabaseUrl(base)) {
    headers.apikey = COORD_ANON_KEY;
    headers.Authorization = 'Bearer ' + COORD_ANON_KEY;
  }
  if (mutation) headers['Content-Type'] = 'application/json';
  const query = !mutation && playerId ? `?player=${encodeURIComponent(playerId)}` : '';
  try {
    const res = await fetch(base + '/v1/world/state' + query, {
      headers,
      method: mutation ? 'POST' : 'GET',
      body: mutation ? JSON.stringify(mutation) : undefined,
      cache: 'no-store',
      signal: AbortSignal.timeout(4500),
    });
    const data = await res.json().catch(() => null);
    if (res.ok && data?.ok) return data;
    return { ok: false, status: res.status, error: data?.error || `World state HTTP ${res.status}` };
  } catch (err) {
    return { ok: false, status: 503, error: String(err?.message || err) };
  }
}

const PLAYER_STATE_CACHE = 'tunl_world_player_state_v1';

export class WorldStateStore {
  constructor({ playerId, playerName = 'Explorer', api = worldStateApi, storage = globalThis.localStorage, onChange = () => {} }) {
    this.playerId = String(playerId || 'local').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64) || 'local';
    this.playerName = String(playerName || 'Explorer').slice(0, 32);
    this.api = api;
    this.storage = storage;
    this.onChange = onChange;
    this.score = 0;
    this.coins = 0;
    this.inventory = {};
    this.flags = {};
    this.world = {};
    this.leaderboard = [];
    this.transport = null;
    this._mutationSeq = 0;
    this._appliedMutationSeq = 0;
    this._loadLocal();
  }

  _loadLocal() {
    try {
      const saved = JSON.parse(this.storage?.getItem(PLAYER_STATE_CACHE) || 'null');
      if (!saved || saved.id !== this.playerId) return;
      this.score = Number(saved.score || 0);
      this.coins = Number(saved.coins || 0);
      if (saved.inventory && typeof saved.inventory === 'object') this.inventory = { ...saved.inventory };
      if (saved.flags && typeof saved.flags === 'object') this.flags = { ...saved.flags };
      if (saved.world && typeof saved.world === 'object') this.world = { ...saved.world };
    } catch {}
  }

  _saveLocal() {
    try {
      this.storage?.setItem(
        PLAYER_STATE_CACHE,
        JSON.stringify({
          id: this.playerId,
          name: this.playerName,
          score: this.score,
          coins: this.coins,
          inventory: this.inventory,
          flags: this.flags,
          world: this.world,
        }),
      );
    } catch {}
  }

  attachTransport(transport) {
    this.transport = transport;
  }

  receiveBroadcast(msg) {
    if (msg?.kind !== 'world_state_sync' || !msg.world || typeof msg.world !== 'object') return;
    let changed = false;
    for (const [k, v] of Object.entries(msg.world)) {
      if (['__proto__', 'prototype', 'constructor'].includes(k)) continue;
      if (JSON.stringify(this.world[k]) !== JSON.stringify(v)) {
        this.world[k] = v;
        changed = true;
      }
    }
    if (changed) {
      this._saveLocal();
      this.onChange(this.snapshot());
    }
  }

  async sync() {
    const res = await this.api(null, this.playerId);
    if (!res?.ok) return this.snapshot();
    if (res.player) {
      this.score = Number(res.player.score || 0);
      this.coins = Number(res.player.coins || 0);
      this.inventory = { ...(res.player.inventory || {}) };
      this.flags = { ...(res.player.flags || {}) };
    }
    if (res.world && typeof res.world === 'object') this.world = { ...res.world };
    if (Array.isArray(res.leaderboard)) this.leaderboard = res.leaderboard;
    this._saveLocal();
    this.onChange(this.snapshot());
    return this.snapshot();
  }

  async mutate(ops = []) {
    if (!Array.isArray(ops) || ops.length === 0) return this.snapshot();
    // Apply optimistically locally first so UI & VM feel 0ms instant
    const sharedDelta = {};
    for (const o of ops) {
      const kind = String(o?.op || '').toLowerCase();
      const k = String(o?.key || '').trim();
      if (kind === 'add_score') this.score = Math.max(0, this.score + (Math.trunc(Number(o.value)) || 0));
      else if (kind === 'add_coins') this.coins = Math.max(0, this.coins + (Math.trunc(Number(o.value)) || 0));
      else if (kind === 'add_item' && k) this.inventory[k] = (Number(this.inventory[k]) || 0) + Math.max(1, Math.trunc(Number(o.value) || 1));
      else if (kind === 'remove_item' && k) {
        const next = Math.max(0, (Number(this.inventory[k]) || 0) - Math.max(1, Math.trunc(Number(o.value) || 1)));
        if (next <= 0) delete this.inventory[k];
        else this.inventory[k] = next;
      } else if (kind === 'set_flag' && k) this.flags[k] = o.value;
      else if (kind === 'set_world' && k) { this.world[k] = o.value; sharedDelta[k] = o.value; }
      else if (kind === 'inc_world' && k) {
        this.world[k] = (Number(this.world[k]) || 0) + (Number(o.value) || 1);
        sharedDelta[k] = this.world[k];
      }
    }
    this._saveLocal();
    this.onChange(this.snapshot());

    const reqSeq = ++this._mutationSeq;
    const res = await this.api({ playerId: this.playerId, playerName: this.playerName, ops });
    if (res?.ok) {
      const isFreshReply = reqSeq >= this._appliedMutationSeq;
      if (isFreshReply) {
        this._appliedMutationSeq = reqSeq;
        if (res.player) {
          this.score = Number(res.player.score || 0);
          this.coins = Number(res.player.coins || 0);
          this.inventory = { ...(res.player.inventory || {}) };
          this.flags = { ...(res.player.flags || {}) };
        }
        if (res.world && typeof res.world === 'object') this.world = { ...res.world };
        if (Array.isArray(res.leaderboard)) this.leaderboard = res.leaderboard;
        this._saveLocal();
        this.onChange(this.snapshot());
      }
      if (Object.keys(sharedDelta).length > 0) {
        const deltaPayload = {};
        for (const k of Object.keys(sharedDelta)) {
          deltaPayload[k] = (res.world && Object.prototype.hasOwnProperty.call(res.world, k))
            ? res.world[k]
            : sharedDelta[k];
        }
        this.transport?.send({ kind: 'world_state_sync', world: deltaPayload });
      }
    }
    return { ...this.snapshot(), persisted: Boolean(res?.persisted) };
  }

  snapshot() {
    return {
      player: {
        id: this.playerId,
        name: this.playerName,
        score: this.score,
        coins: this.coins,
        inventory: { ...this.inventory },
        flags: { ...this.flags },
      },
      world: { ...this.world },
      leaderboard: this.leaderboard,
    };
  }
}

export class WorldProject {
  constructor({
    identity,
    onChange = () => {},
    onStatus = () => {},
    onSummaryChange = () => {},
    onBatchStart = () => {},
    onBatchEnd = () => {},
    store = worldStore,
    storage = globalThis.localStorage,
    initialFocus = [0, 0],
    radius = DEFAULT_RADIUS,
  }) {
    this.identity = identity;
    this.onChange = onChange;
    this.onSummaryChange = onSummaryChange;
    this.onBatchStart = onBatchStart;
    this.onBatchEnd = onBatchEnd;
    this.storage = storage;
    this.store = store;
    this.records = new Map();
    this.drafts = new Map();
    this.previews = new Map();
    this.summaries = new Map();
    this.keys = new Map();
    this.pending = Promise.resolve();
    this.onStatus = onStatus;
    this.online = false;
    this.closed = false;
    this.cursor = 0;
    this.summaryCursor = 0;
    this.focus = {
      x: Number.isFinite(initialFocus?.[0]) ? initialFocus[0] : 0,
      z: Number.isFinite(initialFocus?.[1]) ? initialFocus[1] : 0,
    };
    this.radius = radius;
    this.loadedAreas = new Set();
    this.areaCursors = new Map();
    this.staleAreas = new Set();
    this._lastSyncedArea = null;
    this.loading = null;
    this.queuedRefresh = null;
    this.reconcileTimer = null;
  }

  _areaKey(x, z) {
    return `${Math.floor(x / AREA_CELL)},${Math.floor(z / AREA_CELL)}`;
  }

  setIdentity(identity) {
    if (!identity) return;
    this.identity = identity;
  }

  setFocus(x, z) {
    if (!Number.isFinite(x) || !Number.isFinite(z)) return;
    this.focus = { x, z };
    const area = this._areaKey(x, z);
    if (!this.areaCursors.has(area)) {
      this.refresh({ x, z, fullRegion: true });
    } else if (area !== this._lastSyncedArea || this.staleAreas.has(area)) {
      this.refresh({ x, z, fullRegion: false });
    }
  }

  async ensureArea(x, z) {
    const fx = Number.isFinite(x) ? x : this.focus.x;
    const fz = Number.isFinite(z) ? z : this.focus.z;
    const area = this._areaKey(fx, fz);
    const hasAreaCursor = this.areaCursors.has(area);
    await this.refresh({ x: fx, z: fz, fullRegion: !hasAreaCursor });
  }

  handleEndpointChange() {
    if (this.closed) return;
    this.cursor = 0;
    this.summaryCursor = 0;
    this.loadedAreas.clear();
    this.areaCursors.clear();
    this.staleAreas.clear();
    this.connect();
    this.refresh({ x: this.focus.x, z: this.focus.z, fullRegion: true, includeSummaries: true });
  }

  connect() {
    this.transport?.disconnect();
    this.transport = new TunlLiveTransport({
      roomCode: WORLD,
      onMessage: (msg) => this.receive(msg),
      onStatus: (status) => {
        this.online = status === 'connected';
        this.onStatus(status);
        if (this.online) {
          this.refresh({ x: this.focus.x, z: this.focus.z });
        }
      },
    });
    this.transport.connect();
  }

  async start() {
    let cache;
    try { cache = JSON.parse(this.storage?.getItem(CACHE)); } catch {}
    if (Array.isArray(cache)) {
      await Promise.all(cache.slice(0, 512).map((p) => this.accept(p, { authoritative: false })));
    }
    if (this.closed) return;
    this.connect();
    await this.refresh({ x: this.focus.x, z: this.focus.z, fullRegion: true, includeSummaries: true });
  }

  async refresh({ x = this.focus.x, z = this.focus.z, fullRegion = false, includeSummaries = false } = {}) {
    if (this.closed) return;
    if (this.loading) {
      this.queuedRefresh = {
        x,
        z,
        fullRegion: Boolean(fullRegion || this.queuedRefresh?.fullRegion),
        includeSummaries: Boolean(includeSummaries || this.queuedRefresh?.includeSummaries),
      };
      return this.loading;
    }

    const run = async (opts) => {
      const targetX = Number.isFinite(opts.x) ? opts.x : this.focus.x;
      const targetZ = Number.isFinite(opts.z) ? opts.z : this.focus.z;
      const area = this._areaKey(targetX, targetZ);
      const areaCursor = this.areaCursors.get(area) ?? 0;
      let after = opts.fullRegion ? 0 : areaCursor;
      let pages = 0;
      let syncedCleanly = false;
      let areaLatestSeq = after;
      const pendingLocalMovedKeys = [];

      while (!this.closed && pages < 25) {
        pages++;
        const page = await this.store(null, after, {
          x: targetX,
          z: targetZ,
          radius: this.radius,
        });
        if (this.closed || !page || !Array.isArray(page.items)) {
          syncedCleanly = false;
          break;
        }
        syncedCleanly = true;

        let maxPageSeq = after;
        this.onBatchStart();
        try {
          for (const item of page.items) {
            const itemSeq = Number.isSafeInteger(item?.seq) ? item.seq : 0;
            if (itemSeq > maxPageSeq) maxPageSeq = itemSeq;
            await this.accept(item, { authoritative: true, seq: itemSeq });
          }
        } finally {
          this.onBatchEnd();
        }

        if (Array.isArray(page.otherChanged)) {
          for (const ch of page.otherChanged) {
            if (!ch?.pk || !ch?.builder || !ch?.id) continue;
            const k = keyOf(ch.pk, { builder: ch.builder, id: ch.id });
            const existing = this.records.get(k);
            if (!existing) continue;
            const inCurrentRadius =
              Math.abs(existing.build.at[0] - targetX) <= this.radius &&
              Math.abs(existing.build.at[1] - targetZ) <= this.radius;
            const remoteArea = this._areaKey(existing.build.at[0], existing.build.at[1]);
            if (inCurrentRadius || remoteArea === area) {
              // Build was loaded in the current area and moved multiple hops away — reconcile immediately.
              pendingLocalMovedKeys.push({ pk: ch.pk, builder: ch.builder, id: ch.id });
              continue;
            }
            this.staleAreas.add(remoteArea);
            const chSeq = Number.isSafeInteger(ch.seq) ? ch.seq : 0;
            if (chSeq > 0 && this.areaCursors.has(remoteArea)) {
              const cur = this.areaCursors.get(remoteArea);
              if (cur >= chSeq) this.areaCursors.set(remoteArea, chSeq - 1);
            }
          }
        }

        const hasNext = Number.isSafeInteger(page.next) && page.next > after;
        if (!hasNext) {
          const latest = Number.isSafeInteger(page.latestSeq)
            ? page.latestSeq
            : Number.isSafeInteger(page.cursor)
              ? page.cursor
              : maxPageSeq;
          if (latest > areaLatestSeq) areaLatestSeq = latest;
          if (latest > this.cursor) this.cursor = latest;
          break;
        }
        after = page.next;
        areaLatestSeq = Math.max(areaLatestSeq, after);
        if (!opts.fullRegion && after > this.cursor) this.cursor = after;
      }

      if (syncedCleanly && pendingLocalMovedKeys.length > 0 && !this.closed) {
        this.onBatchStart();
        try {
          for (const target of pendingLocalMovedKeys.slice(0, 32)) {
            const single = await this.store(null, 0, target);
            if (Array.isArray(single?.items)) {
              for (const item of single.items) {
                await this.accept(item, { authoritative: true, seq: item?.seq || 0 });
              }
            }
          }
        } finally {
          this.onBatchEnd();
        }
      }

      if (syncedCleanly && !this.closed) {
        this.loadedAreas.add(area);
        this.staleAreas.delete(area);
        this._lastSyncedArea = area;
        const prevCursor = this.areaCursors.get(area) ?? 0;
        if (areaLatestSeq >= prevCursor) this.areaCursors.set(area, areaLatestSeq);
      }

      if (opts.includeSummaries && !this.closed) {
        await this.refreshSummaries();
      }
    };

    this.loading = (async () => {
      await run({ x, z, fullRegion, includeSummaries });
      while (this.queuedRefresh && !this.closed) {
        const nextOpts = this.queuedRefresh;
        this.queuedRefresh = null;
        await run(nextOpts);
      }
    })().finally(() => {
      this.loading = null;
    });

    return this.loading;
  }

  async refreshSummaries() {
    if (this.closed) return;
    try {
      let after = this.summaryCursor;
      let pages = 0;
      let changed = false;
      while (!this.closed && pages < 25) {
        pages++;
        const page = await this.store(null, after, { summary: true, limit: 100 });
        if (this.closed || !page?.summary || !Array.isArray(page.items)) break;
        let maxPageSeq = after;
        for (const s of page.items) {
          const sSeq = Number.isSafeInteger(s?.seq) ? s.seq : 0;
          if (sSeq > maxPageSeq) maxPageSeq = sSeq;
          if (!s?.pk || !s?.builder || !s?.id) continue;
          const k = keyOf(s.pk, s);
          const prev = this.summaries.get(k);
          if (!prev || prev.revision < s.revision) {
            this.summaries.set(k, {
              pk: s.pk,
              builder: s.builder,
              id: s.id,
              title: s.title || s.id,
              at: Array.isArray(s.at) ? s.at : [0, 0],
              revision: s.revision,
              removed: s.removed === true,
            });
            changed = true;
          }
        }
        const hasNext = Number.isSafeInteger(page.next) && page.next > after;
        if (hasNext) {
          after = page.next;
          this.summaryCursor = Math.max(this.summaryCursor, after);
        } else {
          const latest = Number.isSafeInteger(page.latestSeq)
            ? page.latestSeq
            : Number.isSafeInteger(page.cursor)
              ? page.cursor
              : maxPageSeq;
          this.summaryCursor = Math.max(this.summaryCursor, latest);
          break;
        }
      }
      if (changed) this.onSummaryChange();
    } catch {}
  }

  close() {
    this.closed = true;
    clearTimeout(this.saveTimer);
    clearTimeout(this.reconcileTimer);
    this.save();
    this.transport?.disconnect();
  }

  save() {
    clearTimeout(this.saveTimer);
    this.saveTimer = null;
    try {
      const packets = [];
      let total = 0;
      for (const rec of [...this.records.values()].reverse()) {
        if (!rec.authoritative) continue;
        total += rec.packet.signed.body.length + 300;
        if (total > 1_200_000 || packets.length >= 512) break;
        packets.push(rec.packet);
      }
      this.storage?.setItem(CACHE, JSON.stringify(packets.reverse()));
    } catch {}
  }

  async _verifyPacket(packet) {
    const { pk, signed } = packet || {};
    if (!isValidP256PublicKey(pk) || typeof signed?.body !== 'string' || typeof signed?.sig !== 'string') {
      return null;
    }
    if (bytes(signed.body) > MAX_SIGNED_BODY_BYTES) return null;
    let key = this.keys.get(pk);
    if (!key) {
      key = await importHostPublicKey(pk);
      if (this.keys.size >= 300) this.keys.delete(this.keys.keys().next().value);
      this.keys.set(pk, key);
    }
    const env = await verifyHostPacket(key, signed);
    if (this.closed || env?.type !== 'world_build_v1') return null;
    const build = cleanBuild(env.payload, { strict: true });
    const contentHash = await sha256Hex(canonicalJson(build));
    return { pk, signed, build, contentHash };
  }

  async receive(msg) {
    if (this.closed) return;
    if (msg?.kind === 'world_state_sync') {
      this.onWorldStateSync?.(msg);
      return;
    }
    if (msg?.kind !== 'world_build') return;
    let verified;
    try {
      verified = await this._verifyPacket(msg);
    } catch {
      return;
    }
    if (!verified || this.closed) return;

    const id = keyOf(verified.pk, verified.build);
    const old = this.records.get(id);
    if (old && old.authoritative && old.build.revision >= verified.build.revision) {
      return;
    }

    const inRadius =
      Math.abs(verified.build.at[0] - this.focus.x) <= this.radius &&
      Math.abs(verified.build.at[1] - this.focus.z) <= this.radius;

    if (!inRadius && !old) return;

    clearTimeout(this.reconcileTimer);
    this.reconcileTimer = setTimeout(() => {
      this.reconcileTimer = null;
      this.refresh({ x: this.focus.x, z: this.focus.z });
    }, 15);
  }

  async accept(packet = {}, { authoritative = false, seq = 0 } = {}) {
    try {
      const verified = await this._verifyPacket(packet);
      if (!verified || this.closed) return false;
      const { pk, signed, build, contentHash } = verified;
      const id = keyOf(pk, build);
      const old = this.records.get(id);

      if (!authoritative) {
        if (old && old.authoritative) return false;
        if (old && old.build.revision >= build.revision) return false;
      } else {
        if (old && old.authoritative) {
          if (old.build.revision > build.revision) return false;
          if (
            old.build.revision === build.revision &&
            old.build.opId === build.opId &&
            old.contentHash === contentHash
          ) {
            if (seq > (old.seq || 0)) old.seq = seq;
            this.drafts.delete(id);
            return false;
          }
        }
      }

      this.records.delete(id);
      this.records.set(id, {
        packet: { pk, signed },
        build,
        contentHash,
        authoritative,
        persisted: authoritative,
        seq: Math.max(seq || 0, old?.seq || 0),
      });

      if (authoritative) {
        const draft = this.drafts.get(id);
        if (draft && draft.build.revision <= build.revision) {
          this.drafts.delete(id);
        }
        this.summaries.set(id, {
          pk,
          builder: build.builder,
          id: build.id,
          title: build.title,
          at: build.at,
          revision: build.revision,
          removed: build.removed,
        });
      }

      clearTimeout(this.saveTimer);
      this.saveTimer = setTimeout(() => this.save(), 200);
      if (!this.previews.has(id)) {
        this.onChange(id, build);
      }
      return true;
    } catch {
      return false;
    }
  }

  findBuildById(buildId, builder = '') {
    if (!buildId) return null;
    const pk = this.identity?.publicKeyB64;
    if (pk && builder) {
      const k = keyOf(pk, { builder, id: buildId });
      if (this.previews.has(k)) return this.previews.get(k).build;
      if (this.drafts.has(k)) return this.drafts.get(k).build;
      if (this.records.has(k) && !this.records.get(k).build.removed) return this.records.get(k).build;
    }
    for (const p of this.previews.values()) {
      if (p.build.id === buildId) return p.build;
    }
    for (const rec of this.records.values()) {
      if (!rec.build.removed && rec.build.id === buildId) return rec.build;
    }
    return null;
  }

  validateEdit(builder, edit, { playerPos = null } = {}) {
    check(edit && typeof edit === 'object', 'Invalid world edit', 400);
    const pk = this.identity.publicKeyB64;
    const id = edit.id || edit.opId || 'preview';
    const key = keyOf(pk, { builder, id });
    const prev = this.records.get(key);
    const confirmedPrev = prev?.persisted ? prev : null;
    const curRev = confirmedPrev?.build.revision || 0;
    const opId = typeof edit.opId === 'string' && edit.opId.trim() ? edit.opId.trim() : 'validate-check';

    if (edit.baseRevision !== undefined) {
      check(
        typeof edit.baseRevision === 'number' && Number.isSafeInteger(edit.baseRevision) && edit.baseRevision >= 0,
        'Invalid baseRevision',
        400,
      );
    }

    const hasNonObj = (Array.isArray(edit.terrain) && edit.terrain.length > 0) ||
      (Array.isArray(edit.vehicles) && edit.vehicles.length > 0) ||
      (Array.isArray(edit.npcs) && edit.npcs.length > 0);
    const b = cleanBuild({
      builder,
      id,
      revision: curRev + 1,
      opId,
      title: edit.title || confirmedPrev?.build.title,
      at: edit.at ?? confirmedPrev?.build.at ?? [0, 0],
      objects: edit.remove ? [] : (edit.objects === undefined && hasNonObj ? [] : edit.objects),
      groups: edit.remove ? undefined : edit.groups,
      prefabs: edit.remove ? undefined : edit.prefabs,
      terrain: edit.remove ? undefined : edit.terrain,
      behaviors: edit.remove ? undefined : edit.behaviors,
      vehicles: edit.remove ? undefined : edit.vehicles,
      npcs: edit.remove ? undefined : edit.npcs,
      scripts: edit.remove ? undefined : edit.scripts,
      removed: edit.remove === true,
    });

    const envelopeBytes = bytes(JSON.stringify({ type: 'world_build_v1', payload: b, ts: Date.now() }));
    check(envelopeBytes <= MAX_SIGNED_BODY_BYTES, `Build exceeds 48 KiB (${envelopeBytes} bytes)`, 413);

    const bounds = computeBuildBounds(b);
    const expandedPrimitives = countExpandedPrimitives(b);
    const warnings = [];
    const overlaps = [];

    if ((edit.baseRevision ?? 0) !== curRev) {
      warnings.push(`baseRevision ${edit.baseRevision ?? 0} does not match current confirmed revision ${curRev}`);
    }
    if (bounds) {
      for (const [otherKey, rec] of this.records.entries()) {
        if (otherKey === key || rec.build.removed) continue;
        const ob = computeBuildBounds(rec.build);
        if (boxesOverlap(bounds, ob)) {
          overlaps.push({ id: rec.build.id, builder: rec.build.builder, at: rec.build.at, bounds: ob });
        }
      }
      if (overlaps.length > 0) {
        warnings.push(`Bounds overlap ${overlaps.length} existing build(s): ${overlaps.map((o) => o.id).slice(0, 5).join(', ')}`);
      }
      const spawnBox = { min: [-1.5, 0, -1.5], max: [1.5, 2.0, 1.5] };
      if (boxesOverlap(bounds, spawnBox)) {
        warnings.push('Bounds overlap world spawn [0, 0]; ensure spawn clearance.');
      }
      if (Array.isArray(playerPos) && playerPos.length >= 3) {
        const pBox = {
          min: [playerPos[0] - 0.6, 0, playerPos[2] - 0.6],
          max: [playerPos[0] + 0.6, 1.9, playerPos[2] + 0.6],
        };
        if (boxesOverlap(bounds, pBox)) {
          warnings.push('Bounds intersect the player\'s current position.');
        }
      }
    }

    return {
      valid: true,
      id: b.id,
      title: b.title,
      at: b.at,
      currentRevision: curRev,
      nextRevision: b.revision,
      bytes: envelopeBytes,
      maxBytes: MAX_SIGNED_BODY_BYTES,
      objectsCount: b.objects.length,
      maxObjects: MAX_OBJECTS,
      groupsCount: b.groups?.length || 0,
      maxGroups: MAX_GROUPS,
      prefabsCount: b.prefabs ? Object.keys(b.prefabs).length : 0,
      maxPrefabs: MAX_PREFABS,
      terrainCount: b.terrain?.length || 0,
      maxTerrain: MAX_TERRAIN_STAMPS,
      behaviorsCount: b.behaviors?.length || 0,
      maxBehaviors: MAX_BEHAVIORS,
      vehiclesCount: b.vehicles?.length || 0,
      maxVehicles: MAX_VEHICLES,
      npcsCount: b.npcs?.length || 0,
      maxNpcs: MAX_NPCS,
      scriptsCount: b.scripts?.length || 0,
      maxScripts: MAX_SCRIPTS,
      expandedPrimitives,
      maxPrimitives: MAX_EXPANDED_PRIMITIVES,
      bounds,
      overlaps,
      warnings,
      build: b,
    };
  }

  setPreview(builder, edit, { playerPos = null } = {}) {
    const report = this.validateEdit(builder, edit, { playerPos });
    const pk = this.identity.publicKeyB64;
    const key = keyOf(pk, { builder, id: report.id });
    const previewBuild = { ...report.build, preview: true };
    this.previews.set(key, { build: previewBuild, updatedAt: Date.now() });
    this.onChange(key, previewBuild);
    const { build: _b, ...summary } = report;
    return { ...summary, preview: true, persisted: false };
  }

  clearPreview(builder, id) {
    const pk = this.identity.publicKeyB64;
    const cleared = [];
    if (id) {
      const key = keyOf(pk, { builder, id });
      if (this.previews.delete(key)) {
        cleared.push(id);
        const fallback = this.drafts.get(key)?.build || this.records.get(key)?.build || { id, builder, at: [0, 0], revision: 0, objects: [], removed: true };
        this.onChange(key, fallback);
      }
    } else {
      for (const [key, entry] of [...this.previews.entries()]) {
        if (entry.build.builder !== builder) continue;
        this.previews.delete(key);
        cleared.push(entry.build.id);
        const fallback = this.drafts.get(key)?.build || this.records.get(key)?.build || { id: entry.build.id, builder, at: [0, 0], revision: 0, objects: [], removed: true };
        this.onChange(key, fallback);
      }
    }
    return { cleared };
  }

  _getCachedBounds(build) {
    if (!this._boundsCache) this._boundsCache = new WeakMap();
    if (!this._boundsCache.has(build)) {
      this._boundsCache.set(build, computeBuildBounds(build));
    }
    return this._boundsCache.get(build);
  }

  _rankedRecords(builder, x = 0, z = 0) {
    const all = [];
    for (const rec of this.records.values()) {
      const { build, packet } = rec;
      const mine = packet.pk === this.identity.publicKeyB64 && builder === build.builder;
      if (build.removed && !mine) continue;
      const d = Math.hypot(build.at[0] - x, build.at[1] - z);
      all.push({ rec, build, pk: packet.pk, mine, dist: d, sortKey: keyOf(packet.pk, build) });
    }
    all.sort((a, b) => a.dist - b.dist || a.sortKey.localeCompare(b.sortKey));
    return all;
  }

  _formatSnapshotEntry(entry, { detail = false, ownerAlias = null } = {}) {
    const { build, pk, mine } = entry;
    const { objects, groups, prefabs, terrain, behaviors, vehicles, npcs, scripts, opId, ...meta } = build;
    return {
      ...meta,
      ...(ownerAlias !== null ? (ownerAlias ? { ownerAlias } : {}) : { owner: pk }),
      mine,
      count: objects.length,
      expandedPrimitives: countExpandedPrimitives(build),
      ...(terrain?.length ? { terrainCount: terrain.length } : {}),
      ...(behaviors?.length ? { behaviorsCount: behaviors.length } : {}),
      ...(vehicles?.length ? { vehiclesCount: vehicles.length } : {}),
      ...(npcs?.length ? { npcsCount: npcs.length } : {}),
      ...(scripts?.length ? { scriptsCount: scripts.length } : {}),
      bounds: this._getCachedBounds(build),
      ...(detail ? {
        objects,
        ...(groups ? { groups } : {}),
        ...(prefabs ? { prefabs } : {}),
        ...(terrain ? { terrain } : {}),
        ...(behaviors ? { behaviors } : {}),
        ...(vehicles ? { vehicles } : {}),
        ...(npcs ? { npcs } : {}),
        ...(scripts ? { scripts } : {}),
      } : {}),
    };
  }

  contextSnapshot(builder, { x = 0, z = 0, detailLimit = 6, summaryLimit = 24 } = {}) {
    const ranked = this._rankedRecords(builder, x, z);
    const aliases = new Map();
    let nextAlias = 1;
    const aliasFor = (entry) => {
      if (entry.mine) return '';
      let a = aliases.get(entry.pk);
      if (!a) {
        a = 'o' + nextAlias++;
        aliases.set(entry.pk, a);
      }
      return a;
    };
    const nearbyDetailed = ranked.slice(0, detailLimit).map((e) =>
      this._formatSnapshotEntry(e, { detail: true, ownerAlias: aliasFor(e) }),
    );
    const nearbySummaries = ranked.slice(detailLimit, detailLimit + summaryLimit).map((e) =>
      this._formatSnapshotEntry(e, { detail: false, ownerAlias: aliasFor(e) }),
    );
    return { nearbyDetailed, nearbySummaries, total: ranked.length };
  }

  snapshot(builder, { x = 0, z = 0, detail = false, offset = 0 } = {}) {
    const ranked = this._rankedRecords(builder, x, z);
    const start = Math.max(0, Math.trunc(Number(offset) || 0));
    const slice = ranked.slice(start, start + (detail ? 6 : 100));
    const builds = slice.map((e) => this._formatSnapshotEntry(e, { detail }));

    const unsavedDrafts = [];
    for (const draft of this.drafts.values()) {
      if (draft.packet.pk === this.identity.publicKeyB64 && draft.build.builder === builder) {
        unsavedDrafts.push({
          id: draft.build.id,
          title: draft.build.title,
          at: draft.build.at,
          targetRevision: draft.build.revision,
          opId: draft.opId,
          unsaved: true,
        });
      }
    }

    const activePreviews = [];
    for (const entry of this.previews.values()) {
      if (entry.build.builder === builder) {
        activePreviews.push({
          id: entry.build.id,
          title: entry.build.title,
          at: entry.build.at,
          bounds: computeBuildBounds(entry.build),
          preview: true,
        });
      }
    }

    return {
      world: WORLD,
      online: this.online,
      builds,
      total: ranked.length,
      next: start + builds.length < ranked.length ? start + builds.length : null,
      ...(unsavedDrafts.length ? { unsavedDrafts } : {}),
      ...(activePreviews.length ? { previews: activePreviews } : {}),
    };
  }

  landmarks(builder, { x = 0, z = 0, creator = '', query = '' } = {}) {
    const byKey = new Map();
    for (const [k, s] of this.summaries.entries()) {
      if (s.removed) continue;
      byKey.set(k, {
        id: s.id,
        builder: s.builder,
        owner: s.pk,
        mine: s.pk === this.identity?.publicKeyB64 && builder === s.builder,
        title: s.title || s.id,
        at: s.at || [0, 0],
        revision: s.revision,
        interactive: false,
        hasTerrain: false,
      });
    }
    for (const [k, rec] of this.records.entries()) {
      const b = rec.build;
      if (b.removed) { byKey.delete(k); continue; }
      byKey.set(k, {
        id: b.id,
        builder: b.builder,
        owner: rec.packet.pk,
        mine: rec.packet.pk === this.identity?.publicKeyB64 && builder === b.builder,
        title: b.title || b.id,
        at: b.at,
        revision: b.revision,
        count: b.objects.length,
        expandedPrimitives: countExpandedPrimitives(b),
        interactive: Boolean(b.behaviors?.length),
        behaviorsCount: b.behaviors?.length || 0,
        hasTerrain: Boolean(b.terrain?.length),
        bounds: computeBuildBounds(b),
      });
    }
    const creatorLc = String(creator || '').trim().toLowerCase();
    const queryLc = String(query || '').trim().toLowerCase();
    const list = [];
    const creatorCounts = {};
    for (const item of byKey.values()) {
      creatorCounts[item.builder] = (creatorCounts[item.builder] || 0) + 1;
      if (creatorLc && item.builder.toLowerCase() !== creatorLc) continue;
      if (queryLc && !`${item.title} ${item.id} ${item.builder}`.toLowerCase().includes(queryLc)) continue;
      const dist = Math.round(Math.hypot(item.at[0] - x, item.at[1] - z) * 100) / 100;
      list.push({ ...item, distance: dist });
    }
    list.sort((a, b) => a.distance - b.distance || a.id.localeCompare(b.id));
    return {
      world: WORLD,
      total: list.length,
      creators: Object.entries(creatorCounts)
        .map(([name, count]) => ({ name, count }))
        .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name)),
      landmarks: list.slice(0, 120),
    };
  }

  async commitBehaviorPatch(builder, patch) {
    check(patch && typeof patch === 'object', 'Invalid behavior patch', 400);
    const id = String(patch.id || '').trim();
    check(id.length > 0, 'Build id is required', 400);
    const pk = this.identity.publicKeyB64;
    const key = keyOf(pk, { builder, id });
    const prev = this.records.get(key);
    const confirmedPrev = prev?.persisted && !prev.build.removed ? prev.build : null;
    check(Boolean(confirmedPrev), 'Build not found or not owned by you', 404, { code: 'unknown_build' });

    let nextBehaviors = confirmedPrev.behaviors;
    let nextScripts = confirmedPrev.scripts;
    let touched = false;

    if (Array.isArray(patch.behaviors)) {
      nextBehaviors = patch.behaviors;
      touched = true;
    } else if (patch.removeBehaviorId) {
      const remId = String(patch.removeBehaviorId);
      nextBehaviors = (confirmedPrev.behaviors || []).filter((x) => x.id !== remId);
      touched = true;
    } else if (patch.behavior && typeof patch.behavior === 'object') {
      const existing = [...(confirmedPrev.behaviors || [])];
      const idx = existing.findIndex((x) => x.id === patch.behavior.id);
      if (idx >= 0) existing[idx] = patch.behavior;
      else existing.push(patch.behavior);
      nextBehaviors = existing;
      touched = true;
    }

    if (Array.isArray(patch.scripts)) {
      nextScripts = patch.scripts;
      touched = true;
    } else if (patch.removeScriptId) {
      const remId = String(patch.removeScriptId);
      nextScripts = (confirmedPrev.scripts || []).filter((x) => x.id !== remId);
      touched = true;
    } else if (patch.script && typeof patch.script === 'object') {
      const existing = [...(confirmedPrev.scripts || [])];
      const idx = existing.findIndex((x) => x.id === patch.script.id);
      if (idx >= 0) existing[idx] = patch.script;
      else existing.push(patch.script);
      nextScripts = existing;
      touched = true;
    }

    check(touched, 'Provide behavior, behaviors[], removeBehaviorId, script, scripts[], or removeScriptId', 400);

    return this.commit(builder, {
      id: confirmedPrev.id,
      title: patch.title || confirmedPrev.title,
      at: confirmedPrev.at,
      objects: confirmedPrev.objects,
      groups: confirmedPrev.groups,
      prefabs: confirmedPrev.prefabs,
      terrain: confirmedPrev.terrain,
      behaviors: nextBehaviors?.length > 0 ? nextBehaviors : undefined,
      vehicles: confirmedPrev.vehicles,
      npcs: confirmedPrev.npcs,
      scripts: nextScripts?.length > 0 ? nextScripts : undefined,
      baseRevision: patch.baseRevision ?? confirmedPrev.revision,
      opId: patch.opId,
    });
  }

  async _reconcileAfterUnknownWrite(pk, builder, id) {
    try {
      const single = await this.store(null, 0, { pk, builder, id });
      if (Array.isArray(single?.items) && single.items.length > 0) {
        for (const item of single.items) {
          await this.accept(item, { authoritative: true, seq: item?.seq || 0 });
        }
        return this.records.get(keyOf(pk, { builder, id })) || null;
      }
    } catch {}
    await this.refresh({ x: this.focus.x, z: this.focus.z });
    return this.records.get(keyOf(pk, { builder, id })) || null;
  }

  commit(builder, edit) {
    const job = this.pending.then(() => this._commit(builder, edit));
    this.pending = job.catch(() => {});
    return job;
  }

  async _commit(builder, edit) {
    check(!this.closed, 'World session closed', 409);
    check(edit && typeof edit === 'object', 'Invalid world edit', 400);
    const { publicKeyB64: pk, privateKey } = this.identity;
    const id = edit.id || edit.opId;
    check(typeof edit.opId === 'string' && /^[a-zA-Z0-9_.-]{1,96}$/.test(edit.opId), 'Invalid operation id', 400);
    if (edit.baseRevision !== undefined) {
      check(
        typeof edit.baseRevision === 'number' && Number.isSafeInteger(edit.baseRevision) && edit.baseRevision >= 0,
        'Invalid baseRevision',
        400,
      );
    }

    const key = keyOf(pk, { builder, id });
    const prev = this.records.get(key);
    const confirmedPrev = prev?.persisted ? prev : null;
    const draft = this.drafts.get(key);

    const hasNonObj = (Array.isArray(edit.terrain) && edit.terrain.length > 0) ||
      (Array.isArray(edit.vehicles) && edit.vehicles.length > 0) ||
      (Array.isArray(edit.npcs) && edit.npcs.length > 0);
    // Idempotent retry check against an already persisted build with the same opId.
    if (confirmedPrev && confirmedPrev.build.opId === edit.opId) {
      const candidate = cleanBuild({
        builder,
        id,
        revision: confirmedPrev.build.revision,
        opId: edit.opId,
        title: edit.title || confirmedPrev.build.title,
        at: edit.at ?? confirmedPrev.build.at ?? [0, 0],
        objects: edit.remove ? [] : (edit.objects === undefined && hasNonObj ? [] : edit.objects),
        groups: edit.remove ? undefined : edit.groups,
        prefabs: edit.remove ? undefined : edit.prefabs,
        terrain: edit.remove ? undefined : edit.terrain,
        behaviors: edit.remove ? undefined : edit.behaviors,
        vehicles: edit.remove ? undefined : edit.vehicles,
        npcs: edit.remove ? undefined : edit.npcs,
        scripts: edit.remove ? undefined : edit.scripts,
        removed: edit.remove === true,
      });
      const candidateHash = await sha256Hex(canonicalJson(candidate));
      check(
        candidateHash === confirmedPrev.contentHash,
        'Operation id reused with different content',
        409,
        { code: 'op_reuse_conflict', currentRevision: confirmedPrev.build.revision },
      );
      return {
        id,
        revision: confirmedPrev.build.revision,
        at: confirmedPrev.build.at,
        duplicate: true,
        persisted: true,
        seq: confirmedPrev.seq || 0,
        online: this.online,
      };
    }

    const revision = confirmedPrev?.build.revision || 0;
    check(
      (edit.baseRevision ?? 0) === revision,
      'Build changed. Read GET /world and retry with baseRevision ' + revision,
      409,
      { code: 'revision_conflict', currentRevision: revision },
    );
    check(
      !edit.remove || (confirmedPrev && !confirmedPrev.build.removed),
      'Unknown build',
      404,
      { code: 'unknown_build' },
    );

    const b = cleanBuild({
      builder,
      id,
      revision: revision + 1,
      opId: edit.opId,
      title: edit.title || confirmedPrev?.build.title,
      at: edit.at ?? confirmedPrev?.build.at ?? [0, 0],
      objects: edit.remove ? [] : (edit.objects === undefined && hasNonObj ? [] : edit.objects),
      groups: edit.remove ? undefined : edit.groups,
      prefabs: edit.remove ? undefined : edit.prefabs,
      terrain: edit.remove ? undefined : edit.terrain,
      behaviors: edit.remove ? undefined : edit.behaviors,
      vehicles: edit.remove ? undefined : edit.vehicles,
      npcs: edit.remove ? undefined : edit.npcs,
      scripts: edit.remove ? undefined : edit.scripts,
      removed: edit.remove === true,
    });
    const contentHash = await sha256Hex(canonicalJson(b));

    if (draft && draft.opId === edit.opId && draft.contentHash !== contentHash) {
      check(false, 'Operation id reused with different content', 409, {
        code: 'op_reuse_conflict',
        currentRevision: revision,
      });
    }

    const signed = await signHostPacket(privateKey, 'world_build_v1', b);
    check(bytes(signed.body) <= MAX_SIGNED_BODY_BYTES, 'Build exceeds 48 KiB', 413);
    const packet = { pk, signed };

    const saved = await this.store(packet);

    // 1. Confirmed persisted in authoritative storage.
    if (saved?.ok === true && saved?.persisted === true) {
      this.drafts.delete(key);
      this.previews.delete(key);
      const seq = Number.isSafeInteger(saved.seq) ? saved.seq : 0;
      await this.accept(packet, { authoritative: true, seq });
      if (seq > 0 && seq === this.cursor + 1) this.cursor = seq;
      this.transport?.send({ kind: 'world_build', ...packet, ...(seq ? { seq } : {}) });
      this.save();
      return {
        id,
        revision: b.revision,
        at: b.at,
        persisted: true,
        duplicate: Boolean(saved.duplicate),
        seq,
        online: this.online,
      };
    }

    // 2. Explicit 4xx rejection (conflict / schema / auth) — not retryable without reconciliation.
    const isRejected = Boolean(
      saved?.rejected === true ||
        saved?.conflict === true ||
        (typeof saved?.status === 'number' && saved.status >= 400 && saved.status < 500 && saved.status !== 429),
    );
    if (isRejected) {
      if (draft && draft.opId === edit.opId) {
        this.drafts.delete(key);
        this.onChange(key, confirmedPrev ? confirmedPrev.build : { ...b, removed: true, objects: [] });
      }
      if (saved?.conflict || saved?.status === 409) {
        await this.refresh({ x: this.focus.x, z: this.focus.z });
      }
      throw Object.assign(
        new Error(
          saved?.error ||
            (saved?.conflict
              ? 'Newer revision exists. Read GET /world before editing again.'
              : 'World edit rejected'),
        ),
        {
          status: saved?.status || (saved?.conflict ? 409 : 400),
          rejected: true,
          retryable: false,
          persisted: false,
          code: saved?.code || (saved?.conflict ? 'revision_conflict' : 'rejected'),
          currentRevision: saved?.currentRevision,
        },
      );
    }

    // 3. Lost response or retryable storage failure — first check if the write actually persisted!
    const recovered = await this._reconcileAfterUnknownWrite(pk, builder, id);
    if (
      recovered &&
      recovered.persisted &&
      recovered.build.revision === b.revision &&
      recovered.build.opId === b.opId &&
      recovered.contentHash === contentHash
    ) {
      this.drafts.delete(key);
      this.previews.delete(key);
      this.transport?.send({
        kind: 'world_build',
        ...recovered.packet,
        ...(recovered.seq ? { seq: recovered.seq } : {}),
      });
      this.save();
      return {
        id,
        revision: b.revision,
        at: b.at,
        persisted: true,
        recovered: true,
        seq: recovered.seq || 0,
        online: this.online,
      };
    }

    // Still unpersisted: keep a clearly marked local preview only, never broadcast publicly,
    // and throw a retryable error so callers/agents retry with the same opId.
    const previewBuild = { ...b, unsaved: true };
    this.drafts.set(key, {
      packet,
      build: previewBuild,
      contentHash,
      opId: b.opId,
      error: saved?.error || 'World storage unavailable',
    });
    this.previews.delete(key);
    this.onChange(key, previewBuild);
    throw Object.assign(
      new Error(
        saved?.error || 'Save could not be confirmed. Preview kept locally — retry with the same opId.',
      ),
      {
        status: typeof saved?.status === 'number' && saved.status >= 500 ? saved.status : 503,
        retryable: true,
        rejected: false,
        persisted: false,
        unsavedPreview: true,
        opId: b.opId,
      },
    );
  }
}
