// Both driving checks must run in the selected buildings. Skipping the
// release's rules here can open a garage that a player cannot reach.
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { withHouses } from '../../../../engine/page/building-inputs.ts'
import { checkBuildingIdentity } from '../../../../engine/sf/building-release.mjs'
import { rulesFile } from '../../../../engine/sf/place-rules.mjs'
import { here } from '../../../../engine/test/kit.mjs'

/** Fresh core per drive, with the selected release's fine tiles and overlays. */
export function garageCity(dist) {
  const json = (path) => JSON.parse(readFileSync(path, 'utf8'))
  const payload = json(join(dist, 'bay/places.json'))
  const release = json(join(dist, 'sf/current.json'))
  const manifestPath = join(dist, 'sf', release.manifest)
  // The pinned release (#1671): the garage list is written against it, so a build of another one says so before any check.
  const pin = json(resolve(here, 'sf/pilot/current.json')).release
  const rulesPath = join(dist, 'bay', rulesFile(release))
  const hasRules = existsSync(rulesPath)
  const releaseRules = hasRules ? readFileSync(rulesPath) : null
  const measured = checkBuildingIdentity(release, readFileSync(manifestPath), releaseRules, pin)
  const releaseNote = measured ? `buildings ${release.release.slice(0, 12)} on pinned survey ${pin.slice(0, 12)}`
    : release.release === pin ? `release ${pin.slice(0, 12)} (the pin)` : `release ${release.release.slice(0, 12)}, but the pin is ${pin.slice(0, 12)}: rebuild ${dist} (node sf/build.mjs --fast --out <dir>) before trusting a failure`
  console.log(releaseNote)
  const manifest = json(manifestPath), level = manifest.levels.find((l) => l.level === 0)
  // What the page's core takes: the place's rules, and behind them the release's generated buildings (#2844).
  const rules = manifest.houses && releaseRules ? Buffer.from(withHouses(releaseRules, readFileSync(join(dirname(manifestPath), manifest.houses.path)))) : releaseRules
  let wasm = join(dist, 'page/core.wasm')
  if (!existsSync(wasm)) {
    const assets = readdirSync(join(dist, 'assets')).filter(file => /^core-[0-9a-f]{8}\.wasm$/.test(file))
    if (assets.length !== 1) throw new Error('Expected one bundled SF core, found ' + assets.length)
    wasm = join(dist, 'assets', assets[0])
  }
  const module = new WebAssembly.Module(readFileSync(wasm))
  if (!WebAssembly.Module.exports(module).some((e) => e.name === 'world_set_focus')) throw new Error(`${wasm} is a core older than this check (no world_set_focus); ${releaseNote}`)
  const tileOf = (v) => Math.floor((v * 10) / level.size)
  const overlays = [['bay_marks', 'marks-squares.bin'], ['bay_kerbs', 'kerbs.bin'], ['bay_bridges', 'bridges.bin']].map(([l, f]) => [l, readFileSync(join(dist, 'bay', f))])
  /** A core holding the tiles round a place (metres), as the page holds them near it. */
  function cityAt(x, z) {
    const core = new WebAssembly.Instance(module, {}).exports
    core.bay_begin()
    const load = (method, bytes) => { const p = core.bay_room(bytes.length); new Uint8Array(core.memory.buffer, p, bytes.length).set(bytes); if (core[method]() < 0) throw new Error(method) }
    for (const [l, b] of overlays) load(l, b)
    if (rules) load('world_rules_load', rules)
    const cx = tileOf(x), cz = tileOf(z)
    for (let i = cx - 1; i <= cx + 1; i++) for (let j = cz - 1; j <= cz + 1; j++) { const t = level.tiles[i + '_' + j]; if (t) load('bay_load', readFileSync(join(dirname(manifestPath), t.path))) }
    return core
  }
  return { payload, tileOf, cityAt, releaseNote }
}
