// Which of the towers given stand clear of every landmark, including the ones whose faces ship beside the release
// (own.mjs). Uses the release's own rule bundle. Called by towers.py: the towers' survey keys in, those too near out.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { loadLandmarksInto } from '../landmarks.mjs'
import { boxOf } from './delta.mjs'
import { stand } from './landmark-faces.mjs'

const [bay, ...ids] = process.argv.slice(2)
const core = new WebAssembly.Instance(new WebAssembly.Module(
  readFileSync(new URL('../../page/core.wasm', import.meta.url)))).exports
if (!loadLandmarksInto(core, readFileSync(join(bay, 'landmarks.bin')))) throw new Error('missing landmark rules')
const heroes = JSON.parse(readFileSync(join(bay, 'heroes.json'), 'utf8')).map((hero) => {
  const radius = (i) => Math.max(Math.abs(core.hero_reach(hero.sort, i)), Math.abs(core.hero_reach(hero.sort, i + 3)))
  const reach = 10 * Math.hypot(radius(0), radius(2))
  if (!Number.isFinite(reach)) throw new Error('landmark without a reach')
  return { ...stand(hero).at, reach }
})
console.log(JSON.stringify(ids.filter((id) => {
  const [x0, z0, x1, z1] = boxOf(id)
  return heroes.some((h) => Math.hypot(Math.max(x0 - h.x, 0, h.x - x1), Math.max(z0 - h.z, 0, h.z - z1)) <= h.reach)
})))
