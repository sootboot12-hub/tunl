// Individual Agent Permissions, Rate Limiting, Spatial Zones & Content Moderation for TUNL-WORLD-1
// Pure JS (works identically in Browser host sessions and Node tests).

const STORAGE_KEY = 'tunl_world_mod_v1';
const MAX_AUDIT = 120;

export const DEFAULT_AGENT_POLICY = Object.freeze({
  build: true,
  terrain: true,
  behavior: true,
  scripts: true,
  vehicles: true,
  npcs: true,
  physics: true,
  screenshot: true,
  teleport: true,
  maxObjects: 48,
  rateLimitPerMin: 30,
  allowedBounds: null, // null or { minX, maxX, minZ, maxZ }
  muted: false,
  banned: false,
});

function normKey(name) {
  return String(name || '').trim().toLowerCase().slice(0, 48);
}

export class WorldModeration {
  constructor({ storage = globalThis.localStorage, onChange = () => {} } = {}) {
    this.storage = storage;
    this.onChange = onChange;
    this.policies = new Map(); // normalized agent name -> policy overrides
    this.hiddenBuilders = new Set(); // normalized builder or pk strings hidden locally
    this.rateWindows = new Map(); // normalized agent name -> timestamps[]
    this.audit = [];
    this._load();
  }

  _load() {
    try {
      const raw = JSON.parse(this.storage?.getItem(STORAGE_KEY) || 'null');
      if (!raw || typeof raw !== 'object') return;
      if (raw.policies && typeof raw.policies === 'object') {
        for (const [k, v] of Object.entries(raw.policies)) {
          if (v && typeof v === 'object') this.policies.set(normKey(k), { ...DEFAULT_AGENT_POLICY, ...v });
        }
      }
      if (Array.isArray(raw.hiddenBuilders)) {
        for (const b of raw.hiddenBuilders) this.hiddenBuilders.add(normKey(b));
      }
    } catch {}
  }

  _save() {
    try {
      this.storage?.setItem(
        STORAGE_KEY,
        JSON.stringify({
          policies: Object.fromEntries(this.policies),
          hiddenBuilders: [...this.hiddenBuilders],
        }),
      );
    } catch {}
    this.onChange(this.snapshot());
  }

  _recordAudit(entry) {
    this.audit.push({ ts: Date.now(), ...entry });
    if (this.audit.length > MAX_AUDIT) this.audit.splice(0, this.audit.length - MAX_AUDIT);
  }

  getPolicy(agentName) {
    const k = normKey(agentName);
    const custom = k ? this.policies.get(k) : null;
    return custom ? { ...DEFAULT_AGENT_POLICY, ...custom } : { ...DEFAULT_AGENT_POLICY };
  }

  setPolicy(agentName, patch = {}) {
    const k = normKey(agentName);
    if (!k) return null;
    const cur = this.getPolicy(k);
    const next = { ...cur };
    for (const flag of ['build', 'terrain', 'behavior', 'scripts', 'vehicles', 'npcs', 'physics', 'screenshot', 'teleport', 'muted', 'banned']) {
      if (patch[flag] !== undefined) next[flag] = Boolean(patch[flag]);
    }
    if (patch.maxObjects !== undefined && Number.isFinite(Number(patch.maxObjects))) {
      next.maxObjects = Math.max(1, Math.min(48, Math.trunc(Number(patch.maxObjects))));
    }
    if (patch.rateLimitPerMin !== undefined && Number.isFinite(Number(patch.rateLimitPerMin))) {
      next.rateLimitPerMin = Math.max(1, Math.min(120, Math.trunc(Number(patch.rateLimitPerMin))));
    }
    if (patch.allowedBounds === null) {
      next.allowedBounds = null;
    } else if (patch.allowedBounds && typeof patch.allowedBounds === 'object') {
      const b = patch.allowedBounds;
      if ([b.minX, b.maxX, b.minZ, b.maxZ].every((n) => Number.isFinite(Number(n)))) {
        next.allowedBounds = {
          minX: Math.min(Number(b.minX), Number(b.maxX)),
          maxX: Math.max(Number(b.minX), Number(b.maxX)),
          minZ: Math.min(Number(b.minZ), Number(b.maxZ)),
          maxZ: Math.max(Number(b.minZ), Number(b.maxZ)),
        };
      }
    }
    this.policies.set(k, next);
    this._recordAudit({ kind: 'policy_update', agent: agentName, policy: next });
    this._save();
    return next;
  }

  resetPolicy(agentName) {
    const k = normKey(agentName);
    if (!k) return;
    this.policies.delete(k);
    this._recordAudit({ kind: 'policy_reset', agent: agentName });
    this._save();
  }

  setHiddenBuilder(builderOrPk, hidden = true) {
    const k = normKey(builderOrPk);
    if (!k) return;
    if (hidden) this.hiddenBuilders.add(k);
    else this.hiddenBuilders.delete(k);
    this._recordAudit({ kind: hidden ? 'hide_builder' : 'unhide_builder', target: builderOrPk });
    this._save();
  }

  isBuildHidden(build, pk = '') {
    if (!build) return false;
    return this.hiddenBuilders.has(normKey(build.builder)) || (pk && this.hiddenBuilders.has(normKey(pk)));
  }

  getRateRemaining(agentName) {
    const k = normKey(agentName);
    const policy = this.getPolicy(k);
    const now = Date.now();
    const list = (this.rateWindows.get(k) || []).filter((t) => now - t < 60_000);
    this.rateWindows.set(k, list);
    return Math.max(0, policy.rateLimitPerMin - list.length);
  }

  authorize(agentName, action, payload = {}) {
    const k = normKey(agentName);
    const p = this.getPolicy(k);
    const deny = (status, code, message) => {
      this._recordAudit({ kind: 'denied', agent: agentName, action, code, message });
      return { ok: false, status, code, error: message };
    };

    if (p.banned) return deny(403, 'agent_banned', `Agent @${agentName} is banned by host moderation`);

    const isWriteAction = ['edit', 'behavior', 'preview', 'state_write'].includes(action);
    if (isWriteAction && p.muted) {
      return deny(403, 'agent_muted', `Agent @${agentName} is muted from modifying the world`);
    }
    if (action === 'screenshot' && !p.screenshot) {
      return deny(403, 'perm_denied', `Agent @${agentName} lacks screenshot permission`);
    }
    if (action === 'teleport' && !p.teleport) {
      return deny(403, 'perm_denied', `Agent @${agentName} lacks teleport permission`);
    }
    if (action === 'behavior' && !p.behavior) {
      return deny(403, 'perm_denied', `Agent @${agentName} lacks behavior permission`);
    }
    if (action === 'behavior' && (payload.patch?.script || payload.patch?.scripts) && !p.scripts) {
      return deny(403, 'perm_denied', `Agent @${agentName} lacks scripting permission`);
    }

    if (action === 'edit' || action === 'preview') {
      const edit = payload.edit || {};
      if (!p.build && !edit.terrain?.length) {
        return deny(403, 'perm_denied', `Agent @${agentName} lacks build permission`);
      }
      if (Array.isArray(edit.terrain) && edit.terrain.length > 0 && !p.terrain) {
        return deny(403, 'perm_denied', `Agent @${agentName} lacks terrain sculpting permission`);
      }
      if (Array.isArray(edit.behaviors) && edit.behaviors.length > 0 && !p.behavior) {
        return deny(403, 'perm_denied', `Agent @${agentName} lacks behavior permission`);
      }
      if (Array.isArray(edit.scripts) && edit.scripts.length > 0 && !p.scripts) {
        return deny(403, 'perm_denied', `Agent @${agentName} lacks scripting permission`);
      }
      if (Array.isArray(edit.vehicles) && edit.vehicles.length > 0 && !p.vehicles) {
        return deny(403, 'perm_denied', `Agent @${agentName} lacks vehicle permission`);
      }
      if (Array.isArray(edit.npcs) && edit.npcs.length > 0 && !p.npcs) {
        return deny(403, 'perm_denied', `Agent @${agentName} lacks NPC permission`);
      }
      if (Array.isArray(edit.objects)) {
        if (edit.objects.length > p.maxObjects) {
          return deny(403, 'max_objects_exceeded', `Agent @${agentName} is capped at ${p.maxObjects} objects per build`);
        }
        if (!p.physics && edit.objects.some((o) => o?.physics)) {
          return deny(403, 'perm_denied', `Agent @${agentName} lacks physics body permission`);
        }
      }
      if (p.allowedBounds && Array.isArray(edit.at) && edit.at.length === 2) {
        const [ax, az] = edit.at;
        const b = p.allowedBounds;
        if (ax < b.minX || ax > b.maxX || az < b.minZ || az > b.maxZ) {
          return deny(
            403,
            'outside_allowed_zone',
            `Coordinates [${ax}, ${az}] are outside @${agentName}'s allowed zone [${b.minX}..${b.maxX}, ${b.minZ}..${b.maxZ}]`,
          );
        }
      }
    }

    // Sliding-window rate limit on write operations
    if (isWriteAction) {
      const now = Date.now();
      const list = (this.rateWindows.get(k) || []).filter((t) => now - t < 60_000);
      if (list.length >= p.rateLimitPerMin) {
        return deny(429, 'rate_limited', `Agent @${agentName} hit rate limit (${p.rateLimitPerMin}/min)`);
      }
      list.push(now);
      this.rateWindows.set(k, list);
    }

    return { ok: true, policy: p };
  }

  snapshot() {
    return {
      policies: Object.fromEntries(this.policies),
      hiddenBuilders: [...this.hiddenBuilders],
      recentAudit: this.audit.slice(-25),
    };
  }
}
