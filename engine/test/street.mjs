// The SF realm's streets (#450), the faults a person saw at street level, each as a check that failed on the render
// or the data it was found in:
//
//   node test/street.mjs [--parts cars,marks,walks,shots] [--no-build] [--dist dist-sf] [--shots <dir>] [--places "Powell,Castro"]
//
// cars   a repainted kept car keeps none of its own paint: in each colour of the library's that is not its own, the
//        cells of its finest outside look that are neither glass nor lamp and are within a hue of its own paint
//        (sf/cars.ts `paintOf`). The grey saloon's silver and white kept streaks of red (6.5% of its cells).
// marks  the road's paint and rails the realm's folder holds (bay/marks.bin, sf/marks.ts): every square of the
//        panel's places is covered (the release's graphs covered six, and every other street kept the bake's 50 cm
//        blocks of paint), centre lines are drawn, crossings OSM says are yellow are yellow, the streetcars' rails
//        (1435 mm) are there beside the cable cars' (1067 mm), and none is a way in a tunnel or on a bridge.
// walks  physical grade, crossfall, curb reveal and crossing lips on fixed SF sections.
// shots  the realm's three streets, a yellow crossing and its panel views, and four of the panel's own views as the
//        page server draws them, as sf/street-shots.ts draws them, measured by sf/street_checks.py (asphalt,
//        terraces of roads and pavements, markings, yellow, rails, aliasing). Needs the GPU, the city's packs and
//        graphs (~/.village/engine/bay): local only.
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { arg, has, here, sfDistTarget } from './kit.mjs'
import { segSegDist, validateCorridorMarks } from '../sf/road-surface.ts'
import { grid, STYLES } from '../page/marks.ts'
import { FINISH_SIDE, ROAD_WORDS } from '../page/road-surface.ts'
import { installMarks } from '../page/wasm.ts'
import { numbers } from '../page/living.ts'
import { BODY, ON_FOOT } from '../page/person.ts'
import { read } from '../page/told.ts'

const parts = arg('parts', 'cars,marks,walks,shots').split(',')
// (The cars are read from the library: they need no build.)
const willBuild = !has('no-build') && parts.some((p) => p !== 'cars')
const { dist, temporary, cleanup: cleanupDist } = sfDistTarget('street', { explicit: arg('dist', null), noBuild: !willBuild })
// Only with a folder to remove: a handler waits for the work in hand, where a signal without one ends it at once.
if (temporary) for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, () => { cleanupDist(); process.exit(1) })
if (willBuild) {
  const built = spawnSync(process.execPath, [join(here, 'sf/build.ts'), '--out', dist], { cwd: here, encoding: 'utf8' })
  if (built.status !== 0) { console.error(built.stdout + built.stderr); process.exit(1) }
}

const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }
const run = (args, opts = {}) => spawnSync(process.execPath, args, { cwd: here, encoding: 'utf8', maxBuffer: 1 << 28, ...opts })

/** A look's cells as runs (sf/cars.ts `runsOf`): how many of each palette entry. */
function counts(runs, n) {
  const bytes = Buffer.from(runs, 'base64'), out = new Array(n).fill(0)
  let i = 0
  const leb = () => { let v = 0, s = 1, b; do { b = bytes[i++]; v += (b & 127) * s; s *= 128 } while (b & 128); return v }
  while (i < bytes.length) { const count = leb(), which = leb(); out[which] += count }
  return out
}
const colourOf = (k) => (k >> 8) & 255, material = (k) => k & 15
const hueOf = (c) => (c >= 16 ? Math.floor((c - 16) / 10) : -1)
const apart = (a, b) => { const d = Math.abs(a - b) % 24; return Math.min(d, 24 - d) }

if (parts.includes('cars')) {
  console.log('cars: a repainted car keeps none of its own paint')
  const dir = mkdtempSync(join(tmpdir(), 'street-cars-'))
  try {
    const made = run(['sf/cars.ts', dir])
    if (made.status !== 0) throw new Error(made.stderr)
    const index = JSON.parse(readFileSync(join(dir, 'index.json'), 'utf8'))
    for (const c of index.cars) {
      const car = JSON.parse(readFileSync(join(dir, c.path), 'utf8')), look = car.looks[0], n = counts(look.runs, look.palette.length)
      // Its own paint: the hue most of its paint cells are, where its paint is a hue (a grey car's greys are not asked).
      const byHue = new Map()
      look.palette.forEach((k, j) => { if (look.roles?.[j] === 'paint' && hueOf(colourOf(k)) >= 0) byHue.set(hueOf(colourOf(k)), (byHue.get(hueOf(colourOf(k))) ?? 0) + n[j]) })
      const own = [...byHue.entries()].sort((a, b) => b[1] - a[1])[0]?.[0]
      if (c.id === 'hatch') check(own === 15, `blue saloon (hatch) paint role selects blue hue 15, not dark grey trim (got hue ${own})`)
      const filled = n.reduce((a, b, j) => a + (look.palette[j] ? b : 0), 0)
      // A grey-bodied SUV repainted white must not leave mid/dark grey (col 7..13) or muted slate (tone 7..9) steel blotches unrepainted.
      if (c.id === 'suv') {
        const white = car.variants.find((v) => v.name === 'white')
        let blotch = 0
        white?.looks[0].forEach((k, j) => {
          if (!k || material(k) !== 12) return
          const col = colourOf(k)
          if ((col >= 7 && col <= 13) || (col >= 16 && (col - 16) % 10 >= 7)) blotch += n[j]
        })
        check(blotch / filled < 0.005, `${c.name} in white: ${(100 * blotch / filled).toFixed(2)}% dark grey/slate steel blotches left unrepainted (under 0.5%)`)
      }
      if (own === undefined) continue
      for (const v of car.variants) {
        const pal = v.looks[0]
        if (pal.some((k, j) => look.roles?.[j] === 'paint' && hueOf(colourOf(k)) >= 0 && apart(hueOf(colourOf(k)), own) <= 1)) continue // repainted in a colour near its own
        let left = 0
        pal.forEach((k, j) => { if (k && material(k) !== 11 && material(k) !== 15 && hueOf(colourOf(k)) >= 0 && apart(hueOf(colourOf(k)), own) <= 1) left += n[j] })
        check(left / filled < 0.003, `${c.name} in ${v.name}: ${(100 * left / filled).toFixed(2)}% of its cells still its own hue ${own} (under 0.3%)`)
      }
    }
  } finally { rmSync(dir, { recursive: true, force: true }) }
}

if (parts.includes('marks')) {
  console.log('marks: the whole city\'s paint and rails, from the graph')
  const w = new Int32Array(new Uint8Array(readFileSync(join(dist, 'bay/marks.bin'))).buffer), nc = w[1], ns = w[2]
  const covers = Array.from({ length: nc }, (_, i) => w.subarray(3 + i * 4, 7 + i * 4))
  const segs = Array.from({ length: ns }, (_, i) => w.subarray(3 + nc * 4 + i * 5, 8 + nc * 4 + i * 5))
  const squares = JSON.parse(readFileSync(join(here, 'bay', 'neighbourhoods.json'), 'utf8'))
  const covered = (sq) => { const [e, n] = sq.split('_').map(Number), x = Math.round((e * 1000 - 500000) * 10) + 5000, z = Math.round((4250000 - n * 1000) * 10) - 5000; return covers.some((c) => x >= c[0] && z >= c[1] && x < c[2] && z < c[3]) }
  const bare = squares.filter((r) => !covered(r.square)).map((r) => r.place)
  check(!bare.length && nc >= 150, `${nc} squares covered, the panel's ${squares.length} places among them${bare.length ? ` but for ${bare.join(', ')}` : ''}`)
  // Read the actual release and exercise both consumers. A city can have
  // plenty of paint while only one neighbourhood has any road relief.
  let wasm = join(dist, 'page/core.wasm')
  if (!existsSync(wasm)) {
    const assets = readdirSync(join(dist, 'assets')).filter(file => /^core-[0-9a-f]{8}\.wasm$/.test(file))
    if (assets.length !== 1) throw new Error('Expected one bundled SF core, found ' + assets.length)
    wasm = join(dist, 'assets', assets[0])
  }
  const coreModule = new WebAssembly.Module(readFileSync(wasm))
  const page = new WebAssembly.Instance(coreModule, {}).exports
  const mover = new WebAssembly.Instance(coreModule, {}).exports
  check(installMarks(mover, new Uint8Array(w.buffer)), 'the mover accepts the complete city graph')
  let local
  grid(w.buffer, profiles => { local = profiles })
  // Use release geometry, including the actual lot that intersects
  // the surveyed arc at Hyde. The old corner lost the walk at z=660041.
  const walk = new WebAssembly.Instance(coreModule, {}).exports
  walk.bay_begin()
  const load = (method, file, bytes = readFileSync(file)) => {
    const ptr = walk.bay_room(bytes.length)
    new Uint8Array(walk.memory.buffer, ptr, bytes.length).set(bytes)
    // As in the streaming worker, measure the cooked tile that both
    // the sector renderer and the mover will actually load.
    if (method === 'bay_load') {
      const length = walk.bay_cook(0)
      if (length < 0) throw new Error('Could not cook ' + file)
      const dest = walk.bay_room(length)
      new Uint8Array(walk.memory.buffer, dest, length).set(new Uint8Array(walk.memory.buffer, walk.bay_cooked(), length))
    }
    if (walk[method]() < 0) throw new Error('Rejected ' + file)
  }
  load('bay_kerbs', join(dist, 'bay/kerbs.bin'))
  const manifest = join(dist, 'sf', JSON.parse(readFileSync(join(dist, 'sf/current.json'))).manifest)
  const level = JSON.parse(readFileSync(manifest)).levels.find(l => l.level === 0)
  for (const key of ['204_263', '204_264', '203_264']) load('bay_load', join(dirname(manifest), level.tiles[key].path))
  let narrowest = Infinity
  for (let z = 660030; z < 660060; z++) {
    let width = 0, best = 0
    for (let x = 511000; x < 511040; x++) {
      const air = !walk.world_kind(x, walk.ground_at(x, z) + 6, z)
      width = air && (walk.top_at(x, z) & 15) === 7 ? width + 1 : 0
      best = Math.max(best, width)
    }
    narrowest = Math.min(narrowest, best)
  }
  check(narrowest >= 12, 'walk at Hyde and Lombard leaves room for a pedestrian (' + narrowest / 10 + ' m at its narrowest)')
  // George Sterling Park. Walk the inside of the bend, not just the
  // flattest row at each station. A 2.8 m ribbon must stay connected,
  // clear to head height and within one step of the curb-side grade.
  const park = (u, v) => [Math.round(510880 - 0.987 * u + 0.163 * v), Math.round(660018 + 0.161 * u + 0.987 * v)]
  let blocked = 0, bank = 0, walls = 0
  for (const hyde of [true, false]) {
    const at = (s, d) => hyde ? park(d, s) : park(s, d)
    for (let s = 17; s <= (hyde ? 790 : 1240); s++) {
      const street = walk.ground_at(...at(s, -16))
      let min = Infinity, max = -Infinity
      for (let d = 11; d <= 39; d++) {
        const [x, z] = at(s, d), g = walk.ground_at(x, z)
        min = Math.min(min, g)
        max = Math.max(max, g)
        if ((walk.top_at(x, z) & 15) !== 7 || [3, 7, 12, 17, 21].some(h => walk.world_kind(x, g + h, z))) blocked++
      }
      if (max - min > 2 || max - street > 3 || min - street < -2) bank++
      if (s >= 50 && s < 400) {
        const [x, z] = at(s, 46)
        if ((walk.world_kind(x, street + 8, z) & 15) === 7) walls++
      }
    }
  }
  check(!blocked && !bank, 'walk around the park stays clear at walking height and follows the street (' + blocked + ' blocked samples, ' + bank + ' steep sections)')
  check(walls >= 650, 'a retaining wall holds the bank behind the walking route (' + walls + ' of 700 samples)')
  // In the corner photograph there is a planted bed behind the
  // coping on both streets. Look just above the wall, below the crowns.
  const green = [true, false].map(hyde => {
    let covered = 0
    for (let s = 55; s < 105; s++) {
      const at = d => hyde ? park(d, s) : park(s, d)
      const street = walk.ground_at(...at(-8))
      if ([53, 58, 63, 68, 73, 78, 83, 88, 93].some(d => {
        const [x, z] = at(d)
        for (let h = 15; h <= 39; h += 3) if ((walk.world_kind(x, street + h, z) & 15) === 13) return true
        return false
      })) covered++
    }
    return covered
  })
  check(green.every(n => n > 25), 'planting shows above most of both wall returns (' + green.join(', ') + ' of 50)')
  // Drive the same figure as the game. No jumps, teleport or terrain
  // snaps. In the original tile it stopped just after turning onto Lombard.
  const start = park(17, 775), bend = park(17, 17), end = park(1235, 17)
  walk.living_figure(start[0] - 2, walk.ground_at(...start) + 5, start[1] - 1, ...BODY)
  const id = walk.living_last(), motor = numbers(ON_FOOT)
  const address = walk.edits_room(motor.length)
  new Float32Array(walk.memory.buffer, address, motor.length).set(motor)
  walk.living_motor(id, motor.length)
  let [px, pz] = start
  const reach = ([x, z]) => {
    for (let tick = 0; tick < 3000; tick++) {
      if (Math.hypot(x - px, z - pz) <= 3) return true
      walk.living_walk(id, Math.atan2(z - pz, x - px), 0.84, 0, 0, 0)
      const words = walk.bodies_advance(1 / 60)
      const move = read(new Uint32Array(walk.memory.buffer, walk.bodies_words(), words)).moves.find(m => m.id === id)
      if (move) [px, , pz] = move.pos
    }
    return false
  }
  check([bend, end, bend, start].every(reach), 'on-foot round trip along Hyde and Lombard around the park without jumping')
  const packet = (x, z) => {
    const bytes = local(x, z)
    const ptr = walk.bay_marks_room(bytes.length)
    new Uint8Array(walk.memory.buffer, ptr, bytes.length).set(bytes)
    if (walk.bay_road_finish() < 0) throw new Error('Rejected crossing window')
    const start = walk.bay_sidewalks(x, z)
    return new Float32Array(walk.memory.buffer, start, walk.bay_sidewalk_words()).slice()
  }
  const hyde = packet(511015, 660040)
  let edges = 0, falseEdges = 0
  for (let i = 261; i < hyde[4]; i += 7) {
    const [ax, az, u, v, length] = hyde.subarray(i, i + 5)
    const x = hyde[0] + ax + u * length / 2, z = hyde[1] + az + v * length / 2
    if (length <= 0 || Math.hypot(x - 511015, z - 660040) > 140) continue
    edges++
    if ((walk.top_at(Math.floor(x + 3 * v), Math.floor(z - 3 * u)) & 15) !== 6) falseEdges++
  }
  check(edges > 0 && !falseEdges, 'Hyde paving follows the settled road (' + falseEdges + ' false curbs of ' + edges + ')')
  load('bay_load', join(dirname(manifest), level.tiles['208_265'].path))
  // Both arms share a graph node inside the island. Cast each arm to
  // its own bank on the current transport survey. Check two different
  // live crossings, not two records anywhere within the same radius.
  const banks = [[521476.45, 663556.23], [521437.48, 663604.22]]
  const atCorner = (a) => {
    const found = []
    for (let i = 261; i < a[4]; i += 7) {
      const x = a[0] + a[i], z = a[1] + a[i + 1]
      if (a[i + 4] !== 0 || a[i + 6] !== 0 || !banks.some(([px, pz]) => Math.hypot(x - px, z - pz) < 2)) continue
      const u = a[i + 2], v = a[i + 3]
      const top = d => walk.top_at(Math.floor(x - d * v), Math.floor(z + d * u))
      if ((top(-2) & 15) === 6 && top(2) === 0x607) found.push([x, z, u, v])
    }
    return found
  }
  const hereWalk = atCorner(packet(521515, 663592)), moved = atCorner(packet(521715, 663492))
  const nearPaint = ([x, z]) => segs.some(([ax, az, bx, bz, style]) => [4, 5].includes(style & 15)
    && Math.min(Math.hypot(x - ax, z - az), Math.hypot(x - bx, z - bz)) < 5)
  check(hereWalk.length === 2 && moved.length === 2 && Math.abs(hereWalk[0][0] - hereWalk[1][0]) > 34 && hereWalk.every((pad, k) =>
    nearPaint(pad) && pad.every((v, i) => Math.abs(v - moved[k][i]) < 0.01)),
    'two stable landings within 50 cm of the paint at Columbus and Vallejo')
  // Patches of grass used to leave less than 70 cm here. These
  // checks cross unrelated blocks with different reported widths.
  const sampleWalk = (x, z, expected, reach = expected) => {
    const a = packet(x, z)
    for (let i = 261; i < a[4]; i += 7) {
      const [ax, az, u, v, length, , width] = a.subarray(i, i + 7)
      const dx = x - a[0] - ax, dz = z - a[1] - az
      const t = dx * u + dz * v
      if (length <= 0 || t < 0 || t > length || Math.abs(dx * v - dz * u) > 1) continue
      if (width !== expected) return false
      const at = d => [Math.floor(a[0] + ax + t * u - d * v), Math.floor(a[1] + az + t * v + d * u)]
      const street = walk.ground_at(...at(-6))
      let span = 0
      for (let d = 1; d <= reach; d++) {
        const [px, pz] = at(d), g = walk.ground_at(px, pz)
        const clear = (walk.top_at(px, pz) & 15) === 7 && Math.abs(g - street) <= 3 &&
          [4, 10, 17].every(h => !walk.world_kind(px, g + h, pz))
        span = clear ? span + 1 : 0
        if (span >= 12) return true
      }
    }
    return false
  }
  // Keep the two earlier sections and a third where today's survey
  // still makes a physical difference. Use the actual curb at 718813.
  const pinches = [[483464, 718274, 24], [483488, 718813, 24], [452130, 680544, 30]]
  const tiles = new Set(pinches.map(([x, z]) => Math.floor(x / level.size) + '_' + Math.floor(z / level.size)))
  for (const key of tiles) {
    const tile = level.tiles[key]
    load('bay_load', join(dirname(manifest), tile.path))
  }
  const passes = () => pinches.every(row => sampleWalk(...row))
  check(passes(), 'city widths reach the paving and restore a clear lane on both 8 and 10 foot walks')
  const survey = readFileSync(join(dist, 'bay/kerbs.bin'))
  const after = survey.length - survey.readInt32LE(12) - 4
  if (survey.toString('ascii', after, after + 4) === 'SW01') {
    load('bay_kerbs', 'legacy curbs', survey.subarray(0, after))
    const [x, z, reach] = pinches[0]
    check(!sampleWalk(x, z, 0, reach), 'retiring widths restores the original gap over the same footprint')
    load('bay_kerbs', 'deferred survey', survey)
    check(passes(), 'a late width survey also repairs already loaded tiles')
  }
  check(packet(0, 0).length === 0, 'leaving the survey clears the local paving')
  const missing = []
  for (const { place, square } of squares) {
    const [e, n] = square.split('_').map(Number)
    const x = Math.round((e * 1000 - 500000) * 10), z = Math.round((4250000 - n * 1000) * 10)
    const inside = ([a, b]) => a >= x && a < x + 10000 && b < z && b >= z - 10000
    const patch = segs.find(s => (s[4] & 15) === STYLES.repair && inside(s))
    const lane = segs.find(s => (s[4] & 15) === STYLES.laneWear && inside(s))
    const cover = segs.find(s => (s[4] & 15) === STYLES.iron && inside(s))
    if (!patch || !lane || !cover) { missing.push(place); continue }
    const bytes = local(patch[0], patch[1])
    const ptr = page.bay_marks_room(bytes.length)
    if (!ptr) { missing.push(place); continue }
    new Uint8Array(page.memory.buffer, ptr >>> 0, bytes.length).set(bytes)
    if (page.bay_road_finish() <= 0) { missing.push(place); continue }
    const field = page.bay_road_field(patch[0], patch[1])
    const knots = new Float32Array(page.memory.buffer, field >>> 0, page.bay_road_field_words())
    // The mover has all styles and the page only the nearby profiles.
    // Compare every relief and water sample, including the field edges.
    const reference = mover.bay_road_field(patch[0], patch[1])
    const full = new Float32Array(mover.memory.buffer, reference >>> 0, mover.bay_road_field_words())
    if (knots[ROAD_WORDS] !== FINISH_SIDE || !knots.subarray(ROAD_WORDS + 1).some(v => v !== 0)
      || knots.length !== full.length || !knots.subarray(ROAD_WORDS).every((v, k) => v === full[ROAD_WORDS + k])) missing.push(place)
  }
  check(!missing.length, `lane wear, iron, repairs and matching relief and water across ${squares.length} panel locations${missing.length ? ', missing ' + missing.join(', ') : ''}`)
  const count = (f) => segs.filter((s) => f(s[4] & 15, (s[4] >> 4) & 3)).length
  check(count((k) => k === 3) > 5000, `${count((k) => k === 3)} segments of centre line (the city's grid, two ways)`)
  check(count((k, c) => k === 4 && c === 1) >= 50, `${count((k, c) => k === 4 && c === 1)} segments of yellow crossing`)
  check(count((k) => k === 7) > 1000 && count((k) => k === 6) > 500, `${count((k) => k === 7)} segments of streetcar rails, ${count((k) => k === 6)} of cable car rails`)
  // Check the final rounded geometry after deck cuts against the
  // actual zebra and cross-line rectangles in this release.
  const crossings = [], surface = []
  for (const s of segs) {
    const kind = s[4] & 15
    if (kind === STYLES.crossBars || kind === STYLES.crossLines) crossings.push({ a: s.subarray(0, 2), b: s.subarray(2, 4) })
    else if (kind !== STYLES.rails && kind !== STYLES.railsCable) surface.push(s)
  }
  const errors = validateCorridorMarks(surface, [], crossings)
  check(!errors.length, `${surface.length} road segments clear of ${crossings.length} pedestrian crossings, ${errors.length} errors ${errors.slice(0, 3).join(', ')}`.trim())
  // Measure the shipped stripes themselves, including long segments
  // that cross a junction with both endpoints outside the turning area.
  const stripes = segs.filter(s => [STYLES.whiteDash, STYLES.yellowDouble, STYLES.stopBar].includes(s[4] & 15))
  // Sample two approaches at surveyed offsets from each centre.
  // Allow half a lane of lateral variation, but never count stop bars.
  for (const [name, x, z, radius, approaches] of [
    ['Mission and 7th', 518732, 685182, 70, [[140, -143], [-142, 141]]],
    ['Howard and 6th', 522051, 684578, 70, [[145, 147], [-150, -145]]],
    ['19th and Taraval', 461904, 725636, 70, [[3, -180], [0, 190]]],
    ['Oak and Octavia', 507169, 690109, 65, [[-30, -185], [30, 185]]],
    ['Guerrero and 26th', 508737, 719013, 30, [[-4, -180], [25, 180]]],
    ['Castro and Divisadero', 495993, 695288, 65, [[165, 100], [8, 190]]],
    ['South Van Ness and 13th', 512794, 695884, 20, [[-35, 160], [210, -90]]],
  ]) {
    let nearest = Infinity
    const distances = approaches.map(() => Infinity)
    for (const [a, b, c, d, style] of stripes) {
      if (Math.min(a, c) > x + 250 || Math.max(a, c) < x - 250 || Math.min(b, d) > z + 250 || Math.max(b, d) < z - 250) continue
      nearest = Math.min(nearest, segSegDist(a, b, c, d, x, z, x, z))
      if ((style & 15) === STYLES.stopBar) continue
      for (const [i, [dx, dz]] of approaches.entries()) {
        const px = x + dx, pz = z + dz
        distances[i] = Math.min(distances[i], segSegDist(a, b, c, d, px, pz, px, pz))
      }
    }
    check(nearest >= radius, `${name} has a clear middle (nearest stripe ${(nearest / 10).toFixed(1)} m)`)
    check(distances.every(d => d <= 16), `${name} retains both sampled lane markings (offsets ${distances.map(Math.round)} cells)`)
  }
  // Two independently mapped lanes share the eastbound stop at the
  // streetcar tracks. A gap between their bars leaves a lane open.
  const taraval = segs.filter(([x, z, , , style]) => (style & 15) === STYLES.stopBar &&
    Math.abs(x - 461791) < 10 && z > 725636 && z < 725736)
  check(taraval.length === 1 && taraval[0][3] - taraval[0][1] >= 85, 'one continuous eastbound stop at Taraval and 19th')
  const stubs = stripes.filter(([x, z, a, b, style]) => {
    const length = Math.hypot(x - a, z - b)
    return (style & 15) === STYLES.whiteDash && length > 90 && length % 90 > 1.5 && length % 90 < 8.5
  })
  check(!stubs.length, `no lane divider ends in a sub-metre stub beyond rounding tolerance (${stubs.length})`)
  const zebras = segs.filter(s => (s[4] & 15) === STYLES.crossBars && ((s[4] >> 4) & 3) !== 2)
  const scraps = zebras.filter(([a, b, c, d]) => {
    const length = Math.hypot(c - a, d - b)
    return length < 22 || length % 12 < 10 || length % 12 > 11.5
  })
  check(zebras.length > 0 && !scraps.length, `${zebras.length} zebra crossings with ${scraps.length} misaligned ends`)
  const bikes = segs.filter(s => (s[4] & 15) === STYLES.bikeCrossing)
  const slivers = bikes.filter(([a, b, c, d]) => {
    const length = Math.hypot(c - a, d - b)
    return length < 45 || length % 30 < 15 || length % 30 > 16.5
  })
  check(bikes.length > 0 && !slivers.length, `${bikes.length} bicycle crossings with ${slivers.length} misaligned ends`)
  // The F line at the Ferry Building (37.7953, -122.3937) and at Castro and Market (37.7626, -122.4351), in cells.
  for (const [name, P] of [['the Ferry Building', [533794, 667234]], ['Castro and Market', [497564, 703743]]]) {
    const n = segs.filter((s) => (s[4] & 15) === 7 && Math.hypot((s[0] + s[2]) / 2 - P[0], (s[1] + s[3]) / 2 - P[1]) < 600).length
    check(n > 0, `${n} segments of streetcar rails within 60 m of ${name}`)
  }
  const isRail = (s) => (s[4] & 15) === STYLES.rails || (s[4] & 15) === STYLES.railsCable
  // No centre line over rails: each yellow segment, every metre, more than 1.2 m from every rail's line (a way's middle
  // clear of them was enough, and a 123 m way kept its yellow along 37 m of track).
  {
    const rails = segs.filter((s) => isRail(s)), near = new Map(), K = 200
    for (const r of rails) for (let gx = Math.floor(Math.min(r[0], r[2]) / K); gx <= Math.floor(Math.max(r[0], r[2]) / K); gx++) for (let gz = Math.floor(Math.min(r[1], r[3]) / K); gz <= Math.floor(Math.max(r[1], r[3]) / K); gz++) { const k = `${gx}_${gz}`; if (!near.has(k)) near.set(k, []); near.get(k).push(r) }
    const far = (p) => { let best = 1e9; for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++) for (const r of near.get(`${Math.floor(p[0] / K) + i}_${Math.floor(p[1] / K) + j}`) ?? []) { const dx = r[2] - r[0], dz = r[3] - r[1], l2 = dx * dx + dz * dz, u = l2 ? Math.max(0, Math.min(1, ((p[0] - r[0]) * dx + (p[1] - r[1]) * dz) / l2)) : 0; best = Math.min(best, Math.hypot(p[0] - r[0] - dx * u, p[1] - r[1] - dz * u)) } return best }
    let over = 0
    for (const y of segs.filter((s) => (s[4] & 15) === 3)) { const l = Math.hypot(y[2] - y[0], y[3] - y[1]); let m = 0; for (let t = 0; t <= l; t += 10) if (far([y[0] + ((y[2] - y[0]) * t) / l, y[1] + ((y[3] - y[1]) * t) / l]) < 12) m++; if (m >= 5) over++ }
    check(over === 0, `no centre line runs 5 m or more within 1.2 m of rails (${over})`)
  }
  // Course 1 (#704): Chestnut Street between Columbus and Hyde is two-way with its lanes counted (OSM lanes=2) and has
  // its yellow line in Mapillary's pictures, so it has a centre line; Larkin Street from Broadway to Union, which
  // nobody counted, has none; nor does the Broadway Tunnel's east approach from Powell (way 26938247), one carriageway
  // of a divided street, where the line ran 4 to 5 m off the median that parts the directions.
  {
    const along = (x0, x1, z0, z1) => segs.filter((s) => { const x = (s[0] + s[2]) / 2, z = (s[1] + s[3]) / 2; return (s[4] & 15) === 3 && x >= x0 && x <= x1 && z >= z0 && z <= z1 }).reduce((m, s) => m + Math.hypot(s[2] - s[0], s[3] - s[1]) / 10, 0)
    const chestnut = along(510800, 515000, 658100, 659000), larkin = along(510000, 510600, 663900, 666200), portal = along(518760, 519150, 664900, 665060)
    check(chestnut > 300 && larkin === 0 && portal === 0, `centre line along Chestnut Street ${Math.round(chestnut)} m (over 300), Larkin Street ${Math.round(larkin)} m and the tunnel's east approach ${Math.round(portal)} m (none)`)
  }
  // The Muni Metro under Twin Peaks: OSM's ways pass 29 m from Forest Hill's station (37.7481, -122.4590), deep under
  // the hill; drawn, they were rails on the streets over the tunnel. Read from the marks themselves.
  const FH = [476605, 719955], overTunnel = segs.filter((s) => isRail(s) && Math.hypot((s[0] + s[2]) / 2 - FH[0], (s[1] + s[3]) / 2 - FH[1]) < 1500).length
  const apart = JSON.parse(readFileSync(join(here, 'sf/street-tags.json'), 'utf8')).apart.length
  check(overTunnel === 0 && apart > 500, `no rails within 150 m of Forest Hill's station, in the Twin Peaks tunnel (${overTunnel}; ${apart} ways in tunnels or on bridges known)`)
}

if (parts.includes('walks')) {
  const { audit, read: contact } = await import('../sf/sidewalk-audit.ts')
  const { stats: m, count } = audit(dist)
  const mm = x => x.toFixed(2) + ' mm'
  console.log('walks: original, unedited fine tiles in the deployed city')
  check(m.stepMm.n >= 9000 && m.stepMm.p95 <= 5 && m.stepMm.max <= 25,
    `10 cm walking intervals follow the 2 m grade (n=${m.stepMm.n}, p95 ${mm(m.stepMm.p95)}, worst ${mm(m.stepMm.max)})`)
  check(m.absCrossPct.n >= 9000 && m.absCrossPct.p95 <= 2.5,
    `ordinary sidewalk crossfall over one metre (p95 ${m.absCrossPct.p95.toFixed(2)}%)`)
  check(m.lateralStepMm.n >= 300000 && m.lateralStepMm.p99 <= 8 && m.lateralStepMm.max <= 25 &&
    m.fullCrossPct.n >= 210000 && m.fullCrossPct.p95 <= 2.5,
    `through the rear course (n=${m.lateralStepMm.n}, worst 10 cm step ${mm(m.lateralStepMm.max)}, p95 crossfall ${m.fullCrossPct.p95.toFixed(2)}%)`)
  // The 100 mm rise over a 1.6 m apron adds 6.25% to the 1.4% fall.
  // Test those rows separately so an apron cannot hide a tilted flag.
  check(m.walkCrossPct?.n >= 200000 && m.walkCrossPct.p99 <= 4 &&
    m.driveCrossPct?.n >= 4000 && m.driveCrossPct.max <= 8,
    `crossfall across ordinary rows (p99 ${m.walkCrossPct?.p99.toFixed(2)}%) and aprons (worst ${m.driveCrossPct?.max.toFixed(2)}%)`)
  check(m.blocked90Cm.n >= 18 && !count.blocked90Cm,
    `a 90 cm footprint can follow every section past trees and posts (${count.blocked90Cm} blocked)`)
  check(m.blocked110Cm.n >= 18 && !count.blocked110Cm,
    `the 1.2 m clear rows connect around walls and poles for a 1.1 m footprint (${count.blocked110Cm} blocked)`)
  // A lowered diagonal walk had enough width on every row, yet new
  // knee-high shrubs occupied the gap between two real planters.
  const hedge = audit(dist, [{
    name: 'hedges', landings: [],
    bank: [512064.659094, 730032.568323, 0.4498500824, -0.8931040764, -120, 120, 37],
  }])
  check(hedge.stats.clearDm.n === 235 && hedge.count.furniture > 0 && !hedge.count.blocked110Cm,
    `the 1.1 m route between staggered plantings stays open (${hedge.count.furniture} occupied cells, ${hedge.count.blocked110Cm} blocked)`)
  check(m.revealErrorMm.n >= 9500 && m.revealErrorMm.p95 <= 15 && m.revealErrorMm.max <= 50,
    `consistent 100 mm curb measured across 40 cm (p95 error ${mm(m.revealErrorMm.p95)}, worst ${mm(m.revealErrorMm.max)})`)
  check(!count.missingLanding && m.rampLipMm.n >= 79 && m.rampLipMm.p95 <= 15 && m.rampLipMm.max <= 30,
    `crossing centres meet the asphalt (n=${m.rampLipMm.n}, p95 lip ${mm(m.rampLipMm.p95)}, worst ${mm(m.rampLipMm.max)})`)
  check(!count.asphalt && count.gapsDm === 0 && !count.under12Dm,
    `at least 1.2 m clear at each station (${count.under12Dm} pinches, ${count.gapsDm} missing decimetres, ${count.asphalt} road samples)`)

  // Follow both sides of a tile boundary and a diagonal street cut into
  // a bank, including the short segment between the two long tangents.
  // Fixed endpoints keep a disappearing curb from passing by omission.
  const banks = [
    [[532062, 709333], [532151, 709499], [532175, 709548], [532253, 709722], [532248, 709955], [532260, 710104]],
    [[521921, 749998], [522039, 749988], [522192, 749936]],
    [[521912, 729689], [521961, 729940]],
  ].flatMap((line, i) => line.slice(1).map(([a, b], j) => {
    const [x, z] = line[j], length = Math.hypot(a - x, b - z)
    return { name: `bank-${i}-${j}`, bank: [x, z, (a - x) / length, (b - z) / length, 0, length, 17], landings: [] }
  }))
  const { count: gaps, stats: bank } = audit(dist, banks)
  check(bank.blocked90Cm.n === banks.length && !gaps.blocked90Cm && !gaps.missing && !gaps.under12Dm && !gaps.gapsDm,
    `continuous pavement through the cuts (${gaps.missing} missing, ${gaps.under12Dm} pinches, ${gaps.gapsDm} missing decimetres)`)
  check(bank.stepMm.n > 1100 && bank.stepMm.max <= 25 && bank.lateralStepMm.max <= 25 && bank.revealErrorMm.max <= 30,
    `banks and tile edges (n=${bank.stepMm.n}, worst longitudinal ${mm(bank.stepMm.max)}, transverse ${mm(bank.lateralStepMm.max)}, curb error ${mm(bank.revealErrorMm.max)})`)

  // The street fit passes under a raised stair. It used to win at
  // the edge of the flight and pull contact almost a metre below it.
  const { streetCore } = await import('../sf/street-core.ts')
  const { api, area } = streetCore(dist)
  const x = 482089.64, z = 680420.84
  area(x, z, 360)
  const foot = api.feet_at(Math.floor(x), Math.floor(z))
  const stair = api.world_road_top(x, z, foot)
  check(foot > 1 && Math.abs(foot - stair) < 0.01 && (api.top_at(Math.floor(x), Math.floor(z)) & 15) === 7,
    `street reconstruction leaves a raised tread at its voxel height (${mm(100 * Math.abs(foot - stair))} error)`)

  // Opposing roads climb either side of a 3.34 m divider. The first
  // stretch has planting pockets, the last 3 m has two clear walks.
  // Check each against its *own* road, never across the retaining wall.
  area(501910, 709452, 600)
  const length = Math.hypot(55, 678), u = 55 / length, v = 678 / length
  let lanes = 0, open = 0, pairs = 0, step = 0, offset = 0
  for (let s = 380; s <= 465; s++) {
    const at = d => contact(api, 501883 + s * u - d * v, 708999 + s * v + d * u)
    const low = at(-2), high = at(36)
    if (low.road && high.road && high.h - low.h > 18) lanes++
    for (const [road, from] of [[low, 2], [high, 20]]) {
      let last
      for (let d = from; d <= from + 12; d++) {
        const p = at(d)
        if (!p.walk || p.h === undefined || road.h === undefined) { last = undefined; continue }
        if (s >= 435) open++
        if (last !== undefined) {
          pairs++
          step = Math.max(step, Math.abs(p.h - last) * 100)
        }
        offset = Math.max(offset, Math.abs(p.h - road.h - 1) * 100)
        last = p.h
      }
    }
  }
  check(lanes === 86 && pairs >= 1600 && open === 31 * 26 && step <= 25 && offset <= 50,
    `two walks on a split-level street (${lanes}/86 sections, ${pairs} steps, ${open}/806 clear, worst step ${mm(step)}, level error ${mm(offset)})`)

  // The retaining course must reach the low end of a diagonal taper.
  // A profile switch without it looked like a step within one slab.
  area(522327, 720330, 540)
  const taperLength = Math.hypot(71, 32)
  let caps = 0, samples = 0, change = 0
  for (let s = 28; s <= 76; s++) {
    let cap = false, last
    for (let d = 0; d <= 24; d++) {
      const x = 522391 - (71 * s + 32 * d) / taperLength, z = 720313 + (32 * s - 71 * d) / taperLength
      if ((api.top_at(Math.floor(x), Math.floor(z)) & 0xff1f) === 0x807) cap = true
      const p = contact(api, x, z)
      if (p.walk && p.h !== undefined && last !== undefined) {
        samples++
        change = Math.max(change, Math.abs(p.h - last) * 100)
      }
      last = p.walk ? p.h : undefined
    }
    if (cap) caps++
  }
  check(caps === 49 && samples >= 600 && change <= 25,
    `retaining edge through the taper (${caps}/49 sections, ${samples} paving steps, worst ${mm(change)})`)
}

if (parts.includes('shots')) {
  const { motion } = await import('../sf/sidewalk-motion.ts')
  const { distributions: move, total, shaded, routes, joins, lids, rear, fade } = await motion(dist)
  const mm = Math.max(move.windowMm.max, move.originMm.max, move.mitreMm.max, move.padMm.max)
  const change = Math.max(move.windowColour.max, move.originColour.max, move.roughness.max, move.normal.max)
  check(routes.length >= 36 && total >= 100000 && shaded >= 0.95 * total && mm <= 0.5,
    `paving and crossing coordinates stay within 0.5 mm through moving windows and origin shifts (${total} hits, worst ${mm} mm)`)
  check(change <= 1 / 255, `stable colour, roughness and normals at 1.5 and 13 m/s (largest channel change ${change})`)
  const bends = Object.values(joins).filter(q => q.tested).length
  check(bends >= 12 && move.joinMm?.n >= 60 && move.joinMm.max <= 2,
    `inside bends meet within 2 mm (${move.joinMm?.n ?? 0} joins at ${bends} sites, largest step ${move.joinMm?.max ?? 'missing'} mm)`)
  check(lids.grates >= 10 && lids.panels >= 10 && !lids.blocked && !lids.clipped && !lids.stray,
    `complete service fittings on solid slabs clear of poles and aprons (${JSON.stringify(lids)})`)
  check(rear.length === 6 && Math.min(...rear) > 0.04,
    `the last row of a 4.6–12.2 m walk keeps its joints (least linear contrast ${Math.min(...rear).toFixed(3)})`)
  check(fade <= 1 / 255, `a distant joint fades without a roughness or normal jump (largest channel change ${fade})`)
  console.log('shots: the streets as drawn, measured in the pictures')
  const shots = arg('shots', join(homedir(), '.village', 'engine', 'sf', 'street-check'))
  rmSync(shots, { recursive: true, force: true })
  const places = arg('places', 'Powell,California,Filbert,School crossing,realm-Nob Hill,realm-Telegraph Hill,realm-Russian Hill,realm-Chinatown,realm-Embarcadero,Castro,Haight-Ashbury,Mission,Telegraph Hill')
  const shot = run(['sf/street-shots.ts', '--out', shots, '--no-build', '--dist', dist, '--places', places], { stdio: 'inherit' })
  check(shot.status === 0, 'every view drawn')
  if (shot.status === 0) {
    const py = join(homedir(), '.village', 'engine', 'bay', 'venv', 'bin', 'python')
    const judged = spawnSync(py, ['-I', join(here, 'sf/street_checks.py'), shots, '--marks', join(dist, 'bay/marks.bin'), '--json', join(shots, 'checks.json')], { encoding: 'utf8' })
    if (judged.error?.code === 'ENOENT') {
      console.log(`  skip sf/street_checks.py (${py} is not installed on this machine)`)
    } else {
      console.log((judged.stdout ?? '').split('\n').filter((l) => !/^(ERROR:root|Traceback|  File|    |ValueError)/.test(l)).join('\n'))
      check(judged.status === 0, `sf/street_checks.py over ${shots}${judged.error ? ` (${judged.error.message})` : ''}`)
    }
  }
}

if (failures.length) { console.log(`\n${failures.length} failed:\n  ${failures.join('\n  ')}`); process.exit(1) }
console.log('\nall street checks pass')
