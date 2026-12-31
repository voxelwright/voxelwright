// What the walkers cost the page's thread each frame (#974), counted rather than timed: `sf-walks` `query` placed
// every resident of every walk in reach each frame through a route looked up by a string key, about 400 at Columbus
// to show 100, which was most of `street.ts` `folk`'s 2.3 ms a frame on the ROG Ally. A resident's routine and route
// change only with its round, the phase or the rain, so the graph keeps them per seed, and a resident's place at a
// shock's time is kept when it could be in reach.
//
// Proves, at Columbus on the pilot squares:
//   1. Work a frame, once warm: no route looked up by key, no routine worked out, and at most 1.6 residents placed in
//      full for each one shown (main, counted in a copy: 402 route lookups and 819 routines a frame for 100 shown).
//   2. What a graph keeps does not change what it shows: a graph asked every frame through a moving eye, a phase
//      change, rain across the shelter line, a blast, a crash and a rewound clock gives, at each sampled moment,
//      exactly (Object.is, every field) what a graph asked only every twentieth frame gives. (A graph made fresh at
//      the moment is not the reference: on main too it differs after a phase change, because a route cut to fit one
//      phase's plan stays cut for the next.)
//
//   3. The nav upkeep in `street.ts` `folk` (`page/nav-warm.ts`), against a model core that bakes the nearest cold
//      tile a call: over a 10 s drive at 30 m/s it bakes at most half the tiles that warming 4 tiles round the eye
//      did (main), round a walking eye it warms the same 4 tiles, every call asks `nav_upkeep` for its budget of
//      cells (a tile a slice at a time, #974), and a long frame asks for nothing.
//
//   node engine/test/walk-work.mjs
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createWalkGraph, REACH } from '../sf-walks.mjs'
import { here } from './kit.mjs'

const warm = await import('../page/nav-warm.ts').catch(() => null)

const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }

const dir = join(here, 'sf', 'pilot-life')
const index = JSON.parse(readFileSync(join(dir, 'index.json'), 'utf8'))
const squares = Object.keys(index.life).sort().map((name) => [name, JSON.parse(readFileSync(join(dir, index.life[name].path), 'utf8'))])
const graph = () => { const g = createWalkGraph(); for (const [name, data] of squares) g.addSquare(name, data); return g }
const COLUMBUS = [522628, 664243]
const feetAt = () => 0

console.log('1. Work a frame at Columbus, once warm')
{
  const g = graph()
  const ask = (t) => g.query(COLUMBUS, { reach: REACH, t, hour: 17.5, rain: 0, feetAt, ring3Feet: true })
  for (let f = 0; f < 120; f++) ask(f / 60)
  if (!g.work) {
    check(false, 'the walk graph counts its work (`work`: placed, routed, routines)')
  } else {
    const before = { ...g.work }
    const FRAMES = 60
    let shown = 0
    for (let f = 0; f < FRAMES; f++) shown += ask(2 + f / 60).people.length
    const a = (k) => (g.work[k] - before[k]) / FRAMES
    shown /= FRAMES
    console.log(`  a frame: ${shown.toFixed(1)} shown, ${a('placed').toFixed(1)} placed in full, ${a('routed').toFixed(2)} route lookups by key, ${a('routines').toFixed(2)} routines`)
    check(shown >= 60, `Columbus shows people (${shown.toFixed(1)} a frame)`)
    check(a('routed') <= 0.5, `routes are not looked up by key each frame (${a('routed').toFixed(2)} a frame)`)
    check(a('routines') === 0, `routines are not worked out again within a phase (${a('routines').toFixed(2)} a frame)`)
    check(a('placed') <= shown * 1.6, `at most 1.6 placed in full for each shown (${(a('placed') / Math.max(1, shown)).toFixed(2)})`)
  }
}

console.log('2. The same people, asked every frame or every twentieth')
{
  const stepped = graph(), sparse = graph()
  const blast = { t: 30, at: [COLUMBUS[0] + 120, 0, COLUMBUS[1] - 80], radius: 18, kind: 'blast' }
  const crash = { t: 50, at: [COLUMBUS[0] - 200, 0, COLUMBUS[1] + 60], radius: 12 }
  // t (s), the hour (crossing 17:00, from work day to evening commute), the rain (crossing 0.3), the eye walking east.
  const at = (f) => {
    const t = f < 3600 ? 10 + f / 60 : 10 + (f - 3600) / 60 + 20 // rewound by 40 s at frame 3600
    return { t, hour: 16.95 + f / 60 / 600, rain: f < 2400 ? 0.1 : 0.6, eye: [COLUMBUS[0] + f * 0.25, COLUMBUS[1]] }
  }
  const opts = (s) => ({ reach: REACH, t: s.t, hour: s.hour, rain: s.rain, feetAt, ring3Feet: true, shocks: s.t >= 30 ? [blast] : [], crashShocks: s.t >= 50 ? [crash] : [] })
  let compared = 0, differ = 0, firstDiff = ''
  for (let f = 0; f < 4800; f++) {
    const s = at(f)
    const a = stepped.query(s.eye, opts(s))
    if (f % 20 !== 19) continue
    const b = sparse.query(s.eye, opts(s))
    if (f % 400 !== 399) continue
    compared++
    const same = a.people.length === b.people.length && a.people.every((p, i) => {
      const q = b.people[i]
      for (const k of Object.keys(q)) {
        const x = p[k], y = q[k]
        if (Array.isArray(y) ? !(Array.isArray(x) && x.length === y.length && y.every((v, j) => Object.is(v, x[j]))) : !Object.is(x, y)) {
          firstDiff ||= `frame ${f}, ${q.id}.${k}: ${x} every frame, ${y} every twentieth`
          return false
        }
      }
      return Object.keys(p).length === Object.keys(q).length
    })
    if (!same) differ++
  }
  check(compared === 12 && differ === 0, `${compared - differ} of ${compared} moments the same, field for field${firstDiff ? ` (${firstDiff})` : ''}`)
}

console.log('2b. A 50-blast barrage checks new encounters once, while the ground stays live')
{
  const g = graph()
  let heights = 0, floor = 0
  const shocks = [], crashShocks = []
  const ask = (t) => g.query(COLUMBUS, { reach: REACH, t, hour: 13, shocks, crashShocks, feetAt: () => { heights++; return floor } }).people
  const p = ask(10)[0]
  const hit = (x, z, t) => ({ t, at: [x, 9, z], radius: 18 })
  for (let i = 0; i < 49; i++) shocks.push(hit(p.x + i * 36, p.z + 80, 10))
  shocks.push(hit(p.x, p.z, 10))
  const frozen = () => ask(10.25).find((q) => q.seed === p.seed)?.frozen
  check(frozen(), 'the nearest walker is hit')
  const full = g.work.shockProbes
  heights = 0
  const repeat = ask(10.25)
  check(full > 1000 && g.work.shockProbes === full, 'a steady barrage repeats no resident × shock searches')
  check(heights < 400, `only the walkers in reach query live ground (${heights} height calls)`)
  floor = 1000
  check(!frozen(), 'live terrain can lift the walker above a blast')
  floor = 0
  check(JSON.stringify(ask(10.25)) === JSON.stringify(repeat), 'returning the terrain restores every field')
  shocks.push(hit(p.x + 10, p.z, 10.1))
  const q = ask(10.25).find((q) => q.seed === p.seed)
  check(g.work.shockProbes > full && g.work.shockProbes - full < full / 10, 'appending one blast only checks the new event')
  check(q.frozen && q.towards > 1, 'the newest blast sets the turn')
  const probed = g.work.shockProbes
  shocks.reverse()
  const reversed = ask(10.25).find((r) => r.seed === p.seed)
  check(reversed.frozen && reversed.towards !== q.towards, 'reordering changes which shock leads')
  g.whereabouts(p.seed, p.home, 10.25, 13, 0, { shocks: shocks.slice(-2), feetAt })
  shocks.reverse()
  check(ask(10.25).find((r) => r.seed === p.seed).towards === q.towards && g.work.shockProbes === probed,
    'a reordered or partial history reuses positions, including misses')
  for (const s of shocks) s.at[1] += 1000
  check(!frozen(), 'the shock height stays live too')
  crashShocks.push(hit(p.x, p.z, 10))
  check(frozen(), 'a crash can still reach the walker')
  crashShocks[0].at[0] += 500
  check(!frozen(), 'moving an existing crash invalidates its horizontal reach')
  crashShocks[0].radius = 200
  check(frozen(), 'changing its radius updates reach')
  check(!ask(29).some((q) => q.frozen) && frozen(), 'a clock rewind can bring back an expired crash')
}

console.log('3. Nav tiles baked round a moving eye')
{
  // A core with 64-cell tiles that bakes the nearest cold tile within the radius it is asked for, one a call.
  const fakeLand = () => {
    const baked = new Set(), radii = []
    return {
      baked, radii, budgets: [],
      nav_upkeep(fx, fz, r, cells) {
        this.budgets.push(cells)
        return this.nav_bake_area(fx, fz, r, 1)
      },
      nav_bake_area(fx, fz, r, most) {
        radii.push(r)
        const cx = Math.floor(fx / 64), cz = Math.floor(fz / 64)
        let best = null, bestD = Infinity
        for (let dz = -r; dz <= r; dz++) for (let dx = -r; dx <= r; dx++) {
          const k = `${cx + dx},${cz + dz}`
          if (!baked.has(k) && dx * dx + dz * dz < bestD) { bestD = dx * dx + dz * dz; best = k }
        }
        if (best && most > 0) { baked.add(best); return 1 }
        return 0
      },
    }
  }
  const drive = (step, cellsPerS) => {
    const land = fakeLand(), at = step === 'main' ? null : warm.createNavWarm()
    for (let f = 0; f < 600; f++) {
      const x = 1000 + f * cellsPerS / 60, z = 2000
      if (step === 'main') land.nav_bake_area(x, z, 4, 1)
      else warm.warmNav(land, at, x, z, 1 / 60)
    }
    return land
  }
  if (!warm) check(false, 'page/nav-warm.ts decides the nav upkeep')
  else {
    const before = drive('main', 300).baked.size, after = drive('warm', 300).baked.size
    check(after <= before / 2, `a 10 s drive at 30 m/s bakes ${after} tiles (warming 4 tiles round it: ${before})`)
    const walking = drive('warm', 14)
    check(walking.radii.every((r) => r === 4) && walking.baked.size === drive('main', 14).baked.size, `round a walking eye it warms 4 tiles round it, as before (${walking.baked.size} tiles)`)
    check(walking.budgets.length === 600 && walking.budgets.every((c) => c === warm.UPKEEP_CELLS), `every frame asks nav_upkeep for ${warm.UPKEEP_CELLS} cells, a tile a slice at a time`)
    const land = fakeLand(), at = warm.createNavWarm()
    warm.warmNav(land, at, 1000, 2000, 1 / 60)
    warm.warmNav(land, at, 1010, 2000, 0.2)
    check(land.budgets.length === 1, 'a long frame (a hitch or a pause) bakes nothing')
  }
}

if (failures.length) { console.error(`\n${failures.length} failed`); process.exit(1) }
console.log('\nwalk-work: all passed')
