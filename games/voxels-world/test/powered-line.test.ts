// #2969. In a powered run the line is the player's: the page leads them round nothing and starts no move by itself, and the core
// decides what gives way. The real controller, clips, core and strike tool, over furniture as a café has it.
import assert from 'node:assert/strict'
import test from 'node:test'
import { createAppHsm } from '../../../engine/runtime/app-hsm.ts'
import { input } from '../../../engine/page/input.ts'
import { read } from '../../../engine/page/told.ts'
import { MATERIALS } from '../../../engine/rules/blows.ts'
import { course, FLOOR, START } from '../../../kits/test/motion/course.mjs'
import { localStrike } from '../places/sf/main/local-strike.ts'

type Box = [number, number, number, number, number, number]
type Lot = [material: string, ...boxes: Box[]]
// Cells: to the right, up, ahead. The body is 4 wide and 14 tall, its legs step up 4 by themselves.
const NEAR = 130, END = NEAR + 90
const table = (x: number): Lot[] => [['plaster', [x - 5, 4, NEAR, x + 5, 5, NEAR + 8]], ['wood', [x - 1, 0, NEAR + 3, x + 1, 4, NEAR + 5]]]
const things = {
  'a low table in line': table(0),
  'a table half a body to the side': table(6),
  'a bench': [['wood', [-12, 3, NEAR, 12, 4, NEAR + 4], [-11, 0, NEAR + 1, -9, 3, NEAR + 3], [9, 0, NEAR + 1, 11, 3, NEAR + 3]]],
  'a counter 10 high': [['wood', [-7, 0, NEAR, 7, 10, NEAR + 6]]],
  'a concrete planter': [['concrete', [-5, 0, NEAR, 5, 5, NEAR + 8]]],
  'a chair': [['wood', [-2, 4, NEAR, 3, 5, NEAR + 5], [-2, 5, NEAR + 4, 3, 10, NEAR + 5], [-2, 0, NEAR, -1, 4, NEAR + 1], [2, 0, NEAR, 3, 4, NEAR + 1], [-2, 0, NEAR + 4, -1, 4, NEAR + 5], [2, 0, NEAR + 4, 3, 4, NEAR + 5]]],
  'the step up at a shopfront': [['rock', [-60, 0, NEAR, 60, 2, NEAR + 200]]],
} satisfies Record<string, Lot[]>
type Thing = keyof typeof things
const rates = [30, 60, 120]

/** `hold`: the strike is held. `today`: the page is not told of it, which is what it did before. */
function runAt(thing: Thing, fps: number, { hold = true, tool = true, today = false, seconds = 5, jump = false } = {}) {
  const events = new EventTarget(), saved = { document: globalThis.document, addEventListener: globalThis.addEventListener }
  Object.assign(globalThis, { document: Object.assign(new EventTarget(), { documentElement: { dataset: {} } }), addEventListener: events.addEventListener.bind(events) })
  try {
    const { me, core, put, step } = course({ fps })
    put([[-80, -60, -10, 80, 0, 400]], MATERIALS.indexOf('rock'))
    for (const [material, ...boxes] of things[thing] as Lot[]) put(boxes, MATERIALS.indexOf(material))
    const controls = input(new EventTarget() as HTMLCanvasElement, { storage: null, hsm: createAppHsm({ host: null, attach: false }) })
    const strike = tool ? localStrike(controls, me, core, () => {}, () => false) : null
    strike?.pick(true)
    if (today) me.powered = null
    // As mover.ts has it: the strength is for this one step.
    const rows: { at: number[]; ahead: number; aside: number; rise: number; speed: number; take: string | null; held: boolean }[] = []
    let jumped = false
    for (let i = 0; i < seconds * fps; i++) {
      if (hold && i === Math.round(0.5 * fps)) controls.press!(true)
      // (The course steps the core inside its frame, so the strength is given before it, by what the page knows at its start.)
      const smash = strike?.smash(), had = core.living_smashed(me.id)
      if (smash) core.living_smash(smash.id, smash.mass)
      const ahead = rows.at(-1)?.ahead ?? 0, leaps = jump && !jumped && ahead > NEAR - 14
      if (leaps) jumped = true
      step(leaps ? ['KeyW', 'ShiftLeft', 'Space'] : ['KeyW', 'ShiftLeft'])
      const { live } = read(new Uint32Array(core.memory.buffer, core.bodies_words(), core.bodies_said()))
      if (smash) core.living_smash(smash.id, 0)
      strike?.step(1 / fps, live, smash ? core.living_smashed(me.id) - had : 0)
      const { at } = me.feet!
      rows.push({ at: [...at], ahead: START[1] - at[2], aside: at[0] - START[0], rise: at[1] - FLOOR, speed: live.find(l => l.id === me.id)?.speed ?? 0, take: me.climbing, held: !!strike?.wantsStep() })
    }
    return rows
  } finally { Object.assign(globalThis, saved) }
}
type Rows = ReturnType<typeof runAt>
const takes = (rows: Rows) => [...new Set(rows.flatMap(r => r.take ?? []))]
/** Up to the thing's far side: what comes after is nobody's line any more. */
const upTo = (rows: Rows) => { const out = rows.findIndex(r => r.ahead >= END); return out < 0 ? rows : rows.slice(0, out) }
const stopped = (rows: Rows) => rows.findIndex(r => r.ahead > NEAR - 12 && r.speed < 37)

for (const fps of rates) for (const thing of Object.keys(things) as Thing[]) test(`${thing}, ${fps} Hz: a powered runner keeps the line and is given no move`, () => {
  const rows = upTo(runAt(thing, fps)), stop = stopped(rows), own = stop < 0 ? rows : rows.slice(0, stop)
  assert.deepEqual(takes(own), [], 'no move of the page\'s own')
  // (Under 1.5 cells is what a contact may put a body aside. Led round, they go 5 and more.)
  const wide = Math.max(...own.map(r => Math.abs(r.aside)))
  assert.ok(wide < 1.5, `went ${wide.toFixed(1)} cells aside`)
  assert.ok(own.every(r => r.held || r.ahead < 30), 'one hold all the way')
  if (thing === 'a concrete planter') {
    assert.ok(stop >= 0 && rows[stop].ahead < NEAR, 'the planter stops them')
    assert.deepEqual(takes(rows), [], 'and no vault comes of the stop')
  }
  if (thing === 'the step up at a shopfront') {
    assert.equal(stop, -1, 'not held up by a step')
    assert.ok(rows.at(-1)!.ahead > END - 5 && Math.abs(rows.at(-1)!.rise - 2) < 0.5, 'up on it by their own legs')
  }
})

test('once something has stopped them they are helped round it as ever', () => {
  for (const fps of rates) {
    // (A flat top this low stops them today. Should the core come to break it, they go straight on and this has to be another thing.)
    const rows = runAt('a low table in line', fps, { seconds: 7 }), stop = stopped(rows), last = rows.at(-1)!
    assert.ok(stop >= 0)
    assert.ok(last.ahead > NEAR + 20 && last.aside > 4, `${fps} Hz: at ${last.ahead.toFixed(0)}, ${last.aside.toFixed(1)} aside`)
  }
})

test('a jump key still vaults, and ends the hold', () => {
  for (const fps of rates) {
    const rows = runAt('a low table in line', fps, { jump: true })
    assert.ok(takes(rows).length, `${fps} Hz`)
    assert.equal(rows.at(-1)!.held, false)
  }
})

test('without the strength every path is the one it was, to the last bit', () => {
  for (const fps of rates) for (const thing of Object.keys(things) as Thing[]) {
    const path = (o: Parameters<typeof runAt>[2]) => runAt(thing, fps, o).map(r => [...r.at, r.take])
    assert.deepEqual(path({ hold: false }), path({ tool: false }), `${thing}, ${fps} Hz`)
  }
  // The course would show it: unpowered they are led round a table, and the tool alone is what changes that.
  const led = (o: Parameters<typeof runAt>[2]) => Math.max(...runAt('a concrete planter', 60, o).filter(r => r.ahead < NEAR).map(r => Math.abs(r.aside)))
  const unled = led({}), off = led({ hold: false }), untold = led({ today: true })
  assert.ok(off > 4 && untold > 4 && unled < 1.5, JSON.stringify({ off, untold, unled }))
})
