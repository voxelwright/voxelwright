// Opt-in live SF storefront run or offline replay (#2964, #2965). See breach-approach.md.
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import type { Browser, Page } from 'playwright'
import { MATERIALS } from '../../../engine/rules/blows.ts'
import { report, storefront, type Approach, type Step, type Volume } from './breach-approach-report.ts'

async function prepare(page: Page, url: string, setup: Approach & { yaw: number; pitch: number; query: string }) {
  const { prepareDemolition } = await import('../../../engine/test/demolition-sites.mjs')
  const { bootFailure } = await import('../../../engine/test/play-census.mjs')
  const { buildPlayGateUrl } = await import('../../../engine/test/play-verdict.mjs')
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
type Contact = { other: number; material: number; born?: { cells: number } | null }
type Reply = Step & { hits?: Contact[] }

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
  const steps: Reply[] = [], heard = me.heard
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

function replay(dir: string) {
  function read(file: string) {
    const text = readFileSync(join(dir, file), 'utf8')
    try {
      const value = JSON.parse(text)
      if (value && typeof value === 'object' && !Array.isArray(value)) return value
    } catch {}
    throw Error('Expected a JSON object in ' + file)
  }
  const point = (v: unknown): v is Approach['start'] => Array.isArray(v) && v.length === 3 &&
    v.every(n => Number.isFinite(n) && Math.abs(n) < 2 ** 31)
  const cell = (v: unknown) => point(v) && v.every(Number.isInteger)
  const count = (n: number) => Number.isSafeInteger(n) && n >= 0
  const setup: Approach = read('setup.json')
  if (!cell(setup.target) || !cell(setup.start) || ![1, -1].includes(setup.sign)) throw Error('Invalid setup.json')
  const run: Parameters<typeof report>[1] & { pageErrors: number } = read('run.json')
  if (!count(run.pageErrors)) throw Error('Expected a nonnegative pageErrors count in run.json')
  // Let report locate missing replies, counter gaps and rejected feet, including in older captures.
  if (!point(run.start) || !Array.isArray(run.steps) || !Array.isArray(run.strikes) ||
      !run.strikes.every(s => cell(s?.at)) || !count(run.fired) || !count(run.blasts) ||
      typeof run.launched !== 'boolean' || typeof run.lostInput !== 'boolean' ||
      ![run.fireMs, run.blastMs].every(ms => ms === null || Number.isFinite(ms) && ms >= 0) ||
      run.reverse !== null && (!count(run.reverse) || !run.reverse || run.reverse > run.steps.length))
    throw Error('Invalid run.json')
  // The recorder centres the start in z. Height depends on the actual street.
  if (run.start[0] !== setup.start[0] || run.start[2] !== setup.start[2] + 0.5)
    throw Error('Run start does not match setup.json')
  const validHit = (h: Contact) => count(h?.other) && count(h.material) && h.material < MATERIALS.length &&
    (h.born == null || count(h.born.cells))
  const steps: Reply[] = run.steps
  for (const [i, reply] of steps.entries()) {
    if (!reply) continue
    if (!Number.isFinite(reply.ms) || reply.at !== null && !point(reply.at) ||
        reply.hits !== undefined && (!Array.isArray(reply.hits) || !reply.hits.every(validHit)))
      throw Error('Invalid run.json reply ' + i)
  }
  // Match freeze's entire window, even off the track. Base-32 g would mean solid air.
  function volume(file: string) {
    const { low, size, rows }: Volume = read(file)
    const [x, y] = setup.target, z = setup.start[2]
    if (!cell(low) || low[0] !== x - 14 || low[1] !== y - 17 || low[2] !== z - 22 ||
        !cell(size) || size[0] !== 29 || size[1] !== 35 || size[2] !== 45 ||
        !Array.isArray(rows) || rows.length !== 35 * 45 ||
        !rows.every(row => typeof row === 'string' && /^[0-9a-fh-v]{29}$/.test(row)))
      throw Error('Invalid or misaligned volume in ' + file)
    return { low, size, rows }
  }
  return report(setup, run, volume('before.json'), volume('after.json'), run.pageErrors)
}

function finish(dir: string, result: ReturnType<typeof report>, requireSprint = false) {
  // Don't round a near miss up to the sprint threshold.
  const mps = (n: number) => n < 4 && n.toFixed(2) === '4.00' ? '<4.00' : n.toFixed(2)
  console.log(dir, result.trip ? 'round trip.' : 'trip fail, ' + result.reasons.join(', ') + '.', result.limit)
  if (result.firstGap) console.log('firstGap', JSON.stringify(result.firstGap))
  console.log('sprint', result.sprint ? 'pass' : 'fail')
  for (const name of ['entry', 'exit'] as const) {
    const passage = result[name], band = name === 'entry' ? result.forward : result.back
    if (!band) continue
    const removed = band.original.layers.filter(l => band.removed.includes(l.layer))
      .map(l => l.layer + ' ' + MATERIALS[l.torso!.material!])
    const pace = passage ? `minimum ${mps(passage.minMps)} m/s, grounded ${passage.groundedSamples}/${passage.samples}, ` +
      `peak lateral drift ${passage.peakLateralM.toFixed(3)} m${passage.coversZone ? '' : ', incomplete zone'}` : 'no zone samples'
    const note = result.firstGap && passage ? ', observed replies only (gap in evidence)' : ''
    console.log(name, pace + note, '|', band.outcome, '| removed', removed.join(', ') || 'none')
    const first: Reply | null | undefined = passage?.firstBelowRun
    if (!first || first.speed === null) continue
    const speed = first.speed * (name === 'entry' ? 1 : -1) / 10
    const contacts = first.hits?.map(h => (h.other ? 'body ' + h.other : 'world') + ' ' + MATERIALS[h.material] +
      (h.born ? ' (' + h.born.cells + ' cells)' : ''))
    console.log(name, 'first below 4 m/s at', first.ms.toFixed(1), `ms (tickBefore ${first.tickBefore}),`,
      mps(speed), 'm/s, grounded feet', first.groundedFeet, '| contacts', contacts?.join(', ') || 'none recorded')
  }
  if (!approachPassed(result, requireSprint)) process.exitCode = 1
}

async function main() {
  const { values, tokens } = parseArgs({ tokens: true, options: {
    replay: { type: 'string', multiple: true },
    'require-sprint': { type: 'boolean' },
    dist: { type: 'string' }, core: { type: 'string' }, out: { type: 'string' }, name: { type: 'string' },
    index: { type: 'string', default: '12' }, offset: { type: 'string', default: '0' },
    pitch: { type: 'string', default: '-0.035' }, distance: { type: 'string', default: '187' }, fire: { type: 'string', default: '20' },
  } })
  if (values.replay) {
    const [dir] = values.replay
    if (!dir || values.replay.length !== 1 || tokens.some(t => t.kind === 'option' && t.name !== 'replay' && t.name !== 'require-sprint'))
      throw Error('Expected --replay DIR [--require-sprint] without live options')
    try {
      return finish(dir, replay(dir), values['require-sprint'])
    } catch (error) {
      console.error(error instanceof Error ? error.message : error)
      process.exitCode = 1
      return
    }
  }
  if (!values.dist || !values.out || !values.name || !/^[a-z0-9-]+$/.test(values.name) || !/^[a-f0-9]{64}$/.test(values.core ?? ''))
    throw Error('Expected --dist DIR --core SHA256 --out DIR --name RUN')
  const { demolitionShots } = await import('../../../engine/test/demolition-sites.mjs')
  const { inspectDistCore } = await import('../../../engine/perf/dist-guard.mjs')
  const { plain } = await import('../../../engine/player/serve.ts')
  const { CHROME, launchChrome, turn } = await import('../../../engine/test/kit.mjs')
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
    finish(out, result, values['require-sprint'])
  } finally {
    await browser?.close().catch(() => {})
    site?.stop()
    giveBack()
  }
}

if (import.meta.main) await main()
