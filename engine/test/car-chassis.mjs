// Unit tests for Lane 2 (#584):
//   - `sf/chassis.mjs` `buildMechanicalInterior` (combustion & electric powertrains, zero exterior/air bleed,
//     >= 2 cells clearance from every MAT_GLASS cell, passenger cabin clear of `cabin.mjs` overlap)
//   - `sf/chassis.mjs` `panelBoxesOf` alignment with Rust `living.rs::panel_local_box`
//   - `page/told.ts` `SKIN_CLIP = 16` wire decoding and strict `fits()` bounds checks

import assert from 'node:assert/strict'
import { buildMechanicalInterior, CHASSIS_KINDS, PANEL_NAMES, PANEL_ZONES, panelBoxesOf } from '../sf/chassis.mjs'
import { GT_COUPE, outsideAir, sculptCoupeScript } from '../page/car-sculpt.ts'
import { cabinOf, cropToFilled, dropBuried, FLOOR_DEPTH } from '../sf/cabin.mjs'
import { facesWithSmooth } from '../page/fine.ts'
import { fits, read, SKIN_CLIP_TAG } from '../page/told.ts'

const GLASS = 11
const STEEL = 12
const PLASTER = 9
const k = (mat, col) => mat | (col << 8)

/** Builds a clean sealed car shell (without pre-sculpted seats) so we can verify both `GT_COUPE` and an empty shell. */
function makeEmptyHollowCoupe() {
  const { cells, size } = sculptCoupeScript({ ...GT_COUPE, paint: k(STEEL, 16 + 0 * 10 + 4) })
  // Strip any pre-sculpted interior seats/dash from `sculptCoupeScript` by keeping only the 2-cell exterior skin
  // touching outside air (same hollowing step `bake-mesh.mjs` / `sculpt-cars.mjs` runs before `buildMechanicalInterior`).
  const [w, h, d] = size
  const n = w * h * d
  const air = outsideAir(cells, size)
  const skin = new Uint16Array(n)
  const layer = new Uint8Array(n)
  for (let pass = 1; pass <= 2; pass++) {
    for (let y = 0; y < h; y++) {
      for (let z = 0; z < d; z++) {
        for (let x = 0; x < w; x++) {
          const i = x + w * (z + d * y)
          if (!cells[i] || layer[i]) continue
          let near = false
          for (let dy = -1; dy <= 1 && !near; dy++) {
            for (let dz = -1; dz <= 1 && !near; dz++) {
              for (let dx = -1; dx <= 1 && !near; dx++) {
                const nx = x + dx, ny = y + dy, nz = z + dz
                if (nx < 0 || ny < 0 || nz < 0 || nx >= w || ny >= h || nz >= d) {
                  if (pass === 1) near = true
                } else {
                  const j = nx + w * (nz + d * ny)
                  if (pass === 1 ? air[j] : layer[j] === 1) near = true
                }
              }
            }
          }
          if (near) layer[i] = pass + 8
        }
      }
    }
    for (let i = 0; i < n; i++) {
      if (layer[i] > 8) {
        layer[i] -= 8
        skin[i] = cells[i]
      }
    }
  }
  const S = GT_COUPE.per * 10
  const wells = [
    { x: GT_COUPE.wheels[0] * S, y: GT_COUPE.wheelY * S, r: GT_COUPE.wheelR * S },
    { x: GT_COUPE.wheels[1] * S, y: GT_COUPE.wheelY * S, r: GT_COUPE.wheelR * S },
  ]
  return { skin, size, wells }
}

/** Verifies every strict spatial invariant on `buildMechanicalInterior` output. */
function assertInteriorInvariants(outsideKinds, size, result, label) {
  const [w, h, d] = size
  const n = w * h * d
  const air = outsideAir(outsideKinds, size)
  const out = result.kinds
  assert.equal(out.length, n, `${label}: output grid length matches size`)

  let addedCount = 0
  for (let y = 0; y < h; y++) {
    for (let z = 0; z < d; z++) {
      for (let x = 0; x < w; x++) {
        const i = x + w * (z + d * y)
        const before = outsideKinds[i]
        const after = out[i]
        if (before !== 0) {
          assert.equal(after, before, `${label}: exterior skin cell (${x},${y},${z}) must never be overwritten`)
          continue
        }
        if (air[i]) {
          assert.equal(after, 0, `${label}: outside air cell (${x},${y},${z}) must stay empty (zero bleed)`)
          continue
        }
        if (after !== 0) {
          addedCount++
          // Must stay >= 2 cells away (Chebyshev & Euclidean) from EVERY MAT_GLASS cell in outsideKinds.
          for (let dy = -1; dy <= 1; dy++) {
            const ny = y + dy
            if (ny < 0 || ny >= h) continue
            for (let dz = -1; dz <= 1; dz++) {
              const nz = z + dz
              if (nz < 0 || nz >= d) continue
              for (let dx = -1; dx <= 1; dx++) {
                const nx = x + dx
                if (nx < 0 || nx >= w) continue
                const nk = outsideKinds[nx + w * (nz + d * ny)]
                assert.notEqual(
                  nk & 15,
                  GLASS,
                  `${label}: interior cell (${x},${y},${z}) is within 1 cell of MAT_GLASS at (${nx},${ny},${nz})`,
                )
              }
            }
          }
        }
      }
    }
  }
  assert.equal(addedCount, result.added, `${label}: reported added count matches actual written cells`)
  assert.ok(addedCount > 500, `${label}: must populate substantial mechanical interior (got ${addedCount})`)
}

let passed = 0
function test(name, fn) {
  fn()
  passed++
  console.log(`ok  ${name}`)
}

const { skin, size, wells } = makeEmptyHollowCoupe()

test('combustion mechanical interior builds all parts with zero surface/glass bleed', () => {
  const beforeSnap = Uint16Array.from(skin)
  const res = buildMechanicalInterior(skin, size, { powertrain: 'combustion', wells })
  assert.deepEqual(skin, beforeSnap, 'input outsideKinds must not be mutated in place')
  assertInteriorInvariants(skin, size, res, 'combustion')
  for (const part of ['rails', 'crashBeams', 'strutTowers', 'firewall', 'pillars', 'engine', 'valveCover', 'intake', 'radiator']) {
    assert.ok(res.parts[part] > 0, `combustion interior must build ${part} (got ${res.parts[part]})`)
  }
  for (const evOnly of ['frunk', 'inverter', 'hvCables', 'battery']) {
    assert.equal(res.parts[evOnly], 0, `combustion interior must not build EV-only ${evOnly}`)
  }
})

test('hero combustion owns only newly authored internal cells and varies engine cross sections', () => {
  const res = buildMechanicalInterior(skin, size, { powertrain: 'combustion', wells, hero: true })
  assertInteriorInvariants(skin, size, res, 'combustion')
  const [w, h, d] = size
  const sections = new Map()
  let authored = 0
  for (let y = 0; y < h; y++) for (let z = 0; z < d; z++) for (let x = 0; x < w; x++) {
    const i = x + w * (z + d * y)
    assert.equal(res.authored[i], Number(!skin[i] && !!res.kinds[i]))
    if (!res.authored[i]) continue
    authored++
    assert.notEqual(res.kinds[i], 1292)
    assert.notEqual(res.kinds[i], k(STEEL, 16 + 0 * 10 + 4), 'combustion bay must not use toy red valve cover')
    assert.notEqual(res.kinds[i], k(PLASTER, 16 + 16 * 10 + 4), 'combustion bay must not use toy blue hoses')
    if (![CHASSIS_KINDS.sump, CHASSIS_KINDS.engineBlock, CHASSIS_KINDS.cylinderHead].includes(res.kinds[i])) continue
    const section = sections.get(y) ?? new Set()
    section.add(x + w * z)
    sections.set(y, section)
  }
  assert.equal(authored, res.added)
  assert.ok(res.parts.valveCover > 0 && res.parts.radiator > 0)
  assert.ok([...sections].some(([y, a]) => {
    const b = sections.get(y + 1), c = sections.get(y + 2)
    return b && c && new Set([a.size, b.size, c.size]).size === 3
  }), 'stepped sump has three different consecutive contours')
})

test('electric mechanical interior builds frunk, inverter, orange HV cables, skateboard battery with zero bleed', () => {
  const res = buildMechanicalInterior(skin, size, { powertrain: 'electric', wells })
  assertInteriorInvariants(skin, size, res, 'electric')
  for (const part of ['rails', 'crashBeams', 'strutTowers', 'firewall', 'pillars', 'frunk', 'inverter', 'hvCables', 'battery']) {
    assert.ok(res.parts[part] > 0, `electric interior must build ${part} (got ${res.parts[part]})`)
  }
  for (const iceOnly of ['engine', 'valveCover', 'intake', 'radiator']) {
    assert.equal(res.parts[iceOnly], 0, `electric interior must not build ICE-only ${iceOnly}`)
  }
  // Verify HV cables use vivid orange hue (material PLASTER, non-grey vivid orange colour).
  let hvFound = 0
  for (let i = 0; i < res.kinds.length; i++) {
    if (res.kinds[i] === CHASSIS_KINDS.hvCable) hvFound++
  }
  assert.ok(hvFound > 0, 'electric interior must place orange HV cable voxels')
  assert.equal(CHASSIS_KINDS.hvCable & 15, PLASTER)
})

test('mechanical interior leaves passenger cabin clear so cabin.mjs clips zero geometry', () => {
  const [w, h, d] = size
  const per = GT_COUPE.per
  const seats = [
    [17.5, 4.2, 5.5],
    [17.5, 4.2, 13.7],
  ]
  const eye = [19.5, 9.8, 5.5]
  const resComb = buildMechanicalInterior(skin, size, { powertrain: 'combustion', wells, cabin: { seats, eye, per, low: [0, 0, 0] } })
  const resElec = buildMechanicalInterior(skin, size, { powertrain: 'electric', wells, cabin: { seats, eye, per, low: [0, 0, 0] } })

  // Build cabin geometry against the original empty shell via `cabinOf` and verify zero overlap with mechanical cells.
  const cabX0 = Math.floor(w * 0.25), cabX1 = Math.ceil(w * 0.62)
  const cabY0 = Math.floor(h * 0.20), cabY1 = Math.ceil(h * 0.90)
  const cabZ0 = Math.floor(d * 0.16), cabZ1 = Math.ceil(d * 0.84)
  const insideSize = [(cabX1 - cabX0) * 2, (cabY1 - cabY0) * 2, (cabZ1 - cabZ0) * 2]
  const insideLow = [cabX0 / per, cabY0 / per, cabZ0 / per]
  const insideEmpty = { kinds: new Uint16Array(insideSize[0] * insideSize[1] * insideSize[2]), size: insideSize, per: 8, low: insideLow }
  const outside = { kinds: skin, size, per, low: [0, 0, 0] }
  const cab = cabinOf('saloon', insideEmpty, outside, { seats, eye })
  assert.ok(cab.laid > 100, `cabinOf laid ${cab.laid} cells`)

  for (const [label, res] of [['combustion', resComb], ['electric', resElec]]) {
    let overlaps = 0
    for (let y1 = 0; y1 < insideSize[1]; y1++) {
      const y0 = Math.floor((y1 + 0.5) / 2 + cabY0)
      for (let z1 = 0; z1 < insideSize[2]; z1++) {
        const z0 = Math.floor((z1 + 0.5) / 2 + cabZ0)
        for (let x1 = 0; x1 < insideSize[0]; x1++) {
          if (!cab.kinds[x1 + insideSize[0] * (z1 + insideSize[2] * y1)]) continue
          const x0 = Math.floor((x1 + 0.5) / 2 + cabX0)
          // Check only interior passenger zone between rear bulkhead and firewall above underbody pan.
          if (x0 <= res.rearBulkheadX || x0 >= res.firewallX || y0 <= res.underbodyTop) continue
          const i0 = x0 + w * (z0 + d * y0)
          if (!skin[i0] && res.kinds[i0] !== 0) overlaps++
        }
      }
    }
    assert.equal(overlaps, 0, `${label}: mechanical interior must have 0 overlap with cabin.mjs passenger geometry`)
  }
})

// The cabin the bake lays (#584), on this shell with its seats standing high: the hero's fraction box at 9 a cell.
function heroCabin(seatY) {
  const [w, h, d] = size, per = GT_COUPE.per
  const x0 = Math.floor(w * 0.22), x1 = Math.ceil(w * 0.78), y0 = Math.floor(h * 0.14), y1 = Math.ceil(h * 0.92), z0 = Math.floor(d * 0.10), z1 = Math.ceil(d * 0.90)
  const inSize = [x1 - x0, y1 - y0, z1 - z0].map((s) => Math.ceil((s * 9) / per)), low = [x0 / per, y0 / per, z0 / per]
  const seats = [[17.5, seatY, 5.5], [17.5, seatY, 13.7]], eye = [19.5, seatY + 5.6, 5.5]
  const empty = { kinds: new Uint16Array(inSize[0] * inSize[1] * inSize[2]), size: inSize, per: 9, low }
  const cab = cabinOf('suv', empty, { kinds: skin, size, per, low: [0, 0, 0] }, { seats, eye, hero: true })
  return { cab, look: { kinds: cab.kinds, size: inSize, per: 9, low }, seats }
}

test('a cabin is cut to the box of its filled cells and is drawn the same', () => {
  const { cab, look } = heroCabin(4.2)
  assert.ok(cab.laid > 1000, `cabinOf laid ${cab.laid} cells`)
  const surface = cab.surfaceOf(look.kinds)
  assert.ok(surface.length > 100, 'the wheel and the display carry surface words')
  const cut = cropToFilled(look, surface)
  const [w, h, d] = look.size, [cw, ch, cd] = cut.size
  assert.ok(cw * ch * cd < 0.9 * w * h * d, `the box shrinks: ${look.size.join('x')} to ${cut.size.join('x')}`)
  // Every cell is where it was in the body, and none was lost.
  const at = (l, x, y, z) => l.kinds[(y * l.size[2] + z) * l.size[0] + x]
  let moved = 0, kept = 0
  for (let y = 0; y < h; y++) for (let z = 0; z < d; z++) for (let x = 0; x < w; x++) {
    const k = at(look, x, y, z), [X, Y, Z] = [x - cut.cut[0], y - cut.cut[1], z - cut.cut[2]]
    const inside = X >= 0 && Y >= 0 && Z >= 0 && X < cw && Y < ch && Z < cd
    if (k && !(inside && at({ ...cut, size: cut.size }, X, Y, Z) === k)) moved++
    if (k) kept++
  }
  assert.equal(moved, 0, `${moved} of ${kept} cells moved or were lost`)
  for (let a = 0; a < 3; a++) assert.ok(Math.abs(cut.low[a] - (look.low[a] + cut.cut[a] / 9)) < 1e-12, 'low moves by the cells cut')
  // The smoother makes the same faces and the same smooth words, moved by the cut (#584: identical on the Polygon,
  // Furia and Steiner records too).
  const a = facesWithSmooth(look.kinds, look.size, undefined, surface), b = facesWithSmooth(cut.kinds, cut.size, undefined, cut.surface)
  const shifted = a.faces.slice()
  for (let i = 0; i < shifted.length; i += 2) {
    const v = shifted[i]
    shifted[i] = (((v & 1023) - cut.cut[0]) | ((((v >>> 10) & 1023) - cut.cut[1]) << 10) | ((((v >>> 20) & 1023) - cut.cut[2]) << 20) | (v & 0xc0000000)) >>> 0
  }
  assert.deepEqual([...shifted], [...b.faces])
  assert.deepEqual([...a.smooth], [...b.smooth])
})

test('the cabin floor is its top FLOOR_DEPTH, not a slab down to the pan', () => {
  // Seats standing 45 cm over the shell's floor: the floor line (the seat's foot less 17 cm) stands well over it, and
  // the cabin used to fill everything under that line (the Polygon's 30 cm, 504 thousand cells).
  const { look, seats } = heroCabin(4.5)
  const floorTop = seats[0][1] / 10 - 0.17, [w, h, d] = look.size
  let under = 0, floor = 0
  for (let y = 0; y < h; y++) {
    const Y = (look.low[1] + (y + 0.5) / 9) / 10
    for (let i = (y * d) * w; i < (y + 1) * d * w; i++) {
      if (!look.kinds[i]) continue
      if (Y < floorTop - FLOOR_DEPTH) under++
      else if (Y < floorTop) floor++
    }
  }
  assert.equal(FLOOR_DEPTH, 0.03)
  assert.ok(floor > 1000, `a floor is laid under the seats (${floor} cells)`)
  assert.equal(under, 0, `${under} cells laid under the floor's ${FLOOR_DEPTH * 100} cm`)
})

test('cabin cells buried two outside cells deep in the chassis are dropped, and only those', () => {
  // A solid outside block 12 cells a side: at 9 a cell to its 4, a cabin cell is buried when its outside cell is two
  // or more inside every face of the block.
  const outside = { kinds: new Uint16Array(12 * 12 * 12).fill(1), size: [12, 12, 12], per: 4, low: [0, 0, 0] }
  const n = 27, inside = { kinds: new Uint16Array(n * n * n).fill(1), size: [n, n, n], per: 9, low: [0, 0, 0] }
  const dropped = dropBuried(inside, outside)
  let expect = 0
  for (let y = 0; y < n; y++) for (let z = 0; z < n; z++) for (let x = 0; x < n; x++) {
    const o = [x, y, z].map((v) => Math.floor(((v + 0.5) / 9) * 4)), deep = o.every((v) => v >= 2 && v <= 9)
    if (deep) expect++
    assert.equal(inside.kinds[(y * n + z) * n + x], deep ? 0 : 1)
  }
  assert.equal(dropped, expect)
  assert.ok(expect > 1000 && expect < n * n * n)
})

test('panelBoxesOf aligns all 6 breakaway panel zones with Rust panel_local_box', () => {
  const per = 4
  const boxes = panelBoxesOf(size, per, wells)
  assert.equal(boxes.length, 6)
  assert.deepEqual(boxes.map((b) => b.name), PANEL_NAMES)
  const [w, h, d] = size
  const cw = Math.ceil(w / per), ch = Math.ceil(h / per), cd = Math.ceil(d / per)
  for (let i = 0; i < 6; i++) {
    const b = boxes[i]
    const [s0, s1, y0, y1, w0, w1] = PANEL_ZONES[i]
    assert.equal(b.id, i)
    assert.equal(b.coarseLo[0], Math.min(cw - 1, Math.floor(cw * s0)))
    assert.equal(b.coarseHi[0], Math.min(cw, Math.max(b.coarseLo[0] + 1, Math.ceil(cw * s1))))
    assert.equal(b.coarseLo[1], Math.min(ch - 1, Math.floor(ch * y0)))
    assert.equal(b.coarseHi[1], Math.min(ch, Math.max(b.coarseLo[1] + 1, Math.ceil(ch * y1))))
    assert.equal(b.coarseLo[2], Math.min(cd - 1, Math.floor(cd * w0)))
    assert.equal(b.coarseHi[2], Math.min(cd, Math.max(b.coarseLo[2] + 1, Math.ceil(cd * w1))))
    for (let a = 0; a < 3; a++) {
      assert.ok(b.lo[a] >= 0 && b.lo[a] < b.hi[a] && b.hi[a] <= size[a], `panel ${b.name} axis ${a} bounds valid`)
    }
  }
  const [frontBumper, rearBumper, hood, trunk, doorL, doorR] = boxes
  assert.ok(frontBumper.lo[0] > rearBumper.hi[0], 'frontBumper ahead of rearBumper')
  assert.ok(hood.lo[0] > trunk.hi[0], 'hood ahead of trunk')
  assert.ok(hood.hi[1] > frontBumper.hi[1], 'hood sits above frontBumper')
  assert.ok(doorL.hi[2] < doorR.lo[2], 'doorL and doorR on opposite sides')
  assert.equal(doorL.lo[0], doorR.lo[0], 'doorL and doorR symmetric in X')
  assert.equal(doorL.hi[0], doorR.hi[0], 'doorL and doorR symmetric in X')
})

test('told.ts SKIN_CLIP = 16 decodes header, signed offsets, float params, and bitmask with strict fits() bounds', () => {
  assert.equal(SKIN_CLIP_TAG, 16)
  const sx = 6, sy = 4, sz = 3 // 72 cells -> ceil(72/32) = 3 mask words
  const maskWords = Math.ceil((sx * sy * sz) / 32)
  const payloadLen = 17 + maskWords
  const buf = new ArrayBuffer((2 + payloadLen) * 4)
  const u32 = new Uint32Array(buf)
  const i32 = new Int32Array(buf)
  const f32 = new Float32Array(buf)

  u32[0] = SKIN_CLIP_TAG
  u32[1] = payloadLen
  u32[2] = 42 // childId
  u32[3] = 7 // parentId
  i32[4] = -3 // offX (signed!)
  i32[5] = 2 // offY
  i32[6] = -1 // offZ
  u32[7] = sx
  u32[8] = sy
  u32[9] = sz
  u32[10] = 2 // cutKind = plane
  const params = [10.5, 4.25, 8.0, 1.0, 0.0, 0.0, 0.75, 0.0]
  for (let p = 0; p < 8; p++) f32[11 + p] = params[p]
  u32[19] = 0x0000_0005 // bits 0 and 2 set
  u32[20] = 0x8000_0000 // bit 63 set
  u32[21] = 0x0000_0001 // bit 64 set

  assert.equal(fits(SKIN_CLIP_TAG, payloadLen, 2, u32.length, u32), true)
  const told = read(u32)
  assert.equal(told.skinClips.length, 1)
  const clip = told.skinClips[0]
  assert.equal(clip.childId, 42)
  assert.equal(clip.parentId, 7)
  assert.deepEqual(clip.off, [-3, 2, -1])
  assert.deepEqual(clip.size, [sx, sy, sz])
  assert.equal(clip.cutKind, 2)
  assert.deepEqual(clip.params, params)
  assert.deepEqual([...clip.mask], [0x0000_0005, 0x8000_0000, 0x0000_0001])

  // Strict fits() rejections:
  assert.equal(fits(SKIN_CLIP_TAG, 16, 2, 30), false, 'n < 17 must be rejected')
  assert.equal(fits(SKIN_CLIP_TAG, payloadLen - 1, 2, u32.length, u32), false, 'mismatched mask word count rejected')
  assert.equal(fits(SKIN_CLIP_TAG, payloadLen + 1, 2, u32.length + 1, u32), false, 'excess mask words rejected')

  // Reject dimension > 256:
  const badDim = new Uint32Array(u32)
  badDim[7] = 257
  assert.equal(fits(SKIN_CLIP_TAG, payloadLen, 2, badDim.length, badDim), false, 'sx > 256 must be rejected')
  assert.equal(read(badDim).skinClips.length, 0, 'read() stops before invalid SKIN_CLIP')
})

test('avoidKind shifts any colliding steel chassis cell away from paintKind', () => {
  for (const avoidKind of [CHASSIS_KINDS.firewall, CHASSIS_KINDS.frameRail, CHASSIS_KINDS.batteryCase]) {
    const res = buildMechanicalInterior(skin, size, { powertrain: 'electric', wells, avoidKind })
    let hits = 0
    for (let i = 0; i < res.kinds.length; i++) {
      if (!skin[i] && res.kinds[i] === avoidKind) hits++
    }
    assert.equal(hits, 0, `interior must contain 0 cells equal to avoidKind=${avoidKind}`)
  }
})

console.log(`all ${passed} car-chassis checks passed`)
