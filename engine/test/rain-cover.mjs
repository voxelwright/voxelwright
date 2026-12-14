// The player's own body carries an explicit rain-cover flag (#1666), so its clothes stay dry under an awning with
// character GI off, as a sheltered pedestrian's do. Drives the real producer (person.ts) over a synthetic world:
// a roof in, `sheltered` out; open sky, leaves or water overhead, not sheltered; and a bounded number of lookups.
//
//   node test/rain-cover.mjs
import { readFileSync } from 'node:fs'
import { COVER_REACH, coveredOverhead, rainCover } from '../page/rain-cover.ts'
import { person } from '../page/person.ts'

let failed = 0
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++ }

// 1. The column rule (local-lights.ts `covered`): brick 3 m up shelters, leaves and water do not, nothing past 8 m.
const at = (m, y0) => (x, y) => (y === y0 ? m : 0)
check(coveredOverhead(at(8, 130), 0, 100, 0), 'brick 3 m over the head shelters')
check(coveredOverhead(at(8 | (5 << 8), 130), 0, 100, 0), 'a painted kind is read by its material (low 4 bits)')
check(!coveredOverhead(at(13, 130), 0, 100, 0), 'leaves overhead do not count')
check(!coveredOverhead(at(5, 130), 0, 100, 0), 'water overhead does not count')
check(!coveredOverhead(at(8, 100 + COVER_REACH + 1), 0, 100, 0), 'nothing past 8 m counts')
check(!coveredOverhead(() => 0, 0, 100, 0), 'open sky is open')

// 2. Throttled: a body standing still asks the column once, not every frame.
{
  const probe = rainCover(at(8, 130))
  for (let i = 0; i < 300; i++) probe.at([0.5, 80, 0.5], i * 1)
  check(probe.lookups <= 50, `standing still for 300 frames asks ${probe.lookups} cells (one column, at most ${COVER_REACH})`)
  const open = rainCover(() => 0)
  for (let i = 0; i < 60; i++) open.at([i * 0.3, 80, 0], i * 16)
  check(open.lookups <= COVER_REACH * 60 && open.lookups / 60 <= COVER_REACH, `walking 60 frames under open sky: ${open.lookups} lookups, at most ${COVER_REACH} a probe`)
}

// 3. The producer: person.ts sets `sheltered` on the player's own Person from the world it is given.
{
  globalThis.matchMedia = () => ({ matches: false })
  globalThis.document = {
    createElement: () => ({ id: '', hidden: true, style: {}, append() {}, remove() {}, setAttribute() {}, classList: { add() {}, remove() {}, toggle() {} } }),
    head: { append() {} }, body: { append() {} }, documentElement: { classList: { contains: () => false }, dataset: {} },
  }
  // An awning slab over x < 1000 cells, 2.5 m over the pavement at y = 0; leaves over 1500 <= x < 2000; open beyond.
  let lookups = 0
  const kind = (x, y) => {
    lookups++
    if (y < 0) return 6
    if (y >= 40 && y <= 42) return x < 1000 ? 8 : x >= 1500 && x < 2000 ? 13 : 0
    return 0
  }
  const folk = { from: [] }
  const me = person({
    pose: { x: 70, y: 5, z: 407, yaw: 0, pitch: 0 }, own: true, send() {}, wake() {}, kind,
    input: { held: () => false, stick: [0, 0], turn: () => [0, 0], always: () => () => {}, push: () => () => {} },
    folk, view: 'behind',
  })
  me.walk(true)
  const shownAt = (x) => {
    me.heard({ figure: 1, bodies: 1, steps: 2 }, { figures: [{ id: 1, com: [2, 9, 2] }], moves: [{ id: 1, pos: [x, 18, 4070] }], live: [{ id: 1, frame: [0, 0, 0, 1], feet: 1, aloft: false }] })
    me.frame(1 / 60)
    return folk.from[0]({}, 1)[0]
  }
  const under = shownAt(700)
  check(under?.own === true && under.sheltered === true, `the player under the awning is sheltered (feet y ${under?.at?.[1]?.toFixed(1)}, sheltered ${under?.sheltered})`)
  const open = shownAt(2600)
  check(open?.sheltered === false, `the player in the open street is exposed (sheltered ${open?.sheltered})`)
  const leafy = shownAt(1700)
  check(leafy?.sheltered === false, `the player under a tree's leaves is exposed, as SF's screen rain has it (sheltered ${leafy?.sheltered})`)
  const back = shownAt(400)
  check(back?.sheltered === true, `stepping back under cover shelters again (sheltered ${back?.sheltered})`)
}

// 4. The renderer honours the flag for the player as for anyone (characters.ts instance exposure).
const chars = readFileSync(new URL('../../kits/characters/characters.ts', import.meta.url), 'utf8')
check(/sheltered \? 0 : 1/.test(chars) && !/p\.own[^\n]*sheltered/.test(chars), 'characters.ts dries any sheltered body, the player included')

if (failed) { console.log(`\n${failed} failed`); process.exit(1) }
console.log('\nrain-cover: all passed')
