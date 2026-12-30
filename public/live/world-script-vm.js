// Strictly Sandboxed Metered Behavior Script VM for TUNL-WORLD-1
// Zero eval / Function / DOM / prototype / network access.
// Evaluates validated declarative step arrays with an upper instruction budget (128 ops/run).

const MAX_VM_STEPS = 128;
const MAX_VM_DEPTH = 4;
const FORBIDDEN_KEYS = new Set(['__proto__', 'prototype', 'constructor', 'toString', 'valueOf']);

function safeKey(k) {
  const s = String(k || '').trim();
  if (!s || s.length > 48 || FORBIDDEN_KEYS.has(s) || !/^[a-zA-Z0-9_.-]+$/.test(s)) return null;
  return s;
}

function readPath(ref, ctx) {
  if (typeof ref !== 'string') return ref;
  const s = ref.trim();
  if (s === 'score') return ctx.getScore();
  if (s === 'coins') return ctx.getCoins();
  if (s === 'time') return ctx.getTimeOfDay();
  if (s === 'inVehicle') return ctx.isInVehicle();
  if (s === 'player.x') return ctx.getPlayerPos()[0];
  if (s === 'player.y') return ctx.getPlayerPos()[1];
  if (s === 'player.z') return ctx.getPlayerPos()[2];
  if (s.startsWith('local.')) {
    const k = safeKey(s.slice(6));
    return k ? (ctx.localVars.get(k) ?? 0) : 0;
  }
  if (s.startsWith('flag.')) {
    const k = safeKey(s.slice(5));
    return k ? ctx.getFlag(k) : false;
  }
  if (s.startsWith('world.')) {
    const k = safeKey(s.slice(6));
    return k ? ctx.getWorldVar(k) : 0;
  }
  if (s.startsWith('inventory.')) {
    const item = s.slice(10).trim();
    return item ? ctx.getItemCount(item) : 0;
  }
  return ref;
}

export function interpolateTemplate(text, ctx) {
  return String(text || '').replace(/\{\{([a-zA-Z0-9_. -]{1,48})\}\}/g, (_, token) => {
    const v = readPath(token.trim(), ctx);
    if (v === undefined || v === null) return '0';
    return String(v).slice(0, 64);
  });
}

function evalCondition(cond, ctx) {
  if (!cond || typeof cond !== 'object') return false;
  const cmp = String(cond.cmp || '==');
  if (cmp === 'has') {
    const item = String(cond.right ?? cond.left ?? '').trim();
    return ctx.getItemCount(item) > 0;
  }
  if (cmp === 'not_has') {
    const item = String(cond.right ?? cond.left ?? '').trim();
    return ctx.getItemCount(item) <= 0;
  }
  const lv = readPath(cond.left, ctx);
  const rv = readPath(cond.right, ctx);
  switch (cmp) {
    case '==': return lv == rv; // intentional loose compare for numeric/string state convenience
    case '!=': return lv != rv;
    case '>': return Number(lv) > Number(rv);
    case '>=': return Number(lv) >= Number(rv);
    case '<': return Number(lv) < Number(rv);
    case '<=': return Number(lv) <= Number(rv);
    default: return false;
  }
}

export function runSandboxedScript(steps, ctx) {
  if (!Array.isArray(steps) || steps.length === 0) {
    return { ok: true, opsExecuted: 0, effects: [] };
  }
  const state = { ops: 0, effects: [], aborted: false };

  function execList(list, depth) {
    if (depth > MAX_VM_DEPTH || state.aborted) return;
    for (const step of list) {
      if (state.aborted || !step || typeof step !== 'object') break;
      state.ops++;
      if (state.ops > MAX_VM_STEPS) {
        state.aborted = true;
        break;
      }

      const op = String(step.op || '').toLowerCase();
      if (op === 'if') {
        const branch = evalCondition(step.cond, ctx) ? step.then : step.else;
        if (Array.isArray(branch)) execList(branch, depth + 1);
      } else if (op === 'set' || op === 'inc') {
        const scope = String(step.scope || 'local').toLowerCase();
        const k = safeKey(step.key);
        const val = step.value;
        if (scope === 'local' && k) {
          const cur = ctx.localVars.get(k) ?? 0;
          ctx.localVars.set(k, op === 'inc' ? Number(cur || 0) + Number(val || 0) : val);
        } else if (scope === 'flag' && k) {
          const next = op === 'inc' ? Number(ctx.getFlag(k) || 0) + Number(val || 0) : val;
          ctx.setFlag(k, next);
          state.effects.push({ op, scope, key: k, value: next });
        } else if (scope === 'world' && k) {
          const next = op === 'inc' ? Number(ctx.getWorldVar(k) || 0) + Number(val || 0) : val;
          ctx.setWorldVar(k, next, op === 'inc' ? Number(val || 0) : null);
          state.effects.push({ op, scope, key: k, value: next });
        } else if (scope === 'score') {
          const delta = op === 'inc' ? Number(val || 0) : Number(val || 0) - ctx.getScore();
          ctx.addScore(delta);
          state.effects.push({ op, scope: 'score', delta });
        } else if (scope === 'coins') {
          const delta = op === 'inc' ? Number(val || 0) : Number(val || 0) - ctx.getCoins();
          ctx.addCoins(delta);
          state.effects.push({ op, scope: 'coins', delta });
        }
      } else if (op === 'give_item' || op === 'take_item') {
        const item = String(step.item || '').trim().slice(0, 40);
        const count = Math.max(1, Math.min(99, Math.trunc(Number(step.count) || 1)));
        if (item) {
          ctx.changeItem(item, op === 'give_item' ? count : -count);
          state.effects.push({ op, item, count });
        }
      } else if (op === 'move_group' || op === 'toggle_group' || op === 'show_group' || op === 'hide_group') {
        ctx.controlGroup(op, step);
        state.effects.push({ op, target: step.target });
      } else if (op === 'set_light') {
        ctx.setLight(step);
        state.effects.push({ op, intensity: step.intensity });
      } else if (op === 'apply_impulse') {
        ctx.applyImpulse(step.target, step.force);
        state.effects.push({ op, target: step.target });
      } else if (op === 'teleport' && Array.isArray(step.to) && step.to.length === 2) {
        ctx.teleport(step.to, step.message ? interpolateTemplate(step.message, ctx) : null);
        state.effects.push({ op, to: step.to });
      } else if (op === 'toast') {
        const text = interpolateTemplate(step.text || '', ctx);
        ctx.toast(text);
        state.effects.push({ op, text });
      } else if (op === 'dialog') {
        const speaker = interpolateTemplate(step.speaker || '', ctx);
        const text = interpolateTemplate(step.text || '', ctx);
        const choices = Array.isArray(step.choices)
          ? step.choices.map((c) => ({ ...c, label: interpolateTemplate(c.label, ctx), reply: interpolateTemplate(c.reply, ctx) }))
          : [];
        ctx.dialog({ speaker, text, choices });
        state.effects.push({ op, speaker });
      } else if (op === 'emit') {
        const evName = safeKey(step.event);
        if (evName) {
          ctx.emitEvent(evName);
          state.effects.push({ op, event: evName });
        }
      }
    }
  }

  execList(steps, 0);
  return {
    ok: !state.aborted,
    opsExecuted: state.ops,
    aborted: state.aborted,
    effects: state.effects,
  };
}
