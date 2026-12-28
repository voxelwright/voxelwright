// Optional survey-bound geometry. Rules alter collision, saved edits and the
// skyline, so players with the old release must get a different world key.
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { ROOFS, mergedFar, placeFarDelta } from './far/delta.mjs'
import { BUILDING_INPUTS, boundFiles, checkBuildings } from '../page/building-inputs.ts'
import { placeLandmarks } from './landmarks.mjs'
import { give, openCore } from './houses.mjs'

const sha = bytes => createHash('sha256').update(bytes).digest('hex')

/** SF gameplay checks must run with the actual buildings in the candidate.
 * Preserve the old warning for ordinary builds from a different survey. */
export function checkBuildingIdentity(pointer, manifestBytes, rules, pin) {
  const { buildings } = JSON.parse(manifestBytes)
  if (buildings === undefined && pointer.buildings === undefined) return false
  let whole = true
  try { checkBuildings(buildings, pointer) } catch { whole = false }
  if (!whole || buildings.source !== pin ||
      pointer.release !== sha(manifestBytes) || pointer.manifest !== `releases/${pointer.release}/manifest.json` ||
      !rules || sha(rules) !== pointer.rulesSha256) {
    throw Error('building release does not match the pinned survey, manifest, cores, files and rules')
  }
  return true
}

/** Every section a selection can carry, in the order they join the rules, and every name it may use. */
const SECTIONS = [...ROOFS, ['plans', 'BPL1']]
const SELECTION = new Set(['version', 'source', 'far', ...SECTIONS.map(([name]) => name)])

/**
 * A private selection names its input survey plus the immutable tower, crown
 * and floor sections. The shipping core checks geometry and lot ownership across
 * sections, a building in both towers and crowns included. There is only one
 * reader for the binary formats.
 */
export function buildingRules(selection, source, rules, shipping) {
  const plan = JSON.parse(readFileSync(selection, 'utf8'))
  if (plan.version !== 1 || plan.source !== source || !/^[a-f0-9]{64}$/.test(source)) throw Error('building selection belongs to another survey')
  // A part this builder does not know would be left out of the world in silence.
  for (const name of Object.keys(plan)) if (!SELECTION.has(name)) throw Error(`unknown part of a building selection: ${name}`)
  const sections = [rules]
  for (const [name, magic] of SECTIONS) {
    if (!(name in plan)) continue
    const record = plan[name]
    if (!record || !record.file || typeof record.file !== 'string') throw Error(`missing ${name} file`)
    const bytes = readFileSync(resolve(dirname(selection), record.file))
    if (sha(bytes) !== record.sha256) throw Error(`${name} changed since selection`)
    if (bytes.length < 8 || bytes.toString('latin1', 0, 4) !== magic || !bytes.readUInt32LE(4)) throw Error(`expected a nonempty ${magic} section`)
    sections.push(bytes)
  }
  if (sections.length === 1) throw Error('empty building selection')
  const result = Buffer.concat(sections)
  const core = openCore(shipping)
  give(core, result, core.world_rules_load, 'combined building rules')
  return result
}

/** The offline core's bytes, for `checkBuildingTiles`. A browser build moves that core aside and back while it runs, so
 * it is read once, before that, and never by its name again. */
export function fullCore(file) {
  const bytes = existsSync(file) ? readFileSync(file) : null
  if (!bytes || !WebAssembly.Module.exports(new WebAssembly.Module(bytes)).some(({ name }) => name === 'bay_check_buildings')) {
    throw Error(`--buildings needs the full core to check every tile, and ${file} is ${bytes ? 'one without that check' : 'missing'}: npm run core`)
  }
  return bytes
}

/** The digest of the core a build ships, from the file its pages will load. It must still be the bytes the
 * build chose, which with the browser core are not those of the checkout's own `page/core.wasm`. */
export function shippedCore(file, chosen) {
  const shipped = sha(readFileSync(file))
  if (shipped !== sha(chosen)) throw Error(`${file} is not the core this build chose`)
  return shipped
}

/** What this build wrote in `bay/` that a release is bound to, by the digest of each written file: what every core takes, and the shops and plazas. */
export function writtenInputs(bay) {
  const of = (name) => sha(readFileSync(join(bay, name)))
  return { inputs: Object.fromEntries(BUILDING_INPUTS.map((name) => [name, of(name)])), placesSha256: of('places.json') }
}

/** Called only on build's private copy, before any release URLs are made.
 * With --fast its files may be symbolic links. With --place link they may
 * be hard links. Replace directory entries without writing through either.
 * `pins` is what else the city is made of (page/building-inputs.ts): `rulesSha256`; `coreSha256`, the core the pages
 * of this build load (`shippedCore`); `serverCoreSha256`, the full core its tiles were checked with, which a server of
 * it runs; and `inputs` and `placesSha256`, the files beside the release (`writtenInputs`). Another core may stand the same rules
 * differently, so a new core is a new release here, whether or not it does.
 * `far` is the selection's skyline as `readFarDelta` proved it against this
 * release, or null to keep the old one.
 */
export function bindBuildings(sf, pointer, manifest, { rulesSha256, coreSha256, serverCoreSha256, inputs, placesSha256 }, far = null) {
  const source = pointer.release
  const from = join(sf, 'releases', source)
  const buildings = { version: 1, source, rulesSha256, coreSha256, serverCoreSha256, inputs, placesSha256, ...(far && { farSha256: far.sha256 }) }
  checkBuildings(buildings, { rulesSha256, buildings: 1 })
  if (!/^[0-9a-f]{64}$/.test(source) || pointer.manifest !== `releases/${source}/manifest.json` || !lstatSync(from).isDirectory() ||
      sha(readFileSync(join(from, 'manifest.json'))) !== source || manifest.buildings) throw Error('invalid building source manifest')
  const listing = far ? { far: mergedFar(manifest.far, far) } : {}
  const bytes = JSON.stringify({ ...manifest, ...listing, buildings }) + '\n'
  const release = sha(bytes)
  const to = join(sf, 'releases', release)
  if (existsSync(to)) throw Error('derived building release already exists')
  renameSync(from, to)
  rmSync(join(to, 'manifest.json.br'), { force: true })
  rmSync(join(to, 'manifest.json'))
  if (far) placeFarDelta(to, far)
  writeFileSync(join(to, 'manifest.json'), bytes, { flag: 'wx' })
  Object.assign(manifest, listing, { buildings })
  Object.assign(pointer, { release, manifest: `releases/${release}/manifest.json`, rulesSha256, buildings: 1 })
}

/**
 * Keeps every file the release names under the release itself (`releases/<release>/bay/`), where no later build writes
 * and a deploy carries it on with the tiles. `bay` still has them for whoever asks as before. Called once all are written.
 */
export function shelveInputs(sf, pointer, manifest, bay) {
  const to = join(sf, 'releases', pointer.release, 'bay')
  mkdirSync(to)
  for (const [name, digest] of Object.entries(boundFiles(manifest.buildings))) {
    const bytes = readFileSync(join(bay, name))
    if (sha(bytes) !== digest) throw Error(`${name} changed after the building release was bound to it`)
    writeFileSync(join(to, name), bytes, { flag: 'wx' })
  }
}

// Lot admission and support under signs, lights and props must see the
// same approaches. Synthetic surveys may contain no street data.
export async function prepareSite(core, { heroes, landmarks, tunnels, kerbs, bridges, marks }) {
  if (kerbs) give(core, kerbs, core.bay_kerbs, 'sidewalk survey')
  if (bridges) give(core, bridges, core.bay_bridges, 'bridge survey')
  give(core, tunnels, core.world_tunnel_load, 'tunnel reservation')
  if (marks) give(core, marks, core.bay_marks, 'street marks')
  await placeLandmarks(core, heroes, landmarks)
}

/** Prove that the selected geometry attaches to every real copy, including
 * neighbouring tiles and lots moved by another placement. The offline
 * core (`fullCore`) discards each tile immediately. The play core has no audit state.
 */
export async function checkBuildingTiles(directory, tiles, rules, offline, site) {
  const core = openCore(offline)
  if (!core.bay_check_buildings) throw Error('building preflight needs the full offline core')
  await prepareSite(core, site)
  give(core, rules, core.world_rules_load, 'building preflight rules')
  let remaining
  for (const { path, bytes, sha256 } of Object.values(tiles)) {
    if (!/^tiles\/0\/-?\d+_-?\d+\.bay$/.test(path)) throw Error('unexpected fine tile path')
    const data = readFileSync(join(directory, path))
    if (data.length !== bytes || sha(data) !== sha256) throw Error(`changed building source tile ${path}`)
    const at = core.bay_room(data.length)
    new Uint8Array(core.memory.buffer, at, data.length).set(data)
    remaining = core.bay_check_buildings()
    if (remaining < 0) throw Error(`building placement disagrees with survey in ${path}`)
  }
  if (remaining !== 0) throw Error(`selected buildings missing from survey: ${remaining ?? 'no tiles'}`)
}
