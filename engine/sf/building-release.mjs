// Optional survey-bound geometry. Rules alter collision, saved edits and the
// skyline, so players with the old release must get a different world key.
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { give, openCore } from './houses.mjs'

const sha = bytes => createHash('sha256').update(bytes).digest('hex')

/**
 * A private selection names its input survey plus one or both immutable
 * sections. The shipping core checks geometry and lot ownership across
 * sections. There is only one reader for the binary formats.
 */
export function buildingRules(selection, source, rules, corePath) {
  const plan = JSON.parse(readFileSync(selection, 'utf8'))
  if (plan.version !== 1 || plan.source !== source || !/^[a-f0-9]{64}$/.test(source)) throw Error('building selection belongs to another survey')
  const sections = [rules]
  for (const [name, magic] of [['towers', 'TWR1'], ['plans', 'BPL1']]) {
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
  const core = openCore(corePath)
  give(core, result, core.world_rules_load, 'combined building rules')
  return result
}

/** Called only on build's private copy, before any release URLs are made.
 * With --fast its files may be symbolic links. With --place link they may
 * be hard links. Replace directory entries without writing through either.
 */
export function bindBuildings(sf, pointer, manifest, rulesSha256) {
  const source = pointer.release
  const from = join(sf, 'releases', source)
  if (!/^[0-9a-f]{64}$/.test(source) || !/^[0-9a-f]{64}$/.test(rulesSha256) ||
      pointer.manifest !== `releases/${source}/manifest.json` || !lstatSync(from).isDirectory() ||
      sha(readFileSync(join(from, 'manifest.json'))) !== source || manifest.buildings) throw Error('invalid building source manifest')
  const buildings = { version: 1, source, rulesSha256 }
  const bytes = JSON.stringify({ ...manifest, buildings }) + '\n'
  const release = sha(bytes)
  const to = join(sf, 'releases', release)
  if (existsSync(to)) throw Error('derived building release already exists')
  renameSync(from, to)
  rmSync(join(to, 'manifest.json.br'), { force: true })
  rmSync(join(to, 'manifest.json'))
  writeFileSync(join(to, 'manifest.json'), bytes, { flag: 'wx' })
  manifest.buildings = buildings
  Object.assign(pointer, { release, manifest: `releases/${release}/manifest.json`, rulesSha256, buildings: 1 })
}
