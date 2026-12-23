// Issue #334 item 2: `world.mjs` passes `core` as a getter to `blows(...)` and re-registers ghosts on hot swap.
// Verifies that a throw/collision after a core hot swap reaches the new core and fires `struck`.
//
//   node engine/test/blows-swap.mjs
import { fileURLToPath } from 'node:url'
import { Worker } from 'node:worker_threads'

const corePath = fileURLToPath(new URL('../page/core.wasm', import.meta.url))
const worldUrl = new URL('../world.mjs', import.meta.url)

const failures = []
const check = (ok, what) => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`)
  if (!ok) failures.push(what)
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms))
const until = async (what, pred, ms = 8000) => {
  const start = Date.now()
  while (Date.now() - start < ms) {
    const v = pred()
    if (v) return v
    await wait(50)
  }
  return null
}

const w = new Worker(worldUrl, { workerData: { core: corePath } })
const pending = new Map()
const said = []
const messages = []
let nextId = 1
let readyResolve
const ready = new Promise((r) => { readyResolve = r })

w.on('message', (m) => {
  messages.push(m)
  if (m.ready === true) readyResolve()
  if (m.id !== undefined && pending.has(m.id)) {
    const fn = pending.get(m.id)
    pending.delete(m.id)
    fn(m)
  }
  if (m.said?.text) said.push(m.said.text)
})

const ask = (msg) => new Promise((resolve) => {
  const id = nextId++
  pending.set(id, resolve)
  w.postMessage({ ...msg, id })
})

const RULE = `
on('start', (world) => {
  world.actor('pitcher', { name: 'Pitcher', at: [730, 4050] })
})
on('said', (world, e) => {
  if (e.text === 'throw') world.throw({ from: 'pitcher', at: e.by, speed: 250, size: 2, material: 'wood' })
})
on('struck', (world, e) => {
  world.actor('pitcher', { say: 'struck ' + e.whom.name + ' by ' + e.by.kind })
})
`

try {
  await ready

  // A rejected replacement must release requests queued during preparation.
  // The server only sends 'swapped' on success.
  const refused = ask({ swap: corePath + '.missing' })
  const held = ask({ at: [700, 150, 4050] })
  check(!!(await refused).ready?.error, 'a missing replacement reports a failed swap')
  const resumed = await Promise.race([held, wait(2000)])
  if (typeof resumed?.kind !== 'number') throw new Error('the previous core stopped answering after a failed swap')

  // 1. Join a seat (`target`) and install the rule before the swap so its ghost lives in the initial core.
  const joined = await ask({ seat: { op: 'join', by: 'target', at: [700, 4050] } })
  check(!!joined.you, `target seat joined before swap (${joined.you?.at?.join(',') ?? joined.error})`)

  w.postMessage({ ask: { by: 'test', rule: { id: 'pitcher', name: 'Pitcher', source: RULE } } })
  await wait(400)

  // 2. Hot-swap the WASM core.
  const swapReady = await ask({ swap: corePath })
  check(!swapReady.ready?.error, `core hot swap instantiated cleanly (${swapReady.ready?.error || 'ok'})`)
  const swapped = await ask({ swapped: true })
  check(!swapped.swapped?.error, `core hot swap completed cleanly (${swapped.swapped?.error || 'ok'})`)

  // 3. Ask the rule to throw a ball at `target` AFTER the swap.
  // On main, `blows` captured the old `core` by value, so `world.throw` and `target`'s ghost stay on the discarded core.
  said.length = 0
  await ask({ seat: { op: 'say', by: 'target', text: 'throw' } })
  const hit = await until('struck after hot swap', () => said.find((t) => /^struck target by thrown/.test(t)), 5000)
  check(!!hit, `collision after hot swap reached the new core and fired struck (${hit ?? 'none'})`)

  // 4. #410 item 1 & item 3: Rule `world.blast` emits echo.blast before released log, and sends `{ blow: { by, down: 3.5 } }` to page players.
  const BLAST_RULE = `
  on('start', (world) => { world.actor('blaster', { name: 'Blaster', at: [700, 4080] }) })
  on('said', (world, e) => { if (e.text === 'boom') world.blast({ at: [700, 158, 4050], radius: 6, spark: true }) })
  `
  w.postMessage({ here: { by: 'page-player', name: 'Page', at: [705, 174.5, 4050], yaw: 0 } })
  w.postMessage({ ask: { by: 'test', rule: { id: 'blaster', name: 'Blaster', source: BLAST_RULE } } })
  await wait(400)
  messages.length = 0
  await ask({ seat: { op: 'say', by: 'target', text: 'boom' } })
  const blastEchoIdx = await until('rule blast echo', () => {
    const idx = messages.findIndex((m) => m.echo?.blast && m.echo.by === 'the world')
    return idx >= 0 ? idx + 1 : 0
  }, 4000)
  const releasedLogIdx = blastEchoIdx ? messages.findIndex((m, idx) => idx >= blastEchoIdx && m.counts?.[3] === 1) : -1
  const pageBlow = messages.find((m) => m.blow?.by === 'page-player' && m.blow.down === 3.5)
  check(blastEchoIdx > 0 && releasedLogIdx >= blastEchoIdx, `rule world.blast posts echo.blast before released log (echoIdx=${blastEchoIdx - 1}, logIdx=${releasedLogIdx})`)
  check(pageBlow?.blow.hit?.damage.kind === 'explosion' && pageBlow.blow.hit.damage.radius === 6 &&
    pageBlow.blow.hit.from.x === 705, `a rule blast sends its damage contact with knockdown (${JSON.stringify(pageBlow ?? null)})`)

  // Scripted movement is safe. Rule projectiles and cannon balls report distinct damage causes.
  const PUSH_RULE = `on('said', (world, e) => {
    if (e.text === 'launch') world.push('cannon-target', { to: [1, 0, 0], speed: 330 })
    if (e.text === 'hazard') world.throw({ from: [672, 211, 4140], to: [1, 0, 0], speed: 430, size: 2, material: 'wood' })
  })`
  w.postMessage({ ask: { by: 'test', rule: { id: 'push-test', name: 'Push', source: PUSH_RULE } } })
  await wait(400)
  const shotAt = [705, 220, 4140]
  w.postMessage({ here: { by: 'cannon-target', name: 'Target', at: shotAt, yaw: 0 } })
  await ask({ seat: { op: 'say', by: 'target', text: 'launch' } })
  const launch = await until('scripted launch', () => messages.find((m) => m.blow?.by === 'cannon-target' && m.blow.push?.[0] === 330))
  check(launch && !launch.blow.hit, 'a scripted launch pushes a player without dealing damage')
  await ask({ seat: { op: 'say', by: 'target', text: 'hazard' } })
  const hazard = await until('rule damage', () => messages.find((m) => m.blow?.by === 'cannon-target' && m.blow.hit?.damage.kind === 'hazard'))
  check(hazard?.blow.hit.damage.speed >= 300 && hazard.blow.hit.from.x === 705, `a rule projectile reaches the intended page as a hazard (${JSON.stringify(hazard ?? null)})`)
  const cannon = () => {
    w.postMessage({ here: { by: 'cannon-player', name: 'Shooter', at: [662, shotAt[1], shotAt[2]], yaw: 0 } })
    return ask({ ask: { by: 'cannon-player', ball: { from: [674, shotAt[1] - 9, shotAt[2]], speed: [430, 0, 0], radius: 2, kind: 12 | (5 << 8) } } })
  }
  // (Nothing of another player's reaches someone in their first five seconds: rules/passive.mjs `FRESH`.)
  // (The rule's ball has pushed them by then, and lies still.)
  await wait(1500)
  const before = messages.length
  await cannon()
  for (let i = 0; i < 11; i++) { await wait(500); w.postMessage({ here: { by: 'cannon-target', name: 'Target', at: shotAt, yaw: 0 } }) }
  check(!messages.some((m) => m.blow?.by === 'cannon-target' && m.blow.hit?.damage.kind === 'weapon'), 'the cannon does not reach someone who has only just come')
  const shoved = () => messages.slice(before).filter((m) => m.blow?.by === 'cannon-target' && m.blow.push).map((m) => m.blow.push)
  check(shoved().length === 0, `nor does it push them (${JSON.stringify(shoved().slice(0, 3))})`)
  await cannon()
  const shot = await until('cannon damage', () => messages.find((m) => m.blow?.by === 'cannon-target' && m.blow.hit?.damage.kind === 'weapon'))
  check(shot?.blow.hit.damage.speed >= 300 && shot.blow.hit.from.z === shotAt[2],
    `the cannon contacts the target as a weapon (${JSON.stringify(shot ?? null)})`)
  check(shoved().length > 0, 'and it pushes them, once they are not new any more')
  const loose = await until('existing loose strike event', () => said.find((text) => text === 'struck Target by loose'))
  check(!!loose, 'rules still see a cannon impact as a loose strike')
  check(!messages.some((m) => m.blow?.by === 'cannon-player' && m.blow.hit?.damage.kind === 'weapon'), 'the cannon does not damage its shooter')

  // 5. #410 item 10: Taking a living thing away (`like: null`) does NOT fire `broke`, crash stimulus, or duplicate `gone`.
  const TAKE_RULE = `
  on('start', (world) => { world.actor('keeper', { name: 'Keeper', at: [700, 4090] }); world.keep.broke = 0 })
  on('broke', (world) => { world.keep.broke++; world.actor('keeper', { say: 'BROKE ' + world.keep.broke }) })
  on('said', (world, e) => {
    if (e.text === 'spawn-kart') world.thing('k1', { like: 'kart', at: [740, 4072], yaw: 0 })
    if (e.text === 'vanish-kart') world.thing('k1', { like: null })
  })
  `
  w.postMessage({ ask: { by: 'test', rule: { id: 'keeper', name: 'Keeper', source: TAKE_RULE } } })
  await wait(400)
  await ask({ seat: { op: 'say', by: 'target', text: 'spawn-kart' } })
  const spawned = await until('kart alive', () => messages.find((m) => m.living?.thing === 'keeper-k1' && m.living.body > 0), 4000)
  check(!!spawned, 'rule spawned kart k1')
  messages.length = 0
  said.length = 0
  const cityBefore = await ask({ city: true })
  const crashesBefore = (cityBefore.city?.recentEvents ?? []).filter((e) => e.kind === 'crash').length
  await ask({ seat: { op: 'say', by: 'target', text: 'vanish-kart' } })
  await until('kart gone', () => messages.find((m) => m.echo?.gone === 'keeper-k1'), 4000)
  await wait(300)
  const goneEchoes = messages.filter((m) => m.echo?.gone === 'keeper-k1').length
  const cityAfter = await ask({ city: true })
  const crashesAfter = (cityAfter.city?.recentEvents ?? []).filter((e) => e.kind === 'crash').length
  const brokeSaid = said.some((t) => t.startsWith('BROKE'))
  check(goneEchoes === 1 && !brokeSaid && crashesAfter === crashesBefore, `taking living thing away emits 1 gone echo, no broke event, and no crash stimulus (gone=${goneEchoes}, broke=${brokeSaid}, crashes=${crashesBefore}->${crashesAfter})`)

  // 6. #410 item 7: Pickup refused when lay cannot put down the currently held thing (first thing is not overwritten).
  // Fill a solid column around page-player so put() finds no free cells for thing A, then try to pick up thing B.
  const holdRowsA = [705, 706, 158, 4050, 8]
  const holdRowsB = [708, 709, 158, 4050, 8]
  w.postMessage({ here: { by: 'picker', name: 'Picker', at: [760, 174.5, 4050], yaw: 0 } })
  await wait(100)
  w.postMessage({ ask: { by: 'picker', hold: 'thing-a', name: 'Thing A' }, rows: holdRowsA })
  await until('thing-a held', () => messages.find((m) => m.echo?.thing?.id === 'thing-a' && m.echo.thing.held === 'picker'), 3000)
  // Fill every cell from y=140 to y=180 at x=758..762, z=4048..4052 so thing-a has zero room to be placed at picker's feet.
  const wallRows = []
  for (let y = 140; y <= 180; y++) for (let z = 4048; z <= 4052; z++) wallRows.push(758, 763, y, z, 8)
  w.postMessage({ ask: { by: 'test', edit: [1, wallRows.length / 5, ...wallRows], release: [760, 181, 4050] } })
  await wait(200)
  messages.length = 0
  w.postMessage({ ask: { by: 'picker', hold: 'thing-b', name: 'Thing B' }, rows: holdRowsB })
  const refusedHold = await until('refused hold', () => messages.find((m) => m.refused?.hold === 'thing-b'), 3000)
  const heldB = messages.find((m) => m.echo?.thing?.id === 'thing-b')
  check(!!refusedHold && !heldB, `pickup refused when currently held thing cannot be put down (refused=${JSON.stringify(refusedHold?.refused ?? null)})`)

  // 7. #398 item 1 (world.mjs half): An ask that throws while applying does NOT emit an echo before failing.
  const w2 = new Worker(worldUrl, { workerData: { core: corePath } })
  const echoes2 = []
  await new Promise((res) => {
    w2.on('message', (m) => { if (m.ready === true) res(); if (m.echo) echoes2.push(m.echo) })
  })
  const crashed = new Promise((res) => {
    w2.on('error', (e) => res(String(e)))
    w2.on('exit', (code) => res(`exit ${code}`))
  })
  w2.postMessage({ ask: { by: 'bad', edit: [1, 1, 700, 701, 158, 4050, 8], release: null } })
  const whyCrash = await crashed
  check(!!whyCrash && echoes2.length === 0, `ask that throws during apply emits no echo before failing (err=${whyCrash.slice(0, 60)}, echoes=${echoes2.length})`)

  // 8. Audit #451x#438: Seat leaving beside a wall places held thing whole nearby (instead of leaving it orphaned in a gone holder's hand),
  //    and leaving in a completely unplaceable enclosure emits echo.gone so the thing is never stranded.
  const wallSeat = await ask({ seat: { op: 'join', by: 'wall-leaver', at: [740, 4050] } })
  check(!!wallSeat.you, `wall-leaver joined (${wallSeat.you?.at?.join(',') ?? wallSeat.error})`)
  const [wx, wy, wz] = wallSeat.you.at
  // Pick up crate-wall first (from nearby clear ground), then build a solid wall directly to +X of wall-leaver so a 5-wide crate centered at wx overlaps the wall.
  const crateRows = []
  for (let y = wy; y < wy + 3; y++) for (let z = wz - 1; z <= wz + 1; z++) crateRows.push(wx - 12, wx - 7, y, z, 10)
  messages.length = 0
  w.postMessage({ ask: { by: 'wall-leaver', hold: 'crate-wall', name: 'Wall Crate' }, rows: crateRows })
  const heldWall = await until('crate-wall held', () => messages.find((m) => m.echo?.thing?.id === 'crate-wall' && m.echo.thing.held === 'wall-leaver'), 3000)
  check(!!heldWall, 'wall-leaver holds crate-wall')
  const sideWall = []
  for (let y = wy; y < wy + 25; y++) for (let z = wz - 3; z <= wz + 3; z++) sideWall.push(wx + 1, wx + 5, y, z, 8)
  w.postMessage({ ask: { by: 'test', edit: [1, sideWall.length / 5, ...sideWall], release: [wx + 3, wy + 26, wz] } })
  await wait(200)
  // Interactive put directly into the wall at [wx, wy, wz] is refused without truncating.
  messages.length = 0
  w.postMessage({ ask: { by: 'wall-leaver', put: true, at: [wx, wy, wz] } })
  const refusedWallPut = await until('refused wall put', () => messages.find((m) => m.refused?.by === 'wall-leaver'), 3000)
  check(!!refusedWallPut, `interactive put beside wall still refused (${refusedWallPut?.refused?.why ?? 'none'})`)
  // Leaving beside the wall must place crate-wall back in the world nearby with all 9 rows intact!
  messages.length = 0
  await ask({ seat: { op: 'leave', by: 'wall-leaver' } })
  const putOnLeave = await until('crate-wall put on leave', () => messages.find((m) => m.echo?.put === 'crate-wall' && m.echo.thing?.held === null), 3000)
  check(!!putOnLeave && putOnLeave.echo.edit?.[1] === 9, `leaving beside wall puts crate-wall back in world whole (put=${!!putOnLeave}, rows=${putOnLeave?.echo?.edit?.[1]})`)

  // Join seal-leaver, pick up a 25-tall pillar first, then place a wide ceiling slab at sy + 10 covering ±56 cells around them (and origin) so it cannot fit anywhere.
  const sealSeat = await ask({ seat: { op: 'join', by: 'seal-leaver', at: [720, 4050] } })
  check(!!sealSeat.you, `seal-leaver joined (${sealSeat.you?.at?.join(',') ?? sealSeat.error})`)
  const [sx, sy, sz] = sealSeat.you.at
  const pillarRows = []
  for (let y = sy; y < sy + 25; y++) pillarRows.push(sx - 1, sx + 1, y, sz, 10)
  messages.length = 0
  w.postMessage({ ask: { by: 'seal-leaver', hold: 'pillar-sealed', name: 'Tall Pillar' }, rows: pillarRows })
  const heldPillar = await until('pillar held', () => messages.find((m) => m.echo?.thing?.id === 'pillar-sealed' && m.echo.thing.held === 'seal-leaver'), 3000)
  check(!!heldPillar, 'seal-leaver holds pillar-sealed')
  const sealRows = []
  for (let z = sz - 56; z <= sz + 56; z++) sealRows.push(sx - 56, sx + 56, sy + 10, z, 8)
  w.postMessage({ replay: [1, sealRows.length / 5, ...sealRows] })
  await wait(100)
  messages.length = 0
  await ask({ seat: { op: 'leave', by: 'seal-leaver' } })
  const lostOnLeave = await until('pillar gone on leave', () => messages.find((m) => m.echo?.gone === 'pillar-sealed'), 3000)
  check(!!lostOnLeave, `leaving with unplaceable held thing emits echo.gone instead of stranding it (gone=${lostOnLeave?.echo?.gone ?? 'none'})`)
} finally {
  await w.terminate()
}

if (failures.length) {
  console.error(`\nblows-swap FAILED (${failures.length}):\n  - ${failures.join('\n  - ')}`)
  process.exit(1)
}
console.log('\nblows-swap: all checks passed')
