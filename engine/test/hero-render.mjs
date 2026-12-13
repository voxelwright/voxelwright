// Offscreen WebGPU proof for HMS1. All samples come from the actual attachments or the depth-matched probe.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { crashedFrontLeft, heroCenterOfMass } from '../sf/hero-check.mjs'
import { unrun as decodeRuns } from '../page/runs.ts'
import { HERO_PART_ID } from '../page/hero-limits.mjs'
import { packHeroMesh } from '../sf/hero-mesh.mjs'
import { start } from './kit.mjs'

const vertices = [], indices = [], tags = [], ranges = []
const range = (layer, sub, build) => {
  const first = indices.length
  const tri = (points, normal, uv = [[0,0],[1,0],[1,1]]) => {
    for (const [i, p] of points.entries()) {
      indices.push(vertices.length / 8)
      vertices.push(...p, ...normal, ...uv[i])
      tags.push(layer,0,sub,0)
    }
  }
  const quad = ([a,b,c,d], n) => {
    tri([a,b,c],n)
    tri([a,c,d],n,[[0,0],[1,1],[0,1]])
  }
  build(tri,quad)
  ranges.push(first,indices.length-first,layer,sub)
}
const F = [0,0,-1]
range(0,0,(tri,quad) => {
  // Face split into a fan, making vertex motion visible within a stationary rigid matrix.
  const a = [3,3,3], b = [3,15,3], c = [25,15,3], d = [25,3,3], m = [12,8,3]
  for (const [p,q] of [[a,b],[b,c],[c,d],[d,a]]) tri([p,q,m],F)
  quad([[21.5,3.5,1],[21.5,5.1,1],[23.8,5.1,1],[23.8,3.5,1]],F)
  quad([[25,3,12],[25,15,12],[3,15,12],[3,3,12]],[0,0,1])
  quad([[3,3,12],[3,15,12],[3,15,3],[3,3,3]],[-1,0,0])
  quad([[25,3,3],[25,15,3],[25,15,12],[25,3,12]],[1,0,0])
  quad([[3,3,3],[25,3,3],[25,3,12],[3,3,12]],[0,-1,0])
  quad([[25,15,3],[3,15,3],[3,15,12],[25,15,12]],[0,1,0])
})
range(1,0,(_tri,quad) => quad([[17,9,2.875],[17,14,2.875],[24,14,2.875],[24,9,2.875]],F))
// Reproduce the driver pane's part tag after attachDriverGlass.
for (let i = tags.length - 6*4 + 3; i < tags.length; i += 4) tags[i] = 5
for (const [layer,sub,x,y] of [[2,8,4,12],[3,0,6,12],[4,1,8,12],[5,0,10,12],[6,6,13,12]]) {
  range(layer,sub,(_tri,quad) => quad([[x,y,2.875],[x,y+2,2.875],[x+1.75,y+2,2.875],[x+1.75,y,2.875]],F))
  // A tagged metal tip beside ordinary trim, sharing the same surface state.
  if (layer === 3) for (let i = tags.length-6*4+3; i < tags.length; i+=4) tags[i] = HERO_PART_ID.BOLT_EXHAUST
}
range(2,9,(_tri,quad) => quad([[4,5,2.875],[4,7,2.875],[5.75,7,2.875],[5.75,5,2.875]],F))
range(5,8,(_tri,quad) => quad([[7,5,2.875],[7,7,2.875],[8.75,7,2.875],[8.75,5,2.875]],F))
range(6,5,(_tri,quad) => quad([[10,4,2.875],[10,6,2.875],[12,6,2.875],[12,4,2.875]],F))
const rearLampLefts = [4,16]
for (const [i,x] of rearLampLefts.entries()) {
  const y = 9, z = 12.125
  range(4,3+i,(_tri,quad) => quad([[x,y,z],[x+8.8,y,z],[x+8.8,y+4,z],[x,y+4,z]],[0,0,1]))
}
const atlas = new Uint8Array(128*128*4)
for (let i = 0; i < atlas.length; i += 4) atlas.set([128,128,128,217],i)
const hms = packHeroMesh({
  vertices: Float32Array.from(vertices), tags: Uint8Array.from(tags),
  ranges: Uint32Array.from(ranges), indices: Uint16Array.from(indices), atlas,
})
// Two-part fixture exercising partId 0..=31 (parts 3 and 31) and per-instance partMask culling.
const partMesh = (() => {
  const v = [], t = [], idx = []
  const quad = (x0, x1, part) => {
    const base = v.length / 8
    for (const [p, uv] of [[[x0,4,3],[0,0]], [[x0,14,3],[0,1]], [[x1,14,3],[1,1]], [[x1,4,3],[1,0]]]) {
      v.push(...p, 0, 0, -1, ...uv)
      t.push(0, 0, 0, part)
    }
    idx.push(base, base + 1, base + 2, base, base + 2, base + 3)
  }
  quad(4, 13, 3)
  quad(15, 24, 31)
  return packHeroMesh({
    vertices: Float32Array.from(v), tags: Uint8Array.from(t),
    ranges: Uint32Array.of(0, idx.length, 0, 0), indices: Uint16Array.from(idx), atlas,
  })
})()
// Seven quads floating 4.5 cells beyond the exterior voxel shell (z = 16.5), so no backing offset finds
// support. Tags are [layer, flags, subrole, part]: covered() must keep the recessed, interior and modular
// ones (engine bay, cockpit, modular ids >= 16, grille backing, wheel liner) and cull the plain door.
const coverQuads = [
  { name: 'ENGINE_BAY', tag: [0, 0, 0, 9], keep: true }, { name: 'COCKPIT', tag: [0, 0, 0, 10], keep: true },
  { name: 'BOLT_MIRROR_L', tag: [0, 0, 0, 16], keep: true }, { name: 'modular 31', tag: [0, 0, 0, 31], keep: true },
  { name: 'liner flags&4', tag: [0, 4, 0, 5], keep: true }, { name: 'exterior door', tag: [0, 0, 0, 5], keep: false },
  { name: 'GRILLE_INTAKE', tag: [2, 0, 9, 0], keep: true },
]
const coverMesh = (() => {
  const v = [], t = [], idx = [], ranges = []
  for (const [i, { tag }] of coverQuads.entries()) {
    const x0 = 1 + 3.5 * i, x1 = x0 + 3, base = v.length / 8
    for (const [p, uv] of [[[x0,4,16.5],[0,0]], [[x0,14,16.5],[0,1]], [[x1,14,16.5],[1,1]], [[x1,4,16.5],[1,0]]]) {
      v.push(...p, 0, 0, -1, ...uv)
      t.push(...tag)
    }
    const first = idx.length
    idx.push(base, base + 1, base + 2, base, base + 2, base + 3)
    const last = ranges.slice(-4)
    if (last.length && last[2] === tag[0] && last[3] === tag[2]) ranges[ranges.length - 3] += 6
    else ranges.push(first, 6, tag[0], tag[2])
  }
  return packHeroMesh({
    vertices: Float32Array.from(v), tags: Uint8Array.from(t),
    ranges: Uint32Array.from(ranges), indices: Uint16Array.from(idx), atlas,
  })
})()
const coverCentres = coverQuads.map((_, i) => [1 + 3.5 * i + 1.5, 9])
// An independent sub-mesh HMS1 buffer (#584): one TRIM_MATTE quad (flags 4, part 16) beside the fixture body,
// mounted on a piece through heroSubMeshInstances.
const subMesh = (() => {
  const v = [], t = []
  for (const [p, uv] of [[[26,4,2],[0,0]], [[26,8,2],[0,1]], [[29,8,2],[1,1]], [[29,4,2],[1,0]]]) {
    v.push(...p, 0, 0, -1, ...uv)
    t.push(2, 4, 0, 16)
  }
  return packHeroMesh({ vertices: Float32Array.from(v), tags: Uint8Array.from(t),
    ranges: Uint32Array.of(0, 6, 2, 0), indices: Uint16Array.of(0, 1, 2, 0, 2, 3), atlas })
})()
// A true-colour albedo-atlas sub-mesh (#584) with a 256 x 256 atlas: one COCKPIT quad whose every vertex carries
// HERO_FLAG_ALBEDO_ATLAS, its corners on the shared corner of a 2x2 block at texels (200..201, 10..11), a spot a
// 128 x 128 atlas does not have.
const ALBEDO_SRGB = [230, 150, 60]
const albedoMesh = (() => {
  const side = 256, big = new Uint8Array(side * side * 4)
  for (let i = 0; i < big.length; i += 4) big.set([40, 40, 40, 128], i)
  for (const [x, y] of [[200, 10], [201, 10], [200, 11], [201, 11]]) big.set([...ALBEDO_SRGB, 128], (y * side + x) * 4)
  const v = [], t = []
  for (const p of [[26,10,2], [26,14,2], [29,14,2], [29,10,2]]) {
    v.push(...p, 0, 0, -1, 201 / side, 11 / side)
    t.push(2, 5, 0, 10)
  }
  return packHeroMesh({ vertices: Float32Array.from(v), tags: Uint8Array.from(t),
    ranges: Uint32Array.of(0, 6, 2, 0), indices: Uint16Array.of(0, 1, 2, 0, 2, 3), atlas: big })
})()
// A coarse far exterior (`heroLod1`, #584): one BODY_PAINT part-0 quad over the left of the fixture's front face
// only, so a sample right of it tells which skin drew.
const lod1Mesh = (() => {
  const v = [], t = []
  for (const [p, uv] of [[[3,3,3],[0,0]], [[3,15,3],[0,1]], [[14,15,3],[1,1]], [[14,3,3],[1,0]]]) {
    v.push(...p, 0, 0, -1, ...uv)
    t.push(0, 0, 0, 0)
  }
  return packHeroMesh({ vertices: Float32Array.from(v), tags: Uint8Array.from(t),
    ranges: Uint32Array.of(0, 6, 0, 0), indices: Uint16Array.of(0, 1, 2, 0, 2, 3), atlas })
})()
const badPartMesh = Uint8Array.from(partMesh)
badPartMesh[32 + 16 + 19] = 32
// #1137 regression fixture: a Marconi-Polygon-style high shallow-raked windscreen (y 48.5..70.1 of 76 = 0.64..0.92,
// forwardN = 0.33 > old 0.30 cliff) so the GPU shader must keep the upper interior clear above 0.874*H while applying
// ceramic frit only along the car's own measured header/cowl/pillar perimeter.
const polygonWsMesh = (() => {
  const v = [], t = [], idx = []
  const y0 = 48.5, y1 = 70.1, xFoot = 196.5, xHead = 130.5, hwFoot = 33.8, hwHead = 29.7
  const nx = 0.33, ny = Math.sqrt(1 - nx * nx)
  const [nySteps, nzSteps] = [10, 12]
  for (let iy = 0; iy < nySteps; iy++) {
    for (let iz = 0; iz < nzSteps; iz++) {
      const base = v.length / 8
      const pt = (u, w) => [xFoot + (xHead - xFoot) * w, y0 + (y1 - y0) * w, 48 + (u * 2 - 1) * (hwFoot + (hwHead - hwFoot) * w)]
      const corners = [pt(iz / nzSteps, iy / nySteps), pt((iz + 1) / nzSteps, iy / nySteps),
        pt((iz + 1) / nzSteps, (iy + 1) / nySteps), pt(iz / nzSteps, (iy + 1) / nySteps)]
      for (let i = 0; i < 4; i++) {
        v.push(...corners[i], nx, ny, 0, (i === 1 || i === 2) ? 0.8 : 0.2, i >= 2 ? 0.8 : 0.2)
        t.push(1, 0, 0, 11)
      }
      idx.push(base, base + 2, base + 1, base, base + 3, base + 2)
    }
  }
  // Side glass pane (+Z side, normal mostly +Z) that must stay clear with zero windscreen frit on the GPU.
  const sBase = v.length / 8
  for (const [i, p] of [[135, 50, 84], [185, 50, 84], [185, 66, 80], [135, 66, 80]].entries()) {
    v.push(...p, 0.02, 0.24, 0.97, (i === 1 || i === 2) ? 0.8 : 0.2, i >= 2 ? 0.8 : 0.2)
    t.push(1, 0, 0, 11)
  }
  idx.push(sBase, sBase + 1, sBase + 2, sBase, sBase + 2, sBase + 3)
  return packHeroMesh({
    vertices: Float32Array.from(v), tags: Uint8Array.from(t),
    ranges: Uint32Array.of(0, idx.length, 1, 0), indices: Uint16Array.from(idx), atlas,
  })
})()
// #1146 regression fixture: subdivided coarse-core (192x64x80 fine / 48x16x20 coarse 10 cm) painted body shell
// used to verify sphere-carved and capsule-carved torn-metal rims, 3D collar thickness, and chassis backing on WebGPU.
const carveCarMesh = (() => {
  const v = [], t = [], idx = []
  const addGrid = (pFn, nFn, nu, nv) => {
    const base = v.length / 8
    for (let j = 0; j <= nv; j++) {
      for (let i = 0; i <= nu; i++) {
        const u = i / nu, w = j / nv
        const p = pFn(u, w), n = nFn(u, w), nl = Math.hypot(...n) || 1
        v.push(p[0], p[1], p[2], n[0] / nl, n[1] / nl, n[2] / nl, u, w)
        t.push(0, 0, 0, 0)
      }
    }
    for (let j = 0; j < nv; j++) {
      for (let i = 0; i < nu; i++) {
        const a = base + j * (nu + 1) + i
        const b = a + 1, c = a + (nu + 1) + 1, d = a + (nu + 1)
        idx.push(a, d, c, a, c, b)
      }
    }
  }
  addGrid((u, w) => [12 + u * 168, 8 + w * 48, 8], () => [0, 0, -1], 24, 8)
  addGrid((u, w) => [180 - u * 168, 8 + w * 48, 72], () => [0, 0, 1], 4, 2)
  addGrid((u, w) => [12 + u * 168, 56, 8 + w * 64], () => [0, 1, 0], 8, 4)
  addGrid((u, w) => [12 + u * 168, 8, 72 - w * 64], () => [0, -1, 0], 4, 2)
  addGrid((u, w) => [180, 8 + w * 48, 8 + u * 64], () => [1, 0, 0], 4, 4)
  addGrid((u, w) => [12, 8 + w * 48, 72 - u * 64], () => [-1, 0, 0], 4, 4)
  return packHeroMesh({
    vertices: Float32Array.from(v), tags: Uint8Array.from(t),
    ranges: Uint32Array.of(0, idx.length, 0, 0), indices: Uint16Array.from(idx), atlas,
  })
})()
const descriptor = (bytes, url) => ({ version: 1, sha256: createHash('sha256').update(bytes).digest('hex'), byteLength: bytes.length, url })
const realPath = process.argv.find(arg => arg.startsWith('--asset='))?.slice('--asset='.length)
const realRecord = realPath ? JSON.parse(await readFile(realPath,'utf8')) : null
const realBytes = realRecord ? await readFile(resolve(dirname(realPath),realRecord.heroMesh.url)) : null

const crashed = realRecord && crashedFrontLeft({
  size: realRecord.size, outside: realRecord.looks[0], seats: realRecord.seats, eye: realRecord.eye,
  centerOfMass: heroCenterOfMass({ size: realRecord.size, kinds: decodeRuns(realRecord.body.runs,
    realRecord.size.reduce((n,v)=>n*v,1),realRecord.body.palette) }),
})
const realDent = crashed && { ...crashed, impacts: [...crashed.impacts], fineSize: [...crashed.fineSize], cabin: [...crashed.cabin], glassCrack: [...crashed.glassCrack], cornerDamage: [...crashed.cornerDamage] }

const { url, page: openPage, check, finish } = await start()
try {
  const page = await openPage({ size: [128,96], dpr: 1 })
  await page.route('**/hero-render-offscreen',route => route.fulfill({ contentType: 'text/html', body: '<!doctype html>' }))
  await page.route('**/missing-hero-test.hms',route => route.fulfill({ status: 404 }))
  await page.route('**/hero-fixture.hms',route => route.fulfill({ body: Buffer.from(hms) }))
  await page.route('**/hero-parts.hms',route => route.fulfill({ body: Buffer.from(partMesh) }))
  await page.route('**/hero-cover.hms',route => route.fulfill({ body: Buffer.from(coverMesh) }))
  await page.route('**/hero-bad-part.hms',route => route.fulfill({ body: Buffer.from(badPartMesh) }))
  await page.route('**/hero-sub.hms',route => route.fulfill({ body: Buffer.from(subMesh) }))
  await page.route('**/hero-albedo.hms',route => route.fulfill({ body: Buffer.from(albedoMesh) }))
  await page.route('**/hero-lod1.hms',route => route.fulfill({ body: Buffer.from(lod1Mesh) }))
  await page.route('**/hero-polygon-ws.hms',route => route.fulfill({ body: Buffer.from(polygonWsMesh) }))
  await page.route('**/hero-carve-car.hms',route => route.fulfill({ body: Buffer.from(carveCarMesh) }))
  if (realBytes) await page.route('**/hero-baked.hms',route => route.fulfill({ body: realBytes }))
  await page.goto(`${url}/hero-render-offscreen`)
  const results = await page.evaluate(async ({ desc, partsDesc, coverDesc, coverQuads, coverCentres, badPartDesc, subDesc, albedoDesc, lod1Desc, polygonWsDesc, carveCarDesc, albedoSrgb, real, realDent, rearLampLefts }) => {
    const { createHeroRenderer, heroCacheStats, heroSurfaceOccupancy, HERO_BACKING_OFFSETS, HERO_COWL_BACKING, HERO_SHADER, OEM_MATERIALS, OEM_MATERIALS_PACKED, OEM_LAYER_MATERIAL_ID } = await import('/page/hero-mesh.ts')
    const { createEnvProbe, cubeFaceDirCpu, ENV_PROBE_CUBEMAP_BYTES, ENV_PROBE_VRAM_BYTES } = await import('/page/env-probe.ts')
    const { GLOBALS_BYTES } = await import('/page/march.ts')
    const { LIGHTS_BYTES } = await import('/page/lights.ts')
    const { clipHeroPlane, heroFaceCovered, heroInstance, heroSubMeshInstances, releaseWornHero, HERO_LOD1_DIST } = await import('/page/hero-vehicle.ts')
    const { CUT_PLANE } = await import('/page/skin-clip.ts')
    const { createWorkbenchKnobs } = await import('/page/workbench-knobs.ts')
    const { createShaderProbeGpu } = await import('/page/shader-probe.ts')
    const { VehicleDeformation, crashGridShown, crashPointCpu } = await import('/page/crash-field.ts')
    const { loadFineCore } = await import('/page/fine-core.ts')
    await loadFineCore()
    const realDentState = realDent && {
      ...realDent,
      impacts: Float32Array.from(realDent.impacts),
      fineSize: Float64Array.from(realDent.fineSize),
      cabin: Float64Array.from(realDent.cabin),
      glassCrack: Float64Array.from(realDent.glassCrack),
      cornerDamage: Float32Array.from(realDent.cornerDamage),
    }
    const { crumbs, panelCrumbColour } = await import('/page/crumbs.ts')
    const { unrun } = await import('/page/runs.ts')
    const adapter = await navigator.gpu?.requestAdapter()
    if (!adapter) throw new Error('No WebGPU adapter for the offscreen test')
    const device = await adapter.requestDevice()
    const errors = []
    device.addEventListener('uncapturederror',e => errors.push(e.error.message))
    device.pushErrorScope('validation')
    let fetches = 0
    const gpu = await createHeroRenderer(device,(url,init)=>{
      fetches++
      return fetch(url,init)
    })
    const report = []
    const expect = (name, passed, evidence) => report.push({ name, passed: !!passed, evidence })
    const near = (a,b,error = .002) => Math.abs(a-b) <= error
    const vector = (a,b,error) => b.every((v,i) => near(a[i],v,error))
    const size = [30,18,17]
    const flatten = (p,dim) => (p[1]*dim[2]+p[2])*dim[0]+p[0]
    const kinds = new Uint16Array(size[0]*size[1]*size[2])
    for (let y=3;y<15;y++) for (let z=3;z<12;z++) for (let x=3;x<25;x++) kinds[flatten([x,y,z],size)] = 128+12
    const baseline = { size, kinds }
    const input = { descriptor: desc, baseline }
    const skin = await gpu.loadSkin(1,1,input)
    const query = createShaderProbeGpu(device)
    const knobs = createWorkbenchKnobs(device)
    const { TUBE_LIGHTS_BYTES } = await import('/page/tube-lights.ts')
    const tubeLights = device.createBuffer({ size: TUBE_LIGHTS_BYTES, usage: GPUBufferUsage.UNIFORM })
    const identity = [1,0,0,0,0,1,0,0,0,0,1,0,0,0,0,1]
    const vp = [2/30,0,0,0,0,2/18,0,0,0,0,-1/20,0,-1,-1,1,1]
    const sideVP = [0,0,-1/35,0,0,2/18,0,0,2/17,0,0,0,-1,-1,1,1]
    const backVP = [-2/30,0,0,0,0,2/18,0,0,0,0,1/20,0,1,-1,0,1]
    const baseView = { vp, eye: [15,9,-30], sun: [0,0,-1,0], sunColour: [1,1,1,1],
      ambient: [.42,.42,.42,1], tubeAnchor: [0,0,0], mirrored: true, tubeLights, knobs: knobs.buffer }
    const pose = (owner,more = {}) => ({ skin: owner, worldMat: identity, ...more })
    const px = (x,y,w,h,span = 30) => [Math.floor(x*w/span), Math.floor((1-y/18)*h)]
    const readSamples = (encoder,texture,coords,channels) => {
      const staging = device.createBuffer({ size: 256*coords.length, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
      for (const [i, at] of coords.entries()) {
        encoder.copyTextureToBuffer({ texture, origin: at },{ buffer: staging, offset: 256*i, bytesPerRow: 256 },[1,1])
      }
      return async () => {
        await staging.mapAsync(GPUMapMode.READ)
        const view = new DataView(staging.getMappedRange())
        const samples = coords.map((_,i) => Array.from({ length: channels },(_,c) => view.getFloat16(256*i+c*2,true)))
        staging.destroy()
        return samples
      }
    }
    const bg = [.13,.37,.69,1], auxBg = [.31,.42,.52,.22]
    async function draw(instances, points, options = {}) {
      const [w,h] = options.size ?? [128,96]
      const size = [w,h]
      const view = { ...baseView, ...options.view }
      const make = (label,format,usage) => device.createTexture({ label, size, format, usage })
      const attachment = GPUTextureUsage.RENDER_ATTACHMENT, copied = GPUTextureUsage.COPY_SRC
      const colour = make('scene','rgba16float',attachment|copied)
      const opaque = make('behind-pane','rgba16float',GPUTextureUsage.COPY_DST|GPUTextureUsage.TEXTURE_BINDING|copied)
      const aux = make('surface-aux','rgba16float',attachment|copied)
      const scratch = make('probe-target','rgba16float',attachment)
      const velocity = make('velocity','rg16float',attachment|copied)
      const depth = make('depth','depth32float',attachment|GPUTextureUsage.TEXTURE_BINDING)
      const depthView = depth.createView()
      const coords = points.map(([x,y]) => px(x,y,w,h,options.span))
      const frame = gpu.prepare(view,{ width:w,height:h,format:'rgba16float' },
        { ndcJitter: options.jitter ?? [0,0], prevVP: view.vp, writeVelocity: !options.colourOnly,
          main: options.main ?? true, cameraCut: options.cameraCut },instances,options.debug ?? 'material')
      const encoder = device.createCommandEncoder()
      const colorAttachment = (tex,op,value=[0,0,0,0]) => ({ view:tex.createView(), loadOp:op,storeOp:'store',clearValue:value })
      const scenePass = (op,clear) => encoder.beginRenderPass({
        colorAttachments: [colorAttachment(colour,op,bg),...(options.colourOnly ? [] : [colorAttachment(velocity,op)])],
        depthStencilAttachment: { view:depthView,depthClearValue:0,depthLoadOp:clear?'clear':'load',depthStoreOp:'store' },
      })
      let pass = scenePass('clear',true)
      frame.recordOpaque(pass); pass.end()
      // The test's own capture of the picture before the glass blends over it (#1155: the renderer takes no copy).
      encoder.copyTextureToTexture({ texture: colour },{ texture: opaque },size)
      pass = scenePass('load',false)
      frame.recordGlass(pass); pass.end()
      let auxPass = encoder.beginRenderPass({ colorAttachments:[colorAttachment(aux,'clear',auxBg)] })
      auxPass.end()
      auxPass = encoder.beginRenderPass({
        colorAttachments:[colorAttachment(aux,'load')],depthStencilAttachment:{ view:depthView,depthReadOnly:true },
      })
      frame.recordAux(auxPass); auxPass.end()
      const scissor = query.prepare(coords,size)
      pass = encoder.beginRenderPass({ colorAttachments:[colorAttachment(scratch,'clear')] })
      frame.recordProbe(pass,query,depthView,scissor); pass.end()
      query.copyForReadback(encoder)
      const readers = [readSamples(encoder,colour,coords,4),readSamples(encoder,aux,coords,4),
        readSamples(encoder,velocity,coords,2),readSamples(encoder,opaque,coords,4)]
      let full
      let bytesPerRow
      if (options.silhouette) {
        bytesPerRow = Math.ceil(w*8/256)*256
        full = device.createBuffer({ size:bytesPerRow*h,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ })
        encoder.copyTextureToBuffer({ texture:colour },{ buffer:full,bytesPerRow },size)
      }
      device.queue.submit([encoder.finish()])
      frame.submitted()
      const [col,surf,vel,behind,probe] = await Promise.all([...readers.map(fn=>fn()),query.readback(coords.length,[])])
      for (const texture of [colour,opaque,aux,scratch,velocity,depth]) texture.destroy()
      let silhouette
      if (full) {
        await full.mapAsync(GPUMapMode.READ)
        const words = new DataView(full.getMappedRange())
        silhouette = new Uint8Array(w*h)
        for (let y=0;y<h;y++) for (let x=0;x<w;x++) silhouette[y*w+x] =
          Number(!near(words.getFloat16(y*bytesPerRow+x*8,true),bg[0]))
        full.destroy()
      }
      return { col,surf,vel,behind,probe,coords,silhouette }
    }
    const exhaust = heat => draw([pose(skin,{surface:{heat,speedKmh:0,grime:0}})],[[6.8,13],[4.8,13]],{main:false})
    const coldTips = await exhaust(0), hotTips = await exhaust(1)
    expect('thermal load blues the exhaust without tinting adjacent trim',
      hotTips.col[0][2] > hotTips.col[0][0]*2 && hotTips.col[0][0] < coldTips.col[0][0]*.5 &&
        vector(hotTips.col[1],coldTips.col[1]), [coldTips.col,hotTips.col])
    // Verify the upgraded 10-entry EPFL RGL dual-lobe GGX catalog (tools/hms1/results/oem.wgsl) and layer mapping.
    expect('exact ten-entry EPFL RGL OEM material catalog and independent HMS1 mapping',
      OEM_MATERIALS.length === 11 &&
      OEM_MATERIALS_PACKED.length === 11 &&
      OEM_MATERIALS[10].metallic === 0 && OEM_MATERIALS[10].coatWeight === 0 && OEM_MATERIALS[10].roughness > 0.7 &&
      near(OEM_MATERIALS[0].gratingPeriodNm, 642.92896, 1e-3) && OEM_MATERIALS[0].iridescence === 1 &&
      near(OEM_MATERIALS[1].gratingPeriodNm, 631.6051, 1e-3) && OEM_MATERIALS[1].iridescence === 1 &&
      OEM_MATERIALS[2].coatTint[1] > OEM_MATERIALS[2].coatTint[0] && OEM_MATERIALS[2].coatTint[1] > OEM_MATERIALS[2].coatTint[2] &&
      OEM_MATERIALS[3].anisotropy > 0.9 &&
      near(OEM_MATERIALS[4].roughness, 0.16204336, 1e-4) &&
      near(OEM_MATERIALS[5].roughness, 0.16, 1e-4) && OEM_MATERIALS[5].metallic === 1 &&
      JSON.stringify(OEM_LAYER_MATERIAL_ID) === JSON.stringify({
        BODY_PAINT: 4, GLASS: 9, TRIM_MATTE: 7, CHROME_METAL: 5, LAMP: 7, CABIN_SHELL: 8, BADGE_PLATE: 3,
      }), { OEM_LAYER_MATERIAL_ID, m0: OEM_MATERIALS[0], m2: OEM_MATERIALS[2], m4: OEM_MATERIALS[4], m5: OEM_MATERIALS[5] })
    const oemInterfCpu = (opd, ior, f0) => {
      const w = 0.00628318531 * opd
      const s = [1.6810, 1.7953, 2.2084, 2.2399].map((c, k) => Math.cos(w * c) * Math.exp(-w * w * [0.0043278, 0.0093046, 0.0066121, 0.0045282][k]))
      const xyz = [s[0] * 0.8463 + s[3] * 0.1537, s[1], s[2]]
      const fringe = [
        (xyz[0] * 3.24045 - xyz[1] * 1.53714 - xyz[2] * 0.49853) / 1.20478,
        (-xyz[0] * 0.96927 + xyz[1] * 1.87601 + xyz[2] * 0.04156) / 0.94830,
        (xyz[0] * 0.05564 - xyz[1] * 0.20403 + xyz[2] * 1.05723) / 0.90884,
      ]
      const r = (ior - 1) / (ior + 1)
      return f0.map((v, c) => {
        const n = (1 + Math.sqrt(v)) / (1 - Math.sqrt(Math.min(v, 0.9999)))
        const amp = (1 - r * r) * (n - ior) / (n + ior)
        return Math.max(0, Math.min(1, r * r + amp * amp + 2 * r * amp * fringe[c]))
      })
    }
    for (const id of [0, 1, 2, 4]) {
      const view = { eye:[140,7,0] }
      const { col, probe:[sample], coords } = await draw([pose(skin,{paintMaterialId:id,paintTint:id===2?[1,1,1,1]:undefined})],[[12,7]],
        { main:false, view })
      const m = OEM_MATERIALS[id]
      const [x,y] = coords[0]
      const nv = 3/Math.hypot(view.eye[0]-(x+.5)*30/128,view.eye[1]-(1-(y+.5)/96)*18,3)
      const flop = m.flopPower > 0 ? (1-nv)**m.flopPower : 0
      const schlick = f0 => f0+(1-f0)*(1-nv)**5
      const baseCol = m.baseColor.map((c,i) => c + (m.flopColor[i]-c)*flop)
      const f0 = baseCol.map(c => 0.04*(1-m.metallic) + c*m.metallic)
      let baseF = f0.map(schlick)
      if (m.iridescence > 0) {
        const opd = m.gratingPeriodNm > 0
          ? 2 * m.gratingPeriodNm * nv * Math.sqrt(Math.max(0, 1 - nv * nv))
          : 2 * m.iridescenceThicknessNm * Math.sqrt(m.iridescenceIor * m.iridescenceIor - 1 + nv * nv)
        const iridF = oemInterfCpu(opd, m.iridescenceIor, f0).map(schlick)
        baseF = baseF.map((v,i) => v*(1-m.iridescence) + iridF[i]*m.iridescence)
      }
      const exitT = 1 - schlick(0.04) * m.coatWeight
      let coatTrans = [exitT * exitT, exitT * exitT, exitT * exitT]
      if (m.coatWeight > 0 && m.coatTint.some(v => v !== 1)) {
        const pathSpec = 3 / Math.sqrt(1.25 + nv * nv)
        coatTrans = coatTrans.map((v,i) => v * Math.max(m.coatTint[i], 0.001) ** (pathSpec * m.coatWeight))
      }
      const env = baseF.map((f,i) => 0.42 * f * coatTrans[i])
      expect('GPU selects RGL OEM catalog '+id+' with dual-lobe BRDF, iridescence & Beer coatTint',
        vector(col[0],[...m.baseColor,1]) &&
        near(sample.roughness,m.roughness) && near(sample.clearcoat.factor,m.coatWeight) &&
        vector(sample.env,env,0.004), {col,sample,env})
    }
    const tinted = await draw([pose(skin,{paintMaterialId:4,paintTint:[.80,.81,.82,1]})],
      [[12,7],[6.5,13]],{ main:false })
    expect('custom Alpine White keeps the RGL Solid Gloss BRDF and does not change Chrome',
      vector(tinted.col[0],[.80,.81,.82,1]) && near(tinted.probe[0].roughness,OEM_MATERIALS[4].roughness) &&
      vector(tinted.col[1],[...OEM_MATERIALS[5].baseColor,1]) && near(tinted.probe[1].roughness,OEM_MATERIALS[5].roughness),tinted.probe)

    // Verify 64x64x6 HDR cubemap face orientations (+X,-X,+Y,-Y,+Z,-Z), mip prefilter, and hero-mesh envProbeTex sampling.
    const envProbe = await createEnvProbe(device)
    const faceColors = [
      [1.0, 0.1, 0.1, 1.0], // +X red
      [0.1, 1.0, 0.1, 1.0], // -X green
      [0.1, 0.2, 1.0, 1.0], // +Y blue
      [0.9, 0.8, 0.1, 1.0], // -Y yellow
      [0.1, 0.9, 0.9, 1.0], // +Z cyan
      [0.9, 0.1, 0.9, 1.0], // -Z magenta
    ]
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
    for (let face = 0; face < 6; face++) {
      const [r, g, b, a] = faceColors[face]
      const texels = new Uint16Array(64 * 64 * 4)
      const hr = f32ToF16(r), hg = f32ToF16(g), hb = f32ToF16(b), ha = f32ToF16(a)
      for (let i = 0; i < 64 * 64; i++) {
        texels[i*4] = hr; texels[i*4+1] = hg; texels[i*4+2] = hb; texels[i*4+3] = ha
      }
      device.queue.writeTexture(
        { texture: envProbe.cubeTexture, mipLevel: 0, origin: [0, 0, face] },
        texels,
        { bytesPerRow: 64 * 8, rowsPerImage: 64 },
        [64, 64, 1],
      )
    }
    const pfEnc = device.createCommandEncoder()
    envProbe.prefilterMips(pfEnc)
    device.queue.submit([pfEnc.finish()])
    await device.queue.onSubmittedWorkDone()
    // Sample envProbeTex on a Chrome surface (layer 3 -> material 5, normal [0,0,-1], reflectionDir [0,0,-1] -> -Z magenta face!).
    const dummyG = device.createBuffer({ size: GLOBALS_BYTES, usage: GPUBufferUsage.UNIFORM })
    const dummyL = device.createBuffer({ size: LIGHTS_BYTES, usage: GPUBufferUsage.UNIFORM })
    const dummyS = device.createTexture({ size: [1,1], format: 'r32float', usage: GPUTextureUsage.TEXTURE_BINDING })
    const probeLighting = { globals: dummyG, sunMap: dummyS.createView({ dimension: '2d-array' }), localLights: dummyL }
    const noProbe = await draw([pose(skin)], [[6.5, 13]], { main: false, debug: 'beauty', view: { lighting: probeLighting } })
    const withProbe = await draw([pose(skin)], [[6.5, 13]], {
      main: false, debug: 'beauty',
      view: {
        lighting: probeLighting,
        envProbe: { texture: envProbe.cubeView, sampler: envProbe.sampler, weight: 1, maxMip: 4, exposureScale: 1, softboxGain: 0 },
      },
    })
    // Verify cubeFaceDirCpu maps all 6 cardinal centers cleanly and -Z face (magenta: high R & B, low G) reflects strongly on Chrome!
    const dirsOk = [
      [1,0,0], [-1,0,0], [0,1,0], [0,-1,0], [0,0,1], [0,0,-1],
    ].every((exp, face) => vector(cubeFaceDirCpu(face, 0.5, 0.5), exp, 1e-5))
    expect('envProbeTex cubemap orientation, mip prefilter & colored hero-mesh reflection',
      dirsOk && ENV_PROBE_CUBEMAP_BYTES === 261888 && ENV_PROBE_VRAM_BYTES === 261888 &&
      withProbe.probe[0].env[0] > noProbe.probe[0].env[0] + 0.12 &&
      withProbe.probe[0].env[2] > noProbe.probe[0].env[2] + 0.12 &&
      withProbe.probe[0].env[0] > withProbe.probe[0].env[1] * 2.5 &&
      withProbe.probe[0].env[2] > withProbe.probe[0].env[1] * 2.5,
      { dirsOk, noProbe: noProbe.probe[0].env, withProbe: withProbe.probe[0].env })
    dummyG.destroy(); dummyL.destroy(); dummyS.destroy(); envProbe.destroy()
    const guides = [[.32,.592],[.32,.365],[.74,.87],[.74,.17],[.90,.50]]
    const dark = [[.35,.482],[.68,.52],[.82,.52],[.555,.655]]
    const guidePoints = rearLampLefts.flatMap((x,i) => [...guides,...dark].map(([outward,y]) =>
      [30-(x+8.8*(i===0 ? outward : 1-outward)),9+4*y]))
    const rearView = { size:[480,288], main:false, debug:'beauty',
      view:{ vp:backVP, eye:[15,11,30], sun:[0,0,1,0] } }
    const unlitRear = await draw([pose(skin)],guidePoints,rearView)
    const runningRear = await draw([pose(skin,{lampMask:[0,0,.23,.23]})],guidePoints,rearView)
    const rearMaterial = await draw([pose(skin)],guidePoints,{...rearView,debug:'material'})
    const rearSamples = runningRear.col.map((col,i)=>({
      lit:col, emission:col[0]-unlitRear.col[i][0], albedo:rearMaterial.col[i],
    }))
    expect('both rear lamps light the twin blades and outer return around the dark reverse bar and island',
      runningRear.probe.every(p=>p.hero?.layer===4) && rearLampLefts.every((_,i)=>{
        const base = i*(guides.length+dark.length)
        const samples = rearSamples.slice(base,base+guides.length)
        const [innerBar,outerBar,island,shutline] = rearSamples.slice(base+guides.length,base+guides.length+dark.length)
        const dimmestGuide = Math.min(...samples.map(s=>s.lit[0]))
        return samples.every(s=>s.emission>.45 && s.lit[0]>4*s.lit[1]) &&
          [innerBar,outerBar,island,shutline].every(s=>s.emission<.06 && s.lit[0]<.4*dimmestGuide) &&
          [innerBar,outerBar].every(s=>vector(s.albedo,[.20,.22,.24,1])) &&
          [island,shutline].every(s=>vector(s.albedo,[.010,.012,.016,1]))
      }),rearSamples)
    const detail = device.createTexture({ size:[1,1], format:'rgba8unorm',
      usage:GPUTextureUsage.TEXTURE_BINDING|GPUTextureUsage.COPY_DST })
    const detailAtlas = detail.createView()
    const detailPoints = [[12,7],[8.75,13],[14,13],[4.75,6],[7.75,6]]
    const noDetail = await draw([pose(skin)],detailPoints,{main:false})
    const transparentDetail = await draw([pose(skin)],detailPoints,{main:false,view:{detailAtlas}})
    expect('omitted and transparent detail atlas preserve procedural materials',
      noDetail.col.every((col,i)=>vector(col,transparentDetail.col[i],0)))
    device.queue.writeTexture({texture:detail},new Uint8Array([17,235,71,255]),{},[1,1])
    const opaqueDetail = await draw([pose(skin)],detailPoints,{main:false,view:{detailAtlas}})
    expect('opaque detail covers plate/display zones and NEVER ghosts over procedural lamps, intakes, or bulk paint',
      vector(opaqueDetail.col[0],noDetail.col[0],0)
      && vector(opaqueDetail.col[1],noDetail.col[1],0)
      && vector(opaqueDetail.col[3],noDetail.col[3],0)
      && vector(opaqueDetail.col[2],[17/255,235/255,71/255,1])
      && vector(opaqueDetail.col[4],[17/255,235/255,71/255,1]),opaqueDetail.col)
    // Procedural Optics Clean-Housing Gate: WGSL never blends detailAtlas over LAMP subroles 1..4,
    // and rendered front-headlight housing stays deep smoked black (< 0.12 luma) while DRL blades shine crisp white (> 0.70 luma).
    const detailBlockStart = HERO_SHADER.indexOf('if (DETAIL_ATLAS')
    const detailBlock = detailBlockStart >= 0 ? HERO_SHADER.slice(detailBlockStart, detailBlockStart + 900) : ''
    const noLampDetailBlend = detailBlock.length > 0 && !/layer\s*==\s*LAMP/.test(detailBlock)
    // Front LAMP_FL quad sits at x=[8, 9.75], y=[12, 14] with quad() assigning
    // uv=(0,0) at (8,12), (1,0) at (8,14), (1,1) at (9.75,14), (0,1) at (9.75,12)
    // so u runs along +y (outward = 1 - u) and v runs along +x.
    // Sample dark smoked housing background pixels, inner/outer DRL blades, and continuous amber upper eyebrow.
    const frontLampCoord = (outward, v) => [8 + 1.75 * v, 12 + 2 * (1 - outward)]
    const frontLampPts = [
      frontLampCoord(0.50, 0.63), // dark smoked housing gap above DRL tips and below amber brow
      frontLampCoord(0.14, 0.45), // dark smoked housing inner pocket
      frontLampCoord(0.32, 0.185), // inner DRL blade bottom bar
      frontLampCoord(0.69, 0.25), // outer DRL blade bottom bar
      frontLampCoord(0.50, 0.755), // continuous amber upper eyebrow
    ]
    const frontLampLit = await draw([pose(skin, { lampMask: [1, 1, 0, 0] })], frontLampPts, { size: [480, 288], main: false, debug: 'beauty' })
    const lumaOf = (c) => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]
    const housingLumas = [lumaOf(frontLampLit.col[0]), lumaOf(frontLampLit.col[1])]
    const drlLumas = [lumaOf(frontLampLit.col[2]), lumaOf(frontLampLit.col[3])]
    const amberCol = frontLampLit.col[4]
    expect('procedural optics clean-housing gate: no detailAtlas on LAMP, deep smoked housing (<0.12), bright white DRL (>0.70), smooth amber brow',
      noLampDetailBlend
      && housingLumas.every((l) => l < 0.12)
      && drlLumas.every((l) => l > 0.70)
      && amberCol[0] > 1.5 && amberCol[0] > amberCol[1] * 2.0 && amberCol[1] > amberCol[2] * 4.0,
      { noLampDetailBlend, housingLumas, drlLumas, amberCol })
    // Regression: TRIM_MATTE / ENGINE_BAY WGSL must use normalized baseline-size ratios, not hardcoded Richter fine-cell literals.
    const trimStart = HERO_SHADER.indexOf('case TRIM_MATTE:')
    const trimEnd = HERO_SHADER.indexOf('case CHROME_METAL:', trimStart)
    const trimBlock = trimStart >= 0 && trimEnd > trimStart ? HERO_SHADER.slice(trimStart, trimEnd) : ''
    const forbiddenRichterLiterals = ['in.rest.y >= 24.8', 'dz < 16.5', 'dz < 17.5', 'in.rest.y < 23.0', 'in.rest.y - 18.2', 'in.rest.x > 171.5']
    const foundLiterals = forbiddenRichterLiterals.filter((lit) => trimBlock.includes(lit))
    expect('TRIM_MATTE/ENGINE_BAY WGSL uses normalized restSize ratios with zero hardcoded Richter fine-cell literals',
      trimBlock.length > 0 && foundLiterals.length === 0 && trimBlock.includes('obj.restSize.xyz'),
      { foundLiterals })
    const door = [12,7], beside = [21,6], outside = [1,1]
    let r = await draw([pose(skin)], [door,outside,[17.9,10],[4.5,13],[6.5,13],[14,13]])
    expect('birth motion is exact sentinel',vector(r.vel[0],[2,2],0),r.vel[0])
    expect('surfaceAux preserves an uncovered background pixel',vector(r.surf[1],auxBg),r.surf[1])
    expect('glass probe is nearest pane at final depth',r.probe[2].source==='hero-glass' && r.probe[2].hero.layer===1,r.probe[2])
    expect('trim/chrome/badge share final-depth coverage',[2,3,6].every((layer,i)=>r.probe[3+i].hero?.layer===layer),r.probe.slice(3).map(p=>p.hero))
    expect('paint diffuse demodulation is linear RGB',vector(r.surf[0].slice(0,3),[.8,.81,.82]),r.surf[0])
    const shattered = await draw([pose(skin, { partMask: (~(1 << 11)) >>> 0 })], [[17.9,10]])
    expect('clearing the glass mask hides the driver pane even with the left door attached',
      shattered.probe[0].hero?.layer === 0 && near(shattered.surf[0][3],.55), shattered.probe[0])
    r = await draw([pose(skin)], [door,outside,[17.9,10],[4.5,13],[6.5,13],[14,13]],{size:[73,61],jitter:[.003,-.006]})
    expect('surfaceAux reactive values at second resolution with jitter',
      [.55,.22,.85,.10,.80,.35].every((v,i)=>near(r.surf[i][3],v)),r.surf.map(p=>p[3]))
    expect('optics and chrome use unit demodulation',vector(r.surf[2],[1,1,1],0) && vector(r.surf[4],[1,1,1],0))
    const tracker = new VehicleDeformation()
    const dent = tracker.recordImpact(1,{ pos:[0,0,0],rot:[0,0,0,1],cell:1,born:{com:[0,0,0],size},front:2 },
      [12,8,3],[-1,0,0],140,70000,{min:[26,15,13],max:[29,17,16]})
    r = await draw([pose(skin,{ deform:dent,frontZ:true })],[door])
    expect('stationary crash-field deformation motion returns to zero', Boolean(crashGridShown(dent)) && vector(r.vel[0],[0,0],.0001), { hasGrid: Boolean(crashGridShown(dent)), vel: r.vel[0] })
    await draw([pose(skin,{ deform:dent,frontZ:true,worldMat:[...identity.slice(0,12),7,0,0,1] })],
      [door],{main:false,colourOnly:true})
    const child = gpu.forkSkin(skin,2,1)
    const childMat = [...identity.slice(0,12),1.5,0,0,1]
    r = await draw([pose(child,{ deform:dent,frontZ:true,worldMat:childMat })],[door])
    expect('child birth inherits submitted parent transform and deformation across a reflection',vector(r.vel[0],[-.05,0]),r.vel[0])

    function crop(origin,dim,keep,revision) {
      const cropped = new Uint16Array(dim[0]*dim[1]*dim[2])
      for (let y=0;y<dim[1];y++) for (let z=0;z<dim[2];z++) for (let x=0;x<dim[0];x++) {
        const local = [x,y,z], p = local.map((v,i)=>v+origin[i])
        if (keep(...p)) cropped[flatten(local,dim)] = kinds[flatten(p,size)]
      }
      return { origin,size:dim,kinds:cropped,revision }
    }
    const bumper = [22.5,4]
    const bumperChild = gpu.forkSkin(skin,'open-bumper',1)
    const openBumper = pose(bumperChild,{ live:crop([0,0,0],size,(x,y)=>x<20 || y>6,1) })
    const backed = await draw([pose(skin)],[bumper])
    const removed = await draw([openBumper],[bumper])
    const bumperEye = [...bumper,-1]
    const bumperRay = [0,0,1]
    expect('recessed paint finds rest backing in GPU coverage and CPU picking, then respects carving',
      backed.probe[0].hero?.layer===0 && removed.probe[0].source==='none'
      && skin.pick(pose(skin),bumperEye,bumperRay)?.rest[2]===1
      && !skin.pick(openBumper,bumperEye,bumperRay),{backed:backed.probe[0],removed:removed.probe[0]})
    bumperChild.release()

    const tint = [.14,.38,.11,1]
    // Quad [[10,4],[10,6],[12,6],[12,4]] maps +Y -> +u and +X -> +v:
    // (11,5) -> u=0.5,v=0.5 (ruby hub); (11,4.56) -> u=0.28,v=0.5 (p.x=-0.55, thick cobalt crescent);
    // (11,5.44) -> u=0.72,v=0.5 (p.x=+0.55, open dark anodized side); (10.28,5) -> r=0.90 (brushed chrome CNC ring).
    const badge = await draw([pose(skin,{paintTint:tint,paintMaterialId:1})],
      [[10.12,4.12],[11,5],[11,4.56],[11,5.44],[10.28,5]],{size:[480,288],main:false,debug:'material'})
    expect('roundel corners inherit paint, hub is ruby, un-mirrored blue crescent sits on u<0.5 with dark opening on u>0.5, and CNC ring is gleaming chrome',
      vector(badge.col[0],tint) &&
      badge.col[1][0]>.55 && badge.col[1][1]<.07 &&
      badge.col[2][2]>.45 && badge.col[2][2]>badge.col[2][0]*4 &&
      badge.col[3][2]<.10 && badge.col[3][0]<.10 &&
      badge.col[4][0]>.75 && badge.col[4][1]>.78 && badge.col[4][2]>.80 &&
      near(badge.probe[4].roughness, 0.10, 0.02),
      { col: badge.col, ringRough: badge.probe[4].roughness })

    const carved = (x,y,z) => (x+.5-12)**2+(y+.5-7)**2+(z+.5-3)**2>2.4**2
    const hit = p => p.source === 'hero-solid'
    r = await draw([pose(skin,{live:crop([0,0,0],size,carved,1)})],[door,beside])
    // The uncarved rear shell is back-facing at this camera.
    expect('sphere removes the front skin and preserves adjacent material',!hit(r.probe[0]) && hit(r.probe[1]),r.probe.map(p=>p.hero))
    const leftGrid = crop([2,2,2],[15,14,11],(x,y,z)=>x<17&&carved(x,y,z),2)
    const paneLoss = crop([0,0,0],size,(x,y,z)=>!(x>=17&&x<19&&y>=9&&y<14&&z===3),2)
    r = await draw([pose(skin,{live:paneLoss,glassCrack:.8,crackCenter:[17.5,11.5,3,2]})],
      [[17.5,10],[22,10]],{debug:'beauty'})
    expect('cracked glass obeys the same carve and writes a reactive pane only where it remains',
      r.probe[0].source==='none' && r.probe[1].source==='hero-glass' && near(r.surf[1][3],.9),r.probe)
    const rightGrid = crop([16,1,2],[11,16,12],(x,y,z)=>x>=17&&carved(x,y,z),1)
    const right = gpu.forkSkin(skin,3,1)
    const left = gpu.forkSkin(skin,4,1)
    r = await draw([pose(left,{live:leftGrid}),pose(right,{live:rightGrid})],[door,[7,7],beside])
    expect('split uses independent unequal XYZ grids and overlapping crops',!hit(r.probe[0])&&hit(r.probe[1])&&hit(r.probe[2]))
    const fragment = gpu.forkSkin(left,5,1)
    const fragmentGrid = crop([9,2,2],[8,9,11],(x,y,z)=>x>=9&&x<17&&y<10&&carved(x,y,z),1)
    r = await draw([pose(fragment,{ live:fragmentGrid,ejected:true })],[door,[15,7],[7,7],[15,11]])
    expect('secondary split retains child carve with independent ejected coverage',
      (r.probe[0].hero?.depth ?? 0)<.6 && hit(r.probe[1])&&!hit(r.probe[2])&&!hit(r.probe[3]),r.probe.map(p=>p.hero))
    const planes = [[1,0,0,-8],[0,1,0,-4],[-1,0,0,24],[0,-1,0,14],[0,1,0,-5]]
    const five = crop([2,2,2],[25,14,12],(x,y)=>x>=8&&x<24&&y>=5&&y<14,3)
    r = await draw([pose(skin,{ live:five,planes })],[[6,7],[9,7],[18,4.4]])
    expect('fifth plane leaves the first cut enforced by occupancy',!hit(r.probe[0])&&hit(r.probe[1])&&!hit(r.probe[2]),r.probe.map(p=>p.hero))

    const slit = { cutKind:CUT_PLANE, params:[4.25,0,0,2,0,0,.25,0] }
    const cut = [clipHeroPlane({...slit,off:[5,0,0],size:[3,1,1],mask:new Uint32Array([7])},[1.5,0,0],4)]
    const otherCut = [clipHeroPlane({...slit,off:[2,0,0],size:[2,1,1],mask:new Uint32Array([3])},[1.5,0,0],4)]
    expect('positive kerf generates opposing inward planes in the same fine rest frame',
      vector(cut[0],[1,0,0,-12],0) && vector(otherCut[0],[-1,0,0,10],0),[cut,otherCut])
    const shell = planes => ({hero:{planes,original:{size,kinds,mechanical:(_x,y)=>y===8}}})
    expect('both cut sides cull shell voxels and retain mechanical cells',
      heroFaceCovered(shell(cut),12,7,6,0,0,12) &&
      heroFaceCovered(shell(otherCut),9,7,6,0,1,12) &&
      !heroFaceCovered(shell(cut),12,8,6,0,0,12) &&
      !heroFaceCovered(shell(otherCut),9,8,6,0,1,12))
    const cutGrid = crop([12,2,2],[15,14,12],x=>x>=12,4)
    const otherGrid = crop([2,2,2],[8,14,12],x=>x<10,4)
    const otherSideVP = [0,0,1/35,0,0,2/18,0,0,-2/17,0,0,0,1,-1,0,1]
    const rearCut = await draw([pose(right,{live:otherGrid,planes:otherCut,ejected:true})],
      [[17-3.5,7],[17-6,7],[17-11.6,7]],
      {span:17,view:{vp:otherSideVP,mirrored:false,eye:[44,9,7]},debug:'material'})
    expect('detached side of the positive kerf has CUT_CORE ribbons and an open bay',
      rearCut.probe[0].hero?.layer===7 && rearCut.probe[1].hero?.depth < .1 &&
      rearCut.probe[2].hero?.layer===7,rearCut.probe.map(p=>p.hero))
    r = await draw([pose(skin,{live:cutGrid,planes:cut})],[[3.5,7],[6,7],[11.6,7]],
      {span:17,view:{vp:sideVP,mirrored:false,eye:[-20,9,7]},debug:'material'})
    expect('CUT_CORE draws front and rear ribbons with an open engine bay',r.probe[0].hero?.layer===7
      && !hit(r.probe[1]) && r.probe[2].hero?.layer===7,r.probe.map(p=>p.hero))
    expect('CUT_CORE is bright brushed bare steel without exterior atlas colour',
      r.col[0][0]>.46 && r.col[0][0]<.72 && r.col[0][1]>.48 && r.col[0][2]>.50 && Math.abs(r.col[0][2]-r.col[0][0])<.10,r.col[0])

    const cutWithDetail = await draw([pose(skin,{live:cutGrid,planes:cut})],[[3.5,7],[6,7],[11.6,7]],
      {span:17,view:{vp:sideVP,mirrored:false,eye:[-20,9,7],detailAtlas},debug:'material'})
    expect('opaque detail atlas leaves both CUT_CORE ribbons pixel-identical',
      cutWithDetail.col.every((col,i)=>vector(col,r.col[i],0)),cutWithDetail.col)
    detail.destroy()

    const repaired = await gpu.loadSkin(1,2,input)
    r = await draw([pose(repaired)],[door,beside])
    const healthy = r.col[1]
    expect('repair uses the pristine grid and a fresh generation',hit(r.probe[0])&&vector(r.vel[0],[2,2],0))
    repaired.heat.deposit([12.5,7.5,3.5],2,4)
    r = await draw([pose(repaired)],[door,beside])
    expect('local heat chars paint to oxidized charcoal-steel and preserves unheated paint within one output byte',
      r.col[0].slice(0,3).every(v=>v>.05 && v<.18) && vector(r.col[1],healthy,1/255),r.col)
    const hotChild = gpu.forkSkin(repaired,6,1)
    const thin = crop([10,5,3],[7,5,1],()=>true,1)
    r = await draw([pose(hotChild,{live:thin,ejected:true})],[[18,7],[14,7]],
      {view:{vp:backVP,eye:[15,9,30]}})
    expect('ejected panel back face inherits heat and shades as oxidized charcoal-steel',
      r.col[0].slice(0,3).every(v=>v>.05 && v<.18),r.col)
    const ash = panelCrumbColour([.8,.81,.82],hotChild.heat.at([12.5,7.5,3.5]))
    expect('burning flakes inherit oxidized charcoal ash and cold paint retains its colour',
      vector(ash,[.082,.084,.090],1e-6)&&vector(panelCrumbColour([.8,.81,.82],0),[.8,.81,.82],0),ash)
    // B1 regression: negative lampMask sentinel (-1) renders a shattered hollow dark headlight cavity (no intact optics/emission).
    const lampPt = [[8.8,13]]
    const intactLamp = await draw([pose(repaired,{lampMask:[1,1,0,0]})],lampPt,{debug:'beauty'})
    const brokenLamp = await draw([pose(repaired,{lampMask:[-1,1,0,0]})],lampPt,{debug:'beauty'})
    const intactLuma = intactLamp.col[0][0]+intactLamp.col[0][1]+intactLamp.col[0][2]
    const brokenLuma = brokenLamp.col[0][0]+brokenLamp.col[0][1]+brokenLamp.col[0][2]
    expect('shattered front headlight (-1 sentinel) replaces intact glowing lens with dark smashed cavity',
      brokenLuma < intactLuma * 0.5 && brokenLamp.probe[0].hero?.layer===4,[intactLamp.col[0],brokenLamp.col[0]])
    // B2 regression: seedBlast() enforces continuous >= 0.85 char floor across the full rest grid including boundary corners.
    const blastSkin = await gpu.loadSkin(99,1,input)
    blastSkin.heat.seedBlast(0)
    const minCornerHeat = Math.min(
      blastSkin.heat.at([0,0,0]), blastSkin.heat.at([size[0]-1,0,0]),
      blastSkin.heat.at([0,size[1]-1,size[2]-1]), blastSkin.heat.at([size[0]-1,size[1]-1,size[2]-1]),
    )
    const blastDraw = await draw([pose(blastSkin)],[door,beside])
    expect('seedBlast enforces continuous >= 0.85 full-body char floor with zero uncharred paint islands',
      minCornerHeat >= 0.85 && blastDraw.col[0].slice(0,3).every(v=>v>.05 && v<.19) && blastDraw.col[1].slice(0,3).every(v=>v>.05 && v<.19),
      { minCornerHeat, col: blastDraw.col })
    blastSkin.release()

    const fx = await crumbs(device,'rgba16float')
    const emitted = []
    fx.burst = (...args) => emitted.push(args)
    fx.dust([0,0,0],140,45,[.8,.81,.82],{field:hotChild.heat,rest:[12.5,7.5,3.5]})
    fx.dust([0,0,0],140,45,[.8,.81,.82],{field:hotChild.heat,rest:[21,6,3]})
    expect('crumb emission routes hot paint to a short dark splinter burst',
      emitted.length===2 && emitted[0][7]==='splinter' && emitted[0][4]<emitted[1][4]
      && vector(emitted[0][3],ash,1e-6) && vector(emitted[1][3],[.8,.81,.82],0),emitted)

    const greenCabin = await draw([pose(repaired)],[[18,10]],{debug:'beauty'})
    const transmission = greenCabin.probe[0].transmission
    const behind = greenCabin.behind[0]
    const tintRatio = transmission.rgb.map((v)=>v/(1-transmission.opacity))
    // The blends composite the pane as reflection + transmittance * what was behind it, per channel (#1155).
    const composed = behind.slice(0,3).map((b,i)=>b*transmission.rgb[i]+greenCabin.probe[0].preTonemapHdr[i])
    expect('front glass transmits the OEM solar tint (.60, .66, .64) over the picture behind it, in the same pass',
      greenCabin.probe[0].source==='hero-glass' && vector(tintRatio,[.60,.66,.64],.02)
        && vector(greenCabin.col[0].slice(0,3),composed,.01),{ tintRatio, col: greenCabin.col[0], composed })
    // A coarse far skin has no cabin behind its panes (#584): opaqueGlass draws them in the opaque pass as dark
    // smoked privacy glass, so the bright paint behind the pane never shows, and the glass pass leaves them alone.
    const paneAt = [[20,11]]
    const seeThrough = await draw([pose(repaired)],paneAt,{debug:'beauty'})
    const smokedPane = await draw([pose(repaired,{opaqueGlass:true})],paneAt,{debug:'beauty'})
    const paneLuma = (c) => .2126*c[0] + .7152*c[1] + .0722*c[2]
    const guardThrows = (more) => {
      const tex = device.createTexture({ size:[8,8],format:'rgba16float',usage:GPUTextureUsage.RENDER_ATTACHMENT })
      const dep = device.createTexture({ size:[8,8],format:'depth32float',usage:GPUTextureUsage.RENDER_ATTACHMENT })
      const frame = gpu.prepare(baseView,{ width:8,height:8,format:'rgba16float' },{ ndcJitter:[0,0],writeVelocity:false,main:false },
        [pose(repaired,more)],'beauty')
      const enc = device.createCommandEncoder()
      const pass = enc.beginRenderPass({ colorAttachments:[{ view:tex.createView(),loadOp:'clear',storeOp:'store' }],
        depthStencilAttachment:{ view:dep.createView(),depthClearValue:0,depthLoadOp:'clear',depthStoreOp:'store' } })
      let threw = false
      try { frame.recordGlass(pass) } catch { threw = true }
      pass.end()
      device.queue.submit([enc.finish()])
      frame.submitted()
      tex.destroy(); dep.destroy()
      return threw
    }
    const paneEvidence = { seeThrough: { col: seeThrough.col[0], behind: seeThrough.behind[0] },
      smoked: { col: smokedPane.col[0], behind: smokedPane.behind[0], probe: smokedPane.probe[0] } }
    expect('opaqueGlass draws a pane as dark smoked glass in the opaque pass, hiding the bright paint behind it, and never in the glass pass',
      paneLuma(seeThrough.behind[0]) > .3 && paneLuma(smokedPane.behind[0]) < paneLuma(seeThrough.behind[0]) * .25
        && vector(smokedPane.col[0],smokedPane.behind[0],1e-3) && !vector(seeThrough.col[0],seeThrough.behind[0],1e-3)
        && smokedPane.probe[0].source==='hero-glass' && near(smokedPane.probe[0].transmission.opacity,1,1e-4)
        && smokedPane.probe[0].transmission.rgb.every(v=>v===0)
        && !guardThrows({}) && !guardThrows({ opaqueGlass:true }),
      paneEvidence)
    // #1137 GPU regression: a high shallow-raked windscreen (Marconi Polygon: y up to 0.92*H, forwardN 0.33) must stay
    // clear and transmissive in its upper interior above Richter's old 0.874*H cutoff while placing frit on its own header.
    {
      const { camera, viewProjection } = await import('/probe/gpu.ts')
      const polySize = [228, 76, 96]
      const polyCoarse = [57, 19, 24]
      const polyKinds = new Uint16Array(polyCoarse[0] * polyCoarse[1] * polyCoarse[2]).fill(11)
      const polySkin = await gpu.loadSkin('polygon-ws', 1, {
        descriptor: polygonWsDesc,
        baseline: { size: polyCoarse, kinds: polyKinds, restSize: polySize, per: 4 },
      })
      const eye = [225, 108, 120]
      const cam = camera(eye, [158, 60, 56], 50)
      const polyVP = viewProjection(cam, 128 / 96, 1, 500)
      const projPx = ([x, y, z]) => {
        const cx = polyVP[0]*x + polyVP[4]*y + polyVP[8]*z + polyVP[12]
        const cy = polyVP[1]*x + polyVP[5]*y + polyVP[9]*z + polyVP[13]
        const cw = polyVP[3]*x + polyVP[7]*y + polyVP[11]*z + polyVP[15]
        return [Math.round((cx / cw * 0.5 + 0.5) * 128), Math.round((0.5 - cy / cw * 0.5) * 96)]
      }
      const polyView = { eye, vp: polyVP, mirrored: false }
      const make = (label, format, usage) => device.createTexture({ label, size: [128, 96], format, usage })
      const colTex = make('ws-col', 'rgba16float', GPUTextureUsage.RENDER_ATTACHMENT)
      const depTex = make('ws-dep', 'depth32float', GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING)
      const scratchTex = make('ws-scratch', 'rgba16float', GPUTextureUsage.RENDER_ATTACHMENT)
      const depView = depTex.createView()
      const pts = [projPx([141, 66.7, 48]), projPx([131.2, 69.9, 48]), projPx([160, 58, 82])]
      const fr = gpu.prepare({ ...baseView, ...polyView }, { width: 128, height: 96, format: 'rgba16float' },
        { ndcJitter: [0, 0], prevVP: polyVP, writeVelocity: false, main: true }, [pose(polySkin)], 'beauty')
      const enc = device.createCommandEncoder()
      let p = enc.beginRenderPass({ colorAttachments: [{ view: colTex.createView(), loadOp: 'clear', storeOp: 'store', clearValue: bg }],
        depthStencilAttachment: { view: depView, depthClearValue: 0, depthLoadOp: 'clear', depthStoreOp: 'store' } })
      fr.recordOpaque(p); fr.recordGlass(p); p.end()
      const sc = query.prepare(pts, [128, 96])
      p = enc.beginRenderPass({ colorAttachments: [{ view: scratchTex.createView(), loadOp: 'clear', storeOp: 'store' }] })
      fr.recordProbe(p, query, depView, sc); p.end()
      query.copyForReadback(enc)
      device.queue.submit([enc.finish()])
      fr.submitted()
      const [upperInterior, headerEdge, sidePane] = await query.readback(pts.length, [])
      for (const t of [colTex, depTex, scratchTex]) t.destroy()
      polySkin.release()
      expect('high shallow-raked windscreen (y > 0.874*H, forwardN 0.33) stays clear inside, puts frit on its header, and leaves side glass clear (#1137)',
        upperInterior.source === 'hero-glass' && upperInterior.transmission.rgb[0] > 0.45 && upperInterior.albedo[0] < 0.002
          && headerEdge.source === 'hero-glass' && headerEdge.transmission.rgb[0] < 0.05 && headerEdge.albedo[0] > 0.008
          && sidePane.source === 'hero-glass' && sidePane.transmission.rgb[0] > 0.45 && sidePane.albedo[0] < 0.002,
        { pts, upperInterior: { source: upperInterior.source, albedo: upperInterior.albedo, trans: upperInterior.transmission },
          headerEdge: { source: headerEdge.source, albedo: headerEdge.albedo, trans: headerEdge.transmission },
          sidePane: { source: sidePane.source, albedo: sidePane.albedo, trans: sidePane.transmission } })
    }
    // A second deposit goes into the field's one texture, and only its rows (#942): the new place chars, the first stays charred.
    repaired.heat.deposit([21.5,6.5,3.5],2,4)
    r = await draw([pose(repaired)],[door,beside])
    expect('a later deposit is written into the same heat texture, and the first char stays',
      r.col[1].slice(0,3).every(v=>v>.05 && v<.18) && r.col[0].slice(0,3).every(v=>v>.05 && v<.18),r.col)
    const copies = await Promise.all(Array.from({length:32},(_,i)=>gpu.loadSkin(100+i,1,input)))
    await draw(copies.map((s,i)=>pose(s,{worldMat:[...identity.slice(0,12),i*31,0,0,1]})),[door])
    const shared = heroCacheStats(device)
    expect('32 simultaneous instances and descendants use a single immutable archetype',shared.length===1 && shared[0].refs>=33,shared)
    // Keep a descendant after all of its own ancestors have released.
    for (const s of [...copies,repaired,child,right,left,fragment]) s.release()
    expect('lineage survives after parent release',hotChild.heat.at([12.5,7.5,3.5])>.85 && heroCacheStats(device).length===1)
    hotChild.release()
    await device.queue.onSubmittedWorkDone()
    expect('last descendant releases the complete cache entry',heroCacheStats(device).length===0,heroCacheStats(device))
    const before = fetches
    const outdated = gpu.loadSkin('rapid',1,input)
    const incoming = gpu.loadSkin('rapid',2,input)
    const sibling = gpu.loadSkin('coalesced',1,input)
    const outcome = await Promise.allSettled([outdated,incoming,sibling])
    expect('cold fetch coalesces and superseded load cannot publish',fetches-before===1
      && outcome[0].status==='rejected' && outcome[1].value?.generation===2 && outcome[2].status==='fulfilled')
    gpu.releaseSkin('rapid',1)
    expect('release of stale generation preserves its replacement',heroCacheStats(device)[0]?.refs===2)
    gpu.releaseSkin('rapid',2); gpu.releaseSkin('coalesced',1)
    const abandoned = gpu.loadSkin('abandoned',1,input)
    gpu.releaseSkin('abandoned',1)
    const dropped = await Promise.allSettled([abandoned])
    expect('abandoned generation never publishes a cache entry',dropped[0].status==='rejected' && heroCacheStats(device).length===0)
    let coldError
    try { await gpu.loadSkin(0,1,{...input,descriptor:{ ...desc, url:'/missing-hero-test.hms' }}) }
    catch (e) { coldError = String(e) }
    expect('cold failure leaves no GPU cache entry',/fetch failed/.test(coldError ?? '') && heroCacheStats(device).length===0,coldError)

    // Verify partId 0..=31 acceptance, partId 32 rejection, and WebGPU partMask hiding.
    const partSkin = await gpu.loadSkin('parts', 1, { descriptor: partsDesc, baseline })
    const pA = [8.5, 9], pB = [19.5, 9]
    const allParts = await draw([pose(partSkin)], [pA, pB], { debug: 'material' })
    const hide3 = await draw([pose(partSkin, { partMask: (~(1 << 3)) >>> 0 })], [pA, pB], { debug: 'material' })
    const hide31 = await draw([pose(partSkin, { partMask: (~(1 << 31)) >>> 0 })], [pA, pB], { debug: 'material' })
    const isBg = (c) => vector(c, bg, 0.01)
    expect('partId 0..=31 loads and partMask cleanly hides masked parts in WebGPU',
      !isBg(allParts.col[0]) && !isBg(allParts.col[1])
      && isBg(hide3.col[0]) && !isBg(hide3.col[1])
      && !isBg(hide31.col[0]) && isBg(hide31.col[1]),
      { all: allParts.col, hide3: hide3.col, hide31: hide31.col })
    partSkin.release()
    let badPartError
    try { await gpu.loadSkin('bad-part', 1, { descriptor: badPartDesc, baseline }) }
    catch (e) { badPartError = String(e) }
    expect('HMS1 decoder rejects partId 32', /Invalid HMS1/.test(badPartError ?? ''), badPartError)

    // Early-Z intact draw skips occupancy culling completely, while carved occStatus keeps recessed, interior and
    // modular parts without exterior voxel support, culls unsupported exterior parts, and still respects partMask & clip planes (#1141).
    const coverSkin = await gpu.loadSkin('cover', 1, { descriptor: coverDesc, baseline })
    const shown = (r) => r.col.map(c => !isBg(c))
    const coverIntact = shown(await draw([pose(coverSkin)], coverCentres, { debug: 'material' }))
    expect('Early-Z intact pipeline draws all intact quads with zero occupancy discard',
      coverIntact.every(Boolean), { shown: coverIntact })
    const coverLive = crop([0, 0, 0], size, () => true, 1)
    const coverAll = shown(await draw([pose(coverSkin, { live: coverLive })], coverCentres, { debug: 'material' }))
    expect('carved occStatus() keeps engine bay, cockpit, modular, grille backing and liner parts without exterior voxel support, and still culls a plain exterior part',
      coverQuads.every((q, i) => coverAll[i] === q.keep), { shown: coverAll, quads: coverQuads.map(q => q.name) })
    const coverHidden = shown(await draw([pose(coverSkin, { live: coverLive, partMask: (~((1 << 9) | (1 << 10) | (1 << 16) | (1 << 31))) >>> 0 })], coverCentres, { debug: 'material' }))
    expect('carved occStatus() exemptions still respect partMask: hiding parts 9, 10, 16 and 31 removes exactly those quads',
      coverHidden.every((on, i) => on === (i >= 4 && coverQuads[i].keep)), coverHidden)
    const coverClipped = shown(await draw([pose(coverSkin, { live: coverLive, planes: [[1,0,0,-11.4]] })], coverCentres, { debug: 'material' }))
    expect('carved occStatus() exemptions still respect clip planes: a plane at x = 11.4 removes the quads left of it',
      coverClipped.every((on, i) => on === (i >= 3 && coverQuads[i].keep)), coverClipped)
    coverSkin.release()

    // An attached heroSubMesh draws through its own buffer beside the exterior, follows its LOD rule,
    // and its transform composes after the parent pose.
    const bodySkin = await gpu.loadSkin('sub-parent', 1, input)
    const subSkin = await gpu.loadSkin('sub-child', 1, { descriptor: subDesc, baseline })
    const subPiece = (visibility, more = {}) => ({ cell: 1, rot: [0,0,0,1], pos: [0,0,0], born: { com: [0,0,0], size },
      hero: { skin: bodySkin, subs: [{ sub: { slot: 'engineBay', id: 'bay', visibility, ...more }, skin: subSkin }], original: {}, front: 0, planes: [] } })
    const subAt = [[27.5, 6], [8, 9], [27.5, 12]]
    const drawPiece = async (piece) => (await draw([heroInstance(piece, [0,0,0]), ...heroSubMeshInstances(piece, [0,0,0], { eye: [15,9,-30] })], subAt, { debug: 'material' })).col.map(c => !isBg(c))
    const subShown = await drawPiece(subPiece('always'))
    const subHidden = await drawPiece(subPiece('engineBay'))
    const subMoved = await drawPiece(subPiece('always', { transform: [1,0,0,0, 0,1,0,0, 0,0,1,0, 0,6,0,1] }))
    const hoodOpen = subPiece('engineBay')
    hoodOpen.hero.partMask = (0xffffffff & ~(1 << 3)) >>> 0
    const subOpened = await drawPiece(hoodOpen)
    expect('attached heroSubMesh draws from its own HMS1 buffer, hides behind a closed hood, shows once the hood is gone, and its transform composes after the parent pose',
      subShown[0] && subShown[1] && !subShown[2] && !subHidden[0] && subHidden[1] && subOpened[0] && !subMoved[0] && subMoved[2],
      { subShown, subHidden, subOpened, subMoved })
    releaseWornHero(subPiece('always').hero)
    const releasedSkin = (skin) => { try { skin.pick(pose(skin), [0,0,0], [0,0,1], 1); return false } catch { return true } }
    expect('releasing a worn hero releases its exterior and sub-mesh skins together', releasedSkin(bodySkin) && releasedSkin(subSkin))

    // A coarse far exterior (`heroLod1`): heroInstance draws it from HERO_LOD1_DIST on, through the same renderer,
    // in the same paint as the full skin, and the full skin up close; releasing the worn hero releases both.
    const lodFull = await gpu.loadSkin('lod-full', 1, input)
    const lodFar = await gpu.loadSkin('lod-far', 1, { descriptor: lod1Desc, baseline, charts: [] })
    const lodPiece = { cell: 1, rot: [0,0,0,1], pos: [0,0,0], born: { com: [0,0,0], size },
      hero: { skin: lodFull, lod1: lodFar, original: {}, front: 0, planes: [] } }
    const lodAt = [[8, 9], [22, 6]]
    const drawLod = (lod) => draw([heroInstance(lodPiece, [0,0,0], lod)], lodAt, { debug: 'material' })
    const lodClose = await drawLod({ cameraDistCells: HERO_LOD1_DIST - 1 })
    const lodFarDraw = await drawLod({ cameraDistCells: HERO_LOD1_DIST })
    const lodForced = await drawLod({ cameraDistCells: 0, forceLod: 1 })
    const drawn = (r) => r.col.map(c => !isBg(c))
    expect('an HMS1 heroLod1 skin draws from HERO_LOD1_DIST in the full skin\'s paint, and the full skin draws up close',
      heroInstance(lodPiece, [0,0,0], { cameraDistCells: HERO_LOD1_DIST }).skin === lodFar
        && drawn(lodClose).join() === 'true,true' && drawn(lodFarDraw).join() === 'true,false' && drawn(lodForced).join() === 'true,false'
        && vector(lodFarDraw.col[0], lodClose.col[0], .01),
      { close: lodClose.col, far: lodFarDraw.col, forced: lodForced.col })
    releaseWornHero(lodPiece.hero)
    expect('releasing a worn hero releases its coarse far skin with the full one', releasedSkin(lodFull) && releasedSkin(lodFar))

    // #1141 coarse-core regression gate: with the 2.5 cm fine voxel layer deleted (`per: 4`), a cleaved or
    // panel-detached mesh car has zero voxel faces behind its exterior shell. Both the retained cleaved half
    // (recessed CUT_CORE backwall + interior backfaces) and a panel-detached car (Early-Z cullMode:'none'
    // primed interior steel) must stay opaque inside the hull — never see-through to the road/background.
    const coarseSize = [8, 5, 4]
    const coarseKinds = new Uint16Array(coarseSize[0] * coarseSize[1] * coarseSize[2]).fill(1)
    const coarseBaseline = { size: coarseSize, kinds: coarseKinds, restSize: size, per: 4 }
    const coarseSkin = await gpu.loadSkin('coarse-cleave-solid', 1, { descriptor: desc, baseline: coarseBaseline, charts: input.charts })
    const coarseCutGrid = {
      size: [4, 4, 3],
      origin: [3, 0, 0],
      kinds: new Uint16Array(4 * 4 * 3).fill(1),
      revision: 1,
      scale: 0.25,
    }
    const coarseCleaved = await draw([pose(coarseSkin, { live: coarseCutGrid, planes: cut })], [[3.5, 7], [6, 7], [11.6, 7]],
      { span: 17, view: { vp: sideVP, mirrored: false, eye: [-20, 9, 7] }, debug: 'material' })
    expect('coarse-core cleaved retained half seals the interior with CUT_CORE backwall/backfaces (no see-through hole)',
      coarseCleaved.probe[0].hero?.layer === 7 && hit(coarseCleaved.probe[1]) && coarseCleaved.probe[2].hero?.layer === 7,
      coarseCleaved.probe.map(p => p.hero))
    // Regression for #1141 visual judge blocker: an ejected upper half sliced through a glass pane (`layer === 1`)
    // must still close the full perimeter with a recessed CUT_CORE backwall so road never shows through the windshield.
    const coarseGlassCutSkin = await gpu.loadSkin('coarse-cleave-glass', 1, { descriptor: desc, baseline: coarseBaseline, charts: input.charts })
    const coarseUpperGrid = { size: [8, 3, 4], origin: [0, 2, 0], kinds: new Uint16Array(8 * 3 * 4).fill(1), revision: 1, scale: 0.25 }
    const upVP = [2 / 30, 0, 0, 0, 0, 0, -1 / 20, 0, 0, 2 / 18, 0, 0, -1, -1, 1, 1]
    const coarseUpper = await draw([pose(coarseGlassCutSkin, { live: coarseUpperGrid, planes: [[0, 1, 0, -10]], ejected: true })],
      [[20, 6]], { view: { vp: upVP, mirrored: false, eye: [15, -20, 7] }, debug: 'material' })
    expect('coarse-core ejected half cut through glass closes the underside with CUT_CORE backwall (no see-through windshield)',
      coarseUpper.probe[0].hero?.layer === 7 && !isBg(coarseUpper.col[0]),
      { probe: coarseUpper.probe[0].hero, col: coarseUpper.col[0] })
    coarseGlassCutSkin.release()
    coarseSkin.release()
    // Test back-face visibility on a coarse panel-detached car: view `partsDesc` (quad at z=3, normal -Z) from the +Z side (back-facing).
    const coarsePartsSkin = await gpu.loadSkin('coarse-detach-solid', 1, { descriptor: partsDesc, baseline: coarseBaseline, charts: [] })
    const detachBackView = { view: { vp, mirrored: false, eye: [15, 9, 30] }, debug: 'beauty' }
    const coarseIntactBack = await draw([pose(coarsePartsSkin)], [[8, 9]], detachBackView)
    const coarseDetached = await draw([pose(coarsePartsSkin, { partMask: (0xffffffff & ~(1 << 5)) >>> 0 })], [[8, 9]], detachBackView)
    expect('coarse-core panel-detached shell keeps interior backfaces opaque on Early-Z solid (no see-through road)',
      isBg(coarseIntactBack.col[0]) && !isBg(coarseDetached.col[0]) && hit(coarseDetached.probe[0]),
      { intactCol: coarseIntactBack.col[0], detachedCol: coarseDetached.col[0], probe: coarseDetached.probe[0].hero })
    coarsePartsSkin.release()

    // #1146 GPU visual/shader regression gate: sphere-carved and capsule-carved coarse-core mesh cars must render
    // distance-driven torn-metal / charred rim shading (bright torn lip -> scorched dark collar -> feathered halo ->
    // intact glossy clearcoat paint), non-paper-edge 3D CUT_CORE collar thickness, and underlying chassis backing
    // (failing on pure-discard uncapped cutouts), while planar Cleave cuts continue to use crisp planes + makeCaps.
    {
      const { camera, viewProjection } = await import('/probe/gpu.ts')
      const cRest = [192, 64, 80], cCoarse = [48, 16, 20]
      const [cw, ch, cd] = cCoarse
      const cAt = (x, y, z) => (y * cd + z) * cw + x
      const cBase = new Uint16Array(cw * ch * cd)
      for (let y = 2; y < 14; y++) for (let z = 2; z < 18; z++) for (let x = 3; x < 45; x++) cBase[cAt(x, y, z)] = 12
      const cSkin = await gpu.loadSkin('coarse-nonplanar-carve', 1, {
        descriptor: carveCarDesc,
        baseline: { size: cCoarse, kinds: cBase, restSize: cRest, per: 4, origin: [0, 0, 0] },
      })
      const cSphere = cBase.slice()
      for (let y = 0; y < ch; y++) for (let z = 0; z < cd; z++) for (let x = 0; x < cw; x++) {
        if ((x + 0.5 - 24) ** 2 + (y + 0.5 - 8) ** 2 + (z + 0.5 - 2.2) ** 2 <= 3.6 ** 2) cSphere[cAt(x, y, z)] = 0
      }
      const cCapsule = cBase.slice()
      for (let y = 0; y < ch; y++) for (let z = 0; z < cd; z++) for (let x = 0; x < cw; x++) {
        const px = x + 0.5, py = y + 0.5, pz = z + 0.5
        const abx = 24, aby = 6, abz = 0
        const t = Math.max(0, Math.min(1, ((px - 12) * abx + (py - 5) * aby + (pz - 2.2) * abz) / (abx * abx + aby * aby + abz * abz)))
        if (Math.hypot(px - (12 + abx * t), py - (5 + aby * t), pz - (2.2 + abz * t)) <= 2.4) cCapsule[cAt(x, y, z)] = 0
      }
      const W = 512, H = 288
      const probeAtWorld = async (eye, target, instOpts, worldPts) => {
        const cam = camera(eye, target, 42)
        const vpC = viewProjection(cam, W / H, 1, 1000)
        const proj = ([x, y, z]) => {
          const cx = vpC[0]*x + vpC[4]*y + vpC[8]*z + vpC[12]
          const cy = vpC[1]*x + vpC[5]*y + vpC[9]*z + vpC[13]
          const cw0 = vpC[3]*x + vpC[7]*y + vpC[11]*z + vpC[15]
          return [Math.max(0, Math.min(W - 1, Math.round((cx / cw0 * 0.5 + 0.5) * W))),
            Math.max(0, Math.min(H - 1, Math.round((0.5 - cy / cw0 * 0.5) * H)))]
        }
        const pts = worldPts.map(proj)
        const colTex = device.createTexture({ size: [W, H], format: 'rgba16float', usage: GPUTextureUsage.RENDER_ATTACHMENT })
        const depTex = device.createTexture({ size: [W, H], format: 'depth32float', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING })
        const scratchTex = device.createTexture({ size: [W, H], format: 'rgba16float', usage: GPUTextureUsage.RENDER_ATTACHMENT })
        const depView = depTex.createView()
        const fr = gpu.prepare(
          { ...baseView, vp: vpC, eye, sun: [0.45, 0.72, -0.52, 1.4], sunColour: [1, 0.96, 0.9, 1], ambient: [0.32, 0.36, 0.44, 1.1], mirrored: false },
          { width: W, height: H, format: 'rgba16float' },
          { ndcJitter: [0, 0], prevVP: vpC, writeVelocity: false, main: true },
          [pose(cSkin, { paintMaterialId: 1, paintTint: [0.76, 0.08, 0.08, 1], ...instOpts })],
          'beauty',
        )
        const enc = device.createCommandEncoder()
        let p = enc.beginRenderPass({ colorAttachments: [{ view: colTex.createView(), loadOp: 'clear', storeOp: 'store', clearValue: bg }],
          depthStencilAttachment: { view: depView, depthClearValue: 0, depthLoadOp: 'clear', depthStoreOp: 'store' } })
        fr.recordOpaque(p); p.end()
        const sc = query.prepare(pts, [W, H])
        p = enc.beginRenderPass({ colorAttachments: [{ view: scratchTex.createView(), loadOp: 'clear', storeOp: 'store' }] })
        fr.recordProbe(p, query, depView, sc); p.end()
        query.copyForReadback(enc)
        device.queue.submit([enc.finish()])
        fr.submitted()
        const samples = await query.readback(pts.length, [])
        for (const t of [colTex, depTex, scratchTex]) t.destroy()
        return { samples, drawn: { ...fr.drawn }, pts }
      }
      // Sphere crater (center coarse x=24, y=8, z=2.2, r=3.6 -> carved cells at y=8,z=2 span x=20..27 = rest x=80..112;
      // surviving rim cell is x=19 = rest x=76..80; diagonal-only rim cell (21,11,2) spans rest x=84..88, y=44..48 with
      // carved diagonal at (+X,-Y) = (22,10,2)):
      // sample intact paint (x=52), outer feathered halo (x=77.6), deep charred collar (x=78.9), bright torn-steel lip (x=79.9),
      // crater interior backing (x=96), and both sides of diagonal cell midpoint x=86 (85.85 vs 86.15 at y=44.2).
      const sphFront = await probeAtWorld([96, 32, -85], [96, 32, 8],
        { live: { kinds: cSphere, size: cCoarse, origin: [0, 0, 0], scale: 0.25, revision: 1 } },
        [[52, 32, 8], [77.6, 32, 8], [78.9, 32, 8], [79.9, 32, 8], [96, 32, 8], [85.85, 44.2, 8], [86.15, 44.2, 8], [87.95, 46.0, 8]])
      const [sIntact, sHalo, sChar, sLip, sCavity, sDiagL, sDiagR, sDiagWall] = sphFront.samples
      const lum = (a) => 0.2126 * a[0] + 0.7152 * a[1] + 0.0722 * a[2]
      const neutralSteel = (a) => Math.max(a[0], a[1], a[2]) - Math.min(a[0], a[1], a[2]) < 0.12
      // Oblique 3/4 view looking across the sphere crater edge: probe the +X extruded torn-metal collar lip [111.8, 32, 8.2]
      // (which sits in front of the backing wall at z=16 and shades as bright sheared steel) plus recessed backing [96, 32, 14].
      const sphOblique = await probeAtWorld([42, 48, -90], [96, 32, 12],
        { live: { kinds: cSphere, size: cCoarse, origin: [0, 0, 0], scale: 0.25, revision: 1 } },
        [[111.8, 32, 8.2], [96, 32, 14]])
      const [sCollar, sOblBack] = sphOblique.samples
      const pickCarved = cSkin.pick(
        pose(cSkin, { live: { kinds: cSphere, size: cCoarse, origin: [0, 0, 0], scale: 0.25, revision: 1 } }),
        [96, 32, -85], [0, 0, 1], 200,
      )
      expect('sphere-carved mesh car renders distance-driven torn-metal/charred rim, continuous diagonals, 3D collar thickness, chassis backing, and matching pick (#1146)',
        sphFront.drawn.carvedCalls >= 2
        && sIntact.source === 'hero-solid' && sIntact.albedo[0] > 0.55 && sIntact.clearcoat.factor > 0.8
        && sHalo.source === 'hero-solid' && sHalo.clearcoat.factor < sIntact.clearcoat.factor - 0.15 && sHalo.clearcoat.factor > sChar.clearcoat.factor + 0.15
        && sChar.source === 'hero-solid' && lum(sChar.albedo) < lum(sIntact.albedo) * 0.65 && sChar.clearcoat.factor < 0.25 && sChar.roughness > sIntact.roughness + 0.15
        && sLip.source === 'hero-solid' && neutralSteel(sLip.albedo) && sLip.clearcoat.factor < 0.15 && lum(sLip.albedo) > lum(sChar.albedo) * 1.4
        && sCavity.source === 'hero-solid' && sCavity.hero?.layer === 7 && lum(sCavity.albedo) < 0.12
        && sDiagL.source === 'hero-solid' && sDiagR.source === 'hero-solid' && sDiagWall.source === 'hero-solid'
        && sDiagL.hero?.layer === 0 && sDiagR.hero?.layer === 0 && sDiagWall.hero?.layer === 0
        && sDiagL.clearcoat.factor < sIntact.clearcoat.factor - 0.10 && sDiagR.clearcoat.factor < sIntact.clearcoat.factor - 0.10
        && Math.abs(sDiagL.clearcoat.factor - sDiagR.clearcoat.factor) < 0.25 && Math.abs(lum(sDiagL.albedo) - lum(sDiagR.albedo)) < 0.12
        && sCollar.source === 'hero-solid' && sCollar.hero?.layer === 7 && lum(sCollar.albedo) > lum(sOblBack.albedo) * 1.4
        && sOblBack.source === 'hero-solid' && sOblBack.hero?.layer === 7 && lum(sOblBack.albedo) < 0.12
        && Boolean(pickCarved) && pickCarved.layer === 7,
        { drawn: sphFront.drawn, intact: { a: sIntact.albedo, r: sIntact.roughness, c: sIntact.clearcoat.factor },
          halo: { a: sHalo.albedo, r: sHalo.roughness, c: sHalo.clearcoat.factor },
          char: { a: sChar.albedo, r: sChar.roughness, c: sChar.clearcoat.factor },
          lip: { a: sLip.albedo, r: sLip.roughness, c: sLip.clearcoat.factor },
          cavity: { src: sCavity.source, hero: sCavity.hero, a: sCavity.albedo },
          diag: { l: { a: sDiagL.albedo, c: sDiagL.clearcoat.factor, l: sDiagL.hero?.layer }, r: { a: sDiagR.albedo, c: sDiagR.clearcoat.factor, l: sDiagR.hero?.layer }, wall: { l: sDiagWall.hero?.layer, a: sDiagWall.albedo } },
          oblique: { collar: { src: sCollar.source, hero: sCollar.hero, a: sCollar.albedo }, back: { src: sOblBack.source, hero: sOblBack.hero, a: sOblBack.albedo } },
          pickCarved })

      // Capsule laser trench (diag from (12,5,2.2) to (36,11,2.2), r=2.4; at cell x=24 -> rest x=98, carved y=6..10 = rest 24..44, rim y=11 = rest 44..48):
      // sample intact paint (x=28, y=50), torn steel lip (x=98, y=44.2), charred collar (x=98, y=45.2), outer halo (x=98, y=46.6), and trench backing (x=98, y=32).
      const capView = await probeAtWorld([98, 32, -95], [98, 32, 8],
        { live: { kinds: cCapsule, size: cCoarse, origin: [0, 0, 0], scale: 0.25, revision: 2 } },
        [[28, 50, 8], [98, 44.2, 8], [98, 45.2, 8], [98, 46.6, 8], [98, 32, 8]])
      const [kIntact, kLip, kChar, kHalo, kBack] = capView.samples
      expect('capsule-carved mesh car renders torn-metal lip, charred rim gradient around trench, and solid CUT_CORE chassis backing (#1146)',
        capView.drawn.carvedCalls >= 2
        && kIntact.source === 'hero-solid' && kIntact.albedo[0] > 0.55 && kIntact.clearcoat.factor > 0.8
        && kLip.source === 'hero-solid' && neutralSteel(kLip.albedo) && kLip.clearcoat.factor < 0.15
        && kChar.source === 'hero-solid' && lum(kChar.albedo) < lum(kIntact.albedo) * 0.65 && kChar.clearcoat.factor < 0.35
        && kHalo.source === 'hero-solid' && kHalo.clearcoat.factor > kChar.clearcoat.factor + 0.15 && kHalo.clearcoat.factor < kIntact.clearcoat.factor - 0.10
        && kBack.source === 'hero-solid' && kBack.hero?.layer === 7 && lum(kBack.albedo) < 0.12,
        { drawn: capView.drawn, intact: { a: kIntact.albedo, c: kIntact.clearcoat.factor },
          lip: { a: kLip.albedo, r: kLip.roughness, c: kLip.clearcoat.factor },
          char: { a: kChar.albedo, r: kChar.roughness, c: kChar.clearcoat.factor },
          halo: { a: kHalo.albedo, r: kHalo.roughness, c: kHalo.clearcoat.factor },
          back: { src: kBack.source, hero: kBack.hero, a: kBack.albedo } })

      // Pure planar Cleave cut keeps crisp uncharred paint right next to the plane and bright sheared CUT_CORE cap.
      const cPlaneOnly = cBase.slice()
      for (let y = 0; y < ch; y++) for (let z = 0; z < cd; z++) for (let x = 0; x < 14; x++) cPlaneOnly[cAt(x, y, z)] = 0
      const plView = await probeAtWorld([96, 32, -85], [96, 32, 8],
        { live: { kinds: cPlaneOnly, size: cCoarse, origin: [0, 0, 0], scale: 0.25, revision: 3 }, planes: [[1, 0, 0, -56]] },
        [[58, 32, 8], [40, 32, 8]])
      expect('pure planar Cleave cut stays crisp with uncharred paint beside the cut plane and zero false crater soot (#1146)',
        plView.drawn.carvedCalls >= 2
        && plView.samples[0].source === 'hero-solid' && plView.samples[0].albedo[0] > 0.55 && plView.samples[0].clearcoat.factor > 0.5
        && plView.samples[1].source === 'none',
        plView.samples.map((s) => ({ src: s.source, a: s.albedo, c: s.clearcoat?.factor })))
      cSkin.release()
    }

    // A 256 x 256 albedo-atlas cockpit sub-mesh: it samples its own block, stays drawn from the driver's seat
    // however far the pose's origin is (insideCabin beats maxDistCells), and a blast chars it like the shell.
    const albedoParent = await gpu.loadSkin('albedo-parent', 1, input)
    const mounted = async (id, blast) => {
      const skin = await gpu.loadSkin(id, 1, { descriptor: albedoDesc, baseline })
      if (blast) skin.heat.seedBlast(0)
      return { cell: 1, rot: [0,0,0,1], pos: [0,0,0], born: { com: [0,0,0], size },
        hero: { skin: albedoParent, subs: [{ sub: { slot: 'cockpit', id, visibility: 'cabin', maxDistCells: 40 }, skin }], original: {}, front: 0, planes: [] } }
    }
    const albedoAt = [[27.5, 12]]
    const far = [15, 9, -300]
    const drawSubs = (piece, lod, debug) => draw(heroSubMeshInstances(piece, [0,0,0], { eye: far, ...lod }), albedoAt, { debug })
    const cleanCab = await mounted('albedo-clean', false)
    const cleanMaterial = await drawSubs(cleanCab, { insideCabin: true }, 'material')
    const cleanBeauty = await drawSubs(cleanCab, { insideCabin: true }, 'beauty')
    const outsideFar = await drawSubs(cleanCab, {}, 'material')
    const burntCab = await mounted('albedo-burnt', true)
    const burntBeauty = await drawSubs(burntCab, { insideCabin: true }, 'beauty')
    const luma = (c) => .2126*c[0] + .7152*c[1] + .0722*c[2]
    const expectedAlbedo = albedoSrgb.map((v) => (v / 255) ** 2.2)
    const albedoSkin = cleanCab.hero.subs[0].skin
    expect('a 256 x 256 albedo-atlas sub-mesh uploads its full mip chain and samples its own texel block',
      albedoSkin.bytes.atlas > 256*256*4 && vector(cleanMaterial.col[0], [...expectedAlbedo, 1], .02),
      { atlasBytes: albedoSkin.bytes.atlas, col: cleanMaterial.col[0], expectedAlbedo })
    expect('insideCabin keeps a cabin sub-mesh drawn beyond its maxDistCells; outside, the same distance hides it',
      !isBg(cleanMaterial.col[0]) && isBg(outsideFar.col[0]), { inside: cleanMaterial.col[0], outside: outsideFar.col[0] })
    expect('seedBlast chars a mounted albedo-atlas sub-mesh to soot (luma falls below a third)',
      !isBg(burntBeauty.col[0]) && luma(burntBeauty.col[0]) < luma(cleanBeauty.col[0]) / 3,
      { clean: cleanBeauty.col[0], burnt: burntBeauty.col[0], heat: burntCab.hero.subs[0].skin.heat.at([27.5, 12, 2]) })
    releaseWornHero(cleanCab.hero)
    burntCab.hero.subs[0].skin.release()

    if (real) {
      const fine = real.looks?.[0]
      if (!fine?.runs || !fine?.size) throw new Error('Reviewed asset needs a primary fine record')
      const recordKinds = unrun(fine.runs, fine.size.reduce((n,v)=>n*v,1), fine.palette)
      const model = await gpu.loadSkin('baked',1,{descriptor:real.heroMesh,baseline:{size:fine.size,kinds:recordKinds},charts:real.heroCharts})
      expect('reviewed HMS1 real archetype uploads',model.bytes.vertices>100000,model.bytes)
      const body = await (await fetch(real.heroMesh.url)).arrayBuffer()
      const packed = new DataView(body)
      const vertexStart = 32+packed.getUint32(16,true)*16
      const indexStart = vertexStart+packed.getUint32(8,true)*20
      const surface = heroSurfaceOccupancy({size:fine.size,kinds:recordKinds})
      function packedCorner(i) {
        const o = vertexStart+packed.getUint16(indexStart+2*i,true)*20
        let x=packed.getInt16(o+8,true)/32767, y=packed.getInt16(o+10,true)/32767
        const z=1-Math.abs(x)-Math.abs(y)
        if (z<0) [x,y]=[(1-Math.abs(y))*Math.sign(x||1),(1-Math.abs(x))*Math.sign(y||1)]
        const len=Math.hypot(x,y,z)
        return { p:[0,2,4].map(k=>packed.getFloat16(o+k,true)), n:[x/len,y/len,z/len], layer:packed.getUint8(o+16), part:packed.getUint8(o+19) }
      }
      function hasSupport(p) {
        const [cx,cy,cz] = p.map(Math.floor), [sx,sy,sz] = fine.size
        for (let y=cy-1;y<=cy+1;y++) for (let z=cz-1;z<=cz+1;z++) for (let x=cx-1;x<=cx+1;x++) {
          if (x>=0&&y>=0&&z>=0&&x<sx&&y<sy&&z<sz&&surface[flatten([x,y,z],fine.size)]) return true
        }
        return false
      }
      const counts = new Uint32Array(7), misses = new Uint32Array(7), examples = []
      for (let i=0;i<packed.getUint32(12,true);i+=3) {
        const [a,b,c]=[0,1,2].map(k=>packedCorner(i+k))
        if (a.part === 9) continue // ENGINE_BAY uses direct own-cell occupancy, not exterior backing.
        const len=(v,w)=>Math.hypot(...v.map((n,j)=>n-w[j]))
        const steps=Math.max(1,Math.ceil(Math.max(len(a.p,b.p),len(b.p,c.p),len(c.p,a.p))*2))
        for(let j=0;j<=steps;j++) for(let k=0;j+k<=steps;k++) {
          const interp=key=>a[key].map((n,t)=>n+(b[key][t]-n)*j/steps+(c[key][t]-n)*k/steps)
          const p=interp('p')
          counts[a.layer]++
          if (hasSupport(p)) continue
          const n=interp('n')
          if ((a.layer===0||a.layer===2||a.layer===3||a.layer===4||a.layer===5) && HERO_BACKING_OFFSETS.some(t=>hasSupport(p.map((x,k)=>x+n[k]*t)))) continue
          if (a.layer===5 && hasSupport(p.map((x,k)=>x+HERO_COWL_BACKING[k]))) continue
          misses[a.layer]++
          if (examples.length < 8) examples.push({p,n,layer:a.layer})
        }
      }
      expect('reviewed exterior, frit and cabin backing cover every sampled triangle',misses.every(n=>n===0),{counts:[...counts],misses:[...misses],examples})
      const { camera, viewProjection } = await import('/probe/gpu.ts')
      const cameraSize = [768,384]
      const eye = [252,79,-105]
      const cam = camera(eye,[98,34,46],38)
      const realView = { eye, vp:viewProjection(cam,2,1,550), mirrored:false }
      const opts = { size:cameraSize,view:realView,silhouette:true,debug:'material',colourOnly:true }
      const a = await draw([pose(model)],[outside],opts)
      const b = await draw([pose(model,{deform:realDentState})],[outside],opts)
      const changed = a.silhouette.reduce((n,v,i)=>n+Number(v!==b.silhouette[i]),0)
      expect('reviewed crashed-fl moves the silhouette in neutral material shading',changed>40,changed)
      model.release()
    }
    const dying = await gpu.loadSkin('lost',1,input)
    query.destroy(); knobs.destroy(); tubeLights.destroy()
    const validation = await device.popErrorScope()
    expect('offscreen renderer has zero WebGPU validation errors',!validation && !errors.length,[validation?.message,...errors])
    device.destroy()
    await device.lost
    expect('device loss clears skin cache',heroCacheStats(device).length===0,heroCacheStats(device))
    const nextDevice = await (await navigator.gpu.requestAdapter()).requestDevice()
    const nextRenderer = await createHeroRenderer(nextDevice)
    const rebuilt = await nextRenderer.loadSkin('lost',2,input)
    expect('replacement device rebuilds the archetype from the descriptor',rebuilt.bytes.total===dying.bytes.total,rebuilt.bytes)
    nextRenderer.destroy()
    expect('explicit teardown leaves no archetype',heroCacheStats(nextDevice).length===0)
    nextDevice.destroy()
    return report

  }, { desc: descriptor(hms,'/hero-fixture.hms'), partsDesc: descriptor(partMesh,'/hero-parts.hms'), badPartDesc: descriptor(badPartMesh,'/hero-bad-part.hms'), subDesc: descriptor(subMesh,'/hero-sub.hms'), albedoDesc: descriptor(albedoMesh,'/hero-albedo.hms'), lod1Desc: descriptor(lod1Mesh,'/hero-lod1.hms'), polygonWsDesc: descriptor(polygonWsMesh,'/hero-polygon-ws.hms'), carveCarDesc: descriptor(carveCarMesh,'/hero-carve-car.hms'), albedoSrgb: ALBEDO_SRGB, coverDesc: descriptor(coverMesh,'/hero-cover.hms'), coverQuads, coverCentres, real: realRecord && { ...realRecord, heroMesh: descriptor(realBytes,'/hero-baked.hms') }, realDent, rearLampLefts })
  for (const { name, passed, evidence } of results) {
    const measure = !passed || /real archetype|sampled triangle|crashed-fl/.test(name)
    check(passed,measure ? name+' '+JSON.stringify(evidence) : name)
  }
  console.log(`  ${results.filter(r=>r.passed).length}/${results.length} passed`)
  assert.ok(results.length >= 20)
} catch (error) {
  check(false,String(error))
} finally {
  await finish('hero-render')
}
