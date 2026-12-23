// The Golden Gate as it ships, in a core of its own, and where the jetpack's case stands on it (#2451).
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { landmarksBin } from '../../../../engine/sf/landmarks.mjs'
import { here } from '../../../../engine/test/kit.mjs'
import { place } from '../../../../engine/runtime/utm.ts'
import { casePlace } from '../../places/sf/features/jetpack-find.ts'

const { exports: core } = await WebAssembly.instantiate(await WebAssembly.compile(readFileSync(join(here, 'page/core.wasm'))))
const landmarks = landmarksBin()
core.bay_begin()
const room = core.bay_room(landmarks.length)
new Uint8Array(core.memory.buffer, room, landmarks.length).set(landmarks)
assert.ok(core.world_landmark_load() > 0, 'the core reads the landmarks that ship')
export { core }
export const hero = JSON.parse(readFileSync(join(here, 'sf/heroes.json'), 'utf8')).find((h) => h.sort === 2)
export const line = (sort, u, which) => core.hero_line(sort, u, which)
export const at = casePlace(hero, line)
/** A place on the bridge's deck (world m): so far along it from its middle towards the north, and out from its line on the bay side. */
export function onDeck(along, out) {
  const c = place(...hero.at), to = place(...hero.toward), long = Math.hypot(to.x - c.x, to.z - c.z), ax = (to.x - c.x) / long, az = (to.z - c.z) / long
  return [c.x / 10 + along * ax - out * az, hero.foot + line(2, along, 1), c.z / 10 + along * az + out * ax]
}
