// What the cells of a city with rebuilt buildings are made of besides its tiles (#2580), and the cores that make them.
// Its manifest names every one by digest, so its release digest covers them: change one and it is another city, with other
// saves. The server (ground.mjs), the page and its offline copy all read it here. No build makes such a city any more (#2847).

/** The files beside the release that every core takes (`prepare`), as the build writes them in `bay/`. The rules are named by `rulesSha256`. */
export const BUILDING_INPUTS = ['heroes.json', 'marks-squares.bin', 'marks.bin', 'kerbs.bin', 'bridges.bin', 'landmarks.bin', 'tunnels.bin'] as const
export type BuildingInputs = Record<string, string>
/** A manifest's `buildings`. `coreSha256` is the core its pages load, `serverCoreSha256` the full core its tiles were checked with, which a server runs.
 * `placesSha256` is `bay/places.json`, the shops and plazas: no core takes it, but a page cuts its walk-in garages into the city by it, and asks for it late. */
export interface Buildings { version: number; source: string; rulesSha256: string; coreSha256: string; serverCoreSha256: string; inputs: BuildingInputs; placesSha256: string; farSha256?: string }

/**
 * The generated city (#2844): every ordinary building as a record a style builds it from (core/src/houses), one object of
 * the release (its manifest's `houses`, sf/release.py), so the release digest covers them. `whole` says that no building of
 * the survey is left standing beside them, and `survey` names the release they were baked from. A core takes them behind
 * the place's rules, which are the engine's own and change with it: a page, a server and a build each put the two together
 * (`withHouses`). The landing's file has them together already, and only those its one view can show.
 */
export interface Houses { path: string; bytes: number; sha256: string; whole: true; houses: number; buildings: number; survey: string }
/** The part of a rules file that must be the release's houses (its digest is `sha256`), or null where the file has none of that length. */
export function housesIn<B extends ArrayBufferLike>(rules: Uint8Array<B>, { bytes }: Pick<Houses, 'bytes'>): Uint8Array<B> | null {
  const at = rules.byteLength - bytes
  return at >= 0 && bytes > 8 && String.fromCharCode(...rules.subarray(at, at + 4)) === 'HSE1' ? rules.subarray(at) : null
}
/** A place's rules with a release's houses behind them, as a core takes them. */
export function withHouses(rules: Uint8Array, houses: Uint8Array): Uint8Array<ArrayBuffer> {
  const both = new Uint8Array(rules.byteLength + houses.byteLength)
  both.set(rules)
  both.set(houses, rules.byteLength)
  return both
}

const DIGEST = /^[0-9a-f]{64}$/
const isDigest = (said: unknown): said is string => typeof said === 'string' && DIGEST.test(said)
/** Exactly the files above, each with its digest: one missing is not checked, and one this engine does not know would not be loaded. */
export const inputsWhole = (inputs: unknown): inputs is BuildingInputs => {
  if (!inputs || typeof inputs !== 'object' || Array.isArray(inputs)) return false
  const names = Object.keys(inputs)
  return names.length === BUILDING_INPUTS.length && BUILDING_INPUTS.every((name) => isDigest((inputs as BuildingInputs)[name]))
}

/**
 * Every file beside a rebuilt release that it names, with its digest. The build keeps each a second time in `bay/` under
 * the release's own folder (`releases/<release>/bay/`), which never changes and which a deploy carries on after the next
 * city replaced `/bay/` (services/deploy/carry.mjs): a page or a server still on this release finds them there.
 */
export const boundFiles = ({ rulesSha256, inputs, placesSha256 }: Pick<Buildings, 'rulesSha256' | 'inputs' | 'placesSha256'>): Record<string, string> =>
  ({ ...inputs, 'places.json': placesSha256, [`rules-${rulesSha256}.bin`]: rulesSha256 })
/** Whether a file of that name is one of them, in whichever rebuilt release. */
export const isBoundFile = (name: string) => name === 'places.json' || (BUILDING_INPUTS as readonly string[]).includes(name) || /^rules-[0-9a-f]{64}\.bin$/.test(name)

/** A manifest's `buildings`, whole and agreeing with its pointer. Throws, in plain words, where it is not. */
export function checkBuildings(buildings: Partial<Buildings> | undefined, pointer: { buildings?: unknown; rulesSha256?: unknown }): Buildings {
  if (pointer.buildings !== 1 || buildings?.version !== 1 || !isDigest(pointer.rulesSha256) || pointer.rulesSha256 !== buildings.rulesSha256) throw new Error('building rules do not match the release')
  if (!isDigest(buildings.coreSha256)) throw new Error('this release was built before its core was pinned: build it again from its selection')
  if (!isDigest(buildings.serverCoreSha256) || !inputsWhole(buildings.inputs) || !isDigest(buildings.placesSha256)) throw new Error('this release does not name its server core and every file its cells are made of: build it again from its selection')
  return buildings as Buildings
}
