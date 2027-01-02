// Where a car parks when the pavement comes out into its place (#2504, #1740). The game kept only the middle of a parked car off the
// pavement, so a side of it could stand up on the kerb.
//   1. a car that would reach 0.4 m or more over the kerb is not set down, at either kerb and at either end of it; a tyre on the
//      kerb's edge stays, and so does a car in a mapped car park;
//   2. it is asked for the car that is about to stand there: where a wide one is refused, a narrow one may stay;
//   3. every other car of the street stays as it is, and nothing is asked again of cars that stand.
//
//   node kits/test/parked-kerb.mjs
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { street } from '../open-world/street/index.ts'
import { along, isPlatformCell, laneOffset, lifeLine, overlapsPlatformFootprint, railShiftFor } from '../open-world/street/geometry.ts'
import { PAVEMENT_TOP } from '../open-world/street/types.ts'

const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }

// One street of one lane, east along z = 665500 in a square of the map, with 40 places on each side of it and a car park beside it.
const SQUARE = '551.7_4182.5', X0 = 517000, Z = 665500, OFF = 32, KERB = OFF + 14, LOT = 200
const park = []
for (let i = 0; i < 40; i++) for (const side of [1, -1]) park.push(X0 + 400 + i * 58, Z + side * OFF, 0, 0)
for (let i = 0; i < 20; i++) park.push(X0 + 400 + i * 58, Z + LOT, 0, 1)
const life = { walk: [], roads: [[500, 1, 2, 1, 33, [], 0, X0 + 100, Z, X0 + 3400, Z]], park, rail: [], heads: [], roadTags: {} }
const runs = (n) => { const b = []; let v = n; do { let c = v & 127; v >>>= 7; if (v) c |= 128; b.push(c) } while (v); b.push(0); return Buffer.from(b).toString('base64') }
const model = (id, long, wide) => {
  const size = [long, 15, wide], cells = runs(long * 15 * wide)
  return { name: id, kind: 'car', size, body: { palette: [0, 12], runs: cells }, motor: { front: 0, power: 100, top: 180, grip: 1, steer: 0.5, feet: [] }, looks: [{ size, per: 1, low: [0, 0, 0], palette: [0, 12], runs: cells }], variants: [{ name: 'navy', body: [0, 12], looks: [[0, 12]] }], sculpted: { base: 'x' } }
}
const NARROW = 20, WIDE = 26, MODELS = { narrow: model('narrow', 47, NARROW), wide: model('wide', 47, WIDE) }
const files = { 'life/index.json': { life: { [SQUARE]: { path: 'one.json' } } }, 'life/one.json': life, 'cars/index.json': { cars: Object.keys(MODELS).map((id) => ({ id, kind: 'car' })) }, 'cars/narrow.json': MODELS.narrow, 'cars/wide.json': MODELS.wide }
globalThis.Worker = class { postMessage() {} terminate() {} addEventListener() {} removeEventListener() {} }
globalThis.matchMedia = () => ({ matches: false })
globalThis.document = { documentElement: { classList: { contains: () => false }, dataset: {} } }
globalThis.fetch = async (url) => { const name = Object.keys(files).find((f) => String(url).endsWith(f)); return name ? new Response(JSON.stringify(files[name])) : new Response('{}', { status: 404 }) }

// (The middle of a place that stands empty is asked about at every look for parked cars, as it was before.)
const MIDDLES = new Set(park.flatMap((x, i) => (i % 4 ? [] : [`${x}/${park[i + 1]}`])))
/** The cars that stand along the street, by their places, where the pavement also covers `out`: [x from, x to, z from, z to]. */
async function stands(out = [], platforms = []) {
  let clock = 1000, asked = 0
  const paved = (x, z) => Math.abs(z - Z) >= KERB && Math.abs(z - Z) < 90 || out.some(([x0, x1, z0, z1]) => x >= x0 && x <= x1 && z >= z0 && z <= z1)
  const onPlatform = (x, z) => platforms.some(([x0, x1, z0, z1]) => x >= x0 && x <= x1 && z >= z0 && z <= z1)
  const view = { eye: [X0 + 1600, 60, Z], forward: [1, 0, 0], right: [0, 0, 1], up: [0, 1, 0], tanHalf: 0.55 }
  const st = street({
    life: new URL('http://local/life/'), cars: new URL('http://local/cars/'), place: { trafficDensity: 0 },
    land: {
      ground_at: () => 40,
      feet_at: (x, z) => (onPlatform(x, z) ? 43 : 41),
      world_kind: (x, y, z) => (y < 41 ? 6 : (onPlatform(x, z) && y <= 42 ? 7 : 0)),
      top_at: (x, z) => { if (!MIDDLES.has(`${x}/${z}`)) asked++; return paved(x, z) ? PAVEMENT_TOP : 6 },
    },
    hour: () => 13, rain: () => 0, clock: () => clock, shocks: [], cuts: [], bodies: () => [], feet: () => null,
    pieces: { add: () => ({ pos: [0, 0, 0], rot: [0, 0, 0, 1], cell: 1, born: { low: [0, 0, 0], com: [0, 0, 0], size: [1, 1, 1], faces: new Uint32Array(0), cells: 0 }, destroy() {} }), refit() {} },
    alive: { things: [], riding: null, where: () => null, spawn: async () => ({ alive: false }), place() {}, kick() {}, vanish() {}, hit() {}, mount() {} },
    hud: { cue: () => ({ remove() {} }), notice() {} }, input: { held: () => false, always: () => () => {}, push: () => () => {} },
  })
  const step = () => { clock += 0.05; st.frame(0.05, view) }
  // (The street reads its files and takes the map in by the clock: a busy machine needs longer.)
  for (const late = performance.now() + 20_000; !(st.ready && st.debug.heldSquares.length) && performance.now() < late; ) { st.frame(0, view); await new Promise((r) => setTimeout(r, 5)) }
  await new Promise((r) => setTimeout(r, 50))
  for (let i = 0, was = -1, same = 0; i < 600 && same < 20; i++) { step(); const now = st.debug.parked; same = now === was && now ? same + 1 : 0; was = now; await new Promise((r) => setTimeout(r, 1)) }
  const parked = new Map(st.snapshot(X0 + 1600, Z, 2600).filter((c) => c.kind === 'parked').map((c) => [`${c.x}/${c.z}`, c]))
  const first = asked
  asked = 0
  for (let i = 0; i < 60; i++) step()
  st.reset?.()
  return { parked, asked, first }
}

const before = await stands(), all = [...before.parked.values()]
const of = (wide, z) => all.filter((c) => c.wide === wide && c.z === z)
const right = of(WIDE, Z + OFF), left = of(WIDE, Z - OFF), narrow = of(NARROW, Z + OFF), lot = of(WIDE, Z + LOT)
check(right.length >= 5 && left.length >= 2 && narrow.length >= 1 && lot.length >= 1, `on a straight kerb cars stand on both sides and in the car park (${all.length})`)

// The pavement comes out to `reach` cells under the car's side, over the stretch `x0` to `x1` of it.
const under = (c, reach, x0 = -30, x1 = 30) => { const side = Math.sign(c.z - Z), edge = c.z + side * (c.wide / 2 - reach); return [c.x + x0, c.x + x1, side > 0 ? edge : c.z - 40, side > 0 ? c.z + 40 : edge] }
const gone = { 'deep under one at the right-hand kerb': [right[0], 12], 'deep under one at the left-hand kerb': [left[0], 12], '0.4 m under one': [right[1], 4], 'under the front of one only': [right[2], 10, 8, 30], 'under the back of one only': [right[3], 10, -30, -8] }
const kept = { '0.3 m under one, a tyre on the kerb\'s edge': [right[4], 3], '0.3 m under one at the left-hand kerb': [left[1], 3], '0.1 m under a narrow one, where a wide one would reach 0.4 m over': [narrow[0], 1], 'deep under one in a car park': [lot[0], 12] }
const first = before.first, now = await stands([...Object.values(gone), ...Object.values(kept)].map((a) => under(...a)))
const at = ([c]) => now.parked.has(`${c.x}/${c.z}`)
for (const [what, a] of Object.entries(gone)) check(!at(a), `with the pavement ${what}, it is not set down`)
for (const [what, a] of Object.entries(kept)) check(at(a), `with the pavement ${what}, it stays`)
check(under(narrow[0], 1)[2] === Z + OFF + WIDE / 2 - 4, 'that pavement would reach 0.4 m under a wide one')
const lost = Object.values(gone).map(([c]) => `${c.x}/${c.z}`)
check([...before.parked].every(([k, c]) => lost.includes(k) || now.parked.get(k)?.model === c.model) && now.parked.size === all.length - lost.length, `every other car of the street stands as before (${now.parked.size} of ${all.length})`)
check(first > 0 && now.asked === 0, `and in 60 frames more the ground under their sides is not asked about again (${now.asked}; ${first} questions set ${all.length} cars down)`)

// Raised transit boarding platform (rise >= 2 -> feet_at - ground_at >= 3, concrete at g+2) blocks both curbside and mapped slots (#3193).
const platCurb = right[0], platEdge = right[1], platLot = lot[0]
const platBoxes = [
  [platCurb.x - 10, platCurb.x + 10, platCurb.z - 6, platCurb.z + 6],
  [platEdge.x + 10, platEdge.x + 30, platEdge.z + platEdge.wide / 2 + 1, platEdge.z + platEdge.wide / 2 + 12],
  [platLot.x - 10, platLot.x + 10, platLot.z - 6, platLot.z + 6],
]
const withPlat = await stands([], platBoxes)
check(!withPlat.parked.has(`${platCurb.x}/${platCurb.z}`), 'curbside car on a raised transit platform is not set down')
check(!withPlat.parked.has(`${platEdge.x}/${platEdge.z}`), 'curbside car grazing within 2 cells of a raised transit platform is not set down')
check(!withPlat.parked.has(`${platLot.x}/${platLot.z}`), 'mapped slot on a raised transit platform is not set down')
check(withPlat.parked.size === all.length - 3, `every other car stays when a transit platform occupies 3 slots (${withPlat.parked.size} of ${all.length})`)

// Citywide SF transit platform clearance audit (#3193): 0 open-lane overlaps, 0 surviving parked-slot overlaps, 0 crosswalk guardrail cuts.
{
  const pointInPoly = (px, pz, poly) => {
    let inside = false
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      const [xi, zi] = poly[i], [xj, zj] = poly[j]
      if ((zi > pz) !== (zj > pz) && px < xi + ((pz - zi) * (xj - xi)) / (zj - zi)) inside = !inside
    }
    return inside
  }
  const segSegDist = (ax, az, bx, bz, cx, cz, dx, dz) => {
    const cross = (ux, uz, vx, vz) => ux * vz - uz * vx
    const abx = bx - ax, abz = bz - az, cdx = dx - cx, cdz = dz - cz
    const d1 = cross(abx, abz, cx - ax, cz - az), d2 = cross(abx, abz, dx - ax, dz - az)
    const d3 = cross(cdx, cdz, ax - cx, az - cz), d4 = cross(cdx, cdz, bx - cx, bz - cz)
    if (((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0))) return 0
    const ptSeg = (px, pz, sx, sz, ex, ez) => {
      const vx = ex - sx, vz = ez - sz, l2 = vx * vx + vz * vz
      const t = l2 > 0 ? Math.max(0, Math.min(1, ((px - sx) * vx + (pz - sz) * vz) / l2)) : 0
      return Math.hypot(px - (sx + vx * t), pz - (sz + vz * t))
    }
    return Math.min(ptSeg(ax, az, cx, cz, dx, dz), ptSeg(bx, bz, cx, cz, dx, dz), ptSeg(cx, cz, ax, az, bx, bz), ptSeg(dx, dz, ax, az, bx, bz))
  }
  const segPolyDist = (ax, az, bx, bz, poly) => {
    if (pointInPoly(ax, az, poly) || pointInPoly(bx, bz, poly)) return 0
    let best = Infinity
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      const d = segSegDist(ax, az, bx, bz, poly[j][0], poly[j][1], poly[i][0], poly[i][1])
      if (d < best) best = d
      if (best === 0) return 0
    }
    return best
  }
  const tags = JSON.parse(readFileSync(new URL('../../engine/sf/street-tags.json', import.meta.url), 'utf8'))
  const pin = JSON.parse(readFileSync(new URL('../../engine/sf/pilot/current.json', import.meta.url), 'utf8')).release
  const relDir = join(homedir(), '.village/engine/bay/450-city-paint/sf/releases', pin)
  const lifeDir = join(relDir, 'life'), graphDir = join(relDir, 'graph')
  const mockLand = {
    ground_at: () => 100,
    feet_at: (x, z) => (x >= 10 && x <= 30 && z >= 10 && z <= 50 ? 103 : 101),
    world_kind: (x, y, z) => (x >= 10 && x <= 30 && z >= 10 && z <= 50 && y <= 102 ? 7 : 0),
  }
  check(isPlatformCell(mockLand, 20, 30) && !isPlatformCell(mockLand, 60, 30), 'isPlatformCell detects raised transit platforms without affecting flat roads')
  if (existsSync(lifeDir) && existsSync(graphDir)) {
    const plats = tags.platforms.map((p) => {
      let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity
      for (const [x, z] of p.poly) { if (x < minX) minX = x; if (x > maxX) maxX = x; if (z < minZ) minZ = z; if (z > maxZ) maxZ = z }
      return { ...p, minX, maxX, minZ, maxZ }
    })
    const indexPolys = (pad) => {
      const grid = new Map()
      for (let i = 0; i < plats.length; i++) {
        const p = plats[i]
        for (let bx = Math.floor((p.minX - pad) / 512); bx <= Math.floor((p.maxX + pad) / 512); bx++) {
          for (let bz = Math.floor((p.minZ - pad) / 512); bz <= Math.floor((p.maxZ + pad) / 512); bz++) {
            const k = `${bx},${bz}`; let list = grid.get(k); if (!list) grid.set(k, list = []); list.push(i)
          }
        }
      }
      return grid
    }
    const querySeg = (grid, ax, az, bx, bz, pad) => {
      const hit = new Set()
      const x0 = Math.min(ax, bx) - pad, x1 = Math.max(ax, bx) + pad, z0 = Math.min(az, bz) - pad, z1 = Math.max(az, bz) + pad
      for (let bx0 = Math.floor(x0 / 512); bx0 <= Math.floor(x1 / 512); bx0++) {
        for (let bz0 = Math.floor(z0 / 512); bz0 <= Math.floor(z1 / 512); bz0++) {
          for (const idx of grid.get(`${bx0},${bz0}`) ?? []) {
            const p = plats[idx]
            if (p.maxX + pad >= x0 && p.minX - pad <= x1 && p.maxZ + pad >= z0 && p.minZ - pad <= z1) hit.add(idx)
          }
        }
      }
      return hit
    }
    const apart = new Set(tags.apart), roads = new Map(), trams = [], parkSlots = []
    for (const file of readdirSync(lifeDir).filter((f) => f.endsWith('.json')).sort()) {
      const sq = JSON.parse(readFileSync(join(lifeDir, file), 'utf8'))
      const rtags = sq.roadTags ?? {}
      for (const r of sq.rail ?? []) if (r[2] === 1) trams.push({ p: lifeLine(r, 3).p })
      for (const r of sq.roads ?? []) {
        const [way, a, b, rawLanes, flags] = r, key = `${way}/${a}/${b}`
        if (roads.has(key) || apart.has(way)) continue
        const tag = rtags[String(way)]
        if ((tag?.bridge && tag.bridge !== 'no' && tag.bridge !== 'None') || (tag?.tunnel && tag.tunnel !== 'no' && tag.tunnel !== 'None') || (Number(tag?.layer ?? 0) || 0) !== 0) continue
        const geom = lifeLine(r, 7)
        if (geom.len >= 1) roads.set(key, { key, way, lanes: Math.max(1, Math.min(4, rawLanes)), flags, ...geom })
      }
      const pk = sq.park ?? []
      for (let i = 0; i + 3 < pk.length; i += 4) parkSlots.push([pk[i], pk[i + 1], pk[i + 2] / 100])
    }
    const grid = indexPolys(24), P = { x: 0, z: 0, tx: 0, tz: 0 }
    let laneHits = 0
    for (const r of roads.values()) {
      const rs = railShiftFor(r, trams, 'right')
      for (let lane = 0; lane < r.lanes; lane++) {
        const off = laneOffset(r.lanes, r.flags, lane, rs, 'right'), p = r.p
        for (let i = 0; i + 3 < p.length; i += 2) {
          const dx = p[i + 2] - p[i], dz = p[i + 3] - p[i + 1], l = Math.hypot(dx, dz)
          if (l < 1e-6) continue
          const tx = dx / l, tz = dz / l
          const ax = p[i] - tz * off, az = p[i + 1] + tx * off, bx = p[i + 2] - tz * off, bz = p[i + 3] + tx * off
          for (const idx of querySeg(grid, ax, az, bx, bz, 13)) {
            const pl = plats[idx]
            if (segPolyDist(ax, az, bx, bz, pl.poly) < 12.0) laneHits++
            for (const g of pl.guards) if (segSegDist(ax, az, bx, bz, g[0], g[1], g[2], g[3]) < 12.0) laneHits++
          }
        }
        along(r.p, r.cum, r.len * 0.5, P)
        const mx = P.x - P.tz * off, mz = P.z + P.tx * off
        for (const idx of querySeg(grid, mx, mz, mx, mz, 13)) if (pointInPoly(mx, mz, plats[idx].poly)) laneHits++
      }
    }
    check(laneHits === 0, `citywide 0 open traffic lane swept car-boxes overlap any transit platform deck or guardrail (${laneHits})`)
    let cwHits = 0
    for (const file of readdirSync(graphDir).filter((f) => f.endsWith('.json')).sort()) {
      const sq = JSON.parse(readFileSync(join(graphDir, file), 'utf8'))
      for (const c of sq.crossings ?? []) {
        const line = c.line
        if (!line || line.length < 2) continue
        for (let i = 0; i + 1 < line.length; i++) {
          const [ax, az] = line[i], [bx, bz] = line[i + 1]
          for (const idx of querySeg(grid, ax, az, bx, bz, 15)) {
            for (const g of plats[idx].guards) if (segSegDist(ax, az, bx, bz, g[0], g[1], g[2], g[3]) < 12.0) cwHits++
          }
        }
      }
    }
    check(cwHits === 0, `citywide 0 transit platform guardrails cut across mapped crosswalks (${cwHits})`)
    const parkGrid = indexPolys(32)
    const onAnyPlat = (x, z) => { for (const idx of querySeg(grid, x, z, x, z, 2)) if (pointInPoly(x, z, plats[idx].poly)) return true; return false }
    let rawParkOverlap = 0, survivingParkOverlap = 0
    for (const [px, pz, yaw] of parkSlots) {
      const near = querySeg(parkGrid, px, pz, px, pz, 30)
      if (near.size === 0) continue
      const fx = Math.cos(yaw), fz = Math.sin(yaw)
      const corners = [[px, pz], [px + fx * 23 - fz * 10, pz + fz * 23 + fx * 10], [px + fx * 23 + fz * 10, pz + fz * 23 - fx * 10], [px - fx * 23 - fz * 10, pz - fz * 23 + fx * 10], [px - fx * 23 + fz * 10, pz - fz * 23 - fx * 10]]
      if (!corners.some(([cx, cz]) => { for (const idx of near) if (pointInPoly(cx, cz, plats[idx].poly)) return true; return false })) continue
      rawParkOverlap++
      if (!overlapsPlatformFootprint(onAnyPlat, px, pz, yaw, 46, 20)) survivingParkOverlap++
    }
    check(rawParkOverlap > 0 && survivingParkOverlap === 0, `citywide 0 parked slots survive platform footprint exclusion (${survivingParkOverlap} of ${rawParkOverlap} overlapping slots)`)
  }
}

if (failures.length) { console.error(`\nparked-kerb: ${failures.length} failed`); process.exit(1) }
console.log('\nparked-kerb: ok')
process.exit(0)
