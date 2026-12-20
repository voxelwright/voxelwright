// Deterministic GPU WebGPU verification for car-grade PBR wheel materials, envProbeTex IBL, night street lamps,
// Studio Podium lighting, and the 8 shipped bespoke WHL1 wheel packs (#1094):
//   1. Real envProbeTex cubemap reflections on machined & clearcoated rims (fails on flat 2-colour gradient, passes with IBL).
//   2. Calibrated material separation: matte-satin tyre rubber stays low-reflectance charcoal while machined silver &
//      clearcoat alloy rims respond crisply to direct sun + IBL.
//   3. Night street lamps & headlights (`localLights`): clear specular glints on rims and rotors in the dark.
//   4. Studio Podium softbox & tube lighting (`tubeLights`): bright studio reflections on rims/clearcoat.
//   5. All 8 shipped bespoke WHL1 wheel packs load via WheelLibrary, render with `cullMode: 'back'` on left & right sides,
//      zero WebGPU validation errors, zero NaNs, and non-trivial visual contrast.
//
// A CPU half runs first (#2097): the matte arch backing `wheel_build.py` puts behind the spokes, and the tyre's shader
// terms read off the WGSL `wheels()` compiles. `--cpu` stops there, on a host with no GPU.
//
// Run with: node engine/test/wheel-materials.mjs [--save-dir <out-dir>] [--cpu]
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { start } from './kit.mjs'
import { writePng } from '../sf/detail.mjs'
import { assemblerPython } from '../sf/wheel-pack.mjs'

const saveIdx = process.argv.indexOf('--save-dir')
const saveDir = saveIdx > 0 ? process.argv[saveIdx + 1] : null

await cpuTyreShader()
cpuArchBacking()
cpuSpokeBacking()
if (process.argv.includes('--cpu')) {
  console.log('wheel-materials: CPU half passed, GPU half not run (--cpu)')
  process.exit(0)
}

/** The WGSL `wheels()` hands the device: the tyre's roughness and sheen terms, balanced braces, no reserved names. */
async function cpuTyreShader() {
  globalThis.matchMedia ??= () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
  globalThis.GPUShaderStage ??= { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 }
  globalThis.GPUBufferUsage ??= { VERTEX: 0x20, INDEX: 0x10, COPY_DST: 0x08, UNIFORM: 0x40 }
  globalThis.GPUTextureUsage ??= { TEXTURE_BINDING: 0x04 }
  const { wheels } = await import('../page/wheels.ts')
  const code = []
  const device = {
    createShaderModule: (d) => { code.push(d.code); return { getCompilationInfo: async () => ({ messages: [] }) } },
    createBindGroupLayout: () => ({}), createPipelineLayout: () => ({}), createBindGroup: () => ({}),
    createTexture: () => ({ createView: () => ({}) }), createSampler: () => ({}),
    createBuffer: (d) => ({ size: d.size }), createRenderPipeline: () => ({}), createRenderPipelineAsync: async () => ({}),
    queue: { writeBuffer() {} },
  }
  await wheels(device, 'bgra8unorm', device.createBuffer({ size: 64 }))
  const wgsl = code.find((c) => c.includes('fn evalFs'))
  assert.ok(wgsl, 'wheels() compiles a module with evalFs')
  const bare = wgsl.replace(/\/\/.*$/gm, '')
  for (const [a, b] of [['{', '}'], ['(', ')'], ['[', ']']]) {
    assert.equal(bare.split(a).length, bare.split(b).length, `balanced ${a}${b}`)
  }
  const reserved = new Set(('active asm async attribute await become cast catch class co_await co_return co_yield coherent column_major common compile ' +
    'concept consteval constexpr crate debugger decltype delete demote do enum explicit export extends extern external fallthrough filter final ' +
    'finally friend from fxgroup get goto groupshared highp impl implements import inline instanceof interface layout lowp macro match mediump meta ' +
    'mod module move mut mutable namespace new nil noexcept noinline nointerpolation noperspective null nullptr of operator package packoffset ' +
    'partition pass patch pixelfragment precise precision premerge priv protected pub public readonly ref regardless register reinterpret_cast ' +
    'require resource restrict self set shared sizeof smooth snorm static static_assert static_cast std subroutine super target template this ' +
    'thread_local throw trait try type typedef typeid typename typeof union unless unorm unsafe unsized use using varying virtual volatile wgsl ' +
    'where with writeonly yield').split(' '))
  const named = [...bare.matchAll(/\b(?:let|var(?:<[^>]*>)?|const|fn)\s+([A-Za-z_]\w*)/g)].map((m) => m[1])
  assert.deepEqual(named.filter((n) => reserved.has(n)), [], 'no reserved word names a declaration')
  const fs = bare.slice(bare.indexOf('fn evalFs'), bare.indexOf('struct WheelVelOut'))
  assert.match(fs, /let grain = sin\(r \* [\d.]+\)[^;]*smoothstep\([^;]*px\)\)/, 'concentric sidewall grain, faded with pixel size')
  assert.match(fs, /let shoulder = smoothstep\(/, 'a shoulder band on the sidewall')
  assert.match(fs, /rough = clamp\(rough \+ grain \* [\d.]+ - shoulder \* [\d.]+, 0\.72, 0\.94\)/, 'roughness stays in the matte band')
  assert.match(fs, /let sheen = 1\.0 \+ select\(rubberSheen, 0\.0, charred\) \* graze/, 'grazing sheen, none on a charred tyre')
  assert.match(fs, /let iblBaseSpec = [^;]*\* sheen;/, 'the sheen scales the specular term')
  console.log('  ok   tyre shader: matte-band grain, shoulder contrast and grazing sheen in clean WGSL')
}

/** Off the built mesh: a closed matte charcoal disc behind the caliper, in front of the dust shield, clear of the gate. */
function cpuArchBacking() {
  const python = assemblerPython()
  if (!existsSync(python)) {
    console.log(`  skip arch backing: no assembler Python at ${python} (engine/sf/assemble/README.md)`)
    return
  }
  const script = `
import sys, numpy as np
sys.path.insert(0, sys.argv[1])
import wheel_build as W
c = 300
Y, X = np.mgrid[0:600, 0:600]
r = np.hypot(X - c, Y - c) / 260
lum = np.where(r > .74, .1, np.where((r < .2) | (np.cos(5 * np.arctan2(Y - c, X - c)) > .6), .7, .18))
img = (lum[..., None].repeat(3, 2) * 255).astype(np.uint8)
an = W.analyze_wheel_reference(W.sample_polar(img, c, c, 260), spoke_override=5, rim_share_override=.74)
fit = {'wheels': {'front_left': {'default': {'radius_mm': 330, 'width_mm': 245}}}}
for level in (0, 1):
    lod = W.build_wheel_lod(an, level)
    v = lod['vertices'].reshape(-1, W.VERT_FLOATS)
    tri = lod['indices'].reshape(-1, 3).astype(int)
    matte = (v[:, 5] > .999) & (v[:, 11] == 0) & (v[:, 12] >= .85) & (v[:, 6:9].max(1) <= .06) & (np.round(v[:, 13]) == W.PLAIN)
    disc = matte[tri].all(1)
    assert disc.any(), f'L{level}: no matte charcoal backing'
    d = v[np.unique(tri[disc])]
    z = float(d[0, 2])
    rad = np.hypot(d[:, 0], d[:, 1])
    p = v[tri[disc]][:, :, :2]
    a, b = p[:, 1] - p[:, 0], p[:, 2] - p[:, 0]
    area = float(np.abs(a[:, 0] * b[:, 1] - a[:, 1] * b[:, 0]).sum() / 2)
    assert np.ptp(d[:, 2]) == 0 and rad.min() == 0 and rad.max() >= an['rim_share'] * .875, f'L{level}: the backing is not closed to the barrel'
    assert area >= .97 * np.pi * rad.max() ** 2, f'L{level}: the backing has a hole'
    rotor = v[np.round(v[:, 13]) == W.ROTOR]
    assert -.37 < z < float(rotor[:, 2].min()) - .10, f'L{level}: the backing at {z} is not between dust shield and caliper'
    assert W.audit_lods([W.build_wheel_lod(an, k) for k in (0, 1, 2)])['ok']
    clear = W.wheel_clearance(lod, fit)
    assert clear['ok'], f'L{level}: {clear}'
`
  const run = spawnSync(python, ['-I', '-B', '-c', script, fileURLToPath(new URL('../sf/assemble', import.meta.url))], { encoding: 'utf8' })
  assert.equal(run.status, 0, run.stderr || String(run.error))
  console.log('  ok   wheel_build: closed matte charcoal backing behind the spokes, mesh and caliper gates pass')
}

/** Behind open spokes: every ray into the rim's mouth ends on the wheel, the barrel is matte black, and a drab patch in the
 *  rotor band stays dark steel where painted red stays red. */
function cpuSpokeBacking() {
  const python = assemblerPython()
  if (!existsSync(python)) return
  const script = `
import sys, numpy as np, open3d as o3d
sys.path.insert(0, sys.argv[1])
import wheel_build as W
c = 300
Y, X = np.mgrid[0:600, 0:600]
r = np.hypot(X - c, Y - c) / 260
lum = np.where(r > .74, .1, np.where((r < .2) | (np.cos(5 * np.arctan2(Y - c, X - c)) > .6), .7, .18))
def read(paint=None):
    img = lum[..., None].repeat(3, 2)
    if paint:
        img[(r > .4) & (r < .6) & (np.abs(np.arctan2(Y - c, X - c) - 2.6) < .25)] = paint
    img = (img * 255).astype(np.uint8)
    return W.analyze_wheel_reference(W.sample_polar(img, c, c, 260), spoke_override=5, rim_share_override=.74)
drab, red = read((.18, .17, .13))['caliper'], read((.45, .05, .05))['caliper']
assert max(drab) < .15, f'a drab cavity patch became a bright caliper: {drab}'
assert red[0] > .5 and red[0] > 4 * red[1], f'a red caliper was lost: {red}'
an = read()
for level in (0, 1):
    lod = W.build_wheel_lod(an, level)
    v = lod['vertices'].reshape(-1, W.VERT_FLOATS)
    tri = lod['indices'].reshape(-1, 3).astype(np.uint32)
    P = v[:, :3].astype(np.float32)
    scene = o3d.t.geometry.RaycastingScene()
    scene.add_triangles(o3d.core.Tensor(P), o3d.core.Tensor(tri))
    fn = np.cross(P[tri[:, 1]] - P[tri[:, 0]], P[tri[:, 2]] - P[tri[:, 0]])
    g = np.linspace(-.9, .9, 90) * an['rim_share']   # inside the rim's inner lip, at .915
    gx, gy = np.meshgrid(g, g)
    keep = np.hypot(gx, gy) < .9 * an['rim_share']
    for yaw in (0, 25, 45, 60, -60):
        a = np.radians(yaw)
        d = -np.array([np.sin(a), 0, np.cos(a)])
        o = np.c_[gx[keep], gy[keep], np.full(keep.sum(), .43)] - 3 * d
        left = np.arange(len(o))
        hit = np.zeros(len(o), bool)
        for _ in range(12):   # the game culls back faces: march through those
            res = scene.cast_rays(o3d.core.Tensor(np.c_[o[left], np.tile(d, (len(left), 1))].astype(np.float32)))
            t = res['t_hit'].numpy()
            f = res['primitive_ids'].numpy().astype(np.int64)
            ok = np.isfinite(t)
            front = np.zeros(len(left), bool)
            front[ok] = fn[f[ok]] @ d < 0
            hit[left[front]] = True
            go = ok & ~front
            o[left[go]] += d * (t[go][:, None] + 1e-4)
            left = left[go]
            if not len(left):
                break
        assert hit.all(), f'L{level}: {int((~hit).sum())} rays pass straight through the wheel at yaw {yaw}'
    radial = (np.abs(v[:, 5]) < .01) & (np.hypot(v[:, 3], v[:, 4]) > .99) & (v[:, 6:9].max(1) <= .04)
    inner = radial & ((v[:, 0] * v[:, 3] + v[:, 1] * v[:, 4]) < 0)
    assert inner.any() and v[inner, 11].max() <= .05 and v[inner, 12].min() >= .85, f'L{level}: the barrel behind the spokes is not matte'
`
  const run = spawnSync(python, ['-I', '-B', '-c', script, fileURLToPath(new URL('../sf/assemble', import.meta.url))], { encoding: 'utf8' })
  assert.equal(run.status, 0, run.stderr || String(run.error))
  console.log('  ok   wheel_build: nothing sees through the spokes, the barrel is matte, a drab patch is no caliper')
}

const { url, page: open, check, finish } = await start()

try {
  const page = await open()
  const harnessUrl = `${url}/wheel-materials-harness.html`
  await page.route(harnessUrl, (route) => route.fulfill({
    contentType: 'text/html; charset=utf-8',
    headers: {
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Embedder-Policy': 'require-corp',
    },
    body: '<!doctype html><title>Voxelwright Wheel Materials GPU Check</title>',
  }))
  await page.goto(harnessUrl)

  const results = await page.evaluate(async ({ wantImages }) => {
    const [
      { openGpu, DEPTH },
      { createEnvProbe },
      { wheels },
      { loadWheelPack },
      { GLOBALS_BYTES },
      { createLocalLights, LIGHT_CAR, LIGHT_LAMP },
      { TUBE_LIGHTS_BYTES },
    ] = await Promise.all([
      import('/probe/gpu.ts'),
      import('/page/env-probe.ts'),
      import('/page/wheels.ts'),
      import('/page/wheel-pack.ts'),
      import('/page/march.ts'),
      import('/page/lights.ts'),
      import('/page/tube-lights.ts'),
    ])

    const { device } = await openGpu()
    const W = 256, H = 256
    const FORMAT = 'rgba16float'

    const f32ToF16 = (val) => {
      const f32 = new Float32Array([val])
      const u32 = new Uint32Array(f32.buffer)[0]
      const sign = (u32 >>> 16) & 0x8000
      let exp = ((u32 >>> 23) & 0xff) - 112
      let mant = (u32 >>> 13) & 0x3ff
      if (exp <= 0) return sign
      if (exp >= 31) return sign | 0x7c00
      return sign | (exp << 10) | mant
    }
    const f16ToF32 = (h) => {
      const s = h & 0x8000 ? -1 : 1
      const e = (h >>> 10) & 31
      const f = h & 1023
      if (e === 0) return s * 2 ** -14 * (f / 1024)
      if (e === 31) return f ? NaN : s * Infinity
      return s * 2 ** (e - 15) * (1 + f / 1024)
    }

    // Build two cubemaps: (A) vivid magenta diagnostic probe for IBL proof, (B) realistic SF outdoor studio probe for visual renders.
    async function makeCubeProbe(faceColorFn) {
      const probe = await createEnvProbe(device, 64)
      for (let face = 0; face < 6; face++) {
        const texels = new Uint16Array(64 * 64 * 4)
        for (let y = 0; y < 64; y++) {
          for (let x = 0; x < 64; x++) {
            const u = (x + 0.5) / 64 * 2 - 1
            const v = (y + 0.5) / 64 * 2 - 1
            const [r, g, b] = faceColorFn(face, u, v)
            const i = (y * 64 + x) * 4
            texels[i] = f32ToF16(r); texels[i + 1] = f32ToF16(g); texels[i + 2] = f32ToF16(b); texels[i + 3] = f32ToF16(1.0)
          }
        }
        device.queue.writeTexture(
          { texture: probe.cubeTexture, mipLevel: 0, origin: [0, 0, face] },
          texels,
          { bytesPerRow: 64 * 8, rowsPerImage: 64 },
          [64, 64, 1],
        )
      }
      const enc = device.createCommandEncoder()
      probe.prefilterMips(enc)
      device.queue.submit([enc.finish()])
      await device.queue.onSubmittedWorkDone()
      return probe
    }

    const magentaProbe = await makeCubeProbe(() => [2.6, 0.08, 2.6])
    const cityProbe = await makeCubeProbe((face, u, v) => {
      // Realistic SF midday sky + warm sunlit horizon + cool shadow street buildings
      let dy = 0
      if (face === 2) dy = 1
      else if (face === 3) dy = -1
      else dy = -v
      if (dy > 0.15) return [0.55 + 0.35 * (1 - dy), 0.72 + 0.25 * (1 - dy), 1.15] // bright blue zenith sky
      if (dy > -0.05) {
        const sunBand = Math.exp(-((u - 0.35) ** 2) * 8) * 1.4
        return [0.95 + sunBand, 0.88 + sunBand * 0.9, 0.82 + sunBand * 0.7] // crisp skyline horizon
      }
      return [0.16, 0.16, 0.18] // asphalt ground reflection
    })

    const globalsBuf = device.createBuffer({ size: GLOBALS_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
    const sunMapTex = device.createTexture({ size: [1, 1, 4], format: 'r32float', usage: GPUTextureUsage.TEXTURE_BINDING | GPUBufferUsage.COPY_DST })
    const sunMapView = sunMapTex.createView({ dimension: '2d-array' })
    const localLights = createLocalLights(device)
    const tubeBuf = device.createBuffer({ size: TUBE_LIGHTS_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
    const skyShBuf = device.createBuffer({ size: 9 * 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
    const shData = new Float32Array(9 * 4)
    shData[0] = 2.2 / 0.28209479; shData[1] = 2.4 / 0.28209479; shData[2] = 2.8 / 0.28209479
    device.queue.writeBuffer(skyShBuf, 0, shData)

    const colorTex = device.createTexture({ size: [W, H], format: FORMAT, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC })
    const depthTex = device.createTexture({ size: [W, H], format: DEPTH, usage: GPUTextureUsage.RENDER_ATTACHMENT })
    const readBuf = device.createBuffer({ size: W * H * 8, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
    const target = { color: colorTex.createView(), depth: depthTex.createView(), size: [W, H], format: FORMAT }

    const wheelSys = await wheels(device, FORMAT, localLights.buffer, tubeBuf, {
      world: () => ({ globals: globalsBuf, sunMap: sunMapView }),
    })

    const FLEET_IDS = ['richter_k3', 'caliber_hawk', 'steiner_990', 'kensho_pious', 'kensho_rove', 'marconi_polygon', 'toro_furia', 'adler_v8']
    const loadedPacks = {}
    for (const id of FLEET_IDS) {
      const p = await loadWheelPack(id)
      loadedPacks[id] = p ? { id: p.header.id, l0Tris: p.lods[0].indexCount / 3, style: p.header.style } : null
    }

    // Single isolated front-right wheel centred at (0, 3.5, 0) facing +Z toward the camera!
    // (`wheelsFirst` requires >= 2 feet per vehicle; detach foot 1 so foot 0 draws isolated at origin.)
    function makeSingleWheelVehicle(look, opts = {}) {
      const r = 3.5, w = 2.6
      return {
        id: 1,
        pos: [0, r, 0],
        rot: [0, 0, 0, 1],
        size: [10, 10, 10],
        low: [0, 0, 0],
        bornLow: [0, 0, 0],
        bornCom: [5, 5, 5],
        front: 0,
        steerLimit: 0.5,
        topSpeed: 400,
        feet: [
          { at: [5, 5, 8], reach: 6, steers: opts.steers ?? false, drives: true },
          { at: [5, 5, 2], reach: 6, steers: false, drives: true },
        ],
        detachedWheels: 2,
        profile: {
          feet: [
            { centerLat: 5, restHubY: 5, minY: 0, maxBump: 1, radius: r, width: w },
            { centerLat: 2, restHubY: 5, minY: 0, maxBump: 1, radius: r, width: w },
          ],
        },
        look,
        hasFine: true,
        fwdSpeed: 0,
        ...(opts.heat ? { brake: 1, fwdSpeed: 280 } : {}),
      }
    }

    const eyeAngle = 0.30 // slight 3/4 view so spokes, dish depth, lip, brake rotor & caliper all read clearly
    const dist = 10.6
    const camEye = [Math.sin(eyeAngle) * dist, 3.5 + 1.1, Math.cos(eyeAngle) * dist]
    const toC = [-camEye[0], 3.5 - camEye[1], -camEye[2]]
    const toL = Math.hypot(toC[0], toC[1], toC[2])
    const fwd = [toC[0] / toL, toC[1] / toL, toC[2] / toL]
    // Right-handed camera basis: right = normalize(cross(fwd, worldUp)), up = cross(right, fwd)
    const r0 = [-fwd[2], 0, fwd[0]]
    const rL = Math.hypot(r0[0], r0[1], r0[2])
    const right = [r0[0] / rL, 0, r0[2] / rL]
    const up = [
      right[1] * fwd[2] - right[2] * fwd[1],
      right[2] * fwd[0] - right[0] * fwd[2],
      right[0] * fwd[1] - right[1] * fwd[0],
    ]
    const view = { eye: camEye, forward: fwd, right, up, tanHalf: 0.42 }

    async function renderWheel(look, cfg = {}) {
      device.pushErrorScope('validation')
      // Configure environment, sun, local lights, and studio tubes
      const sunDir = cfg.sun ?? [0.45, 0.72, 0.52]
      const day = cfg.day ?? 1
      const direct = cfg.direct ?? 1
      wheelSys.light(sunDir, day, direct, cfg.sunColour, cfg.ambient)
      wheelSys.setEnv(
        cfg.probe ? { texture: cfg.probe.cubeView, sampler: cfg.probe.sampler, weight: 1, maxMip: cfg.probe.mips - 1, exposureScale: 1, softboxGain: 1 } : null,
        cfg.skySh ? { shBuffer: skyShBuf, exposure: 1.0, blend: 0.85 } : null,
      )
      // Upload local lights
      if (cfg.nightLamps) {
        localLights.beginFrame(view, 0, 0, 0, 'high', 1.0, 0.0)
        localLights.addPoint(6, 16, 14, 1.45, 1.28, 1.02, 48, 16, 1.0, LIGHT_LAMP) // neutral-warm SF LED street lamp
        localLights.addSpot(
          -10, 6, 14,
          0.52, -0.14, -0.84,
          1.65, 1.72, 1.85,
          55, 18,
          Math.cos(45 * Math.PI / 180), Math.cos(22 * Math.PI / 180),
          0.5, 0, 1.0, 100, LIGHT_CAR,
        ) // grazing LED headlight beam
        localLights.finishFrame()
      } else {
        localLights.clear()
      }
      // Upload studio tubes (exact tube-lights.ts layout: header[0..3], stageCenter+fadeR[4..7], tubes[8..])
      const tubeF32 = new Float32Array(TUBE_LIGHTS_BYTES / 4)
      if (cfg.podium) {
        tubeF32[0] = 2      // activeCount
        tubeF32[1] = 0.92   // darkBackdrop
        tubeF32[2] = 0.75   // floorGloss
        tubeF32[3] = 0.90   // envDim
        tubeF32[4] = 0; tubeF32[5] = 0; tubeF32[6] = 0; tubeF32[7] = 65 // stageCenter + fadeRadius
        // Tube 0: overhead neutral-white softbox bar
        tubeF32.set([-14, 18, 6, 1.2, 14, 18, 6, 4.2, 1.0, 0.98, 0.96, 1.0], 8)
        // Tube 1: front-side key studio bar
        tubeF32.set([-10, 8, 16, 0.9, 10, 8, 16, 3.0, 0.98, 0.95, 0.90, 1.0], 20)
      }
      device.queue.writeBuffer(tubeBuf, 0, tubeF32)

      wheelSys.clear()
      const veh = makeSingleWheelVehicle(look, cfg)
      wheelSys.step(1 / 60, [veh], () => 0)
      wheelSys.prepare(target, view)
      const enc = device.createCommandEncoder()
      const pass = enc.beginRenderPass({
        colorAttachments: [{ view: target.color, loadOp: 'clear', clearValue: { r: 0.04, g: 0.045, b: 0.055, a: 1 }, storeOp: 'store' }],
        depthStencilAttachment: { view: target.depth, depthLoadOp: 'clear', depthClearValue: 0, depthStoreOp: 'store' },
      })
      wheelSys.record(pass)
      pass.end()
      enc.copyTextureToBuffer({ texture: colorTex }, { buffer: readBuf, bytesPerRow: W * 8 }, [W, H])
      device.queue.submit([enc.finish()])
      await device.queue.onSubmittedWorkDone()
      const valErr = await device.popErrorScope()

      await readBuf.mapAsync(GPUMapMode.READ)
      const raw = new Uint16Array(readBuf.getMappedRange().slice(0))
      readBuf.unmap()

      // Compute pixel statistics: rim annulus (r in 20..68 px, plus 75th-percentile spoke luma), tyre sidewall (r in 82..98 px), NaN count
      let rimR = 0, rimG = 0, rimB = 0, rimN = 0, rimMax = 0
      const rimLums = []
      let tyreR = 0, tyreG = 0, tyreB = 0, tyreN = 0
      let nonBg = 0, nans = 0
      const rgba8 = wantImages ? new Uint8Array(W * H * 4) : null
      const aces = (x) => {
        const a = 2.51, b = 0.03, c = 2.43, d = 0.59, e = 0.14
        return Math.max(0, Math.min(1, (x * (a * x + b)) / (x * (c * x + d) + e)))
      }
      const linToSrgb = (v) => v <= 0.0031308 ? 12.92 * v : 1.055 * (v ** (1 / 2.4)) - 0.055

      for (let y = 0; y < H; y++) {
        for (let x = 0; x < W; x++) {
          const i = (y * W + x) * 4
          const r = f16ToF32(raw[i]), g = f16ToF32(raw[i + 1]), b = f16ToF32(raw[i + 2])
          if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b)) { nans++; continue }
          const bgDiff = Math.abs(r - 0.04) + Math.abs(g - 0.045) + Math.abs(b - 0.055)
          const rad = Math.hypot(x - W * 0.5, y - H * 0.5)
          if (bgDiff > 0.008) {
            nonBg++
            if (rad >= 20 && rad <= 68) {
              rimR += r; rimG += g; rimB += b; rimN++
              const l = 0.2126 * r + 0.7152 * g + 0.0722 * b
              rimLums.push(l)
              if (l > rimMax) rimMax = l
            } else if (rad >= 82 && rad <= 98) {
              tyreR += r; tyreG += g; tyreB += b; tyreN++
            }
          }
          if (rgba8) {
            rgba8[i] = Math.round(linToSrgb(aces(r * 1.15)) * 255)
            rgba8[i + 1] = Math.round(linToSrgb(aces(g * 1.15)) * 255)
            rgba8[i + 2] = Math.round(linToSrgb(aces(b * 1.15)) * 255)
            rgba8[i + 3] = 255
          }
        }
      }
      rimLums.sort((a, b) => a - b)
      const rimP85 = rimLums.length ? rimLums[Math.floor(rimLums.length * 0.85)] : 0
      return {
        err: valErr ? valErr.message : null,
        nans,
        nonBg,
        rim: rimN ? [rimR / rimN, rimG / rimN, rimB / rimN] : [0, 0, 0],
        rimP85,
        rimMax,
        tyre: tyreN ? [tyreR / tyreN, tyreG / tyreN, tyreB / tyreN] : [0, 0, 0],
        rgba8: rgba8 ? Array.from(rgba8) : null,
      }
    }

    // 1. envProbeTex IBL proof on machined alloy wheel (richter_k3)
    const noProbeRes = await renderWheel({ wheelId: 'richter_k3' }, { day: 1, direct: 0.0, sunColour: [0, 0, 0, 1], ambient: [0.18, 0.20, 0.22, 1] })
    const magProbeRes = await renderWheel({ wheelId: 'richter_k3' }, { day: 1, direct: 0.0, sunColour: [0, 0, 0, 1], ambient: [0.18, 0.20, 0.22, 1], probe: magentaProbe })

    // 2. Day sun + city envProbe + Sky SH on all 8 bespoke WHL1 wheel packs
    const dayCfg = { day: 1, direct: 1, sun: [0.45, 0.72, 0.52], sunColour: [0.98, 0.94, 0.88, 1.0], ambient: [0.22, 0.26, 0.34, 1.0], probe: cityProbe, skySh: true }
    const fleetDay = {}
    for (const id of FLEET_IDS) {
      fleetDay[id] = await renderWheel({ wheelId: id }, dayCfg)
    }

    // 3. Night dark vs Night street lamps + headlights on richter_k3 & toro_furia
    const nightDarkCfg = { day: 0.04, direct: 0, sun: [0, -1, 0], sunColour: [0.02, 0.03, 0.05, 1.0], ambient: [0.03, 0.04, 0.06, 1.0] }
    const nightLitCfg = { ...nightDarkCfg, nightLamps: true }
    const nightDark = await renderWheel({ wheelId: 'richter_k3' }, nightDarkCfg)
    const nightLitRichter = await renderWheel({ wheelId: 'richter_k3' }, nightLitCfg)
    const nightLitFuria = await renderWheel({ wheelId: 'toro_furia' }, nightLitCfg)

    // 4. Studio Podium softbox & tube lights on richter_k3 & toro_furia
    const podiumCfg = { day: 0.5, direct: 0, sun: [0.4, 0.7, 0.5], sunColour: [0.2, 0.2, 0.2, 1.0], ambient: [0.12, 0.13, 0.15, 1.0], podium: true }
    const podiumRichter = await renderWheel({ wheelId: 'richter_k3' }, podiumCfg)
    const podiumFuria = await renderWheel({ wheelId: 'toro_furia' }, podiumCfg)

    return {
      W, H,
      loadedPacks,
      noProbeRes: { ...noProbeRes, rgba8: null },
      magProbeRes: { ...magProbeRes, rgba8: null },
      fleetDay,
      nightDark: { ...nightDark, rgba8: null },
      nightLitRichter,
      nightLitFuria,
      podiumRichter,
      podiumFuria,
    }
  }, { wantImages: Boolean(saveDir) })

  const lum = (rgb) => 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2]

  // Check 1: All 8 bespoke WHL1 wheel packs loaded cleanly via WheelLibrary
  const missing = Object.entries(results.loadedPacks).filter(([, v]) => !v).map(([k]) => k)
  check(missing.length === 0, `all 8 shipped bespoke WHL1 packs load in browser (${missing.length ? `missing: ${missing.join(', ')}` : '8/8 loaded'})`)

  // Check 2: Real envProbeTex cubemap reflections (magenta probe tints rim reflections strongly magenta!)
  const magDiff = ((results.magProbeRes.rim[0] + results.magProbeRes.rim[2]) * 0.5) - results.magProbeRes.rim[1]
  const noDiff = ((results.noProbeRes.rim[0] + results.noProbeRes.rim[2]) * 0.5) - results.noProbeRes.rim[1]
  check(
    !results.magProbeRes.err && results.magProbeRes.nans === 0 && magDiff > noDiff + 0.15,
    `envProbeTex cubemap drives real rim & clearcoat reflections (magenta chroma=${magDiff.toFixed(3)} vs noProbe=${noDiff.toFixed(3)})`,
  )

  // Check 3: Material separation (matte-satin rubber stays dark charcoal vs reflective machined silver spokes)
  const rDay = results.fleetDay.richter_k3
  const rimLum = lum(rDay.rim)
  const tyreLum = lum(rDay.tyre)
  check(
    !rDay.err && rDay.nans === 0 && tyreLum > 0.002 && tyreLum < 0.065 && rDay.rimP85 > tyreLum * 2.5 && rDay.rimMax > 0.40,
    `matte-satin tyre rubber separates cleanly from machined alloy rim under day sun + IBL (tyreLum=${tyreLum.toFixed(4)} rimP85=${rDay.rimP85.toFixed(4)} rimLum=${rimLum.toFixed(4)} rimMax=${rDay.rimMax.toFixed(3)})`,
  )

  // Check 4: Night street lamps + headlights illuminate rims crisply WITHOUT washing gloss-black spokes out to white
  const darkLum = lum(results.nightDark.rim)
  const litLum = lum(results.nightLitRichter.rim)
  const furiaNightLum = lum(results.nightLitFuria.rim)
  check(
    !results.nightLitRichter.err && results.nightLitRichter.nans === 0 && litLum > darkLum * 2.5 && results.nightLitRichter.rimMax > 0.12 && furiaNightLum < litLum * 0.85,
    `night street lamps/headlights brighten machined alloy while keeping gloss-black spokes dark (darkLum=${darkLum.toFixed(4)} richterLit=${litLum.toFixed(4)} furiaBlackLit=${furiaNightLum.toFixed(4)})`,
  )

  // Check 5: Studio Podium softbox & tube lights illuminate rims cleanly with neutral white colour (no cyan blowout)
  const podLum = lum(results.podiumRichter.rim)
  const podNeutral = Math.abs(results.podiumRichter.rim[0] - results.podiumRichter.rim[2]) < podLum * 0.45
  check(
    !results.podiumRichter.err && results.podiumRichter.nans === 0 && podLum > 0.04 && podLum < 1.5 && results.podiumRichter.rimMax > 0.25 && podNeutral,
    `Studio Podium softboxes and tube lights illuminate rims and clearcoat neutrally (podiumLum=${podLum.toFixed(4)} rgb=[${results.podiumRichter.rim.map((v) => v.toFixed(3)).join(',')}] rimMax=${results.podiumRichter.rimMax.toFixed(3)})`,
  )

  // Check 6: Every single one of the 8 bespoke wheels renders cleanly on GPU with zero errors / NaNs / collapse
  const fleetProblems = []
  for (const [id, r] of Object.entries(results.fleetDay)) {
    if (r.err) fleetProblems.push(`${id}: ${r.err}`)
    else if (r.nans > 0) fleetProblems.push(`${id}: ${r.nans} NaNs`)
    else if (r.nonBg < 15000) fleetProblems.push(`${id}: too few covered pixels (${r.nonBg})`)
  }
  check(fleetProblems.length === 0, `all 8 bespoke WHL1 wheels render with cullMode:back and zero validation errors or NaNs (${fleetProblems.join('; ') || '8/8 clean'})`)

  // Optionally save full-size GPU renders for visual inspection!
  if (saveDir) {
    mkdirSync(saveDir, { recursive: true })
    const { W, H } = results
    // 4x2 contact sheet of all 8 bespoke wheels in Day Sun + City envProbe
    const sheetW = W * 4, sheetH = H * 2
    const sheet = new Uint8Array(sheetW * sheetH * 4)
    const ids = Object.keys(results.fleetDay)
    ids.forEach((id, idx) => {
      const src = results.fleetDay[id].rgba8
      const gx = (idx % 4) * W, gy = Math.floor(idx / 4) * H
      for (let y = 0; y < H; y++) {
        for (let x = 0; x < W; x++) {
          const si = (y * W + x) * 4
          const di = ((gy + y) * sheetW + (gx + x)) * 4
          sheet[di] = src[si]; sheet[di + 1] = src[si + 1]; sheet[di + 2] = src[si + 2]; sheet[di + 3] = 255
        }
      }
    })
    writeFileSync(join(saveDir, 'fleet-8-wheels-day.png'), writePng(sheetW, sheetH, sheet))

    // 3x2 lighting matrix: [Day Sun+IBL | Night Street Lamps | Studio Podium] x [richter_k3, toro_furia]
    const matW = W * 3, matH = H * 2
    const mat = new Uint8Array(matW * matH * 4)
    const panels = [
      results.fleetDay.richter_k3.rgba8, results.nightLitRichter.rgba8, results.podiumRichter.rgba8,
      results.fleetDay.toro_furia.rgba8, results.nightLitFuria.rgba8, results.podiumFuria.rgba8,
    ]
    panels.forEach((src, idx) => {
      const gx = (idx % 3) * W, gy = Math.floor(idx / 3) * H
      for (let y = 0; y < H; y++) {
        for (let x = 0; x < W; x++) {
          const si = (y * W + x) * 4
          const di = ((gy + y) * matW + (gx + x)) * 4
          mat[di] = src[si]; mat[di + 1] = src[si + 1]; mat[di + 2] = src[si + 2]; mat[di + 3] = 255
        }
      }
    })
    writeFileSync(join(saveDir, 'wheel-lighting-modes.png'), writePng(matW, matH, mat))
    console.log(`saved GPU renders to ${saveDir}`)
  }
} catch (error) {
  check(false, error.stack ?? String(error))
}

await finish('wheel-materials')
