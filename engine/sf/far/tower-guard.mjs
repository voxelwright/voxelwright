// One private pilot can replace only a survey tile clear of every landmark, including
// the ones whose faces ship separately. Use the release's own rule bundle and frame.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { farHeader } from '../../page/far-faces.ts'
import { loadLandmarksInto } from '../landmarks.mjs'
import { stand } from './landmark-faces.mjs'

const [sf, tile, band] = process.argv.slice(2)
const bay = join(sf, '..', 'bay')
const core = new WebAssembly.Instance(new WebAssembly.Module(
  readFileSync(new URL('../../page/core.wasm', import.meta.url)))).exports
if (!loadLandmarksInto(core, readFileSync(join(bay, 'landmarks.bin')))) throw new Error('missing landmark rules')
const [x, z] = tile.split('_').map(v => (Number(v) + 0.5) * 5000)
for (const hero of JSON.parse(readFileSync(join(bay, 'heroes.json')))) {
  const { at } = stand(hero)
  const radius = i => Math.max(Math.abs(core.hero_reach(hero.sort, i)), Math.abs(core.hero_reach(hero.sort, i + 3)))
  const reach = 10 * Math.hypot(radius(0), radius(2))
  if (!Number.isFinite(reach) || Math.hypot(at.x - x, at.z - z) <= reach + Math.hypot(2500, 2500)) {
    throw new Error('tile near landmark')
  }
}

// Older releases use grouped bytes without deltas in band 1.
const { head } = farHeader(readFileSync(band))
if (!head.grouped) throw new Error('expected grouped FAR1')
console.log(head.delta ? 'delta' : 'plain')
