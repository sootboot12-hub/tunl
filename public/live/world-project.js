// The public map carries only signed, declarative builds. Invites, prompts, tasks
// and host replies stay on the private session transport.
import { TunlLiveTransport, importHostPublicKey, signHostPacket, verifyHostPacket } from './shared.js';
import { getRuntimeConfig, isSupabaseUrl, resolveRuntimeConfig } from './runtime-config.js';
import { COORD_ANON_KEY, isValidP256PublicKey } from './playable-directory.js';

export const WORLD = 'TUNL-WORLD-1';
const CACHE = 'tunl_world_builds_v1';
const MAX_SIGNED_BODY_BYTES = 49_152;
const DEFAULT_RADIUS = 300;
const AREA_CELL = 150;

const ALLOWED_TYPES = new Set(
  'box roundedbox sphere cylinder cone torus torusknot octahedron icosahedron dodecahedron capsule plane ring sculta pointlight'.split(' '),
);
const ALLOWED_MATERIALS = new Set(
  'moss_stone stone wood metal sand concrete lava water'.split(' '),
);
const ALLOWED_ANIM_KINDS = new Set('spin bob bounce orbit sway pulse'.split(' '));
const ALLOWED_PAYLOAD_KEYS = new Set(['id', 'builder', 'at', 'revision', 'opId', 'title', 'objects', 'removed']);
const ALLOWED_OBJECT_KEYS = new Set([
  'type', 'pos', 'rot', 'scale', 'pipe', 'color', 'emissive', 'material',
  'emissiveIntensity', 'metalness', 'roughness', 'opacity', 'wireframe',
  'distance', 'intensity', 'anim',
]);
const ALLOWED_ANIM_KEYS = new Set(['kind', 'axis', 'speed', 'amp', 'radius', 'bob']);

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

export function cleanObjects(input, { strict = false } = {}) {
  check(Array.isArray(input) && input.length <= 48, 'Expected up to 48 objects per build');
  let lights = 0;
  let meshes = 0;
  return input.map((obj) => {
    check(obj && typeof obj === 'object' && !Array.isArray(obj), 'Each build object must be an object');
    if (strict) {
      for (const k of Object.keys(obj)) {
        check(ALLOWED_OBJECT_KEYS.has(k), 'Unsupported object property ' + k);
      }
    }
    check(typeof obj.type === 'string', 'Missing world object type');
    const type = obj.type.toLowerCase();
    check(ALLOWED_TYPES.has(type), 'Unsupported world object ' + obj.type);

    const posInput = obj.pos === undefined ? [0, 1, 0] : obj.pos;
    const item = { type, pos: vector(posInput, [[-32, 32], [0, 64], [-32, 32]], 'position') };

    if (obj.rot !== undefined) {
      item.rot = vector(obj.rot, [[-360, 360], [-360, 360], [-360, 360]], 'rotation');
    }
    if (obj.scale !== undefined) {
      item.scale = vector(obj.scale, [[0.05, 16], [0.05, 24], [0.05, 16]], 'scale');
    }
    if (type === 'pointlight') check(++lights <= 1, 'One light per build');
    if (type === 'sculta') {
      check(
        ++meshes <= 8 && typeof obj.pipe === 'string' && obj.pipe.trim().length > 0 && obj.pipe.length <= 8000,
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
      check(obj.anim && typeof obj.anim === 'object' && !Array.isArray(obj.anim), 'Invalid anim object');
      if (strict) {
        for (const k of Object.keys(obj.anim)) {
          check(ALLOWED_ANIM_KEYS.has(k), 'Unsupported anim property ' + k);
        }
      }
      check(
        typeof obj.anim.kind === 'string' && ALLOWED_ANIM_KINDS.has(obj.anim.kind.toLowerCase()),
        'Unsupported anim.kind',
      );
      const anim = { kind: obj.anim.kind.toLowerCase() };
      if (obj.anim.axis !== undefined) {
        check(
          typeof obj.anim.axis === 'string' && ['x', 'y', 'z'].includes(obj.anim.axis.toLowerCase()),
          'Invalid anim.axis',
        );
        anim.axis = obj.anim.axis.toLowerCase();
      } else {
        anim.axis = 'y';
      }
      const animBounds = [
        ['speed', -6, 6],
        ['amp', 0, 4],
        ['radius', 0.5, 12],
        ['bob', 0, 3],
      ];
      for (const [k, lo, hi] of animBounds) {
        if (obj.anim[k] !== undefined) {
          anim[k] = checkFiniteRange(obj.anim[k], lo, hi, 'anim.' + k);
        }
      }
      item.anim = anim;
    }

    return item;
  });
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
  const objects = cleanObjects(b.objects, { strict });
  if (removed) {
    check(objects.length === 0, 'Removed build must not contain objects');
  } else {
    check(objects.length > 0, 'Empty build. Use remove to delete an existing build.');
  }
  return {
    id: b.id,
    builder: b.builder,
    at,
    revision: b.revision,
    opId: b.opId,
    title: String(b.title || b.id).slice(0, 64),
    objects,
    removed,
  };
}

export function computeBuildBounds(build) {
  if (!build || build.removed || !Array.isArray(build.objects) || !build.objects.length) return null;
  const [ax, az] = build.at;
  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  for (const obj of build.objects) {
    const [dx, py, dz] = obj.pos || [0, 0, 0];
    const [sx, sy, sz] = obj.scale || [1, 1, 1];
    const hx = obj.type === 'pointlight' ? 0.25 : sx * 0.5;
    const hy = obj.type === 'pointlight' ? 0.25 : sy * 0.5;
    const hz = obj.type === 'pointlight' ? 0.25 : sz * 0.5;
    const wx = ax + dx;
    const wz = az + dz;
    minX = Math.min(minX, wx - hx);
    maxX = Math.max(maxX, wx + hx);
    minY = Math.min(minY, Math.max(0, py - hy));
    maxY = Math.max(maxY, py + hy);
    minZ = Math.min(minZ, wz - hz);
    maxZ = Math.max(maxZ, wz + hz);
  }
  const round = (n) => Math.round(n * 1000) / 1000;
  return {
    min: [round(minX), round(minY), round(minZ)],
    max: [round(maxX), round(maxY), round(maxZ)],
  };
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

export class WorldProject {
  constructor({
    identity,
    onChange = () => {},
    onStatus = () => {},
    onSummaryChange = () => {},
    store = worldStore,
    storage = globalThis.localStorage,
    initialFocus = [0, 0],
    radius = DEFAULT_RADIUS,
  }) {
    this.identity = identity;
    this.onChange = onChange;
    this.onSummaryChange = onSummaryChange;
    this.storage = storage;
    this.store = store;
    this.records = new Map();
    this.drafts = new Map();
    this.summaries = new Map();
    this.keys = new Map();
    this.pending = Promise.resolve();
    this.onStatus = onStatus;
    this.online = false;
    this.closed = false;
    this.cursor = 0;
    this.focus = {
      x: Number.isFinite(initialFocus?.[0]) ? initialFocus[0] : 0,
      z: Number.isFinite(initialFocus?.[1]) ? initialFocus[1] : 0,
    };
    this.radius = radius;
    this.loadedAreas = new Set();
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
    if (!this.loadedAreas.has(area)) {
      this.refresh({ x, z, fullRegion: true });
    }
  }

  async ensureArea(x, z) {
    const fx = Number.isFinite(x) ? x : this.focus.x;
    const fz = Number.isFinite(z) ? z : this.focus.z;
    const area = this._areaKey(fx, fz);
    if (!this.loadedAreas.has(area)) {
      await this.refresh({ x: fx, z: fz, fullRegion: true });
    } else {
      await this.refresh({ x: fx, z: fz, fullRegion: false });
    }
  }

  handleEndpointChange() {
    if (this.closed) return;
    this.cursor = 0;
    this.loadedAreas.clear();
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
      let after = opts.fullRegion ? 0 : this.cursor;
      let pages = 0;
      let syncedCleanly = false;
      const pendingKeysToFetch = [];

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
        for (const item of page.items) {
          const itemSeq = Number.isSafeInteger(item?.seq) ? item.seq : 0;
          if (itemSeq > maxPageSeq) maxPageSeq = itemSeq;
          await this.accept(item, { authoritative: true, seq: itemSeq });
        }

        if (Array.isArray(page.otherChanged)) {
          for (const ch of page.otherChanged) {
            if (!ch?.pk || !ch?.builder || !ch?.id) continue;
            const k = keyOf(ch.pk, { builder: ch.builder, id: ch.id });
            if (this.records.has(k)) {
              pendingKeysToFetch.push({ pk: ch.pk, builder: ch.builder, id: ch.id });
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
          if (latest > this.cursor) this.cursor = latest;
          break;
        }
        after = page.next;
        if (!opts.fullRegion && after > this.cursor) this.cursor = after;
      }

      if (syncedCleanly && pendingKeysToFetch.length > 0 && !this.closed) {
        for (const target of pendingKeysToFetch.slice(0, 32)) {
          const single = await this.store(null, 0, target);
          if (Array.isArray(single?.items)) {
            for (const item of single.items) {
              await this.accept(item, { authoritative: true, seq: item?.seq || 0 });
            }
          }
        }
      }

      if (syncedCleanly && !this.closed) {
        this.loadedAreas.add(this._areaKey(targetX, targetZ));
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
      const page = await this.store(null, 0, { summary: true, limit: 100 });
      if (this.closed || !page?.summary || !Array.isArray(page.items)) return;
      let changed = false;
      for (const s of page.items) {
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
    // Public updates are wakeup hints verified and reconciled against authoritative storage
    // so unconfirmed packets can never override saved revisions and owners never flood the channel.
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

    if (!inRadius && !old) {
      // Distant build: avoid downloading its objects until the player navigates nearby.
      return;
    }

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
      this.onChange(id, build);
      return true;
    } catch {
      return false;
    }
  }

  snapshot(builder, { x = 0, z = 0, detail = false, offset = 0 } = {}) {
    const all = [];
    for (const rec of this.records.values()) {
      const { build, packet } = rec;
      const mine = packet.pk === this.identity.publicKeyB64 && builder === build.builder;
      if (build.removed && !mine) continue;
      const { objects, opId, ...meta } = build;
      all.push({
        ...meta,
        owner: packet.pk,
        mine,
        count: objects.length,
        bounds: computeBuildBounds(build),
        ...(detail ? { objects } : {}),
      });
    }
    const dist = (b) => Math.hypot(b.at[0] - x, b.at[1] - z);
    all.sort((a, b) => dist(a) - dist(b) || keyOf(a.owner, a).localeCompare(keyOf(b.owner, b)));
    const start = Math.max(0, Math.trunc(Number(offset) || 0));
    const builds = all.slice(start, start + (detail ? 6 : 100));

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

    return {
      world: WORLD,
      online: this.online,
      builds,
      total: all.length,
      next: start + builds.length < all.length ? start + builds.length : null,
      ...(unsavedDrafts.length ? { unsavedDrafts } : {}),
    };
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

    // Idempotent retry check against an already persisted build with the same opId.
    if (confirmedPrev && confirmedPrev.build.opId === edit.opId) {
      const candidate = cleanBuild({
        builder,
        id,
        revision: confirmedPrev.build.revision,
        opId: edit.opId,
        title: edit.title || confirmedPrev.build.title,
        at: edit.at ?? confirmedPrev.build.at ?? [0, 0],
        objects: edit.remove ? [] : edit.objects,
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
      objects: edit.remove ? [] : edit.objects,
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
