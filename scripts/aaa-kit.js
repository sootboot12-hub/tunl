// window.AAA — Studio-grade graphics toolkit bundled inside tunl.ac/vendor/three.min.js
// Gives every AI-generated 3D game instant HDR Bloom, Physical Sky IBL, Sobel PBR Normal/Roughness Maps,
// Volumetric God-Rays, Animated Fire Shaders, and Soft Particle Sprites in 3 lines of code.

export function createAaaKit(THREE) {
  const mapCache = new Map();

  function hash2(x, y, seed) {
    const s = Math.sin(x * 127.1 + y * 311.7 + seed * 74.7) * 43758.5453;
    return s - Math.floor(s);
  }
  function vnoise(x, y, seed) {
    const xi = Math.floor(x), yi = Math.floor(y);
    const xf = x - xi, yf = y - yi;
    const u = xf * xf * (3 - 2 * xf), v = yf * yf * (3 - 2 * yf);
    const a = hash2(xi, yi, seed), b = hash2(xi + 1, yi, seed);
    const c = hash2(xi, yi + 1, seed), d = hash2(xi + 1, yi + 1, seed);
    return a + (b - a) * u + (c - a) * v + (a - b - c + d) * u * v;
  }
  function fbm(x, y, seed, octaves = 4) {
    let val = 0, amp = 0.5, freq = 1;
    for (let i = 0; i < octaves; i++) {
      val += vnoise(x * freq, y * freq, seed + i * 19) * amp;
      freq *= 2.02; amp *= 0.5;
    }
    return val;
  }

  function buildPbrMaps(size, heightFn, colorFn, roughFn, repX = 1, repY = 1, strength = 3.0) {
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

    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const u = x / size, v = y / size;
        const h = heightFn(u, v);
        hBuf[y * size + x] = h;
        const [r, g, b] = colorFn(u, v, h);
        const idx = (y * size + x) * 4;
        cImg.data[idx] = Math.max(0, Math.min(255, r));
        cImg.data[idx + 1] = Math.max(0, Math.min(255, g));
        cImg.data[idx + 2] = Math.max(0, Math.min(255, b));
        cImg.data[idx + 3] = 255;
        const rg = Math.max(0, Math.min(255, roughFn(u, v, h) * 255));
        rImg.data[idx] = rImg.data[idx + 1] = rImg.data[idx + 2] = rg;
        rImg.data[idx + 3] = 255;
      }
    }

    const sampleH = (x, y) => hBuf[((y + size) % size) * size + ((x + size) % size)];
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const tl = sampleH(x - 1, y - 1), t = sampleH(x, y - 1), tr = sampleH(x + 1, y - 1);
        const l = sampleH(x - 1, y), r = sampleH(x + 1, y);
        const bl = sampleH(x - 1, y + 1), b = sampleH(x, y + 1), br = sampleH(x + 1, y + 1);
        const dx = (tr + 2 * r + br - tl - 2 * l - bl) * strength;
        const dy = (bl + 2 * b + br - tl - 2 * t - tr) * strength;
        const len = Math.hypot(dx, dy, 1.0) || 1;
        const idx = (y * size + x) * 4;
        nImg.data[idx] = ((-dx / len) * 0.5 + 0.5) * 255;
        nImg.data[idx + 1] = ((-dy / len) * 0.5 + 0.5) * 255;
        nImg.data[idx + 2] = ((1.0 / len) * 0.5 + 0.5) * 255;
        nImg.data[idx + 3] = 255;
      }
    }
    cCtx.putImageData(cImg, 0, 0);
    rCtx.putImageData(rImg, 0, 0);
    nCtx.putImageData(nImg, 0, 0);

    const mkTex = (canvas, srgb) => {
      const t = new THREE.CanvasTexture(canvas);
      t.wrapS = t.wrapT = THREE.RepeatWrapping;
      t.repeat.set(repX, repY);
      if (srgb) t.colorSpace = THREE.SRGBColorSpace;
      return t;
    };
    return {
      map: mkTex(colC, true),
      normalMap: mkTex(nrmC, false),
      roughnessMap: mkTex(rghC, false),
    };
  }

  const PRESETS = {
    stone: {
      h: (u, v) => {
        const row = Math.floor(v * 4);
        const su = (u * 3 + (row % 2) * 0.5) % 1, sv = (v * 4) % 1;
        const e = Math.min(su, 1 - su, sv, 1 - sv);
        return (e < 0.055 ? (e / 0.055) * 0.35 : 0.72) + fbm(u * 10, v * 10, 3) * 0.28;
      },
      c: (u, v, h) => {
        const n = fbm(u * 8, v * 8, 11);
        return [(112 + n * 42) * h, (106 + n * 38) * h, (98 + n * 32) * h];
      },
      r: (u, v, h) => (h < 0.45 ? 0.95 : 0.78),
      metalness: 0.08,
    },
    moss_stone: {
      h: (u, v) => {
        const row = Math.floor(v * 4);
        const su = (u * 3 + (row % 2) * 0.5) % 1, sv = (v * 4) % 1;
        const e = Math.min(su, 1 - su, sv, 1 - sv);
        return (e < 0.055 ? (e / 0.055) * 0.32 : 0.74) + fbm(u * 10, v * 10, 7) * 0.26;
      },
      c: (u, v, h) => {
        const n = fbm(u * 8, v * 8, 13);
        const moss = Math.max(0, (fbm(u * 5, v * 5, 29) - 0.52) * 3.0);
        const r = (106 + n * 44) * h, g = (97 + n * 38) * h, b = (82 + n * 28) * h;
        return [r * (1 - moss) + 42 * moss, g * (1 - moss) + 94 * moss, b * (1 - moss) + 42 * moss];
      },
      r: (u, v, h) => (fbm(u * 6, v * 6, 41) > 0.68 ? 0.26 : h < 0.45 ? 0.94 : 0.84),
      metalness: 0.1,
    },
    wood: {
      h: (u, v) => fbm(u * 14, v * 3.2, 51),
      c: (u, v, h) => [68 + h * 64, 42 + h * 38, 22 + h * 20],
      r: (u, v, h) => 0.75 + (1 - h) * 0.22,
      metalness: 0.04,
    },
    metal: {
      h: (u, v) => 0.5 + (fbm(u * 24, v * 4, 61, 3) - 0.5) * 0.35 + (fbm(u * 8, v * 8, 67, 2) - 0.5) * 0.25,
      c: (u, v, h) => [138 + h * 58, 146 + h * 58, 160 + h * 62],
      r: (u, v, h) => 0.22 + (1 - h) * 0.26,
      metalness: 0.88,
    },
    sand: {
      h: (u, v) => 0.5 + Math.sin(v * Math.PI * 12 + fbm(u * 4, v * 4, 71) * 4) * 0.22 + fbm(u * 16, v * 16, 73, 3) * 0.25,
      c: (u, v, h) => [186 + h * 46, 152 + h * 40, 102 + h * 30],
      r: () => 0.92,
      metalness: 0.02,
    },
    concrete: {
      h: (u, v) => fbm(u * 12, v * 12, 83) * 0.65 + fbm(u * 28, v * 28, 89, 2) * 0.35,
      c: (u, v, h) => [102 + h * 48, 104 + h * 48, 108 + h * 50],
      r: (u, v, h) => 0.76 + (1 - h) * 0.2,
      metalness: 0.06,
    },
    lava: {
      h: (u, v) => fbm(u * 7, v * 7, 97),
      c: (u, v, h) => (h < 0.44 ? [255, 110 + h * 180, 18] : [32 + h * 26, 26 + h * 20, 24 + h * 18]),
      r: (u, v, h) => (h < 0.44 ? 0.2 : 0.92),
      metalness: 0.15,
    },
    water: {
      h: (u, v) => fbm(u * 8, v * 8, 109) * 0.6 + fbm(u * 18, v * 18, 113, 3) * 0.4,
      c: (u, v, h) => [18 + h * 22, 74 + h * 48, 108 + h * 58],
      r: () => 0.08,
      metalness: 0.12,
    },
  };

  function pbrMaps(preset = 'stone', opts = {}) {
    const keyName = PRESETS[preset] ? preset : 'stone';
    const size = opts.size || 256;
    const rep = Array.isArray(opts.repeat) ? opts.repeat : [opts.repeat || 1, opts.repeat || 1];
    const cacheKey = `${keyName}:${size}:${rep[0]}:${rep[1]}`;
    if (mapCache.has(cacheKey)) return mapCache.get(cacheKey);
    const p = PRESETS[keyName];
    const maps = buildPbrMaps(size, p.h, p.c, p.r, rep[0], rep[1], opts.normalStrength || 3.0);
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
