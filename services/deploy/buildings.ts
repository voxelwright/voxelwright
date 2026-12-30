// @ts-nocheck
// What city a folder holds, asked by publish.sh and ship.ts before they upload: only the pinned release, with this
// checkout's place rules and the generated buildings that release names (#2844), near and on the landing.
//
//   node deploy/buildings.ts check FOLDER   prints "<release> <manifest>"
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { brotliDecompressSync } from 'node:zlib'

const repo = dirname(dirname(dirname(fileURLToPath(import.meta.url)))), PILOT = join(repo, 'engine', 'sf', 'pilot')
const DIGEST = /^[0-9a-f]{64}$/
const sha = (bytes: boolean | NonSharedBuffer) => createHash('sha256').update(bytes).digest('hex')
const must = (sound: boolean | number, why: string) => { if (!sound) throw new Error(why) }
const parsed = (bytes: NonSharedBuffer, what: string) => { try { return JSON.parse(bytes.toString('utf8')) } catch { throw new Error(`${what} is not JSON`) } }

/** The release sf/pilot/current.json pins. */
function pinOf() {
  const pointer = parsed(readFileSync(join(PILOT, 'current.json')), 'sf/pilot/current.json')
  must(DIGEST.test(pointer.release) && pointer.manifest === `releases/${pointer.release}/manifest.json`, 'sf/pilot/current.json pins no release')
  return pointer.release
}

/** The copies a folder has of a file, plain and Brotli, each as its page gets it. */
const copiesOf = (file: string) => [existsSync(file) && readFileSync(file), existsSync(`${file}.br`) && brotliDecompressSync(readFileSync(`${file}.br`))].filter(Boolean)
/**
 * The rules the city's page asks for: this checkout's and no others, and beside its tiles the generated buildings
 * its release names (#2844), whole. The landing's pointer names no rules: its view does, and those end in the few of the
 * same buildings it can see.
 */
function checkRules(folder: string, at: string, pointer, manifest, areReleaseRules) {
  const wrong = `${folder} was built with other building rules than this checkout's (--houses or --traits, or an older build): build it again`
  const views = readdirSync(folder).filter((name) => /^view-[0-9a-f]+\.json$/.test(name))
  must(views.length < 2, `${folder} has ${views.length} landing views`)
  const { pinned, bay } = views.length ? parsed(readFileSync(join(folder, views[0])), 'landing view').realm ?? {} : { pinned: pointer }
  must(pinned?.release === pointer.release && pinned.manifest === pointer.manifest, `the landing view in ${folder} names another city: build it again`)
  must(pointer.trial === undefined && pinned.trial === undefined && DIGEST.test(pinned.rulesSha256), wrong)
  const cut = views.length ? bay?.houses : undefined, { houses } = manifest
  must(!views.length || cut?.of === houses?.sha256, wrong)
  const kept = copiesOf(join(folder, 'bay', `rules-${pinned.rulesSha256}.bin`))
  must(kept.length && kept.every((rules) => sha(rules) === pinned.rulesSha256 && areReleaseRules(rules, { ...manifest, houses: cut })), wrong)
  if (!houses || views.length) return
  const packs = copiesOf(join(at, dirname(pointer.manifest), houses.path))
  must(packs.length && packs.every((pack) => sha(pack) === houses.sha256), `${folder} lacks the generated buildings of its release: build it again`)
}

/** The release a folder holds and its manifest: a build's (`dist-sf`), an assembled one (`dist-world`) or the landing's (`dist`). */
async function cityIn(folder: string) {
  const at = existsSync(join(folder, 'sf', 'current.json')) ? join(folder, 'sf') : folder, pin = pinOf()
  const pointer = parsed(readFileSync(join(at, 'current.json')), 'current.json')
  must(DIGEST.test(pointer.release) && pointer.manifest === `releases/${pointer.release}/manifest.json`, `${folder} names no release`)
  must(existsSync(join(at, pointer.manifest)), `${folder} lacks the manifest of the release it names: build the city again`)
  const bytes = readFileSync(join(at, pointer.manifest)), manifest = parsed(bytes, 'its manifest')
  must(sha(bytes) === pointer.release, `${folder}'s manifest is not the release it names`)
  must(pointer.buildings === undefined && manifest.buildings === undefined, `${folder} was built with a selection of rebuilt buildings, which nothing ships: build the city again`)
  must(pointer.release === pin, `${folder} holds release ${pointer.release.slice(0, 12)}, not the pinned ${pin.slice(0, 12)}`)
  const { areReleaseRules } = await import('../../engine/sf/place-rules.mjs')
  checkRules(folder, at, pointer, manifest, areReleaseRules)
  return { release: pin, manifest: pointer.manifest }
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  const [command, ...args] = process.argv.slice(2)
  try {
    if (command !== 'check' || args.length !== 1) throw new Error('usage: node deploy/buildings.ts check FOLDER')
    const { release, manifest } = await cityIn(args[0])
    console.log(`${release} ${manifest}`)
  } catch (error) {
    console.error(`buildings: ${error.message}`)
    process.exitCode = 1
  }
}
