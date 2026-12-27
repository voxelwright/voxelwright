// Somebody walking (#2580): the page's own person (`page/person.ts`) over a core, steered from place to place by where they
// look and how far the stick is pushed, and nothing else. Never put anywhere after the first step, never pushed, never
// jumping: an ask of the page for any of those is kept in `odd`, and a walk with one does not count.
//
// `explain` says afterwards why somebody stopped, from the cells of the world alone: `blocked` where no way leads on that a
// body fits through, `steering` where one does and they did not take it.
//
// Units are the core's: a cell is 10 cm, a tick is 1/60 s.
const stub = () => ({ firstChild: { data: '' }, hidden: false, textContent: '', dataset: {}, className: '', style: { setProperty() {}, removeProperty() {} }, classList: { add() {}, remove() {}, toggle() {} }, append() {}, prepend() {}, remove() {}, replaceChildren() {}, setAttribute() {}, addEventListener() {}, removeEventListener() {}, querySelector: stub, querySelectorAll: () => [] })

/** The page's person, in Node. Import `page/bay.ts` first where the world streams: it takes a `document` for a page's. */
async function page() {
  globalThis.document ??= { documentElement: stub(), head: stub(), body: stub(), createElement: stub, getElementById: () => null, querySelector: () => null, querySelectorAll: () => [], addEventListener() {}, removeEventListener() {} }
  globalThis.window ??= globalThis
  globalThis.innerWidth ??= 1280
  globalThis.innerHeight ??= 720
  globalThis.matchMedia ??= () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
  const [{ person }, { createToldScratch, read, readInto }] = await Promise.all([import('../../page/person.ts'), import('../../page/told.ts')])
  return { person, createToldScratch, read, readInto }
}

export const TICK = 1 / 60
/** How far the stick is pushed: half way is a walk (1.5 m/s), nine tenths a jog (3.8 m/s, what W alone does). */
export const PUSH = { walk: 0.5, jog: 0.9 }
/** Someone who comes no nearer in this many ticks is stuck. */
const PATIENCE = 120
/** The furthest a body on its feet goes in a tick (cells): a sprint is 1.2. */
const FURTHEST = 2

/** The highest floor within a step or a kerb of `near` with room for a body over it: the cell its feet are in, or null. */
export function standing(kind, x, z, near, reach = 12) {
  for (let y = near + reach; y >= near - reach; y--) if (kind(x, y - 1, z) && !Array.from({ length: 19 }, (_, h) => kind(x, y + h, z)).some(Boolean)) return y
  return null
}

/** Somebody put down once at `[x, y, z]` (the cell their feet are in) in a core that holds the ground there. */
export async function walker(core, [x, y, z], { pace = 'walk' } = {}) {
  const { person, createToldScratch, read, readInto } = await page()
  const asks = [], odd = [], scratch = createToldScratch(), stick = [0, 0], push = PUSH[pace]
  if (!push) throw new Error(`no pace ${pace}: ${Object.keys(PUSH).join(', ')}`)
  const pose = { x: (x + 0.5) / 10, y: (y + 17.5) / 10, z: (z + 0.5) / 10, yaw: 0, pitch: -0.1 }
  const me = person({
    send: (a) => asks.push(a), wake() {}, own: true, kind: (a, b, c) => core.world_kind(a, b, c), pose, seed: 1,
    input: { held: () => false, turn: () => [0, 0], stick, thumb: null, push: () => () => {} },
    hud: { panel: stub, cue: () => ({ remove() {} }), card() {}, notice() {} }, folk: { from: [], draw() {}, drop() {} },
  })
  const words = (at, n) => new Uint32Array(core.memory.buffer, at, n).slice()
  const floats = (list) => { const at = core.edits_room(list.length); new Float32Array(core.memory.buffer, at, list.length).set(list) }
  const trail = []
  let ticks = 0, off = 0, longestOff = 0, furthest = 0, last = null, grounded = false, spawned = false

  /** What mover.ts does with a person's asks, in its order. */
  const work = (a) => {
    if (a.figure) {
      if (spawned) return odd.push(`put down again at tick ${ticks}`)
      const { low, size, motor } = a.figure, n = core.living_figure(...low, ...size), told = read(words(core.bodies_words(), n)), figure = core.living_last()
      if (!figure) throw new Error(`the core made no body at ${x},${y},${z}`)
      spawned = true
      floats(motor); core.living_motor(figure, motor.length)
      me.heard({ figure, bodies: core.bodies_count() }, told)
      return
    }
    if (a.walk) { if (a.walk.jump || a.walk.rise) odd.push(`left the ground at tick ${ticks}`); core.living_walk(a.walk.id, a.walk.heading, a.walk.go, a.walk.side, a.walk.rise, a.walk.jump ? 1 : 0) }
    if (a.motor) { floats(a.motor.numbers); core.living_motor(a.motor.id, a.motor.numbers.length) }
    if (a.ways) core.living_ways(a.ways.id, a.ways.fall, a.ways.climb)
    if (a.down) core.living_down(a.down.id, ...a.down.way, a.down.cling ? 1 : 0)
    if (a.vanish !== undefined) core.living_vanish(a.vanish)
    // Neither is ever done: whoever is put or pushed somewhere has not walked there.
    if (a.place) odd.push(`put elsewhere at tick ${ticks}`)
    if (a.kick) odd.push(`pushed at tick ${ticks}`)
  }
  const settle = () => { while (asks.length) work(asks.shift()) }
  const tick = () => {
    me.frame(TICK)
    settle()
    me.asked(0)
    const n = core.bodies_advance(TICK), told = readInto(words(core.bodies_words(), n), scratch), at = core.bodies_draw_moves()
    if (told.broke.length || told.edits.length) odd.push(`broke the world at tick ${ticks}`)
    for (const l of told.live) if (l.id === me.id) grounded = l.feet > 0
    me.heard({ step: true, steps: core.bodies_last_steps(), steppedSeconds: core.bodies_last_dt(), simDt: core.bodies_last_pose_dt(), poseHorizon: core.bodies_pose_horizon(), bodies: core.bodies_count(), drawMoves: words(at, 2 + words(at, 2)[1]) }, told)
    settle()
    ticks++
    const now = me.feet?.at
    if (!now) return
    if (last) furthest = Math.max(furthest, Math.hypot(now[0] - last[0], now[1] - last[1], now[2] - last[2]))
    last = [...now]
    off = grounded ? 0 : off + 1
    longestOff = Math.max(longestOff, off)
    if (ticks % 10 === 0) { trail.push([...now.map((v) => +v.toFixed(2)), grounded ? 1 : 0]); if (trail.length > 36) trail.shift() }
  }

  me.walk(true)
  settle()
  for (let i = 0; i < 40; i++) tick()

  return {
    get feet() { return [...me.feet.at] },
    get grounded() { return grounded },
    get ticks() { return ticks },
    get trail() { return trail.slice() },
    /** What is wrong with how they got here, whatever they reached. */
    get cheats() { return furthest > FURTHEST ? [...odd, `went ${furthest.toFixed(1)} cells in a tick`] : [...odd] },
    get longestOff() { return longestOff },
    /** Stands still. */
    rest(n) { stick[1] = 0; for (let i = 0; i < n; i++) tick() },
    /** Walks to the middle of a column. True once there, false once they come no nearer. */
    to([tx, tz], near = 1.2) {
      let best = Infinity, since = 0
      for (;;) {
        const [fx, , fz] = me.feet.at, dx = tx + 0.5 - fx, dz = tz + 0.5 - fz, far = Math.hypot(dx, dz)
        if (far <= near) { stick[1] = 0; return true }
        if (far < best - 0.25) { best = far; since = 0 } else if (++since > PATIENCE) { stick[1] = 0; return false }
        pose.yaw = Math.atan2(dz, dx) + Math.PI / 2
        stick[1] = -Math.min(push, Math.max(0.12, far * 0.09))
        tick()
      }
    },
    leave() { me.walk(false); settle(); core.bodies_advance(TICK) },
  }
}

/** A step up or down a leg takes, and the box over it: 0.3 to 1.8 m over the feet. */
const STEP = 3, BODY_LOW = 3, BODY_HIGH = 18
const disc = (r) => { const out = []; for (let i = -r; i <= r; i++) for (let j = -r; j <= r; j++) if (Math.hypot(i, j) <= r) out.push([i, j]); return out }

/**
 * Why somebody at `feet` did not come to `target` (`[x, z]`, and `y`: how high its floor is, where that is known). Looks at the
 * cells between and round them only. `blocked`: nothing even 30 cm wide leads there; `tight`: something that wide does, but nothing half a metre wide;
 * `steering`: a way does. `at` is the first cell in the way of a straight line, or the first column with no floor on it.
 */
export function explain(kind, feet, target, y = null, { around = 45, most = 40_000 } = {}) {
  const seen = new Map()
  const solid = (a, b, c) => { const key = `${a},${b},${c}`; let k = seen.get(key); if (k === undefined) seen.set(key, k = kind(a, b, c)); return k }
  const from = [Math.floor(feet[0]), Math.round(feet[1]), Math.floor(feet[2])]
  const inTheWay = (a, b, c, wide) => { for (const [i, j] of wide) for (let h = BODY_LOW; h < BODY_HIGH; h++) if (solid(a + i, b + h, c + j)) return [a + i, b + h, c + j]; return null }
  /** The floor of a column that can be stepped on from one at `b`. */
  const floor = (a, b, c) => { for (let h = STEP; h >= -STEP; h--) if (solid(a, b + h - 1, c) && !solid(a, b + h, c)) return b + h; return null }
  const leads = (wide) => {
    const box = [0, 2].map((i) => [Math.min(from[i], target[i / 2]) - around, Math.max(from[i], target[i / 2]) + around])
    const queue = [from], had = new Set([from.join()])
    for (let n = 0; n < queue.length && n < most; n++) {
      const [a, b, c] = queue[n]
      if (Math.hypot(a - target[0], c - target[1]) <= 1.5 && (y === null || Math.abs(b - y) <= 2)) return true
      for (const [i, j] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const p = a + i, q = c + j
        if (p < box[0][0] || p > box[0][1] || q < box[1][0] || q > box[1][1]) continue
        const up = floor(p, b, q)
        if (up === null || had.has(`${p},${up},${q}`)) continue
        had.add(`${p},${up},${q}`)
        if (!inTheWay(p, up, q, wide)) queue.push([p, up, q])
      }
    }
    return false
  }
  const why = leads(disc(2)) ? 'steering' : leads(disc(1)) ? 'tight' : 'blocked'
  // Straight on from where they are: what is met first.
  const long = Math.hypot(target[0] - from[0], target[1] - from[2]), steps = Math.max(1, Math.ceil(long))
  let b = from[1]
  for (let n = 1; n <= steps; n++) {
    const a = Math.round(from[0] + (target[0] - from[0]) * n / steps), c = Math.round(from[2] + (target[1] - from[2]) * n / steps), up = floor(a, b, c)
    if (up === null) return { why, at: [a, b, c], met: solid(a, b, c) ? 'step' : 'drop', kind: solid(a, b, c) }
    const hit = inTheWay(a, up, c, disc(2))
    if (hit) return { why, at: hit, met: 'wall', kind: solid(...hit) }
    b = up
  }
  return { why, at: null, met: null, kind: 0 }
}

/** Clear cells over a column's floor, its feet in cell `y`; `most` where there are more. Under 18 nobody stands up there. */
export function headroom(kind, [x, z], y, most = 40) {
  let n = 0
  while (n < most && !kind(x, y + n, z)) n++
  return n
}

/** The walks between a door on open ground and the kerb, by key: `KEY x z x z ...` a line, from the approach to the kerb. */
export function yardWays(text) {
  const ways = new Map()
  if (text && !text.endsWith('\n')) throw new Error('the ways are cut short')
  for (const line of text.split('\n').slice(0, -1)) {
    const [id, ...rest] = line.split(' ')
    if (!/^[0-9a-f]+( -?\d+ -?\d+)+$/.test(line) || !rest.map(Number).every(Number.isSafeInteger)) throw new Error(`not a way to the kerb: ${line.slice(0, 60)}`)
    if (ways.has(id)) throw new Error(`${id} has two ways to the kerb`)
    ways.set(id, { line, way: Array.from({ length: rest.length / 2 }, (_, i) => [Number(rest[i * 2]), Number(rest[i * 2 + 1])]) })
  }
  return ways
}

/**
 * The buildings `core/examples/fit_rooms.rs` found a way through, from its output: one a line, `KEY open BANKS`, then x z pairs
 * (the approach, the middle of the stair, seven of the route) and how high each floor is. `open-yard` in place of `open` is a
 * door on open ground. Its `way` to the kerb is in `ways`, the text of the ways file: exactly one for each of these and for no
 * other building, from its own approach. Any other line is left out.
 */
export function openPlans(text, ways = null) {
  const kerbs = yardWays(ways ?? '')
  const plans = text.split('\n').filter((line) => ['open', 'open-yard'].includes(line.split(' ')[1])).map((line) => {
    const [id, word, ...rest] = line.trim().split(/\s+/), n = rest.map(Number)
    if (!/^[0-9a-f]+$/.test(id) || n.length < 20 || !n.every(Number.isInteger)) throw new Error(`not a building's route: ${line.slice(0, 60)}`)
    const pairs = Array.from({ length: 9 }, (_, i) => [n[1 + i * 2], n[2 + i * 2]])
    const plan = { id, approach: pairs[0], stair: pairs[1], route: pairs.slice(2), floors: n.slice(19) }
    if (word === 'open') return plan
    const found = kerbs.get(id)
    if (!found) throw new Error(`${id} has a door on open ground and no way to the kerb${ways === null ? ': give --ways' : ''}`)
    kerbs.delete(id)
    if (found.way[0].join() !== plan.approach.join()) throw new Error(`the way of ${id} does not start at its approach`)
    return { ...plan, way: found.way }
  })
  for (const id of kerbs.keys()) throw new Error(`${id} has a way to the kerb and no open-yard route`)
  return plans
}

/**
 * Every place on the way from the street to the top landing, in order: from the approach, or from the kerb where a `way` leads
 * there. `y`: the cell feet are in there, where the plan says. `pair`: which one of its `way` a place is.
 */
export function wayUp({ approach, route, floors, way: yard = null }) {
  const street = yard?.map((at, pair) => ({ at, y: null, stage: !pair ? 'approach' : pair === yard.length - 1 ? 'kerb' : `way ${pair}`, pair })).reverse()
  const way = [...(street ?? [{ at: approach, y: null, stage: 'approach' }]), { at: route[0], y: floors[0] + 1, stage: 'door' }, { at: route[1], y: floors[0] + 1, stage: 'lobby' }, { at: route[2], y: floors[0] + 1, stage: 'landing 0' }]
  for (let n = 1; n < floors.length; n++) {
    // (The platform between two flights is half way up, `Plan::tread`: known, so that the one a storey below is not taken for it.)
    const stage = `flight ${n}`, half = floors[n - 1] + Math.trunc((floors[n] - floors[n - 1]) / 2) + 1
    way.push({ at: route[3], y: floors[n - 1] + 1, stage }, { at: route[4], y: half, stage }, { at: route[5], y: half, stage }, { at: route[6], y: floors[n] + 1, stage }, { at: route[2], y: floors[n] + 1, stage: `landing ${n}` })
  }
  return way
}

/** How far feet may be from a floor's own height and still stand on it (cells): the leg is a spring. */
export const LEVEL = 1.5
/** How far from the column they were put down over somebody may settle, and how near it they end (cells). */
export const PATCH = 3

/**
 * The cell feet are in at the kerb end of a `way`, from the one at its start, along the ground between. Something in the way is
 * passed over: it is for the walk to run into. Null where nobody can stand at the kerb.
 */
async function kerbHeight(kind, way, y, near) {
  let missed = 0
  for (const [n, [x, z]] of way.entries()) {
    const [u, v] = way[Math.max(0, n - 1)], long = Math.max(Math.abs(x - u), Math.abs(z - v), 1)
    for (let i = 1; i <= long; i++) {
      const a = Math.round(u + (x - u) * i / long), c = Math.round(v + (z - v) * i / long)
      await near([a, c])
      const up = standing(kind, a, c, y, Math.min(12, STEP + missed))
      if (up === null) missed++; else { y = up; missed = 0 }
    }
  }
  return missed ? null : y
}

/**
 * One person, once: from the street in at the door, up through every floor to the top landing, and back out to where they began.
 * With a `way` they begin at its kerb end, walk it to the approach first, and end at that kerb. `trod` then has each place of
 * the way they came to: `in` or `out`, which pair of it, their feet and the tick.
 * `outcome`: `passed`, or what stopped them: `blocked`, `tight` or `steering` (see `explain`), `height` (they came to the right
 * column on another level; `blocked` where the ceiling is too low to stand up on it), `start` (nowhere to stand outside), `cheat`.
 * `lowest` is the least headroom of any floor they stood on.
 */
export async function visit(core, plan, { pace = 'walk', stream = null } = {}) {
  const kind = (x, y, z) => core.world_kind(x, y, z), way = wayUp(plan), [x, z] = way[0].at, yard = !!plan.way
  const from = { id: plan.id, floors: plan.floors.length, climb: plan.floors.at(-1) - plan.floors[0], pace }
  let streamed = plan.approach
  const near = async (here) => { if (stream && Math.hypot(here[0] - streamed[0], here[1] - streamed[1]) > 60) { streamed = here; await stream(...here) } }
  await stream?.(...streamed)
  const nowhere = ({ stage, at }) => ({ ...from, outcome: 'start', top: -1, returned: false, ticks: 0, stopped: { stage, at: [at[0], null, at[1]] } })
  let y = standing(kind, ...plan.approach, plan.floors[0] + 1)
  if (y === null) return nowhere({ stage: 'approach', at: plan.approach })
  if (yard) y = await kerbHeight(kind, plan.way, y, near)
  if (y === null) return nowhere(way[0])
  const who = await walker(core, [x, y, z], { pace }), began = who.feet, reached = [], trod = []
  // Settling can put the feet a column across a kerb from the requested
  // spawn. On the way back, finish the last step onto that same patch.
  way[0].at = [Math.floor(began[0]), Math.floor(began[2])]
  let top = -1, stopped = null, lowest = Infinity
  const follow = async (places, back) => {
    for (const place of places) {
      const { at, y: level, stage, pair } = place, here = who.feet
      await near([here[0], here[2]])
      const there = who.to(at, place === way[0] ? 0.5 : undefined), feet = who.feet
      const room = level === null ? null : headroom(kind, at, level)
      if (there && (level === null || Math.abs(feet[1] - level) <= LEVEL)) {
        if (room !== null) lowest = Math.min(lowest, room)
        if (stage.startsWith('landing')) { const n = Number(stage.slice(8)); if (!back) top = n; reached.push([back ? 'down' : 'up', n, +feet[1].toFixed(2), who.ticks]) }
        if (pair !== undefined) trod.push([back ? 'out' : 'in', pair, +feet[0].toFixed(2), +feet[2].toFixed(2), who.ticks])
        continue
      }
      const said = explain(kind, feet, at, level)
      stopped = { stage: `${stage}${back ? ', on the way back' : ''}`, feet: feet.map((v) => +v.toFixed(2)), toward: at, level, outcome: there ? room < BODY_HIGH ? 'blocked' : 'height' : said.why, headroom: room, met: said.met, at: said.at, kind: said.kind, trail: who.trail }
      return false
    }
    return true
  }
  let settled = null, returned = false
  // At a kerb the start is the proof of the street, so it has to be there and not somewhere below it.
  if (yard && Math.hypot(began[0] - x - 0.5, began[2] - z - 0.5) > PATCH) stopped = { stage: way[0].stage, feet: began.map((v) => +v.toFixed(2)), toward: [x, z], outcome: 'start' }
  else if (await follow(way.slice(1), false)) {
    who.rest(60)
    settled = { feet: who.feet.map((v) => +v.toFixed(2)), grounded: who.grounded }
    if (await follow(way.slice(0, -1).reverse(), true)) {
      who.rest(60)
      const end = who.feet
      returned = who.grounded && Math.abs(end[1] - began[1]) <= LEVEL && Math.hypot(end[0] - began[0], end[2] - began[2]) <= PATCH
      if (!returned) stopped = { stage: 'street, on the way back', feet: end.map((v) => +v.toFixed(2)), toward: way[0].at, level: +began[1].toFixed(2), outcome: 'height' }
    }
  }
  const cheats = who.cheats, { ticks, longestOff } = who
  who.leave()
  const outcome = stopped ? stopped.outcome : cheats.length ? 'cheat' : settled.grounded && Math.abs(settled.feet[1] - way.at(-1).y) <= LEVEL ? 'passed' : 'height'
  return { ...from, outcome, top, returned, ticks, longestOff, lowest, start: began.map((v) => +v.toFixed(2)), settled, reached, ...(yard ? { trod } : {}), ...(stopped ? { stopped } : {}), ...(cheats.length ? { cheats } : {}) }
}
