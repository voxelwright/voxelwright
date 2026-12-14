// The race as a feature (page/features/racing.ts, #704), in Node with stand-ins for the page: the one start path (the
// menu's config, to the course by id, to the grid, to createRace), F6 and R and the finish card's keys, the countdown's
// hold, the race clock on world time, metres and cells at the edge, a straight drive through Bay to Broadway to its
// finish, a wreck and R mid-race putting the car back on the course (#704: a wreck once left the player on foot with
// the race running), and that every way out puts the car, the sky and the keys back. No GPU, no DOM, no real street: rivals and
// police need the street's junction graph and are not started here (test/racing-rivals.mjs runs them on the real street,
// test/racing-ai.mjs their driving).
//
//   node test/racing-feature.mjs
import { readFileSync } from 'node:fs'
import { racingFeature, resetLine, resetPlace, CELLS_PER_M, RACE_HIDES, RESET_WEAR, WRECK_S } from '../page/features/racing.ts'
import { J_ONEWAY } from '../page/junction-graph.ts'
import { LANE_WIDTH_CELLS } from '../page/traffic-ai.ts'
import { emptyFrame } from '../page/feature-registry.ts'
import { courseById, lapGates, parseCourses } from '../page/racing/courses.ts'
import { gridSlots } from '../page/racing/race-core.ts'
import { HUD_PREFS_EVENT } from '../page/hud-shell.ts'
import { save } from '../page/save.ts'
import { buildRaceConfig, menuCourses } from '../page/racing/race-menu.ts'

const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }
const near = (a, b, eps = 1e-6) => Math.abs(a - b) <= eps

const raw = JSON.parse(readFileSync(new URL('../sf/races/sf-courses.json', import.meta.url), 'utf8'))
const doc = parseCourses(raw)
const courses = menuCourses(doc)
const bay = courseById(doc, 'bay-to-broadway')

// The page, as the feature sees it.
const page = {
  car: null, grids: [], notices: [], looks: 0, restores: 0, modal: [], shared: false, gridOk: true, throttle: false,
  drive: { hold: false, boost: null, keep: false },
  menuOpened: 0, wrecked: false, resets: [], mends: 0,
  edits: [],
}
const init = {
  courses: async () => raw,
  mount: {},
  ground: () => 0,
  // A bore under every street: a reset takes its floor only on the junction graph's tunnel edges, never here.
  bore: () => -30,
  car: () => page.car,
  grid: async (xM, zM, heading) => {
    page.grids.push([xM, zM, heading])
    if (!page.gridOk) return false
    page.car = { x: xM * CELLS_PER_M, y: 50, z: zM * CELLS_PER_M, yaw: heading, kmh: 0, rpm: 0, drifting: false }
    return true
  },
  drive: page.drive,
  wrecked: () => page.wrecked,
  reset: async (xM, zM, heading, yM, wear) => {
    page.resets.push({ xM, zM, heading, yM, wear })
    page.car = { x: xM * CELLS_PER_M, y: 50, z: zM * CELLS_PER_M, yaw: heading, kmh: 0, rpm: 0, drifting: false }
    page.wrecked = false
    return true
  },
  mend: () => { page.mends++; page.wrecked = false },
  throttle: () => page.throttle,
  nitroKey: () => false,
  look: () => { page.looks++; return () => { page.restores++ } },
  modal: (open) => page.modal.push(open),
  shared: () => page.shared,
  street: () => null,
  breakers: async () => JSON.parse(readFileSync(new URL('../sf/races/breakers.json', import.meta.url), 'utf8')),
  edit: (data, box) => page.edits.push({ data, box }),
  mixer: () => null,
  notice: (text) => page.notices.push(text),
  storage: null,
  ui: {
    menu: (opts) => {
      let open = false
      return {
        get isOpen() { return open }, open() { open = true; page.menuOpened++; opts.onOpenChange?.(true) }, close() { open = false; opts.onOpenChange?.(false) },
        handleKey() { return false }, destroy() {}, start() { opts.onStart(buildRaceConfig({}, opts.courses)) },
      }
    },
    hud: () => ({ update(st) { page.arrow = st.checkpoint; page.speedo = [st.unit, st.showSpeedo] }, finish() {}, handleKey: () => false, destroy() {}, root: null, view: null }),
  },
}
// The page's root and head, as the feature hides the free-roam chrome through them (#704: the "Car ▸ Controls" card
// showed through the Position plate). Only the class on <html> and the one style it adds are kept.
const html = new Set(), styles = []
globalThis.document = {
  documentElement: { classList: { toggle: (c, on) => { if (on) html.add(c); else html.delete(c); return on }, contains: (c) => html.has(c) } },
  getElementById: (id) => styles.find((st) => st.id === id) ?? null,
  createElement: () => ({ id: '', textContent: '' }),
  head: { append: (st) => styles.push(st) },
}
const chromeHidden = () => html.has('racing')
// The window, as far as the feature listens to it.
const events = new EventTarget()
globalThis.addEventListener = events.addEventListener.bind(events)
globalThis.removeEventListener = events.removeEventListener.bind(events)

const frame = emptyFrame()
const tick = (seconds, rate = 1) => { frame.dt = seconds; frame.worldRate = rate; racingFeature.onTick(seconds, frame) }

racingFeature.init(init, { frame, perf: null })

console.log('the one start path')
{
  check(racingFeature.state === 'idle' && racingFeature.race === null, 'idle before anything')
  check(!racingFeature.key({ code: 'KeyR' }), 'R with no race is not taken (rain and the radio keep it)')
  check(racingFeature.key({ code: 'F6' }), 'F6 is taken')
  await new Promise((r) => setTimeout(r, 10))
  check(page.menuOpened === 1 && racingFeature.menu?.isOpen && page.modal.at(-1) === true, 'F6 opens the menu (its courses read first), and the page is told to hold the car\'s keys')
  check(racingFeature.key({ code: 'F6' }) && !racingFeature.menu.isOpen && page.modal.at(-1) === false, 'F6 again closes it')

  const bad = { ...buildRaceConfig({}, courses), course: { id: 'nowhere', name: 'Nowhere', laps: 1 } }
  check(!(await racingFeature.start(bad)) && racingFeature.state === 'idle' && page.notices.at(-1).includes('Nowhere'), 'a course id the courses file does not have starts nothing, and says so')
  page.shared = true
  check(!(await racingFeature.start(buildRaceConfig({}, courses))) && racingFeature.state === 'idle', 'nothing starts in a shared world')
  page.shared = false
  page.gridOk = false
  check(!(await racingFeature.start(buildRaceConfig({}, courses))) && racingFeature.state === 'idle' && page.restores === page.looks, 'a car that cannot be put on the grid ends the start, and the sky is put back')
  check(!chromeHidden(), 'and the free-roam chrome is back')
  page.gridOk = true

  const ok = await racingFeature.start(buildRaceConfig({ course: 'bay-to-broadway' }, courses))
  const slot = gridSlots(bay, 5)[0], g = page.grids.at(-1)
  check(ok && racingFeature.state === 'countdown' && racingFeature.race?.course.id === 'bay-to-broadway', 'the menu\'s course id finds Bay to Broadway and the race is in its countdown')
  check(near(g[0], slot[0]) && near(g[1], slot[1]) && near(g[2], (bay.start.headingDeg * Math.PI) / 180), `the car goes on the first grid slot facing the start's heading (${g[0].toFixed(1)}, ${g[1].toFixed(1)})`)
  check(racingFeature.race.standings().length === 1, 'with no street router the race is the player alone')
  const rule = styles.find((st) => st.id === 'race-chrome-style')?.textContent ?? ''
  check(RACE_HIDES.includes('#card') && rule.includes('html.racing #card') && /display:\s*none\s*!important/.test(rule), 'the controls card ("Car ▸ Controls", top left, under Position) is among what a race hides')
  check(chromeHidden(), 'the countdown: the free-roam chrome is hidden')
}

console.log('speed units and the speedometer, changed during a race (#1331)')
{
  const kept = new Map(), read = save.prefs.getItem
  save.prefs.getItem = (k) => kept.get(k) ?? null
  const change = () => events.dispatchEvent(new Event(HUD_PREFS_EVENT))
  kept.set('vw.speedUnit', 'kmh'); kept.set('vw.showSpeedo', 'false'); change()
  check(page.speedo?.[0] === 'kmh' && page.speedo?.[1] === false, `KM/H and no speedometer reach the race HUD at once, with no frame between (${page.speedo})`)
  kept.clear(); change()
  check(page.speedo?.[0] === 'mph' && page.speedo?.[1] === true, `and back (${page.speedo})`)
  save.prefs.getItem = read
}

console.log('countdown, clock and keys')
{
  tick(1 / 60)
  check(page.drive.hold === true && page.drive.boost === false, 'during the countdown the car is held and its boost is the race\'s (off)')
  const before = racingFeature.race.clockMs
  tick(1, 0.5)
  check(near(racingFeature.race.clockMs - before, 500, 1), `a second at half the world's pace is half a second of race (${(racingFeature.race.clockMs - before).toFixed(1)} ms)`)
  const grids = page.grids.length
  check(racingFeature.key({ code: 'KeyR' }) && racingFeature.state === 'countdown', 'R restarts it while it runs')
  await new Promise((r) => setTimeout(r, 5))
  check(page.grids.length === grids + 1, 'and the car goes back on the grid')
  for (let i = 0; i < 4 * 60; i++) tick(1 / 60)
  check(racingFeature.state === 'racing' && page.drive.hold === false && page.drive.boost === false, 'GO: racing, the car let go, the boost the race\'s (no nitrous burning)')
  check(racingFeature.timeScale === 1, 'no Zone, the world at full pace')
  check(chromeHidden(), 'racing: the free-roam chrome is still hidden')
}

console.log('a drive to the finish (metres and cells at the edge)')
{
  // Drive straight from gate to gate in 20 m reports (well under race-core's 150 m teleport bound), on world time.
  const path = [bay.start.at, ...lapGates(bay).map((x) => x.at)]
  let taken = 0
  racingFeature.race.on('checkpoint', () => taken++)
  let last = path[0]
  const ticks = (s) => { for (let i = 0; i < Math.round(s * 60); i++) tick(1 / 60) }
  /** How far [x, z] metres is from the straight leg a to b, and how far along it (0..1). */
  const onLeg = (x, z, a, b) => {
    const dx = b[0] - a[0], dz = b[1] - a[1], l2 = dx * dx + dz * dz, u = ((x - a[0]) * dx + (z - a[1]) * dz) / l2
    return { off: Math.hypot(a[0] + dx * u - x, a[1] + dz * u - z), u }
  }
  for (const to of path.slice(1)) {
    const d = Math.hypot(to[0] - last[0], to[1] - last[1]), n = Math.ceil(d / 20)
    for (let k = 1; k <= n; k++) {
      // Halfway down the second leg: a wreck, then R, then the car gone altogether (#704).
      if (to === path[2] && k === Math.floor(n / 2)) {
        check(page.drive.keep === true, 'racing: the core is asked to keep the car (a blow that would break it marks it wrecked instead)')
        const a = last, clockAt = racingFeature.race.clockMs, takenAt = taken
        racingFeature.onOverlay()
        const arrowBefore = page.arrow
        page.wrecked = true
        tick(1 / 60); racingFeature.onOverlay()
        check(arrowBefore !== null && page.arrow === null && page.notices.at(-1) === 'Wrecked!', '"Wrecked!" is said, and the arrow plate is put away for it so nothing covers it')
        check(racingFeature.wrecked && page.drive.hold === true && page.drive.boost === false && page.resets.length === 0, 'a wreck while racing holds the car (no throttle, no nitrous) and is not put back at once')
        ticks(WRECK_S - 0.2)
        check(page.resets.length === 0, `it burns for about ${WRECK_S} s first`)
        ticks(3 - WRECK_S + 0.2)
        await new Promise((r) => setTimeout(r, 0)); tick(1 / 60)
        const r = page.resets[0], leg = r && onLeg(r.xM, r.zM, a, to)
        const facing = r && Math.cos(r.heading - Math.atan2(to[0] - a[0], -(to[1] - a[1])))
        check(page.resets.length === 1 && page.car && leg.off < 1 && leg.u > 0 && leg.u < 1, `within 3 s the car is back on the course, on the line between the last gate and the next (${leg?.off.toFixed(2)} m off it, ${(leg?.u * 100).toFixed(0)}% along)`)
        check(facing > 0.99 && near(r.wear, RESET_WEAR) && r.yM === null, `facing the next gate (cos ${facing?.toFixed(3)}), partly repaired (wear ${r?.wear})`)
        racingFeature.onOverlay()
        check(page.arrow !== null, 'the arrow plate is back once "Wrecked!" has been said')
        check(!racingFeature.wrecked && racingFeature.state === 'racing' && page.drive.hold === false && racingFeature.race.clockMs > clockAt && taken === takenAt, 'and the race runs on: no restart, its clock kept, no gate taken or lost')
        check(racingFeature.wrecks === 1 && racingFeature.resets === 1, 'one wreck, one reset counted')
        // R while racing is the manual reset, not a restart; a held key's repeats are not presses.
        page.car = { ...page.car, x: page.car.x + 40, z: page.car.z + 30, yaw: page.car.yaw + 2 }
        check(racingFeature.key({ code: 'KeyR' }) && racingFeature.state === 'racing', 'R while racing is taken and the race is not restarted')
        await new Promise((r2) => setTimeout(r2, 0))
        // (No junction graph here, so no racing line: R puts the car back where it is, facing its next gate.)
        const r2 = page.resets[1], toGate = Math.atan2(to[0] - r2?.xM, -(to[1] - r2?.zM))
        check(page.resets.length === 2 && Math.cos(r2.heading - toGate) > 0.999 && Math.hypot(r2.xM - (page.car.x / CELLS_PER_M), r2.zM - (page.car.z / CELLS_PER_M)) < 1e-6 && r2.yM === null, 'R with no racing line puts the car back where it is, facing its next gate, on the street (not the bore under it)')
        check(racingFeature.key({ code: 'KeyR', repeat: true }) && page.resets.length === 2, 'a held R does not reset again')
        // On foot after all (a car taken away): a car is given back on the course.
        page.car = null
        ticks(3)
        await new Promise((r2) => setTimeout(r2, 0)); tick(1 / 60)
        check(page.car !== null && page.resets.length === 3 && racingFeature.state === 'racing', 'a racer left on foot is put in a car on the course within 3 s')
      }
      const x = last[0] + ((to[0] - last[0]) * k) / n, z = last[1] + ((to[1] - last[1]) * k) / n
      const gate = lapGates(bay).find((gg) => gg.at === to)
      page.car = { x: x * CELLS_PER_M, y: (gate?.floorM ?? 20) * CELLS_PER_M, z: z * CELLS_PER_M, yaw: Math.atan2(to[0] - last[0], -(to[1] - last[1])), kmh: 72, rpm: 0.5, drifting: false }
      tick(1)
    }
    last = to
  }
  tick(1 / 60)
  check(taken === lapGates(bay).length && racingFeature.state === 'finished', `every gate taken (${taken}, the finish last): the race is finished, after a wreck and two resets`)
  check(page.mends >= 1, 'the finish mends the car: it does not burn on the finish card')
  page.wrecked = true; tick(1 / 60)
  check(page.wrecked === false && page.resets.length === 3, 'a car wrecked on the finish card is mended where it is, not reset')
  check(chromeHidden(), 'finished, under the finish card: the free-roam chrome is still hidden')
  check(racingFeature.key({ code: 'KeyR' }) && racingFeature.state === 'countdown', 'R from the finish races again')
}

console.log('a reset on a two-way road')
{
  const legOf = (x, z, a, b) => { const dx = b[0] - a[0], dz = b[1] - a[1], l2 = dx * dx + dz * dz; return { u: ((x - a[0]) * dx + (z - a[1]) * dz) / l2 } }
  // The junction graph's line is a two-way road's middle: with no street lane to stand in, the car goes to the middle
  // lane of the race's half, to the right of the way it faces; a one-way road keeps it on the line (#704: a reset put
  // the car on the double yellow).
  const line = resetLine(null, bay), router = (flags) => ({ nearest: () => 0, graph: { edgeFlags: [flags], edgeLanes: [4] } })
  const a = bay.start.at, x = line[0] + 5, z = line[1] + 5
  const two = resetPlace(line, 0, x, z, null, () => 0, router(0)), one = resetPlace(line, 0, x, z, null, () => 0, router(J_ONEWAY)), none = resetPlace(line, 0, x, z, null, () => 0, null)
  const right = [Math.cos(none.heading), Math.sin(none.heading)]
  const across = (p) => (p.x - none.x) * right[0] + (p.z - none.z) * right[1]
  check(near(across(two), LANE_WIDTH_CELLS * 1.5, 1e-6) && near(across(one), 0, 1e-6) && a, `two lanes each way: the outer lane of the race's half (${across(two).toFixed(1)} cells right of the middle); one-way: on the line (${across(one).toFixed(1)})`)
  // A car past its next gate's place on the line (it missed the gate) is put back short of the gate, not past it; one
  // past the gate it took is put back after that gate, not before it.
  const g0 = lapGates(bay)[0], g1 = lapGates(bay)[1], at = (p) => ({ alongG0: Math.hypot(p.x - line[2], p.z - line[3]) })
  const past = resetPlace(line, 0, g1.at[0] * CELLS_PER_M, g1.at[1] * CELLS_PER_M, null, (k) => lapGates(bay)[k].radiusM * CELLS_PER_M, null)
  const toG0 = Math.hypot(past.x - g0.at[0] * CELLS_PER_M, past.z - g0.at[1] * CELLS_PER_M) / CELLS_PER_M
  check(toG0 >= g0.radiusM && legOf(past.x / CELLS_PER_M, past.z / CELLS_PER_M, bay.start.at, g0.at).u < 1, `a car past its next gate is put back short of it, outside its ${g0.radiusM} m radius (${toG0.toFixed(1)} m from it)`)
  // A tunnel is one long segment of the graph: a gate inside it is placed along that segment, not at its portal's end,
  // and a wreck in the bore short of the gate is put back where it is (#704: one was put back 196 m, at the portal).
  {
    const g = { at: [100, 0], radiusM: 12 }, c = { ...bay, laps: 1, start: { ...bay.start, at: [0, 0] }, checkpoints: [{ ...bay.checkpoints[0], at: [10, 0], radiusM: 10 }, { ...bay.checkpoints[0], ...g }], finish: { ...bay.finish, at: [300, 0], radiusM: 10 } }
    const bore = Float64Array.of(0, 0, 100, 0, 2000, 0, 3000, 0) // start, east portal (10 m), a 190 m bore to 200 m, then on
    const tunnelLine = resetLine(null, c, bore)
    const inBore = resetPlace(tunnelLine, 1, 700, 3, null, (k) => [10, 12, 10][k] * CELLS_PER_M, null)
    check(inBore && near(inBore.x, 700, 1e-6) && near(inBore.z, 0, 1e-6), `a wreck in the bore short of its gate is put back where it is, not at the portal (${inBore?.x} cells along, portal at 100)`)
  }
  const back = resetPlace(line, 1, bay.start.at[0] * CELLS_PER_M, bay.start.at[1] * CELLS_PER_M, null, (k) => lapGates(bay)[k].radiusM * CELLS_PER_M, null)
  check(legOf(back.x / CELLS_PER_M, back.z / CELLS_PER_M, g0.at, g1.at).u >= -1e-9 && at(back), 'a car behind the gate it took is put back at or after that gate')
}

console.log('every way out')
{
  const put = page.edits.filter((e) => e.data[6] !== 0), boxes = put.reduce((n, e) => n + e.data.length / 7, 0)
  const cuts = page.edits.filter((e) => e.data[6] === 0).length, before = page.edits.length
  racingFeature.end()
  const out = page.edits.slice(before)
  check(put.length >= 1 && boxes > 1000 && out.length === put.length && out.every((e, i) => e.data.length === put[i].data.length && e.data.every((v, k) => (k % 7 === 6 ? v === 0 : v === put[i].data[k]))), `the pursuit breakers along Bay to Broadway were stamped into the world (${put.length} breakers, ${boxes} boxes) and end takes exactly those cells back out`)
  check(cuts >= 1, `the drive clipped a breaker's pillar on the way, and its cut went out of the world (${cuts} cut)`)
  check(racingFeature.state === 'idle' && racingFeature.race === null && page.drive.hold === false && page.drive.boost === null && page.drive.keep === false && page.restores === page.looks, 'end: idle, the car its own again (it breaks as any other), the sky as it was')
  check(!chromeHidden(), 'and the free-roam chrome is back')
  check(!racingFeature.key({ code: 'KeyR' }), 'and R is rain and the radio\'s again')
  await racingFeature.start(buildRaceConfig({}, courses))
  check(racingFeature.key({ code: 'F6' }) && racingFeature.state === 'idle' && page.restores === page.looks, 'F6 during a race ends it')
  // A start overtaken by an end while the car is on its way does not come back to life.
  const asked = Promise.withResolvers(), release = Promise.withResolvers()
  const slow = { ...init, grid() { asked.resolve(); return release.promise } }
  racingFeature.destroy(); racingFeature.init(slow, { frame, perf: null })
  const pending = racingFeature.start(buildRaceConfig({}, courses))
  await asked.promise
  check(racingFeature.state === 'starting' && chromeHidden(), 'while the car is on its way to the grid the race has begun, and the free-roam chrome is already hidden')
  racingFeature.end()
  check(!chromeHidden(), 'ended on the way: the chrome is back')
  release.resolve(true)
  check(!(await pending) && racingFeature.state === 'idle' && racingFeature.race === null, 'a start ended while the car was on its way stays ended')
  racingFeature.destroy()
}

console.log('cancelling setup before its last reply (#1649)')
const quick = buildRaceConfig({ course: 'bay-to-broadway' }, courses)
for (const restart of [false, true]) {
  // A cold page for each case, so no cached manifest can skip the delayed request.
  const { racingFeature: r } = await import(`../page/features/racing.ts?breakers=${restart}`)
  const asked = Promise.withResolvers(), late = Promise.withResolvers()
  let requests = 0, unpins = 0
  const edits = []
  r.init({ ...init,
    breakers() { if (++requests > 1) return init.breakers(); asked.resolve(); return late.promise },
    edit(data) { edits.push(data) },
    async streamCourse(line) { if (!line) unpins++ },
  }, { frame, perf: null })
  const first = r.start(quick)
  await asked.promise
  check(r.key({ code: 'F6' }) && r.state === 'idle' && edits.length === 0, 'F6 cancels while the breaker manifest is in flight')
  if (restart) check(await r.start(quick) && edits.length > 0, 'an immediate restart puts its own breakers on the course')
  const live = r.race, line = r.courseLine, writes = edits.length, moves = page.grids.length, restored = page.restores, released = unpins
  late.resolve(await init.breakers())
  check(!(await first) && edits.length === writes && page.grids.length === moves,
    `the cancelled manifest adds no edits or moves ${restart ? 'after a restart' : 'while idle'} (${edits.length - writes} extra batches)`)
  check(r.race === live && r.courseLine === line && r.state === (restart ? 'countdown' : 'idle') && page.restores === restored && unpins === released,
    'the old start leaves the current race, sky and route alone')
  r.end()
  check(edits.length === 2 * writes && edits.slice(writes).every(data => data[6] === 0), 'only the current run has stamps to remove')
  r.destroy()
}

{
  const { racingFeature: r } = await import('../page/features/racing.ts?courses')
  let requests = 0
  r.init({ ...init, courses: async () => ++requests === 1 ? {} : raw }, { frame, perf: null })
  const invalid = await r.start(quick).catch(() => 'rejected')
  check(invalid === false && r.state === 'idle' && page.notices.at(-1)?.includes('could not be loaded'), 'an invalid course file reports failure and leaves the player free to retry')
  check(await r.start(quick).catch(() => false) && requests === 2, `a retry fetches a fresh course file (${requests} requests)`)
  r.destroy()
}

{
  const { racingFeature: r } = await import('../page/features/racing.ts?overlap')
  const late = Promise.withResolvers(), moves = page.grids.length
  let requests = 0
  r.init({ ...init, courses() { requests++; return late.promise } }, { frame, perf: null })
  const first = r.start(quick)
  const cancelled = r.key({ code: 'F6' })
  const retry = r.start(quick)
  late.resolve(raw)
  const [old, current] = await Promise.all([first, retry])
  check(!old && current && cancelled && page.grids.length === moves + 1 && !r.menu?.isOpen, 'F6 during course loading leaves only the replacement start to move the player')
  check(requests === 1, 'the two starts share one valid course request')
  const live = r.race
  const unknown = { ...quick, course: { ...quick.course, id: 'unknown' } }
  check(!(await r.start(unknown)) && r.race === live && r.state === 'countdown', 'an unknown course cannot displace an active race')
  r.destroy()
}

{
  const asked = Promise.withResolvers(), late = Promise.withResolvers()
  const disposed = []
  const resource = id => ({ destroy() { disposed.push(id) } })
  let requests = 0
  racingFeature.init({ ...init, async beacons() {
    if (++requests > 1) return resource('new')
    asked.resolve()
    return late.promise
  } }, { frame, perf: null })
  const first = racingFeature.start(quick)
  await asked.promise
  racingFeature.end()
  check(await racingFeature.start(quick), 'the replacement countdown has its own beacons')
  late.resolve(resource('old'))
  check(!(await first) && disposed.join() === 'old', 'only the late beacons are discarded')
  const recovered = Promise.withResolvers()
  const rebinding = racingFeature.rebindGpu(() => recovered.promise)
  racingFeature.key({ code: 'KeyR' })
  recovered.resolve(resource('recovered'))
  await rebinding
  check(disposed.join() === 'old,new', 'restarting the same race keeps its recovered beacons')
  racingFeature.destroy()
  check(disposed.join() === 'old,new,recovered', 'teardown releases the current beacons')
}

{
  const asked = Promise.withResolvers(), late = Promise.withResolvers()
  const disposed = []
  const resource = id => ({ destroy() { disposed.push(id) } })
  racingFeature.init({ ...init, beacons() { asked.resolve(); return late.promise } }, { frame, perf: null })
  const starting = racingFeature.start(quick)
  await asked.promise
  await racingFeature.rebindGpu(async () => resource('replacement'))
  late.resolve(resource('lost'))
  check(await starting && disposed.join() === 'lost', 'a GPU replacement during setup discards the obsolete beacons')
  racingFeature.destroy()
  check(disposed.join() === 'lost,replacement', 'the countdown acquired and released the replacement GPU beacons')
}

console.log('course streaming before countdown')
{
  let unpin = 0, release
  const streaming = new Promise(resolve => { release = resolve })
  let arrived
  const started = new Promise(resolve => { arrived = resolve })
  const config = buildRaceConfig({ course: 'bay-to-broadway' }, courses)
  racingFeature.init({ ...init, async streamCourse(line, corners) {
    if (!line) { unpin++; return }
    arrived({ line, corners })
    await streaming
  } }, { frame, perf: null })
  const pending = racingFeature.start(config)
  const { line, corners } = await started
  check(racingFeature.state === 'starting' && line.length >= 4 && corners.length === 2, 'countdown waits for the line and first two checkpoints')
  const before = unpin
  racingFeature.end()
  release()
  check(!(await pending) && unpin === before + 1 && racingFeature.state === 'idle', 'cancelling a load unpins the route and suppresses countdown')
  racingFeature.destroy()
  racingFeature.init({ ...init, async streamCourse(line) { if (line) throw new Error('tile unavailable') } }, { frame, perf: null })
  check(!(await racingFeature.start(config)) && racingFeature.state === 'idle' && !chromeHidden(), 'failed streaming leaves the player in free roam')
  racingFeature.destroy()
}

console.log('the junction graph, asked for by a race')
{
  // A street whose graph does not load (street.ts `macro.load`): the race runs alone and says so once.
  let asked = 0
  // (Its grid: the course's own slots, as a street that holds the roads there gives one.)
  const h = (bay.start.headingDeg * Math.PI) / 180
  const slots = gridSlots(bay, 5).map(([x, z]) => ({ x: x * CELLS_PER_M, z: z * CELLS_PER_M, heading: Math.atan2(-Math.cos(h), Math.sin(h)), road: 'r', lane: 0, s: 0 }))
  const holds = []
  const street = { macro: { router: null, load: async () => { asked++; return 'failed' } }, spawnRacer: () => null, spawnEmergency: () => null, pace: () => false, remove: () => false, where: () => false, warmAt() {}, racerGrid: () => ({ slots, against: false }), holdGrid: (g) => { holds.push(g); return g ? ['r'] : [] }, raceTraffic: () => [] }
  const probing = Promise.withResolvers()
  let active = { ...street, racerGrid() { probing.resolve(); return { slots, against: false } } }
  racingFeature.init({ ...init, street: () => active }, { frame, perf: null })
  const pending = racingFeature.start(quick)
  await probing.promise
  racingFeature.end()
  active = null
  const replacement = await racingFeature.start(quick)
  check(replacement && !(await pending) && racingFeature.grid === null, 'a late grid search cannot replace the new race’s course slots')
  racingFeature.destroy()
  asked = 0
  racingFeature.init({ ...init, street: () => street }, { frame, perf: null })
  check(asked === 0, 'nothing asks for the junction graph before a race starts')
  const before = page.notices.length
  const ok = await racingFeature.start(buildRaceConfig({ course: 'bay-to-broadway' }, courses))
  const said = page.notices.slice(before).filter((n) => n.includes('no rivals or police'))
  check(ok && asked === 1 && racingFeature.race.standings().length === 1 && said.length === 1, `a graph that fails to load: the race starts with the player alone and one notice says why (${asked} asked, ${said.length} said: ${JSON.stringify(said[0] ?? null)})`)
  const g = page.grids.at(-1)
  check(near(g[0] * CELLS_PER_M, slots[0].x, 1e-6) && near(g[1] * CELLS_PER_M, slots[0].z, 1e-6) && near(g[2], h, 1e-9), 'the car goes on the street\'s first grid slot, facing the way the street\'s lane runs')
  check(holds.length === 1 && holds[0]?.slots === slots && holds[0].ahead === 1000, 'the street\'s traffic is held off the grid and the 100 m ahead from the countdown')
  for (let i = 0; i < 5 * 60 && racingFeature.state === 'countdown'; i++) tick(1 / 60)
  check(racingFeature.state === 'racing' && holds.length === 2 && holds[1] === null, 'GO lets it back')
  racingFeature.end()
  racingFeature.destroy()
}

if (failures.length) {
  console.error(`\nracing-feature: ${failures.length} failed`)
  process.exit(1)
}
console.log('\nracing-feature: ok')
