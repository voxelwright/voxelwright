// Unified Reversed-Z depth32float precision, projection, and near/far seam regression check (#1495).
//
// Proves:
//   1. `DEPTH === 'depth32float'`, `DEPTH_CLEAR === 0`, and `viewProjection` / `writeLitViewProj` match
//      infinite reversed-Z (`ndc.z = NEAR / d`) from `NEAR = 1` cell (10 cm) out to 160 km horizon.
//   2. Float32 reversed-Z cleanly separates coplanar surfaces 2 cm apart at 500 m (5000 vs 5000.2 cells)
//      and 10 cm apart at 5 km (50000 vs 50001 cells) where standard-Z depth24plus collapses to identical codes.
//   3. No scene/overlay pass in `engine/page/` (excluding standalone 2D map `map-gpu.ts`) retains `depth24plus`,
//      and dual-depth `faced`/`farDepth` decode branches are retired from fog, froxels, clouds, eggs, signs,
//      screens, catenary wires, street furniture, and letterlight.
//   4. On real WebGPU (Chrome):
//      - Coplanar quads at 500 m (2 cm apart) and 5 km (10 cm apart) resolve 100% to the nearer surface in both
//        draw orders with zero z-fighting.
//      - Unified `to.depth` (marched -> far MERGE -> overlay) passes an overlay 5 cm in front of a 500 m far
//        surface and 100% occludes an overlay 5 cm behind without any secondary `faced` depth buffer.
//
//   node engine/test/reversed-z-depth.mjs
import { readFileSync, readdirSync } from 'node:fs'
import { DEPTH, DEPTH_CLEAR, FAR, NEAR, camera, viewProjection } from '../probe/gpu.ts'
import { writeLitViewProj } from '../page/oracle-glb.ts'
import { start } from './kit.mjs'

const { url, page: open, check, finish } = await start()

console.log('1. Projection math & precision invariants')
check(DEPTH === 'depth32float', `DEPTH is depth32float (got ${DEPTH})`)
check(DEPTH_CLEAR === 0, `DEPTH_CLEAR is 0 (got ${DEPTH_CLEAR})`)

const cam = camera([0, 20, 0], [0, 20, -100], 70)
const aspect = 16 / 9
const vp = viewProjection(cam, aspect, NEAR, FAR)
const litVp = writeLitViewProj(new Float32Array(16), cam.eye, cam, aspect, NEAR, FAR)
let maxVpDiff = 0
for (let i = 0; i < 16; i++) maxVpDiff = Math.max(maxVpDiff, Math.abs(vp[i] - litVp[i]))
check(maxVpDiff < 1e-5, `viewProjection and writeLitViewProj match within f32 ULP (maxDiff=${maxVpDiff.toExponential(2)})`)

const ndcZ = (m, dist) => {
  const px = cam.eye[0] + cam.forward[0] * dist
  const py = cam.eye[1] + cam.forward[1] * dist
  const pz = cam.eye[2] + cam.forward[2] * dist
  const cz = m[2] * px + m[6] * py + m[10] * pz + m[14]
  const cw = m[3] * px + m[7] * py + m[11] * pz + m[15]
  return Math.fround(cz / cw)
}

const sampleDists = [1, 10, 500, 5000, 50000, 100000, 1600000]
let prevZ = Infinity
let allMatch = true
for (const d of sampleDists) {
  const z = ndcZ(vp, d)
  const expected = Math.fround(NEAR / d)
  if (Math.abs(z - expected) > expected * 1e-5 || !(z < prevZ) || !(z > 0)) allMatch = false
  prevZ = z
}
check(allMatch, `infinite reversed-Z matches NEAR/d monotonically from 0.1 m to 160 km`)

// Compare reversed-Z float32 against standard-Z depth24plus quantization at 500 m (2 cm gap) and 5 km (10 cm gap).
const std24 = (d) => Math.round(((FAR / (FAR - NEAR)) * (1 - NEAR / d)) * ((1 << 24) - 1))
const z500Near = ndcZ(vp, 5000.0)
const z500Far = ndcZ(vp, 5000.2)
const z5kNear = ndcZ(vp, 50000.0)
const z5kFar = ndcZ(vp, 50001.0)
check(
  std24(5000.0) === std24(5000.2) && z500Near > z500Far,
  `500 m 2 cm gap: standard depth24plus collapses (${std24(5000.0)}==${std24(5000.2)}), reversed-Z f32 separates (${z500Near.toExponential(6)} > ${z500Far.toExponential(6)})`,
)
check(
  std24(50000.0) === std24(50001.0) && z5kNear > z5kFar,
  `5 km 10 cm gap: standard depth24plus collapses (${std24(50000.0)}==${std24(50001.0)}), reversed-Z f32 separates (${z5kNear.toExponential(6)} > ${z5kFar.toExponential(6)})`,
)

console.log('2. Static source audit (unified depth32float & retired dual-depth branches)')
const pageDir = new URL('../page/', import.meta.url)
const scanDir = (dir, prefix = '') => {
  const hits = []
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${ent.name}` : ent.name
    if (ent.isDirectory()) hits.push(...scanDir(new URL(`${ent.name}/`, dir), rel))
    else if (ent.name.endsWith('.ts') && rel !== 'page/map-gpu.ts') {
      const src = readFileSync(new URL(ent.name, dir), 'utf8')
      if (/'depth24plus'|"depth24plus"|FAR\s*-\s*NEAR/.test(src)) hits.push(rel)
    }
  }
  return hits
}
const staleDepth24 = [
  ...scanDir(pageDir, 'page'),
  ...scanDir(new URL('../landing/', import.meta.url), 'landing'),
  ...scanDir(new URL('../plugins/', import.meta.url), 'plugins'),
]
check(staleDepth24.length === 0, `no scene/overlay/landing/plugin file binds depth24plus or standard-Z FAR-NEAR (found: ${staleDepth24.join(', ') || 'none'})`)

const retiredDualDepth = [
  ['fog.ts', /var faced:\s*texture_depth_2d/],
  ['froxel-fog.ts', /var farDepth:\s*texture_depth_2d/],
  ['volumetric-clouds.ts', /var farDepthTex:\s*texture_depth_2d/],
  ['eggs-sky.ts', /var faced:\s*texture_depth_2d/],
  ['storefront-signs.ts', /var faced:\s*texture_depth_2d/],
  ['screens.ts', /var faced:\s*texture_depth_2d/],
  ['catenary-wires.ts', /var faced:\s*texture_depth_2d/],
  ['street-furniture-view.ts', /var faced:\s*texture_depth_2d/],
  ['letterlight.ts', /var faced:\s*texture_depth_2d/],
]
for (const [file, re] of retiredDualDepth) {
  const src = readFileSync(new URL(file, pageDir), 'utf8')
  check(!re.test(src), `${file} has no secondary far-depth texture binding`)
}

console.log('3. Real WebGPU reversed-Z precision & near/far seam check')
const page = await open()
const harnessUrl = `${url}/reversed-z-depth-harness.html`
await page.route(harnessUrl, (route) => route.fulfill({
  contentType: 'text/html; charset=utf-8',
  headers: {
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Cross-Origin-Embedder-Policy': 'require-corp',
  },
  body: '<!doctype html><title>Reversed-Z Depth Check</title>',
}))
await page.goto(harnessUrl, { waitUntil: 'domcontentloaded' })
try {
  const gpu = await page.evaluate(async () => {
    const { openGpu, camera, viewProjection, depthFor, DEPTH, DEPTH_CLEAR, NEAR, FAR } = await import('/probe/gpu.ts')
    const { device, faults } = await openGpu()
    device.pushErrorScope('validation')

    const W = 32, H = 32
    const colorTex = device.createTexture({
      size: [W, H],
      format: 'rgba8unorm',
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
    })
    const depthTex = depthFor(device, [W, H])
    const farOwnTex = device.createTexture({
      size: [W, H],
      format: 'depth32float',
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
    })

    const quadCode = /* wgsl */ `
      struct U { vp: mat4x4f, colour: vec4f, zDist: f32, pad0: f32, pad1: f32, pad2: f32 }
      @group(0) @binding(0) var<uniform> u: U;
      @vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
        let p = array<vec2f, 6>(
          vec2f(-1.0, -1.0), vec2f(1.0, -1.0), vec2f(1.0, 1.0),
          vec2f(-1.0, -1.0), vec2f(1.0, 1.0), vec2f(-1.0, 1.0),
        )[i];
        let world = vec4f(p.x * u.zDist * 2.0, p.y * u.zDist * 2.0, -u.zDist, 1.0);
        return u.vp * world;
      }
      @fragment fn fs() -> @location(0) vec4f { return u.colour; }
    `
    const mergeCode = /* wgsl */ `
      @group(0) @binding(0) var faces: texture_depth_2d;
      @vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
        let uv = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
        return vec4f(uv * 2.0 - 1.0, 0.0, 1.0);
      }
      @fragment fn fs(@builtin(position) at: vec4f) -> @builtin(frag_depth) f32 {
        let z = textureLoad(faces, vec2i(at.xy), 0);
        if (z <= 0.0) { discard; }
        return z;
      }
    `
    const quadMod = device.createShaderModule({ code: quadCode })
    const mergeMod = device.createShaderModule({ code: mergeCode })
    const quadPipe = await device.createRenderPipelineAsync({
      layout: 'auto',
      vertex: { module: quadMod, entryPoint: 'vs' },
      fragment: { module: quadMod, entryPoint: 'fs', targets: [{ format: 'rgba8unorm' }] },
      depthStencil: { format: DEPTH, depthWriteEnabled: true, depthCompare: 'greater' },
    })
    const farDepthPipe = await device.createRenderPipelineAsync({
      layout: 'auto',
      vertex: { module: quadMod, entryPoint: 'vs' },
      fragment: { module: quadMod, entryPoint: 'fs', targets: [] },
      depthStencil: { format: 'depth32float', depthWriteEnabled: true, depthCompare: 'greater' },
    })
    const mergePipe = await device.createRenderPipelineAsync({
      layout: 'auto',
      vertex: { module: mergeMod, entryPoint: 'vs' },
      fragment: { module: mergeMod, entryPoint: 'fs', targets: [] },
      depthStencil: { format: DEPTH, depthWriteEnabled: true, depthCompare: 'greater' },
    })

    const cam = camera([0, 0, 0], [0, 0, -100], 70)
    const vp = viewProjection(cam, W / H, NEAR, FAR)

    const makeUniform = (rgba, dist) => {
      const buf = device.createBuffer({ size: 96, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
      const f = new Float32Array(24)
      f.set(vp, 0)
      f.set(rgba, 16)
      f[20] = dist
      device.queue.writeBuffer(buf, 0, f)
      return { buf, bg: device.createBindGroup({ layout: quadPipe.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer: buf } }] }), farBg: device.createBindGroup({ layout: farDepthPipe.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer: buf } }] }) }
    }

    const readPixels = async () => {
      const bpr = 256
      const rb = device.createBuffer({ size: bpr * H, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
      const enc = device.createCommandEncoder()
      enc.copyTextureToBuffer({ texture: colorTex }, { buffer: rb, bytesPerRow: bpr }, [W, H])
      device.queue.submit([enc.finish()])
      await rb.mapAsync(GPUMapMode.READ)
      const bytes = new Uint8Array(rb.getMappedRange().slice(0))
      rb.unmap()
      rb.destroy()
      let red = 0, green = 0, blue = 0
      for (let y = 0; y < H; y++) {
        for (let x = 0; x < W; x++) {
          const i = y * bpr + x * 4
          if (bytes[i] > 200 && bytes[i + 1] < 50 && bytes[i + 2] < 50) red++
          else if (bytes[i + 1] > 200 && bytes[i] < 50 && bytes[i + 2] < 50) green++
          else if (bytes[i + 2] > 200 && bytes[i] < 50 && bytes[i + 1] < 50) blue++
        }
      }
      return { total: W * H, red, green, blue }
    }

    const testPair = async (nearDist, farDist, nearFirst) => {
      const uNear = makeUniform([1, 0, 0, 1], nearDist)
      const uFar = makeUniform([0, 1, 0, 1], farDist)
      const enc = device.createCommandEncoder()
      const pass = enc.beginRenderPass({
        colorAttachments: [{ view: colorTex.createView(), loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 1] }],
        depthStencilAttachment: { view: depthTex.createView(), depthLoadOp: 'clear', depthStoreOp: 'store', depthClearValue: DEPTH_CLEAR },
      })
      pass.setPipeline(quadPipe)
      const order = nearFirst ? [uNear, uFar] : [uFar, uNear]
      for (const u of order) {
        pass.setBindGroup(0, u.bg)
        pass.draw(6)
      }
      pass.end()
      device.queue.submit([enc.finish()])
      const res = await readPixels()
      uNear.buf.destroy(); uFar.buf.destroy()
      return res
    }

    const r500NF = await testPair(5000.0, 5000.2, true)
    const r500FN = await testPair(5000.0, 5000.2, false)
    const r5kNF = await testPair(50000.0, 50001.0, true)
    const r5kFN = await testPair(50000.0, 50001.0, false)

    // Near/Far seam test: marched at 800 m -> far MERGE at 500 m -> overlay 5 cm in front vs 5 cm behind.
    const seamTest = async (overlayDist) => {
      const uMarch = makeUniform([0, 0, 1, 1], 8000.0)
      const uFar = makeUniform([0, 1, 0, 1], 5000.0)
      const uOverlay = makeUniform([1, 0, 0, 1], overlayDist)
      const mergeBg = device.createBindGroup({ layout: mergePipe.getBindGroupLayout(0), entries: [{ binding: 0, resource: farOwnTex.createView() }] })
      const enc = device.createCommandEncoder()
      // 1. Marched background at 800 m
      const p1 = enc.beginRenderPass({
        colorAttachments: [{ view: colorTex.createView(), loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 1] }],
        depthStencilAttachment: { view: depthTex.createView(), depthLoadOp: 'clear', depthStoreOp: 'store', depthClearValue: DEPTH_CLEAR },
      })
      p1.setPipeline(quadPipe); p1.setBindGroup(0, uMarch.bg); p1.draw(6); p1.end()
      // 2. Far building at 500 m into farOwnTex
      const p2 = enc.beginRenderPass({
        colorAttachments: [],
        depthStencilAttachment: { view: farOwnTex.createView(), depthLoadOp: 'clear', depthStoreOp: 'store', depthClearValue: 0 },
      })
      p2.setPipeline(farDepthPipe); p2.setBindGroup(0, uFar.farBg); p2.draw(6); p2.end()
      // 3. Far lossless MERGE into unified to.depth
      const p3 = enc.beginRenderPass({
        colorAttachments: [],
        depthStencilAttachment: { view: depthTex.createView(), depthLoadOp: 'load', depthStoreOp: 'store' },
      })
      p3.setPipeline(mergePipe); p3.setBindGroup(0, mergeBg); p3.draw(3); p3.end()
      // 4. Overlay tested strictly by unified to.depth hardware depthCompare:'greater'
      const p4 = enc.beginRenderPass({
        colorAttachments: [{ view: colorTex.createView(), loadOp: 'load', storeOp: 'store' }],
        depthStencilAttachment: { view: depthTex.createView(), depthLoadOp: 'load', depthStoreOp: 'store' },
      })
      p4.setPipeline(quadPipe); p4.setBindGroup(0, uOverlay.bg); p4.draw(6); p4.end()
      device.queue.submit([enc.finish()])
      const res = await readPixels()
      uMarch.buf.destroy(); uFar.buf.destroy(); uOverlay.buf.destroy()
      return res
    }

    const seamFront = await seamTest(4999.5) // 5 cm in front of 500 m far wall
    const seamBehind = await seamTest(5000.5) // 5 cm behind 500 m far wall
    const valErr = await device.popErrorScope()
    colorTex.destroy(); depthTex.destroy(); farOwnTex.destroy()
    return { r500NF, r500FN, r5kNF, r5kFN, seamFront, seamBehind, valErr: valErr?.message ?? null, faults: faults.length }
  })

  check(!gpu.valErr && gpu.faults === 0, `zero WebGPU validation errors (valErr=${gpu.valErr}, faults=${gpu.faults})`)
  check(gpu.r500NF.red === gpu.r500NF.total && gpu.r500FN.red === gpu.r500FN.total, `500 m 2 cm coplanar quads resolve 100% cleanly in both draw orders (${gpu.r500NF.red}/${gpu.r500NF.total}, ${gpu.r500FN.red}/${gpu.r500FN.total})`)
  check(gpu.r5kNF.red === gpu.r5kNF.total && gpu.r5kFN.red === gpu.r5kFN.total, `5 km 10 cm coplanar quads resolve 100% cleanly in both draw orders (${gpu.r5kNF.red}/${gpu.r5kNF.total}, ${gpu.r5kFN.red}/${gpu.r5kFN.total})`)
  check(gpu.seamFront.red === gpu.seamFront.total, `overlay 5 cm in front of 500 m merged far wall passes 100% (${gpu.seamFront.red}/${gpu.seamFront.total})`)
  check(gpu.seamBehind.red === 0 && gpu.seamBehind.blue === gpu.seamBehind.total, `overlay 5 cm behind 500 m merged far wall is 100% occluded by unified depth (${gpu.seamBehind.red} leaked, ${gpu.seamBehind.blue}/${gpu.seamBehind.total} background)`)
} finally {
  await page.close()
}

await finish('reversed-z-depth')
