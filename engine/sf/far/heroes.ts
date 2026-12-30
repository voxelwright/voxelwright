// @ts-nocheck
// Landmarks in the far model (#450): each landmark of the realm (sf/heroes.json) baked as faces from its rule in the
// core (core/src/landmarks.rs `faces`), the rule the world's own cells are made by near the eye. Written as a source
// for pack.ts, in the far model's faces (20 bytes each, page/far.ts), as landing/ina/heroes.mjs does for the Ina wedge.
//
//   node sf/far/heroes.ts [--out ~/.village/engine/sf/far/heroes]
//
// A landmark whose far model the Ina wedge already has (`far: "place"`) is not baked again, nor one that ships its own
// (`far: "own"`, own.ts). pack.ts leaves out the
// lidar's faces wherever a rule owns its place (landmarks.rs `owns`), so that the two are never drawn together.
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { arg, here } from '../../test/kit.mjs'
import { landmarksBin, loadLandmarksInto } from '../landmarks.mjs'
import { landmarkBlocks, stand } from './landmark-faces.ts'

const out = arg('out', join(homedir(), '.village', 'engine', 'sf', 'far', 'heroes'))
const core = (await WebAssembly.instantiate(readFileSync(join(here, 'page', 'core.wasm')), {})).instance.exports as unknown as import('../../page/core-abi.d.ts').CoreExports /* what core.wasm exports, from the generated core-abi.d.ts */
const bundle = arg('bundle', null)
const bytes = bundle ? readFileSync(bundle) : landmarksBin()
const list = readFileSync(arg('list', join(here, 'sf', 'heroes.json')), 'utf8')
loadLandmarksInto(core, bytes)
// (One whose light by night alone is by rule, `only`, is the map's building: no faces of its own.)
const listed = JSON.parse(list).filter((h: { only: string }) => h.only !== 'night')

rmSync(out, { recursive: true, force: true })
mkdirSync(out, { recursive: true })
const blocks = []
for (const hero of listed) {
  if (hero.far === 'place' || hero.far === 'own') continue
  const made = landmarkBlocks(core, hero)
  if (!made) { console.log(`no rule for ${hero.name}`); continue }
  for (const { words, faces, ...frame } of made) {
    const file = `hero-${hero.sort}-${blocks.length}.bin`
    writeFileSync(join(out, file), Buffer.from(words.buffer))
    blocks.push({ file, layer: 'hero', name: hero.name, faces, uw: [0, 0], low: 0, ...frame })
  }
  console.log(`${hero.name}: ${made.reduce((n, b) => n + b.faces, 0)} faces in cells of ${(hero.step ?? 8) / 10} m`)
}
// Where each rule stands, for pack.ts to leave the lidar's faces out where the rule owns its place.
const stands = listed.map((h) => { const { at, turn } = stand(h); return { name: h.name, sort: h.sort, at: [at.x, at.z], turn, reach: [0, 1, 2, 3, 4, 5].map((i) => core.hero_reach(h.sort, i)) } })
const rules = createHash('sha256').update(bytes).update(list).digest('hex').slice(0, 16)
writeFileSync(join(out, 'index.json'), JSON.stringify({ village: 'far', version: 1, turn: 0, rules, faces: blocks.reduce((n, b) => n + b.faces, 0), blocks, stands, sun: null, credit: "© OpenStreetMap contributors, Overture Maps Foundation (landmarks' outlines); U.S. Geological Survey 3DEP (their feet)" }))
