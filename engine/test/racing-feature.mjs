// The race as a feature (page/features/racing.ts, #704), in Node with stand-ins for the page: the one start path (the
// menu's config, to the course by id, to the grid, to createRace), F6 and R and the finish card's keys, the countdown's
// hold, the race clock on world time, metres and cells at the edge, a straight drive through Bay to Broadway to its
// finish, and that every way out puts the car, the sky and the keys back. No GPU, no DOM, no real street: rivals and
// police need the street's junction graph and are not started here (test/racing-rivals.mjs runs them on the real street,
// test/racing-ai.mjs their driving).
//
//   node test/racing-feature.mjs
import { readFileSync } from 'node:fs'
import { racingFeature, CELLS_PER_M, RACE_HIDES } from '../page/features/racing.ts'
import { emptyFrame } from '../page/feature-registry.ts'
import { courseById, lapGates, parseCourses } from '../page/racing/courses.ts'
import { gridSlots } from '../page/racing/race-core.ts'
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
  drive: { hold: false, boost: null },
  menuOpened: 0,
  edits: [],
}
const init = {
  courses: async () => raw,
  mount: {},
  ground: () => 0,
  car: () => page.car,
  grid: async (xM, zM, heading) => {
    page.grids.push([xM, zM, heading])
    if (!page.gridOk) return false
    page.car = { x: xM * CELLS_PER_M, y: 50, z: zM * CELLS_PER_M, yaw: heading, kmh: 0, rpm: 0, drifting: false }
    return true
  },
  drive: page.drive,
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
    hud: () => ({ update() {}, finish() {}, handleKey: () => false, destroy() {}, root: null, view: null }),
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
  for (const to of path.slice(1)) {
    const d = Math.hypot(to[0] - last[0], to[1] - last[1]), n = Math.ceil(d / 20)
    for (let k = 1; k <= n; k++) {
      const x = last[0] + ((to[0] - last[0]) * k) / n, z = last[1] + ((to[1] - last[1]) * k) / n
      const gate = lapGates(bay).find((gg) => gg.at === to)
      page.car = { x: x * CELLS_PER_M, y: (gate?.floorM ?? 20) * CELLS_PER_M, z: z * CELLS_PER_M, yaw: Math.atan2(to[0] - last[0], -(to[1] - last[1])), kmh: 72, rpm: 0.5, drifting: false }
      tick(1)
    }
    last = to
  }
  tick(1 / 60)
  check(taken === lapGates(bay).length && racingFeature.state === 'finished', `every gate taken (${taken}, the finish last): the race is finished`)
  check(chromeHidden(), 'finished, under the finish card: the free-roam chrome is still hidden')
  check(racingFeature.key({ code: 'KeyR' }) && racingFeature.state === 'countdown', 'R from the finish races again')
}

console.log('every way out')
{
  const put = page.edits.filter((e) => e.data[6] !== 0), boxes = put.reduce((n, e) => n + e.data.length / 7, 0)
  const cuts = page.edits.filter((e) => e.data[6] === 0).length, before = page.edits.length
  racingFeature.end()
  const out = page.edits.slice(before)
  check(put.length >= 1 && boxes > 1000 && out.length === put.length && out.every((e, i) => e.data.length === put[i].data.length && e.data.every((v, k) => (k % 7 === 6 ? v === 0 : v === put[i].data[k]))), `the pursuit breakers along Bay to Broadway were stamped into the world (${put.length} breakers, ${boxes} boxes) and end takes exactly those cells back out`)
  check(cuts >= 1, `the drive clipped a breaker's pillar on the way, and its cut went out of the world (${cuts} cut)`)
  check(racingFeature.state === 'idle' && racingFeature.race === null && page.drive.hold === false && page.drive.boost === null && page.restores === page.looks, 'end: idle, the car its own again, the sky as it was')
  check(!chromeHidden(), 'and the free-roam chrome is back')
  check(!racingFeature.key({ code: 'KeyR' }), 'and R is rain and the radio\'s again')
  await racingFeature.start(buildRaceConfig({}, courses))
  check(racingFeature.key({ code: 'F6' }) && racingFeature.state === 'idle' && page.restores === page.looks, 'F6 during a race ends it')
  // A start overtaken by an end while the car is on its way does not come back to life.
  let release
  const slow = { ...init, grid: (...a) => new Promise((r) => { release = () => { page.grids.push(a); r(true) } }) }
  racingFeature.destroy(); racingFeature.init(slow, { frame, perf: null })
  const pending = racingFeature.start(buildRaceConfig({}, courses))
  await new Promise((r) => setTimeout(r, 5))
  check(racingFeature.state === 'starting' && chromeHidden(), 'while the car is on its way to the grid the race has begun, and the free-roam chrome is already hidden')
  racingFeature.end()
  check(!chromeHidden(), 'ended on the way: the chrome is back')
  release()
  check(!(await pending) && racingFeature.state === 'idle' && racingFeature.race === null, 'a start ended while the car was on its way stays ended')
  racingFeature.destroy()
}

console.log('the keys the race claims on the page')
{
  // `input.always` keeps one act a key (a Map): a second claim replaces the first. The race once claimed Enter, and
  // Enter stopped opening the Make bar in San Francisco (hud.ts). Its keys must be no other part's.
  const { readdirSync } = await import('node:fs')
  const pageDir = new URL('../page/', import.meta.url)
  const main = readFileSync(new URL('main.ts', pageDir), 'utf8')
  const raceKeys = JSON.parse((main.match(/for \(const code of (\[[^\]]*\])\) controls\.always\(code, raceKey\)/)?.[1] ?? 'null').replace(/'/g, '"'))
  const claims = []
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const at = new URL(e.name + (e.isDirectory() ? '/' : ''), dir)
      if (e.isDirectory()) walk(at)
      else if (e.name.endsWith('.ts')) for (const m of readFileSync(at, 'utf8').matchAll(/\.always\('([A-Za-z0-9]+)'/g)) claims.push([m[1], at.pathname.split('/page/')[1]])
    }
  }
  walk(pageDir)
  const taken = (raceKeys ?? []).flatMap((k) => claims.filter(([c]) => c === k).map(([c, f]) => `${c} in ${f}`))
  check(Array.isArray(raceKeys) && raceKeys.includes('F6') && raceKeys.includes('KeyR'), `the race's keys are found in main.ts (${raceKeys?.join(', ')})`)
  check(!taken.length, `no key the race claims is another part's always-key${taken.length ? ` (${taken.join('; ')})` : ''}`)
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
