// The far tiles that ship with the page and not in the pinned release (#2325): one for each landmark of sf/heroes.json
// marked `far: "own"`, whose cells are told by exact shapes. The release's far tiles were packed once from the brick
// bake, so a bridge rebuilt beside them stayed as it had been from 500 m on, in another colour, and its old faces stood in
// front of the new cells. Baked from landmarks.bin.br and kept beside it, this one is always of the bridge that ships.
//
//   node sf/far/own.ts [--bundle <landmarks.bin>]
//
// Writes sf/landmarks/far.json and sf/landmarks/far-<sort>.far.br. sf/build.ts copies them to bay/ and lists them in the
// page (`realm.bay.far`), and page/far.ts draws each instead of the release's faces of the same landmark.
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { brotliCompressSync, brotliDecompressSync, constants } from 'node:zlib'
import { arg, here } from '../../test/kit.mjs'
import type { OwnFar } from '../../page/far-own.ts'
import type { CityLandmark } from '../landmark-tiles.ts'
import { landmarksBin, loadLandmarksInto } from '../landmarks.mjs'
import type { Vec3 } from '../shapes.ts'
import { packFaces, type FaceRun, type FarSection } from './codec.ts'
import { landmarkBlocks, landmarkId, stand, type FacesCore } from './landmark-faces.ts'

/** A landmark's tile as landmarks/far.json lists it: `sort` says which landmark, `from` is a digest of what it was baked from. */
export interface OwnFarRecord extends Omit<OwnFar, 'file'> { sort: number; from: string }

const folder = join(here, 'sf', 'landmarks')
/** A far tile's side in 10 cm cells, and how many sizes of detail a run counts its faces down to (pack.ts). */
const SIZE = 5000, LODS = 7
/** A section's longest side, metres: one is drawn or left to the cells whole (page/far.ts `touchesChanged`). */
const SIDE = 204.8
/** Raised when this bakes the same landmark differently. */
const BAKED = 4
/** Matches `landmarks::FLAG_COATED_GLASS` in `core/src/landmarks.rs`. */
const FLAG_COATED_GLASS = 1 << 5
const sha = (...parts: (string | Uint8Array)[]) => parts.reduce((h, p) => h.update(p), createHash('sha256')).digest('hex')

/** One landmark's own record in the streamed pack. */
function record(bundle: Uint8Array, sort: number) {
  const view = new DataView(bundle.buffer, bundle.byteOffset, bundle.length)
  for (let i = 0, o = 16; i < view.getUint32(8, true); i++) {
    const long = view.getUint32(o, true), bytes = bundle.subarray(o + 4, o + 4 + long)
    if (view.getUint32(o + 4 + 8, true) === sort) return bytes
    o += 4 + long
  }
  throw new Error(`landmarks.bin holds no landmark ${sort}`)
}

function isCoated(bundle: Uint8Array, sort: number) {
  const rec = record(bundle, sort)
  const flags = new DataView(rec.buffer, rec.byteOffset, rec.byteLength).getUint32(12, true)
  return (flags & FLAG_COATED_GLASS) !== 0
}

const owners = () => (JSON.parse(readFileSync(join(here, 'sf', 'heroes.json'), 'utf8')) as CityLandmark[]).filter((h) => h.far === 'own')
const madeFrom = (bundle: Uint8Array, hero: CityLandmark) => sha(`${BAKED} ${JSON.stringify([hero.at, hero.toward, hero.foot, hero.step])}`, record(bundle, hero.sort))

/**
 * What the build ships: each landmark's entry for the page and its bytes. Throws where one was not baked from the landmark
 * that ships.
 */
export function ownFar(bundle: Uint8Array = landmarksBin()): { entry: OwnFar; bytes: Uint8Array<ArrayBuffer> }[] {
  const listed: OwnFarRecord[] = existsSync(join(folder, 'far.json')) ? JSON.parse(readFileSync(join(folder, 'far.json'), 'utf8')) : []
  return owners().map((hero) => {
    const had = listed.find((l) => l.sort === hero.sort)
    if (had?.from !== madeFrom(bundle, hero)) throw new Error(`${hero.name}'s far tile is not of the landmark that ships: node sf/far/own.ts`)
    const bytes = brotliDecompressSync(readFileSync(join(folder, `far-${hero.sort}.far.br`)))
    if (sha(bytes) !== had.sha256) throw new Error(`far-${hero.sort}.far.br is not the tile far.json lists: node sf/far/own.ts`)
    const { from: _, sort, ...entry } = had
    return { entry: { ...entry, file: `far-${sort}-${had.sha256.slice(0, 12)}.far` }, bytes }
  })
}

async function bake() {
  const core = (await WebAssembly.instantiate(readFileSync(join(here, 'page', 'core.wasm')), {})).instance.exports as FacesCore // (this repository's own, built with `offline-tools`)
  const file = arg('bundle', null), bundle: Uint8Array = file ? new Uint8Array(readFileSync(file)) : landmarksBin()
  loadLandmarksInto(core, bundle)
  const listed: OwnFarRecord[] = []
  for (const hero of owners()) {
    const coated = isCoated(bundle, hero.sort)
    const blocks = landmarkBlocks(core, hero, { under: false, side: SIDE, smoothNormals: coated })
    if (!blocks?.length) throw new Error(`the core has no faces for ${hero.name}`)
    const layer = coated ? 'hero-coated' : 'hero'
    const sections: FarSection[] = [], chunks: Uint32Array<ArrayBuffer>[] = []
    let start = 0
    for (const { words, faces, pos, cell, c0, c2 } of blocks) {
      // By which way a face looks, so that a run the eye is behind is not drawn (pack.ts).
      const way = (f: number) => { const w = words[f * 5 + 2], axis = (w >>> 10) & 3; return axis === 0 ? 1 : 2 + (axis - 1) * 2 + ((w >>> 12) & 1) }
      const order = Array.from({ length: faces }, (_, f) => f).sort((p, q) => way(p) - way(q) || p - q)
      const sorted = new Uint32Array(words.length), runs: FaceRun[] = []
      for (const [k, f] of order.entries()) {
        sorted.set(words.subarray(f * 5, f * 5 + 5), k * 5)
        if (runs.at(-1)?.way !== way(f)) runs.push({ way: way(f), start: start + k, count: 0, lods: [] })
        runs.at(-1)!.count++
      }
      for (const run of runs) run.lods = Array(LODS).fill(run.count)
      // What its faces fill, in its own cells: a bridge is a narrow thing in a wide block.
      let [y0, y1] = [Infinity, -Infinity], [u0, u1, w0, w1] = [Infinity, -Infinity, Infinity, -Infinity]
      for (let f = 0; f < faces; f++) {
        const at = words[f * 5], u = at & 2047, w = (at >>> 11) & 2047
        y0 = Math.min(y0, words[f * 5 + 1] & 0xffff); y1 = Math.max(y1, words[f * 5 + 1] >>> 16)
        u0 = Math.min(u0, u); u1 = Math.max(u1, u + (at >>> 22)); w0 = Math.min(w0, w); w1 = Math.max(w1, w + (words[f * 5 + 2] & 1023))
      }
      const xs: number[] = [], zs: number[] = []
      for (const u of [u0, u1]) for (const w of [w0, w1]) { xs.push(pos[0] + (c0[0] * u + c2[0] * w) * cell); zs.push(pos[2] + (c0[2] * u + c2[2] * w) * cell) }
      sections.push({ layer, pos, cell, c0, c2, uw: [0, 0], start, count: faces, runs,
        lo: [Math.min(...xs), pos[1] + y0, Math.min(...zs)].map(Math.floor), hi: [Math.max(...xs), pos[1] + y1, Math.max(...zs)].map(Math.ceil) })
      chunks.push(sorted)
      start += faces
    }
    const all = new Uint8Array(start * 20)
    let o = 0
    for (const c of chunks) { all.set(new Uint8Array(c.buffer), o); o += c.byteLength }
    const body = packFaces({ version: 1, sections, styles: [], sun: null, grouped: true }, all, false)
    const packed = brotliCompressSync(body, { params: { [constants.BROTLI_PARAM_QUALITY]: 11, [constants.BROTLI_PARAM_LGWIN]: 24, [constants.BROTLI_PARAM_SIZE_HINT]: body.length } })
    writeFileSync(join(folder, `far-${hero.sort}.far.br`), packed)
    const { at } = stand(hero)
    const [lo, hi] = ([['lo', Math.min], ['hi', Math.max]] satisfies ['lo' | 'hi', (...of: number[]) => number][]).map(([k, of]) => [0, 1, 2].map((a) => of(...sections.map((s) => s[k][a]))) as Vec3)
    listed.push({ sort: hero.sort, id: landmarkId(hero.sort), tile: [Math.floor(at.x / SIZE), Math.floor(at.z / SIZE)], lo, hi, bytes: body.length, sha256: sha(body), from: madeFrom(bundle, hero) })
    // (Each landmark of this kind says its `step`.)
    console.log(`${hero.name}: ${start} faces in cells of ${hero.step! / 10} m, ${sections.length} sections, ${body.length} bytes, ${packed.length} as shipped`)
  }
  writeFileSync(join(folder, 'far.json'), JSON.stringify(listed, null, 1) + '\n')
}

if (process.argv[1] && realpathSync(process.argv[1]) === import.meta.filename) await bake()
