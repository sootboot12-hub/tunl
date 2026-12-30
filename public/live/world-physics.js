// Lazy-loaded Rapier3D WASM physics + deterministic JS fallback solver + vehicle/NPC helpers
// Zero startup overhead: rapier3d.min.js is only loaded if a scene uses dynamic physics or vehicles.

import { RAPIER_VENDOR_URL } from './shared.js';
import { WATER_LEVEL } from './world-terrain.js';

let rapierLoadPromise = null;

export function loadRapierVendor() {
  if (typeof window === 'undefined' || typeof document === 'undefined' || typeof document.createElement !== 'function') {
    return Promise.resolve(null);
  }
  if (window.RAPIER && window.RAPIER.World) return Promise.resolve(window.RAPIER);
  if (rapierLoadPromise) return rapierLoadPromise;
  rapierLoadPromise = new Promise((resolve) => {
    const finish = () => {
      const mod = window.__RAPIER_MOD__;
      if (!mod || typeof mod.init !== 'function') {
        rapierLoadPromise = null;
        return resolve(null);
      }
      Promise.resolve(mod.init())
        .then(() => {
          window.RAPIER = mod;
          resolve(mod);
        })
        .catch(() => {
          rapierLoadPromise = null;
          resolve(null);
        });
    };
    if (window.__RAPIER_MOD__) return finish();
    const s = document.createElement('script');
    s.src = RAPIER_VENDOR_URL;
    s.async = true;
    s.onload = finish;
    s.onerror = () => {
      rapierLoadPromise = null;
      resolve(null);
    };
    (document.head || document.documentElement).appendChild(s);
  });
  return rapierLoadPromise;
}

function clamp(v, lo, hi, fb = 0) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fb;
  return Math.max(lo, Math.min(hi, n));
}

export class WorldPhysicsManager {
  constructor({ getGroundY = () => 0 } = {}) {
    this.getGroundY = getGroundY;
    this.rapier = null;
    this.rapierWorld = null;
    this.rapierRequested = false;
    this.bodies = new Map(); // id -> body entry
    this.staticColliders = [];
  }

  requestRapier() {
    if (this.rapierRequested) return;
    this.rapierRequested = true;
    loadRapierVendor().then((RAPIER) => {
      if (!RAPIER || !RAPIER.World) return;
      this.rapier = RAPIER;
      this.rapierWorld = new RAPIER.World({ x: 0, y: -9.81, z: 0 });
      // Hydrate any bodies that were registered before WASM finished loading
      for (const entry of this.bodies.values()) {
        this._attachRapierBody(entry);
      }
    });
  }

  _attachRapierBody(entry) {
    if (!this.rapier || !this.rapierWorld || entry.rapierBody) return;
    try {
      const R = this.rapier;
      const desc =
        entry.mode === 'fixed'
          ? R.RigidBodyDesc.fixed()
          : entry.mode === 'kinematic'
            ? R.RigidBodyDesc.kinematicPositionBased()
            : R.RigidBodyDesc.dynamic();
      desc.setTranslation(entry.pos[0], entry.pos[1], entry.pos[2]);
      if (entry.mode === 'dynamic') {
        desc.setLinearDamping(0.35);
        desc.setAngularDamping(0.5);
      }
      const rb = this.rapierWorld.createRigidBody(desc);
      const colDesc = R.ColliderDesc.cuboid(entry.half[0], entry.half[1], entry.half[2])
        .setRestitution(entry.restitution)
        .setFriction(entry.friction);
      if (entry.mode === 'dynamic' && entry.mass > 0) {
        colDesc.setMass(entry.mass);
      }
      const col = this.rapierWorld.createCollider(colDesc, rb);
      entry.rapierBody = rb;
      entry.rapierCollider = col;
    } catch {}
  }

  registerBody(id, {
    node,
    parentOffset = [0, 0, 0],
    halfExtents = [0.5, 0.5, 0.5],
    mode = 'dynamic',
    mass = 5,
    restitution = 0.35,
    friction = 0.65,
  }) {
    if (!node) return null;
    this.removeBody(id);
    if (mode === 'dynamic') this.requestRapier();
    const wx = (parentOffset[0] || 0) + (node.position?.x || 0);
    const wy = (parentOffset[1] || 0) + (node.position?.y || 0);
    const wz = (parentOffset[2] || 0) + (node.position?.z || 0);
    const entry = {
      id,
      node,
      parentOffset: [...parentOffset],
      half: [
        Math.max(0.1, halfExtents[0] || 0.5),
        Math.max(0.1, halfExtents[1] || 0.5),
        Math.max(0.1, halfExtents[2] || 0.5),
      ],
      mode,
      mass: clamp(mass, 0.2, 500, 5),
      restitution: clamp(restitution, 0, 1, 0.35),
      friction: clamp(friction, 0, 2, 0.65),
      pos: [wx, wy, wz],
      vel: [0, 0, 0],
      angVel: [0, 0, 0],
      rapierBody: null,
      rapierCollider: null,
    };
    this.bodies.set(id, entry);
    if (this.rapierWorld) this._attachRapierBody(entry);
    return entry;
  }

  removeBody(id) {
    const entry = this.bodies.get(id);
    if (!entry) return;
    if (entry.rapierBody && this.rapierWorld) {
      try { this.rapierWorld.removeRigidBody(entry.rapierBody); } catch {}
    }
    this.bodies.delete(id);
  }

  removeByPrefix(prefix) {
    for (const id of [...this.bodies.keys()]) {
      if (id.startsWith(prefix)) this.removeBody(id);
    }
  }

  applyImpulse(id, force = [0, 5, 0]) {
    const entry = this.bodies.get(id);
    if (!entry || entry.mode !== 'dynamic') return false;
    const fx = clamp(force[0], -200, 200, 0);
    const fy = clamp(force[1], -200, 200, 0);
    const fz = clamp(force[2], -200, 200, 0);
    if (entry.rapierBody) {
      try {
        entry.rapierBody.applyImpulse({ x: fx, y: fy, z: fz }, true);
      } catch {}
    }
    const invM = 1 / Math.max(0.2, entry.mass);
    entry.vel[0] += fx * invM;
    entry.vel[1] += fy * invM;
    entry.vel[2] += fz * invM;
    return true;
  }

  nudgeFromActor(actorPos, actorVel, actorRadius = 0.45) {
    if (!actorPos || this.bodies.size === 0) return;
    for (const entry of this.bodies.values()) {
      if (entry.mode !== 'dynamic') continue;
      const dx = entry.pos[0] - actorPos[0];
      const dy = entry.pos[1] - (actorPos[1] + 0.8);
      const dz = entry.pos[2] - actorPos[2];
      const minR = actorRadius + Math.max(entry.half[0], entry.half[2]);
      const distXZ = Math.hypot(dx, dz);
      if (distXZ > 0.001 && distXZ < minR && Math.abs(dy) < entry.half[1] + 1.1) {
        const nx = dx / distXZ;
        const nz = dz / distXZ;
        const pushSpeed = Math.max(2.4, Math.hypot(actorVel?.[0] || 0, actorVel?.[2] || 0) * 1.1);
        const impulse = Math.min(35, pushSpeed * Math.min(12, entry.mass * 0.7));
        this.applyImpulse(entry.id, [nx * impulse, 0.8, nz * impulse]);
      }
    }
  }

  step(dt, solids = []) {
    if (this.bodies.size === 0) return;
    const hDt = Math.min(Math.max(dt, 0.001), 0.05);

    if (this.rapierWorld) {
      try {
        this.rapierWorld.timestep = hDt;
        this.rapierWorld.step();
      } catch {}
    }

    for (const entry of this.bodies.values()) {
      if (entry.mode !== 'dynamic') continue;

      if (entry.rapierBody) {
        const t = entry.rapierBody.translation();
        const r = entry.rapierBody.rotation();
        const lv = entry.rapierBody.linvel();
        const gy = Number(this.getGroundY(t.x, t.z)) || 0;
        const minY = gy + entry.half[1];
        if (t.y < minY) {
          entry.rapierBody.setTranslation({ x: t.x, y: minY, z: t.z }, true);
          const bounceY = lv.y < -1.2 ? -lv.y * entry.restitution : 0;
          const damp = Math.max(0.2, 1 - entry.friction * hDt * 3.5);
          entry.rapierBody.setLinvel({ x: lv.x * damp, y: bounceY, z: lv.z * damp }, true);
          entry.pos = [t.x, minY, t.z];
        } else {
          entry.pos = [t.x, t.y, t.z];
        }
        entry.node.position.set(
          entry.pos[0] - entry.parentOffset[0],
          entry.pos[1] - entry.parentOffset[1],
          entry.pos[2] - entry.parentOffset[2],
        );
        if (entry.node.quaternion && typeof entry.node.quaternion.set === 'function') {
          entry.node.quaternion.set(r.x, r.y, r.z, r.w);
        }
        continue;
      }

      // Built-in deterministic JS fallback rigid-body step
      entry.vel[1] -= 9.81 * hDt;
      const drag = Math.exp(-0.4 * hDt);
      entry.vel[0] *= drag;
      entry.vel[2] *= drag;

      entry.pos[0] = clamp(entry.pos[0] + entry.vel[0] * hDt, -19000, 19000);
      entry.pos[1] = clamp(entry.pos[1] + entry.vel[1] * hDt, -20, 140);
      entry.pos[2] = clamp(entry.pos[2] + entry.vel[2] * hDt, -19000, 19000);

      const gy = Number(this.getGroundY(entry.pos[0], entry.pos[2])) || 0;
      const floorY = gy + entry.half[1];
      if (entry.pos[1] <= floorY) {
        entry.pos[1] = floorY;
        if (entry.vel[1] < -1.1) {
          entry.vel[1] = -entry.vel[1] * entry.restitution;
        } else {
          entry.vel[1] = 0;
        }
        const fric = Math.max(0.1, 1 - entry.friction * hDt * 4.5);
        entry.vel[0] *= fric;
        entry.vel[2] *= fric;
      }

      // Bounce off static world solids
      for (const box of solids) {
        if (!box?.min || !box?.max) continue;
        if (
          entry.pos[0] + entry.half[0] > box.min.x &&
          entry.pos[0] - entry.half[0] < box.max.x &&
          entry.pos[1] + entry.half[1] > box.min.y &&
          entry.pos[1] - entry.half[1] < box.max.y &&
          entry.pos[2] + entry.half[2] > box.min.z &&
          entry.pos[2] - entry.half[2] < box.max.z
        ) {
          const cx = (box.min.x + box.max.x) * 0.5;
          const cz = (box.min.z + box.max.z) * 0.5;
          const dx = entry.pos[0] - cx;
          const dz = entry.pos[2] - cz;
          if (Math.abs(dx) > Math.abs(dz)) {
            entry.pos[0] = dx >= 0 ? box.max.x + entry.half[0] : box.min.x - entry.half[0];
            entry.vel[0] = -entry.vel[0] * entry.restitution;
          } else {
            entry.pos[2] = dz >= 0 ? box.max.z + entry.half[2] : box.min.z - entry.half[2];
            entry.vel[2] = -entry.vel[2] * entry.restitution;
          }
        }
      }

      // Spin gently along rolling direction
      const horizSpeed = Math.hypot(entry.vel[0], entry.vel[2]);
      if (horizSpeed > 0.15 && entry.node.rotation) {
        entry.node.rotation.x += (entry.vel[2] * hDt) / Math.max(0.25, entry.half[1]);
        entry.node.rotation.z -= (entry.vel[0] * hDt) / Math.max(0.25, entry.half[1]);
      }

      entry.node.position.set(
        entry.pos[0] - entry.parentOffset[0],
        entry.pos[1] - entry.parentOffset[1],
        entry.pos[2] - entry.parentOffset[2],
      );
    }

    // Dynamic body-vs-body elastic push
    const dynList = [...this.bodies.values()].filter((b) => b.mode === 'dynamic' && !b.rapierBody);
    for (let i = 0; i < dynList.length; i++) {
      for (let j = i + 1; j < dynList.length; j++) {
        const a = dynList[i];
        const b = dynList[j];
        const dx = b.pos[0] - a.pos[0];
        const dz = b.pos[2] - a.pos[2];
        const dy = Math.abs(b.pos[1] - a.pos[1]);
        const minR = Math.max(a.half[0], a.half[2]) + Math.max(b.half[0], b.half[2]);
        const d = Math.hypot(dx, dz);
        if (d > 0.001 && d < minR && dy < a.half[1] + b.half[1]) {
          const nx = dx / d;
          const nz = dz / d;
          const overlap = (minR - d) * 0.5;
          a.pos[0] -= nx * overlap;
          a.pos[2] -= nz * overlap;
          b.pos[0] += nx * overlap;
          b.pos[2] += nz * overlap;
          const rvx = b.vel[0] - a.vel[0];
          const rvz = b.vel[2] - a.vel[2];
          const vn = rvx * nx + rvz * nz;
          if (vn < 0) {
            const e = Math.min(a.restitution, b.restitution);
            const jImp = (-(1 + e) * vn) / (1 / a.mass + 1 / b.mass);
            a.vel[0] -= (jImp / a.mass) * nx;
            a.vel[2] -= (jImp / a.mass) * nz;
            b.vel[0] += (jImp / b.mass) * nx;
            b.vel[2] += (jImp / b.mass) * nz;
          }
        }
      }
    }
  }

  getStats() {
    return {
      rapierReady: Boolean(this.rapierWorld),
      bodyCount: this.bodies.size,
    };
  }

  dispose() {
    this.bodies.clear();
    if (this.rapierWorld && typeof this.rapierWorld.free === 'function') {
      try { this.rapierWorld.free(); } catch {}
    }
    this.rapierWorld = null;
  }
}

// Vehicle driving kinematics (car, kart, bike, boat, hover) with terrain slope alignment & solid collision
export function stepVehicleDrive(v, dt, input, solids, sampleTerrainFn) {
  const hDt = Math.min(Math.max(dt, 0.001), 0.05);
  const throttle = clamp(input.throttle || 0, -1, 1);
  const steer = clamp(input.steer || 0, -1, 1);
  const boost = Boolean(input.boost);
  const maxSpd = v.maxSpeed * (boost ? 1.32 : 1.0);
  const accel = v.accel * (boost ? 1.4 : 1.0);

  if (Math.abs(throttle) > 0.01) {
    v.speed += throttle * accel * hDt;
  } else {
    const drag = v.kind === 'boat' ? 1.6 : v.kind === 'hover' ? 1.2 : 3.2;
    v.speed *= Math.exp(-drag * hDt);
    if (Math.abs(v.speed) < 0.05) v.speed = 0;
  }
  v.speed = clamp(v.speed, -maxSpd * 0.45, maxSpd);

  // Realistic speed-dependent turning (boats/hovers can pivot gently in place)
  const steerFactor =
    v.kind === 'hover' || v.kind === 'boat'
      ? Math.max(0.45, Math.min(1, Math.abs(v.speed) / 4))
      : Math.min(1, Math.abs(v.speed) / 2.2);
  const dirSign = v.speed >= -0.05 ? 1 : -1;
  v.yaw += -steer * v.turnSpeed * steerFactor * dirSign * hDt;
  v.yaw = Math.atan2(Math.sin(v.yaw), Math.cos(v.yaw));

  const fwdX = -Math.sin(v.yaw);
  const fwdZ = -Math.cos(v.yaw);
  const nx = clamp(v.x + fwdX * v.speed * hDt, -19000, 19000);
  const nz = clamp(v.z + fwdZ * v.speed * hDt, -19000, 19000);

  // Terrain/water rules by vehicle kind
  const tSample = sampleTerrainFn(nx, nz);
  let blocked = false;
  if (v.kind === 'boat' && tSample.height > WATER_LEVEL + 0.25) {
    blocked = true;
  } else if ((v.kind === 'car' || v.kind === 'kart' || v.kind === 'bike') && tSample.height < WATER_LEVEL - 0.15) {
    blocked = true;
  }

  // Static solid AABB collision check
  if (!blocked && Array.isArray(solids)) {
    const vRad = v.radius || 1.15;
    const baseY = v.y;
    for (const box of solids) {
      if (!box?.min || !box?.max) continue;
      if (box.min.y >= baseY + 2.1 || box.max.y <= baseY + 0.28) continue;
      const cx = clamp(nx, box.min.x, box.max.x);
      const cz = clamp(nz, box.min.z, box.max.z);
      const ddx = nx - cx;
      const ddz = nz - cz;
      if (ddx * ddx + ddz * ddz < vRad * vRad) {
        blocked = true;
        break;
      }
    }
  }

  if (blocked) {
    v.speed *= -0.3;
  } else {
    v.x = nx;
    v.z = nz;
  }

  // Target elevation + smooth terrain pitch/roll alignment
  const curSample = sampleTerrainFn(v.x, v.z);
  const targetY =
    v.kind === 'boat'
      ? WATER_LEVEL + 0.18
      : v.kind === 'hover'
        ? Math.max(WATER_LEVEL + 0.45, curSample.height + 0.65)
        : Math.max(WATER_LEVEL + 0.05, curSample.height);
  v.y += (targetY - v.y) * (1 - Math.exp(-14 * hDt));

  const sAhead = sampleTerrainFn(v.x + fwdX * 1.4, v.z + fwdZ * 1.4).height;
  const sBehind = sampleTerrainFn(v.x - fwdX * 1.4, v.z - fwdZ * 1.4).height;
  const targetPitch = v.kind === 'boat' ? 0 : clamp(Math.atan2(sAhead - sBehind, 2.8), -0.45, 0.45);
  v.pitch += (targetPitch - v.pitch) * (1 - Math.exp(-8 * hDt));

  v.wheelSpin = (v.wheelSpin || 0) + v.speed * hDt * 2.2;
  v.steerVisual = steer * 0.45;
  return { vx: fwdX * v.speed, vz: fwdZ * v.speed };
}
