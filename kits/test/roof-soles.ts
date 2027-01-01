// #3138. Shoes stay on a roof or a raised platform after an ordinary jump or drop. Each landing is run far above the
// map's ground, with the page's `footGroundAt` on the real core, and the drawn, skinned soles are measured.
import assert from 'node:assert/strict'
import { LANDINGS, deepest, landing, walk } from './motion/soles.ts'

/** How far a sole may go into the roof (cm). On a street the same landings stay within 1 cm. */
const MOST = 1
const failures: string[] = []
for (const who of ['player-one', 'style-c']) for (const fps of [30, 60, 120]) for (const [name, run] of Object.entries(LANDINGS)) {
  const low = deepest(landing(walk({ ...run, who, fps }), fps))
  const line = `${who}, ${fps} Hz, ${name}: ${low.toFixed(1)} cm`
  console.log(low >= -MOST ? '  ok  ' : '  FAIL', line)
  if (low < -MOST) failures.push(line)
}
assert.deepEqual(failures, [], `soles more than ${MOST} cm into the roof`)
