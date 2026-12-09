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
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { decodeSurface, encodeSurface, facesWithSmooth } from '../page/fine.ts'
import { describeCoreFailure, fineCoreStatus, getFineCore, wasmBakeMesh, wasmFacesWithSmooth } from '../page/fine-core.ts'
import { carveWheelWells } from '../page/wheels.ts'
import { SUSPENSION_SAG } from '../page/wheel-spec.ts'
import { GLASS, LAMP, NONE, PAINT, TRIM, bakeGlbToCar, readGlb } from '../sf/bake-mesh.mjs'
import { readWheelManifest } from '../sf/wheel-manifest.mjs'
import { DETAIL_SIZE, readPng, writePng } from '../sf/detail.mjs'

/** Packs a triangle mesh + PNG baseColor + PNG metallicRoughness + 90° X node rotation into a valid GLB v2 buffer. */
function makeSyntheticCarGlb({ darkCharcoal = false, withBadge = false, clusters = false, wells = false } = {}) {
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
    pillar: [0.27, 0.55, 0.45, 0.68],
    rail: [0.27, 0.78, 0.45, 0.90],
    rocker: [0.77, 0.55, 0.95, 0.68],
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

  // Lower chassis body (or, with `wells`, one cut by two empty arches over where the wheels go, and no wheels: a
  // generated body that comes with a wheel manifest, #961)
  if (wells) {
    for (const [x0, x1] of [[-2.3, -1.75], [-0.95, 0.95], [1.75, 2.3]]) addBox(x0, x1, 0.20, 0.86, -0.90, 0.90, 'paint')
    for (const [x0, x1] of [[-1.75, -0.95], [0.95, 1.75]]) addBox(x0, x1, 0.70, 0.86, -0.90, 0.90, 'paint')
  } else addBox(-2.3, 2.3, 0.20, 0.86, -0.90, 0.90, 'paint')
  // Sloped greenhouse trapezoid (glass on windscreen, rear glass, side windows; paint on roof rails)
  const gx0 = darkCharcoal ? -2.08 : -1.55, gx1 = 1.15, tx0 = darkCharcoal ? -1.65 : -0.95, tx1 = 0.35
  const gy0 = 0.84, gy1 = 1.44, gz0 = -0.78, gz1 = 0.78, tz0 = -0.64, tz1 = 0.64
  addQuad([gx1, gy0, gz1], [gx1, gy0, gz0], [tx1, gy1, tz0], [tx1, gy1, tz1], 'glass') // +X sloped windscreen
  addQuad([gx0, gy0, gz0], [gx0, gy0, gz1], [tx0, gy1, tz1], [tx0, gy1, tz0], 'glass') // -X sloped rear glass
  addQuad([gx0, gy0, gz1], [gx1, gy0, gz1], [tx1, gy1, tz1], [tx0, gy1, tz1], 'glass') // +Z right window
  addQuad([gx1, gy0, gz0], [gx0, gy0, gz0], [tx0, gy1, tz0], [tx1, gy1, tz0], 'glass') // -Z left window
  addQuad([tx0, gy1, tz1], [tx1, gy1, tz1], [tx1, gy1, tz0], [tx0, gy1, tz0], 'paint') // +Y roof
  // Four wheels touching y = 0
  for (const wx of wells ? [] : [-1.35, 1.35]) {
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

  if (clusters) {
    // The PBR clusters measured on bmw-views2-colour.glb (#262), each in a colour within reach of the charcoal paint:
    // a gloss-black B-pillar standing proud of each side window, a gloss-black roof rail along each roof edge, and
    // matte rocker cladding along each sill.
    for (const s of [-1, 1]) {
      addBox(-0.26, -0.12, 0.84, 1.42, s > 0 ? 0.62 : -0.80, s > 0 ? 0.80 : -0.62, 'pillar')
      addBox(-0.95, 0.30, 1.40, 1.47, s > 0 ? 0.56 : -0.68, s > 0 ? 0.68 : -0.56, 'rail')
      addBox(-0.95, 0.95, 0.20, 0.34, s > 0 ? 0.89 : -0.93, s > 0 ? 0.93 : -0.89, 'rocker')
    }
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
  if (clusters) {
    fillRect(0.25, 0.50, 0.50, 0.72, [33, 35, 40], 37, 3) // gloss-black pillar: colour distance 50 from the paint
    fillRect(0.25, 0.74, 0.50, 0.95, [40, 42, 48], 30, 2) // gloss-black roof rail
    fillRect(0.75, 0.50, 1.00, 0.72, [36, 36, 38], 74, 9) // matte rocker cladding
    // A headlamp of a dark reflector housing behind a bright cool-white light guide.
    fillRect(0.75, 0.0, 1.00, 0.50, [28, 30, 34], 20, 10)
    fillRect(0.75, 0.20, 1.00, 0.27, [236, 240, 250], 12, 20)
  }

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

  // 7. PBR-cluster classification of a low-saturation car (#262): gloss-black pillars, gloss-black roof rails and matte
  //    rocker cladding are trim, never paint (a repaint smeared them beige) and never glass; the views carry no lone
  //    speckled texels; the nose wears one emblem of at least 24 texels; the headlamp keeps its dark housing and its
  //    bright light guide.
  const clusterPath = join(tmp, 'synth-clusters.glb')
  writeFileSync(clusterPath, makeSyntheticCarGlb({ darkCharcoal: true, withBadge: true, clusters: true }))
  const clusterSpec = { glbPath: clusterPath, id: 'suv', name: 'Richter K3', long: 120, pad: 2, fitTall: 1.47 / 4.6, fitWide: 1.86 / 4.6, cabin: 'suv', panoramicRoof: false, brand: 'richter' }
  const clustered = bakeGlbToCar({ ...clusterSpec, badges: true })
  const unbadged = bakeGlbToCar({ ...clusterSpec, badges: false })
  const views = clustered.stats.views
  assert.ok(views?.right?.cls, 'bakeGlbToCar reports its views\' classes')
  // Metres to a side view's texels, by the view's own extent (the car spans x -2.33..2.33 and y 0..1.47).
  const sideAt = (v, X, Y) => {
    let x0 = v.W, x1 = -1, y1 = -1
    for (let y = 0; y < v.H; y++) for (let x = 0; x < v.W; x++) if (v.cls[y * v.W + x] !== NONE) { x0 = Math.min(x0, x); x1 = Math.max(x1, x); y1 = Math.max(y1, y) }
    return [Math.round(x0 + ((X + 2.33) / 4.66) * (x1 - x0)), Math.round((Y / 1.47) * y1)]
  }
  const tally = (v, X0, X1, Y0, Y1) => {
    const [a0, b0] = sideAt(v, X0, Y0), [a1, b1] = sideAt(v, X1, Y1), n = {}
    for (let y = b0; y <= b1; y++) for (let x = a0; x <= a1; x++) { const k = v.cls[y * v.W + x]; n[k] = (n[k] ?? 0) + 1 }
    const all = Object.values(n).reduce((p, q) => p + q, 0) || 1
    return { paint: (n[PAINT] ?? 0) / all, trim: (n[TRIM] ?? 0) / all, glass: (n[GLASS] ?? 0) / all }
  }
  for (const side of ['right', 'left']) {
    const pillar = tally(views[side], -0.22, -0.16, 0.95, 1.22)
    assert.ok(pillar.trim > 0.8 && pillar.paint === 0, `${side} B-pillar (gloss black) is trim, not paint: ${JSON.stringify(pillar)}`)
    const rail = tally(views[side], -0.8, 0.15, 1.42, 1.45)
    assert.ok(rail.glass === 0 && rail.paint < 0.05 && rail.trim > 0.8, `${side} roof rail is trim with no glass: ${JSON.stringify(rail)}`)
    const rocker = tally(views[side], -0.8, 0.8, 0.23, 0.31)
    assert.ok(rocker.trim > 0.8 && rocker.paint < 0.05, `${side} rocker cladding (rough 74) is trim, not paint: ${JSON.stringify(rocker)}`)
  }
  // No lone texels: one with at most one of its eight neighbours of its own class, set among five or more of one other.
  let lone = 0
  for (const v of Object.values(views)) {
    for (let y = 1; y < v.H - 1; y++) for (let x = 1; x < v.W - 1; x++) {
      const k = v.cls[y * v.W + x]
      if (k !== PAINT && k !== TRIM && k !== LAMP && k !== GLASS) continue
      const count = new Map()
      for (let b = -1; b <= 1; b++) for (let a = -1; a <= 1; a++) if (a || b) { const c = v.cls[(y + b) * v.W + x + a]; count.set(c, (count.get(c) ?? 0) + 1) }
      if ((count.get(k) ?? 0) <= 1 && Math.max(...[PAINT, TRIM, LAMP, GLASS].filter((c) => c !== k).map((c) => count.get(c) ?? 0)) >= 5) lone++
    }
  }
  assert.ok(lone === 0, `no lone speckled texels in any view (found ${lone})`)
  // One emblem on the nose, at least 24 texels across: what the badge adds over the unbadged atlas, in the front slot.
  const badgedAtlas = readPng(Buffer.from(clustered.record.detail.png, 'base64'))
  const plainAtlas = readPng(Buffer.from(unbadged.record.detail.png, 'base64'))
  const stamped = (sx, sy, sw, sh) => {
    let x0 = Infinity, x1 = -1, y0 = Infinity, y1 = -1, count = 0
    for (let y = sy; y < sy + sh; y++) for (let x = sx; x < sx + sw; x++) {
      const o = (y * badgedAtlas.width + x) * 4
      if (Math.abs(badgedAtlas.data[o + 3] - plainAtlas.data[o + 3]) > 100 || Math.abs(badgedAtlas.data[o] - plainAtlas.data[o]) > 60) { count++; x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y) }
    }
    return { count, wide: x1 - x0 + 1, tall: y1 - y0 + 1 }
  }
  const noseBadge = stamped(1032, 0, 384, 320)
  assert.ok(noseBadge.wide >= 24 && noseBadge.wide <= 34, `the nose emblem is 24 to 34 texels across (${noseBadge.wide} x ${noseBadge.tall})`)
  // Headlamp: its lamp texels in the front slot keep a dark housing and a bright light guide.
  let lampDark = 0, lampBright = 0
  const [cdW, cdH] = [clustered.stats.size[2] * 4, clustered.stats.size[1] * 4]
  const fv = views.front
  for (let y = 0; y < cdH; y++) for (let x = 0; x < cdW; x++) {
    if (fv.cls[y * fv.W + x] !== LAMP) continue
    const o = (y * badgedAtlas.width + 1032 + x) * 4
    const l = 0.299 * badgedAtlas.data[o] + 0.587 * badgedAtlas.data[o + 1] + 0.114 * badgedAtlas.data[o + 2]
    if (l < 70) lampDark++
    if (l > 170) lampBright++
  }
  assert.ok(lampDark > 40 && lampBright > 20, `headlamp keeps a dark housing and a bright light guide (dark ${lampDark}, bright ${lampBright})`)
  // Central front grille zone must never be classified as LAMP (no night headlight glow on chrome slats).
  let centralGrilleLamp = 0
  for (let y = 0; y < cdH; y++) for (let x = 0; x < cdW; x++) {
    if (Math.abs(x - cdW * 0.5) < cdW * 0.18 && fv.cls[y * fv.W + x] === LAMP) centralGrilleLamp++
  }
  assert.equal(centralGrilleLamp, 0, `central front grille must contain 0 LAMP texels (got ${centralGrilleLamp})`)
  // Unbadged rear trunk center must have zero opaque dark smudge halo left behind where the source badge sat.
  let rearHaloTrim = 0
  const [rcW, rcH] = [clustered.stats.size[2] * 4, clustered.stats.size[1] * 4]
  for (let y = Math.floor(rcH * 0.46); y <= Math.floor(rcH * 0.51); y++) {
    for (let x = Math.floor(rcW * 0.46); x <= Math.ceil(rcW * 0.54); x++) {
      if (unbadged.stats.views.rear.cls[y * unbadged.stats.views.rear.W + x] === TRIM) rearHaloTrim++
    }
  }
  assert.equal(rearHaloTrim, 0, `unbadged rear badge zone must clear entire source emblem + halo to PAINT (got ${rearHaloTrim} TRIM texels)`)
  console.log(`  ok   PBR clusters: pillars, roof rails and rockers are trim, ${lone} lone texels, a ${noseBadge.wide}-texel nose emblem, headlamp dark ${lampDark} / bright ${lampBright}`)

  // 8. On the real charcoal GLB, where this machine has it (#262): no texel of the gloss-black or matte clusters is paint,
  //    and nothing above the side glass band is glass.
  const realGlb = join(homedir(), '.village/engine/asset-bench/2026-11-28-kill-test/fal-out/bmw-views2-colour.glb')
  if (existsSync(realGlb)) {
    const real = bakeGlbToCar({ glbPath: realGlb, id: 'suv', name: 'Richter K3', long: 184, fitTall: 0.357, fitWide: 0.4013, bilateralIters: 5, cabin: 'suv', panoramicRoof: false, brand: 'richter', colours: ['beige'] })
    for (const side of ['right', 'left']) {
      const v = real.stats.views[side]
      let gloss = 0, glossPaint = 0, matte = 0, mattePaint = 0, highGlass = 0
      for (let y = 0; y < v.H; y++) for (let x = 0; x < v.W; x++) {
        const t = y * v.W + x, o = t * 4
        if (v.rgba[o + 3] < 128) continue
        const rough = v.mr[o + 1], metal = v.mr[o + 2], l = (0.299 * v.rgba[o] + 0.587 * v.rgba[o + 1] + 0.114 * v.rgba[o + 2]) / 255
        if (rough >= 30 && rough <= 38 && metal <= 6 && l < 0.17) { gloss++; if (v.cls[t] === PAINT) glossPaint++ }
        if (rough >= 66 && metal <= 15 && y > v.H * 0.15) { matte++; if (v.cls[t] === PAINT) mattePaint++ }
        if (y > v.H * 0.88 && v.cls[t] === GLASS) highGlass++
      }
      assert.ok(gloss > 500 && matte > 5000, `real ${side}: the clusters are there to judge (gloss-black ${gloss}, matte ${matte} texels)`)
      assert.ok(glossPaint <= gloss * 0.02, `real ${side}: gloss-black texels made paint ${glossPaint}/${gloss}`)
      assert.ok(mattePaint <= matte * 0.02, `real ${side}: matte cladding texels made paint ${mattePaint}/${matte}`)
      assert.equal(highGlass, 0, `real ${side}: no glass above the side glass band (roof rails)`)
    }
    const rf = real.stats.views.front
    let rfGrilleLamp = 0
    for (let y = 0; y < rf.H; y++) for (let x = 0; x < rf.W; x++) if (Math.abs(x - rf.W * 0.5) < rf.W * 0.21 && rf.cls[y * rf.W + x] === LAMP) rfGrilleLamp++
    assert.equal(rfGrilleLamp, 0, `real front kidney grille must have 0 LAMP texels (got ${rfGrilleLamp})`)
    console.log(`  ok   real bmw-views2-colour.glb: gloss-black and matte clusters are not paint, no glass on the roof rails`)
  } else console.log(`  skip real-GLB cluster check: ${realGlb} is not on this machine`)
  {
    // #961: a body with empty wheel wells and no tyres bakes its wheels from a manifest. The wheels at the manifest's
    // centres and radii, the car standing on them (tyre floor 200 mm under the body), as the page carves and draws
    // them (`carveWheelWells` with the record's own `wheelProfile`) and as its feet rest. Without the manifest the
    // same body is the old fault: the wheel finder reads the underbody, and the car sits on its sills.
    const wellsPath = join(tmp, 'synth-wells.glb')
    writeFileSync(wellsPath, makeSyntheticCarGlb({ wells: true }))
    const side = (x) => ({ arch_centre_mm: [x, 140], default_centre_y_mm: 140, radius_mm: { default: 340 }, width_mm: { default: 240 },
      default_outer_face_outboard_mm: 900, arch_radius_mm: 400 })
    const manifest = { car_length_mm: 4600, wheels: { wheels: { front_left: side(1350), front_right: side(1350), rear_left: side(-1350), rear_right: side(-1350) } } }
    const long = 120, mm = 4600 / long, per = 4
    const want = { front: 2 + (1350 + 2300) / mm, rear: 2 + (-1350 + 2300) / mm, r: 340 / mm, floor: 200 / mm, outer: 900 / mm, width: 240 / mm }
    const faults = ({ record, stats }) => {
      const out = [], [w, h, d] = record.looks[0].size
      const cells = unrun(record.looks[0].runs, record.looks[0].palette, w * h * d)
      // The body's lowest cell between the axles (no tyre there), and the ground (the look's floor).
      let body = -1
      for (let y = 0; y < h && body < 0; y++) for (let z = 0; z < d; z++) if (cells[(y * d + z) * w + (w >> 1)]) { body = y; break }
      const [rear, front] = stats.wells
      for (const [name, well, x] of [['rear', rear, want.rear], ['front', front, want.front]]) {
        if (Math.abs(well.x - x) > 0.6) out.push(`${name} axle at x ${well.x.toFixed(1)}, manifest ${x.toFixed(1)}`)
        if (Math.abs(well.r - want.r) > 0.5) out.push(`${name} radius ${well.r.toFixed(1)}, manifest ${want.r.toFixed(1)}`)
      }
      const own = record.wheelProfile ? { own: { feet: record.wheelProfile } } : {}
      const carved = carveWheelWells(cells, record.looks[0].size, per, [0, 0, 0], record.motor, record.size, null, { cache: false, ...own })
      if (!carved) return [...out, 'the page does not carve its wheels']
      carved.profile.feet.forEach((p, i) => {
        const foot = record.motor.feet[i], axle = i < 2 ? 'front' : 'rear'
        if (Math.abs(p.radius * per - want.r) > 0.3) out.push(`${axle} wheel ${i} drawn r ${(p.radius * per).toFixed(2)}, manifest ${want.r.toFixed(2)}`)
        const floor = (p.restHubY - p.radius) * per
        if (Math.abs(body - floor - want.floor) > 1) out.push(`${axle} wheel ${i} tyre floor ${(body - floor).toFixed(1)} cells under the body, manifest ${want.floor.toFixed(1)}`)
        if (Math.abs(Math.abs(p.centerLat * per - d / 2) - (want.outer - want.width / 2)) > 0.6) out.push(`${axle} wheel ${i} centre ${(p.centerLat * per).toFixed(1)} across`)
        const rests = foot.at[1] - foot.reach * (1 - SUSPENSION_SAG)
        if (Math.abs(rests - (p.restHubY - p.radius)) > 0.15) out.push(`${axle} foot rests the ground at ${rests.toFixed(2)}, its tyre floor is ${(p.restHubY - p.radius).toFixed(2)}`)
      })
      return out
    }
    const baked = bakeGlbToCar({ glbPath: wellsPath, id: 'synth-wells', long, pad: 2, cabin: 'saloon', wheelManifest: manifest, cache: false })
    assert.deepEqual(faults(baked), [], 'a manifest car stands on the manifest wheels')
    const old = bakeGlbToCar({ glbPath: wellsPath, id: 'synth-wells', long, pad: 2, cabin: 'saloon', cache: false })
    const oldFaults = faults(old)
    assert.ok(oldFaults.some((f) => f.includes('tyre floor')), `without the manifest the car sits on its body: ${oldFaults.join('; ')}`)
    assert.equal(old.record.wheelProfile, undefined, 'a bake without a manifest publishes no wheel profile')
    // A manifest missing fields is refused, naming them.
    const broken = structuredClone(manifest)
    delete broken.wheels.wheels.rear_left.radius_mm
    delete broken.car_length_mm
    assert.throws(() => readWheelManifest(broken), /car_length_mm, wheels\.wheels\.rear_left\.radius_mm\.default/)
    assert.throws(() => bakeGlbToCar({ glbPath: wellsPath, id: 'synth-wells', long, wheelManifest: manifest, fitTall: 0.3, cache: false }), /without fitTall/)
    console.log(`  ok   wheels from a manifest: axles at x ${baked.stats.wells.map((w) => w.x.toFixed(1)).join(' / ')}, r ${baked.stats.wells[0].r.toFixed(1)}, tyre floor ${want.floor.toFixed(1)} cells under the body; without it: ${oldFaults.length} faults (${oldFaults[0]})`)
  }
  {
    // #962: an over-limit mesh says so with its counts and the limit, never "no triangles" (a 4.94M-triangle car did).
    const core = getFineCore()
    const maxV = core.source_max_vertices(), maxT = core.source_max_triangles()
    assert.ok(maxV >= 3_000_000 && maxT >= 6_000_000, `core takes a 5M-triangle generated car (limit ${maxV} vertices, ${maxT} triangles)`)
    const over = wasmBakeMesh(new Float32Array((maxV + 1) * 3), new Uint32Array(3))
    assert.equal(over, null)
    const why = describeCoreFailure('wasmBakeMesh')
    assert.match(why, new RegExp(`too large: ${maxV + 1} vertices and 1 triangles, over the core's limit of ${maxV} vertices and ${maxT} triangles`), why)
    assert.doesNotMatch(why, /no triangles/)
    wasmBakeMesh(new Float32Array(0), new Uint32Array(0)) // frees the buffers and leaves an empty-mesh reason
    assert.match(describeCoreFailure('wasmBakeMesh'), /empty/)
    const { stageHeroGeometry } = await import('../sf/hero-mesh.mjs')
    assert.throws(() => stageHeroGeometry(new Float32Array((maxV + 1) * 3), new Uint32Array(3)),
      new RegExp(`too large: ${maxV + 1} vertices and 1 triangles, over the core's limit of ${maxV} vertices and ${maxT} triangles`))
    assert.throws(() => stageHeroGeometry(new Float32Array(0), new Uint32Array(0)), /empty/)
    stageHeroGeometry(new Float32Array(9), Uint32Array.of(0, 1, 2)) // frees the over-limit staging
    console.log('  ok   an over-limit mesh is named with its counts and the core limit, not as an empty one (bake and hero topology)')
  }
  console.log('bake-mesh: ok')
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
