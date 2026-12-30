// Deterministic Procedural Terrain + Declarative Sculpting Stamps for TUNL-WORLD-1
// Pure JS (works identically in Browser and Node tests).
// Keeps a flat sanctuary meadow (y = 0) within 34m of [0, 0] so spawn and origin landmarks stay grounded.

export const WATER_LEVEL = -0.35;
export const SANCTUARY_FLAT_RADIUS = 34;
export const SANCTUARY_BLEND_RADIUS = 58;

export const BIOME_COLORS = Object.freeze({
  water: [0.07, 0.24, 0.36],
  sand: [0.76, 0.69, 0.51],
  meadow: [0.22, 0.44, 0.25],
  grass: [0.18, 0.39, 0.22],
  forest: [0.13, 0.30, 0.18],
  path: [0.52, 0.47, 0.39],
  stone: [0.40, 0.42, 0.46],
  snow: [0.86, 0.90, 0.95],
});

function hash2(ix, iz, seed = 1337) {
  let n = Math.imul(ix, 374761393) + Math.imul(iz, 668265263) + Math.imul(seed, 1442695041);
  n = (n ^ (n >>> 13)) >>> 0;
  n = Math.imul(n, 1274126177) >>> 0;
  return ((n ^ (n >>> 16)) >>> 0) / 4294967296;
}

function smoothstep(t) {
  const c = Math.max(0, Math.min(1, t));
  return c * c * (3 - 2 * c);
}

function valueNoise2D(x, z, seed = 1337) {
  const ix = Math.floor(x);
  const iz = Math.floor(z);
  const fx = smoothstep(x - ix);
  const fz = smoothstep(z - iz);
  const a = hash2(ix, iz, seed);
  const b = hash2(ix + 1, iz, seed);
  const c = hash2(ix, iz + 1, seed);
  const d = hash2(ix + 1, iz + 1, seed);
  const ab = a + (b - a) * fx;
  const cd = c + (d - c) * fx;
  return ab + (cd - ab) * fz;
}

function fbm(x, z, octaves = 4, seed = 1337) {
  let sum = 0;
  let amp = 0.5;
  let freq = 1;
  let norm = 0;
  for (let i = 0; i < octaves; i++) {
    sum += valueNoise2D(x * freq, z * freq, seed + i * 97) * amp;
    norm += amp;
    amp *= 0.5;
    freq *= 2.02;
  }
  return norm > 0 ? sum / norm : 0;
}

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function lerp(a, b, t) {
  return a + (b - a) * t;
}

function lerpRgb(c1, c2, t) {
  const k = clamp(t, 0, 1);
  return [lerp(c1[0], c2[0], k), lerp(c1[1], c2[1], k), lerp(c1[2], c2[2], k)];
}

export function extractTerrainStamps(buildsIterable) {
  const stamps = [];
  if (!buildsIterable) return stamps;
  for (const build of buildsIterable) {
    if (!build || build.removed || !Array.isArray(build.terrain) || build.terrain.length === 0) continue;
    const [ax, az] = Array.isArray(build.at) ? build.at : [0, 0];
    for (const s of build.terrain) {
      if (!s || typeof s !== 'object') continue;
      const [dx, dz] = Array.isArray(s.pos) ? s.pos : [0, 0];
      stamps.push({
        op: s.op,
        wx: ax + (Number(dx) || 0),
        wz: az + (Number(dz) || 0),
        radius: clamp(Number(s.radius) || 6, 1, 24),
        height: Number.isFinite(Number(s.height)) ? clamp(Number(s.height), -6, 24) : 0,
        strength: clamp(Number(s.strength) || 0.85, 0.1, 1),
        biome: typeof s.biome === 'string' ? s.biome.toLowerCase() : null,
      });
    }
  }
  return stamps;
}

export function baseTerrainSample(x, z) {
  const distOrigin = Math.hypot(x, z);
  const sanctuaryMask = distOrigin <= SANCTUARY_FLAT_RADIUS
    ? 0
    : distOrigin >= SANCTUARY_BLEND_RADIUS
      ? 1
      : smoothstep((distOrigin - SANCTUARY_FLAT_RADIUS) / (SANCTUARY_BLEND_RADIUS - SANCTUARY_FLAT_RADIUS));

  // Macro continental height + gentle rolling hills + alpine ridges
  const macro = fbm(x * 0.0045 + 11.3, z * 0.0045 - 7.1, 4, 101);
  const hills = fbm(x * 0.017 - 3.2, z * 0.017 + 5.4, 3, 211);
  const ridgeRaw = 1 - Math.abs(fbm(x * 0.0075 + 29.1, z * 0.0075 + 13.7, 3, 307) * 2 - 1);
  const mountain = Math.pow(Math.max(0, ridgeRaw - 0.52) / 0.48, 2.2) * 22;

  // Winding river valley carving through mid-elevations
  const riverNoise = Math.abs(fbm(x * 0.0062 - 17.4, z * 0.0062 + 21.8, 3, 419) * 2 - 1);
  const riverCut = riverNoise < 0.075 ? (1 - smoothstep(riverNoise / 0.075)) * 2.4 : 0;

  let rawH = (macro - 0.42) * 10.5 + (hills - 0.5) * 3.2 + mountain - riverCut;
  let height = rawH * sanctuaryMask;

  // Clamp extreme peaks/valleys
  height = clamp(height, -4.5, 24);
  if (sanctuaryMask === 0) height = 0;

  const moisture = fbm(x * 0.011 + 5.1, z * 0.011 - 9.2, 2, 523);
  let biome = 'meadow';
  let color = BIOME_COLORS.meadow;

  if (height < WATER_LEVEL - 0.05) {
    biome = 'water';
    color = BIOME_COLORS.water;
  } else if (height < 0.35 && sanctuaryMask > 0.25) {
    biome = 'sand';
    const t = clamp((height - WATER_LEVEL) / 0.7, 0, 1);
    color = lerpRgb(BIOME_COLORS.sand, BIOME_COLORS.meadow, smoothstep(t) * 0.55);
  } else if (height > 12.5) {
    biome = 'snow';
    const t = clamp((height - 12.5) / 4.5, 0, 1);
    color = lerpRgb(BIOME_COLORS.stone, BIOME_COLORS.snow, smoothstep(t));
  } else if (height > 7.2) {
    biome = 'stone';
    const t = clamp((height - 7.2) / 5.3, 0, 1);
    color = lerpRgb(BIOME_COLORS.forest, BIOME_COLORS.stone, smoothstep(t));
  } else if (moisture > 0.54 && sanctuaryMask > 0.3) {
    biome = 'forest';
    color = lerpRgb(BIOME_COLORS.grass, BIOME_COLORS.forest, clamp((moisture - 0.54) * 3, 0, 1));
  } else {
    biome = sanctuaryMask < 0.15 ? 'meadow' : 'grass';
    const detail = valueNoise2D(x * 0.08, z * 0.08, 613);
    color = lerpRgb(BIOME_COLORS.grass, BIOME_COLORS.meadow, 0.35 + detail * 0.45);
  }

  return { height, biome, color, water: height < WATER_LEVEL };
}

export function sampleTerrain(x, z, stamps = null) {
  const sample = baseTerrainSample(x, z);
  let { height, biome, color } = sample;

  if (Array.isArray(stamps) && stamps.length > 0) {
    for (const s of stamps) {
      const dx = x - s.wx;
      const dz = z - s.wz;
      const d2 = dx * dx + dz * dz;
      const r = s.radius;
      if (d2 >= r * r) continue;
      const d = Math.sqrt(d2);
      const falloff = 0.5 * (1 + Math.cos((Math.PI * d) / r));
      const w = clamp(falloff * s.strength, 0, 1);

      if (s.op === 'flatten') {
        height = lerp(height, s.height, w);
      } else if (s.op === 'raise') {
        height = clamp(height + s.height * w, -6, 24);
      } else if (s.op === 'lower') {
        height = clamp(height - Math.abs(s.height) * w, -6, 24);
      } else if (s.op === 'smooth') {
        height = lerp(height, s.height, w * 0.65);
      }

      if (s.biome && BIOME_COLORS[s.biome]) {
        color = lerpRgb(color, BIOME_COLORS[s.biome], w);
        if (w > 0.45) biome = s.biome;
      }
    }
  }

  height = Math.round(height * 1000) / 1000;
  return {
    height,
    biome,
    color,
    water: height < WATER_LEVEL,
  };
}

export function terrainWalkHeight(x, z, stamps = null) {
  const s = sampleTerrain(x, z, stamps);
  // Keep shallow wading walkable down to water surface level
  return Math.max(WATER_LEVEL + 0.05, s.height);
}

// Deterministic wild flora scatter (trees & mossy boulders) for a chunk, strictly outside sanctuary & builds.
export function generateChunkFlora(cx, cz, chunkSize, stamps = null, buildAnchors = []) {
  const items = [];
  const x0 = cx * chunkSize;
  const z0 = cz * chunkSize;
  const step = 11;

  for (let gx = Math.floor(x0 / step); gx < Math.floor((x0 + chunkSize) / step); gx++) {
    for (let gz = Math.floor(z0 / step); gz < Math.floor((z0 + chunkSize) / step); gz++) {
      const r1 = hash2(gx, gz, 901);
      if (r1 < 0.72) continue;
      const wx = gx * step + (hash2(gx, gz, 907) - 0.5) * 8.5;
      const wz = gz * step + (hash2(gx, gz, 919) - 0.5) * 8.5;
      if (Math.hypot(wx, wz) < 42) continue;

      let nearBuild = false;
      for (const a of buildAnchors) {
        if (Math.hypot(wx - a[0], wz - a[1]) < 14) { nearBuild = true; break; }
      }
      if (nearBuild) continue;

      const t = sampleTerrain(wx, wz, stamps);
      if (t.water || t.biome === 'sand' || t.biome === 'path' || t.height > 13.5) continue;

      const r2 = hash2(gx, gz, 937);
      if (t.biome === 'stone' || r2 > 0.78) {
        items.push({
          kind: 'rock',
          x: wx,
          y: t.height,
          z: wz,
          scale: 0.6 + hash2(gx, gz, 941) * 1.1,
          rotY: hash2(gx, gz, 953) * Math.PI * 2,
        });
      } else if (t.biome === 'forest' || t.biome === 'grass' || (t.biome === 'meadow' && r1 > 0.86)) {
        items.push({
          kind: 'pine',
          x: wx,
          y: t.height,
          z: wz,
          scale: 0.85 + hash2(gx, gz, 967) * 0.95,
          rotY: hash2(gx, gz, 971) * Math.PI * 2,
        });
      }
    }
  }
  return items;
}
