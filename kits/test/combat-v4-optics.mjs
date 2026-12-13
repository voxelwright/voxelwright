// Real headless Chrome WebGPU regression & visual capture suite for Issue #1566 (Track C Visual & Compute V4):
//   1. Zero pass overhead when combat optics are inactive (0 Render Graph passes, 0 transients, lazy glow hook).
//   2. Active firefight GPU budget <= 0.5 ms at 1280x720 (half-res ADS bokeh + wakes + reticle + rim + hit pulse & thermal).
//   3. Cooling metal slag curve monotonicity (CPU + GPU DECAL_WGSL luminance & blackbody shift across t = 0..4.5 s).
//   4. Soft depth-fade continuity (C1 Hermite CPU + GPU Puffs intersecting angled depth wall + forward scattering).
//   5. Material-aware impact decals (concreteSpall + 10 cm fresh-fracture voxel edge contrast, metalSlag, woodSplinter).
//   6. Ballistics: HDR velocity-stretched tracers, swirling heat wakes, barrel heat, 2-frame WCAG-bounded muzzle bounce light,
//      and reduced-flash / prefers-reduced-motion compliance.
//   7. World-surface-conforming projected laser/reticle bending across a 3D cover step.
//   8. Subtle dark-alley ambient character rim light (present in dark alleys, suppressed in bright daylight).
//   9. Thermal & breach-scanner optic reading live HeroHeat (`heatGrid`), glowing brake rotors, and character signatures.
//  10. Optional `--shots <dir>` full-size 1280x720 PNG captures of daylight firefight, night firefight, impact decals close-up,
//      ADS bokeh + projected reticle + hit pulse, and thermal/breach optic.
//
//   node kits/test/combat-v4-optics.mjs
//   node kits/test/combat-v4-optics.mjs --shots /tmp/combat-v4-shots
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { start } from '../../engine/test/kit.mjs'

const shotsArgIdx = process.argv.indexOf('--shots')
const shotsDir = shotsArgIdx >= 0 ? process.argv[shotsArgIdx + 1] : (process.env.COMBAT_SHOTS_DIR || '')

const { url, page: openPage, check, failures, finish } = await start()

try {
  const page = await openPage({ size: [1280, 720], dpr: 1 })
  await page.route('**/probe-combat-v4', (r) => r.fulfill({
    status: 200,
    contentType: 'text/html; charset=utf-8',
    headers: {
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Embedder-Policy': 'require-corp',
    },
    body: '<!doctype html><html><body><canvas id="c" width="1280" height="720"></canvas></body></html>',
  }))
  await page.goto(`${url}/probe-combat-v4`)

  const result = await page.evaluate(async ({ wantShots }) => {
    const { openGpu, shader, pace, offscreen, DEPTH, NEAR } = await import('/probe/gpu.ts')
    const { glow } = await import('/page/glow.ts')
    const {
      createCombatOptics,
      isCombatOpticsActive,
      clampHitPulseForSafety,
      extractHeroHeatEmitters,
      THERMAL_KIND_CHARACTER,
      THERMAL_KIND_ENGINE,
      THERMAL_KIND_BRAKE,
      HIT_PULSE_MAX_REDUCED,
    } = await import('/page/combat-optics.ts')
    const {
      DecalRingBuffer,
      DECAL_KINDS,
      DECAL_WGSL,
      DECALS_BUFFER_BYTES,
      coolingSlagIntensity,
      slagBlackbodyRgb,
    } = await import('/page/decals.ts')
    const { puffs: createPuffs, evalSoftDepthFade } = await import('/page/puffs.ts')
    const { createCombatTools } = await import('/kits/combat/combat-tools.ts')
    const { HeroHeat } = await import('/page/hero-mesh/heat.ts')

    const gpu = await openGpu()
    const { device } = gpu
    const W = 1280, H = 720

    const f16ToF32 = (h) => {
      const sign = (h & 0x8000) !== 0 ? -1 : 1
      const exp = (h >> 10) & 0x1f
      const frac = h & 0x3ff
      if (exp === 0) return frac === 0 ? sign * 0 : sign * Math.pow(2, -14) * (frac / 1024)
      if (exp === 31) return frac === 0 ? sign * Infinity : NaN
      return sign * Math.pow(2, exp - 15) * (1 + frac / 1024)
    }

    const readRgba16f = async (tex, w, h) => {
      const rowBytes = Math.ceil((w * 8) / 256) * 256
      const buf = device.createBuffer({ size: rowBytes * h, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
      const enc = device.createCommandEncoder()
      enc.copyTextureToBuffer({ texture: tex }, { buffer: buf, bytesPerRow: rowBytes, rowsPerImage: h }, [w, h])
      device.queue.submit([enc.finish()])
      await buf.mapAsync(GPUMapMode.READ)
      const u16 = new Uint16Array(buf.getMappedRange())
      const out = new Float32Array(w * h * 4)
      const rowU16 = rowBytes >> 1
      for (let y = 0; y < h; y++) {
        const s = y * rowU16, d = y * w * 4
        for (let x = 0; x < w * 4; x++) out[d + x] = f16ToF32(u16[s + x])
      }
      buf.unmap()
      buf.destroy()
      return out
    }

    const readRgba8Png = async (tex, w, h) => {
      const rowBytes = Math.ceil((w * 4) / 256) * 256
      const buf = device.createBuffer({ size: rowBytes * h, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
      const enc = device.createCommandEncoder()
      enc.copyTextureToBuffer({ texture: tex }, { buffer: buf, bytesPerRow: rowBytes, rowsPerImage: h }, [w, h])
      device.queue.submit([enc.finish()])
      await buf.mapAsync(GPUMapMode.READ)
      const src = new Uint8Array(buf.getMappedRange())
      const canvas = document.createElement('canvas')
      canvas.width = w; canvas.height = h
      const ctx = canvas.getContext('2d')
      const img = ctx.createImageData(w, h)
      const dst = img.data
      const isBgra = gpu.format === 'bgra8unorm'
      for (let y = 0; y < h; y++) {
        const ro = y * rowBytes, dOff = y * w * 4
        for (let x = 0; x < w; x++) {
          const s = ro + x * 4, d = dOff + x * 4
          dst[d] = isBgra ? src[s + 2] : src[s]
          dst[d + 1] = src[s + 1]
          dst[d + 2] = isBgra ? src[s] : src[s + 2]
          dst[d + 3] = 255
        }
      }
      ctx.putImageData(img, 0, 0)
      buf.unmap()
      buf.destroy()
      return canvas.toDataURL('image/png')
    }

    // ── Procedural 3D Combat Scene Shader (includes REAL DECAL_WGSL!) ────────
    // Renders a rich 3D alley with ground, cover jersey barrier, angled concrete wall, steel bulkhead,
    // wood crate, parked vehicle silhouette, and standing characters + exact reversed-Z depth32float +
    // optional dynamic muzzle-flash bounce light & real DECAL_WGSL evaluation!
    const SCENE_WGSL = /* wgsl */ `
struct SceneU {
  // x: W, y: H, z: night (0..1), w: sceneMode (0=firefight, 1=decal-closeup, 2=cover-step, 3=night-alley, 4=thermal-yard)
  dims: vec4f,
  camEye: vec4f,
  camRight: vec4f,
  camUp: vec4f,
  camFwd: vec4f, // w: tanHalf
  // xyz: bounce light world pos, w: bounce power (0 = off)
  muzzleLight: vec4f,
  // xyz: sunDir, w: time
  sunTime: vec4f,
}

${DECAL_WGSL}

@group(0) @binding(0) var<uniform> sc: SceneU;
@group(0) @binding(1) var<uniform> worldDecals: WorldDecalBuffer;

struct VOut { @builtin(position) pos: vec4f }
@vertex fn vs(@builtin(vertex_index) i: u32) -> VOut {
  let p = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  return VOut(vec4f(p * 2.0 - 1.0, 0.5, 1.0));
}

struct FOut {
  @location(0) color: vec4f,
  @builtin(frag_depth) depth: f32,
}

struct Hit {
  t: f32,
  n: vec3f,
  albedo: vec3f,
  rough: f32,
  mat: u32, // 0 sky, 1 concrete, 2 metal, 3 wood, 4 asphalt, 5 character, 6 vehicle
  emissive: vec3f,
}

fn hitBox(ro: vec3f, rd: vec3f, bMin: vec3f, bMax: vec3f) -> vec4f {
  let inv = 1.0 / select(rd, vec3f(1e-6), abs(rd) < vec3f(1e-6));
  let t0 = (bMin - ro) * inv;
  let t1 = (bMax - ro) * inv;
  let tnV = min(t0, t1);
  let tfV = max(t0, t1);
  let tn = max(max(tnV.x, tnV.y), tnV.z);
  let tf = min(min(tfV.x, tfV.y), tfV.z);
  var out = vec4f(1e9, 0.0, 1.0, 0.0);
  if (tf >= max(tn, 0.0) && tn > 0.0) {
    let eps = 0.002;
    let p = ro + rd * tn;
    var n = vec3f(0.0, 1.0, 0.0);
    if (abs(p.x - bMin.x) < eps) { n = vec3f(-1.0, 0.0, 0.0); }
    else if (abs(p.x - bMax.x) < eps) { n = vec3f(1.0, 0.0, 0.0); }
    else if (abs(p.y - bMin.y) < eps) { n = vec3f(0.0, -1.0, 0.0); }
    else if (abs(p.y - bMax.y) < eps) { n = vec3f(0.0, 1.0, 0.0); }
    else if (abs(p.z - bMin.z) < eps) { n = vec3f(0.0, 0.0, -1.0); }
    else if (abs(p.z - bMax.z) < eps) { n = vec3f(0.0, 0.0, 1.0); }
    out = vec4f(tn, n);
  }
  return out;
}

fn hitCapsule(ro: vec3f, rd: vec3f, pa: vec3f, pb: vec3f, r: f32) -> vec4f {
  let ba = pb - pa;
  let oa = ro - pa;
  let baba = dot(ba, ba);
  let bard = dot(ba, rd);
  let baoa = dot(ba, oa);
  let rdoa = dot(rd, oa);
  let oaoa = dot(oa, oa);
  let a = baba - bard * bard;
  let b = baba * rdoa - baoa * bard;
  let c = baba * oaoa - baoa * baoa - r * r * baba;
  let h = b * b - a * c;
  var out = vec4f(1e9, 0.0, 1.0, 0.0);
  if (h >= 0.0) {
    let t = (-b - sqrt(h)) / max(a, 1e-6);
    let y = baoa + t * bard;
    if (t > 0.0 && y > 0.0 && y < baba) {
      let p = ro + rd * t;
      let n = normalize((p - pa) - ba * (y / max(baba, 1e-6)));
      out = vec4f(t, n);
    } else {
      let oc = select(ro - pb, oa, y <= 0.0);
      let b2 = dot(rd, oc);
      let c2 = dot(oc, oc) - r * r;
      let h2 = b2 * b2 - c2;
      if (h2 > 0.0) {
        let t2 = -b2 - sqrt(h2);
        if (t2 > 0.0) {
          let p2 = ro + rd * t2;
          let cPt = select(pb, pa, y <= 0.0);
          out = vec4f(t2, normalize(p2 - cPt));
        }
      }
    }
  }
  return out;
}

fn faceIndexOf(n: vec3f) -> u32 {
  // Matches decalUnpackFace 1-indexed convention (1=+X, 2=-X, 3=+Y, 4=-Y, 5=+Z, 6=-Z).
  let an = abs(n);
  var f = 3u;
  if (an.x >= an.y && an.x >= an.z) {
    f = select(2u, 1u, n.x >= 0.0);
  } else if (an.y >= an.x && an.y >= an.z) {
    f = select(4u, 3u, n.y >= 0.0);
  } else {
    f = select(6u, 5u, n.z >= 0.0);
  }
  return f;
}

fn sceneHit(ro: vec3f, rd: vec3f, mode: u32) -> Hit {
  var h: Hit;
  h.t = 1e9;
  h.n = vec3f(0.0, 1.0, 0.0);
  h.albedo = vec3f(0.2);
  h.rough = 0.85;
  h.mat = 0u;
  h.emissive = vec3f(0.0);

  // Asphalt ground y = 0.
  if (rd.y < -1e-4) {
    let tg = -ro.y / rd.y;
    if (tg > 0.0 && tg < h.t) {
      let gp = ro + rd * tg;
      let checker = 0.92 + 0.08 * sin(gp.x * 0.25) * cos(gp.z * 0.25);
      h.t = tg; h.n = vec3f(0.0, 1.0, 0.0); h.albedo = vec3f(0.11, 0.115, 0.125) * checker; h.rough = 0.78; h.mat = 4u;
    }
  }

  if (mode == 1u) {
    // Impact decals close-up gallery: 3 material slabs facing camera (+Z at z = 0).
    let bConc = hitBox(ro, rd, vec3f(-22.0, 1.0, -4.0), vec3f(-8.0, 16.0, 0.0));
    if (bConc.x < h.t) {
      let p = ro + rd * bConc.x;
      let brick = 0.94 + 0.06 * fract(sin(dot(floor(p.xy), vec2f(12.9, 78.2))) * 43758.5);
      h.t = bConc.x; h.n = bConc.yzw; h.albedo = vec3f(0.42, 0.40, 0.37) * brick; h.rough = 0.88; h.mat = 1u;
    }
    let bMet = hitBox(ro, rd, vec3f(-7.0, 1.0, -4.0), vec3f(7.0, 16.0, 0.0));
    if (bMet.x < h.t) {
      h.t = bMet.x; h.n = bMet.yzw; h.albedo = vec3f(0.24, 0.27, 0.31); h.rough = 0.34; h.mat = 2u;
    }
    let bWood = hitBox(ro, rd, vec3f(8.0, 1.0, -4.0), vec3f(22.0, 16.0, 0.0));
    if (bWood.x < h.t) {
      let p = ro + rd * bWood.x;
      let grain = 0.86 + 0.14 * sin(p.x * 2.4 + sin(p.y * 0.7) * 1.4);
      h.t = bWood.x; h.n = bWood.yzw; h.albedo = vec3f(0.42, 0.28, 0.15) * grain; h.rough = 0.76; h.mat = 3u;
    }
  } else {
    // Alley walls + stepped concrete cover + steel bulkhead + wooden cover crate + vehicle + characters.
    let wLeft = hitBox(ro, rd, vec3f(-48.0, 0.0, -140.0), vec3f(-34.0, 62.0, 40.0));
    if (wLeft.x < h.t) { h.t = wLeft.x; h.n = wLeft.yzw; h.albedo = vec3f(0.36, 0.33, 0.30); h.rough = 0.88; h.mat = 1u; }
    let wRight = hitBox(ro, rd, vec3f(34.0, 0.0, -140.0), vec3f(48.0, 62.0, 40.0));
    if (wRight.x < h.t) { h.t = wRight.x; h.n = wRight.yzw; h.albedo = vec3f(0.32, 0.34, 0.37); h.rough = 0.84; h.mat = 1u; }
    let wBack = hitBox(ro, rd, vec3f(-36.0, 0.0, -120.0), vec3f(36.0, 56.0, -110.0));
    if (wBack.x < h.t) { h.t = wBack.x; h.n = wBack.yzw; h.albedo = vec3f(0.40, 0.36, 0.33); h.rough = 0.86; h.mat = 1u; }

    // Stepped near concrete cover barrier (left half at z = -35) for projected reticle bending & ADS bokeh!
    let cover = hitBox(ro, rd, vec3f(-24.0, 0.0, -40.0), vec3f(0.2, 13.5, -34.0));
    if (cover.x < h.t) { h.t = cover.x; h.n = cover.yzw; h.albedo = vec3f(0.44, 0.43, 0.40); h.rough = 0.88; h.mat = 1u; }

    // Mid-ground far wall right behind the cover step at z = -72.
    let midWall = hitBox(ro, rd, vec3f(-10.0, 0.0, -76.0), vec3f(26.0, 32.0, -70.0));
    if (midWall.x < h.t) { h.t = midWall.x; h.n = midWall.yzw; h.albedo = vec3f(0.38, 0.31, 0.28); h.rough = 0.85; h.mat = 1u; }

    // Steel armor plate / vehicle side at right foreground.
    let steel = hitBox(ro, rd, vec3f(10.0, 0.0, -52.0), vec3f(26.0, 14.0, -44.0));
    if (steel.x < h.t) { h.t = steel.x; h.n = steel.yzw; h.albedo = vec3f(0.18, 0.22, 0.27); h.rough = 0.32; h.mat = 2u; }
    // Vehicle cabin roof + wheels for thermal/yard legibility.
    let cab = hitBox(ro, rd, vec3f(14.0, 14.0, -51.5), vec3f(25.5, 20.5, -44.5));
    if (cab.x < h.t) { h.t = cab.x; h.n = cab.yzw; h.albedo = vec3f(0.15, 0.19, 0.24); h.rough = 0.38; h.mat = 6u; }
    let wh1 = hitCapsule(ro, rd, vec3f(12.5, 3.6, -43.8), vec3f(12.5, 3.6, -44.6), 3.4);
    if (wh1.x < h.t) { h.t = wh1.x; h.n = wh1.yzw; h.albedo = vec3f(0.08, 0.08, 0.09); h.rough = 0.72; h.mat = 6u; }

    // Wooden crate on left-mid.
    let woodBox = hitBox(ro, rd, vec3f(-26.0, 0.0, -64.0), vec3f(-14.0, 11.0, -54.0));
    if (woodBox.x < h.t) { h.t = woodBox.x; h.n = woodBox.yzw; h.albedo = vec3f(0.44, 0.30, 0.16); h.rough = 0.78; h.mat = 3u; }

    // Visible character standing in alley at (-7, 0..17, -54) (realistic 2.3-cell torso half-width inside 4.1-cell thermal emitter).
    let ch1 = hitCapsule(ro, rd, vec3f(-7.0, 2.5, -54.0), vec3f(-7.0, 15.8, -54.0), 2.3);
    if (ch1.x < h.t) { h.t = ch1.x; h.n = ch1.yzw; h.albedo = vec3f(0.12, 0.13, 0.16); h.rough = 0.76; h.mat = 5u; }

    // Second character at (4.5, 0..17, -60).
    let ch2 = hitCapsule(ro, rd, vec3f(4.5, 2.5, -60.0), vec3f(4.5, 15.8, -60.0), 2.1);
    if (ch2.x < h.t) { h.t = ch2.x; h.n = ch2.yzw; h.albedo = vec3f(0.14, 0.15, 0.18); h.rough = 0.76; h.mat = 5u; }

    // Streetlight glowing globe overhead in night scenes (gives nice bokeh discs in ADS!).
    let lamp = hitCapsule(ro, rd, vec3f(-28.0, 36.0, -82.0), vec3f(-24.0, 36.0, -82.0), 1.6);
    if (lamp.x < h.t) { h.t = lamp.x; h.n = lamp.yzw; h.albedo = vec3f(1.0); h.rough = 0.1; h.mat = 2u; h.emissive = vec3f(6.0, 4.4, 2.4); }
    let lamp2 = hitCapsule(ro, rd, vec3f(24.0, 34.0, -92.0), vec3f(28.0, 34.0, -92.0), 1.6);
    if (lamp2.x < h.t) { h.t = lamp2.x; h.n = lamp2.yzw; h.albedo = vec3f(1.0); h.rough = 0.1; h.mat = 2u; h.emissive = vec3f(5.5, 3.8, 2.2); }
  }
  return h;
}

@fragment fn fs(in: VOut) -> FOut {
  let uv = in.pos.xy / sc.dims.xy;
  let aspect = sc.dims.x / max(sc.dims.y, 1.0);
  let ndc = vec2f(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0);
  let rayRaw = sc.camFwd.xyz + sc.camRight.xyz * (ndc.x * aspect * sc.camFwd.w) + sc.camUp.xyz * (ndc.y * sc.camFwd.w);
  let rayLen = length(rayRaw);
  let rd = rayRaw / max(rayLen, 1e-6);
  let ro = sc.camEye.xyz;
  let night = sc.dims.z;
  let mode = u32(sc.dims.w + 0.5);

  let hit = sceneHit(ro, rd, mode);
  var out: FOut;
  if (hit.t >= 1e8) {
    let skyDay = mix(vec3f(0.45, 0.64, 0.88), vec3f(0.18, 0.34, 0.64), clamp(rd.y * 2.0, 0.0, 1.0));
    let skyNight = mix(vec3f(0.015, 0.025, 0.055), vec3f(0.008, 0.014, 0.032), clamp(rd.y * 2.0, 0.0, 1.0));
    out.color = vec4f(mix(skyDay, skyNight, night), 1.0);
    out.depth = 0.0;
    return out;
  }

  let worldPos = ro + rd * hit.t;
  let forwardZ = dot(worldPos - ro, sc.camFwd.xyz);
  out.depth = ${NEAR.toFixed(6)} / max(forwardZ, 0.1);

  var albedo = hit.albedo;
  var rough = hit.rough;
  var emissive = hit.emissive;

  // Apply REAL DECAL_WGSL!
  let relPos = worldPos - ro;
  let faceIdx = faceIndexOf(hit.n);
  let dEval = evalDecals(relPos, faceIdx, hit.n, 0.04);
  if (dEval.alpha > 0.001) {
    albedo = mix(albedo, dEval.albedo, dEval.alpha);
    rough = mix(rough, dEval.rough, dEval.roughWeight);
  }
  emissive += dEval.emissive;

  let sunDir = normalize(sc.sunTime.xyz);
  let ndl = max(0.0, dot(hit.n, sunDir));
  let dayLight = mix(vec3f(1.45, 1.38, 1.24), vec3f(0.03, 0.045, 0.085), night);
  let ambLight = mix(vec3f(0.32, 0.38, 0.48), vec3f(0.018, 0.026, 0.048), night);
  var lit = albedo * (ambLight + dayLight * ndl);

  // Specular highlight for steel/wet surfaces.
  let halfV = normalize(sunDir - rd);
  let specPow = mix(48.0, 6.0, rough);
  let spec = pow(max(0.0, dot(hit.n, halfV)), specPow) * (1.0 - rough) * (1.0 - night * 0.85);
  lit += vec3f(spec * 0.45);

  // Dynamic 2-frame muzzle-flash bounce light illuminating walls and shooter!
  if (sc.muzzleLight.w > 0.01) {
    let toL = sc.muzzleLight.xyz - worldPos;
    let dL = length(toL);
    let atten = 1.0 / (1.0 + dL * dL * 0.0045);
    let ndm = max(0.0, dot(hit.n, toL / max(dL, 0.01)));
    let muzzleCol = vec3f(1.0, 0.62, 0.22) * sc.muzzleLight.w;
    lit += albedo * muzzleCol * (atten * (0.28 + 0.72 * ndm));
  }

  out.color = vec4f(lit + emissive, 1.0);
  return out;
}
`

    const sceneMod = await shader(device, 'combat-v4-scene', SCENE_WGSL)
    const sceneBgl = device.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
        { binding: 1, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
      ],
    })
    const SCENE_FMT = 'rgba16float'
    const scenePipe = device.createRenderPipeline({
      layout: device.createPipelineLayout({ bindGroupLayouts: [sceneBgl] }),
      vertex: { module: sceneMod, entryPoint: 'vs' },
      fragment: { module: sceneMod, entryPoint: 'fs', targets: [{ format: SCENE_FMT }] },
      depthStencil: { format: DEPTH, depthWriteEnabled: true, depthCompare: 'always' },
    })

    const sceneUbo = device.createBuffer({ size: 112, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
    const decalBuf = device.createBuffer({ size: DECALS_BUFFER_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
    const sceneBg = device.createBindGroup({
      layout: sceneBgl,
      entries: [
        { binding: 0, resource: { buffer: sceneUbo } },
        { binding: 1, resource: { buffer: decalBuf } },
      ],
    })

    const sceneTarget = offscreen(gpu, [W, H], SCENE_FMT)
    const sdrTex = device.createTexture({
      size: [W, H],
      format: gpu.format,
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
    })
    const sdrView = sdrTex.createView()

    const blit = await glow(gpu, { autoExposure: false })
    const optics = createCombatOptics(device)
    await optics.whenReady()
    const ring = new DecalRingBuffer(64)
    const smoke = await createPuffs(device, SCENE_FMT)

    const makeView = (eye, target, tanHalf = 0.56) => {
      const fx = target[0] - eye[0], fy = target[1] - eye[1], fz = target[2] - eye[2]
      const fl = Math.hypot(fx, fy, fz) || 1
      const forward = [fx / fl, fy / fl, fz / fl]
      const rx = -forward[2], ry = 0, rz = forward[0]
      const rl = Math.hypot(rx, ry, rz) || 1
      const right = [rx / rl, ry / rl, rz / rl]
      const up = [
        right[1] * forward[2] - right[2] * forward[1],
        right[2] * forward[0] - right[0] * forward[2],
        right[0] * forward[1] - right[1] * forward[0],
      ]
      return { eye: [...eye], forward, right, up, tanHalf }
    }

    const sceneScratch = new Float32Array(28)
    const renderScene = (enc, view, mode, night, muzzlePos = [0, 0, 0], muzzlePower = 0, time = 1.0) => {
      const packed = ring.pack(view.eye, 0, time)
      device.queue.writeBuffer(decalBuf, 0, ring.stagingBuffer, 0, packed.byteLength)
      sceneScratch[0] = W; sceneScratch[1] = H; sceneScratch[2] = night; sceneScratch[3] = mode
      sceneScratch[4] = view.eye[0]; sceneScratch[5] = view.eye[1]; sceneScratch[6] = view.eye[2]; sceneScratch[7] = 0
      sceneScratch[8] = view.right[0]; sceneScratch[9] = view.right[1]; sceneScratch[10] = view.right[2]; sceneScratch[11] = 0
      sceneScratch[12] = view.up[0]; sceneScratch[13] = view.up[1]; sceneScratch[14] = view.up[2]; sceneScratch[15] = 0
      sceneScratch[16] = view.forward[0]; sceneScratch[17] = view.forward[1]; sceneScratch[18] = view.forward[2]; sceneScratch[19] = view.tanHalf
      sceneScratch[20] = muzzlePos[0]; sceneScratch[21] = muzzlePos[1]; sceneScratch[22] = muzzlePos[2]; sceneScratch[23] = muzzlePower
      sceneScratch[24] = 0.52; sceneScratch[25] = 0.72; sceneScratch[26] = 0.45; sceneScratch[27] = time
      device.queue.writeBuffer(sceneUbo, 0, sceneScratch)
      const pass = enc.beginRenderPass({
        colorAttachments: [{ view: sceneTarget.color, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 1] }],
        depthStencilAttachment: { view: sceneTarget.depth, depthLoadOp: 'clear', depthStoreOp: 'store', depthClearValue: 0 },
      })
      pass.setPipeline(scenePipe)
      pass.setBindGroup(0, sceneBg)
      pass.draw(3)
      pass.end()
    }

    const regionMean = (rgba, w, h, x0, y0, x1, y1) => {
      let r = 0, g = 0, b = 0, n = 0
      const ix0 = Math.max(0, Math.floor(x0)), ix1 = Math.min(w, Math.ceil(x1))
      const iy0 = Math.max(0, Math.floor(y0)), iy1 = Math.min(h, Math.ceil(y1))
      for (let y = iy0; y < iy1; y++) {
        for (let x = ix0; x < ix1; x++) {
          const o = (y * w + x) * 4
          r += rgba[o]; g += rgba[o + 1]; b += rgba[o + 2]; n++
        }
      }
      const inv = 1 / Math.max(1, n)
      const mr = r * inv, mg = g * inv, mb = b * inv
      return { r: mr, g: mg, b: mb, lum: 0.2126 * mr + 0.7152 * mg + 0.0722 * mb }
    }

    const shots = {}
    const alleyView = makeView([0, 14, 0], [0, 10, -60], 0.56)

    // ════════════════════════════════════════════════════════════════════════
    // 1. ZERO IDLE OVERHEAD & LAZY INSTANTIATION
    // ════════════════════════════════════════════════════════════════════════
    const idleInput = {
      view: alleyView,
      time: 1.0,
      depth: sceneTarget.depth,
      depthSize: [W, H],
      night: 0,
      adsBokeh: 0,
      thermalMode: 'off',
      reticle: null,
      ambientRim: 0,
      hitPulse: 0,
      suppression: 0,
      reducedFlash: false,
      wakes: [],
      wakeCount: 0,
      emitters: [],
      emitterCount: 0,
    }
    const idleActiveNull = isCombatOpticsActive(null)
    const idleActiveObj = isCombatOpticsActive(idleInput)
    {
      const enc = device.createCommandEncoder()
      renderScene(enc, alleyView, 0, 0)
      const outIdle = optics.apply(enc, sceneTarget, idleInput)
      blit(enc, outIdle, sdrView, 0, 0, [1.25, 0.35], 0, [1, 1, 1], 0, 0, null, null, null, null, 1, 1, 0, 0, undefined, null)
      device.queue.submit([enc.finish()])
      await device.queue.onSubmittedWorkDone()
      var idleSameSrc = outIdle === sceneTarget
    }
    const idleStats = optics.stats()
    const glowIdleStats = blit.combatOpticsStats()

    // ════════════════════════════════════════════════════════════════════════
    // 2. COOLING METAL SLAG MONOTONICITY & MATERIAL-AWARE IMPACT DECALS (GPU)
    // ════════════════════════════════════════════════════════════════════════
    const cpuSlagCurve = [0, 0.25, 0.75, 1.5, 3.0, 6.0].map((t) => coolingSlagIntensity(3.2, 0.55, t))
    const cpuSlagMonotonic = cpuSlagCurve.every((v, i) => i === 0 || v < cpuSlagCurve[i - 1])
    const cpuBbHot = slagBlackbodyRgb(0.95)
    const cpuBbCool = slagBlackbodyRgb(0.25)

    const decalView = makeView([0, 8.5, 22], [0, 8.5, 0], 0.52)
    const stepDecalsBy = (sec) => {
      let left = sec
      while (left > 1e-6) {
        const h = Math.min(0.05, left)
        ring.step(h, 0)
        left -= h
      }
    }
    const slagTimes = [0.0, 0.6, 1.8, 4.5]
    const gpuSlagLums = []
    ring.clear()
    ring.addMetalSlag([0, 8.5, 0], [0, 0, 1], 3.4, 3.4, 0.65)
    let curT = 0
    for (let si = 0; si < slagTimes.length; si++) {
      const dt = slagTimes[si] - curT
      if (dt > 0) stepDecalsBy(dt)
      curT = slagTimes[si]
      const enc = device.createCommandEncoder()
      renderScene(enc, decalView, 1, 0.85, [0, 0, 0], 0, 1.0 + curT)
      device.queue.submit([enc.finish()])
      await device.queue.onSubmittedWorkDone()
      const px = await readRgba16f(sceneTarget.texture, W, H)
      gpuSlagLums.push(regionMean(px, W, H, W * 0.46, H * 0.44, W * 0.54, H * 0.56).lum)
    }
    const gpuSlagMonotonic = gpuSlagLums.every((v, i) => i === 0 || v < gpuSlagLums[i - 1])

    // Render all 3 impact decal materials side by side for visual & metric verification!
    ring.clear()
    // Left slab: concrete spall (plus 2nd overlapping chip to highlight 10 cm fresh voxel edge contrast)
    ring.addConcreteSpall([-15.0, 9.2, 0], [0, 0, 1], 3.4, 1.0)
    ring.addConcreteSpall([-12.4, 6.6, 0], [0, 0, 1], 2.5, 0.95)
    // Center slab: cooled metal slag (upper, aged 2.4 s -> deep cherry-orange) + fresh blazing slag (lower)
    ring.addMetalSlag([0.0, 11.4, 0], [0, 0, 1], 3.1, 2.25, 0.68)
    stepDecalsBy(2.4)
    ring.addMetalSlag([0.0, 5.6, 0], [0, 0, 1], 3.1, 2.25, 0.68)
    // Right slab: splintered wood (vertical grain)
    ring.addWoodSplinter([15.0, 9.4, 0], [0, 0, 1], 3.5, [0, 1, 0])
    ring.addWoodSplinter([13.2, 6.2, 0], [0, 0, 1], 2.6, [0, 1, 0])
    {
      const enc = device.createCommandEncoder()
      renderScene(enc, decalView, 1, 0.22, [0, 0, 0], 0, 2.0)
      blit(enc, sceneTarget, sdrView, 0, 0, [1.22, 0.32], 0.22)
      device.queue.submit([enc.finish()])
      await device.queue.onSubmittedWorkDone()
      const px = await readRgba16f(sceneTarget.texture, W, H)
      var concMean = regionMean(px, W, H, W * 0.14, H * 0.36, W * 0.28, H * 0.64)
      var slagHotMean = regionMean(px, W, H, W * 0.46, H * 0.56, W * 0.54, H * 0.68)
      var slagCoolMean = regionMean(px, W, H, W * 0.46, H * 0.30, W * 0.54, H * 0.42)
      var woodMean = regionMean(px, W, H, W * 0.72, H * 0.36, W * 0.86, H * 0.64)
      if (wantShots) shots['03-impact-decals-closeup.png'] = await readRgba8Png(sdrTex, W, H)
    }

    // Regression test for world-locked 10 cm fresh-fracture voxel edges (Finding #1):
    // Sample the same concrete-spall world point from two camera eye positions differing by a sub-cell offset (+0.47, +0.33).
    ring.clear()
    ring.addConcreteSpall([0.0, 8.5, 0], [0, 0, 1], 3.6, 1.0)
    const lockViewA = makeView([0.0, 8.5, 18.0], [0.0, 8.5, 0.0], 0.45)
    const lockViewB = makeView([0.47, 8.83, 18.0], [0.47, 8.83, 0.0], 0.45)
    {
      const enc = device.createCommandEncoder()
      renderScene(enc, lockViewA, 1, 0.15, [0, 0, 0], 0, 2.0)
      device.queue.submit([enc.finish()])
      await device.queue.onSubmittedWorkDone()
      var lockPxA = await readRgba16f(sceneTarget.texture, W, H)
    }
    {
      const enc = device.createCommandEncoder()
      renderScene(enc, lockViewB, 1, 0.15, [0, 0, 0], 0, 2.0)
      device.queue.submit([enc.finish()])
      await device.queue.onSubmittedWorkDone()
      var lockPxB = await readRgba16f(sceneTarget.texture, W, H)
    }
    const sampleWorldPt = (px, vw, wx, wy, wz) => {
      const dx = wx - vw.eye[0], dy = wy - vw.eye[1], dz = wz - vw.eye[2]
      const z = dx * vw.forward[0] + dy * vw.forward[1] + dz * vw.forward[2]
      const x = dx * vw.right[0] + dy * vw.right[1] + dz * vw.right[2]
      const y = dx * vw.up[0] + dy * vw.up[1] + dz * vw.up[2]
      const aspect = W / H
      const u = 0.5 + 0.5 * (x / (z * vw.tanHalf * aspect))
      const v = 0.5 - 0.5 * (y / (z * vw.tanHalf))
      const ix = Math.max(0, Math.min(W - 1, Math.round(u * W)))
      const iy = Math.max(0, Math.min(H - 1, Math.round(v * H)))
      const o = (iy * W + ix) * 4
      return 0.2126 * px[o] + 0.7152 * px[o + 1] + 0.0722 * px[o + 2]
    }
    const worldEdgeLumA = sampleWorldPt(lockPxA, lockViewA, 1.0, 9.0, 0.0)
    const worldEdgeLumB = sampleWorldPt(lockPxB, lockViewB, 1.0, 9.0, 0.0)
    const voxelEdgeDrift = Math.abs(worldEdgeLumA - worldEdgeLumB)

    // ════════════════════════════════════════════════════════════════════════
    // 3. SOFT DEPTH-FADE CONTINUITY & FORWARD-SCATTERING COMBAT SMOKE (CPU + GPU)
    // ════════════════════════════════════════════════════════════════════════
    const fade0 = evalSoftDepthFade(0, 6.0)
    const fadeEps = evalSoftDepthFade(0.05, 6.0)
    const fadeMid = evalSoftDepthFade(3.0, 6.0)
    const fadeFull = evalSoftDepthFade(6.0, 6.0)
    const fadeSamples = Array.from({ length: 25 }, (_, i) => evalSoftDepthFade((i / 24) * 6.0, 6.0))
    const fadeMonotonic = fadeSamples.every((v, i) => i === 0 || v >= fadeSamples[i - 1])
    // C1 derivative at 0+: f(0.05) / 0.05 should be very small (< 0.05) because cubic Hermite has f'(0)=0.
    const fadeZeroSlope = fadeEps / 0.05 < 0.05

    // Render GPU Puffs intersecting the cover barrier (z = -34) to verify smooth depth fade + forward scattering!
    ring.clear()
    smoke.clear()
    smoke.light([0.55, 0.65, -0.52], 1.0, 1.0) // backlit sun from ahead so forward scattering lights cloud rim
    const baseEnc = device.createCommandEncoder()
    renderScene(baseEnc, alleyView, 0, 0)
    device.queue.submit([baseEnc.finish()])
    await device.queue.onSubmittedWorkDone()
    const bgPx = await readRgba16f(sceneTarget.texture, W, H)

    // Spawn thick concrete impact smoke cloud intersecting the cover edge at (-8, 10, -34.5).
    smoke.combatImpactDust([-8, 10, -34.0], [0, 0, 1], 3, 2)
    smoke.combatImpactDust([-8, 10, -34.0], [0, 0, 1], 3, 2)
    smoke.step(0.18)
    {
      const enc = device.createCommandEncoder()
      renderScene(enc, alleyView, 0, 0)
      smoke.draw(enc, sceneTarget, alleyView)
      device.queue.submit([enc.finish()])
      await device.queue.onSubmittedWorkDone()
    }
    const smokePx = await readRgba16f(sceneTarget.texture, W, H)
    // Measure max single-pixel delta of smoke contribution across the intersection line (eliminates hard clipping seam).
    let maxSmokeDelta = 0
    let maxAdjacentJump = 0
    for (const yFrac of [0.54, 0.58, 0.62]) {
      const seamY = Math.floor(H * yFrac)
      let prevDelta = 0
      for (let x = Math.floor(W * 0.30); x < Math.floor(W * 0.52); x++) {
        const o = (seamY * W + x) * 4
        const d = Math.abs(smokePx[o] - bgPx[o]) + Math.abs(smokePx[o + 1] - bgPx[o + 1]) + Math.abs(smokePx[o + 2] - bgPx[o + 2])
        if (d > maxSmokeDelta) maxSmokeDelta = d
        if (x > Math.floor(W * 0.30)) {
          const jump = Math.abs(d - prevDelta)
          if (jump > maxAdjacentJump) maxAdjacentJump = jump
        }
        prevDelta = d
      }
    }

    // ════════════════════════════════════════════════════════════════════════
    // 4. BALLISTICS: TRACERS, WAKES, BARREL HEAT & 2-FRAME MUZZLE BOUNCE LIGHT
    // ════════════════════════════════════════════════════════════════════════
    const combat = await createCombatTools(device, SCENE_FMT, {
      raycast: (from, dir, reach) => ({
        pos: [from[0] + dir[0] * 38, from[1] + dir[1] * 38, from[2] + dir[2] * 38],
        normal: [0, 0, 1],
        dist: Math.min(reach, 38),
        bodyId: 0,
        material: 3,
      }),
      groundAt: () => 0,
    })
    combat.select('ak47')
    const emittedLights = []
    const mockSink = {
      dark: 1,
      addPoint(x, y, z, r, g, b, range) {
        emittedLights.push({ x, y, z, r, g, b, range })
      },
    }
    // Single shot -> time-enveloped ~2-frame (36 ms) bounce light: strong at t=0, decayed at t=17 ms, 0 at t=45 ms!
    combat.primary(alleyView.eye, alleyView.forward, true)
    combat.primary(alleyView.eye, alleyView.forward, false)
    combat.emitLights(mockSink)
    const f1Count = emittedLights.length
    const f1Power = emittedLights[0]?.r ?? 0
    emittedLights.length = 0
    combat.update(0.017, alleyView.eye, alleyView.forward)
    combat.emitLights(mockSink)
    const f2Count = emittedLights.length
    const f2Power = emittedLights[0]?.r ?? 0
    emittedLights.length = 0
    combat.update(0.025, alleyView.eye, alleyView.forward)
    combat.emitLights(mockSink)
    const f3Count = emittedLights.length

    // Rapid follow-up shots within 0.34 s -> flat 0%-ripple steady glow (1 light, < 0.5x first shot, no 10 Hz flicker).
    combat.update(0.08, alleyView.eye, alleyView.forward)
    combat.primary(alleyView.eye, alleyView.forward, true)
    combat.primary(alleyView.eye, alleyView.forward, false)
    combat.emitLights(mockSink)
    const rapidPower = emittedLights[0]?.r ?? 0
    const rapidCount1 = emittedLights.length
    emittedLights.length = 0
    // Mid-burst (0.10 s later, right before the next 10 rounds/s shot): steady plateau must have 0% ripple!
    combat.update(0.10, alleyView.eye, alleyView.forward)
    combat.emitLights(mockSink)
    const rapidPowerMid = emittedLights[0]?.r ?? 0
    emittedLights.length = 0
    // Second rapid shot sustains the SAME steady glow (still 1 continuous light, not stacking).
    combat.primary(alleyView.eye, alleyView.forward, true)
    combat.primary(alleyView.eye, alleyView.forward, false)
    combat.emitLights(mockSink)
    const rapidCount2 = emittedLights.length
    emittedLights.length = 0
    // After trigger release, glow fades smoothly past plateau (2 x 0.10 s = 0.20 s; combat.update clamps dt <= 0.10 s)
    // and reaches 0 cleanly after MUZZLE_AUTO_HOLD_SEC (0.26 s).
    combat.update(0.10, alleyView.eye, alleyView.forward)
    combat.update(0.10, alleyView.eye, alleyView.forward)
    combat.emitLights(mockSink)
    const rapidFadeTail = emittedLights[0]?.r ?? 0
    emittedLights.length = 0
    combat.update(0.08, alleyView.eye, alleyView.forward)
    combat.emitLights(mockSink)
    const rapidAfterFade = emittedLights.length
    emittedLights.length = 0

    // Reduced-flash mode suppresses dynamic muzzle bounce lights completely (0 emitted).
    combat.setReducedFlash(true)
    combat.update(0.5, alleyView.eye, alleyView.forward)
    combat.primary(alleyView.eye, alleyView.forward, true)
    combat.primary(alleyView.eye, alleyView.forward, false)
    combat.emitLights(mockSink)
    const reducedMuzzleLights = emittedLights.length
    combat.setReducedFlash(false)

    // Sustained burst builds barrelHeat > 0.22 and populates opticsFeed wakes.
    combat.update(0.4, alleyView.eye, alleyView.forward)
    combat.primary(alleyView.eye, alleyView.forward, true)
    for (let i = 0; i < 6; i++) combat.update(0.11, alleyView.eye, alleyView.forward)
    combat.primary(alleyView.eye, alleyView.forward, false)
    const feedAfterBurst = combat.opticsFeed(alleyView.eye, alleyView.forward)
    const barrelHeatAfterBurst = feedAfterBurst.barrelHeat
    const wakesAfterBurst = feedAfterBurst.wakes.length

    // WCAG hit-pulse safety gate checks.
    const safeNorm1 = clampHitPulseForSafety(0.95, 0.6, false, 10.0, 0.0)
    const safeNormRapid = clampHitPulseForSafety(0.95, 0.6, false, 10.12, safeNorm1.nextLastFlashAt)
    const safeReduced = clampHitPulseForSafety(0.95, 0.6, true, 12.0, 0.0)

    // Capture 01: Daylight Firefight (HDR tracers + wakes + barrel shimmer + material impacts + soft smoke)
    if (wantShots) {
      ring.clear()
      ring.addConcreteSpall([-6.0, 8.2, -34.0], [0, 0, 1], 2.8, 1.0)
      ring.addMetalSlag([15.5, 7.6, -44.0], [0, 0, 1], 2.9, 3.6, 0.4)
      ring.addWoodSplinter([-19.5, 6.4, -54.0], [0, 0, 1], 2.8, [0, 1, 0])
      smoke.clear()
      smoke.light([0.52, 0.72, 0.45], 1.0, 1.0)
      smoke.combatImpactDust([-6.0, 8.2, -34.0], [0, 0, 1], 3, 2)
      smoke.combatImpactDust([15.5, 7.6, -44.0], [0, 0, 1], 9, 2)
      smoke.step(0.14)
      combat.clear()
      combat.select('ak47')
      // Fire 3 dramatic cross-alley bursts so live HDR comet tracers + swirling wakes streak across mid-frame.
      const shotSpecs = [
        { from: [12.0, 9.5, -10.0], dir: [-0.50, -0.04, -0.865] },
        { from: [-10.0, 10.5, -12.0], dir: [0.62, -0.07, -0.78] },
        { from: [6.0, 11.2, -8.0], dir: [-0.26, -0.02, -0.965] },
      ]
      for (const s of shotSpecs) {
        combat.primary(s.from, s.dir, true)
        combat.primary(s.from, s.dir, false)
        combat.update(0.02, alleyView.eye, alleyView.forward)
      }
      const dayFeed = combat.opticsFeed(alleyView.eye, alleyView.forward)
      const dayWakes = dayFeed.wakes.map((w) => ({
        ax: w.a[0], ay: w.a[1], az: w.a[2],
        bx: w.b[0], by: w.b[1], bz: w.b[2],
        radius: w.radius, heat: w.strength,
      }))
      const enc = device.createCommandEncoder()
      renderScene(enc, alleyView, 0, 0.0, [2.0, 12.5, -6.0], 1.8, 1.2)
      smoke.draw(enc, sceneTarget, alleyView)
      if (combat.prepare(sceneTarget, alleyView, 1.2)) {
        const cp = enc.beginRenderPass({ colorAttachments: [{ view: sceneTarget.color, loadOp: 'load', storeOp: 'store' }] })
        combat.record(cp, false)
        cp.end()
      }
      const dayOpt = optics.apply(enc, sceneTarget, {
        view: alleyView,
        time: 1.2,
        depth: sceneTarget.depth,
        depthSize: [W, H],
        night: 0,
        adsBokeh: 0,
        thermalMode: 'off',
        reticle: { pos: [-6.0, 8.2, -34.0], normal: [0, 0, 1], aimDir: [-0.12, -0.10, -0.98], radius: 1.8 },
        ambientRim: 0,
        hitPulse: 0,
        suppression: 0,
        reducedFlash: false,
        wakes: dayWakes,
        wakeCount: dayWakes.length,
        emitters: [],
        emitterCount: 0,
      })
      blit(enc, dayOpt, sdrView, 0, 0, [1.25, 0.35], 0)
      device.queue.submit([enc.finish()])
      await device.queue.onSubmittedWorkDone()
      shots['01-daylight-firefight.png'] = await readRgba8Png(sdrTex, W, H)
    }

    // ════════════════════════════════════════════════════════════════════════
    // 5. WORLD-SURFACE-CONFORMING PROJECTED RETICLE & ADS HALF-RES BOKEH (GPU)
    // ════════════════════════════════════════════════════════════════════════
    // Aim right at the 3D cover edge at (0.2, 10.0, -34.0): left side is near cover (z=-34), right side steps back to far wall (z=-70)!
    const stepView = makeView([0.2, 10.5, 0], [0.2, 9.5, -34], 0.50)
    ring.clear()
    // Baseline (no optics)
    {
      const enc = device.createCommandEncoder()
      renderScene(enc, stepView, 2, 0.35)
      device.queue.submit([enc.finish()])
      await device.queue.onSubmittedWorkDone()
    }
    const baseStepPx = await readRgba16f(sceneTarget.texture, W, H)

    // With projected reticle centered right on the cover corner step (0.2, 9.5, -34.0)
    const reticleInput = {
      view: stepView,
      time: 2.0,
      depth: sceneTarget.depth,
      depthSize: [W, H],
      night: 0.35,
      adsBokeh: 0.85,
      adsFocusDepth: 34.0,
      thermalMode: 'off',
      reticle: {
        pos: [0.2, 9.5, -34.0],
        normal: [0, 0, 1],
        aimDir: stepView.forward,
        radius: 2.8,
        color: [0.20, 1.15, 0.72],
      },
      ambientRim: 0,
      hitPulse: 0.65,
      hitAngleRad: 0.0, // incoming fire from right edge
      suppression: 0.38,
      reducedFlash: false,
      wakes: [],
      wakeCount: 0,
      emitters: [],
      emitterCount: 0,
    }
    let adsOutSrc = sceneTarget
    {
      const enc = device.createCommandEncoder()
      renderScene(enc, stepView, 2, 0.35)
      adsOutSrc = optics.apply(enc, sceneTarget, reticleInput)
      blit(enc, adsOutSrc, sdrView, 0, 0, [1.22, 0.34], 0.35)
      device.queue.submit([enc.finish()])
      await device.queue.onSubmittedWorkDone()
    }
    const adsStats = { ...optics.stats() }
    const adsPx = await readRgba16f(adsOutSrc.texture, W, H)
    if (wantShots) shots['04-ads-bokeh-reticle-hitpulse.png'] = await readRgba8Png(sdrTex, W, H)

    // Measure projected reticle green-channel lift on BOTH sides of the 3D step (left = near cover, right = far wall)
    let nearStepLift = 0, farStepLift = 0
    const cy = Math.floor(H * 0.5)
    for (let dy = -60; dy <= 60; dy++) {
      for (let dx = -90; dx <= -4; dx++) {
        const o = ((cy + dy) * W + (Math.floor(W * 0.5) + dx)) * 4
        nearStepLift = Math.max(nearStepLift, adsPx[o + 1] - baseStepPx[o + 1])
      }
      for (let dx = 4; dx <= 90; dx++) {
        const o = ((cy + dy) * W + (Math.floor(W * 0.5) + dx)) * 4
        farStepLift = Math.max(farStepLift, adsPx[o + 1] - baseStepPx[o + 1])
      }
    }
    // Verify foreground occluder cut-off (Finding #9): when reticle targets the FAR wall (z=-70),
    // the near concrete cover (z=-34, along = -36 << 0) must NOT receive a doubled projected ring!
    let farTargetNearCoverLift = 0
    {
      const enc = device.createCommandEncoder()
      renderScene(enc, stepView, 2, 0.35)
      const farRetOut = optics.apply(enc, sceneTarget, {
        ...reticleInput,
        adsBokeh: 0,
        hitPulse: 0,
        suppression: 0,
        reticle: {
          pos: [0.2, 9.5, -70.0],
          normal: [0, 0, 1],
          aimDir: stepView.forward,
          radius: 2.8,
          color: [0.20, 1.15, 0.72],
        },
      })
      device.queue.submit([enc.finish()])
      await device.queue.onSubmittedWorkDone()
      const farRetPx = await readRgba16f(farRetOut.texture, W, H)
      for (let dy = -60; dy <= 60; dy++) {
        for (let dx = -90; dx <= -6; dx++) {
          const o = ((cy + dy) * W + (Math.floor(W * 0.5) + dx)) * 4
          farTargetNearCoverLift = Math.max(farTargetNearCoverLift, farRetPx[o + 1] - baseStepPx[o + 1])
        }
      }
    }
    // Verify directional hit pulse lights up right outer edge significantly more than left edge & leaves center clear.
    const hitRightEdge = regionMean(adsPx, W, H, W * 0.90, H * 0.40, W * 0.99, H * 0.60)
    const hitLeftEdge = regionMean(adsPx, W, H, W * 0.01, H * 0.40, W * 0.10, H * 0.60)
    const baseRightEdge = regionMean(baseStepPx, W, H, W * 0.90, H * 0.40, W * 0.99, H * 0.60)

    // ════════════════════════════════════════════════════════════════════════
    // 6. SUBTLE AMBIENT CHARACTER RIM LIGHT IN DARK ALLEYS (GPU) + NIGHT SHOT
    // ════════════════════════════════════════════════════════════════════════
    const charEmitters = [
      { ax: -7.0, ay: 2.5, az: -54.0, bx: -7.0, by: 15.8, bz: -54.0, radius: 4.1, heat: 0.78, kind: THERMAL_KIND_CHARACTER },
      { ax: 4.5, ay: 2.5, az: -60.0, bx: 4.5, by: 15.8, bz: -60.0, radius: 3.9, heat: 0.75, kind: THERMAL_KIND_CHARACTER },
    ]
    {
      const enc = device.createCommandEncoder()
      renderScene(enc, alleyView, 3, 1.0)
      device.queue.submit([enc.finish()])
      await device.queue.onSubmittedWorkDone()
    }
    const nightBasePx = await readRgba16f(sceneTarget.texture, W, H)

    let nightRimSrc = sceneTarget
    {
      const enc = device.createCommandEncoder()
      renderScene(enc, alleyView, 3, 1.0)
      nightRimSrc = optics.apply(enc, sceneTarget, {
        view: alleyView,
        time: 3.0,
        depth: sceneTarget.depth,
        depthSize: [W, H],
        night: 1.0,
        adsBokeh: 0,
        thermalMode: 'off',
        reticle: null,
        ambientRim: 0.85,
        hitPulse: 0,
        suppression: 0,
        reducedFlash: false,
        wakes: [],
        wakeCount: 0,
        emitters: charEmitters,
        emitterCount: charEmitters.length,
      })
      device.queue.submit([enc.finish()])
      await device.queue.onSubmittedWorkDone()
    }
    const nightRimPx = await readRgba16f(nightRimSrc.texture, W, H)
    // Measure max cool-blue rim lift along character #1's silhouette region (left-center alley).
    let maxNightRimLift = 0
    for (let y = Math.floor(H * 0.34); y < Math.floor(H * 0.64); y++) {
      for (let x = Math.floor(W * 0.34); x < Math.floor(W * 0.48); x++) {
        const o = (y * W + x) * 4
        const lift = nightRimPx[o + 2] - nightBasePx[o + 2]
        if (lift > maxNightRimLift) maxNightRimLift = lift
      }
    }

    // Capture 02: Night Alley Firefight (2-frame warm muzzle bounce light + dark-alley character rim + tracers + glowing slag)
    if (wantShots) {
      ring.clear()
      ring.addMetalSlag([15.0, 8.0, -44.0], [0, 0, 1], 3.2, 3.8, 0.35)
      ring.addConcreteSpall([-6.0, 9.0, -34.0], [0, 0, 1], 2.8, 1.0)
      smoke.clear()
      smoke.light([0.3, 0.5, 0.8], 0.12, 0.2)
      smoke.combatImpactDust([15.0, 8.0, -44.0], [0, 0, 1], 9, 2)
      smoke.step(0.12)
      combat.clear()
      combat.select('ak47')
      combat.primary([-8.0, 10.2, -10.0], [0.58, -0.05, -0.81], true)
      combat.primary([-8.0, 10.2, -10.0], [0.58, -0.05, -0.81], false)
      combat.update(0.02, alleyView.eye, alleyView.forward)
      combat.primary([9.0, 10.8, -12.0], [-0.46, -0.03, -0.885], true)
      combat.primary([9.0, 10.8, -12.0], [-0.46, -0.03, -0.885], false)
      combat.update(0.015, alleyView.eye, alleyView.forward)
      const enc = device.createCommandEncoder()
      renderScene(enc, alleyView, 3, 1.0, [2.0, 11.5, -14.0], 7.5, 3.2)
      smoke.draw(enc, sceneTarget, alleyView)
      if (combat.prepare(sceneTarget, alleyView, 3.2)) {
        const cp = enc.beginRenderPass({ colorAttachments: [{ view: sceneTarget.color, loadOp: 'load', storeOp: 'store' }] })
        combat.record(cp, false)
        cp.end()
      }
      const nightOut = optics.apply(enc, sceneTarget, {
        view: alleyView,
        time: 3.2,
        depth: sceneTarget.depth,
        depthSize: [W, H],
        night: 1.0,
        adsBokeh: 0,
        thermalMode: 'off',
        reticle: null,
        ambientRim: 0.90,
        hitPulse: 0,
        suppression: 0,
        reducedFlash: false,
        wakes: [],
        wakeCount: 0,
        emitters: charEmitters,
        emitterCount: charEmitters.length,
      })
      blit(enc, nightOut, sdrView, 0, 0, [1.22, 0.34], 1.0)
      device.queue.submit([enc.finish()])
      await device.queue.onSubmittedWorkDone()
      shots['02-night-firefight.png'] = await readRgba8Png(sdrTex, W, H)
    }

    // ════════════════════════════════════════════════════════════════════════
    // 7. THERMAL & BREACH-SCANNER OPTIC READING REAL HeroHeat (`heatGrid`) (GPU)
    // ════════════════════════════════════════════════════════════════════════
    // Construct a real HeroHeat 3D grid for the parked vehicle at (18, 7, -48) and deposit front engine bay heat!
    const heroHeat = new HeroHeat([32, 16, 48], 4)
    heroHeat.deposit([16, 8, 40], 9.0, 1.2, 1.15)
    const thermalEmitters = [...charEmitters]
    // Add occluded character behind the near concrete cover barrier at (-14, 0..15, -48)!
    thermalEmitters.push({ ax: -14.0, ay: 2.5, az: -48.0, bx: -14.0, by: 14.5, bz: -48.0, radius: 4.0, heat: 0.85, kind: THERMAL_KIND_CHARACTER })
    // Extract real HeroHeat (`heatGrid`) hotspot into thermalEmitters!
    const afterHeroCount = extractHeroHeatEmitters(
      heroHeat,
      [18.0, 7.0, -48.0],
      [0, 0, 0, 1],
      [8.0, 4.0, 12.0],
      0.5,
      thermalEmitters,
      thermalEmitters.length,
      4,
    )
    // Add warm engine & glowing brake rotor on the vehicle.
    thermalEmitters.push({ ax: 13.0, ay: 7.5, az: -46.0, bx: 18.0, by: 8.5, bz: -46.0, radius: 5.5, heat: 0.96, kind: THERMAL_KIND_ENGINE })
    thermalEmitters.push({ ax: 12.5, ay: 2.6, az: -44.0, bx: 12.5, by: 4.6, bz: -44.0, radius: 3.4, heat: 1.05, kind: THERMAL_KIND_BRAKE })

    const runThermal = async (modeName) => {
      const enc = device.createCommandEncoder()
      renderScene(enc, alleyView, 4, 0.85)
      const out = optics.apply(enc, sceneTarget, {
        view: alleyView,
        time: 4.0,
        depth: sceneTarget.depth,
        depthSize: [W, H],
        night: 0.85,
        adsBokeh: 0,
        thermalMode: modeName,
        reticle: { pos: [-7.0, 11.0, -54.0], normal: [0, 0, 1], aimDir: alleyView.forward, radius: 2.2, color: [0.22, 1.15, 1.05] },
        ambientRim: 0,
        hitPulse: 0,
        suppression: 0,
        reducedFlash: false,
        wakes: [],
        wakeCount: 0,
        emitters: thermalEmitters,
        emitterCount: thermalEmitters.length,
      })
      blit(enc, out, sdrView, 0, 0, [1.18, 0.30], 0.5)
      device.queue.submit([enc.finish()])
      await device.queue.onSubmittedWorkDone()
      return await readRgba16f(out.texture, W, H)
    }

    const thermalPx = await runThermal('thermal')
    const breachPx = await runThermal('breach')
    if (wantShots) shots['05-thermal-breach-optic.png'] = await readRgba8Png(sdrTex, W, H)

    // Compare warm targets (unobstructed standing character #2, vehicle HeroHeat/engine/brake) against cool concrete wall!
    const thermCoolWall = regionMean(thermalPx, W, H, W * 0.04, H * 0.25, W * 0.14, H * 0.45)
    const thermChar = regionMean(thermalPx, W, H, W * 0.515, H * 0.39, W * 0.555, H * 0.61)
    const thermVehicle = regionMean(thermalPx, W, H, W * 0.65, H * 0.50, W * 0.78, H * 0.66)
    // Compare occluded cover region in breach vs thermal (breach illuminates occluded target behind cover!).
    const occCoverThermal = regionMean(thermalPx, W, H, W * 0.26, H * 0.50, W * 0.36, H * 0.64)
    const occCoverBreach = regionMean(breachPx, W, H, W * 0.26, H * 0.50, W * 0.36, H * 0.64)

    // ════════════════════════════════════════════════════════════════════════
    // 8. HONEST GPU TIMING PACE: IDLE (0 ms) VS ACTIVE FIREFIGHT (<= 0.5 ms)
    // ════════════════════════════════════════════════════════════════════════
    const basePrepEnc = device.createCommandEncoder()
    renderScene(basePrepEnc, stepView, 2, 0.35)
    device.queue.submit([basePrepEnc.finish()])
    await device.queue.onSubmittedWorkDone()

    const pIdle = await pace(gpu, sceneTarget, (enc) => {
      optics.apply(enc, sceneTarget, idleInput)
    }, 80)

    const activeFirefightInput = {
      ...reticleInput,
      wakes: [
        { ax: -2, ay: 11, az: -12, bx: -6, by: 9, bz: -34, radius: 2.2, heat: 0.75 },
      ],
      wakeCount: 1,
      emitters: charEmitters,
      emitterCount: charEmitters.length,
      ambientRim: 0.75,
    }
    const pActiveFirefight = await pace(gpu, sceneTarget, (enc) => {
      optics.apply(enc, sceneTarget, activeFirefightInput)
    }, 120)

    // Worst-case 64-emitter thermal/breach stress test (Finding #7: busy SF street with 64 heat sources + 8x8 tile culling).
    const stressEmitters64 = [...thermalEmitters]
    for (let i = stressEmitters64.length; i < 64; i++) {
      const col = (i % 8) - 3.5
      const row = Math.floor(i / 8)
      stressEmitters64.push({
        ax: col * 14.0, ay: 2.5, az: -28.0 - row * 12.0,
        bx: col * 14.0, by: 15.0, bz: -28.0 - row * 12.0,
        radius: 4.0, heat: 0.82, kind: (i & 1) ? THERMAL_KIND_ENGINE : THERMAL_KIND_CHARACTER,
      })
    }
    const pThermal64 = await pace(gpu, sceneTarget, (enc) => {
      optics.apply(enc, sceneTarget, {
        ...idleInput,
        thermalMode: 'breach',
        emitters: stressEmitters64,
        emitterCount: 64,
      })
    }, 120)

    // Verify 60 consecutive idle frames trim lazily allocated output/transient textures cleanly (Finding #13).
    {
      const enc = device.createCommandEncoder()
      for (let f = 0; f < 62; f++) optics.apply(enc, sceneTarget, idleInput)
      device.queue.submit([enc.finish()])
      await device.queue.onSubmittedWorkDone()
    }
    const postTrimStats = optics.stats()

    // Cleanup GPU resources cleanly.
    optics.destroy()
    blit.destroy()
    combat.destroy()
    smoke.destroy?.()
    sceneUbo.destroy()
    decalBuf.destroy()
    sceneTarget.destroy?.()
    sdrTex.destroy()

    return {
      faults: gpu.faults.length,
      idle: {
        idleActiveNull,
        idleActiveObj,
        idleSameSrc,
        idlePasses: idleStats.lastPasses,
        idleBokehPasses: idleStats.lastBokehPasses,
        idleTransients: idleStats.lastTransients,
        glowIdleStatsIsNull: glowIdleStats === null,
        idleMs: pIdle.ms,
      },
      perf: {
        activeFirefightMs: pActiveFirefight.ms,
        thermalBreach64Ms: pThermal64.ms,
        canTime: gpu.canTime,
        postTrimIdle: !postTrimStats.active && postTrimStats.lastPasses === 0,
      },
      slag: {
        cpuSlagCurve,
        cpuSlagMonotonic,
        cpuHotBrighter: (cpuBbHot[0] + cpuBbHot[1]) > (cpuBbCool[0] + cpuBbCool[1]),
        gpuSlagLums,
        gpuSlagMonotonic,
        slagHotLum: slagHotMean.lum,
        slagCoolLum: slagCoolMean.lum,
        concLum: concMean.lum,
        woodWarmRatio: woodMean.r / Math.max(woodMean.b, 1e-4),
        concWarmRatio: concMean.r / Math.max(concMean.b, 1e-4),
        voxelEdgeDrift,
      },
      smoke: {
        fade0,
        fadeEps,
        fadeMid,
        fadeFull,
        fadeMonotonic,
        fadeZeroSlope,
        maxSmokeDelta,
        maxAdjacentJump,
      },
      ballistics: {
        f1Count,
        f1Power,
        f2Count,
        f2Power,
        f3Count,
        rapidPower,
        rapidPowerMid,
        rapidFadeTail,
        rapidAfterFade,
        rapidCount1,
        rapidCount2,
        reducedMuzzleLights,
        barrelHeatAfterBurst,
        wakesAfterBurst,
        safeNorm1Pulse: safeNorm1.hitPulse,
        safeNormRapidPulse: safeNormRapid.hitPulse,
        safeReducedPulse: safeReduced.hitPulse,
        hitPulseMaxReduced: HIT_PULSE_MAX_REDUCED,
      },
      optics: {
        adsPasses: adsStats.lastPasses,
        adsBokehPasses: adsStats.lastBokehPasses,
        adsTransients: adsStats.lastTransients,
        nearStepLift,
        farStepLift,
        farTargetNearCoverLift,
        hitRightRedLift: hitRightEdge.r - baseRightEdge.r,
        hitLeftRed: hitLeftEdge.r,
        maxNightRimLift,
      },
      thermal: {
        extractedHeroHeatCount: afterHeroCount - (charEmitters.length + 1),
        coolWallR: thermCoolWall.r,
        charR: thermChar.r,
        vehicleR: thermVehicle.r,
        occCoverThermalR: occCoverThermal.r,
        occCoverBreachR: occCoverBreach.r,
      },
      shots,
    }
  }, { wantShots: Boolean(shotsDir) })

  // Save full-size 1280x720 PNG captures if requested.
  if (shotsDir && result.shots) {
    mkdirSync(shotsDir, { recursive: true })
    for (const [name, dataUrl] of Object.entries(result.shots)) {
      const b64 = String(dataUrl).replace(/^data:image\/png;base64,/, '')
      writeFileSync(join(shotsDir, name), Buffer.from(b64, 'base64'))
    }
    console.log(`saved ${Object.keys(result.shots).length} full-size 1280x720 PNG captures to ${shotsDir}`)
  }

  console.log('\n1. Zero pass overhead when combat optics are inactive')
  check(!result.idle.idleActiveNull && !result.idle.idleActiveObj, 'isCombatOpticsActive(null) and idle input are false')
  check(result.idle.idlePasses === 0 && result.idle.idleBokehPasses === 0 && result.idle.idleTransients === 0 && result.idle.idleSameSrc,
    `idle apply() executes 0 Render Graph passes and 0 transients (passes=${result.idle.idlePasses}, transients=${result.idle.idleTransients})`)
  check(result.idle.glowIdleStatsIsNull, 'glow lazily skips combat optics creation when idle (stats === null)')
  check(result.idle.idleMs < 0.08, `idle pace overhead near zero (${result.idle.idleMs.toFixed(4)} ms)`)

  console.log('\n2. Active firefight & worst-case 64-emitter thermal GPU budget (<= 0.5 ms)')
  console.log(`  info GPU pace (canTime=${result.perf.canTime}): firefight=${result.perf.activeFirefightMs.toFixed(3)} ms, thermal/breach(64 emitters)=${result.perf.thermalBreach64Ms.toFixed(3)} ms`)
  const budgetCapMs = result.perf.canTime ? 0.5 : 4.0
  check(result.perf.activeFirefightMs <= budgetCapMs,
    `active firefight optics (2-pass half-res bokeh + wakes + reticle + rim + hit pulse) within budget (${result.perf.activeFirefightMs.toFixed(3)} ms <= ${budgetCapMs} ms)`)
  check(result.perf.thermalBreach64Ms <= budgetCapMs,
    `worst-case 64-emitter thermal/breach optic with 8x8 tile culling within budget (${result.perf.thermalBreach64Ms.toFixed(3)} ms <= ${budgetCapMs} ms)`)
  check(result.perf.postTrimIdle, '60+ idle frames trim lazily allocated GPU optics targets cleanly')

  console.log('\n3. Cooling metal slag curve monotonicity & material-aware impact decals')
  check(result.slag.cpuSlagMonotonic && result.slag.cpuHotBrighter,
    `CPU coolingSlagIntensity monotonically decreases (${result.slag.cpuSlagCurve.map((v) => v.toFixed(2)).join(' -> ')})`)
  check(result.slag.gpuSlagMonotonic,
    `GPU DECAL_WGSL metal slag luminance monotonically decreases (${result.slag.gpuSlagLums.map((v) => v.toFixed(3)).join(' -> ')})`)
  check(result.slag.slagHotLum > result.slag.slagCoolLum * 1.4,
    `fresh metal slag glows much hotter than cooled slag (hot=${result.slag.slagHotLum.toFixed(3)} > cool=${result.slag.slagCoolLum.toFixed(3)})`)
  check(result.slag.woodWarmRatio > result.slag.concWarmRatio + 0.35,
    `wood splinter slab reads warmer than neutral concrete spall (wood R/B=${result.slag.woodWarmRatio.toFixed(2)} vs conc=${result.slag.concWarmRatio.toFixed(2)})`)
  check(result.slag.voxelEdgeDrift < 0.04,
    `concrete-spall 10 cm fresh-fracture voxel edges stay world-locked across sub-cell eye shifts (drift=${result.slag.voxelEdgeDrift.toFixed(4)})`)

  console.log('\n4. Soft depth-fade continuity & forward-scattering combat smoke')
  check(result.smoke.fade0 === 0 && result.smoke.fadeZeroSlope && result.smoke.fadeMonotonic && Math.abs(result.smoke.fadeMid - 0.5) < 1e-4 && result.smoke.fadeFull === 1,
    `evalSoftDepthFade is C1-smooth and monotonic (f(0)=${result.smoke.fade0}, f'(0+)≈${(result.smoke.fadeEps / 0.05).toFixed(4)}, f(0.5)=${result.smoke.fadeMid.toFixed(2)}, f(1)=${result.smoke.fadeFull})`)
  check(result.smoke.maxSmokeDelta > 0.04 && result.smoke.maxAdjacentJump < result.smoke.maxSmokeDelta * 0.45,
    `GPU combat impact smoke renders cleanly with smooth wall intersection (peakDelta=${result.smoke.maxSmokeDelta.toFixed(3)}, maxAdjJump=${result.smoke.maxAdjacentJump.toFixed(4)})`)

  console.log('\n5. Ballistics: 2-frame WCAG muzzle bounce light, barrel heat, wakes & reduced-flash safety')
  check(result.ballistics.f1Count === 1 && result.ballistics.f2Count === 1 && result.ballistics.f3Count === 0 && result.ballistics.f1Power > result.ballistics.f2Power,
    `muzzle bounce light illuminates 2 frames and clears on frame 3 (f1=${result.ballistics.f1Count}/${result.ballistics.f1Power.toFixed(2)}, f2=${result.ballistics.f2Count}/${result.ballistics.f2Power.toFixed(2)}, f3=${result.ballistics.f3Count})`)
  check(
    result.ballistics.rapidPower < result.ballistics.f1Power * 0.5 &&
    result.ballistics.rapidCount1 === 1 &&
    result.ballistics.rapidCount2 === 1 &&
    Math.abs(result.ballistics.rapidPowerMid - result.ballistics.rapidPower) < 1e-5 &&
    result.ballistics.rapidFadeTail > 0 &&
    result.ballistics.rapidFadeTail < result.ballistics.rapidPower * 0.5 &&
    result.ballistics.rapidAfterFade === 0,
    `rapid auto-fire holds 0%-ripple steady glow plateau and fades smoothly to 0 (rapid=${result.ballistics.rapidPower.toFixed(2)}, mid=${result.ballistics.rapidPowerMid.toFixed(2)}, tail=${result.ballistics.rapidFadeTail.toFixed(2)}, after=${result.ballistics.rapidAfterFade}, lights=${result.ballistics.rapidCount1}/${result.ballistics.rapidCount2})`,
  )
  check(result.ballistics.reducedMuzzleLights === 0,
    `reducedFlash disables dynamic muzzle bounce lights (emitted=${result.ballistics.reducedMuzzleLights})`)
  check(result.ballistics.barrelHeatAfterBurst > 0.22 && result.ballistics.wakesAfterBurst > 0,
    `sustained fire heats barrel and exposes active heat wakes (heat=${result.ballistics.barrelHeatAfterBurst.toFixed(2)}, wakes=${result.ballistics.wakesAfterBurst})`)
  check(result.ballistics.safeNormRapidPulse < result.ballistics.safeNorm1Pulse && result.ballistics.safeReducedPulse <= result.ballistics.hitPulseMaxReduced + 1e-6,
    `hit pulse safety gate damps rapid flashes and honors reducedFlash (norm=${result.ballistics.safeNorm1Pulse.toFixed(2)}, rapid=${result.ballistics.safeNormRapidPulse.toFixed(2)}, reduced=${result.ballistics.safeReducedPulse.toFixed(2)})`)

  console.log('\n6. Render Graph two-pass ADS bokeh, world-conforming projected reticle & dark-alley rim')
  check(result.optics.adsPasses === 3 && result.optics.adsBokehPasses === 2 && result.optics.adsTransients === 2,
    `ADS bokeh executes Render Graph 2-pass half-res blur + composite (passes=${result.optics.adsPasses}, bokehPasses=${result.optics.adsBokehPasses}, transients=${result.optics.adsTransients})`)
  check(result.optics.nearStepLift > 0.25 && result.optics.farStepLift > 0.20,
    `projected laser/reticle conforms across 3D cover step onto BOTH near cover & far wall (nearLift=${result.optics.nearStepLift.toFixed(3)}, farLift=${result.optics.farStepLift.toFixed(3)})`)
  check(result.optics.farTargetNearCoverLift < 0.02,
    `projected reticle aimed past cover onto far wall does NOT double onto foreground cover (nearCoverLift=${result.optics.farTargetNearCoverLift.toFixed(4)})`)
  check(result.optics.hitRightRedLift > 0.12 && result.optics.hitRightRedLift > result.optics.hitLeftRed,
    `directional hit edge pulse illuminates incoming right outer edge (rightLift=${result.optics.hitRightRedLift.toFixed(3)} > left=${result.optics.hitLeftRed.toFixed(3)})`)
  check(result.optics.maxNightRimLift > 0.025 && result.optics.maxNightRimLift < 0.35,
    `subtle ambient character rim light lifts dark-alley silhouette cleanly without neon blowout (maxRimLift=${result.optics.maxNightRimLift.toFixed(3)})`)

  console.log('\n7. Thermal & breach-scanner optic reading live HeroHeat (heatGrid), brakes & characters')
  check(result.thermal.extractedHeroHeatCount >= 1,
    `extractHeroHeatEmitters reads live HeroHeat 3D grid hotspots (extracted=${result.thermal.extractedHeroHeatCount})`)
  check(result.thermal.charR > result.thermal.coolWallR * 2.5 && result.thermal.vehicleR > result.thermal.coolWallR * 2.5,
    `thermal optic renders characters & warm HeroHeat/engine/brake hotter than cool concrete (wall=${result.thermal.coolWallR.toFixed(3)}, char=${result.thermal.charR.toFixed(3)}, vehicle=${result.thermal.vehicleR.toFixed(3)})`)
  check(result.thermal.occCoverBreachR > result.thermal.occCoverThermalR + 0.08,
    `breach-scanner mode reveals close-range occluded target behind cover (breach=${result.thermal.occCoverBreachR.toFixed(3)} > thermal=${result.thermal.occCoverThermalR.toFixed(3)})`)
  check(result.faults === 0, `zero WebGPU device faults (got ${result.faults})`)
} catch (err) {
  console.error(err)
  failures.push(err instanceof Error ? err.message : String(err))
} finally {
  await finish('combat-v4-optics')
}
