// window.AAA — Studio-grade graphics toolkit bundled inside tunl.ac/vendor/three.min.js
// Gives every AI-generated 3D game instant HDR Bloom, Physical Sky IBL, Sobel PBR Normal/Roughness Maps,
// Volumetric God-Rays, Animated Fire Shaders, and Soft Particle Sprites in 3 lines of code.

export function createAaaKit(THREE) {
  const canvasCache = new Map();
  const mapCache = new Map();

  // Fast 32-bit integer Wang/Murmur hash (4x-6x faster than Math.sin per corner, zero trig!)
  function hash2(xi, yi, seed) {
    let h = Math.imul(xi | 0, 374761393) + Math.imul(yi | 0, 668265263) + Math.imul(seed | 0, 1442695041);
    h = (h ^ (h >>> 13)) | 0;
    h = Math.imul(h, 1274126177);
    return ((h ^ (h >>> 16)) >>> 0) * 2.3283064365386963e-10;
  }
  function vnoise(x, y, seed) {
    const xi = x >= 0 ? (x | 0) : Math.floor(x);
    const yi = y >= 0 ? (y | 0) : Math.floor(y);
    const xf = x - xi;
    const yf = y - yi;
    const u = xf * xf * (3 - 2 * xf);
    const v = yf * yf * (3 - 2 * yf);
    const a = hash2(xi, yi, seed);
    const b = hash2(xi + 1, yi, seed);
    const c = hash2(xi, yi + 1, seed);
    const d = hash2(xi + 1, yi + 1, seed);
    const ab = a + (b - a) * u;
    return ab + (c + (d - c) * u - ab) * v;
  }
  function fbm(x, y, seed, octaves = 4) {
    let val = 0;
    let amp = 0.5;
    let fx = x;
    let fy = y;
    let s = seed;
    for (let i = 0; i < octaves; i++) {
      val += vnoise(fx, fy, s) * amp;
      fx *= 2.02;
      fy *= 2.02;
      amp *= 0.5;
      s += 19;
    }
    return val;
  }

  function buildPbrCanvases(size, heightFn, colorWriteFn, roughFn, strength = 3.0) {
    const hBuf = new Float32Array(size * size);
    const colC = document.createElement('canvas'); colC.width = colC.height = size;
    const rghC = document.createElement('canvas'); rghC.width = rghC.height = size;
    const nrmC = document.createElement('canvas'); nrmC.width = nrmC.height = size;
    const cCtx = colC.getContext('2d');
    const rCtx = rghC.getContext('2d');
    const nCtx = nrmC.getContext('2d');
    const cImg = cCtx.createImageData(size, size);
    const rImg = rCtx.createImageData(size, size);
    const nImg = nCtx.createImageData(size, size);
    const cData = cImg.data;
    const rData = rImg.data;
    const nData = nImg.data;
    const invSize = 1 / size;

    let p = 0;
    let idx = 0;
    for (let y = 0; y < size; y++) {
      const v = y * invSize;
      for (let x = 0; x < size; x++) {
        const u = x * invSize;
        const h = heightFn(u, v);
        hBuf[p++] = h;
        colorWriteFn(u, v, h, cData, idx);
        const rg = roughFn(u, v, h) * 255;
        const rc = rg <= 0 ? 0 : rg >= 255 ? 255 : rg | 0;
        rData[idx] = rc;
        rData[idx + 1] = rc;
        rData[idx + 2] = rc;
        rData[idx + 3] = 255;
        idx += 4;
      }
    }

    const isPow2 = (size & (size - 1)) === 0;
    const mask = size - 1;
    idx = 0;
    if (isPow2) {
      for (let y = 0; y < size; y++) {
        const ym = ((y - 1) & mask) * size;
        const y0 = y * size;
        const yp = ((y + 1) & mask) * size;
        for (let x = 0; x < size; x++) {
          const xm = (x - 1) & mask;
          const xp = (x + 1) & mask;
          const tl = hBuf[ym + xm], t = hBuf[ym + x], tr = hBuf[ym + xp];
          const l = hBuf[y0 + xm], r = hBuf[y0 + xp];
          const bl = hBuf[yp + xm], b = hBuf[yp + x], br = hBuf[yp + xp];
          const dx = (tr + 2 * r + br - tl - 2 * l - bl) * strength;
          const dy = (bl + 2 * b + br - tl - 2 * t - tr) * strength;
          const invLen = 1 / Math.sqrt(dx * dx + dy * dy + 1.0);
          nData[idx] = ((-dx * invLen) * 0.5 + 0.5) * 255;
          nData[idx + 1] = ((-dy * invLen) * 0.5 + 0.5) * 255;
          nData[idx + 2] = (invLen * 0.5 + 0.5) * 255;
          nData[idx + 3] = 255;
          idx += 4;
        }
      }
    } else {
      for (let y = 0; y < size; y++) {
        const ym = ((y + size - 1) % size) * size;
        const y0 = y * size;
        const yp = ((y + 1) % size) * size;
        for (let x = 0; x < size; x++) {
          const xm = (x + size - 1) % size;
          const xp = (x + 1) % size;
          const tl = hBuf[ym + xm], t = hBuf[ym + x], tr = hBuf[ym + xp];
          const l = hBuf[y0 + xm], r = hBuf[y0 + xp];
          const bl = hBuf[yp + xm], b = hBuf[yp + x], br = hBuf[yp + xp];
          const dx = (tr + 2 * r + br - tl - 2 * l - bl) * strength;
          const dy = (bl + 2 * b + br - tl - 2 * t - tr) * strength;
          const invLen = 1 / Math.sqrt(dx * dx + dy * dy + 1.0);
          nData[idx] = ((-dx * invLen) * 0.5 + 0.5) * 255;
          nData[idx + 1] = ((-dy * invLen) * 0.5 + 0.5) * 255;
          nData[idx + 2] = (invLen * 0.5 + 0.5) * 255;
          nData[idx + 3] = 255;
          idx += 4;
        }
      }
    }
    cCtx.putImageData(cImg, 0, 0);
    rCtx.putImageData(rImg, 0, 0);
    nCtx.putImageData(nImg, 0, 0);
    return { colC, nrmC, rghC };
  }

  function wrapPbrTextures(canvases, repX = 1, repY = 1) {
    const mkTex = (canvas, srgb) => {
      const t = new THREE.CanvasTexture(canvas);
      t.wrapS = t.wrapT = THREE.RepeatWrapping;
      t.repeat.set(repX, repY);
      if (srgb) t.colorSpace = THREE.SRGBColorSpace;
      return t;
    };
    return {
      map: mkTex(canvases.colC, true),
      normalMap: mkTex(canvases.nrmC, false),
      roughnessMap: mkTex(canvases.rghC, false),
    };
  }

  function writeRgb(out, idx, r, g, b) {
    out[idx] = r <= 0 ? 0 : r >= 255 ? 255 : r;
    out[idx + 1] = g <= 0 ? 0 : g >= 255 ? 255 : g;
    out[idx + 2] = b <= 0 ? 0 : b >= 255 ? 255 : b;
    out[idx + 3] = 255;
  }

  const PRESETS = {
    stone: {
      h: (u, v) => {
        const row = (v * 4) | 0;
        const su = (u * 3 + (row & 1) * 0.5) % 1, sv = (v * 4) % 1;
        const e = Math.min(su, 1 - su, sv, 1 - sv);
        return (e < 0.055 ? (e / 0.055) * 0.35 : 0.72) + fbm(u * 10, v * 10, 3) * 0.28;
      },
      c: (u, v, h, out, idx) => {
        const n = fbm(u * 8, v * 8, 11);
        writeRgb(out, idx, (112 + n * 42) * h, (106 + n * 38) * h, (98 + n * 32) * h);
      },
      r: (u, v, h) => (h < 0.45 ? 0.95 : 0.78),
      metalness: 0.08,
    },
    moss_stone: {
      h: (u, v) => {
        const row = (v * 4) | 0;
        const su = (u * 3 + (row & 1) * 0.5) % 1, sv = (v * 4) % 1;
        const e = Math.min(su, 1 - su, sv, 1 - sv);
        return (e < 0.055 ? (e / 0.055) * 0.32 : 0.74) + fbm(u * 10, v * 10, 7) * 0.26;
      },
      c: (u, v, h, out, idx) => {
        const n = fbm(u * 8, v * 8, 13);
        const moss = Math.max(0, (fbm(u * 5, v * 5, 29) - 0.52) * 3.0);
        const inv = 1 - moss;
        const r = (106 + n * 44) * h, g = (97 + n * 38) * h, b = (82 + n * 28) * h;
        writeRgb(out, idx, r * inv + 42 * moss, g * inv + 94 * moss, b * inv + 42 * moss);
      },
      r: (u, v, h) => (fbm(u * 6, v * 6, 41) > 0.68 ? 0.26 : h < 0.45 ? 0.94 : 0.84),
      metalness: 0.1,
    },
    wood: {
      h: (u, v) => fbm(u * 14, v * 3.2, 51),
      c: (u, v, h, out, idx) => writeRgb(out, idx, 68 + h * 64, 42 + h * 38, 22 + h * 20),
      r: (u, v, h) => 0.75 + (1 - h) * 0.22,
      metalness: 0.04,
    },
    metal: {
      h: (u, v) => 0.5 + (fbm(u * 24, v * 4, 61, 3) - 0.5) * 0.35 + (fbm(u * 8, v * 8, 67, 2) - 0.5) * 0.25,
      c: (u, v, h, out, idx) => writeRgb(out, idx, 138 + h * 58, 146 + h * 58, 160 + h * 62),
      r: (u, v, h) => 0.22 + (1 - h) * 0.26,
      metalness: 0.88,
    },
    sand: {
      h: (u, v) => 0.5 + Math.sin(v * Math.PI * 12 + fbm(u * 4, v * 4, 71) * 4) * 0.22 + fbm(u * 16, v * 16, 73, 3) * 0.25,
      c: (u, v, h, out, idx) => writeRgb(out, idx, 186 + h * 46, 152 + h * 40, 102 + h * 30),
      r: () => 0.92,
      metalness: 0.02,
    },
    concrete: {
      h: (u, v) => fbm(u * 12, v * 12, 83) * 0.65 + fbm(u * 28, v * 28, 89, 2) * 0.35,
      c: (u, v, h, out, idx) => writeRgb(out, idx, 102 + h * 48, 104 + h * 48, 108 + h * 50),
      r: (u, v, h) => 0.76 + (1 - h) * 0.2,
      metalness: 0.06,
    },
    lava: {
      h: (u, v) => fbm(u * 7, v * 7, 97),
      c: (u, v, h, out, idx) => (h < 0.44
        ? writeRgb(out, idx, 255, 110 + h * 180, 18)
        : writeRgb(out, idx, 32 + h * 26, 26 + h * 20, 24 + h * 18)),
      r: (u, v, h) => (h < 0.44 ? 0.2 : 0.92),
      metalness: 0.15,
    },
    water: {
      h: (u, v) => fbm(u * 8, v * 8, 109) * 0.6 + fbm(u * 18, v * 18, 113, 3) * 0.4,
      c: (u, v, h, out, idx) => writeRgb(out, idx, 18 + h * 22, 74 + h * 48, 108 + h * 58),
      r: () => 0.08,
      metalness: 0.12,
    },
  };

  function pbrMaps(preset = 'stone', opts = {}) {
    const keyName = PRESETS[preset] ? preset : 'stone';
    const size = opts.size || 256;
    const rep = Array.isArray(opts.repeat) ? opts.repeat : [opts.repeat || 1, opts.repeat || 1];
    const normalStrength = Number.isFinite(Number(opts.normalStrength)) ? Number(opts.normalStrength) : 3.0;
    const canvasKey = `${keyName}:${size}:${normalStrength}`;
    const cacheKey = `${canvasKey}:${rep[0]}:${rep[1]}`;
    if (mapCache.has(cacheKey)) return mapCache.get(cacheKey);
    let canvases = canvasCache.get(canvasKey);
    if (!canvases) {
      const p = PRESETS[keyName];
      canvases = buildPbrCanvases(size, p.h, p.c, p.r, normalStrength);
      canvasCache.set(canvasKey, canvases);
    }
    const maps = wrapPbrTextures(canvases, rep[0], rep[1]);
    mapCache.set(cacheKey, maps);
    return maps;
  }

  function material(preset = 'stone', opts = {}) {
    const p = PRESETS[preset] ? PRESETS[preset] : PRESETS.stone;
    const maps = pbrMaps(preset, opts);
    const mat = new THREE.MeshStandardMaterial({
      map: maps.map,
      normalMap: maps.normalMap,
      normalScale: new THREE.Vector2(opts.normalScale ?? 1.15, opts.normalScale ?? 1.15),
      roughnessMap: maps.roughnessMap,
      roughness: opts.roughness ?? 0.92,
      metalness: opts.metalness ?? p.metalness,
      color: opts.color !== undefined ? new THREE.Color(opts.color) : new THREE.Color(0xffffff),
    });
    if (opts.emissive !== undefined) {
      mat.emissive = new THREE.Color(opts.emissive);
      mat.emissiveIntensity = opts.emissiveIntensity ?? 1.0;
    }
    return mat;
  }

  function createPipeline(renderer, scene, camera, opts = {}) {
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = opts.exposure ?? 1.12;

    if (!THREE.EffectComposer || !THREE.RenderPass || !THREE.UnrealBloomPass || !THREE.OutputPass) {
      return {
        composer: null,
        bloomPass: null,
        vignettePass: null,
        render: () => renderer.render(scene, camera),
        resize: (w, h) => renderer.setSize(w, h),
      };
    }

    const w = opts.width || innerWidth;
    const h = opts.height || innerHeight;
    const composer = new THREE.EffectComposer(renderer);
    composer.setPixelRatio(Math.min(devicePixelRatio || 1, 2));
    composer.setSize(w, h);

    const renderPass = new THREE.RenderPass(scene, camera);
    composer.addPass(renderPass);

    const bloomPass = new THREE.UnrealBloomPass(
      new THREE.Vector2(w, h),
      opts.bloom ?? 0.52,
      opts.bloomRadius ?? 0.45,
      opts.bloomThreshold ?? 0.82,
    );
    composer.addPass(bloomPass);

    let vignettePass = null;
    if (THREE.ShaderPass && (opts.vignette ?? 0.32) > 0) {
      vignettePass = new THREE.ShaderPass({
        uniforms: {
          tDiffuse: { value: null },
          uVignette: { value: opts.vignette ?? 0.32 },
        },
        vertexShader: `
          varying vec2 vUv;
          void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }
        `,
        fragmentShader: `
          uniform sampler2D tDiffuse;
          uniform float uVignette;
          varying vec2 vUv;
          void main() {
            vec4 col = texture2D(tDiffuse, vUv);
            float d = distance(vUv, vec2(0.5));
            col.rgb *= smoothstep(0.92, 0.25, d * (0.65 + uVignette));
            gl_FragColor = col;
          }
        `,
      });
      composer.addPass(vignettePass);
    }

    const outputPass = new THREE.OutputPass();
    composer.addPass(outputPass);

    return {
      composer,
      bloomPass,
      vignettePass,
      render: () => composer.render(),
      resize: (nw, nh) => {
        renderer.setSize(nw, nh);
        composer.setSize(nw, nh);
        bloomPass.setSize(nw, nh);
      },
    };
  }

  function setupSky(renderer, scene, opts = {}) {
    const sky = new THREE.Sky();
    sky.scale.setScalar(450);
    scene.add(sky);

    const sunDir = new THREE.Vector3();
    const pmrem = new THREE.PMREMGenerator(renderer);
    let envRT = null;

    const sunLight = new THREE.DirectionalLight(opts.sunColor ?? 0xffd296, opts.sunIntensity ?? 2.6);
    sunLight.castShadow = true;
    const sm = opts.shadowMapSize ?? 2048;
    sunLight.shadow.mapSize.set(sm, sm);
    const sc = opts.shadowExtent ?? 28;
    sunLight.shadow.camera.near = 2;
    sunLight.shadow.camera.far = 110;
    sunLight.shadow.camera.left = -sc;
    sunLight.shadow.camera.right = sc;
    sunLight.shadow.camera.top = sc;
    sunLight.shadow.camera.bottom = -sc;
    sunLight.shadow.bias = -0.0004;
    sunLight.shadow.normalBias = 0.03;
    scene.add(sunLight);

    const hemiLight = new THREE.HemisphereLight(opts.skyColor ?? 0xbad6f5, opts.groundColor ?? 0x26231e, opts.hemiIntensity ?? 0.9);
    scene.add(hemiLight);

    function update(o = {}) {
      const u = sky.material.uniforms;
      u.turbidity.value = o.turbidity ?? opts.turbidity ?? 8;
      u.rayleigh.value = o.rayleigh ?? opts.rayleigh ?? 2.4;
      u.mieCoefficient.value = o.mieCoefficient ?? opts.mieCoefficient ?? 0.006;
      u.mieDirectionalG.value = o.mieDirectionalG ?? opts.mieDirectionalG ?? 0.82;
      const elev = THREE.MathUtils.degToRad(90 - (o.elevation ?? opts.elevation ?? 12));
      const azim = THREE.MathUtils.degToRad(o.azimuth ?? opts.azimuth ?? 180);
      sunDir.setFromSphericalCoords(1, elev, azim);
      u.sunPosition.value.copy(sunDir);
      sunLight.position.copy(sunDir).multiplyScalar(42);
      if (envRT) envRT.dispose();
      envRT = pmrem.fromScene(sky, 0.04);
      scene.environment = envRT.texture;
      scene.environmentIntensity = o.envIntensity ?? opts.envIntensity ?? 0.78;
      if ((o.fog ?? opts.fog) !== false) {
        const fogColor = o.fogColor ?? opts.fogColor ?? ((o.elevation ?? opts.elevation ?? 12) < 18 ? 0x2c1d15 : 0x7b9bb8);
        scene.fog = new THREE.FogExp2(fogColor, o.fogDensity ?? opts.fogDensity ?? 0.014);
      }
    }

    update(opts);
    return { sky, sunDir, sunLight, hemiLight, update };
  }

  function addGodRays(scene, opts = {}) {
    const mat = new THREE.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
      uniforms: {
        uTime: { value: 0 },
        uColor: { value: new THREE.Color(opts.color ?? 0xffca7a) },
        uOpacity: { value: opts.opacity ?? 0.13 },
      },
      vertexShader: `varying vec2 vUv; void main(){ vUv=uv; gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.0); }`,
      fragmentShader: `
        uniform float uTime; uniform vec3 uColor; uniform float uOpacity; varying vec2 vUv;
        void main(){
          float e = sin(vUv.x * 3.14159);
          float f = smoothstep(0.0, 0.35, vUv.y) * (1.0 - smoothstep(0.55, 1.0, vUv.y));
          float s = 0.78 + 0.22 * sin(vUv.x * 10.0 + uTime * 0.9);
          gl_FragColor = vec4(uColor, e * e * f * s * uOpacity);
        }
      `,
    });
    const group = new THREE.Group();
    const count = opts.count ?? 5;
    for (let i = 0; i < count; i++) {
      const m = new THREE.Mesh(new THREE.PlaneGeometry(opts.width ?? 7.5, opts.height ?? 34), mat);
      m.position.set((-count * 0.5 + i) * 4.5, opts.y ?? 12, (opts.zStart ?? -14) - i * (opts.zStep ?? 14));
      m.rotation.z = opts.tilt ?? -0.34;
      m.rotation.y = 0.18;
      group.add(m);
    }
    scene.add(group);
    return { group, material: mat, update: (t) => { mat.uniforms.uTime.value = t; } };
  }

  function makeFlameMaterial() {
    return new THREE.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
      uniforms: { uTime: { value: 0 } },
      vertexShader: `
        uniform float uTime; varying vec2 vUv;
        void main() {
          vUv = uv; vec3 p = position;
          p.x += sin(uTime * 11.0 + p.y * 6.0) * 0.08 * uv.y;
          p.z += cos(uTime * 9.0 + p.y * 5.0) * 0.06 * uv.y;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 1.0);
        }
      `,
      fragmentShader: `
        uniform float uTime; varying vec2 vUv;
        void main() {
          float x = (vUv.x - 0.5) * 2.0; float y = vUv.y;
          float fl = sin(y * 10.0 - uTime * 14.0) * 0.12 * y;
          float sh = 1.0 - length(vec2((x + fl) / max(0.18, 1.0 - y * 0.78), (y - 0.32) * 1.35));
          float a = smoothstep(0.02, 0.45, sh) * (1.0 - smoothstep(0.75, 1.0, y));
          vec3 col = mix(vec3(1.0, 0.25, 0.03), vec3(1.0, 0.9, 0.38), smoothstep(0.25, 0.85, sh));
          gl_FragColor = vec4(col * 1.8, a * 0.92);
        }
      `,
    });
  }

  function makeSoftSpriteTexture(innerRgba = 'rgba(255,220,140,0.8)', outerRgba = 'rgba(255,140,20,0)') {
    const c = document.createElement('canvas'); c.width = c.height = 64;
    const ctx = c.getContext('2d');
    const g = ctx.createRadialGradient(32, 32, 2, 32, 32, 30);
    g.addColorStop(0, innerRgba);
    g.addColorStop(1, outerRgba);
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, 64, 64);
    const t = new THREE.CanvasTexture(c);
    t.colorSpace = THREE.SRGBColorSpace;
    return t;
  }

  return {
    pbrMaps,
    material,
    createPipeline,
    setupSky,
    addGodRays,
    makeFlameMaterial,
    makeSoftSpriteTexture,
  };
}
