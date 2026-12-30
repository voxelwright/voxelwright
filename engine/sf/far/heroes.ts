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
import type { CityLandmark } from '../landmark-tiles.ts'
import { landmarksBin, loadLandmarksInto } from '../landmarks.mjs'
import type { Point } from '../place-rules.ts'
import type { FarFrame, FarHead, FarListing, FarStyle } from './codec.ts'
import { landmarkBlocks, stand, type FacesCore, type LandmarkBlock } from './landmark-faces.ts'

/** A file of faces as a source's index.json lists it, for pack.ts. bake.py and landing/ina/matte.py write such sources too. `low` is its lowest cell. */
export interface SourceBlock extends Pick<LandmarkBlock, 'faces' | 'cell' | 'pos' | 'size'>, Partial<Pick<FarFrame, 'c0' | 'c2' | 'uw'>> {
  file: string
  layer: string
  low: number
  /** The landmark's. */
  name?: string
  /** The one tile its faces lie in, where the baker cut them so. */
  tile?: string
}
/** A source's index.json. */
export interface SourceIndex {
  village: string
  version: number
  /** The kilometre it is of: its west and south edge in UTM, kilometres (`551.7_4182.5`). */
  square?: string
  /** How its blocks without a `c0` and `c2` are turned, degrees. */
  turn?: number
  faces: number
  blocks: SourceBlock[]
  /** A bake of landmarks has none. */
  styles?: FarStyle[]
  sun: FarHead['sun']
  light?: FarListing['light']
  credit?: string
  /** The Ina wedge's: where its photograph was taken from, metres from the frame's corner. */
  camera?: { at?: number[] } | null
}
/** Where a landmark's rule stands: its place in cells, its turn in radians and its box along its own axes in metres. */
export interface LandmarkStand { name: string; sort: number; at: Point; turn: number; reach: number[] }
/** The index of the landmarks. `rules` changes when their shapes or places do. */
export interface LandmarkIndex extends SourceIndex { rules: string; stands: LandmarkStand[] }

const out = arg('out', join(homedir(), '.village', 'engine', 'sf', 'far', 'heroes'))
const core = (await WebAssembly.instantiate(readFileSync(join(here, 'page', 'core.wasm')), {})).instance.exports as FacesCore // (this repository's own, built with `offline-tools`)
const bundle = arg('bundle', null)
const bytes = bundle ? readFileSync(bundle) : landmarksBin()
const list = readFileSync(arg('list', join(here, 'sf', 'heroes.json')), 'utf8')
loadLandmarksInto(core, bytes)
// (One whose light by night alone is by rule, `only`, is the map's building: no faces of its own.)
const listed = (JSON.parse(list) as CityLandmark[]).filter((h) => h.only !== 'night')

rmSync(out, { recursive: true, force: true })
mkdirSync(out, { recursive: true })
const blocks: SourceBlock[] = []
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
const stands = listed.map((h): LandmarkStand => { const { at, turn } = stand(h); return { name: h.name, sort: h.sort, at: [at.x, at.z], turn, reach: [0, 1, 2, 3, 4, 5].map((i) => core.hero_reach(h.sort, i)) } })
const rules = createHash('sha256').update(bytes).update(list).digest('hex').slice(0, 16)
writeFileSync(join(out, 'index.json'), JSON.stringify({ village: 'far', version: 1, turn: 0, rules, faces: blocks.reduce((n, b) => n + b.faces, 0), blocks, stands, sun: null, credit: "© OpenStreetMap contributors, Overture Maps Foundation (landmarks' outlines); U.S. Geological Survey 3DEP (their feet)" } satisfies LandmarkIndex))
