// #584 Lane 3 verification: fine-skin clipping (2.5 cm precision, crop + surface remap),
// exterior panel stripping (inner chassis preservation & minPaintGuard), window glass shattering
// (all 4 zones, all 4 fronts, real sculpted coupe, accurate centroids), longitudinal hood V-buckling &
// lower bumper drop + cornerDamage in crash-field.ts, per-corner lampMask in lights.ts, and 3-stage engine
// steam/smoke/fire in puffs.ts.
//
//   npm --prefix engine run core && node kits/test/skin-clip.mjs
//   (or `npm --prefix engine run check -- --only skin-clip`, which builds core.wasm first)
import assert from 'node:assert/strict'
import { outsideAir } from '../../engine/page/voxel-shell.ts'
import { GT_COUPE, sculptCoupeScript } from '../../engine/test/fixtures/coupe-shell.ts'
import { buildCrashField, crashPointCpu, showCrashGrid, VehicleDeformation } from '../../engine/page/crash-field.ts'
import { huskLampAt } from '../../engine/page/husk-car.ts'
import { createLocalLights } from '../../engine/page/lights.ts'
import { puffs } from '../../engine/page/puffs.ts'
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
  // Shares of one lamp, so the lamps' own strengths are read and not written down here again: both were changed on purpose
  // (the beam up in #2112 and #2121, the resting tail down in #2124). kits/test/daylight-beams.test.ts holds them.
  const whole = readEmitted('low', undefined, false)
  const HEAD = whole.find((l) => l.dx > 0).cr, TAIL = whole.find((l) => l.dx < 0).cr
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
  // Far enough back that the plume is drawn whole: nearer than 4.5 m it thins, so as not to cover the driver's view (#2504).
  const view = { eye: [0, 20, -80], right: [1, 0, 0], up: [0, 1, 0], forward: [0, 0, 1], tanHalf: 0.7 }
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
      quality: 'high', dark: 1, eyeX: 0, eyeY: 20, eyeZ: -80, fwdX: 0, fwdY: 0, fwdZ: 1,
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

console.log(`\nskin-clip: PASS (${passed} checks)`)
