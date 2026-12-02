// Seated player cabin containment (#235): every enclosed drivable vehicle in Voxelwright places
// the driver on the real cabin floorpan with automotive posture (`NAMED.drive`, `Person.inCar`),
// keeping every vertex of every body box (feet, shins, thighs, hips, torso, arms, hands, head,
// hair, beanie) strictly below the roof/glass headliner, above the underbody/floorpan, and inside
// the doors/windshield across 20 diverse player seeds. Open vehicles (`kart`, `scooter`, `moped`)
// stay unenclosed (`enclosed: false`) so riders sit naturally in the open air.
//
//   node test/seated-rider.mjs
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { car as makeCar, fitCabin } from '../page/living.ts'
import { NAMED } from '../page/moves.ts'
import { EACH, figure } from '../page/people.ts'
import { buildDeliveryVehicle } from '../page/delivery-vehicles.ts'
import { KEPT } from '../rules/kept.mjs'
import { here } from './kit.mjs'

const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }

const FRONTS = [[1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1]]
const unrun = (runs, palette, n) => {
  const b = Buffer.from(runs, 'base64'), c = new Uint16Array(n)
  let i = 0, at = 0
  const leb = () => { let v = 0, s = 1, x; do { x = b[i++]; v += (x & 127) * s; s *= 128 } while (x & 128); return v }
  while (i < b.length) { const cnt = leb(), which = leb(); c.fill(palette[which], at, at + cnt); at += cnt }
  return c
}

/** Collects all 8 world-space OBB corners (including half-voxel hull padding) for every box emitted by `figure()`. */
function boxBounds(buf, floats) {
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity, minZ = Infinity, maxZ = -Infinity
  const corners = []
  for (let o = 0; o < floats; o += EACH) {
    const mx = buf[o], my = buf[o + 1], mz = buf[o + 2]
    const pad = buf[o + 7] * 0.5
    const hx = buf[o + 4] + pad, hy = buf[o + 5] + pad, hz = buf[o + 6] + pad
    const c0x = buf[o + 8], c0y = buf[o + 9], c0z = buf[o + 10]
    const c1x = buf[o + 12], c1y = buf[o + 13], c1z = buf[o + 14]
    const c2x = c0y * c1z - c0z * c1y, c2y = c0z * c1x - c0x * c1z, c2z = c0x * c1y - c0y * c1x
    for (const sx of [-1, 1]) for (const sy of [-1, 1]) for (const sz of [-1, 1]) {
      const px = mx + c0x * sx * hx + c1x * sy * hy + c2x * sz * hz
      const py = my + c0y * sx * hx + c1y * sy * hy + c2y * sz * hz
      const pz = mz + c0z * sx * hx + c1z * sy * hy + c2z * sz * hz
      if (px < minX) minX = px; if (px > maxX) maxX = px
      if (py < minY) minY = py; if (py > maxY) maxY = py
      if (pz < minZ) minZ = pz; if (pz > maxZ) maxZ = pz
      corners.push([px, py, pz])
    }
  }
  return { minX, maxX, minY, maxY, minZ, maxZ, corners }
}

/** Finds the exterior shell's vertical [minY, maxY] and lateral [minZ, maxZ] extent at a given (x, y, z) column. */
function shellColumnY(part, px, pz) {
  const x = Math.floor((px - part.low[0]) * part.per)
  const z = Math.floor((pz - part.low[2]) * part.per)
  if (x < 0 || z < 0 || x >= part.size[0] || z >= part.size[2]) return null
  const [w, h, d] = part.size
  let lo = Infinity, hi = -Infinity
  for (let y = 0; y < h; y++) {
    if (part.kinds[x + w * (z + d * y)]) {
      const cy = y / part.per + part.low[1]
      if (cy < lo) lo = cy
      if (cy + 1 / part.per > hi) hi = cy + 1 / part.per
    }
  }
  return Number.isFinite(lo) ? [lo, hi] : null
}

// Build every drivable vehicle in the game.
const enclosedVehicles = []
const openVehicles = []

const dir = mkdtempSync(join(tmpdir(), 'seated-rider-'))
try {
  const made = spawnSync(process.execPath, ['sf/cars.mjs', dir], { cwd: here, encoding: 'utf8' })
  if (made.status !== 0) throw new Error(made.stderr)
  const index = JSON.parse(readFileSync(join(dir, 'index.json'), 'utf8'))
  for (const entry of index.cars) {
    const m = JSON.parse(readFileSync(join(dir, entry.path), 'utf8'))
    if (!m.motor || (m.controls ?? 'drive') !== 'drive') continue
    const ext = m.looks.find((l) => l.per >= 4)
    if (!ext) continue
    const n = ext.size[0] * ext.size[1] * ext.size[2]
    enclosedVehicles.push({
      id: `sf:${entry.id}`,
      size: m.size,
      front: m.motor.front,
      seats: m.seats,
      eye: m.eye,
      parts: [{ kinds: unrun(ext.runs, ext.palette, n), size: ext.size, per: ext.per, low: ext.low }],
    })
  }
} finally {
  rmSync(dir, { recursive: true, force: true })
}

// Add hand-written car, KEPT.car, delivery Prius & Turbo Hatch, and open vehicles (kart, scooter, moped).
{
  const c = makeCar([0, 0, 0])
  enclosedVehicles.push({ id: 'living:car', size: c.size, front: c.motor.front, seats: c.seats, eye: c.eye, parts: [{ kinds: c.fine[0].cells, size: c.fine[0].size, per: c.fine[0].per, low: c.fine[0].low }] })
  const kc = KEPT.car(0)
  enclosedVehicles.push({ id: 'kept:car', size: kc.size, front: kc.motor.front, seats: kc.seats, eye: kc.eye, parts: [{ kinds: kc.fine[0].cells, size: kc.fine[0].size, per: kc.fine[0].per, low: kc.fine[0].low }] })
  const up = { paint: 'crimson', wheel: 'stock', lighting: 'none', spoiler: false, fragileShock: 0 }
  for (const did of ['prius', 'turbo-hatch']) {
    const dv = buildDeliveryVehicle(did, up)
    enclosedVehicles.push({ id: `delivery:${did}`, size: dv.size, front: dv.motor.front, seats: dv.seats, eye: dv.eye, parts: [{ kinds: dv.fine[0].cells, size: dv.fine[0].size, per: dv.fine[0].per, low: dv.fine[0].low }] })
  }
  for (const did of ['scooter', 'moped']) {
    const dv = buildDeliveryVehicle(did, up)
    openVehicles.push({ id: `delivery:${did}`, size: dv.size, front: dv.motor.front, seats: dv.seats, eye: dv.eye, parts: [{ kinds: dv.fine[0].cells, size: dv.fine[0].size, per: dv.fine[0].per, low: dv.fine[0].low }] })
  }
  const kk = KEPT.kart(2)
  openVehicles.push({ id: 'kept:kart', size: kk.size, front: kk.motor.front, seats: kk.seats, eye: kk.eye, parts: [{ kinds: kk.fine[0].cells, size: kk.fine[0].size, per: kk.fine[0].per, low: kk.fine[0].low }] })
}

// 20 diverse seeds covering every hairstyle (0..4, including knit cap), backpack, long coat, max tall/broad.
const SEEDS = Array.from({ length: 20 }, (_, i) => (i + 1) * 97 + 13)
const buf = new Float32Array(EACH * 400)

console.log('enclosed vehicles: seated rider stays strictly inside roof, floorpan, and doors across 20 seeds')
for (const v of enclosedVehicles) {
  const cabin = fitCabin(v.size, v.front, v.seats, v.eye, v.parts)
  const lf = FRONTS[v.front] ?? FRONTS[0]
  const localYaw = Math.atan2(lf[0], -lf[2])
  const part = v.parts[0]
  const boxMinX = part.low[0], boxMaxX = part.low[0] + part.size[0] / part.per
  const boxMinZ = part.low[2], boxMaxZ = part.low[2] + part.size[2] / part.per
  const underbodyCol = shellColumnY(part, cabin.seat[0], cabin.seat[2])
  const underbodyY = underbodyCol ? underbodyCol[0] : 1.0

  let worstRoofGap = Infinity, worstFloorGap = Infinity, worstSideGap = Infinity, worstLongGap = Infinity, roofPokes = 0
  for (const seed of SEEDS) {
    const n = figure(
      {
        at: cabin.seat,
        yaw: localYaw,
        seed,
        inCar: true,
        cabinHeight: cabin.ceilY - cabin.floorY,
        cabinHalfW: cabin.halfW,
        move: { move: NAMED.drive, t: 10 },
      },
      buf,
      0,
      [0, 0, 0],
      false,
    )
    const b = boxBounds(buf, n)
    worstRoofGap = Math.min(worstRoofGap, cabin.ceilY - b.maxY)
    worstFloorGap = Math.min(worstFloorGap, b.minY - underbodyY)
    const sideGap = v.front < 2
      ? Math.min(b.minZ - boxMinZ, boxMaxZ - b.maxZ)
      : Math.min(b.minX - boxMinX, boxMaxX - b.maxX)
    const longGap = v.front < 2
      ? Math.min(b.minX - boxMinX, boxMaxX - b.maxX)
      : Math.min(b.minZ - boxMinZ, boxMaxZ - b.maxZ)
    worstSideGap = Math.min(worstSideGap, sideGap)
    worstLongGap = Math.min(worstLongGap, longGap)
    // Also check every upper-body corner directly against the exterior shell roof directly above that (x, z).
    for (const [cx, cy, cz] of b.corners) {
      if (cy < cabin.floorY + 5) continue
      const col = shellColumnY(part, cx, cz)
      if (!col || cy > col[1] - 0.05) roofPokes++
    }
  }
  check(
    cabin.enclosed && worstRoofGap >= 0.05 && roofPokes === 0 && worstFloorGap >= 0.1 && worstSideGap >= 0.2 && worstLongGap >= 0.5,
    `${v.id}: enclosed=${cabin.enclosed}, cabin=[${cabin.floorY.toFixed(1)}..${cabin.ceilY.toFixed(1)}] (H=${(cabin.ceilY - cabin.floorY).toFixed(1)}), roofGap=${worstRoofGap.toFixed(2)}, roofPokes=${roofPokes}, floorGap=${worstFloorGap.toFixed(2)}, sideGap=${worstSideGap.toFixed(2)}, longGap=${worstLongGap.toFixed(2)}`,
  )
}

console.log('open vehicles: remain unenclosed so riders sit naturally in the open air')
for (const v of openVehicles) {
  const cabin = fitCabin(v.size, v.front, v.seats, v.eye, v.parts)
  check(!cabin.enclosed, `${v.id}: enclosed=${cabin.enclosed} (open cockpit preserved)`)
}

// Prove that the old chair-sitting pose (`inCar: false`, `NAMED.sit`) would FAIL roof containment on a low saloon/coupe.
{
  const c = enclosedVehicles.find((v) => v.id === 'sf:saloon')
  const cabin = fitCabin(c.size, c.front, c.seats, c.eye, c.parts)
  const n = figure({ at: cabin.seat, yaw: Math.PI / 2, seed: SEEDS[0], inCar: false, move: { move: NAMED.sit, t: 10 } }, buf, 0, [0, 0, 0], false)
  const b = boxBounds(buf, n)
  check(b.maxY > cabin.ceilY + 1.5, `regression proof: old NAMED.sit pose would poke ${(b.maxY - cabin.ceilY).toFixed(2)} cells through saloon roof`)
}

if (failures.length) { console.log(`\n${failures.length} failed:\n  ${failures.join('\n  ')}`); process.exit(1) }
console.log('\nseated-rider: ok')
