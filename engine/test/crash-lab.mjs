// The crash lab (#2590): the launch cars driven into the walls of the real Clay St, on the city's own tiles and in the
// real core, at angles and speeds a player meets them at. Prints how much of the speed along the wall each hit kept.
// A tool, not a check: `bodies/tests/knocks.rs` holds the same on a made front. All four angles at once take a minute.
//
//   ENGINE_SF_DIST=<a built San Francisco> node engine/test/crash-lab.mjs [--car valor_duelist] [--core other.wasm] [--watch 45,60,30,1]
//   … --dense > now.jsonl                    every 4 m of both sides (52 a side, not 8), a row of JSON for each hit; 1 to 2 s each
//   … --dense --against before.jsonl         and how it went against another core's rows, hit by hit: single hits are noisy, so
//                                            only what was fixed and what was broken of the same ones says anything
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createLab, DT, LAUNCH, loadCar, openCore, rotate } from './lib/drive-lab.mjs'

const here = join(dirname(fileURLToPath(import.meta.url)), '..')
const arg = (name) => { const i = process.argv.indexOf(`--${name}`); return i < 0 ? undefined : process.argv[i + 1] }
const root = join(process.env.ENGINE_SF_DIST ?? join(here, 'dist-sf'), 'sf')
if (!existsSync(join(root, 'current.json'))) { console.log('crash-lab: no city tiles here'); process.exit(0) }
const { release } = JSON.parse(readFileSync(join(root, 'current.json')))
const tiles = []
for (let x = 206; x <= 209; x++) for (let z = 266; z <= 268; z++) {
  const at = join(root, 'releases', release, 'tiles/0', `${x}_${z}.bay`)
  if (existsSync(at)) tiles.push(readFileSync(at))
}
const module = openCore(arg('core') ?? undefined)
/** Clay St from Powell to Grant (cells), as test/play-route.mjs has it. */
const LINE = [[519846, 668923], [521289, 668684], [522693, 668452]]
const spin = (yaw) => [0, Math.sin(yaw / 2), 0, Math.cos(yaw / 2)]

function city() {
  const lab = createLab(module, [[0, 1, -5, -4, 0, 1, 7]]), { core } = lab
  core.world_forget(); core.bay_begin()
  for (const tile of tiles) { const at = core.bay_room(tile.length); new Uint8Array(core.memory.buffer, at, tile.length).set(tile); if (!core.bay_load()) throw Error('a tile would not load') }
  return lab
}
const floor = (core, x, z) => { let y = 1400; while (y > 0 && !(core.world_kind(Math.floor(x), y, Math.floor(z)) & 15)) y--; return y }
const roadAt = (core, x, z) => { // the street under any wires: up from well below
  let y = floor(core, x, z)
  for (let k = y - 1; k > y - 400; k--) if ((core.world_kind(Math.floor(x), k, Math.floor(z)) & 15) && !(core.world_kind(Math.floor(x), k + 1, Math.floor(z)) & 15)) y = k
  return y
}

/** One hit: from the middle of the street `s` cells along it, `deg` off the street towards `side`, at `kmh` with the foot at `go`. */
function hit(car, s, deg, kmh, side, go, watch) {
  const lab = city(), { core } = lab
  let left = s, seg = 0
  const len = (i) => Math.hypot(LINE[i + 1][0] - LINE[i][0], LINE[i + 1][1] - LINE[i][1])
  if (left > len(0)) { left -= len(0); seg = 1 }
  const [ax, az] = LINE[seg], ux = (LINE[seg + 1][0] - ax) / len(seg), uz = (LINE[seg + 1][1] - az) / len(seg)
  const x = ax + ux * left, z = az + uz * left, y = roadAt(core, x, z)
  const id = lab.spawn(car, [Math.round(x - car.size[0] / 2), y + 4, Math.round(z - car.size[2] / 2)])
  core.living_keep(id, 1)
  const street = Math.atan2(uz, ux), way = street + side * deg * Math.PI / 180
  lab.advance()
  let st = lab.get(id)
  core.living_place(id, ...st.pos, ...spin(-street))
  for (let i = 0; i < 60; i++) lab.step(id, 0)
  st = lab.get(id)
  // Turned to its way about its own upright, as it stands on the hill.
  core.living_place(id, ...st.pos, ...spin(-way))
  for (let i = 0; i < 20; i++) lab.step(id, 0)
  core.living_kick(id, Math.cos(way) * kmh / 0.36, 0, Math.sin(way) * kmh / 0.36)
  const nx = -uz * side, nz = ux * side // into the wall
  const see = () => { const p = lab.get(id), f = rotate(p.rot, [1, 0, 0]), up = rotate(p.rot, [0, 1, 0]); return { along: p.vel[0] * ux + p.vel[2] * uz, into: p.vel[0] * nx + p.vel[2] * nz, off: Math.atan2(f[0] * nx + f[2] * nz, f[0] * ux + f[2] * uz) * 180 / Math.PI, across: (p.pos[0] - x) * nx + (p.pos[2] - z) * nz, up: up[1], y: p.pos[1], x: p.pos[0], z: p.pos[2], wrecked: p.wrecked } }
  let before = null, struck = -1, was = null, out = null, at3 = null
  for (let i = 0; i < 480; i++) {
    lab.step(id, struck < 0 ? 0.4 : go)
    if (lab.isBroken(id)) return { broken: true }
    const now = see()
    if (i === 179) at3 = ((now.x - x) * ux + (now.z - z) * uz) / 10
    if (watch) console.log(i, Object.entries(now).slice(0, 6).map(([k, v]) => `${k} ${(+v).toFixed(1)}`).join('  '), lab.get(id).touches)
    // The building line is some 70 cells from the middle of the street; a kerb or a post is not it.
    if (struck < 0 && was && was.into > 8 && was.into - now.into > Math.max(8, was.into * 0.2) && now.across > 55) { struck = i; before = was }
    if (struck >= 0 && i === struck + 30) out = { before, half: now }
    if (struck >= 0 && i === struck + 120) return { ...out, two: now, went: ((now.x - before.x) * ux + (now.z - before.z) * uz) / 10, at3 }
    was = now
  }
  return { missed: true, at3 }
}

if (arg('watch')) {
  const [deg, kmh, s, side] = arg('watch').split(',').map(Number)
  hit(loadCar(arg('car') ?? 'valor_duelist'), s, deg, kmh, side, 0.7, true)
  process.exit(0)
}
const cars = (arg('car') ?? 'valor_duelist').split(',')
const nums = (name, by) => (arg(name) ?? by).split(',').map(Number)
if (process.argv.includes('--dense')) {
  const key = (r) => [r.name, r.deg, r.kmh, r.side, r.s].join(), halved = (r) => r.met && !(r.h / r.b >= 0.5), tipped = (r) => r.up < 0.5
  const rows = [], old = arg('against') && new Map(readFileSync(arg('against'), 'utf8').trim().split('\n').map(JSON.parse).map((r) => [key(r), r]))
  for (const name of cars) for (const deg of nums('deg', '10,30,45,60')) for (const kmh of nums('kmh', '60,90')) for (const side of [1, -1]) for (let s = 300; s <= 2360; s += 40) {
    const h = hit(loadCar(name), s, deg, kmh, side, 0.7)
    // b, h, t: the speed along the wall before the hit, half a second and two seconds after it (cells a second); went: metres along the street in 3 s.
    const row = { name, deg, kmh, side, s, met: !!h.before, broken: !!h.broken, b: h.before?.along, h: h.half?.along, t: h.two?.along, up: h.two?.up, went: h.at3 }
    rows.push(row)
    if (!old) console.log(JSON.stringify(row))
  }
  if (old) for (const deg of nums('deg', '10,30,45,60')) for (const kmh of nums('kmh', '60,90')) {
    const both = rows.filter((r) => r.deg === deg && r.kmh === kmh && old.has(key(r))).map((r) => [old.get(key(r)), r]), many = (of) => both.filter(of).length
    const far = both.map(([a, b]) => b.went - a.went).filter(Number.isFinite), spots = (of) => both.filter(of).map(([, r]) => `${r.s}/${r.side}`).join(' ')
    console.log(`${deg}° ${kmh} km/h: lost over half ${many(([a]) => halved(a))} of ${many(([a]) => a.met)} -> ${many(([, b]) => halved(b))} of ${many(([, b]) => b.met)}; tipped ${many(([a]) => tipped(a))} -> ${many(([, b]) => tipped(b))}; 3 s on it is 5 m further in ${far.filter((d) => d > 5).length} and less far in ${far.filter((d) => d < -5).length}, ${(far.reduce((a, b) => a + b, 0) / far.length).toFixed(1)} m on average`)
    console.log(`  fixed: ${spots(([a, b]) => halved(a) && !halved(b))}\n  broken: ${spots(([a, b]) => !halved(a) && halved(b))}`)
  }
  process.exit(0)
}
for (const name of cars) {
  const car = loadCar(name)
  console.log(car.name)
  for (const deg of nums('deg', '10,30,45,60')) for (const kmh of nums('kmh', '30,60,90')) {
    const all = []
    for (const side of [1, -1]) for (const s of [300, 520, 740, 960, 1700, 1920, 2140, 2360]) all.push({ s, side, ...hit(car, s, deg, kmh, side, 0.7) })
    const met = all.filter((h) => h.before), kept = met.map((h) => h.half.along / h.before.along).sort((a, b) => a - b), late = met.map((h) => h.two.along * 0.36).sort((a, b) => a - b)
    const mid = (a) => a[a.length >> 1]
    console.log(`${String(deg).padStart(3)}° ${String(kmh).padStart(3)} km/h: ${met.length} of ${all.length} met a wall, along kept after 0.5 s: least ${(kept[0] * 100).toFixed(0)}%, middle ${(mid(kept) * 100).toFixed(0)}%, most ${(kept.at(-1) * 100).toFixed(0)}%; lost over half in ${kept.filter((k) => k < 0.5).length}; after 2 s ${late[0].toFixed(0)}..${mid(late).toFixed(0)}..${late.at(-1).toFixed(0)} km/h along, under 15 in ${late.filter((v) => v < 15).length}, on its side ${met.filter((h) => h.two.up < 0.5).length}, wrecked ${met.filter((h) => h.two.wrecked).length}; worst at ${met.filter((h) => h.half.along / h.before.along < 0.5).map((h) => `${h.s}/${h.side}`).join(' ')}`)
  }
}
