// A rehearsal of the city with rebuilt buildings (#2580), on one machine: a private selection packed once, restored
// from those bytes, built, and checked with its server. It reaches no host. Only the variable SF_BUILDINGS turns it on,
// for the commands it is set for: the absolute path of the buildings.json that `pack` wrote, outside the repository.
// Without it every build is the ordinary city, whatever files are there. CI and every deploy refuse it.
//
//   node deploy/buildings.mjs pack SELECTION DIRECTORY   writes DIRECTORY/TAG/data.tar and DIRECTORY/buildings.json, {pin, digest,
//                                tag} as data.json has them, from a selection (sf/build.mjs --buildings) made for the pinned release
//   node deploy/buildings.mjs restore   checks the archive beside $SF_BUILDINGS and restores it for sf/build.mjs
//   node deploy/buildings.mjs check FOLDER [CORE...]   what a built city is: "<release> <manifest> [<server core>]". Without
//                                SF_BUILDINGS it must be the pinned release, as publish.sh and ship.mjs ask before they
//                                upload. With it, exactly that release with those buildings, and each CORE (a core.wasm,
//                                or the .json beside a packed server) the server core the city names
//
// Nothing here uses the network. An archive holds a selection and only the files it names, each under its one fixed
// name. Anything else in it, in the selection or in the skyline's record is refused: a new kind of file is a row in
// SECTIONS, once the build reads it.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { brotliCompressSync, brotliDecompressSync, constants } from 'node:zlib'
import { archiveBundle, safePath } from './data.mjs'

const here = dirname(fileURLToPath(import.meta.url)), repo = dirname(dirname(here))
const VILLAGE = join(homedir(), '.village', 'engine'), PILOT = join(repo, 'engine', 'sf', 'pilot')
/** The sections a selection may name, in the order sf/building-release.mjs `buildingRules` joins them behind the place rules. */
const SECTIONS = {
  towers: { file: 'towers.twr1', magic: 'TWR1' },
  crowns: { file: 'crowns.crn1', magic: 'CRN1' },
  plans: { file: 'plans.bpl1', magic: 'BPL1' },
}
const SELECTION = 'buildings.json', SKYLINE = 'far.json', INDEX = 'index.json'
const DIGEST = /^[0-9a-f]{64}$/, KEY = /^[0-9a-f]{16}$/, TILE = /^-?\d{1,6}_-?\d{1,6}$/
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex')
const must = (sound, why) => { if (!sound) throw new Error(why) }
const isObject = (value) => !!value && typeof value === 'object' && !Array.isArray(value)
const sorted = (list) => [...list].sort()
/** An object with these keys, perhaps some of `more`, and no other. */
const only = (value, keys, more = []) => isObject(value) && keys.every((k) => Object.hasOwn(value, k)) && Object.keys(value).every((k) => keys.includes(k) || more.includes(k))
const parsed = (bytes, what) => { try { return JSON.parse(bytes.toString('utf8')) } catch { throw new Error(`${what} is not JSON`) } }
const tagOf = (digest) => `sf-buildings-${digest.slice(0, 16)}`

const inRepo = (path) => { const way = relative(repo, path); return way !== '..' && !way.startsWith('../') && !isAbsolute(way) }

/** What SF_BUILDINGS opts in to, {pin, digest, tag, archive}, for this release of the city. Null when it is not set: the ordinary city. */
function optedIn(pin) {
  const file = process.env.SF_BUILDINGS
  if (!file) return null
  must(!process.env.CI && !process.env.GITHUB_ACTIONS, 'SF_BUILDINGS is for a rehearsal on your own machine: CI builds only the ordinary city')
  must(isAbsolute(file) && !inRepo(resolve(file)), 'SF_BUILDINGS takes the absolute path of the buildings.json that pack wrote outside the repository')
  must(lstatSync(file, { throwIfNoEntry: false })?.isFile(), `SF_BUILDINGS names no file: ${file}`)
  const record = parsed(readFileSync(file), file)
  must(only(record, ['pin', 'digest', 'tag']) && DIGEST.test(record.pin) && DIGEST.test(record.digest) && record.tag === tagOf(record.digest), `${file} is not what pack writes`)
  must(record.pin === pin, `${file} is for pin ${record.pin.slice(0, 12)} but the city's is ${pin.slice(0, 12)}: pack a selection made for it`)
  return { ...record, archive: join(dirname(file), record.tag, 'data.tar') }
}

/** The release sf/pilot/current.json pins. */
function pinOf() {
  const pointer = parsed(readFileSync(join(PILOT, 'current.json')), 'sf/pilot/current.json')
  must(DIGEST.test(pointer.release) && pointer.manifest === `releases/${pointer.release}/manifest.json`, 'sf/pilot/current.json pins no release')
  return pointer.release
}

/**
 * A selection and everything it names, each file read by its fixed name through `read` and held to the digest over it.
 * Returns {files: path to bytes, sections: in the rules' order, far: the skyline's record or null, farSha256}.
 */
function readSelection(read, pin) {
  const files = new Map(), take = (path) => { const bytes = read(path); files.set(path, bytes); return bytes }
  const plan = parsed(take(SELECTION), 'the selection'), names = Object.keys(SECTIONS)
  must(only(plan, ['version', 'source'], [...names, 'far']), `the selection holds something other than version, source, ${names.join(', ')} and far`)
  must(plan.version === 1 && plan.source === pin, 'the selection was made for another survey than the pinned one')
  const named = (name, file) => {
    must(only(plan[name], ['file', 'sha256']) && plan[name].file === file && DIGEST.test(plan[name].sha256), `the selection's ${name} must be ${file} beside it, with its digest`)
    const bytes = take(file)
    must(sha(bytes) === plan[name].sha256, `${file} changed since the selection`)
    return bytes
  }
  const sections = []
  for (const [name, { file, magic }] of Object.entries(SECTIONS)) {
    if (!Object.hasOwn(plan, name)) continue
    const bytes = named(name, file)
    must(bytes.length > 8 && bytes.toString('latin1', 0, 4) === magic && bytes.readUInt32LE(4), `${file} is not a ${magic} section with anything in it`)
    sections.push(bytes)
  }
  must(sections.length, 'the selection names no buildings')
  const roofs = ['towers', 'crowns']
  const measured = roofs.some((name) => Object.hasOwn(plan, name))
  if (!Object.hasOwn(plan, 'far')) {
    must(!measured, 'a release with measured roofs requires a matching skyline')
    return { files, sections, far: null, farSha256: undefined }
  }
  must(measured, 'a skyline needs the roofs it was baked from')
  const far = parsed(named('far', SKYLINE), SKYLINE), keys = (list) => Array.isArray(list) && list.every((k) => KEY.test(k))
  must(only(far, ['version', 'source', 'numbers', 'tiles', 'same', 'kept'], roofs) && isObject(far.numbers) && isObject(far.tiles) && isObject(far.kept), `${SKYLINE} is not a skyline's record`)
  must(far.version === 1 && far.source === pin && roofs.every((name) => far[name] === plan[name]?.sha256), `${SKYLINE} was made for another survey or other roofs`)
  must(!Object.keys(far.kept).length, `${SKYLINE} still has held roofs. Leave those keys out and bake again.`)
  must(keys(far.same) && keys(Object.keys(far.numbers)) && Object.values(far.numbers).every(Number.isSafeInteger), `${SKYLINE} says something other than keys and numbers`)
  for (const [tile, record] of Object.entries(far.tiles)) {
    must(TILE.test(tile) && only(record, ['towers', 'bands']) && keys(record.towers) && Array.isArray(record.bands), `${SKYLINE} names an unusable tile`)
    for (const [band, rec] of record.bands.entries()) {
      if (rec === null) continue
      must(only(rec, ['was', 'path', 'bytes', 'sha256']) && rec.path === `far/${band}/${tile}.far` && DIGEST.test(rec.was) && DIGEST.test(rec.sha256) && rec.sha256 !== rec.was, `${SKYLINE} names an unusable band of tile ${tile}`)
      const bytes = take(rec.path)
      must(bytes.length === rec.bytes && sha(bytes) === rec.sha256, `${rec.path} changed since the skyline was made`)
      must(bytes.toString('latin1', 0, 4) === 'FAR1', `${rec.path} is not a far tile`)
    }
  }
  return { files, sections, far, farSha256: plan.far.sha256 }
}

/** The files under a folder by relative path. A link, or anything else that is neither a file nor a folder, is refused. */
const filesIn = (dir, at = '') => readdirSync(join(dir, at), { withFileTypes: true }).flatMap((e) => {
  const path = at ? `${at}/${e.name}` : e.name
  if (e.isDirectory()) return filesIn(dir, path)
  must(e.isFile(), `${path} is not a regular file`)
  return [path]
})

/** An index's files, once its bytes are the ones pinned. */
function indexOf(listing, record) {
  must(sha(listing) === record.digest, `${record.tag} is not the archive packed with this buildings.json`)
  const index = parsed(listing, INDEX)
  must(only(index, ['pin', 'files']) && index.pin === record.pin && Array.isArray(index.files), `${INDEX} is for another pin`)
  for (const f of index.files) must(only(f, ['path', 'bytes', 'sha256']) && safePath(f.path) && f.path !== INDEX && Number.isSafeInteger(f.bytes) && f.bytes > 0 && DIGEST.test(f.sha256), `${INDEX} names an unusable file: ${JSON.stringify(f?.path)}`)
  must(new Set(index.files.map((f) => f.path)).size === index.files.length, `${INDEX} names a file twice`)
  return index.files
}

/** A restored folder read again, byte by byte: the pinned index, every file in it, no other file, and a selection of just those. */
function readRestored(folder, record) {
  must(lstatSync(folder, { throwIfNoEntry: false })?.isDirectory(), `the rebuilt buildings ${record.tag} are not restored at ${folder}`)
  const there = sorted(filesIn(folder))
  must(there.includes(INDEX), `${folder} has no ${INDEX}`)
  const index = indexOf(readFileSync(join(folder, INDEX)), record), listed = new Map(index.map((f) => [f.path, f]))
  must(isDeepStrictEqual(there, sorted([INDEX, ...listed.keys()])), `${folder} does not hold exactly the files its index names`)
  const selection = readSelection((path) => {
    const f = listed.get(path)
    must(f, `the selection names ${path}, which is not in the bundle`)
    const bytes = readFileSync(join(folder, path))
    must(bytes.length === f.bytes && sha(bytes) === f.sha256, `${path} is not the file that was packed`)
    return bytes
  }, record.pin)
  const extra = index.find((f) => !selection.files.has(f.path))
  must(!extra, `the bundle holds ${extra?.path}, which its selection does not name`)
  return selection
}

const folderOf = (record) => join(VILLAGE, 'sf', 'buildings', record.digest)

/** Packs a private selection for the pinned release. Its skyline is proven against the staged release first. */
async function packSelection(selection, directory) {
  const pin = pinOf(), out = resolve(directory)
  must(!inRepo(out), `${out} is inside the repository: pack private buildings somewhere else`)
  must(lstatSync(selection, { throwIfNoEntry: false })?.isFile(), `${selection} is not a selection file`)
  const root = realpathSync(dirname(resolve(selection)))
  const { files, far } = readSelection((path) => {
    const file = path === SELECTION ? join(root, basename(selection)) : join(root, path)
    must(lstatSync(file, { throwIfNoEntry: false })?.isFile() && realpathSync(file) === file, `${path} is missing beside the selection, or reached through a link`)
    return readFileSync(file)
  }, pin)
  if (far) {
    const release = join(VILLAGE, 'bay', '450-city-paint', 'sf', 'releases', pin), manifest = readFileSync(join(release, 'manifest.json'))
    must(sha(manifest) === pin, 'staged manifest differs from pin')
    const { readFarDelta } = await import('../../engine/sf/far/delta.mjs')
    readFarDelta(resolve(selection), release, JSON.parse(manifest), { requireMatch: true })
  }
  const work = mkdtempSync(join(tmpdir(), 'sf-buildings-'))
  try {
    const paths = sorted(files.keys())
    const listing = JSON.stringify({ pin, files: paths.map((path) => ({ path, bytes: files.get(path).length, sha256: sha(files.get(path)) })) }), digest = sha(listing)
    const record = { pin, digest, tag: tagOf(digest) }, members = [INDEX]
    // One time and mode on every member, and no folders: the same selection gives the same archive.
    const put = (member, bytes) => { const file = join(work, member); mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, bytes); chmodSync(file, 0o644); utimesSync(file, 0, 0) }
    put(INDEX, listing)
    for (const path of paths) {
      const body = files.get(path), member = `files/${path}.br`
      put(member, brotliCompressSync(body, { params: { [constants.BROTLI_PARAM_QUALITY]: 9, [constants.BROTLI_PARAM_SIZE_HINT]: body.length } }))
      members.push(member)
    }
    const archive = join(work, 'data.tar')
    archiveBundle(work, archive, members)
    // Read back before anything is handed over.
    restoreArchive(archive, record, join(work, 'again', digest))
    mkdirSync(join(out, record.tag), { recursive: true })
    copyFileSync(archive, join(out, record.tag, 'data.tar'))
    writeFileSync(join(out, 'buildings.json'), JSON.stringify(record, null, 2) + '\n')
    return { record, count: paths.length, bytes: statSync(archive).size, archive: join(out, record.tag, 'data.tar') }
  } finally { rmSync(work, { recursive: true, force: true }) }
}

/** Restores an archive that is wholly the packed one to `folder`, which is replaced only then. */
function restoreArchive(archive, record, folder) {
  const tar = (...args) => execFileSync('tar', args, { maxBuffer: 8 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] })
  const listing = tar('-xOf', archive, INDEX), index = indexOf(listing, record), members = index.map((f) => `files/${f.path}.br`)
  must(isDeepStrictEqual(sorted(tar('-tf', archive).toString('utf8').trimEnd().split('\n')), sorted([INDEX, ...members])), `${record.tag} does not hold exactly the files its index names`)
  mkdirSync(dirname(folder), { recursive: true })
  const work = mkdtempSync(join(dirname(folder), '.part-'))
  try {
    const packed = join(work, 'packed'), made = join(work, 'made')
    mkdirSync(packed)
    writeFileSync(join(work, 'members'), members.map((m) => `${m}\n`).join(''))
    tar('-xf', archive, '-C', packed, '-T', join(work, 'members'))
    for (const f of index) {
      const member = join(packed, 'files', `${f.path}.br`)
      must(lstatSync(member).isFile(), `${f.path} is not a regular file`)
      let body
      try { body = brotliDecompressSync(readFileSync(member), { maxOutputLength: f.bytes }) } catch { throw new Error(`${f.path} is not the file that was packed`) }
      mkdirSync(dirname(join(made, f.path)), { recursive: true })
      writeFileSync(join(made, f.path), body)
    }
    writeFileSync(join(made, INDEX), listing)
    readRestored(made, record)
    rmSync(folder, { recursive: true, force: true })
    renameSync(made, folder)
  } finally { rmSync(work, { recursive: true, force: true }) }
  return index.length
}

/** For sf/build.mjs with SF_BUILDINGS set: the restored selection, checked whole just now. */
export function optedSelection() {
  const record = optedIn(pinOf()), folder = folderOf(record)
  try { readRestored(folder, record) } catch (e) { throw new Error(`${e.message}. Run 'node services/deploy/buildings.mjs restore'`) }
  return join(folder, SELECTION)
}

/** Check what the first view will read. The landing has its own smaller set of street and landmark files,
 * but the same release, manifest and building rules. A host may serve either form of a file it keeps in both. */
function checkLanding(folder, pointer, inputs) {
  const root = join(folder, 'landing'), { offline: _, ...pinned } = pointer
  const here = (file) => readFileSync(join(root, file))
  must(isDeepStrictEqual(parsed(here('current.json'), 'landing pointer'), pinned), 'the landing pointer names another city')
  const check = (file, digest, label) => {
    const path = join(root, file), raw = existsSync(path), br = existsSync(`${path}.br`)
    must(raw || br, `missing ${label}`)
    if (raw) must(sha(readFileSync(path)) === digest, `${label} has changed`)
    if (br) must(sha(brotliDecompressSync(readFileSync(`${path}.br`))) === digest, `${label}.br has changed`)
  }
  check(pinned.manifest, pinned.release, 'landing manifest')
  const views = readdirSync(root).filter((name) => /^view-[0-9a-f]+\.json$/.test(name))
  must(views.length === 1, 'expected one landing view')
  const { realm } = parsed(here(views[0]), 'landing view')
  must(isDeepStrictEqual(realm?.pinned, pinned), 'the landing view names another city')
  const cut = realm?.bay?.cut
  must(only(cut, inputs), 'the landing view lacks its street and landmark files')
  for (const [name, digest] of Object.entries({ ...cut, [`rules-${pinned.rulesSha256}.bin`]: pinned.rulesSha256 })) {
    check(`bay/${name}`, digest, `landing bay/${name}`)
  }
}

/** The copies a folder has of a file, plain and Brotli, each as its page gets it. */
const copiesOf = (file) => [existsSync(file) && readFileSync(file), existsSync(`${file}.br`) && brotliDecompressSync(readFileSync(`${file}.br`))].filter(Boolean)
/**
 * The rules an ordinary city's page asks for: this checkout's and no others, and beside its tiles the generated buildings
 * its release names (#2844), whole. The landing's pointer names no rules: its view does, and those end in the few of the
 * same buildings it can see.
 */
function ordinaryRules(folder, at, pointer, manifest, areReleaseRules) {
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

/**
 * What city a folder holds: a build's (`dist-sf`), an assembled one (`dist-world`) or the landing's (`dist`). Without
 * SF_BUILDINGS it must be the pinned release with the ordinary place rules. With it, that release with exactly those
 * buildings: the survey's manifest with the skyline's bands and nothing else changed, the place rules of this checkout
 * with those sections behind them, every file that is bound to it, and `cores` the ones its servers must run.
 */
async function cityIn(folder, cores = []) {
  const at = existsSync(join(folder, 'sf', 'current.json')) ? join(folder, 'sf') : folder, pin = pinOf(), record = optedIn(pin)
  const pointer = parsed(readFileSync(join(at, 'current.json')), 'current.json')
  must(DIGEST.test(pointer.release) && pointer.manifest === `releases/${pointer.release}/manifest.json`, `${folder} names no release`)
  must(existsSync(join(at, pointer.manifest)), `${folder} lacks the manifest of the release it names: build the city again`)
  const bytes = readFileSync(join(at, pointer.manifest)), manifest = parsed(bytes, 'its manifest')
  must(sha(bytes) === pointer.release, `${folder}'s manifest is not the release it names`)
  const { areReleaseRules, placeRulesBin } = await import('../../engine/sf/place-rules.mjs'), placeRules = placeRulesBin(manifest.levels[0].tiles)
  if (!record) {
    must(pointer.buildings === undefined && manifest.buildings === undefined, `${folder} has rebuilt buildings, which nothing may ship yet: build the ordinary city`)
    must(pointer.release === pin, `${folder} holds release ${pointer.release.slice(0, 12)}, not the pinned ${pin.slice(0, 12)}`)
    ordinaryRules(folder, at, pointer, manifest, areReleaseRules)
    must(!cores.length, 'the ordinary city names no server core to compare with')
    return { release: pin, manifest: pointer.manifest, serverCoreSha256: null }
  }
  must(pointer.buildings === 1 && manifest.buildings, `${folder} has the original buildings, not those SF_BUILDINGS names: build it again`)
  const [{ checkBuildingIdentity }, { boundFiles, BUILDING_INPUTS }, { mergedFar }] = await Promise.all([
    import('../../engine/sf/building-release.mjs'), import('../../engine/page/building-inputs.ts'), import('../../engine/sf/far/delta.mjs'),
  ])
  const selection = readRestored(folderOf(record), record), served = (path) => readFileSync(join(at, dirname(pointer.manifest), path))
  const rules = Buffer.concat([placeRules, ...selection.sections]), { buildings } = manifest
  must(sha(rules) === pointer.rulesSha256, `${folder} was built with other building rules than the packed selection's`)
  checkBuildingIdentity(pointer, bytes, rules, pin)
  must(buildings.farSha256 === selection.farSha256, `${folder} was built with another skyline than the packed selection's`)
  const survey = readFileSync(join(PILOT, 'releases', pin, 'manifest.json')), source = parsed(survey, "the survey's manifest")
  must(sha(survey) === pin, `sf/pilot/releases/${pin.slice(0, 12)}… is not the pinned manifest`)
  const tiles = Object.fromEntries(Object.entries(selection.far?.tiles ?? {}).map(([tile, { bands }]) => [tile, bands.map((rec, band) => {
    if (!rec) return source.far.tiles[tile][band]
    const { was: _, ...now } = rec
    return now
  })]))
  must(sha(JSON.stringify({ ...source, ...(selection.far && { far: mergedFar(source.far, { tiles }) }), buildings }) + '\n') === pointer.release, `${folder} differs from the pinned survey in more than the packed buildings`)
  for (const [path, body] of selection.files) if (path.startsWith('far/')) must(served(path).equals(body), `${folder} holds another ${path} than the packed selection`)
  for (const [name, digest] of Object.entries(boundFiles(buildings))) must(sha(served(`bay/${name}`)) === digest, `${folder} holds another bay/${name} than its release names`)
  const [{ landmarksBin }, { tunnelsBin }] = await Promise.all([import('../../engine/sf/landmarks.mjs'), import('../../engine/sf/tunnels.mjs')])
  const local = { 'heroes.json': readFileSync(join(repo, 'engine/sf/heroes.json')), 'landmarks.bin': landmarksBin(), 'tunnels.bin': tunnelsBin() }
  for (const [name, body] of Object.entries(local)) must(sha(body) === buildings.inputs[name], `the built ${name} differs from this checkout`)
  checkLanding(folder, pointer, BUILDING_INPUTS)
  for (const file of cores) {
    const core = readFileSync(file), has = file.endsWith('.json') ? parsed(core, file).serverCoreSha256 : sha(core), wanted = buildings.serverCoreSha256
    must(has === wanted, `${file} has server core ${String(has).slice(0, 12)}, and the city was checked with ${wanted.slice(0, 12)}: servers with it refuse this city. Build both from one core`)
  }
  return { release: pointer.release, manifest: pointer.manifest, serverCoreSha256: buildings.serverCoreSha256 }
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  const [command, ...args] = process.argv.slice(2)
  try {
    if (command === 'pack' && args.length === 2) {
      const { record, count, bytes, archive } = await packSelection(...args)
      console.log(`${record.tag}: ${count} files, ${bytes} bytes, index SHA-256 ${record.digest}\n${archive}`)
    } else if (command === 'restore' && !args.length) {
      const record = optedIn(pinOf())
      must(record, 'SF_BUILDINGS is not set: there is nothing to restore for the ordinary city')
      const folder = folderOf(record), count = restoreArchive(record.archive, record, folder)
      console.log(`${record.tag}: ${count} files restored at ${folder}`)
    } else if (command === 'check' && args.length) {
      const { release, manifest, serverCoreSha256 } = await cityIn(args[0], args.slice(1))
      console.log([release, manifest, ...(serverCoreSha256 ? [serverCoreSha256] : [])].join(' '))
    } else throw new Error('usage: node deploy/buildings.mjs pack SELECTION DIRECTORY | restore | check FOLDER [CORE...]')
  } catch (error) {
    console.error(`buildings: ${error.message}`)
    process.exitCode = 1
  }
}
