import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { test } from 'node:test'
import { DEFAULT_ACTIONS } from '../../../engine/page/actions.ts'

// Input keeps one always-handler per key. A second claim once stopped Enter opening the Make bar.
test('SF race keys do not replace another always-handler', () => {
  const sf = new URL('../places/sf/', import.meta.url)
  const boot = new URL('main/racing-boot.ts', sf)
  const source = readFileSync(boot, 'utf8')
  const match = source.match(/const RACE_ACTIONS = (\[[^\]]*\])/)
  assert.ok(match, 'race actions must be declared')
  const defaults = new Map(DEFAULT_ACTIONS.map(a => [a.id, a.defaultCode]))
  const keys = new Set(['F6'])
  for (const id of JSON.parse(match[1].replaceAll("'", '"'))) {
    assert.ok(defaults.has(id), `unknown race action ${id}`)
    keys.add(defaults.get(id))
  }
  assert.match(source, /\.always\('F6', raceKey\)/)
  assert.ok(keys.has('KeyR') && keys.has('KeyF'))
  const conflicts = []
  function scan(dir) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const url = new URL(entry.name + (entry.isDirectory() ? '/' : ''), dir)
      if (entry.isDirectory()) scan(url)
      else if (entry.name.endsWith('.ts')) {
        for (const [, code] of readFileSync(url, 'utf8').matchAll(/\.always\(['"]([A-Za-z0-9]+)['"]/g)) {
          if (url.href === boot.href && code === 'F6') continue
          if (keys.has(code)) conflicts.push(`${code} in ${url.pathname}`)
        }
      }
    }
  }
  scan(new URL('../../../engine/page/', import.meta.url))
  scan(sf)
  assert.deepEqual(conflicts, [])
})

// Exercise the SF bridge itself. A single local square makes ground readiness asynchronous without a tile server.
test('F6 prevents late SF grid placement and mounting after a restart', { timeout: 5000 }, async (t) => {
  const location = globalThis.location
  t.after(() => { if (location) globalThis.location = location; else delete globalThis.location })
  globalThis.location = new URL('http://localhost/?bay=551.7_4183.5')
  const { initRacingBoot } = await import('../places/sf/main/racing-boot.ts')
  const { parseCourses } = await import('../../../engine/page/racing/courses.ts')
  const { buildRaceConfig, menuCourses } = await import('../../../engine/page/racing/race-menu.ts')
  const raw = JSON.parse(readFileSync(new URL('../../../engine/sf/races/sf-courses.json', import.meta.url)))
  const config = buildRaceConfig({ course: 'bay-to-broadway' }, menuCourses(parseCourses(raw)))
  const ground = Promise.withResolvers(), spawning = Promise.withResolvers(), late = Promise.withResolvers()
  const car = () => ({ alive: true, motor: { front: 0 } })
  const old = car(), current = car(), inner = {}, pose = { x: 0, y: 0, z: 0 }
  const moves = [], removed = []
  let spawns = 0
  const alive = {
    riding: car(), race: { hold: false, boost: null, keep: false },
    get driving() { return this.riding }, // Every mount in this test takes the driver's seat.
    async spawn() { if (++spawns > 1) return current; spawning.resolve(); return late.promise },
    place(c, [x, , z]) { moves.push(c); pose.x = x / 10; pose.z = z / 10 },
    kick(c) { moves.push(c) }, mount(c) { moves.push(c); this.riding = c },
    vanish(c) { removed.push(c) }, repair() {},
  }
  const { racing: r } = await initRacingBoot({
    features: { start() {}, registerAndStart(feature, init) {
      if (feature.id === 'racing') feature.init({ ...init, courses: async () => raw, storage: null,
        breakers: undefined, beacons: undefined, streamCourse: undefined })
      return feature
    } },
    controls: { always() {} }, over: { panel() {} }, alive, pose, me: { walk() {} },
    getStreetLife: () => null, getHour: () => 12, setHour() {}, marine: {}, march: {},
    mover: { postMessage() {} }, getShadow: () => null, getInner() { ground.resolve(); return inner },
    core: { ground_at: () => 10 }, world: { stats: { stale: 0 } },
  })
  t.after(() => r.destroy())
  const riding = r.start(config)
  await ground.promise
  r.key({ code: 'F6' })
  assert.equal(await riding, false)
  const earlyMoves = moves.length
  alive.riding = null
  const onFoot = r.start(config)
  await spawning.promise
  r.key({ code: 'F6' })
  assert.equal(await r.start(config), true)
  const before = moves.length
  late.resolve(old)
  assert.equal(await onFoot, false)
  const after = moves.length
  r.key({ code: 'KeyR' })
  r.key({ code: 'KeyR' })
  // Both ground callbacks have returned by the next turn, before the final grid placement.
  await new Promise(resolve => setImmediate(resolve))
  const regridMoves = moves.length - after
  r.end()
  assert.deepEqual({ earlyMoves, staleMoves: after - before, regridMoves }, { earlyMoves: 0, staleMoves: 0, regridMoves: 2 },
    'only the latest restart may place and stop the car')
  assert.equal(alive.riding, current)
  assert.equal(removed.length, 1)
  assert.equal(removed[0], old)
})
