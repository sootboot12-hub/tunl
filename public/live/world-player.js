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

export class WorldPlayer {
  constructor(THREE, profile, assets) {
    this.profile=profile;
    this.rig=createRig(THREE,profile.color,assets);
    this.position=this.rig.group.position;
    this.first=profile.first;
    this.yaw=0;
    this.pitch=0;
    this.speed=0;
    this.distance=5.5;
    this.forward=new THREE.Vector3();
    this.offset=new THREE.Vector3();
    this.eye=new THREE.Vector3();
    this.ray=new THREE.Ray();
    this.contact=new THREE.Vector3();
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
