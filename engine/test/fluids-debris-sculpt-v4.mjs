// Real headless Chrome WebGPU benchmark, regression & visual capture suite for Issue #1568
// (Track C · Visual & Compute V4 — GPU compute fluids, visual debris shards, coastal atmosphere polish & 120 fps GPU SDF sculpting):
//
//   1. Zero idle cost & Mobile/Low gating:
//      - ShallowWaterWakes, GpuParticles (debris), GpuSmokeGrid, GpuSdfSculpt, and AtmosphereOptics (heat mirage)
//        all execute strictly 0 GPU compute passes & 0 draws when idle or disabled on Mobile/Low / reducedMotion.
//   2. Pillar 1 — 2D shallow-water compute wakes & Bay water polish (`water.ts`):
//      - CFL-clamped 128x128 wave heightfield (boat/car Kelvin wakes, tire puddle splashes, blast rings) with
//        f64 SF-coordinate recentering (`x=516,000, z=664,000`), zero NaN/Inf under dt=0.25 s stress,
//        absorbing sponge borders, shoreline breaking-wave foam + sea-spray mist, and untouched open calm Bay.
//   3. Pillar 2 — Depth/voxel-colliding GPU visual debris shards (`gpu-particles.ts`):
//      - 3,000 mixed tumbling glass/brick/concrete shards + linear HDR sparks (`> 1.5`), anchor-relative SF
//        precision, dynamic-resolution sub-rect screenBounce (`size < allocSize`), zero NaN/Inf.
//   4. Pillar 3 — GPU compute 32^3 fire/smoke advection & coastal atmosphere polish (`smoke-grid.ts`,
//      `volumetric-clouds.ts`, `froxel-fog.ts`, `atmosphere-optics.ts`):
//      - 32^3 Eulerian buoyant fire/smoke + vorticity confinement + warm-started damped Jacobi pressure + wall-safe CFL advection
//        pooling under a ceiling and venting cleanly out a broken window opening (zero smoke inside solid wall,
//        zero NaN/Inf under dt=0.20 s stress).
//      - Rolling volumetric cloud shadow map (strictly 1.0 in clear `#1407` & Style C daylight, real spatial shadows when
//        cloudy), advected coastal marine drift, coloured neon/taillight fog bleed, night urban light-pollution
//        dome, distant rain curtains, and pre-bloom depth-validated hot-asphalt heat mirage.
//   5. Pillar 4 — 120 fps GPU compute SDF sculpting (`sdf-sculpt.ts`):
//      - 64^3 direct 4x4x4 brickmap sculpting (`BrickTopo` 64-bit masks + 16-bit `BrickKind`) + hardware-trilinear
//        brush preview with bit-exact GPU↔CPU voxel storage parity against `bakeSdfToCellRuns` (including SF coords
//        and `commitSubBoxToEdit` carve commits).
//   6. Paced active GPU compute budget <= 0.9 ms across all four compute subsystems combined on Desktop High.
//   7. Optional `--shots <dir>` full-size 1280x720 tone-mapped PNG captures of all 5 scenes.
//
//   node engine/test/fluids-debris-sculpt-v4.mjs
//   node engine/test/fluids-debris-sculpt-v4.mjs --shots /tmp/v4-fluids-shots
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { start } from './kit.mjs'

const shotsArgIdx = process.argv.indexOf('--shots')
const shotsDir = shotsArgIdx >= 0 ? process.argv[shotsArgIdx + 1] : (process.env.V4_FLUIDS_SHOTS_DIR || '')

const { url, page: openPage, check, failures, finish } = await start()

try {
  const page = await openPage({ size: [1280, 720], dpr: 1 })
  await page.route('**/probe-fluids-v4', (r) => r.fulfill({
    status: 200,
    contentType: 'text/html; charset=utf-8',
    headers: {
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Embedder-Policy': 'require-corp',
    },
    body: '<!doctype html><html><body><canvas id="c" width="1280" height="720"></canvas></body></html>',
  }))
  await page.goto(`${url}/probe-fluids-v4`)

  const result = await page.evaluate(async ({ wantShots }) => {
    const { openGpu, shader, pace, DEPTH, NEAR } = await import('/probe/gpu.ts')
    const { glow } = await import('/page/glow.ts')
    const {
      createShallowWaterWakes,
      shouldEmitWaterWake,
      SHALLOW_WATER_GRID,
      WIND_SLOT_BASE_Y_OFFSET,
      WATER_CAUSTICS_WGSL,
      waterCausticsBinding,
    } = await import('/page/water.ts')
    const { createGpuParticles, PARTICLE_CRUMB } = await import('/page/gpu-particles.ts')
    const {
      createGpuSmokeGrid,
      SMOKE_GRID_SIZE,
      SMOKE_CELL_SIZE,
    } = await import('/page/smoke-grid.ts')
    const { createVolumetricClouds } = await import('/page/volumetric-clouds.ts')
    const { createFroxelFog } = await import('/page/froxel-fog.ts')
    const { createAtmosphereOptics, isAtmosphereOpticsActive } = await import('/page/atmosphere-optics.ts')
    const {
      createGpuSdfSculpt,
      bakeSdfToCellRuns,
      SDF_VOLUME_DIM,
      SDF_BRICKS_PER_AXIS,
      SDF_TOTAL_BRICKS,
    } = await import('/page/sdf-sculpt.ts')
    const { SHADE_EXTRA_WGSL } = await import('/page/march-shade-wgsl.ts')

    const gpu = await openGpu()
    const { device } = gpu
    const W = 1280, H = 720
    const ASPECT = W / H

    const f16ToF32 = (h) => {
      const sign = (h & 0x8000) !== 0 ? -1 : 1
      const exp = (h >> 10) & 0x1f
      const frac = h & 0x3ff
      if (exp === 0) return frac === 0 ? sign * 0 : sign * Math.pow(2, -14) * (frac / 1024)
      if (exp === 31) return frac === 0 ? sign * Infinity : NaN
      return sign * Math.pow(2, exp - 15) * (1 + frac / 1024)
    }

    const readRgba16fTex = async (tex, w, h) => {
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

    const readF32Buf = async (gpuBuf, count) => {
      const bytes = count * 4
      const rb = device.createBuffer({ size: bytes, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
      const enc = device.createCommandEncoder()
      enc.copyBufferToBuffer(gpuBuf, 0, rb, 0, bytes)
      device.queue.submit([enc.finish()])
      await rb.mapAsync(GPUMapMode.READ)
      const out = new Float32Array(rb.getMappedRange().slice(0))
      rb.unmap()
      rb.destroy()
      return out
    }

    const readU32Buf = async (gpuBuf, count) => {
      const bytes = count * 4
      const rb = device.createBuffer({ size: bytes, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
      const enc = device.createCommandEncoder()
      enc.copyBufferToBuffer(gpuBuf, 0, rb, 0, bytes)
      device.queue.submit([enc.finish()])
      await rb.mapAsync(GPUMapMode.READ)
      const out = new Uint32Array(rb.getMappedRange().slice(0))
      rb.unmap()
      rb.destroy()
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
      canvas.width = w
      canvas.height = h
      const ctx = canvas.getContext('2d')
      const img = ctx.createImageData(w, h)
      const dst = img.data
      const isBgra = gpu.format === 'bgra8unorm' || gpu.format === 'bgra8unorm-srgb'
      for (let y = 0; y < h; y++) {
        const sRow = y * rowBytes
        const dRow = y * w * 4
        for (let x = 0; x < w; x++) {
          const si = sRow + x * 4
          const di = dRow + x * 4
          if (isBgra) {
            dst[di] = src[si + 2]; dst[di + 1] = src[si + 1]; dst[di + 2] = src[si]; dst[di + 3] = 255
          } else {
            dst[di] = src[si]; dst[di + 1] = src[si + 1]; dst[di + 2] = src[si + 2]; dst[di + 3] = 255
          }
        }
      }
      buf.unmap()
      buf.destroy()
      ctx.putImageData(img, 0, 0)
      return canvas.toDataURL('image/png').replace(/^data:image\/png;base64,/, '')
    }

    const makeView = (eye, target, fovDeg = 60) => {
      const fx = target[0] - eye[0], fy = target[1] - eye[1], fz = target[2] - eye[2]
      const fl = Math.hypot(fx, fy, fz) || 1
      const forward = [fx / fl, fy / fl, fz / fl]
      let rx = forward[1] * 0 - forward[2] * 1
      let ry = forward[2] * 0 - forward[0] * 0
      let rz = forward[0] * 1 - forward[1] * 0
      // right = normalize(cross(forward, up(0,1,0)))
      rx = -forward[2]; ry = 0; rz = forward[0]
      const rl = Math.hypot(rx, ry, rz) || 1
      const right = [rx / rl, ry / rl, rz / rl]
      const up = [
        right[1] * forward[2] - right[2] * forward[1],
        right[2] * forward[0] - right[0] * forward[2],
        right[0] * forward[1] - right[1] * forward[0],
      ]
      return { eye, forward, right, up, tanHalf: Math.tan((fovDeg * Math.PI) / 360) }
    }

    // Scene synthetic backdrop renderer (writes unified reversed-Z depth32float + linear HDR rgba16float color).
    // Supports 5 test scenes:
    //   0: Bay waterfront (sea plane y=0 + stone pier/seawall + wet road apron + open SF sky)
    //   1: Urban plaza & brick facade wall for 3,000-shard blast debris
    //   2: Room facade with broken window aperture for 32^3 GPU buoyant smoke venting
    //   3: SF coastal street + skyline + rolling cloud ground shadow showcase (day / night)
    //   4: Clay sculpting studio pedestal + stepped voxel terrain
    const SCENE_WGSL = /* wgsl */ `
struct SceneU {
  eyeTan: vec4f,      // xyz: eye rel anchor, w: tanHalf
  rightAspect: vec4f, // xyz: right, w: aspect
  upTime: vec4f,      // xyz: up, w: time
  fwdMode: vec4f,     // xyz: forward, w: sceneId (0..4)
  sunDay: vec4f,      // xyz: sunDir, w: day (0..1)
  extra: vec4f,       // x: cloudShadowStr, y: nearPlane, z: rain, w: pad
}
@group(0) @binding(0) var<uniform> u: SceneU;

struct VsOut { @builtin(position) pos: vec4f, @location(0) uv: vec2f }
@vertex fn vs(@builtin(vertex_index) vid: u32) -> VsOut {
  let xy = vec2f(f32((vid << 1u) & 2u), f32(vid & 2u));
  return VsOut(vec4f(xy * 2.0 - 1.0, 0.0, 1.0), vec2f(xy.x, 1.0 - xy.y));
}

struct FsOut {
  @location(0) color: vec4f,
  @builtin(frag_depth) depth: f32,
}

fn sHash(p: vec2f) -> f32 {
  let q = fract(p * vec2f(0.1031, 0.1030));
  let r = q + dot(q, q.yx + 33.33);
  return fract((r.x + r.y) * r.x);
}
fn sNoise(p: vec2f) -> f32 {
  let i = floor(p); let f = fract(p); let s = f * f * (3.0 - 2.0 * f);
  return mix(mix(sHash(i), sHash(i + vec2f(1.0, 0.0)), s.x), mix(sHash(i + vec2f(0.0, 1.0)), sHash(i + vec2f(1.0, 1.0)), s.x), s.y);
}
fn rayBox(ro: vec3f, rd: vec3f, bMin: vec3f, bMax: vec3f) -> vec2f {
  let inv = 1.0 / select(rd, vec3f(1e-5), abs(rd) < vec3f(1e-5));
  let t0 = (bMin - ro) * inv;
  let t1 = (bMax - ro) * inv;
  let lo = min(t0, t1); let hi = max(t0, t1);
  return vec2f(max(max(lo.x, lo.y), lo.z), min(min(hi.x, hi.y), hi.z));
}

@fragment fn fs(in: VsOut) -> FsOut {
  let ndc = vec2f(in.uv.x * 2.0 - 1.0, 1.0 - in.uv.y * 2.0);
  let rd = normalize(u.fwdMode.xyz + u.rightAspect.xyz * (ndc.x * u.rightAspect.w * u.eyeTan.w) + u.upTime.xyz * (ndc.y * u.eyeTan.w));
  let ro = u.eyeTan.xyz;
  let mode = i32(u.fwdMode.w + 0.5);
  let sunDir = normalize(u.sunDay.xyz);
  let day = u.sunDay.w;

  // Vibrant #1407 SF sky gradient (or cobalt night sky).
  let skyBot = mix(vec3f(0.025, 0.04, 0.085), vec3f(0.55, 0.74, 0.94), day);
  let skyTop = mix(vec3f(0.012, 0.02, 0.055), vec3f(0.16, 0.40, 0.82), day);
  var col = mix(skyBot, skyTop, pow(clamp(max(rd.y, 0.0), 0.0, 1.0), 0.55));
  let sunDot = max(dot(rd, sunDir), 0.0);
  col += mix(vec3f(0.15, 0.22, 0.35), vec3f(2.4, 2.1, 1.65), day) * pow(sunDot, 128.0);
  var bestT = 1e6;

  // Ground / sea plane at y = 0.
  if (rd.y < -1e-4) {
    let tG = -ro.y / rd.y;
    if (tG > 1.0 && tG < bestT) {
      let gp = ro + rd * tG;
      if (mode == 0) {
        // Scene 0: Bay ocean (x > -20) meeting stone Embarcadero seawall & wet promenade (x <= -20).
        if (gp.x > -20.0) {
          bestT = tG;
          let wave = sNoise(gp.xz * 0.07 + vec2f(u.upTime.w * 0.5, -u.upTime.w * 0.3));
          let bayCol = mix(vec3f(0.03, 0.14, 0.24), vec3f(0.06, 0.28, 0.42), wave);
          let fres = 0.02 + 0.98 * pow(1.0 - max(-rd.y, 0.0), 5.0);
          col = mix(bayCol * (0.25 + 0.75 * day), skyBot * 0.95, fres * 0.75);
        } else {
          bestT = tG;
          col = vec3f(0.28, 0.27, 0.26) * (0.25 + 0.85 * day);
        }
      } else {
        bestT = tG;
        let grid = sNoise(gp.xz * 0.18);
        var albedo = select(vec3f(0.11, 0.115, 0.125), vec3f(0.26, 0.25, 0.23), mode == 4);
        albedo *= (0.88 + 0.24 * grid);
        // Painted lane dashes for street scene 3.
        if (mode == 3 && abs(gp.x) < 3.0 && fract(gp.z * 0.012) < 0.42) {
          albedo = vec3f(0.82, 0.66, 0.18);
        }
        var cShad = 1.0;
        if (u.extra.x > 0.01) {
          let cn = sNoise(gp.xz * 0.0022 + vec2f(u.upTime.w * 0.12, 0.4)) * 0.7 + sNoise(gp.xz * 0.005) * 0.3;
          cShad = 1.0 - smoothstep(0.38, 0.68, cn) * u.extra.x;
        }
        let lit = albedo * (vec3f(0.22, 0.28, 0.38) * (0.25 + 0.75 * day) + vec3f(1.35, 1.25, 1.08) * max(sunDir.y, 0.0) * day * cShad);
        col = lit;
      }
    }
  }

  // Scene-specific solid boxes (seawall pier, blast wall, broken-window facade, skyline towers, sculpt pedestal).
  if (mode == 0) {
    // Raised Embarcadero seawall & pier block at x in [-160, -18], y in [0, 18], z in [-140, 140].
    let hb = rayBox(ro, rd, vec3f(-160.0, 0.0, -140.0), vec3f(-18.0, 18.0, 140.0));
    if (hb.y > max(hb.x, 1.0) && hb.x < bestT) {
      bestT = max(hb.x, 1.0);
      let p = ro + rd * bestT;
      let isTop = abs(p.y - 18.0) < 0.3;
      let n = select(vec3f(1.0, 0.0, 0.0), vec3f(0.0, 1.0, 0.0), isTop);
      let ndl = max(dot(n, sunDir), 0.0);
      let stone = select(vec3f(0.36, 0.34, 0.31), vec3f(0.14, 0.15, 0.16), isTop);
      col = stone * (0.28 + 0.95 * ndl) * (0.25 + 0.75 * day);
    }
  } else if (mode == 1) {
    // Brick building wall behind blast site at z in [-135, -105].
    let hb = rayBox(ro, rd, vec3f(-140.0, 0.0, -135.0), vec3f(140.0, 120.0, -105.0));
    if (hb.y > max(hb.x, 1.0) && hb.x < bestT) {
      bestT = max(hb.x, 1.0);
      let p = ro + rd * bestT;
      let brick = vec3f(0.46, 0.22, 0.16) * (0.85 + 0.25 * sNoise(p.xy * 0.25));
      col = brick * (0.30 + 0.95 * max(sunDir.z, 0.25)) * (0.25 + 0.75 * day);
    }
  } else if (mode == 2) {
    // Darkened interior room behind the broken window (back wall, side walls, ceiling) so the room interior reads
    // realistically behind the fire instead of exposing bright sky through the top of the window.
    let roomBox = rayBox(ro, rd, vec3f(-64.0, 16.0, -64.0), vec3f(64.0, 120.0, 28.0));
    if (roomBox.y > max(roomBox.x, 1.0)) {
      let tBack = roomBox.y;
      if (tBack > 1.0 && tBack < bestT) {
        bestT = tBack;
        col = vec3f(0.05, 0.045, 0.04) * (0.3 + 0.7 * day);
      }
    }
    // Building front wall with a real broken window aperture (x in [-24..24], y in [72..112]) at z in [28..42].
    let hb = rayBox(ro, rd, vec3f(-104.0, 0.0, 28.0), vec3f(104.0, 152.0, 42.0));
    if (hb.y > max(hb.x, 1.0) && hb.x < bestT) {
      let tHit = max(hb.x, 1.0);
      let p = ro + rd * tHit;
      let inWin = abs(p.x) < 24.0 && p.y > 72.0 && p.y < 112.0;
      if (!inWin) {
        bestT = tHit;
        let stucco = vec3f(0.58, 0.52, 0.44) * (0.88 + 0.20 * sNoise(p.xy * 0.2));
        col = stucco * (0.32 + 0.85 * max(sunDir.z, 0.2)) * (0.25 + 0.75 * day);
      }
    }
  } else if (mode == 3) {
    // Twin SF avenue blocks flanking the street for coastal clouds, rolling cloud shadows, neon fog bleed & rain curtains.
    for (var side = -1; side <= 1; side += 2) {
      let x0 = select(85.0, -240.0, side < 0);
      let x1 = select(240.0, -85.0, side < 0);
      let hb = rayBox(ro, rd, vec3f(x0, 0.0, -1200.0), vec3f(x1, 210.0, -60.0));
      if (hb.y > max(hb.x, 1.0) && hb.x < bestT) {
        bestT = max(hb.x, 1.0);
        let p = ro + rd * bestT;
        let wx = floor(p.z * 0.04);
        let wy = floor(p.y * 0.045);
        let winHash = sHash(vec2f(wx + f32(side) * 19.0, wy * 3.7));
        let winRect = step(0.32, fract(p.z * 0.04)) * step(0.28, fract(p.y * 0.045));
        let litWin = winRect * step(0.58, winHash);
        let cShad = select(1.0, 1.0 - smoothstep(0.36, 0.68, sNoise(p.xz * 0.0022 + vec2f(u.upTime.w * 0.12, 0.4))) * u.extra.x, u.extra.x > 0.01);
        let facade = vec3f(0.26, 0.28, 0.33) * (0.18 + 0.82 * day * cShad);
        let winTint = mix(vec3f(1.25, 0.82, 0.36), vec3f(0.45, 0.85, 1.25), step(0.84, winHash));
        let winGlow = winTint * litWin * (0.25 + 0.95 * (1.0 - day));
        col = facade + winGlow;
      }
    }
  } else if (mode == 4) {
    // Low stone sculpting plinth at y in [0, 8].
    let hb = rayBox(ro, rd, vec3f(-36.0, 0.0, -36.0), vec3f(36.0, 8.0, 36.0));
    if (hb.y > max(hb.x, 1.0) && hb.x < bestT) {
      bestT = max(hb.x, 1.0);
      let p = ro + rd * bestT;
      let top = abs(p.y - 8.0) < 0.25;
      col = select(vec3f(0.32, 0.33, 0.35), vec3f(0.42, 0.43, 0.45), top) * (0.35 + 0.75 * day);
    }
  }

  var out: FsOut;
  out.color = vec4f(max(col, vec3f(0.0)), 1.0);
  if (bestT >= 1e5) {
    out.depth = 0.0;
  } else {
    let fwdDist = bestT * max(dot(rd, u.fwdMode.xyz), 0.15);
    out.depth = clamp(u.extra.y / max(fwdDist, u.extra.y), 0.0, 1.0);
  }
  return out;
}
`
    const sceneMod = await shader(device, 'v4-test-scene', SCENE_WGSL)
    const sceneBgl = device.createBindGroupLayout({
      entries: [{ binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } }],
    })
    const scenePipe = await device.createRenderPipelineAsync({
      layout: device.createPipelineLayout({ bindGroupLayouts: [sceneBgl] }),
      vertex: { module: sceneMod, entryPoint: 'vs' },
      fragment: { module: sceneMod, entryPoint: 'fs', targets: [{ format: 'rgba16float' }] },
      depthStencil: { format: DEPTH, depthWriteEnabled: true, depthCompare: 'always' },
      primitive: { topology: 'triangle-list' },
    })
    const sceneUbo = device.createBuffer({ size: 96, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
    const sceneBg = device.createBindGroup({ layout: sceneBgl, entries: [{ binding: 0, resource: { buffer: sceneUbo } }] })

    const hdrTex = device.createTexture({
      size: [W, H],
      format: 'rgba16float',
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC,
    })
    const hdrView = hdrTex.createView()
    const depthTex = device.createTexture({
      size: [W, H],
      format: DEPTH,
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
    })
    const depthView = depthTex.createView()
    const ldrTex = device.createTexture({
      size: [W, H],
      format: gpu.format,
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
    })
    const ldrView = ldrTex.createView()
    const blit = await glow(gpu, { autoExposure: false })

    const drawBackdrop = (enc, view, mode, sunDir, day, time, cloudShadowStr = 0, rain = 0) => {
      // Scene 0 & 1 test at SF coordinates (anchor-relative); scenes 2..4 sit near origin [0,0,0] for exact wall alignment.
      const useAnchor = mode <= 1
      const ax = useAnchor ? Math.floor(view.eye[0] / 64) * 64 : 0
      const ay = useAnchor ? Math.floor(view.eye[1] / 64) * 64 : 0
      const az = useAnchor ? Math.floor(view.eye[2] / 64) * 64 : 0
      const d = new Float32Array([
        view.eye[0] - ax, view.eye[1] - ay, view.eye[2] - az, view.tanHalf,
        view.right[0], view.right[1], view.right[2], ASPECT,
        view.up[0], view.up[1], view.up[2], time,
        view.forward[0], view.forward[1], view.forward[2], mode,
        sunDir[0], sunDir[1], sunDir[2], day,
        cloudShadowStr, NEAR, rain, 0,
      ])
      device.queue.writeBuffer(sceneUbo, 0, d)
      const rp = enc.beginRenderPass({
        colorAttachments: [{ view: hdrView, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 1] }],
        depthStencilAttachment: { view: depthView, depthLoadOp: 'clear', depthStoreOp: 'store', depthClearValue: 0 },
      })
      rp.setPipeline(scenePipe)
      rp.setBindGroup(0, sceneBg)
      rp.draw(3)
      rp.end()
    }

    const toneMapToPng = async (night = 0, day = 1, rain = 0, atmoOptics = null) => {
      const enc = device.createCommandEncoder()
      const src = { texture: hdrTex, color: hdrView, size: [W, H], allocSize: [W, H], bloomSize: [W, H], bloomAllocSize: [W, H] }
      blit(enc, src, ldrView, rain, 1.5, [1.25, 0.35], night, [1, 1, 1], 0, 0, null, depthView, null, null, day, 1, 0, 0, undefined, null, undefined, null, atmoOptics)
      device.queue.submit([enc.finish()])
      await device.queue.onSubmittedWorkDone()
      return readRgba8Png(ldrTex, W, H)
    }

    // Validate upgraded WGSL snippets compile cleanly in Dawn.
    const wgslChecks = {}
    await shader(device, 'v4-caustics-check', `${WATER_CAUSTICS_WGSL}\n${waterCausticsBinding(0, 0)}\n@compute @workgroup_size(1) fn main() { let c = evalWaterCaustics(vec3f(0.0, -5.0, 0.0), vec3f(0.0, 1.0, 0.0), 1.0, 100.0, 0.2); _ = c; }`)
    wgslChecks.waterCausticsOk = true
    await shader(device, 'v4-cloud-shadow-wgsl', `${SHADE_EXTRA_WGSL}\n@group(0) @binding(0) var<uniform> shadeExtra: ShadeExtra;\n@compute @workgroup_size(1) fn main() { let s = evalRollingCloudGroundShadow(vec3f(10.0, 0.0, 20.0)); _ = s; }`)
    wgslChecks.cloudGroundShadowOk = true

    // Create all 5 V4 systems.
    const shallowWater = await createShallowWaterWakes(device, { colorFormat: 'rgba16float', enabled: true })
    const debris = await createGpuParticles(device, { capacity: 16384, maxSpawnsPerFrame: 4096, colorFormat: 'rgba16float', reactiveTarget: true })
    const gpuSmoke = await createGpuSmokeGrid(device, { colorFormat: 'rgba16float', enabled: true })
    const gpuSdf = await createGpuSdfSculpt(device, { colorFormat: 'rgba16float', enabled: true })
    const volClouds = await createVolumetricClouds(device, [W, H])
    const froxel = await createFroxelFog(device, [120, 68, 48])
    const atmoOptics = createAtmosphereOptics(device)

    // ── 1. Zero Idle Cost & Mobile/Low Gating Verification ──────────────────
    const idleView = makeView([516000, 50, 664000], [516000, 45, 663900])
    {
      const enc = device.createCommandEncoder()
      drawBackdrop(enc, idleView, 3, [0.48, 0.78, 0.39], 1.0, 0)
      const swRan = shallowWater.step(enc, { eye: idleView.eye, dt: 1 / 60, time: 0, seaLevel: 0, rain: 0 })
      const sgRan = gpuSmoke.step(enc, { eye: idleView.eye, dt: 1 / 60, time: 0 })
      const sdfRan = gpuSdf.step(enc, { origin: [0, 0, 0] })
      const rp = enc.beginRenderPass({ colorAttachments: [{ view: hdrView, loadOp: 'load', storeOp: 'store' }] })
      const swDrew = shallowWater.record(rp, { view: idleView, size: [W, H], depthView, time: 0, sunDir: [0.48, 0.78, 0.39], day: 1, seaLevel: 0, bayOn: false })
      const sgDrew = gpuSmoke.record(rp, { view: idleView, size: [W, H], depthView, time: 0, sunDir: [0.48, 0.78, 0.39], day: 1 })
      const sdfDrew = gpuSdf.recordPreview(rp, { view: idleView, size: [W, H], depthView, time: 0, sunDir: [0.48, 0.78, 0.39], day: 1 })
      rp.end()
      const src = { texture: hdrTex, color: hdrView, size: [W, H], allocSize: [W, H], bloomSize: [W, H], bloomAllocSize: [W, H] }
      const mirageIdleOut = atmoOptics.apply(enc, src, { heatMirage: 0, time: 0, depthView, depthSize: [W, H], forward: idleView.forward, right: idleView.right, up: idleView.up, tanHalf: idleView.tanHalf, eyeAboveGroundCells: 20 })
      const mirageLowOut = atmoOptics.apply(enc, src, { heatMirage: 0.7, time: 0, depthView, depthSize: [W, H], forward: idleView.forward, right: idleView.right, up: idleView.up, tanHalf: idleView.tanHalf, eyeAboveGroundCells: 20, disabled: true })
      device.queue.submit([enc.finish()])
      await device.queue.onSubmittedWorkDone()
      wgslChecks.idleZero = {
        swRan, sgRan, sdfRan, swDrew, sgDrew, sdfDrew,
        debrisActive: debris.active,
        debrisDispatches: debris.dispatches,
        swDispatches: shallowWater.stats().dispatches,
        sgDispatches: gpuSmoke.stats().dispatches,
        sdfDispatches: gpuSdf.stats().dispatches,
        mirageDispatches: atmoOptics.stats().dispatches,
        mirageIdleSame: mirageIdleOut === src && mirageLowOut === src,
        mirageLowActive: isAtmosphereOpticsActive({ heatMirage: 0.8, time: 1, depthView, depthSize: [W, H], forward: idleView.forward, right: idleView.right, up: idleView.up, tanHalf: idleView.tanHalf, eyeAboveGroundCells: 20, disabled: true }),
      }
    }

    // Verify Mobile/Low disable blocks compute even when impulses/emitters are added.
    shallowWater.setEnabled(false)
    shallowWater.addBoatWake(516000, 0, 664000, 120, 0, 14, 2.0)
    gpuSmoke.setEnabled(false)
    gpuSmoke.addBlastPlume(516000, 10, 664000, 20)
    {
      const enc = device.createCommandEncoder()
      const swLowRan = shallowWater.step(enc, { eye: idleView.eye, dt: 1 / 60, time: 0.1 })
      const sgLowRan = gpuSmoke.step(enc, { eye: idleView.eye, dt: 1 / 60, time: 0.1 })
      device.queue.submit([enc.finish()])
      await device.queue.onSubmittedWorkDone()
      wgslChecks.lowTierBlocked = !swLowRan && !sgLowRan
    }
    shallowWater.setEnabled(true)
    gpuSmoke.setEnabled(true)

    const shots = {}

    // ── 2. Pillar 1: Shallow-Water Compute Wakes, CFL Stress & Bay Shoreline Capture ──
    const sfBayOrigin = [516000, 0, 664000]
    const bayView = makeView([sfBayOrigin[0] + 65, 58, sfBayOrigin[2] + 150], [sfBayOrigin[0] + 10, 4, sfBayOrigin[2] - 10], 56)
    const sunDay = [0.50, 0.74, 0.45]
    // Run 48 frames of moving boat Kelvin wake + tire puddle splash + blast ring + extreme dt=0.25 CFL stress.
    for (let f = 0; f < 48; f++) {
      const enc = device.createCommandEncoder()
      const t = f / 60
      if (f < 28) {
        shallowWater.addBoatWake(sfBayOrigin[0] + 24 + f * 1.8, 0, sfBayOrigin[2] + 35 - f * 2.8, 70, -110, 16, 2.2)
        shallowWater.addTirePuddleSplash(sfBayOrigin[0] - 45, 18, sfBayOrigin[2] + 25 - f * 2.2, 0, -95, 0.85)
      }
      if (f === 12) {
        shallowWater.addBlastRing(sfBayOrigin[0] + 82, 0, sfBayOrigin[2] + 10, 24)
      }
      const stepDt = f === 30 || f === 31 ? 0.25 : 1 / 60
      // Shift camera slightly to test f64 integer-snapped recentering at SF coordinates.
      shallowWater.step(enc, {
        eye: [bayView.eye[0] + f * 0.4, bayView.eye[1], bayView.eye[2] - f * 0.3],
        dt: stepDt,
        time: t,
        seaLevel: 0,
        rain: 0.45,
      })
      device.queue.submit([enc.finish()])
    }
    await device.queue.onSubmittedWorkDone()

    const swField = await readRgba16fTex(shallowWater.fieldTexture, SHALLOW_WATER_GRID, SHALLOW_WATER_GRID)
    let swNan = 0, swMaxH = 0, swMaxFoam = 0, swActiveCells = 0, swEdgeMax = 0
    for (let y = 0; y < SHALLOW_WATER_GRID; y++) {
      for (let x = 0; x < SHALLOW_WATER_GRID; x++) {
        const i = (y * SHALLOW_WATER_GRID + x) * 4
        const h = swField[i], v = swField[i + 1], fm = swField[i + 2], sp = swField[i + 3]
        if (!Number.isFinite(h) || !Number.isFinite(v) || !Number.isFinite(fm) || !Number.isFinite(sp)) swNan++
        const ah = Math.abs(h)
        if (ah > swMaxH) swMaxH = ah
        if (fm > swMaxFoam) swMaxFoam = fm
        if (ah > 0.02 || fm > 0.05) swActiveCells++
        if (x === 0 || y === 0 || x === SHALLOW_WATER_GRID - 1 || y === SHALLOW_WATER_GRID - 1) {
          if (ah > swEdgeMax) swEdgeMax = ah
        }
      }
    }

    // Render calm backdrop vs wake+shoreline overlay and measure delta.
    {
      const enc0 = device.createCommandEncoder()
      drawBackdrop(enc0, bayView, 0, sunDay, 1.0, 1.0)
      device.queue.submit([enc0.finish()])
      await device.queue.onSubmittedWorkDone()
      const beforeBay = await readRgba16fTex(hdrTex, W, H)

      const enc1 = device.createCommandEncoder()
      drawBackdrop(enc1, bayView, 0, sunDay, 1.0, 1.0)
      const rp = enc1.beginRenderPass({ colorAttachments: [{ view: hdrView, loadOp: 'load', storeOp: 'store' }] })
      shallowWater.record(rp, {
        view: bayView, size: [W, H], depthView, time: 1.0, sunDir: sunDay, day: 1.0,
        seaLevel: 0, rain: 0.45, puddleY: 18, windXZ: [6, 3], bayOn: true,
      })
      rp.end()
      device.queue.submit([enc1.finish()])
      await device.queue.onSubmittedWorkDone()
      const afterBay = await readRgba16fTex(hdrTex, W, H)
      let bayDiffSum = 0, bayChangedPx = 0
      for (let i = 0; i < beforeBay.length; i += 4) {
        const d = Math.abs(afterBay[i] - beforeBay[i]) + Math.abs(afterBay[i + 1] - beforeBay[i + 1]) + Math.abs(afterBay[i + 2] - beforeBay[i + 2])
        if (d > 0.02) bayChangedPx++
        bayDiffSum += d
      }
      wgslChecks.shallowWater = {
        nanCount: swNan,
        maxH: swMaxH,
        maxFoam: swMaxFoam,
        activeCells: swActiveCells,
        edgeMax: swEdgeMax,
        changedPx: bayChangedPx,
        meanDiff: bayDiffSum / (W * H),
        boatGateOk:
          shouldEmitWaterWake(0 + WIND_SLOT_BASE_Y_OFFSET, 0) &&
          shouldEmitWaterWake(3 + WIND_SLOT_BASE_Y_OFFSET, 0) &&
          !shouldEmitWaterWake(18 + WIND_SLOT_BASE_Y_OFFSET, 0) &&
          !shouldEmitWaterWake(30 + WIND_SLOT_BASE_Y_OFFSET, 0),
      }
      if (wantShots) shots['01-water-wakes-shoreline.png'] = await toneMapToPng(0, 1.0, 0)
    }

    // ── 3. Pillar 2: Depth/Voxel-Colliding GPU Visual Debris Shards ─────────
    // First test dynamic-resolution screenBounce (alloc 512x288, active viewport 256x144).
    const dynDepthTex = device.createTexture({
      size: [512, 288], format: DEPTH, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
    })
    const dynDepthView = dynDepthTex.createView()
    {
      // Write a wall at distance 20 cells (depth = NEAR / 20 = 0.05) across the top-left 256x144 active viewport.
      const wallMod = await shader(device, 'v4-dyn-wall', `
        @vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
          let xy = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
          return vec4f(xy * 2.0 - 1.0, 0.0, 1.0);
        }
        @fragment fn fs() -> @builtin(frag_depth) f32 { return ${NEAR / 20}; }
      `)
      const wallPipe = await device.createRenderPipelineAsync({
        layout: 'auto',
        vertex: { module: wallMod, entryPoint: 'vs' },
        fragment: { module: wallMod, entryPoint: 'fs', targets: [] },
        depthStencil: { format: DEPTH, depthWriteEnabled: true, depthCompare: 'always' },
      })
      const enc = device.createCommandEncoder()
      const rp = enc.beginRenderPass({
        colorAttachments: [],
        depthStencilAttachment: { view: dynDepthView, depthLoadOp: 'clear', depthStoreOp: 'store', depthClearValue: 0 },
      })
      rp.setViewport(0, 0, 256, 144, 0, 1)
      rp.setScissorRect(0, 0, 256, 144)
      rp.setPipeline(wallPipe)
      rp.draw(3)
      rp.end()
      device.queue.submit([enc.finish()])
      await device.queue.onSubmittedWorkDone()
    }

    const dynDebris = await createGpuParticles(device, { capacity: 128, maxSpawnsPerFrame: 64, colorFormat: 'rgba16float' })
    const dynCam = makeView([0, 10, 0], [0, 10, -40], 60)
    // Emit shard flying directly toward the wall at z = -20 (starts at z = -15, vz = -120).
    dynDebris.emitRaw(0, 10, -15, 0, 0, -120, 2.0, 0.8, 0.4, 0.2, 0.8, 4.0, 2, 0.0, PARTICLE_CRUMB, 1.0, 0.7, 11)
    for (let f = 0; f < 6; f++) {
      const enc = device.createCommandEncoder()
      dynDebris.step(enc, {
        dt: 1 / 60, camera: dynCam, viewport: [256, 144], gravity: 0, groundBounce: false,
        collisionDepth: dynDepthView, screenBounce: true, frustumCull: true,
      })
      device.queue.submit([enc.finish()])
    }
    await device.queue.onSubmittedWorkDone()
    const dynPData = await readF32Buf(dynDebris.particleBuffer, 16)
    const dynBounced = dynPData[6] > 0 && dynPData[2] > -21.5
    dynDebris.destroy()
    dynDepthTex.destroy()

    // Full-size 3,000-shard mixed blast (glass + brick + concrete + HDR sparks) at SF coordinates.
    const blastAnchor = [516032, 0, 664000]
    const blastView = makeView([blastAnchor[0], 34, blastAnchor[2] + 95], [blastAnchor[0], 26, blastAnchor[2] - 80], 56)
    debris.setAnchor(blastAnchor)
    const spawnedShards = debris.emitDebrisBurst({
      center: [blastAnchor[0], 28, blastAnchor[2] - 60],
      radius: 26,
      count: 3000,
      material: 'mixed',
      speed: 135,
    })
    for (let f = 0; f < 16; f++) {
      const enc = device.createCommandEncoder()
      drawBackdrop(enc, blastView, 1, sunDay, 1.0, f / 60)
      debris.step(enc, {
        dt: 1 / 60,
        camera: blastView,
        viewport: [W, H],
        anchor: blastAnchor,
        groundY: 0,
        groundBounce: true,
        collisionDepth: depthView,
        screenBounce: true,
        sun: sunDay,
        day: 1.0,
        softDepthRange: 2.5,
      })
      if (f === 15) {
        const rp = enc.beginRenderPass({ colorAttachments: [{ view: hdrView, loadOp: 'load', storeOp: 'store' }] })
        debris.draw(rp, { depth: depthView })
        rp.end()
      }
      device.queue.submit([enc.finish()])
    }
    await device.queue.onSubmittedWorkDone()
    const debrisIndirect = await readU32Buf(debris.indirectBuffer, 4)
    const debrisHdr = await readRgba16fTex(hdrTex, W, H)
    let debrisNan = 0, debrisMaxHdr = 0
    for (let i = 0; i < debrisHdr.length; i += 4) {
      const r = debrisHdr[i], g = debrisHdr[i + 1], b = debrisHdr[i + 2]
      if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b)) debrisNan++
      const mx = Math.max(r, g, b)
      if (mx > debrisMaxHdr) debrisMaxHdr = mx
    }
    wgslChecks.debrisShards = {
      dynResScreenBounceOk: dynBounced,
      spawned: spawnedShards,
      visibleCount: debrisIndirect[1],
      nanCount: debrisNan,
      maxHdr: debrisMaxHdr,
    }
    if (wantShots) shots['02-debris-shards-blast.png'] = await toneMapToPng(0, 1.0, 0)

    // ── 4. Pillar 3A: GPU Compute 32^3 Buoyant Fire/Smoke Venting Through Broken Window ──
    const smokeSolid = new Uint8Array(SMOKE_GRID_SIZE * SMOKE_GRID_SIZE * SMOKE_GRID_SIZE)
    const setSolidCell = (x, y, z) => {
      if (x >= 0 && x < 32 && y >= 0 && y < 32 && z >= 0 && z < 32) {
        smokeSolid[x + (z << 5) + (y << 10)] = 1
      }
    }
    // Build a room with solid floor (y=2), solid ceiling (y=15), and solid front wall (z=20)
    // WITH a broken window aperture at x in [13..18], y in [9..14].
    for (let z = 8; z <= 20; z++) {
      for (let x = 8; x <= 23; x++) {
        setSolidCell(x, 2, z)
        setSolidCell(x, 15, z)
      }
    }
    for (let y = 2; y <= 15; y++) {
      for (let x = 8; x <= 23; x++) {
        setSolidCell(x, y, 8) // back wall
        const inWindow = x >= 13 && x <= 18 && y >= 9 && y <= 14
        if (!inWindow) setSolidCell(x, y, 20) // front wall with broken window!
      }
      for (let z = 8; z <= 20; z++) {
        setSolidCell(8, y, z)
        setSolidCell(23, y, z)
      }
    }
    gpuSmoke.uploadSolidMask(smokeSolid)

    // Place volume centered at [0, 128, 0] -> origin = [-128, 0, -128], so:
    //   floor y=2 -> world y=16, ceiling y=15 -> world y=120, broken window x=[13..18] (-24..24), y=[9..14] (72..112), wall z=20 -> world z=32!
    const smokeCam = makeView([68, 108, 225], [0, 96, 36], 52)
    gpuSmoke.addEmitter({
      x: 0, y: 28, z: 0, // inside room at grid (16, 3.5, 16) — 4 cells behind the broken window at z=20
      radius: 22, height: 96, densityRate: 6.0, temperature: 6.2, upwardVel: 180, swirl: 30, kind: 0, ttl: 8.0,
    })
    for (let f = 0; f < 60; f++) {
      const enc = device.createCommandEncoder()
      const stepDt = f === 25 ? 0.20 : 1 / 30
      gpuSmoke.step(enc, { eye: [0, 128, 0], dt: stepDt, time: f / 30, windXZ: [6, 56] })
      device.queue.submit([enc.finish()])
    }
    await device.queue.onSubmittedWorkDone()

    const { scalars: smokeScalars, velocities: smokeVels } = await gpuSmoke.readbackState()
    let smokeNan = 0, smokeMaxVel = 0, solidLeak = 0, ceilingPool = 0, ventedOutside = 0
    for (let y = 0; y < 32; y++) {
      for (let z = 0; z < 32; z++) {
        for (let x = 0; x < 32; x++) {
          const cell = x + (z << 5) + (y << 10)
          const o = cell * 4
          const d = smokeScalars[o], tp = smokeScalars[o + 1]
          const vx = smokeVels[o], vy = smokeVels[o + 1], vz = smokeVels[o + 2]
          if (!Number.isFinite(d) || !Number.isFinite(tp) || !Number.isFinite(vx) || !Number.isFinite(vy) || !Number.isFinite(vz)) smokeNan++
          const vm = Math.max(Math.abs(vx), Math.abs(vy), Math.abs(vz))
          if (vm > smokeMaxVel) smokeMaxVel = vm
          if (smokeSolid[cell] && d > 1e-4) solidLeak += d
          if (y === 14 && z >= 10 && z <= 19 && x >= 10 && x <= 21) ceilingPool += d
          if (z >= 21 && z <= 27 && x >= 11 && x <= 20 && y >= 9 && y <= 24) ventedOutside += d
        }
      }
    }
    {
      const enc = device.createCommandEncoder()
      drawBackdrop(enc, smokeCam, 2, sunDay, 0.85, 1.5)
      const rp = enc.beginRenderPass({ colorAttachments: [{ view: hdrView, loadOp: 'load', storeOp: 'store' }] })
      gpuSmoke.record(rp, { view: smokeCam, size: [W, H], depthView, time: 1.5, sunDir: sunDay, day: 0.85 })
      rp.end()
      device.queue.submit([enc.finish()])
      await device.queue.onSubmittedWorkDone()
      if (wantShots) shots['03-smoke-window-venting.png'] = await toneMapToPng(0.1, 0.85, 0)
    }
    wgslChecks.gpuSmoke = {
      nanCount: smokeNan,
      maxVel: smokeMaxVel,
      solidLeak,
      ceilingPool,
      ventedOutside,
    }

    // ── 5. Pillar 3B: Rolling Cloud Shadows, Coastal Marine Fog, Neon Bleed, Night Dome, Rain Curtains & Heat Mirage ──
    const streetView = makeView([0, 26, 120], [0, 56, -400], 58)
    // 5a. Clear & Style C daylight (#1407, coverage <= 0.56) => rolling cloud shadows strictly 1.0!
    {
      const enc = device.createCommandEncoder()
      volClouds.update(enc, {
        renderSize: [W, H], cameraPosKm: [0, 0.05, 0], cameraForward: streetView.forward, cameraRight: streetView.right, cameraUp: streetView.up,
        tanHalfFovY: streetView.tanHalf, aspect: ASPECT, sunDir: sunDay, coverage: 0.50, time: 2.0, reset: true,
      })
      device.queue.submit([enc.finish()])
      await device.queue.onSubmittedWorkDone()
      const clearShadow = await readRgba16fTex(volClouds.cloudShadowTexture, 128, 128)
      let minClear = 2.0
      for (let i = 0; i < clearShadow.length; i += 4) if (clearShadow[i] < minClear) minClear = clearShadow[i]
      wgslChecks.cloudShadowClear = { minTrans: minClear, active: volClouds.cloudShadowActive }
    }
    // 5b. Coastal overcast (coverage = 0.78) => spatially varying rolling cloud ground shadows (< 0.85).
    const duskSun = [0.42, 0.24, -0.87]
    {
      const enc = device.createCommandEncoder()
      volClouds.update(enc, {
        renderSize: [W, H], cameraPosKm: [0, 0.05, 0], cameraForward: streetView.forward, cameraRight: streetView.right, cameraUp: streetView.up,
        tanHalfFovY: streetView.tanHalf, aspect: ASPECT, sunDir: duskSun, coverage: 0.78, time: 14.0, reset: true,
      })
      device.queue.submit([enc.finish()])
      await device.queue.onSubmittedWorkDone()
      const cloudyShadow = await readRgba16fTex(volClouds.cloudShadowTexture, 128, 128)
      let minCloud = 2.0, maxCloud = 0.0
      for (let i = 0; i < cloudyShadow.length; i += 4) {
        if (cloudyShadow[i] < minCloud) minCloud = cloudyShadow[i]
        if (cloudyShadow[i] > maxCloud) maxCloud = cloudyShadow[i]
      }
      wgslChecks.cloudShadowOvercast = { minTrans: minCloud, maxTrans: maxCloud, active: volClouds.cloudShadowActive }
    }
    // 5c. Twilight coastal avenue: overhead volumetric clouds + rolling cloud shadows + neon/taillight fog bleed + urban horizon dome + distant rain curtains.
    {
      froxel.beginLights()
      froxel.addPoint(-42, 22, -45, 7.5, 0.45, 0.30, 170, 42, 0.52, 1.4)   // vivid crimson taillight / neon sign fog bleed
      froxel.addPoint(42, 30, -115, 0.30, 4.2, 7.5, 190, 48, 0.52, 1.4)    // vivid cyan neon sign fog bleed
      froxel.addPoint(0, 24, -240, 6.2, 3.1, 0.55, 240, 60, 0.52, 1.2)     // warm amber streetlamp fog cone
      const enc = device.createCommandEncoder()
      drawBackdrop(enc, streetView, 3, duskSun, 0.24, 6.0, 0.58, 0.85)
      volClouds.compositeSky(enc, {
        target: hdrView, format: 'rgba16float', depth: depthView, viewportSize: [W, H],
        cameraForward: streetView.forward, cameraRight: streetView.right, cameraUp: streetView.up,
        tanHalfFovY: streetView.tanHalf, aspect: ASPECT, camAltKm: 0.05,
      })
      froxel.update(enc, {
        view: streetView, aspect: ASPECT, time: 6.0, nearDist: 35, maxDist: 4200,
        baseDensity: 0.0024, heightDensity: 0.014, heightBase: 0, heightTop: 900, heightFalloff: 280,
        wind: [14, 0, 5], sunDir: duskSun, sunColor: [0.55, 0.48, 0.58], sunVisibility: 0.72,
        ambientSky: [0.10, 0.15, 0.26], ambientGround: [0.11, 0.08, 0.05],
        cloudShadowMap: volClouds.cloudShadowView, cloudShadowStrength: 1.0,
        rainCurtains: 0.95, nightUrbanDome: 0.92, neonBleedGain: 1.45, coastalDrift: 0.80,
        reset: true,
      })
      froxel.apply(enc, { target: hdrView, format: 'rgba16float', depth: depthView, viewportSize: [W, H], strength: 1.0, skyWeight: 0.65 })
      device.queue.submit([enc.finish()])
      await device.queue.onSubmittedWorkDone()
      const fogHdr = await readRgba16fTex(hdrTex, W, H)
      let fogNan = 0
      for (let i = 0; i < fogHdr.length; i += 4) {
        if (!Number.isFinite(fogHdr[i]) || !Number.isFinite(fogHdr[i + 1]) || !Number.isFinite(fogHdr[i + 2])) fogNan++
      }
      wgslChecks.coastalFroxel = { nanCount: fogNan }
      if (wantShots) shots['04-coastal-clouds-fog-night.png'] = await toneMapToPng(0.55, 0.24, 0.45)
    }
    // 5d. Hot-asphalt heat mirage pre-bloom Render Graph pass on sunlit dry street.
    {
      // Warm async pipeline first.
      const src = { texture: hdrTex, color: hdrView, size: [W, H], allocSize: [W, H], bloomSize: [W, H], bloomAllocSize: [W, H] }
      const mirageInput = {
        heatMirage: 0.85, time: 3.2, depthView, depthSize: [W, H],
        forward: streetView.forward, right: streetView.right, up: streetView.up, tanHalf: streetView.tanHalf,
        eyeAboveGroundCells: 22, windXZ: [5, 2],
      }
      let mirageOut = src
      for (let attempt = 0; attempt < 15; attempt++) {
        const enc = device.createCommandEncoder()
        drawBackdrop(enc, streetView, 3, sunDay, 1.0, 3.2, 0.45, 0)
        mirageOut = atmoOptics.apply(enc, src, mirageInput)
        device.queue.submit([enc.finish()])
        await device.queue.onSubmittedWorkDone()
        if (mirageOut !== src) break
        await new Promise((r) => setTimeout(r, 15))
      }
      const basePx = await readRgba16fTex(hdrTex, W, H)
      const mirPx = await readRgba16fTex(mirageOut.texture, W, H)
      let mirDiffPx = 0, mirNan = 0
      for (let i = 0; i < basePx.length; i += 4) {
        if (!Number.isFinite(mirPx[i]) || !Number.isFinite(mirPx[i + 1]) || !Number.isFinite(mirPx[i + 2])) mirNan++
        const d = Math.abs(mirPx[i] - basePx[i]) + Math.abs(mirPx[i + 1] - basePx[i + 1]) + Math.abs(mirPx[i + 2] - basePx[i + 2])
        if (d > 0.004) mirDiffPx++
      }
      wgslChecks.heatMirage = { ran: mirageOut !== src, diffPx: mirDiffPx, nanCount: mirNan, dispatches: atmoOptics.stats().dispatches }
    }

    // ── 6. Pillar 4: 120 fps GPU Compute SDF Sculpting & Exact Voxel Storage Parity ──
    const CLAY_KIND = 8 | (30 << 8)
    const sdfOrigin = [-32, 0, -32]
    const strokes = [
      { center: [0, 24, 0], shape: { type: 'sphere', radius: 13 }, operation: 'union', smooth: 0 },
      { center: [10, 28, 2], shape: { type: 'capsule', radius: 7, halfLength: 8 }, operation: 'union', smooth: 4.5, bend: 0.015 },
      { center: [-8, 22, -4], shape: { type: 'box', halfSize: [7, 7, 7] }, operation: 'union', smooth: 3.0, twist: 0.02, inflate: 1.0 },
      { center: [2, 26, 8], shape: { type: 'sphere', radius: 6.5 }, operation: 'carve', smooth: 2.0 },
    ]
    for (let i = 0; i < strokes.length; i++) gpuSdf.setStroke(i, strokes[i])
    {
      const enc = device.createCommandEncoder()
      gpuSdf.step(enc, { origin: sdfOrigin, clayKind: CLAY_KIND, voxelWorld: null })
      device.queue.submit([enc.finish()])
      await device.queue.onSubmittedWorkDone()
    }
    // Clean second step must self-idle at 0 dispatches!
    const sdfBeforeClean = gpuSdf.stats().dispatches
    {
      const enc = device.createCommandEncoder()
      const ranAgain = gpuSdf.step(enc, { origin: sdfOrigin, clayKind: CLAY_KIND, voxelWorld: null })
      device.queue.submit([enc.finish()])
      await device.queue.onSubmittedWorkDone()
      wgslChecks.sdfCleanIdle = !ranAgain && gpuSdf.stats().dispatches === sdfBeforeClean
    }

    const rb = await gpuSdf.readbackBrickmap()
    // Compare GPU brickmap kinds & 4x4x4 BrickTopo 64-bit masks against CPU `bakeSdfToCellRuns` inside [-16..16, 8..40, -16..16].
    const parityBox = [-16, 8, -16, 16, 40, 16]
    const cpuBaked = bakeSdfToCellRuns(strokes, parityBox, CLAY_KIND)
    const cpuMap = new Uint16Array(32 * 32 * 32)
    for (let i = 0; i < cpuBaked.runs.length; i += 5) {
      const x0 = cpuBaked.runs[i], x1 = cpuBaked.runs[i + 1], y = cpuBaked.runs[i + 2], z = cpuBaked.runs[i + 3], k = cpuBaked.runs[i + 4]
      for (let x = x0; x < x1; x++) {
        cpuMap[(x - parityBox[0]) + ((z - parityBox[2]) << 5) + ((y - parityBox[1]) << 10)] = k
      }
    }
    let parityMismatches = 0, cpuSolids = 0, gpuSolidsInBox = 0
    for (let y = parityBox[1]; y < parityBox[4]; y++) {
      for (let z = parityBox[2]; z < parityBox[5]; z++) {
        for (let x = parityBox[0]; x < parityBox[3]; x++) {
          const ci = (x - parityBox[0]) + ((z - parityBox[2]) << 5) + ((y - parityBox[1]) << 10)
          const gi = (x - sdfOrigin[0]) + ((z - sdfOrigin[2]) << 6) + ((y - sdfOrigin[1]) << 12)
          const ck = cpuMap[ci]
          const gk = rb.voxelKinds[gi]
          if (ck) cpuSolids++
          if (gk) gpuSolidsInBox++
          if (ck !== gk) parityMismatches++
        }
      }
    }
    // Verify EVERY single bit of all 4,096 4x4x4 BrickTopo masks matches `voxelKinds != 0`!
    let topoBitMismatches = 0
    for (let by = 0; by < SDF_BRICKS_PER_AXIS; by++) {
      for (let bz = 0; bz < SDF_BRICKS_PER_AXIS; bz++) {
        for (let bx = 0; bx < SDF_BRICKS_PER_AXIS; bx++) {
          const bIdx = bx + bz * SDF_BRICKS_PER_AXIS + by * SDF_BRICKS_PER_AXIS * SDF_BRICKS_PER_AXIS
          const lo = rb.brickTopo[bIdx * 2]
          const hi = rb.brickTopo[bIdx * 2 + 1]
          for (let ly = 0; ly < 4; ly++) {
            for (let lz = 0; lz < 4; lz++) {
              for (let lx = 0; lx < 4; lx++) {
                const bit = lx + (lz << 2) + (ly << 4)
                const hasBit = bit < 32 ? ((lo >>> bit) & 1) !== 0 : ((hi >>> (bit - 32)) & 1) !== 0
                const gx = (bx << 2) + lx, gy = (by << 2) + ly, gz = (bz << 2) + lz
                const hasKind = rb.voxelKinds[gx + (gz << 6) + (gy << 12)] !== 0
                if (hasBit !== hasKind) topoBitMismatches++
              }
            }
          }
        }
      }
    }
    // Verify `commitSubBoxToEdit` matches `bakeSdfToCellRuns` RLE runs AND preserves subBox bounds for carved air cells!
    const committed = await gpuSdf.commitSubBoxToEdit(parityBox)
    const commitMatchesRuns =
      committed.runs.length === cpuBaked.runs.length &&
      committed.runs.every((v, idx) => v === cpuBaked.runs[idx]) &&
      committed.edit.box[0] === parityBox[0] && committed.edit.box[3] === parityBox[3]
    const recOrig = gpuSdf.recommendedOrigin()
    const recommendedBrickAligned = Boolean(recOrig && recOrig[0] % 4 === 0 && recOrig[1] % 4 === 0 && recOrig[2] % 4 === 0)

    // Render real-time hardware-trilinear SDF brush preview with active hover brush ring.
    const sdfView = makeView([38, 44, 54], [2, 24, 0], 50)
    gpuSdf.setPreviewBrush({ center: [10, 32, 10], shape: { type: 'sphere', radius: 6.5 }, operation: 'carve', smooth: 2.0 })
    {
      const enc = device.createCommandEncoder()
      drawBackdrop(enc, sdfView, 4, sunDay, 1.0, 1.0)
      gpuSdf.step(enc, { origin: sdfOrigin, clayKind: CLAY_KIND, voxelWorld: null })
      const rp = enc.beginRenderPass({ colorAttachments: [{ view: hdrView, loadOp: 'load', storeOp: 'store' }] })
      gpuSdf.recordPreview(rp, { view: sdfView, size: [W, H], depthView, time: 1.0, sunDir: sunDay, day: 1.0 })
      rp.end()
      device.queue.submit([enc.finish()])
      await device.queue.onSubmittedWorkDone()
      if (wantShots) shots['05-sdf-sculpt-preview.png'] = await toneMapToPng(0, 1.0, 0)
    }
    // Verify bit-exact parity at San Francisco world coordinates (~516k, ~664k) using f64->f32 volume-local precision!
    const sfSdfBase = [516032, 0, 664000]
    const sfStrokes = [
      { center: [sfSdfBase[0] + 32, 24, sfSdfBase[2] + 32], shape: { type: 'sphere', radius: 11 }, operation: 'union', smooth: 0 },
      { center: [sfSdfBase[0] + 38, 26, sfSdfBase[2] + 36], shape: { type: 'sphere', radius: 6 }, operation: 'carve', smooth: 1.5 },
    ]
    const sfSdf = await createGpuSdfSculpt(device, { colorFormat: 'rgba16float', enabled: true })
    for (let i = 0; i < sfStrokes.length; i++) sfSdf.setStroke(i, sfStrokes[i])
    {
      const enc = device.createCommandEncoder()
      sfSdf.step(enc, { origin: sfSdfBase, clayKind: CLAY_KIND, voxelWorld: null })
      device.queue.submit([enc.finish()])
      await device.queue.onSubmittedWorkDone()
    }
    const sfParityBox = [sfSdfBase[0] + 16, 8, sfSdfBase[2] + 16, sfSdfBase[0] + 48, 40, sfSdfBase[2] + 48]
    const sfCommitted = await sfSdf.commitSubBoxToEdit(sfParityBox)
    const sfCpuBaked = bakeSdfToCellRuns(sfStrokes, sfParityBox, CLAY_KIND)
    const sfParityOk = sfCommitted.runs.length === sfCpuBaked.runs.length && sfCommitted.runs.every((v, idx) => v === sfCpuBaked.runs[idx])
    sfSdf.destroy()

    wgslChecks.sdfParity = {
      cpuSolids,
      gpuSolidsInBox,
      parityMismatches,
      topoBitMismatches,
      commitMatchesRuns,
      recommendedBrickAligned,
      sfParityOk,
      totalBricks: SDF_TOTAL_BRICKS,
      dirtyBricks: rb.dirtyBricks,
      changedVoxels: rb.changedVoxels,
    }

    // ── 7. Paced GPU Active Compute Budget Benchmark (<= 0.9 ms combined Desktop High) ──
    const paceCompute = async (fn, rounds = 20) => {
      // Warmup 4 iterations
      for (let w = 0; w < 4; w++) {
        const enc = device.createCommandEncoder()
        fn(enc, w)
        device.queue.submit([enc.finish()])
      }
      await device.queue.onSubmittedWorkDone()
      const t0 = performance.now()
      const enc = device.createCommandEncoder()
      for (let i = 0; i < rounds; i++) fn(enc, i)
      device.queue.submit([enc.finish()])
      await device.queue.onSubmittedWorkDone()
      return (performance.now() - t0) / rounds
    }

    const msShallowWater = await paceCompute((enc, i) => {
      shallowWater.addBoatWake(sfBayOrigin[0] + 20, 0, sfBayOrigin[2] + 10, 60, -80, 14, 1.5)
      shallowWater.step(enc, { eye: bayView.eye, dt: 1 / 60, time: 2 + i / 60, seaLevel: 0, rain: 0.4 })
    })
    const msDebris = await paceCompute((enc) => {
      debris.step(enc, {
        dt: 1 / 60, camera: blastView, viewport: [W, H], anchor: blastAnchor,
        groundY: 0, groundBounce: true, collisionDepth: depthView, screenBounce: true, sun: sunDay, day: 1.0,
      })
    })
    const msSmoke = await paceCompute((enc, i) => {
      gpuSmoke.step(enc, { eye: [0, 64, 0], dt: 1 / 60, time: 3 + i / 60, windXZ: [4, 24] })
    })
    const msSdf = await paceCompute((enc, i) => {
      gpuSdf.setPreviewBrush({ center: [10 + (i % 4) * 0.25, 32, 10], shape: { type: 'sphere', radius: 6.5 }, operation: 'carve', smooth: 2.0 })
      gpuSdf.step(enc, { origin: sdfOrigin, clayKind: CLAY_KIND, voxelWorld: null })
    })
    const totalActiveComputeMs = msShallowWater + msDebris + msSmoke + msSdf

    // Clean up all GPU resources.
    shallowWater.destroy()
    debris.destroy()
    gpuSmoke.destroy()
    gpuSdf.destroy()
    volClouds.destroy()
    froxel.destroy()
    atmoOptics.destroy()
    blit.destroy()
    hdrTex.destroy()
    depthTex.destroy()
    ldrTex.destroy()
    sceneUbo.destroy()

    return {
      wgslChecks,
      bench: {
        msShallowWater,
        msDebris,
        msSmoke,
        msSdf,
        totalActiveComputeMs,
      },
      shots,
    }
  }, { wantShots: Boolean(shotsDir) })

  if (shotsDir) {
    mkdirSync(shotsDir, { recursive: true })
    for (const [name, b64] of Object.entries(result.shots)) {
      writeFileSync(join(shotsDir, name), Buffer.from(b64, 'base64'))
      console.log(`saved ${join(shotsDir, name)}`)
    }
  }

  const c = result.wgslChecks
  const b = result.bench

  check(c.waterCausticsOk && c.cloudGroundShadowOk, 'WGSL upgraded caustics + cloud ground shadow compile in Dawn')
  check(
    !c.idleZero.swRan && !c.idleZero.sgRan && !c.idleZero.sdfRan &&
    !c.idleZero.swDrew && !c.idleZero.sgDrew && !c.idleZero.sdfDrew &&
    !c.idleZero.debrisActive && c.idleZero.debrisDispatches === 0 &&
    c.idleZero.swDispatches === 0 && c.idleZero.sgDispatches === 0 &&
    c.idleZero.sdfDispatches === 0 && c.idleZero.mirageDispatches === 0 &&
    c.idleZero.mirageIdleSame && !c.idleZero.mirageLowActive,
    `Zero idle cost: all 5 V4 systems run 0 dispatches & 0 draws when idle (${JSON.stringify(c.idleZero)})`,
  )
  check(c.lowTierBlocked, 'Mobile / Low disables shallow-water & 3D fire-grid compute at 0 ms')

  check(
    c.shallowWater.nanCount === 0 &&
    c.shallowWater.maxH > 0.05 && c.shallowWater.maxH <= 3.05 &&
    c.shallowWater.activeCells > 200 &&
    c.shallowWater.edgeMax < 0.35 &&
    c.shallowWater.changedPx > 4000 &&
    c.shallowWater.boatGateOk,
    `Pillar 1: 2D shallow-water wakes CFL-stable & boat/street wake gate verified (${JSON.stringify(c.shallowWater)})`,
  )

  check(
    c.debrisShards.dynResScreenBounceOk &&
    c.debrisShards.spawned === 3000 &&
    c.debrisShards.visibleCount > 1500 &&
    c.debrisShards.nanCount === 0 &&
    c.debrisShards.maxHdr > 1.5,
    `Pillar 2: GPU debris shards dynamic-res screenBounce + 3,000 shards + HDR sparks (${JSON.stringify(c.debrisShards)})`,
  )

  check(
    c.gpuSmoke.nanCount === 0 &&
    c.gpuSmoke.maxVel <= 14.05 &&
    c.gpuSmoke.solidLeak === 0 &&
    c.gpuSmoke.ceilingPool > 1.0 &&
    c.gpuSmoke.ventedOutside > 0.5,
    `Pillar 3A: 32^3 GPU buoyant smoke CFL-stable, zero wall leak, pools under ceiling & vents through broken window (${JSON.stringify(c.gpuSmoke)})`,
  )

  check(
    !c.cloudShadowClear.active && c.cloudShadowClear.minTrans > 0.999 &&
    c.cloudShadowOvercast.active && c.cloudShadowOvercast.minTrans < 0.85 &&
    c.cloudShadowOvercast.maxTrans - c.cloudShadowOvercast.minTrans > 0.15,
    `Pillar 3B: rolling cloud shadows strictly 1.0 in clear #1407 daylight and spatially modulating when cloudy (${JSON.stringify({ clear: c.cloudShadowClear, overcast: c.cloudShadowOvercast })})`,
  )

  check(
    c.coastalFroxel.nanCount === 0,
    `Pillar 3B: coastal froxel fog (marine drift, cloud shadows, neon bleed, night dome, rain curtains) 0 NaN/Inf (${JSON.stringify(c.coastalFroxel)})`,
  )

  check(
    c.heatMirage.ran && c.heatMirage.diffPx > 500 && c.heatMirage.nanCount === 0,
    `Pillar 3B: hot-asphalt heat mirage pre-bloom Render Graph pass refracts sunlit horizon with 0 NaN/Inf (${JSON.stringify(c.heatMirage)})`,
  )

  check(
    c.sdfCleanIdle &&
    c.sdfParity.cpuSolids > 4000 &&
    c.sdfParity.parityMismatches === 0 &&
    c.sdfParity.topoBitMismatches === 0 &&
    c.sdfParity.commitMatchesRuns &&
    c.sdfParity.recommendedBrickAligned &&
    c.sdfParity.sfParityOk &&
    c.sdfParity.dirtyBricks > 50,
    `Pillar 4: 120 fps GPU SDF brickmap sculpt self-idles when clean and matches CPU voxel storage & SF coords bit-exact (${JSON.stringify(c.sdfParity)})`,
  )

  console.log(
    `  perf  V4 active compute paced total: ${b.totalActiveComputeMs.toFixed(3)} ms (budget <= 0.900 ms; water=${b.msShallowWater.toFixed(3)}, debris=${b.msDebris.toFixed(3)}, smoke=${b.msSmoke.toFixed(3)}, sdf=${b.msSdf.toFixed(3)})`,
  )
  check(
    b.totalActiveComputeMs <= 0.90,
    `Combined active compute budget <= 0.90 ms Desktop High (got ${b.totalActiveComputeMs.toFixed(3)} ms)`,
  )

  await page.close()
} catch (err) {
  console.error(err)
  failures.push(err instanceof Error ? err.message : String(err))
} finally {
  await finish('fluids-debris-sculpt-v4')
}
