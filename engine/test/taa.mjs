// Real headless Chrome WebGPU verification for engine/page/taa.ts (#165).
//
// Synthesizes a high-frequency GPU scene (thin ~1-px slanted grid lines, high-contrast HDR dots
// including rgb=[8.0, 2.0, 0.5] and >4.0 luminance emitters, and a moving foreground box) at 0.55x
// (352x198) into persistent allocated textures (640x360) with Halton(2, 3) jitter and exact
// analytic rg16float motion vectors, resolving to 640x360:
//   - Test 1: Static convergence & aliasing reduction vs 4x supersampled ground truth & raw bilinear.
//   - Test 2: Camera pan + moving foreground box tracking, disocclusion ghosting & hard reset.
//   - Test 3: HDR stability (zero NaNs/Infs/negatives, preserved HDR peak, zero black halo rings).
//   - Test 4: Dynamic resolution switching (0.50x/0.65x/0.85x/0.55x) with 0 reallocs & 0 GPU faults.
//
//   node engine/test/taa.mjs
import { start } from './kit.mjs'

const { url, page: open, check, failures, finish } = await start()

try {
  const page = await open({ size: [800, 600], dpr: 1 })
  const harnessUrl = `${url}/taa-harness.html`
  await page.route(harnessUrl, (route) =>
    route.fulfill({
      status: 200,
      contentType: 'text/html; charset=utf-8',
      headers: {
        'Cross-Origin-Opener-Policy': 'same-origin',
        'Cross-Origin-Embedder-Policy': 'require-corp',
      },
      body: '<!doctype html><meta charset="utf-8"><title>Voxelwright TAA WebGPU Test</title>',
    }),
  )
  await page.goto(harnessUrl)

  const report = await page.evaluate(async () => {
    /** @type {any} */
    const gpuMod = await import('/probe/gpu.ts')
    /** @type {any} */
    const taaMod = await import('/page/taa.ts')

    const gpu = await gpuMod.openGpu()
    const { device } = gpu
    const adapterInfo = gpu.adapter?.info
      ? `${gpu.adapter.info.vendor || 'unknown'} ${gpu.adapter.info.architecture || gpu.adapter.info.description || ''}`.trim()
      : 'unknown'

    const OUT_W = 640
    const OUT_H = 360
    const RENDER_W = 352 // 0.55x of 640
    const RENDER_H = 198 // 0.55x of 360

    // Verify Halton(2, 3) helper bounds and NDC helper before GPU passes.
    const jitterSamples = []
    for (let i = 0; i < 16; i++) {
      const j = taaMod.haltonJitter(i, RENDER_W, RENDER_H)
      const ndc = taaMod.haltonJitterNdc(i, RENDER_W, RENDER_H)
      jitterSamples.push({ j: [j[0], j[1]], ndc: [ndc[0], ndc[1]] })
    }
    const jitterInRange = jitterSamples.every(
      (s) => s.j[0] >= -0.5 && s.j[0] <= 0.5 && s.j[1] >= -0.5 && s.j[1] <= 0.5,
    )
    const jitterUnique = new Set(jitterSamples.map((s) => `${s.j[0].toFixed(5)},${s.j[1].toFixed(5)}`)).size === 16
    const jitterRepeats =
      taaMod.haltonJitter(0, RENDER_W, RENDER_H)[0] === taaMod.haltonJitter(16, RENDER_W, RENDER_H)[0] &&
      taaMod.haltonJitter(0, RENDER_W, RENDER_H)[1] === taaMod.haltonJitter(16, RENDER_W, RENDER_H)[1]

    // Synthetic GPU scene shader:
    //   - `fs_scene`: renders jittered render-res color (rgba16float), analytic velocity (rg16float), depth (depth24plus)
    //   - `fs_ref`:   renders 4x4 (16-tap) supersampled ground-truth reference at 640x360
    //   - `fs_bilin`: raw bilinear upscale baseline of the jittered render-res color texture
    const SCENE_WGSL = /* wgsl */ `
struct SceneU {
  // xy: active renderSize, zw: outputSize (640, 360)
  sizes: vec4f,
  // xy: current camera UV offset, zw: previous camera UV offset
  cam: vec4f,
  // xy: current box center (world UV), zw: previous box center (world UV)
  boxPos: vec4f,
  // xy: pixel jitter in render-res pixels, zw: uvScale (renderSize / allocSize)
  jitterScale: vec4f,
}

@group(0) @binding(0) var<uniform> u: SceneU;

struct VsOut {
  @builtin(position) pos: vec4f,
  @location(0) uv: vec2f,
}

@vertex fn vs(@builtin(vertex_index) i: u32) -> VsOut {
  let p = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  var out: VsOut;
  out.pos = vec4f(p * 2.0 - 1.0, 0.5, 1.0);
  out.uv = vec2f(p.x, 1.0 - p.y);
  return out;
}

struct EvalOut {
  col: vec3f,
  vel: vec2f,
  depth: f32,
}

fn evalScene(screenUV: vec2f) -> EvalOut {
  let worldUV = screenUV + u.cam.xy;
  let outSize = u.sizes.zw;

  // Background slate gradient (strictly > 0.16 so any dark halo ring is immediately detectable).
  var col = mix(vec3f(0.18, 0.21, 0.26), vec3f(0.25, 0.28, 0.33), clamp(worldUV.y, 0.0, 1.0));
  var depth = 0.005;
  var vel = u.cam.xy - u.cam.zw;

  // High-frequency ~1-px slanted grid lines tilted ~18 deg (tough aliasing & shimmer stress test).
  let p = worldUV * outSize;
  let ca = 0.9510565;
  let sa = 0.3090170;
  let rot = vec2f(p.x * ca - p.y * sa, p.x * sa + p.y * ca);
  let period = 13.0;
  let gx = abs(fract(rot.x / period + 0.5) - 0.5) * period;
  let gy = abs(fract(rot.y / period + 0.5) - 0.5) * period;
  let lineDist = min(gx, gy);
  let lineMask = 1.0 - smoothstep(0.48, 0.62, lineDist);
  col = mix(col, vec3f(0.88, 0.84, 0.76), lineMask);

  // Secondary finer diagonal hatch stripes in the right half for extra sub-pixel frequency content.
  let hatchP = (p.x * 0.848 + p.y * 0.530) / 7.5;
  let hatchDist = abs(fract(hatchP + 0.5) - 0.5) * 7.5;
  let hatchMask = (1.0 - smoothstep(0.45, 0.58, hatchDist)) * step(0.55, worldUV.x) * step(worldUV.x, 0.92) * step(0.12, worldUV.y) * step(worldUV.y, 0.88);
  col = mix(col, vec3f(0.76, 0.82, 0.92), hatchMask * 0.85);

  // High-contrast HDR emissive dots:
  //   Dot 0: exact rgb = [8.0, 2.0, 0.5] at worldUV (0.25, 0.30), radius 2.6 native px (clear uniform surround)
  //   Dot 1: >4.0 luminance rgb = [9.0, 5.0, 1.5] (Y_rec709 = 5.60) at worldUV (0.72, 0.28), radius 2.4 native px
  //   Dot 2: crisp small HDR dot rgb = [8.0, 2.0, 0.5] at worldUV (0.28, 0.72), radius 1.5 native px
  let d0 = length((worldUV - vec2f(0.25, 0.30)) * outSize);
  let d1 = length((worldUV - vec2f(0.72, 0.28)) * outSize);
  let d2 = length((worldUV - vec2f(0.28, 0.72)) * outSize);
  // Keep a clean flat background ring around Dot 0 (radius 3..10 px) for exact halo-ring verification.
  if (d0 < 10.0) {
    col = vec3f(0.22, 0.24, 0.28);
  }
  if (d0 < 2.6) {
    col = vec3f(8.0, 2.0, 0.5);
  }
  if (d1 < 2.4) {
    col = vec3f(9.0, 5.0, 1.5);
  }
  if (d2 < 1.5) {
    col = vec3f(8.0, 2.0, 0.5);
  }

  // Moving opaque foreground box (reversed-Z depth 0.25, much nearer than background 0.005).
  let rel = worldUV - u.boxPos.xy;
  let halfSize = vec2f(0.085, 0.115);
  if (abs(rel.x) < halfSize.x && abs(rel.y) < halfSize.y) {
    let localPx = rel * outSize;
    let stripe = abs(fract((localPx.x * 0.92 + localPx.y * 0.39) / 9.0 + 0.5) - 0.5) * 9.0;
    let sMask = 1.0 - smoothstep(0.55, 0.70, stripe);
    let border = step(halfSize.x - 0.004, abs(rel.x)) + step(halfSize.y - 0.006, abs(rel.y));
    var boxCol = mix(vec3f(0.14, 0.58, 0.64), vec3f(0.92, 0.42, 0.24), sMask);
    boxCol = mix(boxCol, vec3f(0.95, 0.92, 0.84), clamp(border, 0.0, 1.0));
    col = boxCol;
    depth = 0.25;
    vel = (u.boxPos.zw - u.boxPos.xy) + (u.cam.xy - u.cam.zw);
  }

  return EvalOut(col, vel, depth);
}

struct SceneFragOut {
  @location(0) col: vec4f,
  @location(1) vel: vec2f,
  @builtin(frag_depth) depth: f32,
}

@fragment fn fs_scene(@builtin(position) at: vec4f) -> SceneFragOut {
  // Exact jittered screen UV matching TAA's sign convention: (ix + 0.5 + jx) / renderW.
  let screenUV = (at.xy + u.jitterScale.xy) / u.sizes.xy;
  let e = evalScene(screenUV);
  return SceneFragOut(vec4f(e.col, 1.0), e.vel, e.depth);
}

@fragment fn fs_ref(@builtin(position) at: vec4f) -> @location(0) vec4f {
  // 4x4 (16-tap) supersampled ground-truth reference at native outputSize.
  let basePx = floor(at.xy);
  let outSize = u.sizes.zw;
  var acc = vec3f(0.0);
  for (var sy = 0; sy < 4; sy++) {
    for (var sx = 0; sx < 4; sx++) {
      let sub = (vec2f(f32(sx), f32(sy)) + 0.5) * 0.25;
      let uv = (basePx + sub) / outSize;
      acc += evalScene(uv).col;
    }
  }
  return vec4f(acc * (1.0 / 16.0), 1.0);
}
`

    const BILIN_WGSL = /* wgsl */ `
struct BilinU {
  uvScale: vec2f,
  invAlloc: vec2f,
}
@group(0) @binding(0) var srcTex: texture_2d<f32>;
@group(0) @binding(1) var samp: sampler;
@group(0) @binding(2) var<uniform> bu: BilinU;

struct VsOut {
  @builtin(position) pos: vec4f,
  @location(0) uv: vec2f,
}

@vertex fn vs(@builtin(vertex_index) i: u32) -> VsOut {
  let p = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  var out: VsOut;
  out.pos = vec4f(p * 2.0 - 1.0, 0.5, 1.0);
  out.uv = vec2f(p.x, 1.0 - p.y);
  return out;
}

@fragment fn fs_bilin(in: VsOut) -> @location(0) vec4f {
  let clampedUV = clamp(in.uv * bu.uvScale, bu.invAlloc * 0.5, bu.uvScale - bu.invAlloc * 0.5);
  return vec4f(textureSampleLevel(srcTex, samp, clampedUV, 0.0).rgb, 1.0);
}
`

    const [sceneMod, bilinMod] = await Promise.all([
      gpuMod.shader(device, 'taa-test-scene', SCENE_WGSL),
      gpuMod.shader(device, 'taa-test-bilin', BILIN_WGSL),
    ])

    const sceneLayout = device.createBindGroupLayout({
      entries: [{ binding: 0, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } }],
    })
    const scenePipeLayout = device.createPipelineLayout({ bindGroupLayouts: [sceneLayout] })
    const scenePipe = await device.createRenderPipelineAsync({
      label: 'taa-test-scene',
      layout: scenePipeLayout,
      vertex: { module: sceneMod, entryPoint: 'vs' },
      fragment: {
        module: sceneMod,
        entryPoint: 'fs_scene',
        targets: [{ format: 'rgba16float' }, { format: 'rg16float' }],
      },
      depthStencil: { format: 'depth32float', depthWriteEnabled: true, depthCompare: 'always' },
    })

    const refPipe = await device.createRenderPipelineAsync({
      label: 'taa-test-ref',
      layout: scenePipeLayout,
      vertex: { module: sceneMod, entryPoint: 'vs' },
      fragment: { module: sceneMod, entryPoint: 'fs_ref', targets: [{ format: 'rgba16float' }] },
    })

    const bilinLayout = device.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
        { binding: 1, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
        { binding: 2, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
      ],
    })
    const bilinPipe = await device.createRenderPipelineAsync({
      label: 'taa-test-bilin',
      layout: device.createPipelineLayout({ bindGroupLayouts: [bilinLayout] }),
      vertex: { module: bilinMod, entryPoint: 'vs' },
      fragment: { module: bilinMod, entryPoint: 'fs_bilin', targets: [{ format: 'rgba16float' }] },
    })

    // Persistent input textures allocated once at native 640x360; dynamic renderSize uses sub-viewport!
    const colorTex = device.createTexture({
      label: 'scene-color',
      size: [OUT_W, OUT_H],
      format: 'rgba16float',
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC,
    })
    const velTex = device.createTexture({
      label: 'scene-vel',
      size: [OUT_W, OUT_H],
      format: 'rg16float',
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    })
    const depthTex = device.createTexture({
      label: 'scene-depth',
      size: [OUT_W, OUT_H],
      format: 'depth32float',
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
    })
    const refTex = device.createTexture({
      label: 'scene-ref',
      size: [OUT_W, OUT_H],
      format: 'rgba16float',
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
    })
    const bilinTex = device.createTexture({
      label: 'scene-bilin',
      size: [OUT_W, OUT_H],
      format: 'rgba16float',
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
    })

    const colorView = colorTex.createView()
    const velView = velTex.createView()
    const depthView = depthTex.createView()
    const refView = refTex.createView()
    const bilinView = bilinTex.createView()

    const sceneUbo = device.createBuffer({ size: 64, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
    const bilinUbo = device.createBuffer({ size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
    const sceneBind = device.createBindGroup({ layout: sceneLayout, entries: [{ binding: 0, resource: { buffer: sceneUbo } }] })
    const linSampler = device.createSampler({ magFilter: 'linear', minFilter: 'linear' })
    const bilinBind = device.createBindGroup({
      layout: bilinLayout,
      entries: [
        { binding: 0, resource: colorView },
        { binding: 1, resource: linSampler },
        { binding: 2, resource: { buffer: bilinUbo } },
      ],
    })

    // IEEE-754 half-float (uint16) decoder preserving NaN/Inf/sign for exact rgba16float verification.
    /** @param {number} h */
    const f16ToF32 = (h) => {
      const sign = (h & 0x8000) !== 0 ? -1 : 1
      const exp = (h >> 10) & 0x1f
      const frac = h & 0x3ff
      if (exp === 0) return frac === 0 ? sign * 0 : sign * Math.pow(2, -14) * (frac / 1024)
      if (exp === 31) return frac === 0 ? sign * Infinity : NaN
      return sign * Math.pow(2, exp - 15) * (1 + frac / 1024)
    }

    const bytesPerRow = Math.ceil((OUT_W * 8) / 256) * 256
    const readBuf = device.createBuffer({
      size: bytesPerRow * OUT_H,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    })

    /** Reads back an OUT_W x OUT_H rgba16float texture into packed Float32Array (OUT_W * OUT_H * 4). */
    /** @param {GPUTexture} tex */
    const readRgba16f = async (tex) => {
      const enc = device.createCommandEncoder()
      enc.copyTextureToBuffer({ texture: tex }, { buffer: readBuf, bytesPerRow, rowsPerImage: OUT_H }, [OUT_W, OUT_H])
      device.queue.submit([enc.finish()])
      await readBuf.mapAsync(GPUMapMode.READ)
      const mapped = new Uint16Array(readBuf.getMappedRange())
      const out = new Float32Array(OUT_W * OUT_H * 4)
      const rowU16 = bytesPerRow >> 1
      for (let y = 0; y < OUT_H; y++) {
        const srcRow = y * rowU16
        const dstRow = y * OUT_W * 4
        for (let x = 0; x < OUT_W * 4; x++) {
          out[dstRow + x] = f16ToF32(mapped[srcRow + x])
        }
      }
      readBuf.unmap()
      return out
    }

    /** Perceptual tone-mapped [0, 1] RMSE so HDR spikes and SDR grid edges are weighted fairly. */
    /** @param {Float32Array} a @param {Float32Array} b @param {{x0:number,y0:number,x1:number,y1:number}} [rect] */
    const rmseTone = (a, b, rect) => {
      const x0 = rect ? rect.x0 : 0
      const y0 = rect ? rect.y0 : 0
      const x1 = rect ? rect.x1 : OUT_W
      const y1 = rect ? rect.y1 : OUT_H
      let sumSq = 0
      let count = 0
      for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
          const i = (y * OUT_W + x) * 4
          for (let c = 0; c < 3; c++) {
            const ta = a[i + c] / (1 + Math.max(0, a[i + c]))
            const tb = b[i + c] / (1 + Math.max(0, b[i + c]))
            const d = ta - tb
            sumSq += d * d
            count++
          }
        }
      }
      return Math.sqrt(sumSq / Math.max(1, count))
    }

    /** Linear RMSE on a region (ideal for SDR slanted grid lines & disocclusion strip). */
    /** @param {Float32Array} a @param {Float32Array} b @param {{x0:number,y0:number,x1:number,y1:number}} rect */
    const rmseLinear = (a, b, rect) => {
      let sumSq = 0
      let count = 0
      for (let y = rect.y0; y < rect.y1; y++) {
        for (let x = rect.x0; x < rect.x1; x++) {
          const i = (y * OUT_W + x) * 4
          for (let c = 0; c < 3; c++) {
            const d = a[i + c] - b[i + c]
            sumSq += d * d
            count++
          }
        }
      }
      return Math.sqrt(sumSq / Math.max(1, count))
    }

    /** @param {number} renderW @param {number} renderH @param {[number,number]} cam @param {[number,number]} prevCam @param {[number,number]} box @param {[number,number]} prevBox @param {readonly [number,number]} jitter */
    const writeSceneUniforms = (renderW, renderH, cam, prevCam, box, prevBox, jitter) => {
      device.queue.writeBuffer(
        sceneUbo,
        0,
        new Float32Array([
          renderW, renderH, OUT_W, OUT_H,
          cam[0], cam[1], prevCam[0], prevCam[1],
          box[0], box[1], prevBox[0], prevBox[1],
          jitter[0], jitter[1], renderW / OUT_W, renderH / OUT_H,
        ]),
      )
      device.queue.writeBuffer(bilinUbo, 0, new Float32Array([renderW / OUT_W, renderH / OUT_H, 1 / OUT_W, 1 / OUT_H]))
    }

    /** @param {GPUCommandEncoder} enc @param {number} renderW @param {number} renderH */
    const encodeScene = (enc, renderW, renderH) => {
      const p = enc.beginRenderPass({
        colorAttachments: [
          { view: colorView, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 1] },
          { view: velView, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] },
        ],
        depthStencilAttachment: { view: depthView, depthLoadOp: 'clear', depthStoreOp: 'store', depthClearValue: 0 },
      })
      p.setPipeline(scenePipe)
      p.setBindGroup(0, sceneBind)
      p.setViewport(0, 0, renderW, renderH, 0, 1)
      p.setScissorRect(0, 0, renderW, renderH)
      p.draw(3)
      p.end()
    }

    /** @param {[number,number]} cam @param {[number,number]} box */
    const renderRef = async (cam, box) => {
      writeSceneUniforms(OUT_W, OUT_H, cam, cam, box, box, [0, 0])
      const enc = device.createCommandEncoder()
      const p = enc.beginRenderPass({
        colorAttachments: [{ view: refView, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 1] }],
      })
      p.setPipeline(refPipe)
      p.setBindGroup(0, sceneBind)
      p.draw(3)
      p.end()
      device.queue.submit([enc.finish()])
      return readRgba16f(refTex)
    }

    /** @param {GPUCommandEncoder} enc */
    const encodeBilin = (enc) => {
      const p = enc.beginRenderPass({
        colorAttachments: [{ view: bilinView, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 1] }],
      })
      p.setPipeline(bilinPipe)
      p.setBindGroup(0, bilinBind)
      p.draw(3)
      p.end()
    }

    const taa = await taaMod.createTaa(device, [OUT_W, OUT_H])

    // ── Test 1: Static convergence & aliasing/shimmer reduction (0.55x -> 640x360) ───────────
    /** @type {[number, number]} */
    const staticCam = [0.0, 0.0]
    /** @type {[number, number]} */
    const staticBox = [0.50, 0.52]
    const staticRef = await renderRef(staticCam, staticBox)
    const gridRect = { x0: 360, y0: 140, x1: 600, y1: 330 } // pure slanted grid + fine diagonal hatch

    /** @type {Float32Array | null} */
    let frame1Taa = null
    /** @type {Float32Array | null} */
    let frame16Taa = null
    /** @type {Float32Array | null} */
    let prevTaa = null
    /** @type {Float32Array | null} */
    let prevBilin = null
    let taaShimmerAcc = 0
    let bilinShimmerAcc = 0
    let shimmerPairs = 0
    let bilinRmseAcc = 0
    let bilinGridRmseAcc = 0

    for (let f = 0; f < 16; f++) {
      const jitter = taaMod.haltonJitter(f, RENDER_W, RENDER_H)
      writeSceneUniforms(RENDER_W, RENDER_H, staticCam, staticCam, staticBox, staticBox, jitter)
      const enc = device.createCommandEncoder()
      encodeScene(enc, RENDER_W, RENDER_H)
      encodeBilin(enc)
      taa.resolve(enc, {
        color: colorView,
        depth: depthView,
        velocity: velView,
        renderSize: [RENDER_W, RENDER_H],
        allocSize: [OUT_W, OUT_H],
        outputSize: [OUT_W, OUT_H],
        jitter,
        reset: f === 0,
        sharpness: 0.25,
      })
      device.queue.submit([enc.finish()])

      if (f === 0 || f >= 9) {
        const curTaa = await readRgba16f(taa.texture)
        const curBilin = await readRgba16f(bilinTex)
        if (f === 0) frame1Taa = curTaa
        if (f === 15) frame16Taa = curTaa
        if (f >= 9) {
          bilinRmseAcc += rmseTone(curBilin, staticRef)
          bilinGridRmseAcc += rmseLinear(curBilin, staticRef, gridRect)
          if (prevTaa && prevBilin) {
            taaShimmerAcc += rmseTone(curTaa, prevTaa, gridRect)
            bilinShimmerAcc += rmseTone(curBilin, prevBilin, gridRect)
            shimmerPairs++
          }
          prevTaa = curTaa
          prevBilin = curBilin
        }
      }
    }

    const rmseFrame1 = rmseTone(frame1Taa, staticRef)
    const rmseFrame16 = rmseTone(frame16Taa, staticRef)
    const rmseGridFrame1 = rmseLinear(frame1Taa, staticRef, gridRect)
    const rmseGridFrame16 = rmseLinear(frame16Taa, staticRef, gridRect)
    const rmseBilin = bilinRmseAcc / (shimmerPairs + 1)
    const rmseGridBilin = bilinGridRmseAcc / (shimmerPairs + 1)
    const rmseImprovementPct = ((rmseFrame1 - rmseFrame16) / rmseFrame1) * 100
    const gridImprovementPct = ((rmseGridFrame1 - rmseGridFrame16) / rmseGridFrame1) * 100
    const taaShimmer = taaShimmerAcc / Math.max(1, shimmerPairs)
    const bilinShimmer = bilinShimmerAcc / Math.max(1, shimmerPairs)
    const shimmerDropPct = ((bilinShimmer - taaShimmer) / Math.max(1e-6, bilinShimmer)) * 100

    // ── Test 3 (Static Converged HDR inspection on frame16Taa + high-sharpness pass) ─────────
    /** @param {Float32Array} buf @param {number} cx @param {number} cy */
    const inspectHdr = (buf, cx, cy) => {
      let nans = 0
      let infs = 0
      let negatives = 0
      let maxDotLum = 0
      let minRingChan = Infinity
      let ringSamples = 0
      for (let y = 0; y < OUT_H; y++) {
        for (let x = 0; x < OUT_W; x++) {
          const i = (y * OUT_W + x) * 4
          for (let c = 0; c < 4; c++) {
            const v = buf[i + c]
            if (Number.isNaN(v)) nans++
            else if (!Number.isFinite(v)) infs++
            else if (v < -1e-6) negatives++
          }
          const dx = x + 0.5 - cx
          const dy = y + 0.5 - cy
          const dist = Math.hypot(dx, dy)
          if (dist < 2.2) {
            const lum = 0.2126 * buf[i] + 0.7152 * buf[i + 1] + 0.0722 * buf[i + 2]
            if (lum > maxDotLum) maxDotLum = lum
          } else if (dist >= 3.6 && dist <= 8.5) {
            // Flat background ring around Dot 0 is [0.22, 0.24, 0.28]; any dark halo ring dips below 0.22!
            const m = Math.min(buf[i], buf[i + 1], buf[i + 2])
            if (m < minRingChan) minRingChan = m
            ringSamples++
          }
        }
      }
      // Also check Dot 1 (> 4.0 luminance emitter at (0.72 * 640, 0.28 * 360)).
      const d1x = Math.round(0.72 * OUT_W)
      const d1y = Math.round(0.28 * OUT_H)
      let maxDot1Lum = 0
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) {
          const i = ((d1y + dy) * OUT_W + (d1x + dx)) * 4
          const lum = 0.2126 * buf[i] + 0.7152 * buf[i + 1] + 0.0722 * buf[i + 2]
          if (lum > maxDot1Lum) maxDot1Lum = lum
        }
      }
      return { nans, infs, negatives, maxDot0Lum: maxDotLum, maxDot1Lum, minRingChan, ringSamples }
    }

    const hdrStatic = inspectHdr(frame16Taa, 0.25 * OUT_W, 0.30 * OUT_H)

    // Also run one more frame at high sharpness (0.85) to stress-test RCAS anti-ringing around HDR dots.
    {
      const jitter = taaMod.haltonJitter(16, RENDER_W, RENDER_H)
      writeSceneUniforms(RENDER_W, RENDER_H, staticCam, staticCam, staticBox, staticBox, jitter)
      const enc = device.createCommandEncoder()
      encodeScene(enc, RENDER_W, RENDER_H)
      taa.resolve(enc, {
        color: colorView,
        depth: depthView,
        velocity: velView,
        renderSize: [RENDER_W, RENDER_H],
        allocSize: [OUT_W, OUT_H],
        outputSize: [OUT_W, OUT_H],
        jitter,
        sharpness: 0.85,
      })
      device.queue.submit([enc.finish()])
    }
    const hdrSharpFrame = await readRgba16f(taa.texture)
    const hdrSharp = inspectHdr(hdrSharpFrame, 0.25 * OUT_W, 0.30 * OUT_H)

    // ── Test 2: Camera pan + moving foreground box + disocclusion + hard reset ───────────────
    /** @type {[number, number]} */
    let cam = [0.0, 0.0]
    /** @type {[number, number]} */
    let box = [0.34, 0.50]
    /** @type {[number, number]} */
    let prevCam = [cam[0], cam[1]]
    /** @type {[number, number]} */
    let prevBox = [box[0], box[1]]
    const camStep = [0.0055, 0.0022]
    const boxStep = [0.0155, -0.0018] // box moves right relative to background (~6.4 px/frame screen motion)

    /** @type {Float32Array | null} */
    let motionFrame12Taa = null
    /** @type {Float32Array | null} */
    let motionFrame12Bilin = null

    for (let f = 0; f < 12; f++) {
      if (f > 0) {
        prevCam = [cam[0], cam[1]]
        prevBox = [box[0], box[1]]
        cam = [cam[0] + camStep[0], cam[1] + camStep[1]]
        box = [box[0] + boxStep[0], box[1] + boxStep[1]]
      }
      const jitter = taaMod.haltonJitter(f, RENDER_W, RENDER_H)
      writeSceneUniforms(RENDER_W, RENDER_H, cam, prevCam, box, prevBox, jitter)
      const enc = device.createCommandEncoder()
      encodeScene(enc, RENDER_W, RENDER_H)
      encodeBilin(enc)
      taa.resolve(enc, {
        color: colorView,
        depth: depthView,
        velocity: velView,
        renderSize: [RENDER_W, RENDER_H],
        allocSize: [OUT_W, OUT_H],
        outputSize: [OUT_W, OUT_H],
        jitter,
        reset: f === 0,
        sharpness: 0.25,
      })
      device.queue.submit([enc.finish()])
      if (f === 11) {
        motionFrame12Taa = await readRgba16f(taa.texture)
        motionFrame12Bilin = await readRgba16f(bilinTex)
      }
    }

    const motionRef12 = await renderRef(cam, box)
    const motionRmseTaa = rmseTone(motionFrame12Taa, motionRef12)
    const motionRmseBilin = rmseTone(motionFrame12Bilin, motionRef12)
    const hdrMotion = inspectHdr(motionFrame12Taa, (0.25 - cam[0]) * OUT_W, (0.30 - cam[1]) * OUT_H)

    // Compute exact screen-space box bounds on frame 12 and the newly disoccluded trailing strip just left of it.
    const boxScreenX = box[0] - cam[0]
    const boxScreenY = box[1] - cam[1]
    const boxRect = {
      x0: Math.max(0, Math.floor((boxScreenX - 0.085) * OUT_W) + 2),
      y0: Math.max(0, Math.floor((boxScreenY - 0.115) * OUT_H) + 2),
      x1: Math.min(OUT_W, Math.ceil((boxScreenX + 0.085) * OUT_W) - 2),
      y1: Math.min(OUT_H, Math.ceil((boxScreenY + 0.115) * OUT_H) - 2),
    }
    const disoccRect = {
      x0: Math.max(0, Math.floor((boxScreenX - 0.085) * OUT_W) - 18),
      y0: Math.max(0, Math.floor((boxScreenY - 0.10) * OUT_H)),
      x1: Math.max(1, Math.floor((boxScreenX - 0.085) * OUT_W) - 2),
      y1: Math.min(OUT_H, Math.ceil((boxScreenY + 0.10) * OUT_H)),
    }
    const motionBoxRmseTaa = rmseLinear(motionFrame12Taa, motionRef12, boxRect)
    const motionBoxRmseBilin = rmseLinear(motionFrame12Bilin, motionRef12, boxRect)
    const disoccGhostRmse = rmseLinear(motionFrame12Taa, motionRef12, disoccRect)
    const disoccBilinRmse = rmseLinear(motionFrame12Bilin, motionRef12, disoccRect)

    // Hard reset test: teleport camera & move box far away with reset: true.
    /** @type {[number, number]} */
    const cutCam = [0.22, -0.14]
    /** @type {[number, number]} */
    const cutBox = [0.82, 0.78]
    const cutRef = await renderRef(cutCam, cutBox)
    {
      const jitter = taaMod.haltonJitter(0, RENDER_W, RENDER_H)
      // Deliberately pass zero velocity on a hard camera cut to verify reset:true discards old history!
      writeSceneUniforms(RENDER_W, RENDER_H, cutCam, cutCam, cutBox, cutBox, jitter)
      const enc = device.createCommandEncoder()
      encodeScene(enc, RENDER_W, RENDER_H)
      encodeBilin(enc)
      taa.resolve(enc, {
        color: colorView,
        depth: depthView,
        velocity: velView,
        renderSize: [RENDER_W, RENDER_H],
        allocSize: [OUT_W, OUT_H],
        outputSize: [OUT_W, OUT_H],
        jitter,
        reset: true,
        sharpness: 0.25,
      })
      device.queue.submit([enc.finish()])
    }
    const cutFrameTaa = await readRgba16f(taa.texture)
    const cutFrameBilin = await readRgba16f(bilinTex)
    // Run the exact same cut frame a second time with reset: true to prove bit-exact zero bleed from frame 12.
    {
      const jitter = taaMod.haltonJitter(0, RENDER_W, RENDER_H)
      const enc = device.createCommandEncoder()
      taa.resolve(enc, {
        color: colorView,
        depth: depthView,
        velocity: velView,
        renderSize: [RENDER_W, RENDER_H],
        allocSize: [OUT_W, OUT_H],
        outputSize: [OUT_W, OUT_H],
        jitter,
        reset: true,
        sharpness: 0.25,
      })
      device.queue.submit([enc.finish()])
    }
    const cutFrameClean = await readRgba16f(taa.texture)
    let resetMaxBleed = 0
    for (let i = 0; i < cutFrameTaa.length; i++) {
      const d = Math.abs(cutFrameTaa[i] - cutFrameClean[i])
      if (d > resetMaxBleed) resetMaxBleed = d
    }
    const resetRmse = rmseTone(cutFrameTaa, cutRef)
    const resetBilinRmse = rmseTone(cutFrameBilin, cutRef)
    const resetOldBoxRmse = rmseLinear(cutFrameTaa, cutRef, boxRect)
    const resetOldBoxBilinRmse = rmseLinear(cutFrameBilin, cutRef, boxRect)

    // Verify sharpness: 0 bypasses RCAS cleanly (1-pass direct history view) with finite output & zero reallocs.
    {
      const jitter = taaMod.haltonJitter(1, RENDER_W, RENDER_H)
      writeSceneUniforms(RENDER_W, RENDER_H, cutCam, cutCam, cutBox, cutBox, jitter)
      const enc = device.createCommandEncoder()
      encodeScene(enc, RENDER_W, RENDER_H)
      taa.resolve(enc, {
        color: colorView,
        depth: depthView,
        velocity: velView,
        renderSize: [RENDER_W, RENDER_H],
        allocSize: [OUT_W, OUT_H],
        outputSize: [OUT_W, OUT_H],
        jitter,
        sharpness: 0,
      })
      device.queue.submit([enc.finish()])
    }
    const noSharpFrame = await readRgba16f(taa.texture)
    let noSharpNonFinite = 0
    for (let i = 0; i < noSharpFrame.length; i++) {
      if (!Number.isFinite(noSharpFrame[i])) noSharpNonFinite++
    }

    // ── Test 4: Dynamic resolution switching across 0.50x, 0.65x, 0.85x, 0.55x over 20 frames ─
    const scales = [0.50, 0.65, 0.85, 0.55]
    taa.reset()
    const dynRef = await renderRef(staticCam, staticBox)
    let dynWorstRmse = 0
    let dynNonFinite = 0

    for (let f = 0; f < 20; f++) {
      const sc = scales[Math.floor(f / 5) % scales.length]
      const rw = Math.max(1, Math.round(OUT_W * sc))
      const rh = Math.max(1, Math.round(OUT_H * sc))
      const jitter = taaMod.haltonJitter(f, rw, rh)
      writeSceneUniforms(rw, rh, staticCam, staticCam, staticBox, staticBox, jitter)
      const enc = device.createCommandEncoder()
      encodeScene(enc, rw, rh)
      taa.resolve(enc, {
        color: colorView,
        depth: depthView,
        velocity: velView,
        renderSize: [rw, rh],
        allocSize: [OUT_W, OUT_H],
        outputSize: [OUT_W, OUT_H],
        jitter,
        sharpness: 0.25,
      })
      device.queue.submit([enc.finish()])

      if (f % 5 === 4) {
        const px = await readRgba16f(taa.texture)
        for (let i = 0; i < px.length; i++) {
          if (!Number.isFinite(px[i])) dynNonFinite++
        }
        const r = rmseTone(px, dynRef)
        if (r > dynWorstRmse) dynWorstRmse = r
      }
    }
    const statsAfterDyn = taa.stats()

    // ── Test 5: Unjittered dynamic overlay stability (sentinel velocity == (2.0, 2.0)) ───────
    // Rasterized overlays (cars, people, wheels, puffs) are drawn unjittered and tagged with
    // velocity=(2, 2) by march-trace.ts fs_patch_vel. Across varying Halton(2, 3) frame jitters,
    // their reconstructed output must be 100% invariant (zero frame-to-frame vibration).
    const unjitVelBuf = new Float32Array(RENDER_W * RENDER_H * 2)
    for (let i = 0; i < unjitVelBuf.length; i++) unjitVelBuf[i] = 2.0
    const unjitVelF16 = new Uint16Array(unjitVelBuf.length)
    // IEEE-754 float16 encoding of 2.0 is 0x4000
    unjitVelF16.fill(0x4000)
    // Render one static unjittered scene frame (jitter = [0, 0]) and tag velocity with (2.0, 2.0).
    writeSceneUniforms(RENDER_W, RENDER_H, staticCam, staticCam, staticBox, staticBox, [0, 0])
    {
      const enc = device.createCommandEncoder()
      encodeScene(enc, RENDER_W, RENDER_H)
      device.queue.submit([enc.finish()])
    }
    device.queue.writeTexture(
      { texture: velTex },
      unjitVelF16,
      { bytesPerRow: RENDER_W * 4, rowsPerImage: RENDER_H },
      [RENDER_W, RENDER_H],
    )
    let unjitMaxDiff = 0
    let unjitMeanDiff = 0
    /** @type {Float32Array | null} */
    let prevUnjitPx = null
    for (let f = 0; f < 6; f++) {
      const jitter = taaMod.haltonJitter(f, RENDER_W, RENDER_H)
      const enc = device.createCommandEncoder()
      taa.resolve(enc, {
        color: colorView,
        depth: depthView,
        velocity: velView,
        renderSize: [RENDER_W, RENDER_H],
        allocSize: [OUT_W, OUT_H],
        outputSize: [OUT_W, OUT_H],
        jitter,
        sharpness: 0.25,
      })
      device.queue.submit([enc.finish()])
      const px = await readRgba16f(taa.texture)
      if (prevUnjitPx) {
        let sum = 0
        for (let i = 0; i < px.length; i += 4) {
          for (let c = 0; c < 3; c++) {
            const d = Math.abs(px[i + c] - prevUnjitPx[i + c])
            if (d > unjitMaxDiff) unjitMaxDiff = d
            sum += d
          }
        }
        unjitMeanDiff = Math.max(unjitMeanDiff, sum / ((px.length / 4) * 3))
      }
      prevUnjitPx = px
    }

    // ── Test 6: Pure Spatial AMD FSR 1 EASU mode (`mode: 'easu'`) & HDR ring safety ─────────
    writeSceneUniforms(RENDER_W, RENDER_H, staticCam, staticCam, staticBox, staticBox, [0, 0])
    {
      const enc = device.createCommandEncoder()
      encodeScene(enc, RENDER_W, RENDER_H)
      device.queue.submit([enc.finish()])
    }
    let easuRmse = 0
    let easuGridRmse = 0
    let easuHdr = null
    {
      const enc = device.createCommandEncoder()
      taa.resolve(enc, {
        color: colorView,
        depth: depthView,
        velocity: velView,
        renderSize: [RENDER_W, RENDER_H],
        allocSize: [OUT_W, OUT_H],
        outputSize: [OUT_W, OUT_H],
        jitter: [0, 0],
        sharpness: 0.30,
        mode: 'easu',
      })
      device.queue.submit([enc.finish()])
      const easuPx = await readRgba16f(taa.texture)
      easuRmse = rmseTone(easuPx, staticRef)
      easuGridRmse = rmseLinear(easuPx, staticRef, gridRect)
      easuHdr = inspectHdr(easuPx, 0.25 * OUT_W, 0.30 * OUT_H)
    }

    // ── Test 7: Scale-adaptive Halton phase counts & phone zero-meta (`depthHistory: false`) ─
    const phases = {
      native: taaMod.jitterPhaseCount(OUT_W, OUT_W),
      quality: taaMod.jitterPhaseCount(Math.round(OUT_W * 0.67), OUT_W),
      balanced: taaMod.jitterPhaseCount(Math.round(OUT_W * 0.59), OUT_W),
      perf: taaMod.jitterPhaseCount(Math.round(OUT_W * 0.5), OUT_W),
      ultra: taaMod.jitterPhaseCount(Math.round(OUT_W * 0.35), OUT_W),
    }
    const adaptiveSet = new Set()
    let adaptiveInRange = true
    for (let i = 0; i < phases.perf; i++) {
      const j = taaMod.upscaleJitter(i, Math.round(OUT_W * 0.5), OUT_W)
      if (j[0] < -0.5 || j[0] > 0.5 || j[1] < -0.5 || j[1] > 0.5) adaptiveInRange = false
      adaptiveSet.add(`${j[0].toFixed(5)},${j[1].toFixed(5)}`)
    }
    const phoneTaa = await taaMod.createTaa(device, [OUT_W, OUT_H], { depthHistory: false })
    let phoneRmse = 0
    let phoneNonFinite = 0
    let phoneHdr = null
    for (let f = 0; f < 16; f++) {
      const j = taaMod.upscaleJitter(f, RENDER_W, OUT_W)
      writeSceneUniforms(RENDER_W, RENDER_H, staticCam, staticCam, staticBox, staticBox, j)
      const enc = device.createCommandEncoder()
      encodeScene(enc, RENDER_W, RENDER_H)
      phoneTaa.resolve(enc, {
        color: colorView,
        depth: depthView,
        velocity: velView,
        renderSize: [RENDER_W, RENDER_H],
        allocSize: [OUT_W, OUT_H],
        outputSize: [OUT_W, OUT_H],
        jitter: j,
        sharpness: 0,
      })
      device.queue.submit([enc.finish()])
      if (f === 15) {
        const px = await readRgba16f(phoneTaa.texture)
        phoneRmse = rmseTone(px, staticRef)
        const h = inspectHdr(px, 0.25 * OUT_W, 0.30 * OUT_H)
        phoneHdr = h
        phoneNonFinite = h.nans + h.infs + h.negatives
      }
    }
    // Also exercise upward DRS steps on compact prepared (`depthHistory: false`) to assert zero prep reallocs (#1880).
    for (const [idx, sc] of [0.50, 0.65, 0.85, 0.55].entries()) {
      const rw = Math.max(1, Math.round(OUT_W * sc))
      const rh = Math.max(1, Math.round(OUT_H * sc))
      const j = taaMod.upscaleJitter(idx, rw, OUT_W)
      writeSceneUniforms(rw, rh, staticCam, staticCam, staticBox, staticBox, j)
      const enc = device.createCommandEncoder()
      encodeScene(enc, rw, rh)
      phoneTaa.resolve(enc, {
        color: colorView,
        depth: depthView,
        velocity: velView,
        renderSize: [rw, rh],
        allocSize: [OUT_W, OUT_H],
        outputSize: [OUT_W, OUT_H],
        jitter: j,
        sharpness: 0,
      })
      device.queue.submit([enc.finish()])
    }
    const phoneStats = phoneTaa.stats()
    phoneTaa.destroy()

    // ── GPU pass timing via timestamp-query (median of 10 runs at 640x360) ───────────────────
    /** @type {number | null} */
    let passGpuMs = null
    if (gpu.canTime) {
      const querySet = device.createQuerySet({ type: 'timestamp', count: 2 })
      const resolvedBuf = device.createBuffer({ size: 16, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC })
      const timeReadBuf = device.createBuffer({ size: 16, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
      const times = []
      // Warmup
      writeSceneUniforms(RENDER_W, RENDER_H, staticCam, staticCam, staticBox, staticBox, taaMod.haltonJitter(0, RENDER_W, RENDER_H))
      {
        const enc = device.createCommandEncoder()
        encodeScene(enc, RENDER_W, RENDER_H)
        device.queue.submit([enc.finish()])
      }
      for (let i = 0; i < 10; i++) {
        const jitter = taaMod.haltonJitter(i, RENDER_W, RENDER_H)
        const enc = device.createCommandEncoder()
        taa.resolve(
          enc,
          {
            color: colorView,
            depth: depthView,
            velocity: velView,
            renderSize: [RENDER_W, RENDER_H],
            allocSize: [OUT_W, OUT_H],
            outputSize: [OUT_W, OUT_H],
            jitter,
            sharpness: 0.25,
          },
          { querySet, beginningOfPassWriteIndex: 0, endOfPassWriteIndex: 1 },
        )
        enc.resolveQuerySet(querySet, 0, 2, resolvedBuf, 0)
        enc.copyBufferToBuffer(resolvedBuf, 0, timeReadBuf, 0, 16)
        device.queue.submit([enc.finish()])
        await timeReadBuf.mapAsync(GPUMapMode.READ)
        const [t0, t1] = new BigUint64Array(timeReadBuf.getMappedRange().slice(0))
        timeReadBuf.unmap()
        if (t1 > t0) times.push(Number(t1 - t0) / 1e6)
      }
      querySet.destroy()
      resolvedBuf.destroy()
      timeReadBuf.destroy()
      if (times.length) {
        times.sort((a, b) => a - b)
        passGpuMs = times[times.length >> 1]
      }
    }

    // ── Tests 8 & 9: Voxel Plane-ID Disocclusion, 1:1 Albedo Demodulation, Halo Safety & Reactive Mask ──
    const PILLAR_WGSL = /* wgsl */ `
struct PillarU {
  // mode: 0 = plane disocc, 1 = demod + sky boundary, 2 = reactive test, 3 = jittered 1:1 angled checker floor (#1129)
  params: vec4f, // x: mode, y: frame, z: velXpx, w: reactWeight
  size: vec4f,   // xy: OUT_W, OUT_H; zw: pixel jitter [jx, jy]
}
@group(0) @binding(0) var<uniform> pu: PillarU;
@group(0) @binding(1) var vis0Out: texture_storage_2d<rgba32uint, write>;
@group(0) @binding(2) var vis1Out: texture_storage_2d<rgba32float, write>;
@group(0) @binding(3) var surfOut: texture_storage_2d<rgba16float, write>;
@group(0) @binding(4) var colorOut: texture_storage_2d<rgba16float, write>;

struct QuadOut {
  @builtin(position) pos: vec4f,
  @location(0) uv: vec2f,
}
@vertex fn vs_quad(@builtin(vertex_index) i: u32) -> QuadOut {
  let p = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  var o: QuadOut;
  o.pos = vec4f(p * 2.0 - 1.0, 0.5, 1.0);
  o.uv = vec2f(p.x, 1.0 - p.y);
  return o;
}

fn normDepth(z: f32) -> f32 {
  if (z >= 1e6) { return 0.0; }
  return clamp(1.0 / max(z, 1.0), 0.0, 1.0);
}

struct FragData {
  col: vec3f,
  albedo: vec3f,
  reactive: f32,
  vel: vec2f,
  z: f32,
  face: u32,
  planeCoord: i32,
  valid: bool,
}

fn evalScene(px: vec2i) -> FragData {
  let mode = u32(pu.params.x + 0.5);
  let frame = pu.params.y;
  let velPx = pu.params.z;
  let reactW = pu.params.w;
  let invRes = 1.0 / pu.size.xy;
  var fd: FragData;
  fd.vel = vec2f(velPx * invRes.x, 0.0);
  fd.valid = true;
  fd.reactive = 0.0;

  if (mode == 0u) {
    // Test 8: Foreground wall (plane 10, bright warm lit bar/wall) vs Background wall (plane 24, z only 3% deeper -> depth disocc = 0).
    // Frames 0..7 accumulate bright bar [0.85, 0.78, 0.72] across x in [200..260] on plane 10.
    // Frame 8+ shifts camera: at x in [238..244], newly uncovered plane 24 appears at 0.16 beside neighbor at 0.85.
    let shift = select(0.0, 6.0, frame >= 8.0);
    let edgeX = 260.0 - shift;
    if (f32(px.x) < edgeX && f32(px.x) >= 200.0 - shift && px.y >= 100 && px.y < 260) {
      fd.col = vec3f(0.85, 0.78, 0.72);
      fd.albedo = vec3f(1.0);
      fd.z = 20.0;
      fd.face = 1u;
      fd.planeCoord = 10;
    } else if (px.x >= 254 && px.x < 257 && px.y >= 100 && px.y < 260 && frame >= 8.0) {
      // High-contrast trim stripe right next to the newly uncovered pixel so 3x3 bounds stay wide!
      fd.col = vec3f(0.85, 0.78, 0.72);
      fd.albedo = vec3f(1.0);
      fd.z = 20.6;
      fd.face = 2u;
      fd.planeCoord = 24;
    } else {
      fd.col = vec3f(0.16, 0.22, 0.30);
      fd.albedo = vec3f(1.0);
      fd.z = 20.6;
      fd.face = 2u;
      fd.planeCoord = 24;
    }
  } else if (mode == 1u) {
    // Test 9a: High-contrast 1-px brick albedo checkerboard [0.30, 0.95] * smooth sun [1.0, 0.85, 0.70] right beside bright sky!
    let sx = f32(px.x) + frame * velPx;
    let inBuilding = px.x >= 160 && px.x < 320 && px.y >= 90 && px.y < 270;
    if (inBuilding) {
      let cx = i32(floor(sx)) & 1;
      let cy = (px.y + i32(frame * 0.0)) & 1;
      let checker = select(0.30, 0.95, (cx ^ cy) == 0);
      fd.albedo = vec3f(checker, checker * 0.92, checker * 0.88);
      let irrad = vec3f(1.05, 0.88, 0.72);
      fd.col = fd.albedo * irrad;
      fd.z = 30.0;
      fd.face = 1u;
      fd.planeCoord = 40;
    } else {
      // Sky right next to dark/bright brick wall (zero halo allowed!).
      fd.valid = false;
      fd.col = vec3f(0.45, 0.68, 0.96);
      fd.albedo = vec3f(1.0);
      fd.z = 1e6;
      fd.face = 0u;
      fd.planeCoord = 0;
    }
  } else if (mode == 2u) {
    // Test 9b: Fixed depth & plane ID (0 depth/plane disocclusion), 3x3 water-glint tile at 1:1 native
    // (diagonal corners stay 0.85 so 3x3 bounds span [0.15, 0.85], cardinal neighbors are 0.15 for zero spatial blur,
    // and tile centers drop 0.85 -> 0.15 at frame 8 so ONLY the reactive mask sheds stale glint history).
    fd.albedo = vec3f(1.0);
    fd.reactive = reactW;
    fd.z = 25.0;
    fd.face = 3u;
    fd.planeCoord = 50;
    fd.vel = vec2f(0.0);
    let mx = px.x % 3;
    let my = px.y % 3;
    var v = 0.15;
    if (mx != 1 && my != 1) {
      v = 0.85;
    } else if (mx == 1 && my == 1 && px.x >= 200 && px.x < 400) {
      v = select(0.85, 0.15, frame >= 8.0);
    }
    fd.col = vec3f(v, v * 0.95, v * 0.9);
  } else {
    // Test 9c (#1129): Static angled checkered interior floor sampled at jittered pixel center (px + 0.5 + jitter)
    // under 1:1 Ultra + TSR Native (depthHistory + vis0/vis1 + surfaceAux + Halton jitter).
    let sp = vec2f(px) + 0.5 + pu.size.zw;
    // Rotate by ~10 deg (matching angled street frontage) with 12-px checker tiles.
    let c = 0.985;
    let s = 0.172;
    let u = (sp.x * c + sp.y * s) / 12.0;
    let v = (-sp.x * s + sp.y * c) / 12.0;
    let cx = i32(floor(u)) & 1;
    let cy = i32(floor(v)) & 1;
    let checker = select(0.36, 0.86, (cx ^ cy) == 0);
    fd.albedo = vec3f(checker, checker * 0.99, checker * 0.97);
    let irrad = vec3f(0.82, 0.80, 0.76);
    fd.col = fd.albedo * irrad;
    fd.z = 22.0;
    fd.face = 3u;
    fd.planeCoord = 42;
    // The right half crosses shallow, alternating voxel faces at the tile
    // edges. Jitter changes which face is closest without revealing a wall.
    if (px.x >= i32(pu.size.x * 0.5)) {
      fd.face = select(1u, 3u, (cx ^ cy) == 0);
      fd.planeCoord = 42 + cx;
    }
    fd.vel = vec2f(0.0);
  }
  return fd;
}

@compute @workgroup_size(8, 8)
fn cs_write(@builtin(global_invocation_id) gid: vec3u) {
  let dim = vec2u(pu.size.xy);
  if (gid.x >= dim.x || gid.y >= dim.y) { return; }
  let px = vec2i(gid.xy);
  let fd = evalScene(px);
  let d = normDepth(fd.z);
  let w = select(0u, (1u << 23u) | (fd.face << 20u), fd.valid);
  textureStore(vis0Out, px, vec4u(u32(fd.planeCoord), 0u, 0u, w));
  textureStore(vis1Out, px, vec4f(select(-1.0, fd.z, fd.valid), -1.0, 0.0, d));
  textureStore(surfOut, px, vec4f(fd.albedo, fd.reactive));
  textureStore(colorOut, px, vec4f(fd.col, 1.0));
}

struct DvOut {
  @location(0) vel: vec2f,
  @builtin(frag_depth) depth: f32,
}
@fragment fn fs_dv(in: QuadOut) -> DvOut {
  let px = vec2i(floor(in.uv * pu.size.xy));
  let fd = evalScene(px);
  return DvOut(fd.vel, normDepth(fd.z));
}
`
    const pillarMod = await gpuMod.shader(device, 'taa-pillar-test', PILLAR_WGSL)
    const pCsBgl = device.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: 'rgba32uint' } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: 'rgba32float' } },
        { binding: 3, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: 'rgba16float' } },
        { binding: 4, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: 'rgba16float' } },
      ],
    })
    const pDvBgl = device.createBindGroupLayout({
      entries: [{ binding: 0, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } }],
    })
    const [pCsPipe, pDvPipe] = await Promise.all([
      device.createComputePipelineAsync({
        label: 'pillar-cs',
        layout: device.createPipelineLayout({ bindGroupLayouts: [pCsBgl] }),
        compute: { module: pillarMod, entryPoint: 'cs_write' },
      }),
      device.createRenderPipelineAsync({
        label: 'pillar-dv',
        layout: device.createPipelineLayout({ bindGroupLayouts: [pDvBgl] }),
        vertex: { module: pillarMod, entryPoint: 'vs_quad' },
        fragment: { module: pillarMod, entryPoint: 'fs_dv', targets: [{ format: 'rg16float' }] },
        depthStencil: { format: 'depth32float', depthWriteEnabled: true, depthCompare: 'always' },
      }),
    ])
    const pColorTex = device.createTexture({ size: [OUT_W, OUT_H], format: 'rgba16float', usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING })
    const pVis0Tex = device.createTexture({ size: [OUT_W, OUT_H], format: 'rgba32uint', usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING })
    const pVis1Tex = device.createTexture({ size: [OUT_W, OUT_H], format: 'rgba32float', usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING })
    const pSurfTex = device.createTexture({ size: [OUT_W, OUT_H], format: 'rgba16float', usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING })
    const pUbo = device.createBuffer({ size: 32, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
    const pColorView = pColorTex.createView()
    const pVis0View = pVis0Tex.createView()
    const pVis1View = pVis1Tex.createView()
    const pSurfView = pSurfTex.createView()
    const pCsBind = device.createBindGroup({
      layout: pCsBgl,
      entries: [
        { binding: 0, resource: { buffer: pUbo } },
        { binding: 1, resource: pVis0View },
        { binding: 2, resource: pVis1View },
        { binding: 3, resource: pSurfView },
        { binding: 4, resource: pColorView },
      ],
    })
    const pDvBind = device.createBindGroup({ layout: pDvBgl, entries: [{ binding: 0, resource: { buffer: pUbo } }] })

    const encodePillarScene = (enc, mode, frame, velPx, reactWeight, rw = OUT_W, rh = OUT_H, jitter = [0, 0]) => {
      device.queue.writeBuffer(pUbo, 0, new Float32Array([mode, frame, velPx, reactWeight, rw, rh, jitter[0], jitter[1]]))
      const cp = enc.beginComputePass()
      cp.setPipeline(pCsPipe)
      cp.setBindGroup(0, pCsBind)
      cp.dispatchWorkgroups(Math.ceil(rw / 8), Math.ceil(rh / 8))
      cp.end()
      const rp = enc.beginRenderPass({
        colorAttachments: [{ view: velView, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] }],
        depthStencilAttachment: { view: depthView, depthLoadOp: 'clear', depthStoreOp: 'store', depthClearValue: 0 },
      })
      rp.setViewport(0, 0, rw, rh, 0, 1)
      rp.setScissorRect(0, 0, rw, rh)
      rp.setPipeline(pDvPipe)
      rp.setBindGroup(0, pDvBind)
      rp.draw(3)
      rp.end()
    }

    // Test 11 (#704): the prepared path against the legacy resolve, on the marched pillar scene with vis0/vis1/surfaceAux.
    //   a. Parity: 12 frames moving 2 px a frame, 320x180 -> 640x360; the two must agree (f16 colour, 16-bit depth).
    //   b. Cost: the whole resolve (prepare + accumulate + RCAS against resolve + RCAS) at 640x360 -> 1920x1080 (scale
    //      1/3), median of 12 interleaved runs each. The prepared path must take at most 0.6 of the legacy time.
    const prepLegacy = await taaMod.createTaa(device, [OUT_W, OUT_H], { prepared: false })
    const prepNew = await taaMod.createTaa(device, [OUT_W, OUT_H])
    let prepParityRmse = 0, prepNonFinite = 0
    for (let f = 0; f < 12; f++) {
      const enc = device.createCommandEncoder()
      encodePillarScene(enc, 0, f, 2.0, 0.0, 320, 180)
      const inp = {
        color: pColorView, depth: depthView, velocity: velView, vis0: pVis0View, vis1: pVis1View, surfaceAux: pSurfView,
        renderSize: [320, 180], allocSize: [OUT_W, OUT_H], outputSize: [OUT_W, OUT_H],
        jitter: taaMod.haltonJitter(f, 320, 180), reset: f === 0, sharpness: 0.3,
      }
      prepLegacy.resolve(enc, inp)
      prepNew.resolve(enc, inp)
      device.queue.submit([enc.finish()])
    }
    {
      const a = await readRgba16f(prepLegacy.texture)
      const b = await readRgba16f(prepNew.texture)
      prepParityRmse = rmseTone(b, a)
      const h = inspectHdr(b, 0.5 * OUT_W, 0.5 * OUT_H)
      prepNonFinite = h.nans + h.infs + h.negatives
    }
    const prepPaths = [prepLegacy.stats().path, prepNew.stats().path]
    prepLegacy.destroy()
    prepNew.destroy()

    // Test 11c (#1880): compact prepared path (`depthHistory: false`, rg32uint statTex) vs legacy (`depthHistory: false`).
    const compactLeg = await taaMod.createTaa(device, [OUT_W, OUT_H], { depthHistory: false, prepared: false })
    const compactPrep = await taaMod.createTaa(device, [OUT_W, OUT_H], { depthHistory: false, prepared: true })
    let compactParityRmse = 0, compactNonFinite = 0
    for (let f = 0; f < 12; f++) {
      const enc = device.createCommandEncoder()
      encodePillarScene(enc, 0, f, 2.0, 0.0, 320, 180)
      const inp = {
        color: pColorView, depth: depthView, velocity: velView, vis0: pVis0View, vis1: pVis1View, surfaceAux: pSurfView,
        renderSize: [320, 180], allocSize: [OUT_W, OUT_H], outputSize: [OUT_W, OUT_H],
        jitter: taaMod.haltonJitter(f, 320, 180), reset: f === 0, sharpness: 0.3,
      }
      compactLeg.resolve(enc, inp)
      compactPrep.resolve(enc, inp)
      device.queue.submit([enc.finish()])
    }
    {
      const a = await readRgba16f(compactLeg.texture)
      const b = await readRgba16f(compactPrep.texture)
      compactParityRmse = rmseTone(b, a)
      const h = inspectHdr(b, 0.5 * OUT_W, 0.5 * OUT_H)
      compactNonFinite = h.nans + h.infs + h.negatives
    }
    const compactPaths = [compactLeg.stats().path, compactPrep.stats().path]
    compactLeg.destroy()
    compactPrep.destroy()
    /** @type {{ legacyMs: number, preparedMs: number } | null} */
    let prepCost = null
    if (gpu.canTime) {
      const BIG_W = 1920, BIG_H = 1080
      const legacyBig = await taaMod.createTaa(device, [BIG_W, BIG_H], { prepared: false })
      const preparedBig = await taaMod.createTaa(device, [BIG_W, BIG_H])
      const querySet = device.createQuerySet({ type: 'timestamp', count: 2 })
      const resolvedBuf = device.createBuffer({ size: 16, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC })
      const timeReadBuf = device.createBuffer({ size: 16, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
      {
        const enc = device.createCommandEncoder()
        encodePillarScene(enc, 0, 3, 2.0, 0.0)
        device.queue.submit([enc.finish()])
      }
      const timeOne = async (t, i) => {
        const enc = device.createCommandEncoder()
        t.resolve(enc, {
          color: pColorView, depth: depthView, velocity: velView, vis0: pVis0View, vis1: pVis1View, surfaceAux: pSurfView,
          renderSize: [OUT_W, OUT_H], allocSize: [OUT_W, OUT_H], outputSize: [BIG_W, BIG_H],
          jitter: taaMod.upscaleJitter(i, OUT_W, BIG_W), reset: i === 0, sharpness: 0.3,
        }, { querySet, beginningOfPassWriteIndex: 0, endOfPassWriteIndex: 1 })
        enc.resolveQuerySet(querySet, 0, 2, resolvedBuf, 0)
        enc.copyBufferToBuffer(resolvedBuf, 0, timeReadBuf, 0, 16)
        device.queue.submit([enc.finish()])
        await timeReadBuf.mapAsync(GPUMapMode.READ)
        const [t0, t1] = new BigUint64Array(timeReadBuf.getMappedRange().slice(0))
        timeReadBuf.unmap()
        return t1 > t0 ? Number(t1 - t0) / 1e6 : null
      }
      const lt = [], pt = []
      for (let i = 0; i < 16; i++) {
        // Alternate AB/BA pair order to cancel thermal/boost drift across iterations; skip first 4 warmup frames.
        const ab = (i & 1) === 0
        const first = await timeOne(ab ? legacyBig : preparedBig, i)
        const second = await timeOne(ab ? preparedBig : legacyBig, i)
        const l = ab ? first : second
        const q = ab ? second : first
        if (i >= 4 && l !== null && q !== null) { lt.push(l); pt.push(q) }
      }
      const med = (xs) => { const v = [...xs].sort((a, b) => a - b); return v[v.length >> 1] }
      if (lt.length >= 6) prepCost = { legacyMs: med(lt), preparedMs: med(pt) }
      legacyBig.destroy()
      preparedBig.destroy()
      querySet.destroy()
      resolvedBuf.destroy()
      timeReadBuf.destroy()
    }

    // Test 8: Same-depth Plane-ID disocclusion (with vs without vis0/vis1).
    const taaPlaneYes = await taaMod.createTaa(device, [OUT_W, OUT_H])
    const taaPlaneNo = await taaMod.createTaa(device, [OUT_W, OUT_H])
    for (let f = 0; f <= 8; f++) {
      const enc = device.createCommandEncoder()
      encodePillarScene(enc, 0, f, 2.0, 0.0)
      taaPlaneYes.resolve(enc, {
        color: pColorView, depth: depthView, velocity: velView,
        vis0: pVis0View, vis1: pVis1View,
        renderSize: [OUT_W, OUT_H], allocSize: [OUT_W, OUT_H], outputSize: [OUT_W, OUT_H],
        jitter: [0, 0], reset: f === 0, sharpness: 0, disableDemod: true,
      })
      taaPlaneNo.resolve(enc, {
        color: pColorView, depth: depthView, velocity: velView,
        renderSize: [OUT_W, OUT_H], allocSize: [OUT_W, OUT_H], outputSize: [OUT_W, OUT_H],
        jitter: [0, 0], reset: f === 0, sharpness: 0, disableDemod: true,
      })
      device.queue.submit([enc.finish()])
    }
    const planeYesPx = await readRgba16f(taaPlaneYes.texture)
    const planeNoPx = await readRgba16f(taaPlaneNo.texture)
    // Newly uncovered pixel strip x=257..259 (between edgeX=254 and old edgeX=260, beside bright 254..256 stripe) should match background [0.16, 0.22, 0.30].
    let planeYesErr = 0, planeNoErr = 0, planeSamples = 0
    for (let y = 120; y < 240; y++) {
      for (let x = 257; x <= 259; x++) {
        const i = (y * OUT_W + x) * 4
        const dy = Math.abs(planeYesPx[i] - 0.16) + Math.abs(planeYesPx[i + 1] - 0.22) + Math.abs(planeYesPx[i + 2] - 0.30)
        const dn = Math.abs(planeNoPx[i] - 0.16) + Math.abs(planeNoPx[i + 1] - 0.22) + Math.abs(planeNoPx[i + 2] - 0.30)
        planeYesErr += dy / 3
        planeNoErr += dn / 3
        planeSamples++
      }
    }
    planeYesErr /= Math.max(1, planeSamples)
    planeNoErr /= Math.max(1, planeSamples)
    taaPlaneYes.destroy()
    taaPlaneNo.destroy()

    // Test 9a: 1:1 Albedo demodulation checkerboard + zero silhouette sky halo.
    const taaDemod = await taaMod.createTaa(device, [OUT_W, OUT_H])
    const taaNoDemod = await taaMod.createTaa(device, [OUT_W, OUT_H])
    for (let f = 0; f < 8; f++) {
      const enc = device.createCommandEncoder()
      encodePillarScene(enc, 1, f, 0.35, 0.0)
      taaDemod.resolve(enc, {
        color: pColorView, depth: depthView, velocity: velView,
        vis0: pVis0View, vis1: pVis1View, surfaceAux: pSurfView,
        renderSize: [OUT_W, OUT_H], allocSize: [OUT_W, OUT_H], outputSize: [OUT_W, OUT_H],
        jitter: [0, 0], reset: f === 0, sharpness: 0,
      })
      taaNoDemod.resolve(enc, {
        color: pColorView, depth: depthView, velocity: velView,
        vis0: pVis0View, vis1: pVis1View,
        renderSize: [OUT_W, OUT_H], allocSize: [OUT_W, OUT_H], outputSize: [OUT_W, OUT_H],
        jitter: [0, 0], reset: f === 0, sharpness: 0, disableDemod: true,
      })
      device.queue.submit([enc.finish()])
    }
    const demodPx = await readRgba16f(taaDemod.texture)
    const noDemodPx = await readRgba16f(taaNoDemod.texture)
    let demodBrickErr = 0, noDemodBrickErr = 0, brickSamples = 0, maxSkyHaloErr = 0
    for (let y = 110; y < 250; y++) {
      for (let x = 175; x < 305; x++) {
        const i = (y * OUT_W + x) * 4
        const sx = x + 7 * 0.35
        const cx = Math.floor(sx) & 1
        const cy = y & 1
        const chk = (cx ^ cy) === 0 ? 0.95 : 0.30
        const expR = chk * 1.05, expG = chk * 0.92 * 0.88, expB = chk * 0.88 * 0.72
        demodBrickErr += (Math.abs(demodPx[i] - expR) + Math.abs(demodPx[i + 1] - expG) + Math.abs(demodPx[i + 2] - expB)) / 3
        noDemodBrickErr += (Math.abs(noDemodPx[i] - expR) + Math.abs(noDemodPx[i + 1] - expG) + Math.abs(noDemodPx[i + 2] - expB)) / 3
        brickSamples++
      }
      // Check 1-px sky columns immediately outside wall silhouette (x=159 and x=320) for zero irradiance/radiance halo!
      for (const sx of [159, 320]) {
        const i = (y * OUT_W + sx) * 4
        const se = Math.max(Math.abs(demodPx[i] - 0.45), Math.abs(demodPx[i + 1] - 0.68), Math.abs(demodPx[i + 2] - 0.96))
        if (se > maxSkyHaloErr) maxSkyHaloErr = se
      }
    }
    demodBrickErr /= Math.max(1, brickSamples)
    noDemodBrickErr /= Math.max(1, brickSamples)
    taaDemod.destroy()
    taaNoDemod.destroy()

    // Test 9b: Property reactive mask (surfaceAux.a = 0.70 vs 0.0, plus jittered reflective 0.50 step, #2883).
    const taaReactYes = await taaMod.createTaa(device, [OUT_W, OUT_H])
    const taaReactNo = await taaMod.createTaa(device, [OUT_W, OUT_H])
    const taaReactJitter = await taaMod.createTaa(device, [OUT_W, OUT_H])
    for (let f = 0; f <= 8; f++) {
      const enc = device.createCommandEncoder()
      encodePillarScene(enc, 2, f, 0.0, 0.70)
      taaReactYes.resolve(enc, {
        color: pColorView, depth: depthView, velocity: velView,
        vis0: pVis0View, vis1: pVis1View, surfaceAux: pSurfView,
        renderSize: [OUT_W, OUT_H], allocSize: [OUT_W, OUT_H], outputSize: [OUT_W, OUT_H],
        jitter: [0, 0], reset: f === 0, sharpness: 0, disableDemod: true,
      })
      device.queue.submit([enc.finish()])

      const enc0 = device.createCommandEncoder()
      encodePillarScene(enc0, 2, f, 0.0, 0.0)
      taaReactNo.resolve(enc0, {
        color: pColorView, depth: depthView, velocity: velView,
        vis0: pVis0View, vis1: pVis1View, surfaceAux: pSurfView,
        renderSize: [OUT_W, OUT_H], allocSize: [OUT_W, OUT_H], outputSize: [OUT_W, OUT_H],
        jitter: [0, 0], reset: f === 0, sharpness: 0, disableDemod: true,
      })
      device.queue.submit([enc0.finish()])

      const encJ = device.createCommandEncoder()
      encodePillarScene(encJ, 2, f, 0.0, 0.60)
      taaReactJitter.resolve(encJ, {
        color: pColorView, depth: depthView, velocity: velView,
        vis0: pVis0View, vis1: pVis1View, surfaceAux: pSurfView,
        renderSize: [OUT_W, OUT_H], allocSize: [OUT_W, OUT_H], outputSize: [OUT_W, OUT_H],
        jitter: taaMod.haltonJitter(f, 8), reset: f === 0, sharpness: 0, disableDemod: true,
      })
      device.queue.submit([encJ.finish()])
    }
    let reactYesPx = await readRgba16f(taaReactYes.texture)
    const reactNoPx = await readRgba16f(taaReactNo.texture)
    const reactJitterPx = await readRgba16f(taaReactJitter.texture)
    let reactYesErr = 0, reactNoErr = 0, reactJitterErr = 0, reactSamples = 0
    for (let y = 140; y < 220; y++) {
      for (let x = 260; x < 340; x++) {
        if (x % 3 !== 1 || y % 3 !== 1) continue
        const i = (y * OUT_W + x) * 4
        const expected = 0.15
        reactYesErr += Math.abs(reactYesPx[i] - expected)
        reactNoErr += Math.abs(reactNoPx[i] - expected)
        reactJitterErr += Math.abs(reactJitterPx[i] - expected)
        reactSamples++
      }
    }
    reactYesErr /= Math.max(1, reactSamples)
    reactNoErr /= Math.max(1, reactSamples)
    reactJitterErr /= Math.max(1, reactSamples)
    taaReactYes.destroy()
    taaReactNo.destroy()
    taaReactJitter.destroy()

    // Test 9d (#1492): Continuous translucent/VFX reactive mask (`input.reactive` r8unorm, with surfaceAux.a = 0
    // and disableDemod held constant) eliminates temporal smearing across BOTH prepared and legacy resolve paths,
    // plus verifies internal `reactiveTarget` + `setFrameReactive` activation, auto-reset, and exact shrink reallocation.
    const vfxReactTex = device.createTexture({
      size: [OUT_W, OUT_H],
      format: taaMod.REACTIVE_FORMAT,
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    })
    {
      const bytes = new Uint8Array(OUT_W * OUT_H)
      for (let y = 120; y < 240; y++) {
        for (let x = 240; x < 360; x++) {
          bytes[y * OUT_W + x] = 220 // ~0.86 continuous VFX reactive weight inside the translucent patch
        }
      }
      device.queue.writeTexture({ texture: vfxReactTex }, bytes, { bytesPerRow: OUT_W }, [OUT_W, OUT_H])
    }
    const vfxReactView = vfxReactTex.createView()
    const runVfxReactiveCheck = async (prepared) => {
      const taaYes = await taaMod.createTaa(device, [OUT_W, OUT_H], { depthHistory: true, prepared })
      const taaNo = await taaMod.createTaa(device, [OUT_W, OUT_H], { depthHistory: true, prepared })
      for (let f = 0; f <= 8; f++) {
        const enc = device.createCommandEncoder()
        encodePillarScene(enc, 2, f, 0.0, 0.0)
        taaYes.resolve(enc, {
          color: pColorView, depth: depthView, velocity: velView,
          vis0: pVis0View, vis1: pVis1View, surfaceAux: pSurfView,
          reactive: vfxReactView,
          renderSize: [OUT_W, OUT_H], allocSize: [OUT_W, OUT_H], outputSize: [OUT_W, OUT_H],
          jitter: [0, 0], reset: f === 0, sharpness: 0, disableDemod: true,
        })
        device.queue.submit([enc.finish()])

        const enc0 = device.createCommandEncoder()
        encodePillarScene(enc0, 2, f, 0.0, 0.0)
        taaNo.resolve(enc0, {
          color: pColorView, depth: depthView, velocity: velView,
          vis0: pVis0View, vis1: pVis1View, surfaceAux: pSurfView,
          reactive: null,
          renderSize: [OUT_W, OUT_H], allocSize: [OUT_W, OUT_H], outputSize: [OUT_W, OUT_H],
          jitter: [0, 0], reset: f === 0, sharpness: 0, disableDemod: true,
        })
        device.queue.submit([enc0.finish()])
      }
      const yesPx = await readRgba16f(taaYes.texture)
      const noPx = await readRgba16f(taaNo.texture)
      let yesErr = 0, noErr = 0, samples = 0, bgDiff = 0, bgN = 0, nonFinite = 0
      for (let y = 140; y < 220; y++) {
        for (let x = 260; x < 340; x++) {
          if (x % 3 !== 1 || y % 3 !== 1) continue
          const i = (y * OUT_W + x) * 4
          const v = yesPx[i]
          if (!Number.isFinite(v)) { nonFinite++; continue }
          yesErr += Math.abs(v - 0.15)
          noErr += Math.abs(noPx[i] - 0.15)
          samples++
        }
      }
      for (let y = 20; y < 80; y += 4) {
        for (let x = 20; x < 140; x += 4) {
          const i = (y * OUT_W + x) * 4
          bgDiff += Math.abs(yesPx[i] - noPx[i])
          bgN++
        }
      }
      const reallocs = taaYes.stats().reallocs
      taaYes.destroy()
      taaNo.destroy()
      return { yesErr: yesErr / Math.max(1, samples), noErr: noErr / Math.max(1, samples), bgDiff: bgDiff / Math.max(1, bgN), nonFinite, reallocs }
    }
    const vfxPrep = await runVfxReactiveCheck(true)
    const vfxLeg = await runVfxReactiveCheck(false)

    // Exercise internal `reactiveTarget` + `setFrameReactive(true)` activation, automatic per-frame reset, and exact shrink.
    const taaInt = await taaMod.createTaa(device, [OUT_W, OUT_H], { depthHistory: true, prepared: true })
    const intView1 = taaInt.reactiveTarget([OUT_W, OUT_H])
    const intStable = intView1 === taaInt.reactiveTarget([OUT_W, OUT_H])
    const intShrunkView = taaInt.reactiveTarget([OUT_W >> 1, OUT_H >> 1])
    const intShrank = intShrunkView !== intView1
    const intViewFull = taaInt.reactiveTarget([OUT_W, OUT_H])
    for (let f = 0; f <= 8; f++) {
      const enc = device.createCommandEncoder()
      encodePillarScene(enc, 2, f, 0.0, 0.0)
      // Clear internal reactive target to 0.86 on frames 0..8 and arm `setFrameReactive(true)`.
      const rPass = enc.beginRenderPass({
        colorAttachments: [{ view: intViewFull, loadOp: 'clear', storeOp: 'store', clearValue: { r: 0.86, g: 0, b: 0, a: 1 } }],
      })
      rPass.end()
      taaInt.setFrameReactive(true)
      taaInt.resolve(enc, {
        color: pColorView, depth: depthView, velocity: velView,
        vis0: pVis0View, vis1: pVis1View, surfaceAux: pSurfView,
        renderSize: [OUT_W, OUT_H], allocSize: [OUT_W, OUT_H], outputSize: [OUT_W, OUT_H],
        jitter: [0, 0], reset: f === 0, sharpness: 0, disableDemod: true,
      })
      device.queue.submit([enc.finish()])
    }
    const intActivePx = await readRgba16f(taaInt.texture)
    let intActiveErr = 0, intSamples = 0
    for (let y = 140; y < 220; y++) {
      for (let x = 260; x < 340; x++) {
        if (x % 3 !== 1 || y % 3 !== 1) continue
        intActiveErr += Math.abs(intActivePx[(y * OUT_W + x) * 4] - 0.15)
        intSamples++
      }
    }
    intActiveErr /= Math.max(1, intSamples)
    // Next frame WITHOUT calling `setFrameReactive(true)` must auto-clear `frameReactiveActive` without errors.
    {
      const enc = device.createCommandEncoder()
      encodePillarScene(enc, 2, 9, 0.0, 0.0)
      taaInt.resolve(enc, {
        color: pColorView, depth: depthView, velocity: velView,
        vis0: pVis0View, vis1: pVis1View, surfaceAux: pSurfView,
        renderSize: [OUT_W, OUT_H], allocSize: [OUT_W, OUT_H], outputSize: [OUT_W, OUT_H],
        jitter: [0, 0], reset: false, sharpness: 0, disableDemod: true,
      })
      device.queue.submit([enc.finish()])
    }
    await device.queue.onSubmittedWorkDone()
    const vfxYesErr = vfxPrep.yesErr
    const vfxNoErr = vfxPrep.noErr
    const vfxBgDiff = vfxPrep.bgDiff
    const vfxNonFinite = vfxPrep.nonFinite + vfxLeg.nonFinite
    const vfxReallocs = vfxPrep.reallocs + vfxLeg.reallocs
    const vfxLegYesErr = vfxLeg.yesErr
    const vfxLegNoErr = vfxLeg.noErr
    const internalReactStable = intStable && intShrank && intActiveErr < 0.04
    taaInt.destroy()
    vfxReactTex.destroy()

    // Pure `usesNativeDemod` unit invariant (#1129): unjittered 1:1 TSR enables demodulation,
    // while every Halton(2, 3) jitter phase (all 64 phases) and every upscaled/non-TSR mode disables it.
    const demodBase = { depthHistory: true, hasSurfAux: true, hasVis: true, mode: 'tsr', renderW: OUT_W, renderH: OUT_H, outW: OUT_W, outH: OUT_H, jitter: [0, 0] }
    const demodUnitOk =
      taaMod.usesNativeDemod(demodBase) === true &&
      taaMod.usesNativeDemod({ ...demodBase, disableDemod: true }) === false &&
      taaMod.usesNativeDemod({ ...demodBase, renderW: OUT_W - 1 }) === false &&
      taaMod.usesNativeDemod({ ...demodBase, mode: 'easu' }) === false &&
      taaMod.usesNativeDemod({ ...demodBase, depthHistory: false }) === false &&
      Array.from({ length: 64 }, (_, i) => taaMod.usesNativeDemod({ ...demodBase, jitter: taaMod.halton64Jitter(i) })).every((v) => v === false)

    // Test 9c (#1129): Jittered 1:1 TSR Native (Ultra: depthHistory + vis0/vis1 + surfaceAux + Halton jitter + RCAS)
    // on a static angled checkered floor must temporally anti-alias cleanly without frame-to-frame edge dithering.
    const taaJitterChecker = await taaMod.createTaa(device, [OUT_W, OUT_H], { depthHistory: true, prepared: true })
    const checkerSnaps = []
    for (let f = 0; f < 16; f++) {
      const j = taaMod.upscaleJitter(f, OUT_W, OUT_W)
      const enc = device.createCommandEncoder()
      encodePillarScene(enc, 3, f, 0.0, 0.0, OUT_W, OUT_H, j)
      taaJitterChecker.resolve(enc, {
        color: pColorView, depth: depthView, velocity: velView,
        vis0: pVis0View, vis1: pVis1View, surfaceAux: pSurfView,
        renderSize: [OUT_W, OUT_H], allocSize: [OUT_W, OUT_H], outputSize: [OUT_W, OUT_H],
        jitter: j, reset: f === 0, sharpness: 0.34,
      })
      device.queue.submit([enc.finish()])
      if (f >= 12) checkerSnaps.push(await readRgba16f(taaJitterChecker.texture))
    }
    const jitterCheckerPath = taaJitterChecker.stats().path
    let faceEdgeDiff = 0, faceEdgeCount = 0
    let checkerMeanDiff = 0, checkerMaxDiff = 0, checkerEdgeMean = 0, checkerEdgeN = 0, checkerN = 0
    for (let k = 0; k < checkerSnaps.length - 1; k++) {
      const a = checkerSnaps[k], b = checkerSnaps[k + 1]
      for (let y = 40; y < OUT_H - 40; y++) {
        for (let x = 40; x < OUT_W - 40; x++) {
          const i = (y * OUT_W + x) * 4
          const d = (Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2])) / 3
          checkerMeanDiff += d
          if (d > checkerMaxDiff) checkerMaxDiff = d
          checkerN++
          const il = (y * OUT_W + (x - 1)) * 4, ir = (y * OUT_W + (x + 1)) * 4
          const iu = ((y - 1) * OUT_W + x) * 4, id = ((y + 1) * OUT_W + x) * 4
          const grad = Math.max(Math.abs(a[i] - a[il]), Math.abs(a[i] - a[ir]), Math.abs(a[i] - a[iu]), Math.abs(a[i] - a[id]))
          if (grad > 0.08) {
            if (x < OUT_W / 2) { checkerEdgeMean += d; checkerEdgeN++ }
            else { faceEdgeDiff += d; faceEdgeCount++ }
          }
        }
      }
    }
    checkerMeanDiff /= Math.max(1, checkerN)
    checkerEdgeMean /= Math.max(1, checkerEdgeN)
    faceEdgeDiff /= Math.max(1, faceEdgeCount)
    taaJitterChecker.destroy()

    pColorTex.destroy()
    pVis0Tex.destroy()
    pVis1Tex.destroy()
    pSurfTex.destroy()
    pUbo.destroy()

    // ── Test 10: Sparse Silhouette Raymarching (`march.sparseVis`) parity & GPU speedup ──
    const { World } = await import('/page/world.ts')
    const { marcher } = await import('/page/march.ts')
    const world = new World(device, { grid: [8, 4, 4], levels: 1, poolWords: 4096, workers: 0 })
    const fRaw = [0.92, -0.14, 0.36]
    const fLen = Math.hypot(fRaw[0], fRaw[1], fRaw[2])
    const fVec = [fRaw[0] / fLen, fRaw[1] / fLen, fRaw[2] / fLen]
    const rRaw = [fVec[2], 0, -fVec[0]]
    const rLen = Math.hypot(rRaw[0], rRaw[1], rRaw[2])
    const rVec = [rRaw[0] / rLen, 0, rRaw[2] / rLen]
    const uVec = [
      fVec[1] * rVec[2] - fVec[2] * rVec[1],
      fVec[2] * rVec[0] - fVec[0] * rVec[2],
      fVec[0] * rVec[1] - fVec[1] * rVec[0],
    ]
    const sparseCam = {
      eye: [32, 82, 32],
      forward: fVec,
      right: rVec,
      up: uVec,
      tanHalf: 0.45,
    }

    world.update(sparseCam.eye)
    const lvl0 = world.levels[0]
    lvl0.state.fill(3)
    // Solid plaza ground across sy=0 (y=0..63), plus stepped multi-material buildings in sy=1..2 and open sky above.
    for (let sx = 0; sx < 8; sx++) {
      for (let sz = 0; sz < 4; sz++) {
        lvl0.show(lvl0.slot(sx, 0, sz), 0x80000007, 64)
      }
    }
    lvl0.show(lvl0.slot(2, 1, 1), 0x80000008, 64)
    lvl0.show(lvl0.slot(3, 1, 1), 0x80000008, 64)
    lvl0.show(lvl0.slot(3, 2, 1), 0x80000003, 64)
    lvl0.show(lvl0.slot(4, 1, 2), 0x80000008, 64)
    world.update(sparseCam.eye)

    const sMarch = await marcher(device, 'rgba16float', world)
    await sMarch.whenWarm()
    const sTo = gpuMod.offscreen({ device, format: 'rgba16float' }, [OUT_W, OUT_H])
    sMarch.sparseVis = true
    for (let w = 0; w < 6; w++) {
      const enc = device.createCommandEncoder()
      sMarch.draw(enc, sTo, sparseCam, 0, w)
      device.queue.submit([enc.finish()])
    }
    await device.queue.onSubmittedWorkDone()

    const measureMarch = async (enableSparse) => {
      sMarch.sparseVis = enableSparse
      const times = []
      let qs = null, rb = null, mb = null
      if (gpu.canTime) {
        qs = device.createQuerySet({ type: 'timestamp', count: 2 })
        rb = device.createBuffer({ size: 16, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC })
        mb = device.createBuffer({ size: 16, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
      }
      for (let k = 0; k < 6; k++) {
        const enc = device.createCommandEncoder()
        sMarch.draw(enc, sTo, sparseCam, 0, k, qs ? { querySet: qs, beginningOfPassWriteIndex: 0, endOfPassWriteIndex: 1 } : undefined)
        if (qs) {
          enc.resolveQuerySet(qs, 0, 2, rb, 0)
          enc.copyBufferToBuffer(rb, 0, mb, 0, 16)
        }
        device.queue.submit([enc.finish()])
        if (mb) {
          await mb.mapAsync(GPUMapMode.READ)
          const [t0, t1] = new BigUint64Array(mb.getMappedRange().slice(0))
          mb.unmap()
          if (t1 > t0) times.push(Number(t1 - t0) / 1e6)
        }
      }
      if (qs) { qs.destroy(); rb.destroy(); mb.destroy() }
      times.sort((a, b) => a - b)
      const px = await readRgba16f(sTo.texture)
      return { px, medianMs: times.length ? times[times.length >> 1] : null }
    }

    const denseRes = await measureMarch(false)
    const sparseRes = await measureMarch(true)
    const sparseRmse = rmseTone(denseRes.px, sparseRes.px)

    sTo.destroy?.()
    sMarch.destroy?.()
    world.destroy?.()

    // ── Test 12: Quality (0.67x) & Native (1.0x) motion sharpness through the upgraded prepared TSR path ──
    const runMotionPreset = async (rw, rh) => {
      const taaP = await taaMod.createTaa(device, [OUT_W, OUT_H], { depthHistory: true, prepared: true })
      let mCam = [0.0, 0.0]
      let mBox = [0.34, 0.50]
      let pCam = [0.0, 0.0]
      let pBox = [0.34, 0.50]
      const cStep = [0.0045, 0.0018]
      const bStep = [0.0135, -0.0015]
      for (let f = 0; f < 12; f++) {
        if (f > 0) {
          pCam = [mCam[0], mCam[1]]
          pBox = [mBox[0], mBox[1]]
          mCam = [mCam[0] + cStep[0], mCam[1] + cStep[1]]
          mBox = [mBox[0] + bStep[0], mBox[1] + bStep[1]]
        }
        const j = taaMod.upscaleJitter(f, rw, OUT_W)
        writeSceneUniforms(rw, rh, mCam, pCam, mBox, pBox, j)
        const enc = device.createCommandEncoder()
        encodeScene(enc, rw, rh)
        if (f === 11) encodeBilin(enc)
        taaP.resolve(enc, {
          color: colorView,
          depth: depthView,
          velocity: velView,
          renderSize: [rw, rh],
          allocSize: [OUT_W, OUT_H],
          outputSize: [OUT_W, OUT_H],
          jitter: j,
          reset: f === 0,
          sharpness: 0.38,
        })
        device.queue.submit([enc.finish()])
      }
      const outPx = await readRgba16f(taaP.texture)
      const bilPx = await readRgba16f(bilinTex)
      const refPx = await renderRef(mCam, mBox)
      const taaRmse = rmseTone(outPx, refPx)
      const bilRmse = rmseTone(bilPx, refPx)
      taaP.destroy()
      return { taaRmse, bilRmse }
    }
    const qualMotion = await runMotionPreset(Math.round(OUT_W * 0.67), Math.round(OUT_H * 0.67))
    const nativeMotion = await runMotionPreset(OUT_W, OUT_H)

    await device.queue.onSubmittedWorkDone()

    // Clean teardown
    taa.destroy()
    colorTex.destroy()
    velTex.destroy()
    depthTex.destroy()
    refTex.destroy()
    bilinTex.destroy()
    sceneUbo.destroy()
    bilinUbo.destroy()
    readBuf.destroy()

    return {
      adapterInfo,
      jitterInRange,
      jitterUnique,
      jitterRepeats,
      test1: {
        rmseFrame1,
        rmseFrame16,
        rmseBilin,
        rmseImprovementPct,
        rmseGridFrame1,
        rmseGridFrame16,
        rmseGridBilin,
        gridImprovementPct,
        taaShimmer,
        bilinShimmer,
        shimmerDropPct,
      },
      test2: {
        motionRmseTaa,
        motionRmseBilin,
        motionBoxRmseTaa,
        motionBoxRmseBilin,
        disoccGhostRmse,
        disoccBilinRmse,
        resetRmse,
        resetBilinRmse,
        resetOldBoxRmse,
        resetOldBoxBilinRmse,
        resetMaxBleed,
        noSharpNonFinite,
      },
      test3: {
        hdrStatic,
        hdrSharp,
        hdrMotion,
      },
      test4: {
        statsAfterDyn,
        dynWorstRmse,
        dynNonFinite,
      },
      test5: {
        unjitMaxDiff,
        unjitMeanDiff,
      },
      test6: {
        easuRmse,
        easuGridRmse,
        easuHdr,
      },
      test7: {
        phases,
        adaptiveInRange,
        adaptiveUnique: adaptiveSet.size === phases.perf,
        phoneRmse,
        phoneNonFinite,
        phoneHdr,
        phoneDepthHistory: phoneStats.depthHistory,
        phoneReallocs: phoneStats.reallocs,
      },
      test8: { planeYesErr, planeNoErr, faceEdgeDiff, faceEdgeCount },
      test9: { demodBrickErr, noDemodBrickErr, maxSkyHaloErr, reactYesErr, reactNoErr, reactJitterErr, vfxYesErr, vfxNoErr, vfxLegYesErr, vfxLegNoErr, vfxBgDiff, vfxNonFinite, vfxReallocs, internalReactStable, intActiveErr, checkerMeanDiff, checkerEdgeMean, checkerMaxDiff, checkerEdgeN, jitterCheckerPath, demodUnitOk },
      test10: { sparseRmse, denseMs: denseRes.medianMs, sparseMs: sparseRes.medianMs },
      test11: { prepParityRmse, prepNonFinite, prepPaths, prepCost, compactParityRmse, compactNonFinite, compactPaths },
      test12: { qualMotion, nativeMotion },
      passGpuMs,
      faults: [...gpu.faults],
    }
  })

  console.log(`\nTAA / Spatial-Temporal Upscaler (0.55x 352x198 -> 640x360, adapter: ${report.adapterInfo}):`)
  check(
    report.jitterInRange && report.jitterUnique && report.jitterRepeats,
    `Halton(2, 3) 16-sample jitter in [-0.5, 0.5] px, 16 unique points, periodic`,
  )

  const t1 = report.test1
  check(
    t1.rmseImprovementPct > 25 && t1.rmseFrame16 < t1.rmseBilin,
    `Test 1 (static convergence): full RMSE ${t1.rmseFrame1.toFixed(4)} -> ${t1.rmseFrame16.toFixed(4)} (-${t1.rmseImprovementPct.toFixed(1)}%, bilinear ${t1.rmseBilin.toFixed(4)}); slanted grid ${t1.rmseGridFrame1.toFixed(4)} -> ${t1.rmseGridFrame16.toFixed(4)} (-${t1.gridImprovementPct.toFixed(1)}%, bilinear ${t1.rmseGridBilin.toFixed(4)})`,
  )
  check(
    t1.shimmerDropPct > 70,
    `Test 1 (shimmer reduction): temporal grid shimmer ${t1.bilinShimmer.toFixed(4)} (bilinear) -> ${t1.taaShimmer.toFixed(4)} (TAA), -${t1.shimmerDropPct.toFixed(1)}%`,
  )

  const t2 = report.test2
  check(
    t2.motionRmseTaa < t2.motionRmseBilin && t2.motionBoxRmseTaa < t2.motionBoxRmseBilin * (2 / 3),
    `Test 2 (motion tracking): frame 12 RMSE ${t2.motionRmseTaa.toFixed(4)} vs bilinear ${t2.motionRmseBilin.toFixed(4)}; moving box ${t2.motionBoxRmseTaa.toFixed(4)} vs bilinear ${t2.motionBoxRmseBilin.toFixed(4)}`,
  )
  check(
    t2.disoccGhostRmse < 0.16 && t2.disoccGhostRmse <= t2.disoccBilinRmse + 0.03,
    `Test 2 (disocclusion anti-ghosting): trailing strip RMSE ${t2.disoccGhostRmse.toFixed(4)} (bilinear ${t2.disoccBilinRmse.toFixed(4)})`,
  )
  check(
    t2.resetMaxBleed === 0 && t2.resetRmse <= t2.resetBilinRmse + 0.01 && t2.resetOldBoxRmse <= t2.resetOldBoxBilinRmse + 0.02 && t2.noSharpNonFinite === 0,
    `Test 2 (hard reset & 1-pass bypass): maxBleed=${t2.resetMaxBleed.toFixed(6)}, cut RMSE ${t2.resetRmse.toFixed(4)} (bilin ${t2.resetBilinRmse.toFixed(4)}), old box region ${t2.resetOldBoxRmse.toFixed(4)} (bilin ${t2.resetOldBoxBilinRmse.toFixed(4)}), sharpness=0 nonFinite=${t2.noSharpNonFinite}`,
  )

  const t3 = report.test3
  const hdrAllClean =
    t3.hdrStatic.nans === 0 && t3.hdrStatic.infs === 0 && t3.hdrStatic.negatives === 0 &&
    t3.hdrSharp.nans === 0 && t3.hdrSharp.infs === 0 && t3.hdrSharp.negatives === 0 &&
    t3.hdrMotion.nans === 0 && t3.hdrMotion.infs === 0 && t3.hdrMotion.negatives === 0
  check(
    hdrAllClean,
    `Test 3 (HDR finite/non-negative): 0 NaNs, 0 Infs, 0 negatives across static/sharp/motion`,
  )
  check(
    t3.hdrStatic.maxDot0Lum > 2.5 && t3.hdrStatic.maxDot1Lum > 4.0 &&
    t3.hdrStatic.minRingChan >= 0.205 && t3.hdrSharp.minRingChan >= 0.205,
    `Test 3 (HDR peak & no halo rings): dot0 lum ${t3.hdrStatic.maxDot0Lum.toFixed(2)}, dot1 lum ${t3.hdrStatic.maxDot1Lum.toFixed(2)}, ring min ${t3.hdrStatic.minRingChan.toFixed(3)} / sharp(0.85) ${t3.hdrSharp.minRingChan.toFixed(3)} (bg 0.220)`,
  )

  const t4 = report.test4
  check(
    t4.statsAfterDyn.reallocs === 0 && t4.dynNonFinite === 0 && t4.dynWorstRmse < 0.08,
    `Test 4 (dynamic resolution 0.50x/0.65x/0.85x/0.55x): reallocs=${t4.statsAfterDyn.reallocs}, frames=${t4.statsAfterDyn.frames}, worstRMSE=${t4.dynWorstRmse.toFixed(4)}, nonFinite=${t4.dynNonFinite}`,
  )
  const t5 = report.test5
  check(
    t5.unjitMaxDiff < 1e-4 && t5.unjitMeanDiff < 1e-5,
    `Test 5 (unjittered dynamic overlay stability, vel=(2,2)): maxDiff=${t5.unjitMaxDiff.toFixed(6)}, meanDiff=${t5.unjitMeanDiff.toFixed(6)} across 6 Halton jitter frames`,
  )
  const t6 = report.test6
  const easuClean = t6.easuHdr.nans === 0 && t6.easuHdr.infs === 0 && t6.easuHdr.negatives === 0
  check(
    easuClean && t6.easuRmse < t1.rmseBilin && t6.easuHdr.minRingChan >= 0.205,
    `Test 6 (FSR 1 EASU spatial mode): full RMSE ${t6.easuRmse.toFixed(4)} vs bilinear ${t1.rmseBilin.toFixed(4)}, slanted grid ${t6.easuGridRmse.toFixed(4)} vs ${t1.rmseGridBilin.toFixed(4)}, ring min ${t6.easuHdr.minRingChan.toFixed(3)}`,
  )
  const t7 = report.test7
  check(
    t7.phases.native === 8 && t7.phases.quality >= 16 && t7.phases.perf === 32 && t7.phases.ultra === 64 &&
    t7.adaptiveInRange && t7.adaptiveUnique && !t7.phoneDepthHistory && t7.phoneReallocs === 0 && t7.phoneNonFinite === 0 &&
    t7.phoneRmse < t1.rmseBilin * 0.5 && t7.phoneHdr.maxDot0Lum > 2.5 && t7.phoneHdr.maxDot1Lum > 4.0 && t7.phoneHdr.minRingChan >= 0.205,
    `Test 7 (adaptive phases & phone compact zero-meta + HDR + DRS): phases=${JSON.stringify(t7.phases)}, phoneRMSE=${t7.phoneRmse.toFixed(4)}, hdr=(${t7.phoneHdr.maxDot0Lum.toFixed(2)}, ${t7.phoneHdr.maxDot1Lum.toFixed(2)}, ring ${t7.phoneHdr.minRingChan.toFixed(3)}), reallocs=${t7.phoneReallocs}`,
  )
  const t8 = report.test8
  check(
    t8.planeYesErr < 0.08 && t8.planeYesErr < t8.planeNoErr * 0.65,
    `Test 8 (voxel plane-ID same-depth disocclusion): with vis0/vis1 err=${t8.planeYesErr.toFixed(4)} vs depth-only err=${t8.planeNoErr.toFixed(4)}`,
  )
  check(
    t8.faceEdgeCount > 1000 && t8.faceEdgeDiff < 0.015,
    `Test 8b (stationary voxel edges): ${t8.faceEdgeCount} edges, mean frame change ${t8.faceEdgeDiff.toFixed(4)}`,
  )
  const t9 = report.test9
  check(
    t9.demodBrickErr < t9.noDemodBrickErr && t9.maxSkyHaloErr < 0.005 && t9.reactYesErr < t9.reactNoErr * 0.65 && t9.reactJitterErr < t9.reactNoErr * 0.65,
    `Test 9 (1:1 albedo demod + zero sky halo + reactive mask): brickErr ${t9.noDemodBrickErr.toFixed(4)} -> ${t9.demodBrickErr.toFixed(4)}, maxSkyHalo=${t9.maxSkyHaloErr.toFixed(5)}, reactErr ${t9.reactNoErr.toFixed(4)} -> ${t9.reactYesErr.toFixed(4)} (jittered=${t9.reactJitterErr.toFixed(4)})`,
  )
  check(
    t9.demodUnitOk && t9.checkerEdgeN > 10_000 && t9.checkerEdgeMean < 0.025 && t9.checkerMaxDiff < 0.12 && t9.jitterCheckerPath === 'prepared',
    `Test 9c (#1129 jittered 1:1 TSR Native checker stability): demodUnit=${t9.demodUnitOk}, edgeN=${t9.checkerEdgeN}, edgeMean=${t9.checkerEdgeMean.toFixed(4)}, mean=${t9.checkerMeanDiff.toFixed(4)}, max=${t9.checkerMaxDiff.toFixed(4)}, path=${t9.jitterCheckerPath}`,
  )
  check(
    t9.vfxNonFinite === 0 && t9.vfxReallocs === 0 && t9.internalReactStable
      && t9.vfxYesErr < t9.vfxNoErr * 0.45 && t9.vfxYesErr < 0.04
      && t9.vfxLegYesErr < t9.vfxLegNoErr * 0.45 && t9.vfxLegYesErr < 0.04
      && t9.vfxBgDiff < 0.005,
    `Test 9d (#1492 continuous VFX reactive mask r8unorm): prep ${t9.vfxNoErr.toFixed(4)} -> ${t9.vfxYesErr.toFixed(4)}, legacy ${t9.vfxLegNoErr.toFixed(4)} -> ${t9.vfxLegYesErr.toFixed(4)}, internal=${t9.intActiveErr.toFixed(4)}, bgDiff=${t9.vfxBgDiff.toFixed(5)}, reallocs=${t9.vfxReallocs}, nonFinite=${t9.vfxNonFinite}`,
  )
  const t10 = report.test10
  check(
    t10.sparseRmse < 0.005,
    `Test 10 (sparseVis 2x2 + analytic plane refine parity): RMSE=${t10.sparseRmse.toFixed(5)}${t10.denseMs !== null && t10.sparseMs !== null ? `, dense=${t10.denseMs.toFixed(3)}ms, sparse=${t10.sparseMs.toFixed(3)}ms` : ''}`,
  )
  const t11 = report.test11
  check(
    t11.prepPaths[0] === 'legacy' && t11.prepPaths[1] === 'prepared' && t11.prepParityRmse < 0.01 && t11.prepNonFinite === 0,
    `Test 11a (prepared resolve matches legacy, #704): paths ${JSON.stringify(t11.prepPaths)}, RMSE ${t11.prepParityRmse.toFixed(5)}, non-finite ${t11.prepNonFinite}`,
  )
  check(
    t11.compactPaths[0] === 'legacy' && t11.compactPaths[1] === 'prepared' && t11.compactParityRmse < 0.015 && t11.compactNonFinite === 0,
    `Test 11c (compact depthHistory=false prepared matches legacy, #1880): paths ${JSON.stringify(t11.compactPaths)}, RMSE ${t11.compactParityRmse.toFixed(5)}, non-finite ${t11.compactNonFinite}`,
  )
  check(
    t11.prepCost === null || t11.prepCost.preparedMs <= t11.prepCost.legacyMs * 0.6,
    t11.prepCost === null
      ? 'Test 11b (prepared resolve cost): timestamp-query unavailable, not timed'
      : `Test 11b (prepared resolve cost, 640x360 -> 1920x1080): legacy ${t11.prepCost.legacyMs.toFixed(3)} ms, prepared ${t11.prepCost.preparedMs.toFixed(3)} ms (bound 0.6x)`,
  )
  const t12 = report.test12
  check(
    t12.qualMotion.taaRmse < t12.qualMotion.bilRmse * 0.72 && t12.nativeMotion.taaRmse < 0.036,
    `Test 12 (Quality 0.67x & Native 1.0x motion sharpness): quality ${t12.qualMotion.taaRmse.toFixed(4)} vs bilin ${t12.qualMotion.bilRmse.toFixed(4)}, native ${t12.nativeMotion.taaRmse.toFixed(4)} vs bilin ${t12.nativeMotion.bilRmse.toFixed(4)}`,
  )
  check(
    report.faults.length === 0,
    report.faults.length === 0 ? 'WebGPU device faults: 0' : `WebGPU faults: ${report.faults.join(' | ')}`,
  )
  console.log(`  info pass GPU time (640x360 resolve + RCAS): ${report.passGpuMs !== null ? `${report.passGpuMs.toFixed(3)} ms` : 'timestamp-query unavailable'}`)
} catch (e) {
  failures.push(String(e))
}

await finish('taa')
