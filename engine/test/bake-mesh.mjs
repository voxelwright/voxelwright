// Automated regression checks for the #262 true-surface mesh baker (`core/src/bake.rs`, `page/fine.ts`,
// `page/fine-core.ts`, `page/wheels.ts`, `sf/bake-mesh.mjs`).
//
// Builds a synthetic textured car GLB in memory (including a 90° X Blender-to-glTF node rotation, embedded PNG
// baseColor and metallicRoughness textures, sloped windscreen with a painted fake steering-wheel blob inside it,
// tyres, headlamps, and tail lamps) and verifies every stage of the pipeline with zero external file dependencies:
//   1. GLB parsing + node transform + PNG texture decoding (`readGlb`)
//   2. Rust/Wasm true-surface bake (`wasmBakeMesh`) + 5-view rasterization (`wasmBakeRasterViews`)
//   3. Base64 delta-LEB128 surface round-trip (`encodeSurface` / `decodeSurface`)
//   4. Baked-surface mesher injection + carved-cell fallback (`facesWithSmooth` + `carveWheelWells`)
//   5. Complete `bakeGlbToCar` output: clear windscreen sightline from driver `eye` (no opaque venetian-blind
//      lining slats behind sloped glass), alpha=0 on painted body panels, crimson brake lamps, white repaint
//      variant preservation, `per = 8` interior cabin, 4-foot motor, and coarse LODs.

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { decodeSurface, encodeSurface, facesWithSmooth } from '../page/fine.ts'
import { fineCoreStatus, wasmFacesWithSmooth } from '../page/fine-core.ts'
import { carveWheelWells } from '../page/wheels.ts'
import { bakeGlbToCar, readGlb } from '../sf/bake-mesh.mjs'
import { DETAIL_SIZE, readPng, writePng } from '../sf/detail.mjs'

/** Packs a triangle mesh + PNG baseColor + PNG metallicRoughness + 90° X node rotation into a valid GLB v2 buffer. */
function makeSyntheticCarGlb({ darkCharcoal = false, withBadge = false } = {}) {
  // Build a simple car-shaped watertight box-and-greenhouse mesh in Blender Z-up coordinates (rotated +90° around X
  // by the glTF node transform so glTF Y-up puts +Y up, +X front, Z across!).
  // Car body in glTF Y-up: x in [-2.3, 2.3], y in [0.0, 1.44], z in [-0.92, 0.92].
  // Lower body: x in [-2.3, 2.3], y in [0.18, 0.86], z in [-0.90, 0.90]
  // Greenhouse (sloped front/rear): bottom x in [-1.5, 1.1] at y=0.86, top x in [-1.0, 0.4] at y=1.44, z in [-0.72, 0.72]
  // Four wheel cylinders/boxes touching y = 0 at x = ±1.35, z = ±0.88.
  const pos = []
  const uvs = []
  const idx = []

  // Convert glTF Y-up (x, y, z) into pre-rotation Blender Z-up (x, z, -y) so rotating +90° around X restores (x, y, z)!
  const pushV = (x, y, z, u, v) => {
    const vi = pos.length / 3
    pos.push(x, z, -y)
    uvs.push(u, v)
    return vi
  }
  const UV = {
    paint: [0.05, 0.05, 0.20, 0.40],
    glass: [0.29, 0.05, 0.45, 0.40],
    tyre: [0.55, 0.05, 0.70, 0.40],
    hlamp: [0.80, 0.05, 0.95, 0.40],
    tlamp: [0.05, 0.55, 0.20, 0.90],
    badge: [0.55, 0.55, 0.70, 0.90],
  }
  const addQuad = (a, b, c, d, region) => {
    const [u0, v0, u1, v1] = UV[region]
    const i0 = pushV(a[0], a[1], a[2], u0, v0)
    const i1 = pushV(b[0], b[1], b[2], u1, v0)
    const i2 = pushV(c[0], c[1], c[2], u1, v1)
    const i3 = pushV(d[0], d[1], d[2], u0, v1)
    idx.push(i0, i1, i2, i0, i2, i3)
  }
  const addBox = (x0, x1, y0, y1, z0, z1, mats) => {
    const m = typeof mats === 'string' ? { px: mats, nx: mats, py: mats, ny: mats, pz: mats, nz: mats } : mats
    addQuad([x0, y0, z0], [x0, y1, z0], [x1, y1, z0], [x1, y0, z0], m.nz) // -Z
    addQuad([x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1], m.pz) // +Z
    addQuad([x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [x0, y0, z1], m.ny) // -Y
    addQuad([x0, y1, z1], [x1, y1, z1], [x1, y1, z0], [x0, y1, z0], m.py) // +Y
    addQuad([x0, y0, z0], [x0, y0, z1], [x0, y1, z1], [x0, y1, z0], m.nx) // -X
    addQuad([x1, y0, z1], [x1, y0, z0], [x1, y1, z0], [x1, y1, z1], m.px) // +X
  }

  // Lower chassis body
  addBox(-2.3, 2.3, 0.20, 0.86, -0.90, 0.90, 'paint')
  // Sloped greenhouse trapezoid (glass on windscreen, rear glass, side windows; paint on roof rails)
  const gx0 = darkCharcoal ? -2.08 : -1.55, gx1 = 1.15, tx0 = darkCharcoal ? -1.65 : -0.95, tx1 = 0.35
  const gy0 = 0.84, gy1 = 1.44, gz0 = -0.78, gz1 = 0.78, tz0 = -0.64, tz1 = 0.64
  addQuad([gx1, gy0, gz1], [gx1, gy0, gz0], [tx1, gy1, tz0], [tx1, gy1, tz1], 'glass') // +X sloped windscreen
  addQuad([gx0, gy0, gz0], [gx0, gy0, gz1], [tx0, gy1, tz1], [tx0, gy1, tz0], 'glass') // -X sloped rear glass
  addQuad([gx0, gy0, gz1], [gx1, gy0, gz1], [tx1, gy1, tz1], [tx0, gy1, tz1], 'glass') // +Z right window
  addQuad([gx1, gy0, gz0], [gx0, gy0, gz0], [tx0, gy1, tz0], [tx1, gy1, tz0], 'glass') // -Z left window
  addQuad([tx0, gy1, tz1], [tx1, gy1, tz1], [tx1, gy1, tz0], [tx0, gy1, tz0], 'paint') // +Y roof
  // Four wheels touching y = 0
  for (const wx of [-1.35, 1.35]) {
    for (const wz of [-0.82, 0.82]) {
      addBox(wx - 0.34, wx + 0.34, 0.0, 0.68, wz - 0.14, wz + 0.14, 'tyre')
    }
  }
  // Front headlights (+X outer) and rear tail lamps (-X outer)
  for (const lz of [-0.62, 0.62]) {
    addBox(2.24, 2.33, 0.62, 0.80, lz - 0.16, lz + 0.16, 'hlamp')
    addBox(-2.33, -2.24, 0.66, 0.82, lz - 0.16, lz + 0.16, 'tlamp')
  }
  if (withBadge) {
    // Centered OEM badges on nose (+X), hood (+Y), and trunk (-X) to test Mode B badge erasure & fictional replacement.
    addQuad([2.31, 0.66, 0.08], [2.31, 0.66, -0.08], [2.31, 0.78, -0.08], [2.31, 0.78, 0.08], 'badge')
    addQuad([1.92, 0.87, 0.08], [2.10, 0.87, 0.08], [2.10, 0.87, -0.08], [1.92, 0.87, -0.08], 'badge')
    addQuad([-2.31, 0.68, -0.08], [-2.31, 0.68, 0.08], [-2.31, 0.80, 0.08], [-2.31, 0.80, -0.08], 'badge')
  }

  // Paint 256x256 baseColor and metallicRoughness PNGs.
  const TW = 256, TH = 256
  const baseRgba = new Uint8Array(TW * TH * 4)
  const mrRgba = new Uint8Array(TW * TH * 4)
  const fillRect = (u0, v0, u1, v1, rgb, rough, metal) => {
    for (let y = Math.floor(v0 * TH); y < Math.ceil(v1 * TH); y++) {
      for (let x = Math.floor(u0 * TW); x < Math.ceil(u1 * TW); x++) {
        const o = (y * TW + x) * 4
        baseRgba[o] = rgb[0]; baseRgba[o + 1] = rgb[1]; baseRgba[o + 2] = rgb[2]; baseRgba[o + 3] = 255
        mrRgba[o] = 255; mrRgba[o + 1] = rough; mrRgba[o + 2] = metal; mrRgba[o + 3] = 255
      }
    }
  }
  if (darkCharcoal) {
    fillRect(0, 0, 1, 1, [60, 63, 71], 48, 9)
    fillRect(0.25, 0.0, 0.50, 0.50, [41, 54, 54], 18, 2)
  } else {
    fillRect(0, 0, 1, 1, [180, 10, 42], 34, 105)
    fillRect(0.25, 0.0, 0.50, 0.50, [188, 188, 186], 45, 50)
  }
  // Paint a dark fake steering wheel blob inside the glass UV patch to verify `swallowInsideGlass` eliminates it!
  fillRect(0.35, 0.18, 0.40, 0.28, [22, 22, 24], 165, 30)
  fillRect(0.50, 0.0, 0.75, 0.50, [36, 36, 36], 170, 30)
  fillRect(0.75, 0.0, 1.00, 0.50, [180, 190, 210], 65, 60)
  fillRect(0.50, 0.50, 0.75, 1.00, [16, 16, 20], 140, 40)
  fillRect(0.00, 0.50, 0.25, 1.00, [175, 175, 175], 40, 55)

  const basePng = writePng(TW, TH, baseRgba)
  const mrPng = writePng(TW, TH, mrRgba)
  const posF32 = Float32Array.from(pos)
  const uvF32 = Float32Array.from(uvs)
  const idxU32 = Uint32Array.from(idx)

  const pad4 = (b) => { const rem = b.length & 3; return rem ? Buffer.concat([b, Buffer.alloc(4 - rem)]) : b }
  const bPos = pad4(Buffer.from(posF32.buffer))
  const bUv = pad4(Buffer.from(uvF32.buffer))
  const bIdx = pad4(Buffer.from(idxU32.buffer))
  const bBase = pad4(basePng)
  const bMr = pad4(mrPng)

  let off = 0
  const views = []
  for (const buf of [bPos, bUv, bIdx, bBase, bMr]) { views.push({ buffer: 0, byteOffset: off, byteLength: buf.length }); off += buf.length }
  const binBuf = Buffer.concat([bPos, bUv, bIdx, bBase, bMr])

  const gltf = {
    asset: { version: '2.0' },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0, rotation: [Math.SQRT1_2, 0, 0, Math.SQRT1_2] }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0, TEXCOORD_0: 1 }, indices: 2, material: 0 }] }],
    materials: [{ pbrMetallicRoughness: { baseColorTexture: { index: 0 }, metallicRoughnessTexture: { index: 1 } } }],
    textures: [{ source: 0 }, { source: 1 }],
    images: [{ bufferView: 3, mimeType: 'image/png' }, { bufferView: 4, mimeType: 'image/png' }],
    buffers: [{ byteLength: binBuf.length }],
    bufferViews: views,
    accessors: [
      { bufferView: 0, componentType: 5126, count: posF32.length / 3, type: 'VEC3' },
      { bufferView: 1, componentType: 5126, count: uvF32.length / 2, type: 'VEC2' },
      { bufferView: 2, componentType: 5125, count: idxU32.length, type: 'SCALAR' },
    ],
  }
  let jsonBuf = Buffer.from(JSON.stringify(gltf), 'utf8')
  const jRem = jsonBuf.length & 3
  if (jRem) jsonBuf = Buffer.concat([jsonBuf, Buffer.from(' '.repeat(4 - jRem))])
  const totalLen = 12 + 8 + jsonBuf.length + 8 + binBuf.length
  const out = Buffer.alloc(totalLen)
  out.writeUInt32LE(0x46546c67, 0)
  out.writeUInt32LE(2, 4)
  out.writeUInt32LE(totalLen, 8)
  out.writeUInt32LE(jsonBuf.length, 12)
  out.writeUInt32LE(0x4e4f534a, 16)
  jsonBuf.copy(out, 20)
  const binOff = 20 + jsonBuf.length
  out.writeUInt32LE(binBuf.length, binOff)
  out.writeUInt32LE(0x004e4942, binOff + 4)
  binBuf.copy(out, binOff + 8)
  return out
}

function unrun(runs, palette, n) {
  const bytes = Buffer.from(runs, 'base64'), cells = new Uint16Array(n)
  let i = 0, at = 0
  const leb = () => { let v = 0, s = 1, b; do { b = bytes[i++]; v += (b & 127) * s; s *= 128 } while (b & 128); return v }
  while (i < bytes.length) { const count = leb(), which = leb(); cells.fill(palette[which], at, at + count); at += count }
  return cells
}

const tmp = mkdtempSync(join(tmpdir(), 'vw-bake-mesh-'))
try {
  const glbBytes = makeSyntheticCarGlb()
  const glbPath = join(tmp, 'synth-car.glb')
  writeFileSync(glbPath, glbBytes)

  // 1. GLB reader + node transform check
  const parsed = readGlb(glbBytes)
  assert.ok(parsed.verts.length > 0 && parsed.indices.length > 0, 'GLB mesh decoded')
  assert.ok(parsed.baseTex && parsed.baseTex.width === 256, 'embedded baseColor PNG decoded')
  assert.ok(parsed.mrTex && parsed.mrTex.width === 256, 'embedded metallicRoughness PNG decoded')
  let minY = Infinity, maxY = -Infinity
  for (let i = 1; i < parsed.verts.length; i += 3) { minY = Math.min(minY, parsed.verts[i]); maxY = Math.max(maxY, parsed.verts[i]) }
  assert.ok(Math.abs(minY - 0) < 0.01 && Math.abs(maxY - 1.44) < 0.01, `node rotation applied cleanly: y in [${minY}, ${maxY}]`)
  console.log('  ok   readGlb decodes GLB v2 geometry, node TRS rotation, and embedded PNG textures')

  // 2. Full bakeGlbToCar pipeline check
  const { record, stats } = bakeGlbToCar({
    glbPath,
    id: 'synth-car',
    name: 'Synthetic Baked Car',
    long: 120,
    pad: 2,
    fitTall: 1.44 / 4.6,
    fitWide: 1.80 / 4.6,
    cabin: 'saloon',
  })
  assert.equal(fineCoreStatus().mode, 'wasm', 'bake ran in Rust/Wasm core')
  assert.equal(stats.metrics.leaky, false, 'baked shell is watertight (not leaky)')
  assert.ok(stats.metrics.sidesAlike >= 0.99, `sides symmetric (${stats.metrics.sidesAlike})`)
  assert.ok(stats.surfaceCorners > 5000, `baked surface has corners (${stats.surfaceCorners})`)
  assert.equal(record.motor.feet.length, 4, '4-foot vehicle motor constructed')
  assert.ok(record.looks.length >= 4, 'outside (per=4), cabin (per=8), and coarse LODs (per=2, 1) present')
  assert.equal(record.looks[0].per, 4, 'outside look is per=4')
  assert.equal(record.looks[1].per, 8, 'interior cabin look is per=8')
  assert.ok(typeof record.looks[0].surface === 'string' && record.looks[0].surface.length > 100, 'encoded baked surface stored on looks[0]')
  console.log(`  ok   bakeGlbToCar produced watertight ${stats.size.join('x')} car in ${stats.ms} ms (${stats.surfaceCorners} surface corners, ${stats.cabinCells} cabin cells)`)

  // 3. Base64 delta-LEB128 surface round-trip + baked mesher + carved-cell fallback
  const outsideLook = record.looks[0]
  const [w, h, d] = outsideLook.size
  const outsideKinds = unrun(outsideLook.runs, outsideLook.palette, w * h * d)
  const decodedSurface = decodeSurface(outsideLook.surface)
  assert.ok(decodedSurface && decodedSurface.length === stats.surfaceCorners * 2, 'surface decoded cleanly')
  assert.equal(encodeSurface(decodedSurface), outsideLook.surface, 'surface base64 round-trip is bit-exact')

  const wasmMeshed = wasmFacesWithSmooth(outsideKinds, outsideLook.size, 5, decodedSurface)
  assert.ok(wasmMeshed && wasmMeshed.faces.length > 0, 'Wasm mesher accepted baked surface')
  assert.equal(wasmMeshed.smooth.length, wasmMeshed.faces.length * 2, '4 smooth words per face (2 face words each)')

  const carved = carveWheelWells(outsideKinds, outsideLook.size, 4, [0, 0, 0], record.motor, record.size, decodedSurface)
  assert.ok(carved && carved.surface && carved.surface.length < decodedSurface.length, 'carveWheelWells stripped baked surface words on carved wheel cells')
  const carvedMeshed = facesWithSmooth(carved.kinds, outsideLook.size, 5, carved.surface)
  assert.ok(carvedMeshed.faces.length > 0 && carvedMeshed.smooth.length === carvedMeshed.faces.length * 2, 'baked + carved fallback meshed cleanly')
  console.log(`  ok   surface round-trip, Wasm baked mesher (${wasmMeshed.faces.length / 2} faces), and carved-well fallback`)

  // 4. Regression check: crystal-clear windscreen sightline from driver `eye` (zero opaque LINING slats behind sloped GLASS!)
  const [ex, ey, ez] = record.eye.map((v) => Math.round(v * 4))
  let hitGlass = false, hitOpaqueBeforeGlass = false
  for (let x = ex + 4; x < w; x++) {
    const k = outsideKinds[(ey * d + ez) * w + x]
    if (!k) continue
    if ((k & 15) === 11) { hitGlass = true; break }
    hitOpaqueBeforeGlass = true; break
  }
  assert.ok(hitGlass && !hitOpaqueBeforeGlass, `forward sightline from eye (${ex},${ey},${ez}) must hit GLASS with zero opaque backing slats (hitGlass=${hitGlass}, hitOpaque=${hitOpaqueBeforeGlass})`)
  console.log('  ok   driver eye forward sightline clears sloped windscreen with zero opaque lining backing')

  // 4b. Regression check: uniform sloped-windscreen glass tint (zero alternating dark roof-step Venetian-blind slats!)
  const midZ = d >> 1
  let wsGlass = 0, wsUniform = 0, wsBlackStripe = 0
  for (let y = Math.floor(h * 0.55); y < h - 3; y++) {
    for (let z = midZ - 4; z <= midZ + 4; z++) {
      for (let x = Math.floor(w * 0.55); x < w - 4; x++) {
        const k = outsideKinds[(y * d + z) * w + x]
        if ((k & 15) !== 11) continue
        wsGlass++
        const ci = (k >> 8) & 255
        if (ci === 11) wsUniform++
        if (ci === 15) wsBlackStripe++
      }
    }
  }
  assert.ok(wsGlass >= 40 && wsBlackStripe === 0 && wsUniform >= wsGlass * 0.90, `sloped windscreen glass must be uniformly tinted with zero dark roof-step stripes (wsGlass=${wsGlass}, uniform=${wsUniform}, blackStripes=${wsBlackStripe})`)
  // Regression check: zero uncolored bake.rs placeholder voxels (MAT_STEEL | (5 << 8) = 1420) left on mirror undersides or seams!
  let placeholderLeft = 0
  for (let i = 0; i < outsideKinds.length; i++) if (outsideKinds[i] === (12 | (5 << 8))) placeholderLeft++
  assert.equal(placeholderLeft, 0, `zero uncolored bake.rs placeholder cells (1420) may survive rebase (found ${placeholderLeft})`)

  // 4c. Regression check: per=8 interior cabin carries analytical smooth `surface` for steering wheel & display
  const cabinLook = record.looks[1]
  assert.ok(typeof cabinLook.surface === 'string' && cabinLook.surface.length > 50, 'cabin look[1] carries analytical smooth surface')
  const decodedCabSurf = decodeSurface(cabinLook.surface)
  assert.ok(decodedCabSurf && decodedCabSurf.length >= 1000, `cabin surface has smooth hero corners (${decodedCabSurf?.length / 2})`)
  assert.equal(encodeSurface(decodedCabSurf), cabinLook.surface, 'cabin surface base64 round-trip is bit-exact')
  const [cw, ch, cd] = cabinLook.size
  const cabinKinds = unrun(cabinLook.runs, cabinLook.palette, cw * ch * cd)
  const cabMeshed = wasmFacesWithSmooth(cabinKinds, cabinLook.size, 5, decodedCabSurf)
  assert.ok(cabMeshed && cabMeshed.faces.length > 0 && cabMeshed.smooth.length === cabMeshed.faces.length * 2, 'cabin baked surface meshes cleanly in Wasm')
  console.log(`  ok   uniform windscreen tint (${wsUniform}/${wsGlass}, 0 dark stripes) and cabin smooth surface (${decodedCabSurf.length / 2} corners)`)

  // 5. Detail atlas contract: alpha=0 on painted doors, crimson brake lamps, white repaint preservation
  assert.ok(record.detail?.png, 'detail atlas PNG attached')
  const atlas = readPng(Buffer.from(record.detail.png, 'base64'))
  assert.deepEqual([atlas.width, atlas.height], DETAIL_SIZE, 'detail atlas matches DETAIL_SIZE')
  // Right view slot at (0, 0): mid-door paint region must have alpha = 0 so real-time WebGPU clear coat & repaints work!
  let doorPx = 0, doorTransparent = 0
  for (let y = Math.floor(h * 0.30 * 4); y < Math.floor(h * 0.48 * 4); y++) {
    for (let x = Math.floor(w * 0.38 * 4); x < Math.floor(w * 0.62 * 4); x++) {
      doorPx++
      if (atlas.data[(y * atlas.width + x) * 4 + 3] === 0) doorTransparent++
    }
  }
  assert.ok(doorTransparent > doorPx * 0.90, `painted door texels must be transparent (alpha=0) for clear coat/repaints: ${doorTransparent}/${doorPx}`)

  // Rear view slot at (1032, 328): lit rear brake-lamp texels must be crimson red (R > 160, R > G * 3), never white!
  let rearLampPx = 0, rearCrimsonPx = 0
  for (let cy = 0; cy < h; cy++) for (let cx = 0; cx < d; cx++) {
    const lo = ((656 + 328 / 4 + cy) * atlas.width + 1032 + 1032 / 4 + cx) * 4
    if (atlas.data[lo] < 180) continue
    const ao = ((328 + cy * 4 + 2) * atlas.width + 1032 + cx * 4 + 2) * 4
    if (atlas.data[ao + 3] < 128) continue
    rearLampPx++
    if (atlas.data[ao] > 160 && atlas.data[ao] > atlas.data[ao + 1] * 3) rearCrimsonPx++
  }
  assert.ok(rearLampPx > 0 && rearCrimsonPx >= rearLampPx * 0.85, `rear brake lamps must be crimson red (not white): ${rearCrimsonPx}/${rearLampPx}`)

  // Repaint variant check: `white` changes paint palette entry without touching glass/lamp/trim
  const whiteVar = record.variants.find((v) => v.name === 'white')
  assert.ok(whiteVar, 'white repaint variant exists')
  let paintChanged = 0
  for (let i = 0; i < outsideLook.palette.length; i++) {
    if (outsideLook.roles[i] === 'paint') {
      assert.notEqual(whiteVar.looks[0][i], outsideLook.palette[i], 'white repaint updates paint entry')
      paintChanged++
    } else {
      assert.equal(whiteVar.looks[0][i], outsideLook.palette[i], `white repaint preserves non-paint role ${outsideLook.roles[i]}`)
    }
  }
  assert.ok(paintChanged >= 1, 'at least one paint palette entry repainted')
  console.log(`  ok   detail atlas (door alpha=0 ${doorTransparent}/${doorPx}, crimson rear lamps ${rearCrimsonPx}/${rearLampPx}) and white repaint`)

  // 6. Regression check: dark-charcoal low-metal SUV GLB classifies smoked windshield, side, and far-rear hatch glass
  //    as GLASS (not opaque PAINT), and Mode B badge replacement erases source emblems / stamps Richter roundels (#262, #569).
  const suvGlbPath = join(tmp, 'synth-dark-suv.glb')
  writeFileSync(suvGlbPath, makeSyntheticCarGlb({ darkCharcoal: true, withBadge: true }))
  const darkBaked = bakeGlbToCar({
    glbPath: suvGlbPath,
    id: 'suv',
    name: 'Richter K3',
    long: 120,
    pad: 2,
    fitTall: 1.44 / 4.6,
    fitWide: 1.80 / 4.6,
    cabin: 'suv',
    panoramicRoof: false,
    brand: 'richter',
    badges: true,
  })
  const darkOutside = darkBaked.record.looks[0]
  const [dw, dh, dd] = darkOutside.size
  const darkKinds = unrun(darkOutside.runs, darkOutside.palette, dw * dh * dd)
  let darkGlass = 0, rearHatchGlass = 0
  for (let y = 0; y < dh; y++) for (let z = 0; z < dd; z++) for (let x = 0; x < dw; x++) {
    if ((darkKinds[(y * dd + z) * dw + x] & 15) === 11) {
      darkGlass++
      if (x < dw * 0.20) rearHatchGlass++
    }
  }
  assert.ok(darkGlass >= 250, `dark-charcoal low-metal GLB must classify smoked windows as GLASS (got ${darkGlass})`)
  assert.ok(rearHatchGlass >= 30, `far-rear SUV hatch glass must classify as GLASS in top+rear views (got ${rearHatchGlass})`)
  // Verify Richter crimson/cobalt badge pixels stamped onto front/rear/top slots vs erased with badges:false.
  const darkAtlas = readPng(Buffer.from(darkBaked.record.detail.png, 'base64'))
  const noBadgeBaked = bakeGlbToCar({
    glbPath: suvGlbPath,
    id: 'suv',
    name: 'Richter K3',
    long: 120,
    pad: 2,
    fitTall: 1.44 / 4.6,
    fitWide: 1.80 / 4.6,
    cabin: 'suv',
    panoramicRoof: false,
    brand: 'richter',
    badges: false,
  })
  const noBadgeAtlas = readPng(Buffer.from(noBadgeBaked.record.detail.png, 'base64'))
  let badgeRedBlue = 0, badgeDiff = 0
  for (const [sx, sy, vw, vh] of [[1032, 0, dd * 4, dh * 4], [1032, 328, dd * 4, dh * 4], [0, 656, dw * 4, dd * 4]]) {
    for (let py = 0; py < vh; py++) for (let px = 0; px < vw; px++) {
      const o = ((sy + py) * darkAtlas.width + sx + px) * 4
      if (darkAtlas.data[o + 3] > 180 && noBadgeAtlas.data[o + 3] < 40) {
        badgeDiff++
        const r = darkAtlas.data[o], g = darkAtlas.data[o + 1], b = darkAtlas.data[o + 2]
        if ((r > 110 && r > g * 1.8) || (b > 110 && b > r * 1.4)) badgeRedBlue++
      }
    }
  }
  assert.ok(badgeDiff >= 150 && badgeRedBlue >= 40, `Mode B Richter badge must replace source emblem with crimson/cobalt roundel (diff=${badgeDiff}, redBlue=${badgeRedBlue})`)
  console.log(`  ok   dark-charcoal Mode B glass (${darkGlass} cells, ${rearHatchGlass} rear hatch) and Richter badge stamping (${badgeDiff} px, ${badgeRedBlue} crimson/cobalt)`)
  console.log('bake-mesh: ok')
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
