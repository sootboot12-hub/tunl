// Off-main-thread Web Worker for Sculta Rust/WASM 3D CAD compilation
// Keeps WebGL rendering and UI locked at 60 FPS during complex boolean/bevel mesh builds.

let enginePromise = null;
const glbCache = new Map();

async function getEngine() {
  if (!enginePromise) {
    enginePromise = (async () => {
      const mod = await import('../vendor/sculta-edge.mjs');
      const res = await fetch('../vendor/sculta.wasm');
      if (!res.ok) throw new Error(`Failed to fetch Sculta WASM (${res.status})`);
      const wasmBytes = await res.arrayBuffer();
      return mod.loadSculta(wasmBytes);
    })().catch((err) => {
      enginePromise = null;
      throw err;
    });
  }
  const engine = await enginePromise;
  if (engine._trapped) {
    enginePromise = null;
    return getEngine();
  }
  return engine;
}

self.addEventListener('message', async (ev) => {
  const { id, code, opts } = ev.data || {};
  if (!id) return;
  try {
    const src = String(code || '').trim();
    if (!src) throw new Error('Empty Sculta-Pipe script');
    if (src.length > 80_000) throw new Error('Sculta-Pipe script exceeds 80 KB limit');
    const part = opts?.part ? String(opts.part) : '';
    const unit = opts?.unit ? String(opts.unit) : undefined;
    const cacheKey = `${unit || 'm'}::${part}::${src}`;

    let bytes = glbCache.get(cacheKey);
    if (!bytes) {
      const engine = await getEngine();
      const session = engine.createSession();
      try {
        session.eval(src, { strict: false, ...(unit ? { unit } : {}) });
        bytes = part ? session.exportBytes('glb', { part }) : session.exportSceneBytes('glb');
        glbCache.set(cacheKey, bytes);
        if (glbCache.size > 32) {
          glbCache.delete(glbCache.keys().next().value);
        }
      } finally {
        session.free();
      }
    }
    const copy = bytes.slice();
    self.postMessage({ id, glbBuffer: copy.buffer }, [copy.buffer]);
  } catch (err) {
    self.postMessage({ id, error: String(err?.message || err) });
  }
});
