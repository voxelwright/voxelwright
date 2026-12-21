// The intro's chase played (#712, page/features/intro.ts): `?intro=1&route=101` in the San Francisco realm from static files, in
// Chrome with WebGPU. Three legs on one page:
//
//   pack      the K3 is driven for the player from `--from` to the handover (`--handover`); every sample, every police
//             car on the street is the release's police model (`street.policeModel()`), the pack keeps up behind the K3 (each car within
//             its gap and PACK_SLACK_M), the K3 holds its lane, and the handover happens.
//   roadblock the K3 is put on 101 South before the block and driven into it by the check (standing in for the player:
//             the same input the player has, the core's own steering); the block must wreck it, and it must be put back
//             before the last exit into the city.
//   exit      from there it takes the Bayshore Boulevard exit; the police must lose it and the delivery must start.
//
//   node test/sf-intro-chase.mjs --dist <an sf/build.mjs folder> [--out DIR] [--size 640x360] [--from 4600] [--handover 6125]
//                                [--police <model>] [--shots] [--watch N] [--only pack,roadblock,exit] [--hour 16]
//                                [--plant a,b] [--look M,…]
//
// `--police suv` plants the fault the check is for (police spawned as the SUV): it must fail. `--shots` keeps frames of
// the pack on the bridge, the handover and the roadblock in --out (default .check/intro-chase); `--watch N` keeps
// N frames 3 s apart from the start of the pack leg.
import { RAMP, deckJudge } from '../../../engine/test/intro-deck.mjs'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { arg, has, here } from '../../../engine/test/kit.mjs'
import { CHASE_ROUTE } from '../places/sf/intro/chase-route.ts'
import { ENGINE_FIRE } from '../../../engine/page/crash-field.ts'
import { hudFaults } from '../../../engine/test/intro-hud.mjs'
import { HANDOVER_M, M, PACK, PURSUIT_SPEED, ROADBLOCK_M, RETRY_M, k3Lane, laneOffset } from '../places/sf/intro/chase.ts'

/** A pack car counts as keeping up within this of its gap (metres), after the pack has had KEEP_FROM_S to form. */
const PACK_SLACK_M = 35, KEEP_FROM_S = 6
/** The K3 holds its lane within this (metres) while it is driven for the player. */
const LANE_SLACK_M = 0.8
/** The share of samples at which at least three pack cars must be keeping up. */
const KEEP_SHARE = 0.8

const dist = resolve(here, arg('dist', 'dist-sf')), out = resolve(arg('out', join(here, '..', '.check', 'intro-chase')))
const [width, height] = arg('size', '640x360').split('x').map(Number)
const from = Number(arg('from', '4600')), handover = Number(arg('handover', String(HANDOVER_M))), police = arg('police', '')
const legs = new Set(arg('only', 'pack,roadblock,exit').split(','))
const shots = has('shots'), watch = Number(arg('watch', '0'))
/** `--plant a,b`: old behaviours the page puts back (page/intro/plant.ts), each to show this check fails on it. */
const plant = arg('plant', '')
/** `--look 5750,5900`: look-back frames of the pack at these metres too (pack leg). */
const looks = arg('look', '').split(',').filter(Boolean).map(Number)
/** `--hour 21`: the hour of the day the drive is played at (16 by default): the light bars at night. */
const hour = Number(arg('hour', '16'))
/** The I-80 to 101 ramp, metres along the route, where a racer kept to the line by x and z alone went down to the street beneath. */
/** The roadblock's police stand at least this far before its barrier (metres), turned at least this far across the road (degrees). */
const BLOCK_CLEAR_M = 10, BLOCK_TURN_DEG = 30
mkdirSync(out, { recursive: true })
const failures = [], notes = []
const fail = (why) => { failures.push(why); console.log(`  FAIL ${why}`) }

const { launchChrome, turn, realmShot } = await import('../../../engine/test/kit.mjs')
const { plain } = await import('../../../engine/player/serve.mjs')
const site = await plain(dist, '127.0.0.1', 0)
const back = await turn()
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, () => { back(); process.exit(1) })
const browser = await launchChrome()
const errors = []
try {
  const context = await browser.newContext({ viewport: { width, height } })
  const page = await context.newPage()
  page.on('pageerror', (e) => errors.push(e.message))
  const q = ['intro=1', 'route=101', 'sound=0', 'scale=0.5', `hour=${hour}`, `from=${from}`, `handover=${handover}`, ...(police ? [`police=${police}`] : []), ...(plant ? [`introPlant=${plant}`] : [])]
  const began = Date.now()
  await page.goto(`${site.url}/sf/index.html?${q.join('&')}`)
  await page.waitForFunction(() => document.documentElement?.dataset?.failed === '1' || ['pursuit', 'chase', 'failed'].includes(globalThis.engine?.intro?.state), null, { timeout: 420_000 })
  const st0 = await page.evaluate(() => ({ failed: document.documentElement?.dataset?.failed === '1', state: globalThis.engine?.intro?.state, events: globalThis.engine?.intro?.events }))
  console.log(`the chase is ${st0.state} after ${((Date.now() - began) / 1000).toFixed(0)} s`)
  if (st0.failed || st0.state === 'failed') throw new Error(`the intro did not start: ${JSON.stringify(st0.events)}`)

  // What the page says each sample: the intro's state and metres, the K3's lane, and every police car on the street.
  /** A page that stops answering fails the check, rather than leaving it waiting. */
  const answer = (p, what) => Promise.race([p, new Promise((_, no) => setTimeout(() => no(new Error(`the page did not answer ${what} in 60 s`)), 60_000))])
  const sample = () => answer(page.evaluate(({ M }) => {
    const e = globalThis.engine, i = e.intro, k3 = e.alive.riding, w = k3 && e.alive.where(k3)
    const cars = w ? e.street.snapshot(w.at[0], w.at[2], 3000).filter((c) => c.emergency === 'police').map((c) => ({ id: c.id, model: c.modelId, d: Math.hypot(c.x - w.at[0], c.z - w.at[2]) / M, x: c.x, y: c.y, z: c.z, v: c.v, h: c.heading, wait: c.wait })) : []
    return { state: i.state, m: i.metres, lost: i.lost, police: i.police, cars, at: w ? [w.at[0], w.at[1], w.at[2]] : null, ground: w ? w.at[1] - k3.size[1] * 0.5 : NaN, roads: w ? e.street.roads(w.at[0], w.at[2], 300).length : 0, kmh: e.alive.telemetry?.kmh ?? 0, gear: e.alive.telemetry?.gear ?? 0, heat: k3 ? (e.alive.damage(k3)?.hoodDamage ?? 0) : 0, events: i.events.length, delivery: e.garages?.delivery ?? null }
  }, { M }), 'a sample')
  const route = await import('../places/sf/intro/chase.ts').then((m) => new m.Route())
  const fix = { s: 0, right: 0, d: 0, i: 1 }
  const along = (x, z) => { route.project(x, z, route.nearest(x, z), fix); return { s: fix.s / M, right: fix.right / M } }
  const models = new Set()
  // What the HUD shows over the chase (test/intro-hud.mjs): each kind of fault once, with where it was seen.
  const hudSeen = new Map()
  const lookHud = async (s, k) => {
    if (!['pursuit', 'chase'].includes(s.state)) return
    const onFreeway = Math.abs(k.right) < 15
    for (const f of await answer(hudFaults(page, { onFreeway, phone: width < 600 }), 'the HUD')) {
      const kind = f.split(':')[0]
      if (!hudSeen.has(kind)) { hudSeen.set(kind, `${f} (at ${Math.round(s.m)} m)`); console.log(`  HUD ${f} at ${Math.round(s.m)} m`) }
    }
  }
  const shot = async (name, back = false) => {
    if (!shots) return
    // Looking back (X held, as a player does) for the police behind the K3.
    if (back) { await page.keyboard.down('KeyX'); await page.waitForTimeout(700) }
    await realmShot(page, join(out, `${name}-${width}x${height}.png`))
    if (back) await page.keyboard.up('KeyX')
    console.log(`  frame ${name}`)
  }

  if (legs.has('pack')) {
    console.log(`pack: ${from} m to the handover at ${handover} m`)
    const t0 = Date.now(), samples = []
    // Looking back at the pack: on the bridge's west span (before the anchorage) and on I-80 through SoMa.
    const packShots = [{ name: 'pack-bridge', to: CHASE_ROUTE.marks.anchorage }, { name: 'pack-i80', to: CHASE_ROUTE.marks.lick }]
    let watched = 0, moved = { m: from, at: Date.now() }, heat = 0
    // The K3's road height by metre along the route (cells), and the police cars seen on the ramp off it.
    const deck = deckJudge()
    for (;;) {
      await page.waitForTimeout(500)
      const s = await sample()
      for (const c of s.cars) models.add(c.model)
      if (s.at) {
        const k = along(s.at[0], s.at[2]), lanes = route.spot(k.s * M).lanes
        // Only the pack's cars: the street's own police (the same model) come and go.
        const ours = s.cars.filter((c) => s.police.includes(c.id)), gaps = ours.map((c) => k.s - along(c.x, c.z).s)
        deck.road(k.s, s.ground)
        if ((Date.now() - t0) / 1000 > 3) await lookHud(s, k)
        if (looks.length && s.m >= looks[0]) { await shot(`look-${looks.shift()}`, true) }
        for (const c of ours) deck.car(along(c.x, c.z).s, c.y)
        samples.push({ t: (Date.now() - t0) / 1000, m: s.m, roads: s.roads, right: k.right, lane: k.right - laneOffset(k3Lane(lanes), lanes) / M, kmh: s.kmh, gaps, kmhs: ours.map((c) => Math.round(c.v * 0.36)), waits: ours.map((c) => c.wait), lanes, state: s.state })
        const ps = packShots.find((p) => !p.done && s.m < p.to && (p.name !== 'pack-i80' || s.m > CHASE_ROUTE.marks.anchorage + 600))
        if (ps && gaps.filter((g) => g > 0 && g < 100).length >= 3) { ps.done = true; await shot(ps.name, true) }
        if (watched < watch && Date.now() - t0 > watched * 3000) { await realmShot(page, join(out, `watch-${String(watched).padStart(2, '0')}.png`)); console.log(`  watch ${watched}: ${s.m.toFixed(0)} m, ${s.kmh.toFixed(0)} km/h, ${k.right.toFixed(2)} m right`); watched++ }
      }
      if (s.heat > heat + 0.05) { console.log(`  the K3's engine at ${s.heat.toFixed(2)} at ${Math.round(s.m)} m`); heat = s.heat }
      if (s.m > moved.m + 20) moved = { m: s.m, at: Date.now() }
      if (s.state !== 'pursuit') break
      if (Date.now() - moved.at > 120_000) { fail(`the K3 stopped at ${Math.round(s.m)} m while driven for the player`); break }
      if (Date.now() - t0 > 1_500_000) { fail('the pack leg did not reach the handover in 25 minutes'); break }
    }
    console.log(`  events: ${JSON.stringify(await page.evaluate(() => globalThis.engine.intro.events))}`)
    const end = await sample()
    if (end.state !== 'chase') fail(`after the drive the chase is ${end.state}, not the player's`)
    else await shot('handover')
    // Handed over whole: a K3 whose engine burns (or smokes) at the handover was struck on the way.
    if (end.heat >= ENGINE_FIRE) fail(`the K3 is burning at the handover (engine ${end.heat.toFixed(2)})`)
    else console.log(`  the K3's engine at the handover: ${end.heat.toFixed(2)} (burns at ${ENGINE_FIRE})`)
    const formed = samples.filter((x) => x.t >= KEEP_FROM_S && x.state === 'pursuit')
    const keeping = formed.filter((x) => x.gaps.filter((g) => g > 0 && g < Math.max(...PACK.map((p) => p.gap)) + PACK_SLACK_M).length >= 3)
    // Off its lane, where the road has had the same lanes for 200 m (where they change, the K3 moves over to its new lane).
    const settled = (x) => { for (let d = 0; d <= 200; d += 10) if (route.spot((x.m - d) * M).lanes !== x.lanes) return false; return true }
    const worstLane = Math.max(0, ...formed.filter(settled).map((x) => Math.abs(x.lane)))
    const kmh = formed.map((x) => x.kmh).sort((a, b) => a - b)
    console.log(`  ${formed.length} samples over ${Math.round(formed.at(-1)?.m ?? from) - from} m: three or more police keeping up in ${keeping.length}; K3 ${Math.round(kmh[Math.floor(kmh.length / 2)] ?? 0)} km/h median, ${worstLane.toFixed(2)} m worst off its lane`)
    notes.push({ leg: 'pack', samples: formed.length, keeping: keeping.length, worstLane, medianKmh: kmh[Math.floor(kmh.length / 2)] ?? 0 })
    if (!formed.length || keeping.length < formed.length * KEEP_SHARE) fail(`the pack kept up in ${keeping.length} of ${formed.length} samples (needs ${Math.round(KEEP_SHARE * 100)}%)`)
    const { judged, worst, off: offDeck } = deck.result()
    if (offDeck.length) fail(`a police car on the ramp left its deck: ${JSON.stringify(offDeck.slice(0, 3))} (y and the deck's, cells)`)
    else if (!judged && from < RAMP[0] && handover > RAMP[1]) fail(`no pack car was seen on the ramp (${RAMP[0]}-${RAMP[1]} m) to judge whether it kept to its deck`)
    else console.log(`  no police car left the ramp's deck (${RAMP[0]}-${RAMP[1]} m): ${judged} judged, at most ${(worst / M).toFixed(1)} m off it`)
    if (worstLane > LANE_SLACK_M) fail(`the K3 wandered ${worstLane.toFixed(2)} m from its lane while driven for the player`)
    writeFileSync(join(out, 'pack.json'), JSON.stringify(samples))
  }

  // The player's input: the core's own steering on a line, as main.ts gives it to `alive.pilot`.
  const drive = (line, offset, speed) => page.evaluate(({ line, offset, speed }) => { const e = globalThis.engine; return e.alive.pilot(e.alive.riding, Float32Array.from(line), offset, speed) }, { line, offset, speed })
  const waitEvent = async (kind, ms) => {
    const t0 = Date.now()
    for (;;) {
      const ev = await page.evaluate((kind) => globalThis.engine.intro.events.find((e) => e.kind === kind && e.t >= (globalThis.__since ?? 0)) ?? null, kind)
      if (ev) return ev
      if (Date.now() - t0 > ms) return null
      await page.waitForTimeout(500)
    }
  }
  const mark = () => page.evaluate(() => { const ev = globalThis.engine.intro.events; globalThis.__since = (ev.at(-1)?.t ?? 0) + 1e-6 })

  if (legs.has('roadblock')) {
    console.log(`roadblock: put on 101 at ${ROADBLOCK_M - 900} m, driven at the block at ${ROADBLOCK_M} m`)
    await mark()
    await page.evaluate((m) => globalThis.engine.intro.jump(m, 'chase'), ROADBLOCK_M - 900)
    if (!(await waitEvent('jump', 180_000))) throw new Error('the K3 was not put on 101 before the roadblock in 3 minutes')
    await page.waitForTimeout(1000)
    // Straight down the lanes into it.
    await drive(Array.from(route.line), 0, 360)
    let shotBlock = false, shotNear = false, shot101 = false, judgedBlock = false
    const t0 = Date.now()
    let wreck = null, said = 0, stood = false, moved = { m: 0, at: Date.now() }
    while (!wreck && Date.now() - t0 < 600_000) {
      await page.waitForTimeout(500)
      const s = await sample()
      if (Date.now() - said > 10_000) { said = Date.now(); console.log(`  ${Math.round(s.m)} m, ${Math.round(s.kmh)} km/h, ${s.state}`) }
      if (Math.abs(s.m - moved.m) > 5) moved = { m: s.m, at: Date.now() }
      if (Date.now() - moved.at > 90_000) { await realmShot(page, join(out, `stuck-${width}x${height}.png`)); fail(`the K3 stood at ${Math.round(s.m)} m short of the roadblock, not wrecked`); stood = true; break }
      for (const c of s.cars) models.add(c.model)
      if (s.at && Date.now() - t0 > 3000) await lookHud(s, along(s.at[0], s.at[2]))
      if (!shotBlock && s.m > ROADBLOCK_M - 160) { shotBlock = true; await shot('roadblock') }
      if (!shotNear && s.m > ROADBLOCK_M - 80) { shotNear = true; await shot('roadblock-near') }
      // The roadblock's police, once the K3 is 300 m off: each must stand clear in front of the barrier and turned across
      // the road. Nose-on against it, dark on its white, they read as part of it from where it is first seen.
      if (!judgedBlock && s.m > ROADBLOCK_M - 300) {
        const block = s.cars.filter((c) => s.police.includes(c.id)).map((c) => {
          route.project(c.x, c.z, route.nearest(c.x, c.z), fix)
          const p = route.spot(fix.s, fix.i), turn = Math.abs(Math.atan2(Math.sin(c.h - Math.atan2(p.dz, p.dx)), Math.cos(c.h - Math.atan2(p.dz, p.dx))))
          return { before: ROADBLOCK_M - fix.s / M, turn: Math.min(turn, Math.PI - turn) * 180 / Math.PI, up: (c.y - s.ground) / M }
        }).filter((c) => c.before > -5 && c.before < 40)
        if (block.length >= 3) {
          judgedBlock = true
          console.log(`  the roadblock's police: ${block.map((c) => `${c.before.toFixed(0)} m before it, turned ${c.turn.toFixed(0)}°, ${c.up.toFixed(1)} m over the K3's road`).join('; ')}`)
          const bad = block.filter((c) => c.before < BLOCK_CLEAR_M || c.turn < BLOCK_TURN_DEG)
          if (bad.length) fail(`${bad.length} of the roadblock's police stand nose-on against its barrier (under ${BLOCK_CLEAR_M} m before it or turned under ${BLOCK_TURN_DEG}°): they merge into it`)
        }
      }
      // The pack on 101 South, looking back, once one is near.
      if (!shot101 && s.m > ROADBLOCK_M - 700 && s.cars.some((c) => s.police.includes(c.id) && c.d < 100)) { shot101 = true; await shot('pack-101', true) }
      wreck = await page.evaluate(() => globalThis.engine.intro.events.find((e) => e.kind === 'wrecked' && e.t >= (globalThis.__since ?? 0)) ?? null)
      if (s.m > ROADBLOCK_M + 20) { fail(`the K3 got through the roadblock (at ${Math.round(s.m)} m)`); break }
    }
    if (!judgedBlock && !stood) fail("the roadblock's three police were not seen in front of it 300 m out")
    if (!wreck) { if (!stood) fail('driven into the roadblock, the K3 was not wrecked') } else {
      console.log(`  wrecked at ${wreck.s} m (${wreck.note ?? ''})`)
      if (wreck.note !== 'at the roadblock') fail(`the wreck was not counted the roadblock's (${JSON.stringify(wreck)})`)
      const retry = await waitEvent('retry', 30_000)
      const s = await sample()
      if (!retry || Math.abs(s.m - RETRY_M) > 60) fail(`after the wreck the K3 is at ${Math.round(s.m)} m, not put back at ${RETRY_M} m`)
      else console.log(`  put back at ${Math.round(s.m)} m`)
    }
  }

  if (legs.has('exit')) {
    const exit = CHASE_ROUTE.exits.find((e) => e.at === 11415)
    console.log(`exit: ${exit.name} at ${exit.at} m into ${exit.street}`)
    await mark()
    const s0 = await sample()
    if (s0.state !== 'chase' || Math.abs(s0.m - RETRY_M) > 200) {
      await page.evaluate((m) => globalThis.engine.intro.jump(m, 'chase'), RETRY_M)
      if (!(await waitEvent('jump', 180_000))) throw new Error(`the K3 was not put back at ${RETRY_M} m in 3 minutes`)
    }
    await page.waitForTimeout(1000)
    // The route up to the exit's gore, then the ramp's own line. (The ramp leaves from the outside lane: held on its line.)
    const line = []
    for (let i = 0; i < route.x.length && route.at[i] / M < exit.at - 5; i++) line.push(route.x[i], route.z[i])
    line.push(...exit.points)
    // Then on into the city by the street's own router, 1.5 km on from the ramp's foot the way it points: the police
    // that follow must be outrun, not left at the foot of the ramp.
    const p = exit.points, n = p.length
    const cities = await page.evaluate(({ x, z, hx, hz }) => {
      const r = globalThis.engine.street.macro.router
      if (!r) return null
      // The ramp's own edge (it ends at the foot), then a route on from its end to a place 1.5 km on, ahead or to a side
      // (straight ahead may be a one-way the wrong way).
      const e0 = r.nearest(x, z, 400, 0, hx, hz)
      if (e0 < 0) return null
      const out = new Int32Array(4096), lines = []
      for (const turn of [0, -0.5, 0.5, -1, 1, -1.57, 1.57]) {
        const c = Math.cos(turn), sn = Math.sin(turn), e1 = r.nearest(x + (hx * c - hz * sn) * 15_000, z + (hz * c + hx * sn) * 15_000, 3000, 0)
        const k = e1 >= 0 ? r.route(-1, r.graph.edgeFrom[e1], 'interceptor', out, e0) : -1
        if (k <= 0) continue
        const pts = []
        for (const e of out.subarray(0, k)) for (let t = 0; t <= 1.0001; t += 0.1) { r.pointAt(e, t); pts.push(r.nearX, r.nearZ) }
        lines.push(pts)
      }
      return lines
    }, { x: p[n - 2], z: p[n - 1], hx: (p[n - 2] - p[n - 4]) / Math.hypot(p[n - 2] - p[n - 4], p[n - 1] - p[n - 3]), hz: (p[n - 1] - p[n - 3]) / Math.hypot(p[n - 2] - p[n - 4], p[n - 1] - p[n - 3]) })
    // One that keeps off the route once 200 m from the ramp's foot: a way back up onto 101 puts the K3 back in the
    // chase, the pack back behind it, and there is then no escape to see.
    const offRoute = (pts) => {
      let run = 0
      for (let i = 2; i < pts.length; i += 2) {
        run += Math.hypot(pts[i] - pts[i - 2], pts[i + 1] - pts[i - 1]) / M
        if (run < 200) continue
        route.project(pts[i], pts[i + 1], route.nearest(pts[i], pts[i + 1]), fix)
        if (fix.d / M < 30) return false
      }
      return true
    }
    const city = cities?.find(offRoute) ?? null
    if (!city) throw new Error(`the street's router has no way into the city from the foot of the ${exit.name} that keeps off the route (${cities?.length ?? 0} tried)`)
    line.push(...city)
    console.log(`  driven ${Math.round(exit.metres)} m down the ramp and ${(city.length / 2) | 0} points on into the city`)
    await drive(line, 0, PURSUIT_SPEED)
    const left = await waitEvent('left the route', 300_000)
    if (!left) fail('the K3 took the exit, but the chase did not see it leave the route')
    else console.log(`  left the route at ${left.s} m (${left.note})`)
    // Every 5 s until the escape: the K3's speed and how far behind the nearest police car is.
    let escaped = null
    for (const t0 = Date.now(); !escaped && Date.now() - t0 < 600_000;) {
      escaped = await waitEvent('escaped', 5000)
      if (escaped) break
      const s = await sample()
      const near = s.cars.reduce((a, c) => Math.min(a, c.d), Infinity)
      for (const c of s.cars) models.add(c.model)
      console.log(`  ${Math.round((Date.now() - t0) / 1000)} s: K3 ${Math.round(s.kmh)} km/h, nearest police ${Number.isFinite(near) ? `${Math.round(near)} m` : 'none'} of ${s.cars.length}, out of range ${s.lost.toFixed(1)} s`)
    }
    // The city line keeps 30 m off the route where it is sampled (every tenth of an edge; between them it may cross
    // under or over it, as it does near 11,900 m at a shallow angle): a return seen on it is a street crossing the route
    // taken for the route, and it puts the pack back behind the K3.
    const back = await waitEvent('back on the route', 0)
    if (back) fail(`the K3 was taken as back on the route at ${back.s} m while it drove on into the city`)
    const s = await sample()
    if (!escaped) fail(`the police did not lose the K3 off the exit (state ${s.state}, out of range for ${s.lost.toFixed(1)} s)`)
    else console.log(`  escaped; the delivery is ${s.delivery}`)
    if (escaped && s.delivery !== 'going') fail(`escaping did not start the delivery (${s.delivery})`)
  }

  const all = await page.evaluate(() => globalThis.engine.intro.events)
  writeFileSync(join(out, 'events.json'), JSON.stringify({ notes, events: all }, null, 1))
  for (const f of hudSeen.values()) fail(`the HUD during the chase: ${f}`)
  if (!hudSeen.size) console.log('  the HUD: no stunt banner, overlap, wrong road or gear 1 seen')
  console.log(`police models seen: ${[...models].join(', ') || 'none'}`)
  if (!models.size) fail('no police car was seen on the street')
  const marked = await page.evaluate(() => globalThis.engine.street.policeModel())
  for (const m of models) if (m !== marked) fail(`a police car is the ${m}, not the street's own police car (${marked})`)
  if (errors.length) fail(`page errors: ${[...new Set(errors)].slice(0, 5).join(' | ')}`)
} catch (err) { fail(String(err?.stack ?? err)) } finally {
  await browser.close().catch(() => {})
  back()
  site.stop()
}
console.log(failures.length ? `sf-intro-chase: ${failures.length} failed` : 'sf-intro-chase: ok')
process.exit(failures.length ? 1 : 0)
