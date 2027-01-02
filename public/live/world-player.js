// Canonical player frame: metres, feet at the origin, +Y up, facing -Z.
// The rig belongs to the world scene. A streamed build never owns the camera or body.
export const PLAYER = Object.freeze({ model:'scout-v1', height:1.88, eyes:1.65, radius:0.31, walk:4.4, run:7.5 });
const limit = (n,lo,hi) => Math.max(lo,Math.min(hi,n));
const palette = ['#22d3ee','#fbbf24','#a78bfa','#34d399','#f472b6','#fb7185','#60a5fa'];

export function playerProfile() {
  let id, sessionId, view;
  try {
    id = localStorage.getItem('tunl_player_profile_v1');
    if (!/^[0-9a-f]{24}$/.test(id || '')) {
      const legacy = sessionStorage.getItem('tunl_player_v1');
      if (/^[0-9a-f]{24}$/.test(legacy || '')) {
        id = legacy;
        localStorage.setItem('tunl_player_profile_v1', id);
      }
    }
    sessionId = sessionStorage.getItem('tunl_player_session_v1');
    view = localStorage.getItem('tunl_camera_v1');
  } catch {}
  if (!/^[0-9a-f]{24}$/.test(id || '')) {
    id = Array.from(crypto.getRandomValues(new Uint8Array(12)), b=>b.toString(16).padStart(2,'0')).join('');
    try { localStorage.setItem('tunl_player_profile_v1', id); } catch {}
  }
  if (!/^[0-9a-f]{24}$/.test(sessionId || '')) {
    sessionId = Array.from(crypto.getRandomValues(new Uint8Array(12)), b=>b.toString(16).padStart(2,'0')).join('');
    try { sessionStorage.setItem('tunl_player_session_v1', sessionId); } catch {}
  }
  return {id, sessionId, color:palette[parseInt(id.slice(0,4),16) % palette.length], first:view === 'first'};
}

// Shared geometry and materials for all nearby players. Mesh transforms and joints
// are private to each player, including visibility of the first-person helmet.
export function createRig(THREE, color, assets = new Map()) {
  function asset(key, create) {
    if (!assets.has(key)) assets.set(key,create());
    return assets.get(key);
  }
  const pivot = (parent,x,y,z,name) => {
    const g = new THREE.Group();
    g.name=name; g.position.set(x,y,z); parent.add(g);
    return g;
  };
  const shell = '#ecf1f6', joint = '#1c2639', glass = '#0b1629';
  const part = (parent, size, at, paint, radius = 0.05, glow = false) => {
    const geometry = asset(['box',...size,radius].join('/'), () => THREE.RoundedBoxGeometry
      ? new THREE.RoundedBoxGeometry(...size,2,radius) : new THREE.BoxGeometry(...size));
    const material = asset(paint + glow, () => new THREE.MeshStandardMaterial({
      color:paint, roughness:paint === glass ? 0.16 : 0.43, metalness:paint === glass ? 0.68 : 0.22,
      emissive:glow ? paint : 0, emissiveIntensity:glow ? 1.3 : 0,
    }));
    const mesh = new THREE.Mesh(geometry,material);
    mesh.position.set(...at);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    parent.add(mesh);
    return mesh;
  };

  const group = new THREE.Group();
  group.name=PLAYER.model;
  const body = pivot(group,0,0.86,0,'hips');
  part(body,[0.41,0.21,0.31],[0,0.05,0],joint,0.085);
  const chest = pivot(body,0,0.12,0,'spine');
  part(chest,[0.46,0.43,0.33],[0,0.22,0],shell,0.1);
  part(chest,[0.31,0.32,0.15],[0,0.22,0.205],joint,0.055);
  part(chest,[0.21,0.045,0.025],[0,0.29,0.28],color,0.012,true);
  part(chest,[0.05,0.12,0.025],[0,0.22,0.28],color,0.012,true);
  part(chest,[0.19,0.075,0.03],[0,0.27,-0.165],color,0.012);
  part(chest,[0.34,0.10,0.31],[0,0.443,0],color,0.045);
  const head = pivot(chest,0,PLAYER.eyes-0.98,0,'helmet');
  part(head,[0.54,0.46,0.49],[0,0,0],shell,0.155);
  part(head,[0.49,0.30,0.21],[0,0,-0.174],glass,0.102);
  part(head,[0.32,0.038,0.033],[0,0.015,0.238],color,0.014,true);
  const limbs=[];
  for (const side of [-1,1]) {
    part(head,[0.054,0.105,0.034],[side*0.095,0,-0.276],color,0.017,true);
    part(head,[0.065,0.17,0.17],[side*0.267,0,0],color,0.032);
    const arm=pivot(chest,0.302*side,0.335,0,'shoulder');
    part(arm,[0.158,0.29,0.19],[0,-0.10,0],shell,0.072);
    part(arm,[0.17,0.06,0.193],[0,-0.075,0],color,0.022);
    const elbow=pivot(arm,0,-0.245,0,'elbow');
    part(elbow,[0.135,0.21,0.15],[0,-0.08,0],joint,0.053);
    part(elbow,[0.154,0.14,0.18],[0,-0.225,0],color,0.059);
    const thigh=pivot(body,side*0.123,0,0,'hip');
    part(thigh,[0.17,0.37,0.21],[0,-0.17,0],joint,0.065);
    const knee=pivot(thigh,0,-0.36,0,'knee');
    part(knee,[0.18,0.33,0.22],[0,-0.145,0],shell,0.065);
    part(knee,[0.185,0.075,0.23],[0,-0.25,0],color,0.028);
    part(knee,[0.205,0.16,0.329],[0,-0.417,-0.046],joint,0.05);
    limbs.push({side,arm,elbow,thigh,knee});
  }

  let phase=0, stride=0;
  function pose(dt,speed,pitch,first=false) {
    stride += (Math.min(speed / PLAYER.walk,1)-stride) * (1-Math.exp(-14*dt));
    phase += Math.min(speed,PLAYER.run)*dt*2.45;
    head.visible=!first;
    head.rotation.x=limit(pitch,-0.55,0.55);
    chest.rotation.y=Math.sin(phase)*0.10*stride;
    body.position.y=0.86 + 0.027*stride*Math.abs(Math.sin(phase));
    for (const {side,arm,elbow,thigh,knee} of limbs) {
      const swing=side*Math.sin(phase)*stride;
      thigh.rotation.x=swing*0.56;
      knee.rotation.x=-Math.max(0,side*Math.cos(phase))*0.78*stride;
      arm.rotation.x=-swing*0.43+(first ? 0.34 : 0);
      arm.rotation.z=side*0.07;
      elbow.rotation.x=0.23+stride*0.35+(first ? 0.6 : 0);
    }
  }
  return {group,head,pose};
}

// Stylish stylized 3D female heroine avatar for the player (smooth curves, expressive face,
// layered glossy hair with 3-segment swaying ponytail, fitted adventurer outfit & tall boots).
export function createHeroineRig(THREE, color = '#f472b6', assets = new Map()) {
  const asset = (key, create) => {
    if (!assets.has(key)) assets.set(key, create());
    return assets.get(key);
  };
  const pivot = (parent, x, y, z, name) => {
    const g = new THREE.Group();
    g.name = name;
    g.position.set(x, y, z);
    parent.add(g);
    return g;
  };
  const mat = (key, opts) => asset(`hmat:${key}`, () => new THREE.MeshStandardMaterial({
    roughness: 0.45,
    metalness: 0.08,
    ...opts,
  }));

  const skinMat = mat('skin', { color: '#f5cfb6', roughness: 0.52, metalness: 0.02 });
  const blushMat = mat('blush', { color: '#f29aa6', roughness: 0.65, metalness: 0, transparent: true, opacity: 0.45 });
  const lipMat = mat('lip', { color: '#d95b74', roughness: 0.3, metalness: 0.05 });
  const hairMat = mat('hair', { color: '#2a1814', roughness: 0.26, metalness: 0.22 });
  const hairHiMat = mat('hairHi', { color: '#472820', roughness: 0.24, metalness: 0.24 });
  const topMat = mat(`top:${color}`, { color: '#be185d', roughness: 0.42, metalness: 0.14 });
  const skirtMat = mat('skirt', { color: '#181a24', roughness: 0.5, metalness: 0.12 });
  const bootMat = mat('boot', { color: '#151720', roughness: 0.24, metalness: 0.26 });
  const goldMat = mat('gold', { color: '#fbbf24', roughness: 0.22, metalness: 0.78 });
  const accentMat = mat(`acc:${color}`, { color, emissive: color, emissiveIntensity: 0.65, roughness: 0.25, metalness: 0.3 });
  const whiteMat = mat('white', { color: '#ffffff', roughness: 0.15, metalness: 0.05 });
  const irisMat = mat('iris', { color: '#2563eb', emissive: '#1d4ed8', emissiveIntensity: 0.25, roughness: 0.12, metalness: 0.2 });
  const darkMat = mat('dark', { color: '#0f172a', roughness: 0.15, metalness: 0.1 });

  const sphereGeo = asset('hgeo:sphere', () => new THREE.SphereGeometry(1, 18, 14));
  const cylGeo = asset('hgeo:cyl', () => new THREE.CylinderGeometry(1, 1, 1, 16));
  const coneGeo = asset('hgeo:cone', () => new THREE.ConeGeometry(1, 1, 16));
  const skirtGeo = asset('hgeo:skirt', () => new THREE.CylinderGeometry(0.148, 0.275, 0.28, 20));
  const capGeo = (r, len) => asset(`hgeo:cap:${r}:${len}`, () => (THREE.CapsuleGeometry
    ? new THREE.CapsuleGeometry(r, len, 6, 12)
    : new THREE.CylinderGeometry(r, r, len + r * 2, 12)));

  const addMesh = (parent, geo, material, pos, scale = [1, 1, 1], rot = [0, 0, 0], shadow = true) => {
    const m = new THREE.Mesh(geo, material);
    m.position.set(pos[0], pos[1], pos[2]);
    m.scale.set(scale[0], scale[1], scale[2]);
    m.rotation.set(rot[0], rot[1], rot[2]);
    m.castShadow = shadow;
    m.receiveShadow = shadow;
    parent.add(m);
    return m;
  };

  const group = new THREE.Group();
  group.name = PLAYER.model;

  // Hips & graceful flared pleated mini-skirt
  const body = pivot(group, 0, 0.88, 0, 'hips');
  addMesh(body, sphereGeo, skirtMat, [0, 0.02, 0], [0.165, 0.115, 0.135]);
  addMesh(body, skirtGeo, skirtMat, [0, -0.05, 0], [1, 1, 0.92]);
  // Golden waist belt + buckle
  addMesh(body, cylGeo, goldMat, [0, 0.088, 0], [0.145, 0.036, 0.118]);
  addMesh(body, sphereGeo, accentMat, [0, 0.088, -0.118], [0.034, 0.028, 0.018], [0, 0, 0], false);

  // Slender waist & fitted stylish cropped adventurer jacket
  const chest = pivot(body, 0, 0.11, 0, 'spine');
  addMesh(chest, cylGeo, skinMat, [0, 0.06, 0], [0.112, 0.13, 0.094]);
  addMesh(chest, capGeo(0.128, 0.18), topMat, [0, 0.25, 0.006], [1.14, 1.0, 0.86]);
  // Sculpted bust contour & gold collar trim
  for (const side of [-1, 1]) {
    addMesh(chest, sphereGeo, topMat, [side * 0.068, 0.255, -0.072], [0.082, 0.078, 0.076]);
    addMesh(chest, sphereGeo, goldMat, [side * 0.135, 0.365, -0.02], [0.032, 0.018, 0.065]);
  }
  // Slender neck + delicate gold choker
  addMesh(chest, cylGeo, skinMat, [0, 0.435, 0], [0.054, 0.12, 0.054]);
  addMesh(chest, cylGeo, goldMat, [0, 0.415, 0], [0.06, 0.022, 0.06], [0, 0, 0], false);

  // Expressive sculpted head & face (facing -Z)
  const head = pivot(chest, 0, 0.61, 0, 'helmet');
  addMesh(head, sphereGeo, skinMat, [0, 0.01, 0], [0.155, 0.172, 0.152]);
  // Soft jawline & cute sculpted nose
  addMesh(head, sphereGeo, skinMat, [0, -0.095, -0.03], [0.095, 0.075, 0.105]);
  addMesh(head, sphereGeo, skinMat, [0, -0.015, -0.152], [0.018, 0.022, 0.018], [0, 0, 0], false);
  // Rose-tinted lips
  addMesh(head, sphereGeo, lipMat, [0, -0.072, -0.134], [0.038, 0.015, 0.016], [0, 0, 0], false);

  // Glossy eyes, brows, lashes & rosy blush
  for (const side of [-1, 1]) {
    addMesh(head, sphereGeo, whiteMat, [side * 0.058, 0.018, -0.133], [0.033, 0.031, 0.016], [0, 0, 0], false);
    addMesh(head, sphereGeo, irisMat, [side * 0.058, 0.017, -0.145], [0.023, 0.024, 0.012], [0, 0, 0], false);
    addMesh(head, sphereGeo, darkMat, [side * 0.058, 0.017, -0.152], [0.012, 0.013, 0.008], [0, 0, 0], false);
    addMesh(head, sphereGeo, whiteMat, [side * 0.065, 0.025, -0.156], [0.007, 0.007, 0.006], [0, 0, 0], false);
    // Curved lash & brow
    addMesh(head, cylGeo, darkMat, [side * 0.06, 0.044, -0.138], [0.008, 0.062, 0.008], [0, 0, Math.PI / 2 - side * 0.14], false);
    addMesh(head, cylGeo, hairMat, [side * 0.06, 0.068, -0.134], [0.006, 0.06, 0.006], [0, 0, Math.PI / 2 - side * 0.18], false);
    // Warm blush cheek
    addMesh(head, sphereGeo, blushMat, [side * 0.085, -0.022, -0.122], [0.028, 0.015, 0.01], [0, 0, 0], false);
  }

  // Voluminous glossy hair crown, side-swept bangs & framing locks
  addMesh(head, sphereGeo, hairMat, [0, 0.055, 0.022], [0.172, 0.172, 0.168]);
  addMesh(head, sphereGeo, hairHiMat, [-0.04, 0.11, -0.07], [0.125, 0.095, 0.115], [0.22, 0.2, 0.18]);
  addMesh(head, sphereGeo, hairMat, [0.06, 0.105, -0.072], [0.115, 0.09, 0.11], [0.2, -0.22, -0.15]);
  const sideLocks = [];
  for (const side of [-1, 1]) {
    const lock = pivot(head, side * 0.132, 0.02, -0.045, 'hairLock');
    addMesh(lock, capGeo(0.036, 0.19), hairMat, [0, -0.11, 0], [1.0, 1.0, 0.85], [0.08, 0, side * 0.12]);
    sideLocks.push({ side, lock });
  }

  // High silky 3-segment swaying ponytail tied with a glowing ribbon!
  const hairTie = pivot(head, 0, 0.125, 0.165, 'ponytailRoot');
  addMesh(hairTie, sphereGeo, accentMat, [0, 0, 0], [0.052, 0.048, 0.048], [0, 0, 0], false);
  const pony1 = pivot(hairTie, 0, -0.02, 0.03, 'pony1');
  addMesh(pony1, capGeo(0.078, 0.22), hairMat, [0, -0.12, 0.06], [1.05, 1.0, 0.92], [0.42, 0, 0]);
  const pony2 = pivot(pony1, 0, -0.22, 0.10, 'pony2');
  addMesh(pony2, capGeo(0.064, 0.24), hairHiMat, [0, -0.14, 0.03], [1.0, 1.0, 0.88], [0.24, 0, 0]);
  const pony3 = pivot(pony2, 0, -0.24, 0.06, 'pony3');
  addMesh(pony3, coneGeo, hairMat, [0, -0.13, 0.01], [0.064, 0.26, 0.056], [Math.PI + 0.15, 0, 0]);

  // Slender arms & legs + sleek knee-high boots
  const limbs = [];
  for (const side of [-1, 1]) {
    const arm = pivot(chest, side * 0.185, 0.335, 0, 'shoulder');
    addMesh(arm, capGeo(0.046, 0.18), topMat, [0, -0.11, 0]);
    const elbow = pivot(arm, 0, -0.23, 0, 'elbow');
    addMesh(elbow, capGeo(0.039, 0.17), skinMat, [0, -0.11, 0]);
    addMesh(elbow, cylGeo, goldMat, [0, -0.19, 0], [0.043, 0.024, 0.043], [0, 0, 0], false);
    addMesh(elbow, sphereGeo, skinMat, [0, -0.235, 0], [0.04, 0.046, 0.035]);

    const thigh = pivot(body, side * 0.095, -0.04, 0, 'hip');
    addMesh(thigh, capGeo(0.064, 0.26), skinMat, [0, -0.18, 0]);
    const knee = pivot(thigh, 0, -0.37, 0, 'knee');
    // Sleek tall knee-high boot
    addMesh(knee, capGeo(0.055, 0.27), bootMat, [0, -0.19, 0]);
    addMesh(knee, cylGeo, goldMat, [0, -0.065, 0], [0.06, 0.024, 0.06], [0, 0, 0], false);
    addMesh(knee, capGeo(0.052, 0.11), bootMat, [0, -0.39, -0.045], [1.0, 0.85, 1.35], [Math.PI / 2, 0, 0]);
    addMesh(knee, cylGeo, accentMat, [0, -0.435, -0.03], [0.052, 0.018, 0.11], [0, 0, 0], false);
    limbs.push({ side, arm, elbow, thigh, knee });
  }

  let phase = 0;
  let idleT = 0;
  let stride = 0;
  function pose(dt, speed, pitch, first = false) {
    idleT += dt;
    stride += (Math.min(speed / PLAYER.walk, 1) - stride) * (1 - Math.exp(-14 * dt));
    phase += Math.min(speed, PLAYER.run) * dt * 2.55;

    head.visible = !first;
    head.rotation.x = limit(pitch, -0.52, 0.52);

    // Graceful hip sway, light stride bounce & subtle idle breathing
    const breath = Math.sin(idleT * 2.4) * 0.008 * (1 - stride);
    body.position.y = 0.88 + breath + 0.028 * stride * Math.abs(Math.sin(phase));
    body.rotation.z = Math.sin(phase) * 0.065 * stride;
    chest.rotation.y = Math.sin(phase) * 0.11 * stride;
    chest.rotation.x = 0.05 * stride;

    // Flowing secondary ponytail & side-lock motion
    const runRatio = Math.min(speed / PLAYER.run, 1);
    const sway = Math.sin(phase) * 0.16 * stride + Math.sin(idleT * 2.1) * 0.04;
    const bounce = Math.abs(Math.sin(phase)) * 0.24 * stride;
    pony1.rotation.x = 0.18 + runRatio * 0.58 + bounce;
    pony1.rotation.z = sway;
    pony2.rotation.x = 0.1 + runRatio * 0.42 + bounce * 0.7;
    pony2.rotation.z = sway * 1.15;
    pony3.rotation.x = 0.08 + runRatio * 0.3;
    pony3.rotation.z = sway * 1.25;
    for (const { side, lock } of sideLocks) {
      lock.rotation.z = side * (0.05 + stride * 0.08) + sway * 0.28;
      lock.rotation.x = 0.05 + runRatio * 0.18;
    }

    for (const { side, arm, elbow, thigh, knee } of limbs) {
      const swing = side * Math.sin(phase) * stride;
      thigh.rotation.x = swing * 0.62;
      knee.rotation.x = -Math.max(0, side * Math.cos(phase)) * 0.84 * stride;
      arm.rotation.x = -swing * 0.46 + (first ? 0.32 : 0);
      arm.rotation.z = side * (0.11 + 0.04 * stride);
      elbow.rotation.x = 0.2 + stride * 0.34 + (first ? 0.55 : 0);
    }
  }

  return { group, head, pose };
}

export class WorldPlayer {
  constructor(THREE, profile, assets) {
    this.profile = profile;
    this.rig = createHeroineRig(THREE, profile.color, assets);
    this.position = this.rig.group.position;
    this.first = profile.first;
    this.yaw = 0;
    this.pitch = 0;
    this.speed = 0;
    this.distance = 4.6;
    this.forward = new THREE.Vector3();
    this.offset = new THREE.Vector3();
    this.eye = new THREE.Vector3();
    this.ray = new THREE.Ray();
    this.contact = new THREE.Vector3();
  }

  toggle() {
    this.first=!this.first;
    try { localStorage.setItem('tunl_camera_v1',this.first ? 'first' : 'third'); } catch {}
  }

  look(dx,dy) {
    this.yaw-=dx*0.005;
    this.yaw=Math.atan2(Math.sin(this.yaw),Math.cos(this.yaw));
    this.pitch=limit(this.pitch-dy*0.004,-1.2,1.14);
  }

  move(dt, right, ahead, running, solids, getGroundY = null) {
    const p=this.position;
    const speed=running ? PLAYER.run : PLAYER.walk;
    const d=dt*speed/Math.max(1,Math.hypot(right,ahead));
    const c=Math.cos(this.yaw), s=Math.sin(this.yaw);
    const x0=p.x,z0=p.z;
    const groundAt=(gx,gz) => (typeof getGroundY === 'function' ? Number(getGroundY(gx,gz)) || 0 : 0);
    const clear=(x,z) => {
      const gy=groundAt(x,z);
      return !solids.some(({min,max}) => {
        if (min.y>=gy+PLAYER.height || max.y<=gy+0.18) return false;
        const dx=x-limit(x,min.x,max.x), dz=z-limit(z,min.z,max.z);
        return dx*dx+dz*dz < PLAYER.radius**2;
      });
    };
    const x=limit(x0+(right*c-ahead*s)*d,-19000,19000);
    const z=limit(z0-(right*s+ahead*c)*d,-19000,19000);
    if (clear(x,z0)) p.x=x;
    if (clear(p.x,z)) p.z=z;
    const targetY=groundAt(p.x,p.z);
    if (Math.abs(p.y-targetY) < 0.002) p.y=targetY;
    else p.y += (targetY - p.y) * (1 - Math.exp(-14 * dt));
    this.speed=Math.hypot(p.x-x0,p.z-z0)/Math.max(dt,0.001);
    this.rig.group.rotation.y=this.yaw;
  }

  updateCamera(camera,dt,solids) {
    const pitch=this.first ? this.pitch : limit(this.pitch-0.21,-1.36,1.1);
    const fwd=this.forward.set(-Math.sin(this.yaw),0,-Math.cos(this.yaw));
    const eye=this.eye.copy(this.position).addScaledVector(fwd,0.16);
    eye.y+=PLAYER.eyes;
    const back=this.offset.copy(fwd).multiplyScalar(-Math.cos(pitch));
    back.y=-Math.sin(pitch);
    let distance=this.first ? 0 : this.distance;
    if (!this.first) {
      this.ray.set(eye,back);
      for (const box of solids) {
        if (this.ray.intersectBox(box,this.contact)) distance=Math.min(distance,Math.max(0,eye.distanceTo(this.contact)-0.22));
      }
      if (back.y<0) distance=Math.min(distance,(eye.y-0.25)/-back.y);
    }
    this.rig.pose(dt,this.speed,this.pitch,distance<0.6);
    camera.position.copy(eye).addScaledVector(back,distance);
    camera.rotation.set(pitch,this.yaw,0,'YXZ');
  }
}
