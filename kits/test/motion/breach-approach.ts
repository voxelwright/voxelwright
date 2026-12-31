// Opt-in live SF storefront run (#2964). See breach-approach.md.
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import type { Browser, Page } from 'playwright'
import { inspectDistCore } from '../../../engine/perf/dist-guard.mjs'
import { plain } from '../../../engine/player/serve.ts'
import { demolitionShots, prepareDemolition } from '../../../engine/test/demolition-sites.mjs'
import { CHROME, launchChrome, turn } from '../../../engine/test/kit.mjs'
import { bootFailure } from '../../../engine/test/play-census.mjs'
import { buildPlayGateUrl } from '../../../engine/test/play-verdict.mjs'
import { report, storefront, type Approach, type Step, type Volume } from './breach-approach-report.ts'

async function prepare(page: Page, url: string, setup: Approach & { yaw: number; pitch: number; query: string }) {
  await page.goto(buildPlayGateUrl(url, { stand: true, hour: '13', query: setup.query }).href)
  await page.waitForFunction(() => document.documentElement.dataset.failed === '1' ||
    (globalThis.engine?.seen?.whole > 0 && engine.pipelines?.loaderDismissed !== false &&
      (engine.explore || engine.alive?.riding || engine.me?.feet)), null, { timeout: 120_000 })
  const failure = await page.evaluate(bootFailure, undefined)
  if (failure !== null) throw Error(failure)
  if (await page.evaluate(() => Boolean(engine.explore))) {
    await page.evaluate(() => void engine.explore!.go())
    await page.waitForFunction(() => engine.explore?.state === 'in' && engine.me.feet, null, { timeout: 60_000 })
  }
  await page.evaluate(() => { if (engine.alive.riding) engine.alive.mount(null) })
  await prepareDemolition(page, [{ eye: setup.start }])
  await page.waitForFunction(([x, , z]) => engine.ground(x / 10, z / 10) > 10, setup.start)
  const runner = await page.evaluate(placeRunner, setup)
  await page.waitForFunction(() => engine.me.feet && engine.combat && engine.tool === 'Rocket')
  await page.waitForTimeout(1600)
  return runner
}

type Runner = { id: number; comY: number }

// Catch the same FIGURE answer person.ts uses. Its f32 centre of mass
// can differ from half the box height even for the default solid figure.
export async function placeRunner({ start: [x, , z], yaw, pitch }: Pick<Approach, 'start'> & { yaw: number; pitch: number }) {
  const { me } = engine, heard = me.heard
  Object.assign(engine.pose, { x: x / 10, y: engine.ground(x / 10, z / 10) + 1.7, z: z / 10, yaw, pitch })
  const rocket = (engine.getTools as () => string[])().indexOf('Rocket')
  if (rocket < 0) throw Error('No rocket')
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await new Promise<Runner>((resolve, reject) => {
      timer = setTimeout(() => reject(Error('Missing runner figure')), 30_000)
      me.heard = function (answer, told) {
        heard.call(this, answer, told)
        const figure = told.figures.find(f => f.id === me.id)
        if (figure && me.id && Number.isFinite(figure.com[1])) resolve({ id: me.id, comY: figure.com[1] })
      }
      me.walk(true)
      me.view = 'head'
      engine.pickTool(rocket)
    })
  } finally {
    clearTimeout(timer)
    me.heard = heard
  }
}

// One base-32 digit per cell, x fastest, then y and z. Read only before
// and after the timed inputs. The page's own core sees the applied edits.
function freeze({ target: [x, y], start: [, , z] }: Approach): Volume & { pageMs: number } {
  const core = engine.runtime.services.gpu.shell?.core
  if (!core?.world_stops) throw Error('Missing world_stops')
  const pageMs = performance.now(), rows: string[] = []
  const low: Volume['low'] = [x - 14, y - 17, z - 22], size: Volume['size'] = [29, 35, 45]
  for (let k = low[2]; k < low[2] + size[2]; k++) for (let j = low[1]; j < low[1] + size[1]; j++) {
    let row = ''
    for (let i = low[0]; i < low[0] + size[0]; i++)
      row += ((core.world_kind(i, j, k) & 15) | (core.world_stops(i, j, k) << 4)).toString(32)
    rows.push(row)
  }
  return { low, size, rows, pageMs }
}

// Runs wholly in the page. The mover may batch several physics substeps
// into one reply. Keep gaps rather than joining disjoint pieces of a track.
export async function sprint({ id, comY, sign, fireAfter, walls }: Runner & { sign: number; fireAfter: number; walls: ReturnType<typeof storefront> }) {
  const { me, combat, recorder, input } = engine
  if (!id || me.id !== id || !me.feet || me.climbing || !combat || !recorder || engine.street) throw Error('Expected a runner, combat and recorder with street disabled')
  const height = comY + (6 * 0.6 - 0.5) // centre to feet, including LEG in person.ts
  const start = me.feet.at, initial = combat.state().rocket, old = new Set(recorder.edits)
  // physics-bridge calls noteMoverStep AFTER me.heard. The counter in
  // heard is the number of completed substeps before this answer.
  const tick = () => (engine.pace as { structural(): { moverStepsTotal: number } }).structural().moverStepsTotal
  const startTick = tick()
  const pageMs = performance.now(), elapsed = () => performance.now() - pageMs
  const steps: Step[] = [], heard = me.heard
  const pieces = new Map<number, { cells: number; low: number[] }>()
  me.heard = function (answer, told) {
    const climbing = me.climbing
    heard.call(this, answer, told)
    // The direct blast answer can arrive separately from a step.
    for (const b of told.born) pieces.set(b.id, { cells: b.cells, low: [...b.low] })
    if (!answer.step || answer.steps === 0) return
    const states = told.live.filter(l => l.id === id), moves = told.moves.filter(m => m.id === id)
    const live = states.length === 1 ? states[0] : null, feet = me.feet
    // MOVES is pooled. Derive feet from the upright runner's centre now.
    // In a traversal or late reply the page can still be moving its own body.
    const pos = moves.length === 1 ? moves[0].pos : null
    const solver: Step['at'] = pos && [pos[0], pos[1] - height, pos[2]]
    const upright = live && live.frame[0] === 0 && live.frame[1] === 0 && live.frame[2] === 0 && Math.abs(live.frame[3]) === 1
    const at = me.id === id && !climbing && !me.climbing && upright && feet && solver &&
      solver.every((v, i) => Number.isFinite(v) && v === feet.at[i]) ? solver : null
    const hits = told.struck.filter(h => h.a === id || h.b === id).map(h => {
      const a = h.a === id, other = a ? h.b : h.a
      return { other, born: pieces.get(other) ?? null, at: [...h.at], material: (a ? h.kindB : h.kindA) & 15,
        took: h.took[a ? 0 : 1], against: h.way[0] * (a ? -sign : sign) }
    })
    const rejected: Step['rejected'] = at ? undefined : { solver, page: feet ? [...feet.at] : null,
      climbing: climbing ?? me.climbing, moves: moves.length, states: states.length, upright, sameRunner: me.id === id }
    const step = { ms: elapsed(), tickBefore: tick(), substeps: answer.steps ?? 0, simSeconds: answer.steppedSeconds ?? 0, at,
      speed: live?.speed ?? null, displayed: feet?.speed ?? null, groundedFeet: live?.feet ?? null,
      lateral: at && at[2] - start[2], hits, ...(rejected && { rejected }) }
    steps.push(step)
  }
  let fireTick: number | null = null, fireMs: number | null = null, blastMs: number | null = null, launched = false, lostInput = false
  let reverse: number | null = null, turnMs = 0, wall: typeof walls[number] | undefined
  const strikes = () => recorder.edits.filter(e => !old.has(e) && e.op === 'strike')
  try {
    input.hold('ShiftLeft', true)
    input.hold('KeyW', true)
    while (true) {
      await new Promise(requestAnimationFrame)
      const ms = elapsed(), step = steps.at(-1)
      if (ms >= (reverse === null ? 8000 : turnMs + 5000)) break
      if (!input.held('ShiftLeft') || !input.held(reverse === null ? 'KeyW' : 'KeyS')) { lostInput = true; break }
      if (fireMs === null && step?.at && (step.at[0] - start[0]) * sign >= fireAfter && (step.speed ?? 0) >= 60 && ms - step.ms <= 100) {
        fireMs = ms
        fireTick = tick()
        input.use()
        launched = combat.state().rocket.inFlight > initial.inFlight
      }
      if (blastMs === null && fireMs !== null && combat.state().rocket.blasts > initial.blasts) blastMs = ms
      if (blastMs !== null && !wall) {
        const at = strikes()[0]?.at
        if (at) wall = walls[at[1]]
      }
      if (!step?.at || !wall) continue
      if (reverse === null && (step.at[0] - wall.far) * sign >= 20) {
        reverse = steps.length
        turnMs = ms
        input.hold('KeyW', false)
        input.hold('KeyS', true)
      } else if (reverse !== null && (step.at[0] - wall.front) * sign <= -10) break
    }
    const rocket = combat.state().rocket
    return { pageMs, start, id, comY, startTick, endTick: tick(), steps, fireTick, fireMs, launched, blastMs, lostInput,
      reverse, reverseMs: reverse === null ? null : turnMs,
      finishMs: elapsed(), fired: rocket.fired - initial.fired, blasts: rocket.blasts - initial.blasts, strikes: strikes() }
  } finally {
    me.heard = heard
    for (const key of ['KeyW', 'KeyS', 'ShiftLeft']) input.hold(key, false)
  }
}

export function approachPassed(result: ReturnType<typeof report>, requireSprint = false) {
  return requireSprint ? result.sprint : result.trip
}

if (import.meta.main) {
  const { values } = parseArgs({ options: {
    'require-sprint': { type: 'boolean' },
    dist: { type: 'string' }, core: { type: 'string' }, out: { type: 'string' }, name: { type: 'string' },
    index: { type: 'string', default: '12' }, offset: { type: 'string', default: '0' },
    pitch: { type: 'string', default: '-0.035' }, distance: { type: 'string', default: '187' }, fire: { type: 'string', default: '20' },
  } })
  if (!values.dist || !values.out || !values.name || !/^[a-z0-9-]+$/.test(values.name) || !/^[a-f0-9]{64}$/.test(values.core ?? ''))
    throw Error('Expected --dist DIR --core SHA256 --out DIR --name RUN')
  const index = Number(values.index), offset = Number(values.offset), pitch = Number(values.pitch)
  const distance = Number(values.distance), fireAfter = Number(values.fire)
  const shot = demolitionShots('shops')[index]
  if (!shot || index % 10 >= 5 || ![offset, distance, fireAfter].every(Number.isSafeInteger) ||
      !(fireAfter > 0 && fireAfter < distance - 10) || !Number.isFinite(pitch)) throw Error('Invalid ground-floor approach')
  const target = shot.target as Approach['target'], [x, y, z] = target, sign = Math.sign(x - shot.eye[0])
  const start: Approach['start'] = [x - sign * distance, y + 12, z + offset]
  const dist = resolve(values.dist), core = inspectDistCore(dist)
  if (!core.release || !core.file) throw Error('Expected a release core')
  const asset = relative(dist, core.file)
  const release = JSON.parse(readFileSync(join(dist, 'sf/current.json'), 'utf8')).release
  if (!release) throw Error('Missing SF release identity')
  const setup = { index, offset, target, start, sign, yaw: sign * Math.PI / 2, pitch, distance, fireAfter,
    query: 'rain=0&street=0&people=0', release, asset, profile: core.profile, sha256: values.core }
  if (!process.env.ENGINE_TURN) throw Error('Run through engine/heavy.ts submit gpu')
  const root = resolve(values.out, 'breach-approach'), out = join(root, values.name)
  mkdirSync(root, { recursive: true })
  mkdirSync(out)
  const save = (name: string, value: unknown) => writeFileSync(join(out, name + '.json'), JSON.stringify(value, null, 2) + '\n')
  const giveBack = await turn()
  let browser: Browser | undefined, site: Awaited<ReturnType<typeof plain>> | undefined
  try {
    // Serve the same bytes to Node and Chrome even if a stale Brotli copy is present.
    site = await plain(dist, '127.0.0.1', 0, { plainly: true })
    const origin = site.url
    const response = await fetch(origin + '/' + asset)
    const sha = createHash('sha256').update(await response.bytes()).digest('hex')
    if (!response.ok || sha !== values.core) throw Error('Unexpected served core ' + sha)
    site.asked.length = 0
    save('setup', setup)
    browser = await launchChrome({ ...CHROME, args: [...CHROME.args, '--disable-blink-features=AutomationControlled', '--disable-background-networking'] }) as Browser
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 720 }, serviceWorkers: 'block' })
    await ctx.route(/^https?:/, route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort())
    await ctx.routeWebSocket(/.*/, ws => ws.close())
    const page = await ctx.newPage()
    let pageErrors = 0
    page.on('pageerror', () => pageErrors++)
    const runner = await prepare(page, origin + '/sf/index.html', setup)
    const loaded = site.asked.filter(r => r.status === 200 && /\/core[\w.-]*\.wasm$/.test(r.path))
    if (!loaded.length || loaded.some(r => r.path !== '/' + asset)) throw Error('Page did not load only the expected core')
    const before = await page.evaluate(freeze, setup)
    save('before', before)
    const run = await page.evaluate(sprint, { ...runner, sign, fireAfter, walls: storefront(setup, before) })
    const after = await page.evaluate(freeze, setup)
    save('run', { ...run, pageErrors })
    save('after', after)
    const result = report(setup, run, before, after, pageErrors)
    save('report', result)
    console.log(out, result.trip ? 'round trip' : result.reasons, result.limit)
    if (result.firstGap) console.log('firstGap', JSON.stringify(result.firstGap))
    console.log('sprint', result.sprint ? 'pass' : 'fail')
    for (const name of ['entry', 'exit'] as const) {
      const passage = result[name]
      if (passage) console.log(name, 'minimum', passage.minMps.toFixed(2), 'm/s')
    }
    if (!approachPassed(result, values['require-sprint'])) process.exitCode = 1
  } finally {
    await browser?.close().catch(() => {})
    site?.stop()
    giveBack()
  }
}
