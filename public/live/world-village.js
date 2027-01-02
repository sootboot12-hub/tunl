// tunl.ac — Photorealistic Nano Banana Textured Storybook Intent Village & Villager Rig
// Builds a photorealistic European alpine village (sky dome, cobblestone square & paths,
// stucco cottages with terracotta tile roofs, oak arches & fences, pine canopy & fountain)
// using Nano Banana seamless PBR textures batched into ~11 InstancedMesh draw calls for 60 FPS.

const LIMIT = (n, lo, hi) => Math.max(lo, Math.min(hi, n));

const VILLAGE_TEX_BASE = new URL('../assets/village/', import.meta.url).href;
const VILLAGE_TEX_VER = 'v=1';

export function loadVillageTextures(THREE, renderer = null) {
  if (!THREE?.TextureLoader) return null;
  const loader = new THREE.TextureLoader();
  const maxAniso = Math.min(4, renderer?.capabilities?.getMaxAnisotropy?.() || 1);
  const all = [];

  const loadTile = (file, repX = 1, repY = 1) => {
    const tex = loader.load(`${VILLAGE_TEX_BASE}${file}?${VILLAGE_TEX_VER}`);
    if (THREE.RepeatWrapping !== undefined) {
      tex.wrapS = THREE.RepeatWrapping;
      tex.wrapT = THREE.RepeatWrapping;
    }
    if (tex.repeat?.set) tex.repeat.set(repX, repY);
    if (THREE.SRGBColorSpace && 'colorSpace' in tex) tex.colorSpace = THREE.SRGBColorSpace;
    tex.anisotropy = maxAniso;
    all.push(tex);
    return tex;
  };

  const sky = loader.load(`${VILLAGE_TEX_BASE}sky-equirect.jpg?${VILLAGE_TEX_VER}`);
  if (THREE.EquirectangularReflectionMapping !== undefined) {
    sky.mapping = THREE.EquirectangularReflectionMapping;
  }
  if (THREE.SRGBColorSpace && 'colorSpace' in sky) sky.colorSpace = THREE.SRGBColorSpace;
  all.push(sky);

  return {
    sky,
    grass: loadTile('grass-meadow.jpg', 42, 42),
    plazaCobble: loadTile('cobblestone.jpg', 4.5, 4.5),
    pathCobble: loadTile('cobblestone.jpg', 1.35, 1.35),
    stucco: loadTile('stucco-wall.jpg', 1.4, 1.2),
    roof: loadTile('terracotta-roof.jpg', 2.4, 2.2),
    wood: loadTile('aged-wood.jpg', 1.2, 1.8),
    foliage: loadTile('pine-foliage.jpg', 2.4, 2.4),
    dispose: () => {
      for (const t of all) {
        try { t.dispose?.(); } catch {}
      }
    },
  };
}

// Lightweight 8-mesh stylized villager character rig with satin PBR finish & grounded feel
export function createVillagerRig(THREE, colorHex, assets = new Map()) {
  const asset = (key, create) => {
    if (!assets.has(key)) assets.set(key, create());
    return assets.get(key);
  };
  const mat = (key, opts) => asset(`vmat:${key}`, () => {
    if (THREE.MeshStandardMaterial) {
      return new THREE.MeshStandardMaterial({ roughness: 0.42, metalness: 0.14, ...opts });
    }
    if (THREE.MeshLambertMaterial) return new THREE.MeshLambertMaterial(opts);
    return new THREE.MeshStandardMaterial(opts);
  });

  const group = new THREE.Group();
  group.name = 'villager-rig';

  const bodyMat = mat(`body:${colorHex}`, { color: colorHex, roughness: 0.48, metalness: 0.08 });
  const skinMat = mat('skin', { color: '#f8f5f0', roughness: 0.36, metalness: 0.06 });
  const visorMat = mat('visor', { color: '#0b1322', roughness: 0.12, metalness: 0.78 });
  const bootMat = mat('boot', { color: '#262b36', roughness: 0.55, metalness: 0.12 });
  const glowMat = mat(`glow:${colorHex}`, { color: colorHex, emissive: colorHex, emissiveIntensity: 0.85, roughness: 0.25 });

  const bodyGeo = asset('vgeo:body', () => (THREE.CapsuleGeometry
    ? new THREE.CapsuleGeometry(0.28, 0.42, 4, 8)
    : new THREE.BoxGeometry(0.52, 0.82, 0.36)));
  const headGeo = asset('vgeo:head', () => new THREE.BoxGeometry(0.46, 0.42, 0.44));
  const visorGeo = asset('vgeo:visor', () => new THREE.BoxGeometry(0.38, 0.16, 0.08));
  const limbGeo = asset('vgeo:limb', () => new THREE.BoxGeometry(0.14, 0.44, 0.15));
  const crestGeo = asset('vgeo:crest', () => new THREE.BoxGeometry(0.32, 0.09, 0.32));

  const torso = new THREE.Group();
  torso.position.y = 0.76;
  group.add(torso);

  const tunic = new THREE.Mesh(bodyGeo, bodyMat);
  tunic.position.y = 0.18;
  torso.add(tunic);

  const head = new THREE.Group();
  head.position.y = 0.72;
  torso.add(head);

  const headMesh = new THREE.Mesh(headGeo, skinMat);
  head.add(headMesh);

  const visor = new THREE.Mesh(visorGeo, visorMat);
  visor.position.set(0, 0.02, -0.205);
  head.add(visor);

  const hat = new THREE.Mesh(crestGeo, glowMat);
  hat.position.set(0, 0.24, 0);
  head.add(hat);

  const armL = new THREE.Mesh(limbGeo, skinMat);
  armL.position.set(-0.35, 0.22, 0);
  torso.add(armL);

  const armR = new THREE.Mesh(limbGeo, skinMat);
  armR.position.set(0.35, 0.22, 0);
  torso.add(armR);

  const legL = new THREE.Mesh(limbGeo, bootMat);
  legL.position.set(-0.14, 0.24, 0);
  group.add(legL);

  const legR = new THREE.Mesh(limbGeo, bootMat);
  legR.position.set(0.14, 0.24, 0);
  group.add(legR);

  let phase = 0;
  let stride = 0;
  function pose(dt, speed, pitch = 0) {
    stride += (Math.min(speed / 3.2, 1) - stride) * (1 - Math.exp(-12 * dt));
    phase += Math.min(speed, 6) * dt * 2.8;
    const swing = Math.sin(phase) * stride;
    head.rotation.x = LIMIT(pitch, -0.45, 0.45);
    torso.position.y = 0.76 + Math.abs(swing) * 0.045;
    torso.rotation.y = swing * 0.08;
    armL.rotation.x = -swing * 0.65;
    armR.rotation.x = swing * 0.65;
    legL.rotation.x = swing * 0.65;
    legR.rotation.x = -swing * 0.65;
  }

  return { group, head, pose };
}

// Helper to emit a single InstancedMesh from an array of { pos, rotY, scale, color } transforms
function addInstanced(THREE, parent, geo, mat, items, { castShadow = false, receiveShadow = false } = {}) {
  if (!items.length || !THREE.InstancedMesh || !THREE.Object3D) {
    // Graceful fallback for minimal mock environments without InstancedMesh
    for (const it of items) {
      const m = new THREE.Mesh(geo, mat);
      m.position.set(it.pos[0], it.pos[1], it.pos[2]);
      if (it.rotY) m.rotation.y = it.rotY;
      if (it.rotX) m.rotation.x = it.rotX;
      if (it.scale) m.scale.set(it.scale[0], it.scale[1], it.scale[2]);
      parent.add(m);
    }
    return null;
  }
  const inst = new THREE.InstancedMesh(geo, mat, items.length);
  inst.castShadow = castShadow;
  inst.receiveShadow = receiveShadow;
  const dummy = new THREE.Object3D();
  const colorObj = THREE.Color ? new THREE.Color() : null;
  let hasPerInstanceColor = false;
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    dummy.position.set(it.pos[0], it.pos[1], it.pos[2]);
    dummy.rotation.set(it.rotX || 0, it.rotY || 0, it.rotZ || 0);
    const sc = it.scale || [1, 1, 1];
    dummy.scale.set(sc[0], sc[1], sc[2]);
    dummy.updateMatrix();
    inst.setMatrixAt(i, dummy.matrix);
    if (it.color && colorObj && typeof inst.setColorAt === 'function') {
      colorObj.set(it.color);
      inst.setColorAt(i, colorObj);
      hasPerInstanceColor = true;
    }
  }
  inst.instanceMatrix.needsUpdate = true;
  if (hasPerInstanceColor && inst.instanceColor) inst.instanceColor.needsUpdate = true;
  parent.add(inst);
  return inst;
}

// Photorealistic Nano Banana Textured Intent Village (all inside flat y=0 Sanctuary Meadow)
export function buildStoryVillage(THREE, { getGeo, getGroundY = () => 0, isMobile = false, textures = null } = {}) {
  const root = new THREE.Group();
  root.name = 'intent-story-village';

  const disposables = [];
  const makeMat = (opts, { pbr = true } = {}) => {
    const useStandard = pbr && THREE.MeshStandardMaterial && (!isMobile || opts.metalness > 0.1 || opts.bumpMap);
    const m = useStandard
      ? new THREE.MeshStandardMaterial({ roughness: 0.86, metalness: 0.04, ...opts })
      : (THREE.MeshLambertMaterial
          ? new THREE.MeshLambertMaterial({ color: opts.color, map: opts.map, emissive: opts.emissive, emissiveIntensity: opts.emissiveIntensity })
          : new THREE.MeshStandardMaterial({ roughness: 0.85, metalness: 0.04, ...opts }));
    disposables.push(m);
    return m;
  };

  const plasterMat = makeMat({
    color: textures?.stucco ? '#fffdf8' : '#f5efe6',
    map: textures?.stucco || null,
    bumpMap: !isMobile && textures?.stucco ? textures.stucco : null,
    bumpScale: 0.04,
    roughness: 0.9,
  });
  const roofMat = makeMat({
    color: '#ffffff',
    map: textures?.roof || null,
    bumpMap: !isMobile && textures?.roof ? textures.roof : null,
    bumpScale: 0.07,
    roughness: 0.78,
  });
  const woodMat = makeMat({
    color: textures?.wood ? '#f3e7d8' : '#7c4f2b',
    map: textures?.wood || null,
    bumpMap: !isMobile && textures?.wood ? textures.wood : null,
    bumpScale: 0.05,
    roughness: 0.86,
  });
  const plazaStoneMat = makeMat({
    color: textures?.plazaCobble ? '#faf5ed' : '#c4b8a5',
    map: textures?.plazaCobble || null,
    bumpMap: !isMobile && textures?.plazaCobble ? textures.plazaCobble : null,
    bumpScale: 0.08,
    roughness: 0.88,
  });
  const pathStoneMat = makeMat({
    color: textures?.pathCobble ? '#f7f1e6' : '#c4b8a5',
    map: textures?.pathCobble || null,
    bumpMap: !isMobile && textures?.pathCobble ? textures.pathCobble : null,
    bumpScale: 0.07,
    roughness: 0.88,
  });
  const warmGlowMat = makeMat({ color: '#fff3c4', emissive: '#f59e0b', emissiveIntensity: 0.95, roughness: 0.2 }, { pbr: false });
  const portalGlowMat = makeMat({ color: '#7dd3fc', emissive: '#38bdf8', emissiveIntensity: 0.95, roughness: 0.14, metalness: 0.35 });
  const waterMat = makeMat({ color: '#2b8db3', roughness: 0.08, metalness: 0.28, opacity: 0.9, transparent: true });
  const leafMat = makeMat({
    color: textures?.foliage ? '#eef7ee' : '#2d7a47',
    map: textures?.foliage || null,
    roughness: 0.92,
  });
  const flowerMat = makeMat({ color: '#ffffff', roughness: 0.7 }, { pbr: false });

  const boxGeo = getGeo('box');
  const cylGeo = getGeo('cylinder');
  const coneGeo = getGeo('cone');
  const sphereGeo = getGeo('sphere');
  const roofGeo = THREE.ConeGeometry ? new THREE.ConeGeometry(0.74, 1, 4) : coneGeo;
  const cobbleGeo = THREE.CylinderGeometry ? new THREE.CylinderGeometry(0.5, 0.53, 1, 8) : cylGeo;
  if (roofGeo !== coneGeo) disposables.push(roofGeo);
  if (cobbleGeo !== cylGeo) disposables.push(cobbleGeo);

  // 1) Central Photorealistic Cobblestone Town Square + Stepping-Stone Story Paths
  const plazaSlabs = [
    { pos: [0, 0.02, -2.2], scale: [10.8, 0.06, 10.8], rotY: Math.PI / 8, color: '#f3ede3' },
    { pos: [0, 0.04, -2.2], scale: [7.6, 0.05, 7.6], rotY: 0, color: '#ffffff' },
  ];
  addInstanced(THREE, root, cobbleGeo, plazaStoneMat, plazaSlabs, { receiveShadow: true });

  const stones = [];

  // Stepping-stone story paths linking Spawn [0, 7] -> Square -> Makers -> Portal Grove -> Outer Village
  const addPath = (ax, az, bx, bz, step = 1.55, width = 1.45, color = '#ffffff') => {
    const dist = Math.hypot(bx - ax, bz - az);
    const n = Math.max(2, Math.round(dist / step));
    const ang = Math.atan2(bx - ax, bz - az);
    for (let i = 0; i <= n; i++) {
      const t = i / n;
      const px = ax + (bx - ax) * t;
      const pz = az + (bz - az) * t;
      const gy = getGroundY(px, pz);
      stones.push({
        pos: [px, gy + 0.025, pz],
        rotY: ang + ((i % 2 === 0 ? 1 : -1) * 0.08),
        scale: [width, 0.05, 0.92],
        color,
      });
    }
  };

  // Main story loop connecting every district smoothly
  addPath(0, 6.2, 0, -14.5, 1.45, 1.65, '#ffffff');          // Spine: Spawn -> Square -> Portal Grove
  addPath(-9.5, -2.2, 9.5, -2.2, 1.5, 1.45, '#f7f2e8');      // Cross-street: Makers West <-> East
  addPath(-7.5, -8.8, 7.5, -8.8, 1.55, 1.35, '#ece8f2');     // Portal Grove arc
  addPath(-11.5, -8.2, -18.5, -13.0, 1.8, 1.2, '#efeae0');   // West trail to Maps
  addPath(11.5, -8.2, 18.5, -13.0, 1.8, 1.2, '#efeae0');     // East trail to Intent://
  addPath(0, -14.5, 0, -23.5, 1.8, 1.25, '#efeae0');         // North trail to Calendar
  addPath(-10.5, -2.2, -20.5, -3.0, 1.85, 1.15, '#efeae0');  // West road to Chat
  addPath(10.5, -2.2, 20.5, -3.0, 1.85, 1.15, '#efeae0');    // East road to Phone

  addInstanced(THREE, root, cobbleGeo, pathStoneMat, stones, { receiveShadow: !isMobile });

  // 2) Photorealistic European Cottages with natural terracotta / slate roof tones
  const cottages = [
    { x: -11.6, z: 3.4, rotY: 0.48, w: 4.2, h: 2.7, d: 3.4, roof: '#ffffff' },  // Classic Tuscan Terracotta
    { x: 11.6, z: 3.4, rotY: -0.48, w: 4.2, h: 2.7, d: 3.4, roof: '#e8d4c8' },  // Warm Limestone Clay
    { x: -13.8, z: -4.8, rotY: 1.25, w: 3.8, h: 2.5, d: 3.2, roof: '#d6dfd4' }, // Weathered Sage Clay
    { x: 13.8, z: -4.8, rotY: -1.25, w: 3.8, h: 2.5, d: 3.2, roof: '#cfd8e3' }, // Alpine Slate Tile
    { x: -10.8, z: -15.4, rotY: 0.35, w: 4.0, h: 2.6, d: 3.2, roof: '#f7dec8' },
    { x: 10.8, z: -15.4, rotY: -0.35, w: 4.0, h: 2.6, d: 3.2, roof: '#f0cbb8' },
  ];

  const walls = [];
  const roofs = [];
  const windows = [];
  const woods = [];
  const portalGlows = [];

  for (const c of cottages) {
    const gy = getGroundY(c.x, c.z);
    walls.push({ pos: [c.x, gy + c.h / 2, c.z], rotY: c.rotY, scale: [c.w, c.h, c.d] });
    // Pitched 4-sided storybook roof (4-sided cone rotated 45 deg)
    roofs.push({
      pos: [c.x, gy + c.h + 1.05, c.z],
      rotY: c.rotY + Math.PI / 4,
      scale: [c.w * 1.16, 2.2, c.d * 1.16],
      color: c.roof,
    });
    // Door + warm glowing windows on front face
    const sin = Math.sin(c.rotY);
    const cos = Math.cos(c.rotY);
    const frontX = c.x + sin * (c.d * 0.5 + 0.04);
    const frontZ = c.z + cos * (c.d * 0.5 + 0.04);
    woods.push({ pos: [frontX, gy + 0.78, frontZ], rotY: c.rotY, scale: [0.9, 1.56, 0.12] });
    for (const side of [-1, 1]) {
      const wx = frontX + cos * (side * 1.18);
      const wz = frontZ - sin * (side * 1.18);
      windows.push({ pos: [wx, gy + 1.48, wz], rotY: c.rotY, scale: [0.68, 0.68, 0.1] });
    }
    // Cute chimney
    const chX = c.x + cos * (c.w * 0.26);
    const chZ = c.z - sin * (c.w * 0.26);
    walls.push({ pos: [chX, gy + c.h + 1.25, chZ], rotY: c.rotY, scale: [0.55, 1.6, 0.55] });
  }

  // 3) Welcome Archway right ahead of player spawn [0, 4.3] + Portal Grove Waygate at [0, -11.4]
  // Welcome wooden storybook arch
  woods.push({ pos: [-2.1, 1.7, 4.3], scale: [0.34, 3.4, 0.34] });
  woods.push({ pos: [2.1, 1.7, 4.3], scale: [0.34, 3.4, 0.34] });
  woods.push({ pos: [0, 3.45, 4.3], scale: [5.1, 0.42, 0.45] });
  windows.push({ pos: [-2.1, 3.05, 4.3], scale: [0.32, 0.32, 0.32] });
  windows.push({ pos: [2.1, 3.05, 4.3], scale: [0.32, 0.32, 0.32] });

  // Portal Grove Waygate arch framing Tier 2 Inbound PWA intents
  walls.push({ pos: [-2.3, 1.9, -11.4], scale: [0.52, 3.8, 0.52] });
  walls.push({ pos: [2.3, 1.9, -11.4], scale: [0.52, 3.8, 0.52] });
  walls.push({ pos: [0, 3.9, -11.4], scale: [5.5, 0.55, 0.6] });
  portalGlows.push({ pos: [0, 3.9, -11.4], scale: [4.2, 0.16, 0.66] });
  portalGlows.push({ pos: [-2.3, 2.0, -11.4], scale: [0.16, 3.1, 0.58] });
  portalGlows.push({ pos: [2.3, 2.0, -11.4], scale: [0.16, 3.1, 0.58] });

  // 4) Central Story Fountain at [0, -2.2] with reflective water basin
  const fountainRings = [
    { pos: [0, 0.32, -2.2], scale: [2.3, 0.58, 2.3], color: '#f5efe6' },
    { pos: [0, 0.95, -2.2], scale: [0.62, 1.25, 0.62], color: '#ffffff' },
  ];
  addInstanced(THREE, root, cylGeo, pathStoneMat, fountainRings, { castShadow: !isMobile, receiveShadow: !isMobile });
  const fountainWater = new THREE.Mesh(cylGeo, waterMat);
  fountainWater.scale.set(1.88, 0.14, 1.88);
  fountainWater.position.set(0, 0.58, -2.2);
  root.add(fountainWater);

  // Spinning fountain crystal (returned so engine can animate it cheaply!)
  const fountainCrystal = new THREE.Mesh(
    getGeo('octahedron'),
    portalGlowMat,
  );
  fountainCrystal.scale.set(0.45, 0.62, 0.45);
  fountainCrystal.position.set(0, 2.15, -2.2);
  root.add(fountainCrystal);

  // 5) Cozy Wooden Village Fences & Glowing Warm Story Lanterns along paths
  const lanternCoords = [
    [-3.4, 3.2], [3.4, 3.2],
    [-6.6, -2.2], [6.6, -2.2],
    [-5.2, -7.2], [5.2, -7.2],
    [-4.2, -12.6], [4.2, -12.6],
    [-14.8, -10.5], [14.8, -10.5],
  ];
  for (const [lx, lz] of lanternCoords) {
    const gy = getGroundY(lx, lz);
    woods.push({ pos: [lx, gy + 1.15, lz], scale: [0.14, 2.3, 0.14] });
    windows.push({ pos: [lx, gy + 2.35, lz], scale: [0.34, 0.38, 0.34] });
  }

  // Perimeter wooden fence posts framing the cozy village edge
  for (let i = 0; i < 24; i++) {
    const ang = (i / 24) * Math.PI * 2;
    const fx = Math.cos(ang) * 26.5;
    const fz = Math.sin(ang) * 26.5 - 2.0;
    const gy = getGroundY(fx, fz);
    woods.push({ pos: [fx, gy + 0.52, fz], scale: [0.18, 1.05, 0.18] });
  }

  // 6) Stylized Village Trees & Colorful Flower Tufts around the cottages (Instanced!)
  const treeSpots = [
    [-7.8, 5.2], [7.8, 5.2], [-15.2, 1.5], [15.2, 1.5],
    [-16.2, -8.5], [16.2, -8.5], [-6.8, -18.5], [6.8, -18.5],
    [-15.5, -18.0], [15.5, -18.0], [-12.0, 9.8], [12.0, 9.8],
  ];
  const treeCanopies = [];
  for (let i = 0; i < treeSpots.length; i++) {
    const [tx, tz] = treeSpots[i];
    const gy = getGroundY(tx, tz);
    const sc = 0.88 + (i % 3) * 0.18;
    woods.push({ pos: [tx, gy + 0.75 * sc, tz], scale: [0.34 * sc, 1.5 * sc, 0.34 * sc] });
    treeCanopies.push({ pos: [tx, gy + 2.25 * sc, tz], scale: [2.2 * sc, 2.3 * sc, 2.2 * sc] });
    treeCanopies.push({ pos: [tx, gy + 3.45 * sc, tz], scale: [1.5 * sc, 1.8 * sc, 1.5 * sc] });
  }

  const flowers = [];
  const flowerColors = ['#fbbf24', '#f472b6', '#38bdf8', '#fb7185', '#a78bfa', '#fef08a'];
  for (let i = 0; i < 36; i++) {
    const ang = (i * 2.399963) % (Math.PI * 2);
    const rad = 5.8 + (i % 7) * 2.6;
    const fx = Math.cos(ang) * rad;
    const fz = Math.sin(ang) * rad - 3.0;
    if (Math.hypot(fx, fz - 7) < 3.6) continue;
    const gy = getGroundY(fx, fz);
    flowers.push({
      pos: [fx, gy + 0.14, fz],
      scale: [0.28, 0.24, 0.28],
      color: flowerColors[i % flowerColors.length],
    });
  }

  addInstanced(THREE, root, boxGeo, plasterMat, walls, { castShadow: !isMobile, receiveShadow: !isMobile });
  addInstanced(THREE, root, roofGeo, roofMat, roofs, { castShadow: !isMobile });
  addInstanced(THREE, root, boxGeo, woodMat, woods, { castShadow: !isMobile });
  addInstanced(THREE, root, boxGeo, warmGlowMat, windows);
  addInstanced(THREE, root, boxGeo, portalGlowMat, portalGlows);
  addInstanced(THREE, root, coneGeo, leafMat, treeCanopies, { castShadow: !isMobile });
  addInstanced(THREE, root, sphereGeo, flowerMat, flowers);

  // Subtle solid collision boxes ONLY for cottages & central fountain so player walks smoothly around them
  const villageSolids = [];
  if (THREE.Box3 && THREE.Vector3) {
    for (const c of cottages) {
      const half = Math.max(c.w, c.d) * 0.48;
      villageSolids.push(new THREE.Box3(
        new THREE.Vector3(c.x - half, 0, c.z - half),
        new THREE.Vector3(c.x + half, c.h + 1, c.z + half),
      ));
    }
    villageSolids.push(new THREE.Box3(
      new THREE.Vector3(-1.1, 0, -3.3),
      new THREE.Vector3(1.1, 2.2, -1.1),
    ));
  }

  return {
    group: root,
    fountainCrystal,
    solids: villageSolids,
    dispose: () => {
      for (const m of disposables) {
        try { m.dispose?.(); } catch {}
      }
    },
  };
}
