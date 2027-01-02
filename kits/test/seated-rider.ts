// Seated player cabin containment (#235): every enclosed drivable vehicle in Voxelwright places
// the skinned driver on the real cabin floorpan with automotive posture (`NAMED.drive`, `Person.inCar`),
// keeping the rigged character's skinned vertices below the roof/glass headliner, above the underbody,
// and inside the doors/windshield across shipped character rigs (`player-one`, `style-c`). Open vehicles
// (`kart`, `scooter`) stay unenclosed (`enclosed: false`) so riders sit naturally in the open air.
//
//   node kits/test/seated-rider.ts
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { car as makeCar, fitCabin } from '../../engine/page/living.ts'
import { NAMED } from '../../engine/page/moves.ts'
import { CHR_STATIC_FLOATS, parseCharacterPack } from '../../engine/page/character-format.ts'
import { createAnimInstance, stepCharacterAnim, type CharacterAnimInstance } from '../characters/character-anim.ts'
import { buildDeliveryVehicle } from '../../engine/page/delivery-vehicles.ts'
import { KEPT } from '../../engine/rules/kept.ts'
import { here } from '../../engine/test/kit.mjs'
import { fineCarLook } from '../../engine/test/fixtures/coupe-shell.ts'

interface ShellPart {
  readonly kinds: ArrayLike<number>
  readonly size: readonly [number, number, number]
  readonly per: number
  readonly low: readonly [number, number, number]
}

interface VehicleCase {
  readonly id: string
  readonly size: readonly [number, number, number]
  readonly front: number
  readonly seats?: readonly (readonly [number, number, number])[]
  readonly eye?: readonly [number, number, number]
  readonly parts: readonly ShellPart[]
}

const failures: string[] = []
const check = (ok: boolean, what: string) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }

const FRONTS: readonly (readonly [number, number, number])[] = [[1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1]]
const unrun = (runs: string, palette: readonly number[], n: number) => {
  const b = Buffer.from(runs, 'base64'), c = new Uint16Array(n)
  let i = 0, at = 0
  const leb = () => { let v = 0, s = 1, x: number; do { x = b[i++]; v += (x & 127) * s; s *= 128 } while (x & 128); return v }
  while (i < b.length) { const cnt = leb(), which = leb(); c.fill(palette[which], at, at + cnt); at += cnt }
  return c
}

/** Computes world-space skinned vertex bounds for a posed rigged `CharacterAnimInstance`. */
function skinnedBounds(inst: CharacterAnimInstance) {
  const { asset, currJoints: J, model: M } = inst
  const verts = asset.staticVertices, joints = asset.skinJoints, weights = asset.skinWeights
  const count = asset.vertexCount
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity, minZ = Infinity, maxZ = -Infinity
  const samples: [number, number, number][] = []
  for (let i = 0; i < count; i++) {
    const vo = i * CHR_STATIC_FLOATS, so = i * 4
    const vx = verts[vo], vy = verts[vo + 1], vz = verts[vo + 2]
    let lx = 0, ly = 0, lz = 0
    for (let k = 0; k < 4; k++) {
      const w = weights[so + k] / 65535
      if (w === 0) continue
      const jo = joints[so + k] * 16
      lx += w * (J[jo] * vx + J[jo + 4] * vy + J[jo + 8] * vz + J[jo + 12])
      ly += w * (J[jo + 1] * vx + J[jo + 5] * vy + J[jo + 9] * vz + J[jo + 13])
      lz += w * (J[jo + 2] * vx + J[jo + 6] * vy + J[jo + 10] * vz + J[jo + 14])
    }
    const px = M[0] * lx + M[4] * ly + M[8] * lz + M[12]
    const py = M[1] * lx + M[5] * ly + M[9] * lz + M[13]
    const pz = M[2] * lx + M[6] * ly + M[10] * lz + M[14]
    if (px < minX) minX = px; if (px > maxX) maxX = px
    if (py < minY) minY = py; if (py > maxY) maxY = py
    if (pz < minZ) minZ = pz; if (pz > maxZ) maxZ = pz
    if ((i & 7) === 0) samples.push([px, py, pz])
  }
  return { minX, maxX, minY, maxY, minZ, maxZ, samples }
}

/** Finds the exterior shell's vertical [minY, maxY] extent at a given (x, z) column. */
function shellColumnY(part: ShellPart, px: number, pz: number): [number, number] | null {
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
const enclosedVehicles: VehicleCase[] = []
const openVehicles: VehicleCase[] = []

const dir = mkdtempSync(join(tmpdir(), 'seated-rider-'))
try {
  const made = spawnSync(process.execPath, ['sf/cars.ts', dir], { cwd: here, encoding: 'utf8' })
  if (made.status !== 0) throw new Error(made.stderr)
  const index = JSON.parse(readFileSync(join(dir, 'index.json'), 'utf8')) as { cars: { id: string; path: string }[] }
  for (const entry of index.cars) {
    const m = JSON.parse(readFileSync(join(dir, entry.path), 'utf8'))
    if (!m.motor || (m.controls ?? 'drive') !== 'drive') continue
    const ext = m.looks.find((l: { per: number }) => l.per >= 4)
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

// Add hand-written car, KEPT.car, and open vehicles (kart, delivery scooter).
// car(), KEPT.car and KEPT.kart are coarse bodies now: their procedural looks were retired (#2239). The two cars wear the
// frozen 2.5 cm coupe shell; the kart is fitted from its own 10 cm body, as the page does for a thing with no look.
{
  const fine = fineCarLook(), shell: ShellPart = { kinds: fine.cells, size: fine.size, per: fine.per, low: fine.low }
  const c = makeCar([0, 0, 0])
  enclosedVehicles.push({ id: 'living:car', size: c.size, front: c.motor!.front, seats: c.seats, eye: c.eye, parts: [shell] })
  const kc = KEPT.car(0)
  enclosedVehicles.push({ id: 'kept:car', size: kc.size, front: kc.motor!.front, seats: kc.seats, eye: kc.eye, parts: [shell] })
  const dv = buildDeliveryVehicle('scooter', { lighting: 'stock', cargoRack: 0, pizzaWarmer: 0, liquidMount: 0, fragileShock: 0 })
  const dvCells = dv.fine![0].cells
  if (typeof dvCells === 'string') throw new Error('expected numeric cells for delivery scooter')
  openVehicles.push({ id: 'delivery:scooter', size: dv.size, front: dv.motor!.front, seats: dv.seats, eye: dv.eye, parts: [{ kinds: dvCells, size: dv.fine![0].size, per: dv.fine![0].per, low: dv.fine![0].low }] })
  const kk = KEPT.kart(2)
  if (typeof kk.cells === 'string') throw new Error('expected numeric cells for KEPT.kart')
  openVehicles.push({ id: 'kept:kart', size: kk.size, front: kk.motor!.front, seats: kk.seats, eye: kk.eye, parts: [{ kinds: kk.cells, size: kk.size, per: 1, low: [0, 0, 0] }] })
}

const loadPack = (name: string) => {
  const bytes = readFileSync(join(here, 'sf', 'characters', `${name}.chr`))
  return parseCharacterPack(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength))
}
const PACKS = ['player-one', 'style-c'].map(loadPack)

console.log('enclosed vehicles: seated skinned rider stays inside roof, floorpan, and doors across shipped rigs')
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
  for (const [pi, asset] of PACKS.entries()) {
    const inst = createAnimInstance(asset)
    stepCharacterAnim(inst, {
      at: cabin.seat,
      yaw: localYaw,
      seed: 101 + pi * 97,
      own: true,
      inCar: true,
      cabinHeight: cabin.ceilY - cabin.floorY,
      cabinHalfW: cabin.halfW,
      move: { move: NAMED.drive, t: 10 },
    }, [0, 0, 0], 10)
    const b = skinnedBounds(inst)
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
    for (const [cx, cy, cz] of b.samples) {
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

// Prove that an unscaled standing/chair-sitting pose (`inCar: false`, `NAMED.sit`) would FAIL roof containment on a low saloon.
{
  const c = enclosedVehicles.find((v) => v.id === 'sf:saloon')!
  const cabin = fitCabin(c.size, c.front, c.seats, c.eye, c.parts)
  const inst = createAnimInstance(PACKS[0])
  stepCharacterAnim(inst, { at: cabin.seat, yaw: Math.PI / 2, seed: 101, own: true, inCar: false, move: { move: NAMED.sit, t: 10 } }, [0, 0, 0], 10)
  const b = skinnedBounds(inst)
  check(b.maxY > cabin.ceilY + 1.0, `regression proof: unscaled NAMED.sit pose would poke ${(b.maxY - cabin.ceilY).toFixed(2)} cells through saloon roof`)
}

if (failures.length) { console.log(`\n${failures.length} failed:\n  ${failures.join('\n  ')}`); process.exit(1) }
console.log('\nseated-rider: ok')
