// #584 Lane 3 verification: fine-skin clipping (2.5 cm precision, crop + surface remap),
// exterior panel stripping (inner chassis preservation & minPaintGuard), window glass shattering
// (all 4 zones, all 4 fronts, real sculpted coupe, accurate centroids), longitudinal hood V-buckling &
// lower bumper drop + cornerDamage in crash-field.ts, per-corner lampMask in lights.ts, and 3-stage engine
// steam/smoke/fire in puffs.ts.
//
//   npm --prefix engine run core && node kits/test/skin-clip.mjs
//   (or `npm --prefix engine run check -- --only skin-clip`, which builds core.wasm first)
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { GT_COUPE, outsideAir, sculptCoupeScript } from '../../engine/page/car-sculpt.ts'
import { buildCrashField, crashPointCpu, showCrashGrid, VehicleDeformation } from '../../engine/page/crash-field.ts'
import { heroBackingStep, heroSupportCovered, heroSurfaceOccupancy } from '../../engine/page/hero-mesh.ts'
import { clipHeroPlane, heroInstance, remapCoarseClip } from '../../engine/page/hero-vehicle.ts'
import { huskLampAt } from '../../engine/page/husk-car.ts'
import { createLocalLights } from '../../engine/page/lights.ts'
import { puffs } from '../../engine/page/puffs.ts'
import { read as readTold } from '../../engine/page/told.ts'
import { filterCarvedSurface } from '../../engine/page/wheel-carve.ts'
import {
  CUT_CAPSULE,
  CUT_NONE,
  CUT_PLANE,
  CUT_SPHERE,
  MAT_GLASS,
  MAT_ROOFING,
  MAT_STEEL,
  clipFineSkin,
  keepExteriorPanelShell,
  panelCoarseBox,
  shellWork,
  stripAllGlass,
  growOutsideAir,
  stripPanelFromSkin,
  stripPanelsFromSkin,
  stripWindowGlass,
} from '../../engine/page/skin-clip.ts'

let passed = 0
const check = (ok, msg) => {
  assert.ok(ok, msg)
  passed++
  console.log(`  ok  ${msg}`)
}
const near = (a, b, tol = 1e-4, msg = `${a} != ${b}`) => assert.ok(Math.abs(a - b) <= tol, `${msg} (${a} vs ${b}, tol=${tol})`)

const idxOf = (x, y, z, [w, , d]) => (y * d + z) * w + x
const cIdxOf = (cx, cy, cz, [w, , d]) => (cy * (d + 1) + cz) * (w + 1) + cx
const makeMask = ([mw, mh, md], pred = () => true) => {
  const bits = new Uint32Array(Math.ceil((mw * mh * md) / 32))
  for (let y = 0; y < mh; y++) for (let z = 0; z < md; z++) for (let x = 0; x < mw; x++) {
    if (!pred(x, y, z)) continue
    const b = (y * md + z) * mw + x
    bits[b >>> 5] |= 1 << (b & 31)
  }
  return bits
}
const buildSurfaceForAllCorners = ([w, h, d]) => {
  const cw = w + 1, ch = h + 1, cd = d + 1
  const arr = []
  for (let cy = 0; cy < ch; cy++) for (let cz = 0; cz < cd; cz++) for (let cx = 0; cx < cw; cx++) {
    const cIdx = (cy * cd + cz) * cw + cx
    // Unique deterministic non-zero smooth word per original corner coordinate.
    const word = ((cx & 255) | ((cy & 255) << 8) | ((cz & 255) << 16) | (1 << 24)) >>> 0
    arr.push(cIdx, word)
  }
  return new Uint32Array(arr)
}

console.log('1. clipFineSkin (2.5 cm precision, sphere/plane/capsule, crop & surface remap):')
{
  // 4x2x2 coarse cells -> 16x8x8 fine cells at per=4 (2.5 cm).
  const size = [16, 8, 8]
  const per = 4
  const paint = MAT_STEEL | (20 << 8) | 128
  const kinds = new Uint16Array(size[0] * size[1] * size[2]).fill(paint)
  const surface = buildSurfaceForAllCorners(size)
  const fullMask = makeMask([4, 2, 2])

  // 1a. Exact 2.5 cm plane kerf slice at coarse x = 2.125 (between fx=8 and fx=9), half-thickness 0.25 (2 fine cells).
  // Coarse cell cx=2 spans x in [2.0, 3.0] -> fx in [8, 9, 10, 11].
  // Fine centers in cx=2: fx=8 -> 2.125 (dist=0 <= 0.25 -> CUT), fx=9 -> 2.375 (dist=0.25 <= 0.25 -> CUT),
  // fx=10 -> 2.625 (dist=0.50 > 0.25 -> KEPT), fx=11 -> 2.875 (KEPT)!
  // Coarse cell cx=1: fx=7 -> 1.875 (dist=0.25 <= 0.25 -> CUT), fx=6 -> 1.625 (KEPT).
  const planeUncropped = clipFineSkin({
    kinds,
    size,
    per,
    surface,
    maskBits: fullMask,
    maskOffset: [0, 0, 0],
    maskSize: [4, 2, 2],
    cutKind: CUT_PLANE,
    cutParams: [2.125, 1, 1, 1, 0, 0, 0.25],
    crop: false,
  })
  check(planeUncropped.removedCount === 3 * 8 * 8, `plane cut removes exact 2.5 cm sub-coarse kerf (${planeUncropped.removedCount} voxels)`)
  check(planeUncropped.kinds[idxOf(6, 4, 4, size)] === paint && planeUncropped.kinds[idxOf(7, 4, 4, size)] === 0, 'plane cut sub-slices coarse cell 1 at 2.5 cm boundary')
  check(planeUncropped.kinds[idxOf(9, 4, 4, size)] === 0 && planeUncropped.kinds[idxOf(10, 4, 4, size)] === paint, 'plane cut sub-slices coarse cell 2 at 2.5 cm boundary')
  check(planeUncropped.texOffset.every((v) => v === 0) && planeUncropped.lowDelta.every((v) => v === 0), 'crop=false keeps zero texOffset & lowDelta')

  // Surface check when crop=false: corners touching cut cells (cx in [7..10]) must be dropped;
  // untouched corners at cx <= 6 or cx >= 11 must keep exact original smooth words!
  const uncroppedMap = new Map()
  for (let i = 0; i < planeUncropped.surface.length; i += 2) uncroppedMap.set(planeUncropped.surface[i], planeUncropped.surface[i + 1])
  check(!uncroppedMap.has(cIdxOf(7, 4, 4, size)) && !uncroppedMap.has(cIdxOf(10, 4, 4, size)), 'crop=false strips surface corners touching carved 2.5 cm faces')
  const untouchedWord = ((2 & 255) | ((4 & 255) << 8) | ((4 & 255) << 16) | (1 << 24)) >>> 0
  check(uncroppedMap.get(cIdxOf(2, 4, 4, size)) === untouchedWord, 'crop=false preserves untouched smooth surface corner words')

  // 1b. Split right island using maskOffset=[2, 0, 0], maskSize=[2, 2, 2], plane cut + crop=true!
  // Mask keeps cx in [2, 3] (fx in [8..15]); plane removes fx=8,9 -> surviving fx in [10..15] (nw=6)!
  const rightMask = makeMask([2, 2, 2])
  const cropped = clipFineSkin({
    kinds,
    size,
    per,
    surface,
    maskBits: rightMask,
    maskOffset: [2, 0, 0],
    maskSize: [2, 2, 2],
    cutKind: CUT_PLANE,
    cutParams: [2.125, 1, 1, 1, 0, 0, 0.25],
    crop: true,
  })
  check(
    cropped.size[0] === 6 && cropped.size[1] === 8 && cropped.size[2] === 8,
    `crop=true shrinks tightly to surviving fine bounds (${cropped.size.join('x')})`,
  )
  check(
    cropped.texOffset[0] === 10 && cropped.texOffset[1] === 0 && cropped.texOffset[2] === 0,
    `crop=true emits exact texOffset [${cropped.texOffset.join(',')}]`,
  )
  near(cropped.lowDelta[0], 10 / 4, 1e-9, 'lowDelta[0] === fx0 / per')
  near(cropped.lowDelta[1], 0, 1e-9, 'lowDelta[1] === 0')
  near(cropped.lowDelta[2], 0, 1e-9, 'lowDelta[2] === 0')
  check(cropped.kinds.every((k) => k === paint), 'cropped island holds all surviving fine voxels')
  // Check remapped surface corners:
  // Original cx=10 (new ncx=0) borders carved fx=9 -> MUST be stripped!
  // Original cx=11..16 (new ncx=1..6) borders only surviving voxels -> MUST be remapped with exact original smooth word!
  const croppedMap = new Map()
  for (let i = 0; i < cropped.surface.length; i += 2) croppedMap.set(cropped.surface[i], cropped.surface[i + 1])
  check(!croppedMap.has(cIdxOf(0, 4, 4, cropped.size)), 'crop=true strips corners adjacent to newly carved fine face at cropped boundary')
  const origCx14Word = ((14 & 255) | ((4 & 255) << 8) | ((4 & 255) << 16) | (1 << 24)) >>> 0
  check(
    croppedMap.get(cIdxOf(14 - 10, 4, 4, cropped.size)) === origCx14Word,
    'crop=true remaps untouched surface corners accurately to cropped coordinate grid',
  )

  // 1c. Exact 2.5 cm sphere cut inside a single coarse cell.
  const sphereRes = clipFineSkin({
    kinds,
    size,
    per,
    maskBits: fullMask,
    maskOffset: [0, 0, 0],
    maskSize: [4, 2, 2],
    cutKind: CUT_SPHERE,
    cutParams: [2.0, 1.0, 1.0, 0.45],
    crop: false,
  })
  check(sphereRes.removedCount > 0 && sphereRes.removedCount < 64, `sphere cut carves partial coarse cell at 2.5 cm precision (${sphereRes.removedCount} fine voxels)`)
  check(sphereRes.kinds[idxOf(8, 4, 4, size)] === 0 && sphereRes.kinds[idxOf(11, 4, 4, size)] === paint, 'sphere cut removes center and keeps outer corners of same coarse cell')

  // 1d. Exact 2.5 cm capsule cut.
  const capRes = clipFineSkin({
    kinds,
    size,
    per,
    maskBits: fullMask,
    maskOffset: [0, 0, 0],
    maskSize: [4, 2, 2],
    cutKind: CUT_CAPSULE,
    cutParams: [0.5, 1.0, 1.0, 3.5, 1.0, 1.0, 0.3],
    crop: false,
  })
  check(capRes.removedCount > 0 && capRes.kinds[idxOf(8, 4, 4, size)] === 0 && capRes.kinds[idxOf(8, 0, 0, size)] === paint, 'capsule cut tunnels cleanly at 2.5 cm radius')

  // 1e. Full removal with crop=true returns empty cleanly.
  const emptyRes = clipFineSkin({
    kinds,
    size,
    per,
    surface,
    maskBits: new Uint32Array(1),
    maskOffset: [0, 0, 0],
    maskSize: [4, 2, 2],
    cutKind: CUT_NONE,
    cutParams: [],
    crop: true,
  })
  check(emptyRes.kinds.length === 0 && emptyRes.size.every((v) => v === 0) && emptyRes.surface.length === 0, 'full clip with crop=true returns empty grid and surface')
}

console.log('\n2. stripPanelFromSkin (exterior panel removal + inner chassis protection + minPaintGuard):')
{
  // Solid 12x12x12 fine block (per=4 -> 3x3x3 coarse):
  // Outer 2 layers = red painted steel panel; inner 8x8x8 core (depth >= 2 cells inward) = dark matte mechanical chassis!
  const size = [12, 12, 12]
  const per = 4
  const paint = MAT_STEEL | (16 << 8) | 128
  const chassis = MAT_ROOFING | (14 << 8)
  const kinds = new Uint16Array(12 * 12 * 12)
  for (let y = 0; y < 12; y++) for (let z = 0; z < 12; z++) for (let x = 0; x < 12; x++) {
    const inner = x >= 2 && x <= 9 && y >= 2 && y <= 9 && z >= 2 && z <= 9
    kinds[idxOf(x, y, z, size)] = inner ? chassis : paint
  }
  const surface = buildSurfaceForAllCorners(size)

  // Strip top hood box (coarse y in [2.0, 3.0] -> fine y in [8..11], covering both top 2 paint layers AND top 2 chassis layers y=8,9!).
  const stripped = stripPanelFromSkin(kinds, size, per, surface, [0.5, 2.0, 0.5, 2.5, 3.0, 2.5], 2)
  check(stripped.removedCount > 0, `stripPanelFromSkin removes exterior panel voxels (${stripped.removedCount} removed)`)
  // Top exterior 2 layers inside box (x=4, z=4, y=11 and y=10) MUST be removed!
  check(
    stripped.kinds[idxOf(4, 11, 4, size)] === 0 && stripped.kinds[idxOf(4, 10, 4, size)] === 0,
    'exterior 2-cell painted panel layers inside coarseBox are removed',
  )
  // Deep interior chassis cells inside coarseBox (x=4, z=4, y=9 and y=8) MUST be 100% preserved!
  let intactChassis = 0, totalChassis = 0
  for (let y = 2; y <= 9; y++) for (let z = 2; z <= 9; z++) for (let x = 2; x <= 9; x++) {
    totalChassis++
    if (stripped.kinds[idxOf(x, y, z, size)] === chassis) intactChassis++
  }
  check(intactChassis === totalChassis, `all deep interior chassis cells preserved (${intactChassis}/${totalChassis})`)
  // Untouched bottom/side painted panels outside coarseBox remain intact!
  check(stripped.kinds[idxOf(4, 0, 4, size)] === paint && stripped.kinds[idxOf(0, 5, 5, size)] === paint, 'panels outside coarseBox remain untouched')
  // Surface corners bordering removed top panel are dropped, bottom panel corners stay intact!
  const surfMap = new Map()
  for (let i = 0; i < stripped.surface.length; i += 2) surfMap.set(stripped.surface[i], stripped.surface[i + 1])
  check(!surfMap.has(cIdxOf(5, 11, 5, size)) && surfMap.has(cIdxOf(5, 0, 5, size)), 'stripPanelFromSkin updates baked surface cleanly')

  // Calling stripPanelFromSkin a second time on the now-exposed unpainted inner chassis sub-box must be blocked by minPaintGuard!
  const second = stripPanelFromSkin(stripped.kinds, size, per, stripped.surface, { min: [0.75, 2.0, 0.75], max: [2.25, 2.5, 2.25] }, 2)
  check(second.removedCount === 0, 'minPaintGuard blocks stripping exposed unpainted inner chassis')
}

console.log('\n3. stripWindowGlass & stripAllGlass (zone isolation, all 4 fronts, real sculpted coupe):')
{
  // 3a. Synthetic hollow cabin with 4 distinct window panes (front, rear, left, right) tested across ALL 4 front axes!
  const size = [16, 12, 16]
  const glass = MAT_GLASS | (12 << 8)
  const roof = MAT_STEEL | (16 << 8) | 128
  const kinds = new Uint16Array(size[0] * size[1] * size[2])
  // Solid floor & roof framing, hollow inside.
  for (let z = 2; z <= 13; z++) for (let x = 2; x <= 13; x++) {
    kinds[idxOf(x, 1, z, size)] = roof
    kinds[idxOf(x, 10, z, size)] = roof
  }
  // 4 separate glass windows on the 4 walls (+x, -x, -z, +z), separated at the corners by pillars:
  for (let y = 3; y <= 8; y++) for (let u = 4; u <= 11; u++) {
    kinds[idxOf(13, y, u, size)] = glass // +x wall
    kinds[idxOf(2, y, u, size)] = glass  // -x wall
    kinds[idxOf(u, y, 2, size)] = glass  // -z wall
    kinds[idxOf(u, y, 13, size)] = glass // +z wall
  }
  const paneCount = 6 * 8 // 48 voxels per window
  const surface = buildSurfaceForAllCorners(size)

  // Expected wall centroids for each front orientation (0=+x, 1=-x, 2=+z, 3=-z) and zone (0=front, 1=rear, 2=left, 3=right):
  // front=0 (+x): front=+x(13.5,6,8), rear=-x(2.5,6,8), left=-z(8,6,2.5), right=+z(8,6,13.5)
  // front=1 (-x): front=-x(2.5,6,8), rear=+x(13.5,6,8), left=+z(8,6,13.5), right=-z(8,6,2.5)
  // front=2 (+z): front=+z(8,6,13.5), rear=-z(8,6,2.5), left=+x(13.5,6,8), right=-x(2.5,6,8)
  // front=3 (-z): front=-z(8,6,2.5), rear=+z(8,6,13.5), left=-x(2.5,6,8), right=+x(13.5,6,8)
  const expectedCentroids = [
    [[13.5, 6, 8], [2.5, 6, 8], [8, 6, 2.5], [8, 6, 13.5]],
    [[2.5, 6, 8], [13.5, 6, 8], [8, 6, 13.5], [8, 6, 2.5]],
    [[8, 6, 13.5], [8, 6, 2.5], [13.5, 6, 8], [2.5, 6, 8]],
    [[8, 6, 2.5], [8, 6, 13.5], [2.5, 6, 8], [13.5, 6, 8]],
  ]
  for (let front = 0; front < 4; front++) {
    for (let zone = 0; zone < 4; zone++) {
      const r = stripWindowGlass(kinds, size, 4, front, zone, surface)
      assert.equal(r.removedCount, paneCount, `front=${front} zone=${zone} removes exact single window (${r.removedCount} vs ${paneCount})`)
      assert.equal(r.centroids.length, 1, `front=${front} zone=${zone} yields 1 pane centroid`)
      const exp = expectedCentroids[front][zone]
      near(r.centroids[0][0], exp[0], 0.1, `front=${front} zone=${zone} cx`)
      near(r.centroids[0][1], exp[1], 0.1, `front=${front} zone=${zone} cy`)
      near(r.centroids[0][2], exp[2], 0.1, `front=${front} zone=${zone} cz`)
      // Remaining glass must be exactly 3 * paneCount!
      let remGlass = 0
      for (let i = 0; i < r.kinds.length; i++) if ((r.kinds[i] & 15) === MAT_GLASS) remGlass++
      assert.equal(remGlass, 3 * paneCount, `front=${front} zone=${zone} leaves other 3 windows intact`)
      assert.ok(r.surface.length < surface.length, 'stripWindowGlass filters bordering surface corners')
    }
  }
  check(true, 'stripWindowGlass isolates every window zone accurately across all 4 vehicle front orientations')

  const all = stripAllGlass(kinds, size, surface)
  check(all.removedCount === 4 * paneCount && all.centroids.length === 4, `stripAllGlass removes all 4 panes (${all.removedCount}) and returns 4 centroids`)
  let leftGlass = 0
  for (let i = 0; i < all.kinds.length; i++) if ((all.kinds[i] & 15) === MAT_GLASS) leftGlass++
  check(leftGlass === 0 && all.kinds[idxOf(8, 10, 8, size)] === roof, 'stripAllGlass leaves zero glass and preserves body steel')

  // 3b. Real sculpted coupe (180x52x77) window zone isolation!
  const coupe = sculptCoupeScript({ ...GT_COUPE, paint: roof })

  // 3a. A panel breaking off (#958): its shell reads the car's outside air as the look already keeps it, and floods
  // none of its own. Before, `shellDepth` flooded the whole car again on the page's thread (30 ms of a 110 ms frame).
  {
    // The front 50 cells of the coupe as an ejected panel would be cropped out of it.
    const [cw, ch, cd] = coupe.size, x0 = cw - 50
    const panel = { kinds: new Uint16Array(50 * ch * cd), size: [50, ch, cd], texOffset: [x0, 0, 0] }
    for (let y = 0; y < ch; y++) for (let z = 0; z < cd; z++) for (let x = 0; x < 50; x++) panel.kinds[(y * cd + z) * 50 + x] = coupe.cells[(y * cd + z) * cw + x0 + x]
    const opts = { origKinds: coupe.cells, origSize: coupe.size, texOffset: panel.texOffset, maxDepth: 2, backingKind: 12 | (13 << 8) }
    const air = outsideAir(coupe.cells, coupe.size)
    const before = shellWork.air
    const shared = keepExteriorPanelShell(panel.kinds, panel.size, undefined, { ...opts, origOutside: air })
    check(shellWork.air === before && shared.removedCount > 0, `a breaking panel's shell floods no outside air of its own when handed the car's (${shared.removedCount} core cells kept out)`)
    const flooded = keepExteriorPanelShell(panel.kinds, panel.size, undefined, { ...opts, origKinds: coupe.cells.slice() })
    check(shellWork.air === before + 1 && flooded.kinds.every((k, i) => k === shared.kinds[i]), 'and its cells are those of the shell that floods its own')
  }
  // 3b. A burned hulk's detached panels (#958): stripped in turn with the outside air flooded once and grown after each
  // strip, not flooded again a panel (22-28 ms of one crash's task on knz-omarchy). The grown air is the flooded air
  // byte for byte after every strip, and the cells and surface are those of the strips that flood their own.
  {
    const size = coupe.size, [cw, ch, cd] = size, per = 4
    const coarse = [Math.ceil(cw / per), Math.ceil(ch / per), Math.ceil(cd / per)]
    const air0 = outsideAir(coupe.cells, size)
    const corners = new Set()
    for (let y = 0; y < ch; y++) for (let z = 0; z < cd; z++) for (let x = 0; x < cw; x++) {
      const i = idxOf(x, y, z, size)
      if (!coupe.cells[i]) continue
      const open = x === 0 || x === cw - 1 || y === 0 || y === ch - 1 || z === 0 || z === cd - 1 ||
        air0[i - 1] || air0[i + 1] || air0[i - cw] || air0[i + cw] || air0[i - cw * cd] || air0[i + cw * cd]
      if (open) for (let c = 0; c < 8; c++) corners.add(cIdxOf(x + (c & 1), y + ((c >> 1) & 1), z + ((c >> 2) & 1), size))
    }
    const surface = new Uint32Array([...corners].sort((a, b) => a - b).flatMap((c) => [c, (c * 2654435761) >>> 0 | 1]))
    const cut = clipFineSkin({ kinds: coupe.cells, size, per, surface, maskBits: makeMask(coarse), maskOffset: [0, 0, 0], maskSize: coarse,
      cutKind: CUT_PLANE, cutParams: [coarse[0] * 0.3, 0, 0, -1, 0, 0, 0.5], crop: false })
    const sameAir = (a, b) => a.length === b.length && a.every((v, i) => v === b[i])
    let opened = 0, grownChecks = 0
    for (const [name, start] of [['the whole coupe', { kinds: coupe.cells, surface }], ['a coupe cut through', cut]]) {
      check(start.kinds.length === coupe.cells.length && start.surface.length > 0, `${name} is a full skin with a baked surface`)
      for (let front = 0; front < 4; front++) {
        const boxes = [0, 1, 2, 3, 4, 5].map((p) => panelCoarseBox(coarse, front, p))
        // The old way: each strip floods its own outside air.
        let k = start.kinds, srf = start.surface, oldRemoved = 0
        for (const box of boxes) { const r = stripPanelFromSkin(k, size, per, srf, box, 0); k = r.kinds; srf = r.surface; oldRemoved += r.removedCount }
        // The air grown strip by strip, against a whole flood after each.
        const air = outsideAir(start.kinds, size)
        let gk = start.kinds, gs = start.surface, allSame = true
        for (const box of boxes) {
          const removed = []
          const r = stripPanelFromSkin(gk, size, per, gs, box, 0, air, removed)
          const grew = growOutsideAir(r.kinds, size, air, removed)
          if (grew > removed.length) opened++
          // The surface filtered within the strip's box is the one filtered over the whole car.
          const carved = new Uint8Array(gk.length)
          for (const i of removed) carved[i] = 1
          const whole = r.removedCount > 0 ? filterCarvedSurface(gs, size, carved) : gs
          allSame &&= sameAir(air, outsideAir(r.kinds, size)) && removed.length === r.removedCount && sameAir(r.surface, whole)
          grownChecks++
          gk = r.kinds; gs = r.surface
        }
        check(allSame, `${name}, front ${front}: the grown outside air is the flooded one, and the surface the whole car's filter, after each of 6 strips`)
        const before = shellWork.air
        const once = stripPanelsFromSkin(start.kinds, size, per, start.surface, boxes, 0)
        const handedAir = outsideAir(start.kinds, size), handedBefore = handedAir.slice()
        const handed = stripPanelsFromSkin(start.kinds, size, per, start.surface, boxes, 0, handedAir)
        check(shellWork.air === before + 1, `${name}, front ${front}: six panels flood the outside air once, and not at all when handed it`)
        check(once.removedCount === oldRemoved && once.removedCount > 0 && once.kinds.every((v, i) => v === k[i]) && handed.kinds.every((v, i) => v === k[i]) &&
          once.surface.length === srf.length && once.surface.every((v, i) => v === srf[i]) && sameAir(once.outside, outsideAir(k, size)),
          `${name}, front ${front}: the same ${oldRemoved} cells and surface as strips that flood their own, and the air of what is left`)
        check(sameAir(handedAir, handedBefore) && handed.outside !== handedAir && sameAir(handed.outside, once.outside) && sameAir(handed.surface, srf),
          `${name}, front ${front}: the air handed in (a model's, shared by its cars) is left as it was, and the handed run ends the same`)
      }
    }
    check(opened > 0, `some strip opens air shut inside to the outside (${opened} of ${grownChecks}), so growing is more than the cleared cells`)
  }
  const coupeAll = stripAllGlass(coupe.cells, coupe.size)
  const coupeZones = [0, 1, 2, 3].map((z) => stripWindowGlass(coupe.cells, coupe.size, 4, 0, z))
  const zoneSum = coupeZones.reduce((s, r) => s + r.removedCount, 0)
  check(zoneSum === coupeAll.removedCount && coupeZones.every((r) => r.removedCount > 1000), `real sculpted coupe partitions all ${coupeAll.removedCount} glass voxels across 4 zones (${coupeZones.map((r) => r.removedCount).join('/')})`)
  check(
    coupeZones[0].centroids.length === 1 &&
      coupeZones[1].centroids.length === 1 &&
      coupeZones[0].centroids[0][0] > coupeZones[1].centroids[0][0] + 40,
    'coupe windshield & rear fastback glass isolate into single clean centroids',
  )
  check(
    coupeZones[2].removedCount === coupeZones[3].removedCount &&
      coupeZones[2].centroids.every((c) => c[2] < coupe.size[2] / 2) &&
      coupeZones[3].centroids.every((c) => c[2] > coupe.size[2] / 2),
    'coupe left & right side windows isolate symmetrically on each flank',
  )
}

console.log('\n4. crash-field.ts (crash_field.rs buckling, cabin safety, cornerDamage, repair):')
{
  const tracker = new VehicleDeformation()
  const body = { pos: [0, 0, 0], rot: [0, 0, 0, 1], cell: 1, born: { com: [0, 0, 0], size: [80, 24, 40] }, front: 0 }
  const cabin = { min: [20, 8, 8], max: [45, 32, 32] }

  // 4a. Longitudinal front strike builds a valid crash_field.rs grid with inward crush and zero cabin penetration.
  const frontal = tracker.recordImpact(1, body, [78, 12, 20], [1, 0, 0], 140, 10000, cabin)
  const built = buildCrashField(frontal, false)
  assert.ok(built, 'crash_field.rs builds grid for longitudinal impact')
  showCrashGrid(frontal, built)
  const nosePt = [76, 12, 20]
  const noseBent = crashPointCpu(frontal, nosePt, [1, 0, 0])
  check(noseBent.pos[0] < nosePt[0] - 1.0, `longitudinal front hit crushes nose inward (${(noseBent.pos[0] - nosePt[0]).toFixed(2)} cells)`)
  // Survival envelope & zero cabin penetration across the grid!
  const distBox = (p, b) => Math.hypot(Math.max(b[0] - p[0], 0, p[0] - b[3]), Math.max(b[1] - p[1], 0, p[1] - b[4]), Math.max(b[2] - p[2], 0, p[2] - b[5]))
  let cabinHits = 0
  for (let x = 2; x < 78; x += 4) for (let y = 2; y < 22; y += 4) for (let z = 2; z < 38; z += 4) {
    const p = [x, y, z]
    const q = crashPointCpu(frontal, p, [0, 1, 0]).pos
    if (distBox(p, frontal.cabin) > 0 && distBox(q, frontal.cabin) <= 0) cabinHits++
  }
  check(cabinHits === 0, 'crash_field.rs keeps zero cabin penetration across the entire vehicle')

  // 4c. cornerDamage [FL, FR, RL, RR] across all 4 corners, central split, all 4 fronts, and repairVehicle().
  const fl = tracker.recordImpact(10, body, [76, 10, 4], [1, 0, 0], 100, 8000, cabin)
  check(fl.cornerDamage instanceof Float32Array && fl.cornerDamage.length === 4, 'cornerDamage is Float32Array(4)')
  check(fl.cornerDamage[0] > 0.3 && fl.cornerDamage[1] === 0 && fl.cornerDamage[2] === 0 && fl.cornerDamage[3] === 0, `FL hit isolates cornerDamage[0] (${[...fl.cornerDamage].map((v) => v.toFixed(2)).join(',')})`)

  const fr = tracker.recordImpact(11, body, [76, 10, 36], [1, 0, 0], 100, 8000, cabin)
  check(fr.cornerDamage[1] > 0.3 && fr.cornerDamage[0] === 0 && fr.cornerDamage[2] === 0 && fr.cornerDamage[3] === 0, `FR hit isolates cornerDamage[1] (${[...fr.cornerDamage].map((v) => v.toFixed(2)).join(',')})`)

  const rl = tracker.recordImpact(12, body, [4, 10, 4], [-1, 0, 0], 100, 8000, cabin)
  check(rl.cornerDamage[2] > 0.3 && rl.cornerDamage[0] === 0 && rl.cornerDamage[1] === 0 && rl.cornerDamage[3] === 0, `RL hit isolates cornerDamage[2] (${[...rl.cornerDamage].map((v) => v.toFixed(2)).join(',')})`)

  const rr = tracker.recordImpact(13, body, [4, 10, 36], [-1, 0, 0], 100, 8000, cabin)
  check(rr.cornerDamage[3] > 0.3 && rr.cornerDamage[0] === 0 && rr.cornerDamage[1] === 0 && rr.cornerDamage[2] === 0, `RR hit isolates cornerDamage[3] (${[...rr.cornerDamage].map((v) => v.toFixed(2)).join(',')})`)

  const centerFront = tracker.recordImpact(14, body, [76, 10, 20], [1, 0, 0], 100, 8000, cabin)
  near(centerFront.cornerDamage[0], centerFront.cornerDamage[1], 1e-6, 'center front hit splits evenly across FL & FR')
  check(centerFront.cornerDamage[0] > 0.15 && centerFront.cornerDamage[2] === 0 && centerFront.cornerDamage[3] === 0, 'center front hit splits cleanly across FL & FR only')

  const centerRear = tracker.recordImpact(15, body, [4, 10, 20], [-1, 0, 0], 100, 8000, cabin)
  near(centerRear.cornerDamage[2], centerRear.cornerDamage[3], 1e-6, 'center rear hit splits evenly across RL & RR')
  check(centerRear.cornerDamage[2] > 0.15 && centerRear.cornerDamage[0] === 0 && centerRear.cornerDamage[1] === 0, 'center rear hit splits cleanly across RL & RR only')

  tracker.repairVehicle(10)
  check(fl.cornerDamage.every((v) => v === 0) && fl.impactCount === 0, 'repairVehicle zeroes cornerDamage and impactCount in place')
}

console.log('\n5. lights.ts (per-corner lampMask & one-eyed headlight behavior):')
{
  // Minimal mock GPUDevice capturing written uniform buffers from LocalLights.finishFrame().
  const writes = []
  globalThis.GPUBufferUsage ??= { UNIFORM: 1, COPY_DST: 2 }
  globalThis.GPUShaderStage ??= { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 }
  globalThis.GPUTextureUsage ??= { TEXTURE_BINDING: 1 }
  const mockDevice = {
    createBuffer: (d) => ({ size: d.size, label: d.label }),
    queue: {
      writeBuffer: (_buf, _off, data, dOff = 0, size) => {
        const bytes = data instanceof ArrayBuffer ? new Uint8Array(data, dOff, size) : new Uint8Array(data.buffer, data.byteOffset + dOff * 4, size ? size * 4 : undefined)
        writes.push(bytes.slice())
      },
    },
  }
  const view = { eye: [0, 20, 0], forward: [1, 0, 0], right: [0, 0, 1], up: [0, 1, 0], tanHalf: 0.7 }
  const lights = createLocalLights(mockDevice)
  const HEADER_FLOATS = 8, CELLS_U32 = 128, ITEMS_BASE = HEADER_FLOATS + CELLS_U32, STRIDE = 16
  const readEmitted = (quality, lampMask, player = true, lampAt = null) => {
    writes.length = 0
    lights.beginFrame(view, 0, 0, 0, quality, 1.0, 0.0)
    // Car at (100, 0, 0) facing +x (fwd=[1,0,0], right=[0,0,1], up=[0,1,0]), halfLen=20, halfWide=10, height=14.
    lights.addVehicle(100, 0, 0, 1, 0, 0, 0, 0, 1, 0, 1, 0, 20, 10, 14, 1.0, 0.0, 0.0, 0.0, 0.0, player, lampMask, lampAt)
    lights.finishFrame()
    const last = writes[writes.length - 1]
    const f32 = new Float32Array(last.buffer)
    const u32 = new Uint32Array(last.buffer)
    const count = u32[4]
    const items = []
    for (let i = 0; i < count; i++) {
      const o = ITEMS_BASE + i * STRIDE
      items.push({ px: f32[o], py: f32[o + 1], pz: f32[o + 2], dx: f32[o + 4], cone: f32[o + 7], cr: f32[o + 8], cg: f32[o + 9], cb: f32[o + 10] })
    }
    return items
  }

  // The player's car: 2 headlights and 2 taillights (dx < 0), one each side (pz < 0 left, pz > 0 right) (#1984).
  const fullHigh = readEmitted('high', undefined)
  const fullHeads = fullHigh.filter((l) => l.dx > 0)
  const fullTails = fullHigh.filter((l) => l.dx < 0)
  check(fullHeads.length === 2 && fullTails.length === 2 && fullTails[0].pz < -3 && fullTails[1].pz > 3, 'high preset default emits twin headlights + twin taillights')
  const tailSum = fullTails.reduce((sum, l) => sum + l.cr, 0)

  // One-eyed (FR broken: [1, 0, 1, 1]) -> emits ONLY left headlight (pz < 0)!
  const leftOnly = readEmitted('high', [1, 0, 1, 1])
  const leftHeads = leftOnly.filter((l) => l.dx > 0)
  check(leftHeads.length === 1 && leftHeads[0].pz < -3, `high preset [1,0,1,1] emits only left headlight at z=${leftHeads[0]?.pz.toFixed(2)}`)

  // One-eyed (FL broken: [0, 1, 1, 1]) -> emits ONLY right headlight (pz > 0)!
  const rightOnly = readEmitted('high', [0, 1, 1, 1])
  const rightHeads = rightOnly.filter((l) => l.dx > 0)
  check(rightHeads.length === 1 && rightHeads[0].pz > 3, `high preset [0,1,1,1] emits only right headlight at z=${rightHeads[0]?.pz.toFixed(2)}`)

  // Both headlights broken ([0.01, 0.02, 1, 1]) -> zero headlights emitted!
  const noHeads = readEmitted('high', [0.01, 0.02, 1, 1]).filter((l) => l.dx > 0)
  check(noHeads.length === 0, 'headlights with corner factor <= 0.02 are skipped completely')

  // Another car on Medium (one light between the lamps): intact vs one-eyed shifts toward surviving lamp & scales intensity by 0.55!
  const intactMed = readEmitted('medium', [1, 1, 1, 1], false).filter((l) => l.dx > 0)
  const oneEyedMedL = readEmitted('medium', [1, 0, 1, 1], false).filter((l) => l.dx > 0)
  const oneEyedMedR = readEmitted('medium', [0, 1, 1, 1], false).filter((l) => l.dx > 0)
  check(intactMed.length === 1 && Math.abs(intactMed[0].pz) < 1e-4, 'medium intact emits centered single headlight')
  check(
    oneEyedMedL.length === 1 && oneEyedMedL[0].pz < -5 && Math.abs(oneEyedMedL[0].cr / intactMed[0].cr - 0.55) < 1e-4,
    `medium one-eyed left shifts to z=${oneEyedMedL[0]?.pz.toFixed(2)} and scales intensity to ${(oneEyedMedL[0]?.cr / intactMed[0]?.cr).toFixed(2)}x`,
  )
  check(
    oneEyedMedR.length === 1 && oneEyedMedR[0].pz > 5 && Math.abs(oneEyedMedR[0].cr / intactMed[0].cr - 0.55) < 1e-4,
    `medium one-eyed right shifts to z=${oneEyedMedR[0]?.pz.toFixed(2)} and scales intensity to ${(oneEyedMedR[0]?.cr / intactMed[0]?.cr).toFixed(2)}x`,
  )

  const playerMed = readEmitted('medium', undefined)
  check(playerMed.filter((l) => l.dx > 0).length === 2 && playerMed.filter((l) => l.dx < 0).length === 2, 'the player\'s car keeps a light at each lamp on medium')

  // Rear taillight scaling: one rear lamp out halves intensity; both out skips taillight!
  const halfTail = readEmitted('high', [1, 1, 1, 0]).filter((l) => l.dx < 0)
  const zeroTail = readEmitted('high', [1, 1, 0, 0]).filter((l) => l.dx < 0)
  check(
    halfTail.length === 1 && halfTail[0].pz < -3 && Math.abs(halfTail[0].cr / tailSum - 0.5) < 1e-4,
    'one broken taillight leaves the other lamp alone, half the rear glow',
  )
  check(zeroTail.length === 0, 'both broken taillights suppress rear glow completely')

  // On Low the player's car throws the single beam's wide cone, as any other car does; on Medium, the pair's narrow one.
  const cones = (quality, player) => readEmitted(quality, undefined, player).filter((l) => l.dx > 0).map((l) => l.cone.toFixed(2)).join()
  check(cones('low', true) === cones('low', false) && cones('medium', true) === cones('high', true) && cones('low', true) === '0.42' && cones('high', true) === '0.77,0.77', `head cones: low ${cones('low', true)}, medium ${cones('medium', true)}, high ${cones('high', true)}`)

  // With lamp positions, as a mesh car's pack carries them (fine cells, left then right), through `huskLampAt` (#1984).
  const raw = { head: [[72, 24, -28], [72, 24, 28]], tail: [[-76, 28, -30], [-76, 28, 30]] }
  const packed = huskLampAt(raw)
  const low = readEmitted('low', undefined, true, packed)
  check(
    low.filter((l) => l.dx > 0).length === 1 && low.filter((l) => l.dx < 0).length === 1 && low.every((l) => Math.abs(l.pz) < 1e-4),
    'low: the player\'s car has one head and one tail light, on the centreline',
  )
  // Lamp centres that differ from side to side, as a pack's mask can leave them: one light for the pair stays on the
  // centreline, and the tail's stands 120 mm (1.2 cells) behind the lamps' midpoint, clear of the body between them.
  const uneven = huskLampAt({ head: [[72, 24, -28], [72, 24, 35]], tail: [[-76, 28, -30], [-80, 28, 38]] })
  const tailBack = (uneven.tail[0][0] + uneven.tail[1][0]) / 2
  for (const [quality, player] of [['low', true], ['medium', false]]) {
    const lit = readEmitted(quality, undefined, player, uneven)
    const tails = lit.filter((l) => l.dx < 0)
    check(
      lit.length === 2 && lit.every((l) => Math.abs(l.pz) < 1e-4) && tails.length === 1 && Math.abs(tails[0].px - (100 - tailBack - 1.2)) < 1e-3,
      `${quality}${player ? ', the player\'s car' : ', another car'}: one light for uneven lamps is on the centreline, the tail's 120 mm behind their midpoint (z ${lit.map((l) => l.pz.toFixed(2)).join()}, tail x ${tails[0]?.px.toFixed(2)})`,
    )
  }
  for (const [broken, mask, pz] of [['right', [1, 0, 1, 0], -1], ['left', [0, 1, 0, 1], 1]]) {
    const lit = readEmitted('high', mask, true, packed)
    check(
      lit.length === 2 && lit.every((l) => Math.sign(l.pz) === pz && Math.abs(l.pz) > 5),
      `${broken} lamps broken: the lights that go out are the ${broken} ones (left ${lit.filter((l) => l.pz < 0).length}, right ${lit.filter((l) => l.pz > 0).length})`,
    )
  }

  // For the same lamp mask a car never throws more light than it did before #1984. There the pair on each lamp (the
  // player's car on High) gave every lamp 0.76 of the single beam, the single beam was the mean of the two corners (or
  // 0.55 of the better one), and the one tail light was the mean of the two rear corners.
  const HEAD = 6.4, TAIL = 1.15
  const headBefore = (twin, fl, fr) => {
    if (twin) return 0.76 * HEAD * (fl + fr)
    return (Math.abs(fl - fr) > 0.3 ? 0.55 * Math.max(fl, fr) : 0.5 * (fl + fr)) * HEAD
  }
  const tailBefore = (rl, rr) => TAIL * 0.5 * (rl + rr)
  const markings = {
    two: packed,
    'the left only': huskLampAt({ head: [raw.head[0], null], tail: [raw.tail[0], null] }),
    none: null,
  }
  const damage = { intact: [1, 1], 'left broken': [0, 1], 'right broken': [1, 0], 'both broken': [0, 0] }
  const rows = []
  for (const [way, quality, player] of [['twin', 'high', true], ['not twin', 'low', true], ['not twin, another car', 'medium', false]]) {
    for (const [marked, lampAt] of Object.entries(markings)) {
      for (const [state, [l, r]] of Object.entries(damage)) {
        const lit = readEmitted(quality, [l, r, l, r], player, lampAt)
        const sum = (ahead) => lit.filter((e) => (ahead ? e.dx > 0 : e.dx < 0)).reduce((a, e) => a + e.cr, 0)
        const head = sum(true), tail = sum(false), was = { head: headBefore(way === 'twin', l, r), tail: tailBefore(l, r) }
        const what = `${way}, ${marked} marked, ${state}: head ${head.toFixed(2)} of ${was.head.toFixed(2)}, tail ${tail.toFixed(2)} of ${was.tail.toFixed(2)}`
        const gone = state === 'both broken' || (marked === 'the left only' && state === 'left broken')
        const same = marked !== 'the left only' || (way !== 'twin' && state === 'intact')
        rows.push({
          what,
          ok: head <= was.head + 1e-4 && tail <= was.tail + 1e-4 &&
            (!gone || (head === 0 && tail === 0)) && (gone || (head > 0 && tail > 0)) &&
            (!same || gone || (Math.abs(head - was.head) < 1e-4 && Math.abs(tail - was.tail) < 1e-4)),
        })
      }
    }
  }
  const over = rows.filter((row) => !row.ok)
  check(rows.length === 36 && over.length === 0, `36 cases of marked lamps and damage throw no more light than before, and none from a broken marked lamp${over.length ? `\n      ${over.map((row) => row.what).join('\n      ')}` : ''}`)
}

console.log('\n6. puffs.ts (3-stage engine steam -> oil smoke -> fire + charred hulk without out):')
{
  const puffWrites = []
  const stub = (name = 'gpu') =>
    new Proxy(function () {}, {
      get(_t, k) {
        if (k === 'then') return undefined
        if (k === 'messages') return []
        if (k === 'has') return () => false
        if (k === Symbol.toPrimitive) return () => 1 << 20
        if (k === 'writeBuffer')
          return (buf, _off, data, dOff = 0, size) => {
            if (buf?.label === 'puff instances') {
              puffWrites.push(Float32Array.from(data.subarray(dOff, size === undefined ? undefined : dOff + size)))
            }
          }
        if (k === 'createBuffer') return (d) => ({ label: d.label, size: d.size })
        return stub(`${name}.${String(k)}`)
      },
      set(t, k, v) { t[k] = v; return true },
      apply() { return stub(`${name}()`) },
    })
  const device = stub('device')
  const smoke = await puffs(device, 'rgba16float')
  const view = { eye: [0, 20, -40], right: [1, 0, 0], up: [0, 1, 0], forward: [0, 0, 1], tanHalf: 0.7 }
  const target = { size: [1280, 720], color: {}, depth: {} }

  const sampleStage = (level, out) => {
    smoke.clear()
    puffWrites.length = 0
    for (let f = 0; f < 24; f++) {
      smoke.engine([0, 10, 0], level, 0.05, out)
      smoke.step(0.05)
    }
    smoke.draw(stub('enc'), target, view)
    const emittedLights = []
    smoke.lights({
      quality: 'high', dark: 1, eyeX: 0, eyeY: 20, eyeZ: -40, fwdX: 0, fwdY: 0, fwdZ: 1,
      addPoint: (...args) => emittedLights.push(args),
      addSpot: () => {},
      addVehicle: () => {},
      addStreetLamps: () => {},
    })
    const buf = puffWrites[puffWrites.length - 1] ?? new Float32Array(0)
    const rows = []
    for (let i = 0; i < buf.length; i += 12) {
      rows.push({ r: buf[i + 4], g: buf[i + 5], b: buf[i + 6], a: buf[i + 7], heat: buf[i + 8], late: buf[i + 11] })
    }
    return { rows, emittedLights }
  }

  const s0 = sampleStage(0.20, [1, 0, 0])
  check(s0.rows.length === 0, 'level < 0.25 emits no engine puffs')

  const s1 = sampleStage(0.38, [1, 0, 0])
  check(
    s1.rows.length > 0 && s1.rows.every((p) => p.r >= 0.84 && p.heat === 0),
    `Stage 1 (0.38) emits pure white radiator steam with zero soot or flame (${s1.rows.length} puffs)`,
  )

  const s2 = sampleStage(0.65, [1, 0, 0])
  const s2Dark = s2.rows.filter((p) => p.r < 0.45 && p.heat === 0)
  const s2Warm = s2.rows.filter((p) => p.r >= 0.65 && p.r > p.b && p.heat === 0)
  check(
    s2Dark.length > 0 && s2Warm.length > 0 && s2.rows.every((p) => p.heat === 0),
    `Stage 2 (0.65) emits dark-grey oil smoke (${s2Dark.length}) + warm wisps (${s2Warm.length}) with no flame`,
  )

  const s3 = sampleStage(0.85, [1, 0, 0])
  const s3Flames = s3.rows.filter((p) => p.late < 0 && p.heat >= 0.78)
  const s3Primary = s3Flames.filter((p) => Math.abs(p.a - 0.24) < 0.001)
  const s3Soot = s3.rows.filter((p) => p.r < 0.30 && p.heat === 0)
  check(
    s3Flames.length === 6 && s3Primary.length === 1 && s3Soot.length > 0 && s3.emittedLights.length > 0,
    `Stage 3 (0.85) emits 6 roaring attached flame tongues (1 primary) + thick dark soot (${s3Soot.length}) + firelight (${s3.emittedLights.length})`,
  )

  // Stationary charred hulk with out=undefined at level=1.0!
  const hulk = sampleStage(1.0, undefined)
  const hulkFlames = hulk.rows.filter((p) => p.late < 0 && p.heat >= 0.78)
  const hulkPrimary = hulkFlames.filter((p) => Math.abs(p.a - 0.24) < 0.001 && p.heat >= 0.95)
  const hulkSoot = hulk.rows.filter((p) => p.r < 0.30 && p.heat === 0)
  check(
    hulkFlames.length === 6 && hulkPrimary.length === 1 && hulkSoot.length > 0 && hulk.emittedLights.length > 0,
    `stationary charred hulk (level=1.0, out=undefined) emits 6 flame tongues (1 primary) + dark soot (${hulkSoot.length}) + firelight`,
  )

  // World-clock freeze (worldRate = 0): engine skips spawning across all 3 stages!
  smoke.clear()
  smoke.setRate(0)
  for (let i = 0; i < 30; i++) {
    smoke.engine([0, 10, 0], 0.4, 1 / 60)
    smoke.engine([0, 10, 0], 0.65, 1 / 60)
    smoke.engine([0, 10, 0], 1.0, 1 / 60)
  }
  smoke.step(0)
  check(smoke.live === 0, 'engine skips spawning across all 3 stages when worldRate === 0')
  smoke.setRate(1)
}

console.log('6. panelCoarseBox parity across all 4 front axes:')
{
  const fronts = [
    [1, 0, 0],
    [-1, 0, 0],
    [0, 0, 1],
    [0, 0, -1],
  ]
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
  const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
  for (let front = 0; front < 4; front++) {
    const size = front < 2 ? [45, 13, 19] : [19, 13, 45]
    const fwd = fronts[front]
    const right = [-fwd[2], 0, fwd[0]]
    const center = (p) => {
      const box = panelCoarseBox(size, front, p)
      for (let a = 0; a < 3; a++) {
        assert.ok(box[a] < box[a + 3] && box[a + 3] <= size[a], `front=${front} panel=${p} axis=${a} invalid`)
      }
      return [(box[0] + box[3]) * 0.5, (box[1] + box[4]) * 0.5, (box[2] + box[5]) * 0.5]
    }
    const fb = center(0), rb = center(1), hood = center(2), trunk = center(3), dl = center(4), dr = center(5)
    check(dot(sub(fb, rb), fwd) > 20, `front=${front} frontBumper ahead of rearBumper`)
    check(dot(sub(hood, trunk), fwd) > 15, `front=${front} hood ahead of trunk`)
    check(hood[1] > fb[1], `front=${front} hood above frontBumper`)
    check(dot(sub(dr, dl), right) > 10, `front=${front} doorR right of doorL`)
  }
}

console.log('\n7. Two intersecting cuts through a dented, already-cropped car (core.wasm -> remapCoarseClip -> heroSupportCovered, #1148):')
{
  const wasmBytes = await readFile(new URL('../../engine/page/core.wasm', import.meta.url))
  const loadCore = async () => {
    const c = (await WebAssembly.instantiate(wasmBytes, {})).instance.exports
    c.fine_cells(1)
    c.bodies_set_env?.(1, 0, 0)
    return c
  }
  const quatRotate = (q, v) => {
    const [qx, qy, qz, qw] = q
    const tx = 2 * (qy * v[2] - qz * v[1])
    const ty = 2 * (qz * v[0] - qx * v[2])
    const tz = 2 * (qx * v[1] - qy * v[0])
    return [
      v[0] + qw * tx + (qy * tz - qz * ty),
      v[1] + qw * ty + (qz * tx - qx * tz),
      v[2] + qw * tz + (qx * ty - qy * tx),
    ]
  }
  const localToWorld = (body, local) => {
    const rel = [local[0] - body.com[0], local[1] - body.com[1], local[2] - body.com[2]]
    const r = quatRotate(body.rot, rel)
    return [body.pos[0] + r[0], body.pos[1] + r[1], body.pos[2] + r[2]]
  }
  // Build a coarse 10 cm car body (42x10x18) with unique per-cell encoded shade bits so any 1-cell offset drift
  // is caught immediately by both material-kind equality AND backing coverage.
  const buildCoarseCar = () => {
    const size = [42, 10, 18]
    const [w, h, d] = size
    const cells = new Uint16Array(w * h * d)
    const set = (x, y, z, mat) => {
      const shade = ((x * 7 + y * 13 + z * 5) % 24) + 4
      cells[(y * d + z) * w + x] = (mat & 15) | (shade << 8)
    }
    for (let y = 2; y < 10; y++) {
      for (let z = 1; z < 17; z++) {
        for (let x = 0; x < 42; x++) {
          const cabin = y >= 6
          if (cabin && (x < 10 || x >= 31)) continue
          const x0 = cabin ? 10 : 0, x1 = cabin ? 30 : 41, y0 = cabin ? 6 : 2, y1 = cabin ? 9 : 5
          if (x === x0 || x === x1 || z === 1 || z === 16 || y === y0 || y === y1) {
            set(x, y, z, cabin && y > 6 && y < 9 ? MAT_GLASS : MAT_STEEL)
          }
        }
      }
    }
    // Solidify floor & inner bulkhead bridges so all 4 quadrants remain connected before cutting and cleanly split on X=12 & Z=6.
    for (let z = 1; z < 17; z++) for (let x = 0; x < 42; x++) set(x, 2, z, MAT_STEEL)
    const low = [100, 10, 200]
    const motor = {
      front: 0, grip: 1, power: 180, top: 240, steer: 0.45, hover: 0, lift: 0, upright: 0, turns: 0, jump: 0, tough: 24000,
      feet: [
        { at: [34, 3, 2], reach: 3.5, steers: true, drives: true },
        { at: [34, 3, 15], reach: 3.5, steers: true, drives: true },
        { at: [7, 3, 2], reach: 3.5, steers: false, drives: true },
        { at: [7, 3, 15], reach: 3.5, steers: false, drives: true },
      ],
    }
    return { size, low, cells, motor }
  }
  const spawnCoarseCar = (core, spec) => {
    const room = core.edits_room(spec.cells.length)
    new Int32Array(core.memory.buffer, room, spec.cells.length).set(spec.cells)
    const n = core.living_spawn(...spec.size, ...spec.low, 0)
    const id = core.living_last()
    const m = Float32Array.from([
      spec.motor.front, spec.motor.grip, spec.motor.power, spec.motor.top, spec.motor.steer,
      spec.motor.hover, spec.motor.lift, spec.motor.upright, spec.motor.turns, spec.motor.jump, spec.motor.tough,
      ...spec.motor.feet.flatMap((f) => [...f.at, f.reach, f.steers ? 1 : 0, f.drives ? 1 : 0]),
    ])
    const mRoom = core.edits_room(m.length)
    new Float32Array(core.memory.buffer, mRoom, m.length).set(m)
    assert.equal(core.living_motor(id, m.length), 1, 'living_motor succeeded')
    const spawnTold = readTold(new Uint32Array(core.memory.buffer, core.bodies_words(), n).slice())
    const born = spawnTold.born.find((b) => b.id === id)
    assert.ok(born, 'spawn BORN emitted')
    let pose = { pos: [born.low[0] + born.com[0], born.low[1] + born.com[1], born.low[2] + born.com[2]], rot: [0, 0, 0, 1], com: [...born.com], low: [...born.low], size: [...born.size] }
    const track = (told) => {
      for (const b of told.born) if (b.id === id) { pose.com = [...b.com]; pose.low = [...b.low]; pose.size = [...b.size] }
      for (const mv of told.moves) if (mv.id === id) { pose.pos = [...mv.pos]; pose.rot = [...mv.rot] }
    }
    track(spawnTold)
    // Advance a few ticks in zero-gravity / free space (no ground needed) so physics state is live.
    for (let i = 0; i < 4; i++) {
      const wn = core.bodies_advance(1 / 60)
      track(readTold(new Uint32Array(core.memory.buffer, core.bodies_words(), wn).slice()))
    }
    return { id, pose, track }
  }

  // Generate exterior skin probes on all 6 outward face directions of intact coarse cells, sitting 0.15*per proud
  // along the outward normal (matching curved HMS1 skins) with backing depth encoded via `heroBackingStep`.
  const buildBackingProbes = (spec, shift, per) => {
    const [w, h, d] = spec.size
    const surf = heroSurfaceOccupancy({ size: spec.size, kinds: spec.cells })
    const solidAt = (gx, gy, gz) => {
      const x = Math.floor(gx), y = Math.floor(gy), z = Math.floor(gz)
      return x >= 0 && x < w && y >= 0 && y < h && z >= 0 && z < d && surf[(y * d + z) * w + x] !== 0
    }
    const dirs = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]
    const probes = []
    for (let y = 0; y < h; y++) {
      for (let z = 0; z < d; z++) {
        for (let x = 0; x < w; x++) {
          if (!surf[(y * d + z) * w + x]) continue
          for (const n of dirs) {
            const nx = x + n[0], ny = y + n[1], nz = z + n[2]
            const outside = nx < 0 || nx >= w || ny < 0 || ny >= h || nz < 0 || nz >= d || spec.cells[(ny * d + nz) * w + nx] === 0
            if (!outside) continue
            // Rest position sits 0.15 coarse cells proud of the exterior cell face.
            const gx = x + 0.5 + n[0] * 0.65
            const gy = y + 0.5 + n[1] * 0.65
            const gz = z + 0.5 + n[2] * 0.65
            const rest = [(gx - shift[0]) * per, (gy - shift[1]) * per, (gz - shift[2]) * per]
            const k = Math.max(0, heroBackingStep(solidAt, rest[0] / per + shift[0], rest[1] / per + shift[1], rest[2] / per + shift[2], n[0], n[1], n[2]))
            const depth = k * 0.25 * per
            const sup = [rest[0] - n[0] * depth, rest[1] - n[1] * depth, rest[2] - n[2] * depth]
            probes.push({ ox: x, oy: y, oz: z, rest, n, sup })
          }
        }
      }
    }
    return probes
  }

  for (const shift of [[0, 0, 0], [-1, 0, 0.5]]) {
    const core = await loadCore()
    const spec = buildCoarseCar()
    const per = 4
    const restSize = [spec.size[0] * per, spec.size[1] * per, spec.size[2] * per]
    const { id, pose, track } = spawnCoarseCar(core, spec)
    const probes = buildBackingProbes(spec, shift, per)
    const intactGrid = { kinds: spec.cells, size: spec.size, origin: [-shift[0], -shift[1], -shift[2]] }
    const intactBacked = probes.filter((p) => heroSupportCovered(intactGrid, 1 / per, p.sup[0], p.sup[1], p.sup[2], p.n[0], p.n[1], p.n[2])).length
    check(intactBacked === probes.length && probes.length > 500, `shift=[${shift.join(',')}] intact coarse car backs 100% of ${probes.length} exterior skin probes`)

    // Dent the front-right quadrant (kept by both Cut 1 X>=14 and Cut 2 Z>=8) BEFORE cutting.
    const deformTracker = new VehicleDeformation()
    const bodyForDeform = { pos: [0, 0, 0], rot: [0, 0, 0, 1], cell: 1 / per, born: { com: [0, 0, 0], size: restSize }, front: 0 }
    const deformHitRest = [36 - shift[0], 4 - shift[1], 14 - shift[2]]
    const deform = deformTracker.recordImpact(id, bodyForDeform, deformHitRest, [1, 0, 0], 140, 12000, {
      min: [(12 - shift[0]) * per, (6 - shift[1]) * per, (4 - shift[2]) * per],
      max: [(28 - shift[0]) * per, (10 - shift[1]) * per, (14 - shift[2]) * per],
    })
    assert.ok(deform && deform.impactCount >= 1, 'pre-cut crash impact recorded')
    const builtPreCut = buildCrashField(deform, false)
    assert.ok(builtPreCut, 'crash_field.rs built pre-cut field')
    showCrashGrid(deform, builtPreCut)
    const dentedProbes = probes.filter((p) => p.ox >= 14 && p.oz >= 8 && Math.hypot(
      crashPointCpu(deform, p.rest, p.n).pos[0] - p.rest[0],
      crashPointCpu(deform, p.rest, p.n).pos[1] - p.rest[1],
      crashPointCpu(deform, p.rest, p.n).pos[2] - p.rest[2],
    ) > 0.5)
    check(dentedProbes.length > 20, `shift=[${shift.join(',')}] pre-cut crash field displaces ${dentedProbes.length} surviving-quadrant probes`)

    // Cut 1: X=12 plane (thickness=2.0) removes low-X tail so surviving car crops with off1[0] >= 12.
    const cut1World = localToWorld(pose, [12, 5, 9])
    const n1 = core.bodies_carve_plane(id, cut1World[0], cut1World[1], cut1World[2], 1, 0, 0, 2.0)
    const told1 = readTold(new Uint32Array(core.memory.buffer, core.bodies_words(), n1).slice())
    track(told1)
    const clip1Self = told1.skinClips.find((c) => c.childId === id && c.parentId === id && c.cutKind === CUT_PLANE)
    const clip1Island = told1.skinClips.find((c) => c.childId !== id && c.parentId === id && c.cutKind === CUT_PLANE)
    assert.ok(clip1Self && clip1Island, 'Cut 1 emitted both self and split-island SKIN_CLIPs')
    check(clip1Self.off[0] >= 12, `shift=[${shift.join(',')}] Cut 1 shifted surviving car born (off1=[${clip1Self.off.join(',')}])`)

    const grid1 = remapCoarseClip(clip1Self, shift, intactGrid)
    const plane1 = clipHeroPlane(clip1Self, shift, per)
    assert.ok(plane1, 'Cut 1 produced rest-space cleave plane')
    near(grid1.origin[0], clip1Self.off[0] - shift[0], 1e-6, 'grid1.origin.x === clip1.off.x - shift.x')
    near(grid1.origin[2], clip1Self.off[2] - shift[2], 1e-6, 'grid1.origin.z === clip1.off.z - shift.z')

    // Cut 2: intersecting Z=6 plane through the ALREADY-CROPPED surviving car (orig_born point [26, 5, 6]).
    const cut2LocalInCropped = [26 - clip1Self.off[0], 5 - clip1Self.off[1], 6 - clip1Self.off[2]]
    const cut2World = localToWorld(pose, cut2LocalInCropped)
    const n2 = core.bodies_carve_plane(id, cut2World[0], cut2World[1], cut2World[2], 0, 0, 1, 2.0)
    const told2 = readTold(new Uint32Array(core.memory.buffer, core.bodies_words(), n2).slice())
    track(told2)
    const clip2Self = told2.skinClips.find((c) => c.childId === id && c.parentId === id && c.cutKind === CUT_PLANE)
    const clip2Island = told2.skinClips.find((c) => c.childId !== id && c.parentId === id && c.cutKind === CUT_PLANE)
    assert.ok(clip2Self && clip2Island, 'Cut 2 emitted both self and split-island SKIN_CLIPs')
    check(
      clip2Self.off[0] >= clip1Self.off[0] && clip2Self.off[2] >= 6,
      `shift=[${shift.join(',')}] Cut 2 emitted cumulative crop off2=[${clip2Self.off.join(',')}]`,
    )
    check(
      Math.abs(clip2Self.params[0] - 26) < 0.35 && Math.abs(clip2Self.params[2] - 6) < 0.35,
      `shift=[${shift.join(',')}] Cut 2 params stay in orig_born space (${clip2Self.params.slice(0, 3).map((v) => v.toFixed(1)).join(',')})`,
    )

    // Chain remapCoarseClip from Cut 1's cropped grid onto Cut 2's surviving car AND Cut 2's split island.
    const grid2 = remapCoarseClip(clip2Self, shift, grid1)
    const gridIsland2 = remapCoarseClip(clip2Island, shift, grid1)
    const plane2Self = clipHeroPlane(clip2Self, shift, per)
    const plane2Island = clipHeroPlane(clip2Island, shift, per)
    assert.ok(plane2Self && plane2Island, 'Cut 2 produced rest-space cleave planes for self and island')

    // Verify cell-by-cell material parity against original intact grid (catches any 1-cell shift drift).
    const verifyMaterialParity = (grid, clip, label) => {
      const [gw, gh, gd] = grid.size
      const [ow, , od] = spec.size
      let solidCount = 0
      for (let y = 0; y < gh; y++) for (let z = 0; z < gd; z++) for (let x = 0; x < gw; x++) {
        const k = grid.kinds[(y * gd + z) * gw + x]
        if (!k) continue
        solidCount++
        const origK = spec.cells[((y + clip.off[1]) * od + (z + clip.off[2])) * ow + (x + clip.off[0])]
        assert.equal(k, origK, `${label} material mismatch at (${x},${y},${z}) + off=[${clip.off.join(',')}]`)
      }
      assert.ok(solidCount > 20, `${label} retained solid cells (${solidCount})`)
    }
    verifyMaterialParity(grid2, clip2Self, `shift=[${shift.join(',')}] Cut 2 self`)
    verifyMaterialParity(gridIsland2, clip2Island, `shift=[${shift.join(',')}] Cut 2 island`)

    // Verify all 4 quadrants of rest-space backing registration + plane half-spaces.
    const evalPlane = (pl, p) => pl[0] * p[0] + pl[1] * p[1] + pl[2] * p[2] + pl[3]
    const cov = (g, p) => heroSupportCovered(g, 1 / per, p.sup[0], p.sup[1], p.sup[2], p.n[0], p.n[1], p.n[2])
    const qKept = probes.filter((p) => p.ox >= 14 && p.oz >= 8)
    const qIsland2 = probes.filter((p) => p.ox >= 14 && p.oz <= 4)
    const qCut1 = probes.filter((p) => p.ox <= 10)
    assert.ok(qKept.length > 50 && qIsland2.length > 20 && qCut1.length > 20, 'all quadrants populated')

    const keptMiss = qKept.filter((p) => !cov(grid2, p) || evalPlane(plane1, p.rest) < -1e-3 || evalPlane(plane2Self, p.rest) < -1e-3 || cov(gridIsland2, p))
    const island2Miss = qIsland2.filter((p) => cov(grid2, p) || !cov(gridIsland2, p) || evalPlane(plane1, p.rest) < -1e-3 || evalPlane(plane2Island, p.rest) < -1e-3)
    const cut1Leak = qCut1.filter((p) => cov(grid2, p) || cov(gridIsland2, p))
    check(
      keptMiss.length === 0 && island2Miss.length === 0 && cut1Leak.length === 0,
      `shift=[${shift.join(',')}] 2 intersecting cuts preserve 100% rest-space backing across all quadrants (${qKept.length} kept, ${qIsland2.length} island2, ${qCut1.length} severed)`,
    )

    // Dented probes in the surviving quadrant remain physically displaced by deform while their undeformed rest support stays 100% backed.
    const dentedStillBacked = dentedProbes.every((p) => cov(grid2, p) && evalPlane(plane1, p.rest) >= -1e-3 && evalPlane(plane2Self, p.rest) >= -1e-3)
    check(dentedStillBacked, `shift=[${shift.join(',')}] all ${dentedProbes.length} pre-cut dented probes keep rest-space backing after 2 intersecting cuts`)

    // Negative check: mis-treating clip2Self.off as a delta added onto off1 MUST break backing registration.
    const doubleShiftedGrid = {
      kinds: grid2.kinds,
      size: grid2.size,
      origin: [grid2.origin[0] + clip1Self.off[0], grid2.origin[1] + clip1Self.off[1], grid2.origin[2] + clip1Self.off[2]],
    }
    const doubleShiftDrops = qKept.filter((p) => !cov(doubleShiftedGrid, p)).length
    check(doubleShiftDrops > qKept.length * 0.3, `shift=[${shift.join(',')}] negative check: double-applying crop offset breaks registration (${doubleShiftDrops}/${qKept.length} probes dropped)`)

    // Negative check for non-zero shift: forgetting `-shift` on intact prevOrigin (old living.ts:3453 bug) corrupts remapped material kinds!
    if (shift.some((v) => v !== 0)) {
      const buggyPrev = { kinds: spec.cells, size: spec.size, origin: [0, 0, 0] }
      const buggyRemap = remapCoarseClip(clip1Island, shift, buggyPrev)
      let mismatches = 0
      const [bw, bh, bd] = buggyRemap.size
      const [ow, , od] = spec.size
      for (let y = 0; y < bh; y++) for (let z = 0; z < bd; z++) for (let x = 0; x < bw; x++) {
        const k = buggyRemap.kinds[(y * bd + z) * bw + x]
        const origK = spec.cells[((y + clip1Island.off[1]) * od + (z + clip1Island.off[2])) * ow + (x + clip1Island.off[0])]
        if (k !== origK) mismatches++
      }
      check(mismatches > 50, `shift=[${shift.join(',')}] negative check: zero-origin prev corrupts split-chunk kinds (${mismatches} mismatches)`)
    }
  }

  // Also test intersecting plane + capsule cut through an already-cropped car.
  {
    const core = await loadCore()
    const spec = buildCoarseCar()
    const shift = [-1, 0, 0.5]
    const per = 4
    const { id, pose, track } = spawnCoarseCar(core, spec)
    const probes = buildBackingProbes(spec, shift, per)
    const intactGrid = { kinds: spec.cells, size: spec.size, origin: [-shift[0], -shift[1], -shift[2]] }

    const cut1W = localToWorld(pose, [12, 5, 9])
    const n1 = core.bodies_carve_plane(id, cut1W[0], cut1W[1], cut1W[2], 1, 0, 0, 2.0)
    const told1 = readTold(new Uint32Array(core.memory.buffer, core.bodies_words(), n1).slice())
    track(told1)
    const clip1 = told1.skinClips.find((c) => c.childId === id && c.parentId === id)
    assert.ok(clip1 && clip1.off[0] >= 12)
    const grid1 = remapCoarseClip(clip1, shift, intactGrid)

    // Intersecting capsule crossing the Cut 1 face along the right shoulder/side wall (orig_born [13, 5, 16] -> [26, 5, 16], radius 2.5).
    const capA = localToWorld(pose, [13 - clip1.off[0], 5 - clip1.off[1], 16 - clip1.off[2]])
    const capB = localToWorld(pose, [26 - clip1.off[0], 5 - clip1.off[1], 16 - clip1.off[2]])
    const n2 = core.bodies_carve_capsule(id, capA[0], capA[1], capA[2], capB[0], capB[1], capB[2], 2.5, 0)
    const told2 = readTold(new Uint32Array(core.memory.buffer, core.bodies_words(), n2).slice())
    track(told2)
    const clipCap = told2.skinClips.find((c) => c.childId === id && c.parentId === id && c.cutKind === CUT_CAPSULE)
    assert.ok(clipCap, 'intersecting capsule emitted self SKIN_CLIP cutKind=3')
    check(
      Math.abs(clipCap.params[0] - 13) < 0.35 && Math.abs(clipCap.params[3] - 26) < 0.35 && Math.abs(clipCap.params[5] - 16) < 0.35,
      'intersecting capsule endpoints stay in orig_born coords after prior plane crop',
    )
    const gridCap = remapCoarseClip(clipCap, shift, grid1)
    const distToSeg = (px, py, pz) => {
      const ax = 13, ay = 5, az = 16, bx = 26, by = 5, bz = 16
      const abx = bx - ax, aby = by - ay, abz = bz - az
      const t = Math.max(0, Math.min(1, ((px - ax) * abx + (py - ay) * aby + (pz - az) * abz) / (abx * abx + aby * aby + abz * abz)))
      return Math.hypot(px - (ax + abx * t), py - (ay + aby * t), pz - (az + abz * t))
    }
    const untouchedFar = probes.filter((p) => p.ox >= 34 && p.oz <= 4)
    const carvedInside = probes.filter((p) => p.ox >= 15 && p.ox <= 24 && distToSeg(p.ox + 0.5, p.oy + 0.5, p.oz + 0.5) < 1.8)
    check(
      untouchedFar.length > 10 && untouchedFar.every((p) => heroSupportCovered(gridCap, 1 / per, p.sup[0], p.sup[1], p.sup[2], p.n[0], p.n[1], p.n[2])),
      `plane + intersecting capsule keeps ${untouchedFar.length} far surviving probes 100% backed`,
    )
    check(
      carvedInside.length > 10 && carvedInside.every((p) => !heroSupportCovered(gridCap, 1 / per, p.sup[0], p.sup[1], p.sup[2], p.n[0], p.n[1], p.n[2])),
      `plane + intersecting capsule clears backing for all ${carvedInside.length} probes inside capsule bore`,
    )
  }
}

console.log('\n8. End-to-end living.ts coarseHero repeated intersecting cuts + dents + grandchild chunk provenance (#1148):')
{
  // Minimal browser stubs for importing `living.ts` in pure Node.
  const mkEl = () => ({
    hidden: false, textContent: '', innerHTML: '', dataset: {}, className: '',
    style: { setProperty() {}, removeProperty() {} },
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    append() {}, appendChild() {}, replaceChildren() {}, remove() {},
    checkVisibility: () => true, setAttribute() {}, addEventListener() {}, removeEventListener() {},
    querySelector: () => mkEl(), querySelectorAll: () => Array.from({ length: 12 }, mkEl),
    firstChild: { data: '' },
  })
  globalThis.document ??= {
    documentElement: mkEl(), head: mkEl(), body: mkEl(), createElement: mkEl,
    getElementById: () => null, querySelector: () => null, querySelectorAll: () => [],
    addEventListener() {}, removeEventListener() {}, hidden: false,
  }
  globalThis.window ??= globalThis
  globalThis.matchMedia ??= () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
  globalThis.addEventListener ??= () => {}
  globalThis.removeEventListener ??= () => {}

  const { living } = await import('../vehicles/living/controller.ts')
  const wasmBytes = await readFile(new URL('../../engine/page/core.wasm', import.meta.url))
  const core = (await WebAssembly.instantiate(wasmBytes, {})).instance.exports
  core.fine_cells(1)
  core.bodies_set_env?.(1, 0, 0)

  const moving = new Map()
  const lookPieces = []
  const vanished = []
  const makePiece = (b, extra = {}) => ({
    id: b.id,
    born: { size: [...b.size], com: [...b.com], low: [...b.low], cells: b.cells, faces: b.faces ?? new Uint32Array(0) },
    pos: [b.low[0] + b.com[0], b.low[1] + b.com[1], b.low[2] + b.com[2]],
    rot: [0, 0, 0, 1],
    cell: 1,
    destroy() { this.destroyed = true },
    ...extra,
  })
  let alive
  const feedWords = (nWords, extraAnswer = {}) => {
    const words = nWords > 0 ? new Uint32Array(core.memory.buffer, core.bodies_words(), nWords).slice() : new Uint32Array(0)
    const told = readTold(words)
    for (const b of told.born) {
      const cur = moving.get(b.id)
      if (cur) {
        cur.born = { size: [...b.size], com: [...b.com], low: [...b.low], cells: b.cells, faces: b.faces ?? new Uint32Array(0) }
      } else {
        moving.set(b.id, makePiece(b))
      }
    }
    for (const mv of told.moves) {
      const p = moving.get(mv.id)
      if (p) { p.pos = [...mv.pos]; p.rot = [...mv.rot] }
    }
    for (const id of told.broke) moving.delete(id)
    for (const g of told.gone) moving.delete(g.id)
    alive.heard({ ...extraAnswer }, told)
    return told
  }
  alive = living({
    send(ask) {
      if (ask.spawn) {
        const s = ask.spawn
        const room = core.edits_room(s.cells.length)
        new Int32Array(core.memory.buffer, room, s.cells.length).set(s.cells)
        const n = core.living_spawn(...s.size, ...s.low, 0)
        const id = core.living_last()
        const mRoom = core.edits_room(s.motor.length)
        new Float32Array(core.memory.buffer, mRoom, s.motor.length).set(s.motor)
        if (id) core.living_motor(id, s.motor.length)
        feedWords(n, { spawned: id })
      } else if (ask.vanish !== undefined) {
        vanished.push(ask.vanish)
      }
    },
    wake() {},
    piece: (id) => moving.get(id),
    input: {
      held: () => false, turn: () => [0, 0], stick: [0, 0], push: () => () => {},
      live: () => true, top: 'moving', locked: false, always() {}, use() {}, hold() {}, thumb: null, stickSide: 'left',
    },
    hud: { panel: mkEl, cue: () => ({ remove() {} }), card() {}, notice() {} },
    pose: { x: 10, y: 3, z: 20, yaw: 0, pitch: 0 },
    look: (kinds, size) => {
      const p = makePiece({ id: 0, cells: 0, size: [...size], com: [0, 0, 0], low: [0, 0, 0] }, { skin: kinds })
      lookPieces.push(p)
      return p
    },
    refitLook() {},
    heroRenderer: async () => {
      const mkSkin = (id, generation) => ({
        id,
        generation,
        hasEngineBay: false,
        heat: { revision: 0, owe() {}, seedBlast() {} },
        release() {},
      })
      return {
        async loadSkin(id, generation) { return mkSkin(id, generation) },
        forkSkin(_parent, id, generation) { return mkSkin(id, generation) },
        releaseSkin() {},
      }
    },
    ground: () => 0,
    rate: () => 1,
    dropped: (id) => moving.delete(id),
  })

  // Build coarse car with non-zero fractional restBox.low = [-1, 0, 0.5] and zero fine voxel skin.
  const size = [42, 10, 18]
  const [w, h, d] = size
  const cells = new Uint16Array(w * h * d)
  for (let y = 2; y < 10; y++) for (let z = 1; z < 17; z++) for (let x = 0; x < 42; x++) {
    const cabin = y >= 6
    if (cabin && (x < 10 || x >= 31)) continue
    const x0 = cabin ? 10 : 0, x1 = cabin ? 30 : 41, y0 = cabin ? 6 : 2, y1 = cabin ? 9 : 5
    if (x === x0 || x === x1 || z === 1 || z === 16 || y === y0 || y === y1 || y === 2) {
      const shade = ((x * 7 + y * 13 + z * 5) % 24) + 4
      cells[(y * d + z) * w + x] = (cabin && y > 6 && y < 9 ? MAT_GLASS : MAT_STEEL) | (shade << 8)
    }
  }
  const restLow = [-1, 0, 0.5]
  const per = 4
  const carThing = await alive.spawn({
    name: 'Test CoarseHero',
    size,
    low: [100, 10, 200],
    cells,
    hero: {
      descriptor: { version: 1, url: '/test.hms', sha256: 'a'.repeat(64), byteLength: 64 },
      charts: [],
      restBox: { size: [w * per, h * per, d * per], per, low: restLow },
    },
    motor: {
      front: 0, grip: 1, power: 180, top: 240, steer: 0.45, hover: 0, lift: 0, upright: 0, turns: 0, jump: 0, tough: 24000,
      feet: [
        { at: [34, 3, 2], reach: 3.5, steers: true, drives: true },
        { at: [34, 3, 15], reach: 3.5, steers: true, drives: true },
        { at: [7, 3, 2], reach: 3.5, steers: false, drives: true },
        { at: [7, 3, 15], reach: 3.5, steers: false, drives: true },
      ],
    },
    seats: [[20, 6, 9]],
  })
  // Flush microtasks so async `loadHero` attaches `piece.hero` before cutting.
  for (let i = 0; i < 10 && !lookPieces[0]?.hero; i++) await Promise.resolve()
  assert.ok(lookPieces[0]?.hero, 'loadHero attached WornHero onto coarseHero car')
  alive.frame(1 / 60)

  // Dent the car via `alive.struck` BEFORE cutting and snapshot the dent values (never compare live object to itself).
  const bodyBefore = moving.get(carThing.id)
  const hitWorld = [bodyBefore.pos[0] + 15, bodyBefore.pos[1], bodyBefore.pos[2] + 5]
  alive.heard({}, { born: [], gone: [], broke: [], moves: [], dust: [], live: [], figures: [], poses: [], skinClips: [], struck: [{ a: carThing.id, b: 0, at: hitWorld, speed: 120, push: 11000, kindA: MAT_STEEL, kindB: 1, flags: 0, took: [120, 0], way: [-1, 0, 0] }] })
  alive.frame(1 / 60)
  const preDent = alive.damage(carThing)
  assert.ok(preDent && preDent.impactCount >= 1, 'living.ts coarseHero recorded pre-cut crash-field impact')
  const preImpactCount = preDent.impactCount
  const preImpactPt = [preDent.impacts[0], preDent.impacts[1], preDent.impacts[2]]
  check(true, `living.ts coarseHero recorded pre-cut impact (impactCount=${preImpactCount})`)

  const quatRotate = (q, v) => {
    const [qx, qy, qz, qw] = q
    const tx = 2 * (qy * v[2] - qz * v[1])
    const ty = 2 * (qz * v[0] - qx * v[2])
    const tz = 2 * (qx * v[1] - qy * v[0])
    return [v[0] + qw * tx + (qy * tz - qz * ty), v[1] + qw * ty + (qz * tx - qx * tz), v[2] + qw * tz + (qx * ty - qy * tx)]
  }
  const worldAtOrig = (body, origLocal) => {
    const off = [body.born.low[0] - carThing.low[0], body.born.low[1] - carThing.low[1], body.born.low[2] - carThing.low[2]]
    const rel = [origLocal[0] - off[0] - body.born.com[0], origLocal[1] - off[1] - body.born.com[1], origLocal[2] - off[2] - body.born.com[2]]
    const r = quatRotate(body.rot, rel)
    return [body.pos[0] + r[0], body.pos[1] + r[1], body.pos[2] + r[2]]
  }
  // Cell-by-cell material parity against original intact `cells` catches any 1-cell shift drift or dropped source grid!
  const assertLiveMaterialParity = (live, clip, label) => {
    assert.ok(live, `${label} has live hero occupancy`)
    const [lw, lh, ld] = live.size
    let solid = 0
    for (let y = 0; y < lh; y++) for (let z = 0; z < ld; z++) for (let x = 0; x < lw; x++) {
      const k = live.kinds[(y * ld + z) * lw + x]
      const origK = cells[((y + clip.off[1]) * d + (z + clip.off[2])) * w + (x + clip.off[0])]
      const bit = (clip.mask[((y * ld + z) * lw + x) >>> 5] >>> (((y * ld + z) * lw + x) & 31)) & 1
      assert.equal(k, bit ? origK : 0, `${label} kind mismatch at (${x},${y},${z}) + off=[${clip.off.join(',')}]`)
      if (k) solid++
    }
    assert.ok(solid > 10, `${label} retained ${solid} exact solid cells`)
    return solid
  }

  // Cut 1: X=12 plane (crops surviving car's born by +13 on X and spawns island1 at X in [0..10]).
  const c1W = worldAtOrig(moving.get(carThing.id), [12, 5, 9])
  const t1 = feedWords(core.bodies_carve_plane(carThing.id, c1W[0], c1W[1], c1W[2], 1, 0, 0, 2.0))
  alive.frame(1 / 60)
  const clip1Self = t1.skinClips.find((c) => c.childId === carThing.id && c.parentId === carThing.id)
  const clip1Isl = t1.skinClips.find((c) => c.childId !== carThing.id && c.parentId === carThing.id)
  const chunk1 = alive.chunks().find((c) => c.id === clip1Isl?.childId)
  assert.ok(clip1Self && clip1Isl && chunk1, 'Cut 1 spawned coarseHero split chunk1')
  const carLookPiece = lookPieces[0]
  assertLiveMaterialParity(carLookPiece.hero.live, clip1Self, 'Cut 1 surviving car')
  const c1Solid = assertLiveMaterialParity(chunk1.piece.hero?.live, clip1Isl, 'Cut 1 split chunk1')
  check(
    Boolean(chunk1.piece.deform && chunk1.piece.deform.impactCount === preImpactCount && chunk1.piece.deform.per === per),
    `Cut 1 split chunk1 matched ${c1Solid} exact cells and inherited crash-field impacts`,
  )
  // Verify surviving car piece.pos stays anchored at the uncropped restBox.low world coordinate!
  const expectedRestOrigin1 = worldAtOrig(moving.get(carThing.id), restLow)
  for (let a = 0; a < 3; a++) near(carLookPiece.pos[a], expectedRestOrigin1[a], 1e-4, `Cut 1 surviving car rest origin axis ${a}`)
  check(carLookPiece.hero.planes.length === 1 && chunk1.piece.hero?.planes.length === 1, 'Cut 1 attached 1 cleave plane on both surviving car and chunk1')

  // Cut 2 + Cut 3 in ONE single-tick batch: carve BOTH the already-cropped surviving car AND split chunk1 together!
  // Exercises `activeCoarseSource` batch ordering for multi-carve ticks, chunk2 provenance, AND grandchild provenance.
  const c2W = worldAtOrig(moving.get(carThing.id), [26, 5, 6])
  const n2 = core.bodies_carve_plane(carThing.id, c2W[0], c2W[1], c2W[2], 0, 0, 1, 2.0)
  const words2 = new Uint32Array(core.memory.buffer, core.bodies_words(), n2).slice()
  const c3W = worldAtOrig(moving.get(chunk1.id), [5, 5, 9])
  const n3 = core.bodies_carve_plane(chunk1.id, c3W[0], c3W[1], c3W[2], 0, 0, 1, 2.0)
  const words3 = new Uint32Array(core.memory.buffer, core.bodies_words(), n3).slice()
  const combined = new Uint32Array(words2.length + words3.length)
  combined.set(words2, 0)
  combined.set(words3, words2.length)
  const toldBatch = readTold(combined)
  for (const b of toldBatch.born) {
    const cur = moving.get(b.id)
    if (cur) cur.born = { size: [...b.size], com: [...b.com], low: [...b.low], cells: b.cells, faces: b.faces ?? new Uint32Array(0) }
    else moving.set(b.id, makePiece(b))
  }
  for (const mv of toldBatch.moves) {
    const p = moving.get(mv.id)
    if (p) { p.pos = [...mv.pos]; p.rot = [...mv.rot] }
  }
  alive.heard({}, toldBatch)
  alive.frame(1 / 60)

  const postDent = alive.damage(carThing)
  check(postDent && postDent.impactCount === preImpactCount, 'surviving car keeps snapshotted pre-cut impacts un-reframed across 2 intersecting cuts')
  near(postDent.impacts[0], preImpactPt[0], 1e-6, 'impact point X matches pre-cut snapshot after 2 crops')
  near(postDent.impacts[2], preImpactPt[2], 1e-6, 'impact point Z matches pre-cut snapshot after 2 crops')
  const expectedRestOrigin2 = worldAtOrig(moving.get(carThing.id), restLow)
  for (let a = 0; a < 3; a++) near(carLookPiece.pos[a], expectedRestOrigin2[a], 1e-4, `Cut 2 surviving car rest origin axis ${a}`)

  const t2Only = readTold(words2)
  const t3Only = readTold(words3)
  const clip2Self = t2Only.skinClips.find((c) => c.childId === carThing.id && c.parentId === carThing.id)
  const clip2Isl = t2Only.skinClips.find((c) => c.childId !== carThing.id && c.parentId === carThing.id)
  const clip3Self = t3Only.skinClips.find((c) => c.childId === chunk1.id && c.parentId === carThing.id)
  const grandClip = t3Only.skinClips.find((c) => c.childId !== chunk1.id && c.parentId === carThing.id)
  const chunk2 = alive.chunks().find((c) => c.id === clip2Isl?.childId)
  const grandChunk = alive.chunks().find((c) => c.id === grandClip?.childId)
  assert.ok(clip2Self && clip2Isl && clip3Self && grandClip && chunk2 && grandChunk, 'single-tick batch produced surviving car, chunk2, updated chunk1, and grandchild')

  const s2Solid = assertLiveMaterialParity(carLookPiece.hero.live, clip2Self, 'Cut 2 surviving car')
  const c2Solid = assertLiveMaterialParity(chunk2.piece.hero?.live, clip2Isl, 'Cut 2 split chunk2')
  const c1UpdSolid = assertLiveMaterialParity(chunk1.piece.hero?.live, clip3Self, 'Cut 3 updated chunk1')
  const gSolid = assertLiveMaterialParity(grandChunk.piece.hero?.live, grandClip, 'Cut 3 grandchild chunk')
  check(true, `single-tick multi-carve batch preserved exact cell-for-cell kinds (self=${s2Solid}, chunk2=${c2Solid}, chunk1'=${c1UpdSolid}, grand=${gSolid})`)

  near(chunk2.boxOff[0], (clip2Isl.off[0] - restLow[0]) * per, 1e-5, 'chunk2 boxOff.x matches (off - shift) * per')
  near(chunk2.boxOff[2], (clip2Isl.off[2] - restLow[2]) * per, 1e-5, 'chunk2 boxOff.z matches (off - shift) * per')
  check(carLookPiece.hero.planes.length === 2, `Cut 2 surviving car holds both intersecting cleave planes (${carLookPiece.hero.planes.length})`)
  check(chunk2.piece.hero.planes.length === 2, `Cut 2 split chunk inherited Cut 1 plane + got Cut 2 plane (${chunk2.piece.hero.planes.length})`)
  check(
    Boolean(chunk2.piece.deform && chunk2.piece.deform.impactCount === preImpactCount),
    'Cut 2 split chunk inherited crash-field impacts',
  )

  // Verify live `hero.live` populated by `living.ts` directly via `heroSupportCovered` on kept vs island2 rest points!
  const keptRest = [(30.5 - restLow[0]) * per, (5.5 - restLow[1]) * per, (12.5 - restLow[2]) * per]
  const isl2Rest = [(30.5 - restLow[0]) * per, (5.5 - restLow[1]) * per, (2.5 - restLow[2]) * per]
  check(
    heroSupportCovered(carLookPiece.hero.live, carLookPiece.hero.live.scale, keptRest[0], keptRest[1], keptRest[2], 0, 1, 0)
      && !heroSupportCovered(carLookPiece.hero.live, carLookPiece.hero.live.scale, isl2Rest[0], isl2Rest[1], isl2Rest[2], 0, 1, 0)
      && !heroSupportCovered(chunk2.piece.hero.live, chunk2.piece.hero.live.scale, keptRest[0], keptRest[1], keptRest[2], 0, 1, 0)
      && heroSupportCovered(chunk2.piece.hero.live, chunk2.piece.hero.live.scale, isl2Rest[0], isl2Rest[1], isl2Rest[2], 0, 1, 0),
    'living.ts live hero occupancy keeps exact rest-space backing on both surviving car and split chunk2',
  )

  // Verify heroInstance keeps deformOrigin=[0,0,0] on the cropped surviving car and chunk2.
  const inst = heroInstance(carLookPiece, [0, 0, 0])
  const inst2 = heroInstance(chunk2.piece, [0, 0, 0])
  check(
    Boolean(inst && inst.deformOrigin?.every((v) => v === 0) && inst2 && inst2.deformOrigin?.every((v) => v === 0)),
    'heroInstance keeps deformOrigin=[0,0,0] in rest space on both cropped car and chunk2',
  )

  check(!vanished.includes(grandClip.childId), `grandchild chunk id=${grandClip.childId} survived via activeCoarseSource`)
  check(grandChunk.piece.hero?.planes.length === 2, `grandchild chunk inherited Cut 1 plane + got Cut 3 plane (${grandChunk.piece.hero?.planes.length})`)
  check(
    Boolean(grandChunk.piece.deform && grandChunk.piece.deform.impactCount === preImpactCount),
    'grandchild chunk preserved crash-field impacts across 2 splits',
  )

  // Undented-chunk isolation check: clear chunk2's deform (simulating a chunk cut before the car crashed),
  // then cut chunk2 -> its grandchild MUST NOT inherit the root car's dents via `??` fallback!
  chunk2.piece.deform = undefined
  const c4W = worldAtOrig(moving.get(chunk2.id), [26, 5, 2])
  const t4 = feedWords(core.bodies_carve_plane(chunk2.id, c4W[0], c4W[1], c4W[2], 1, 0, 0, 2.0))
  alive.frame(1 / 60)
  const undentedGrandClip = t4.skinClips.find((c) => c.childId !== chunk2.id && c.parentId === carThing.id)
  assert.ok(undentedGrandClip, 'Cut 4 on undented chunk2 emitted grandchild SKIN_CLIP')
  const undentedGrand = alive.chunks().find((c) => c.id === undentedGrandClip.childId)
  assert.ok(undentedGrand, 'undented chunk2 spawned grandchild')
  check(undentedGrand.piece.deform === undefined, 'grandchild of undented chunk does not inherit root car dents')
}

console.log(`\nskin-clip: PASS (${passed} checks)`)
