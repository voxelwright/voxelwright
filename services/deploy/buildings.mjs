// The city's rebuilt buildings (#2580), carried to CI beside the data bundle (data.mjs) and in its layout: `data.tar` of
// one release named by the digest of its index. deploy/buildings.json pins one, {pin, digest, tag} as data.json does.
// It is optional. Without it nothing here is fetched or built, and the city is the original one. To go back, delete it.
//
//   node deploy/buildings.mjs pack SELECTION DIRECTORY   writes DIRECTORY/TAG/data.tar and DIRECTORY/buildings.json from a private
//                                selection (sf/build.mjs --buildings) made for the pinned release. It never uploads.
//   node deploy/buildings.mjs restore ARCHIVE   checks a local archive against deploy/buildings.json and restores it, as
//                                `data.mjs fetch` does with the one it downloads
//   node deploy/buildings.mjs check FOLDER [CORE]   what a built or assembled city is: "<release> <manifest> [<server core>]".
//                                Fails unless that is exactly the pinned one, and CORE the server core it names
//   node deploy/buildings.mjs server-core DIGEST FILE...   fails unless each core, or a packed server's .json, is the one
//                                `check` named. An empty DIGEST is the ordinary city, which any server fits
//
// An archive holds a selection and only the files it names, each under its one fixed name. Anything else in it, in the
// selection or in the skyline's record is refused: a new kind of file is a row in SECTIONS, once the build reads it.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { brotliCompressSync, brotliDecompressSync, constants } from 'node:zlib'

const here = dirname(fileURLToPath(import.meta.url)), repo = dirname(dirname(here))
/** Where things are, for a caller that has them elsewhere (the tests). */
const PLACES = { descriptor: join(here, 'buildings.json'), village: join(homedir(), '.village', 'engine'), pilot: join(repo, 'engine', 'sf', 'pilot') }
/** The sections a selection may name, in the order sf/building-release.mjs `buildingRules` joins them behind the place rules. */
const SECTIONS = { towers: { file: 'towers.twr1', magic: 'TWR1' }, plans: { file: 'plans.bpl1', magic: 'BPL1' } }
const SELECTION = 'buildings.json', SKYLINE = 'far.json', INDEX = 'index.json'
const DIGEST = /^[0-9a-f]{64}$/, KEY = /^[0-9a-f]{16}$/, TILE = /^-?\d{1,6}_-?\d{1,6}$/
/** Why a tower keeps its old skyline: a few plain words, so no path, name or number rides along. */
const REASON = /^[a-z]+( [a-z]+){0,9}$/

const sha = (bytes) => createHash('sha256').update(bytes).digest('hex')
const must = (sound, why) => { if (!sound) throw new Error(why) }
const isObject = (value) => !!value && typeof value === 'object' && !Array.isArray(value)
const sorted = (list) => [...list].sort()
/** An object with these keys, perhaps some of `more`, and no other. */
const only = (value, keys, more = []) => isObject(value) && keys.every((k) => Object.hasOwn(value, k)) && Object.keys(value).every((k) => keys.includes(k) || more.includes(k))
const parsed = (bytes, what) => { try { return JSON.parse(bytes.toString('utf8')) } catch { throw new Error(`${what} is not JSON`) } }
const tagOf = (digest) => `sf-buildings-${digest.slice(0, 16)}`

/** A member path from an index, as a safe relative path: no absolute path, backslash, or empty, `.` or `..` part. */
export const safePath = (path) => typeof path === 'string' && !path.startsWith('/') && !path.includes('\\') && path.split('/').every((part) => part !== '' && part !== '.' && part !== '..')

// macOS's default pax archive adds AppleDouble files and extended attributes for each member.
// ustar needs only file bodies and portable headers. Give them a neutral owner on BSD and GNU tar.
export function archiveBundle(work, archive, members = [INDEX, 'files']) {
  const owner = process.platform === 'darwin'
    ? ['--no-mac-metadata', '--uid', '0', '--gid', '0', '--uname', 'root', '--gname', 'root']
    : ['--owner=0', '--group=0', '--numeric-owner']
  execFileSync('tar', [...owner, '--format', 'ustar', '-cf', archive, '-C', work, ...members])
}

/** What deploy/buildings.json pins, or null where there is none. One that cannot be read whole is an error, never the ordinary city. */
export function readDescriptor(file = PLACES.descriptor) {
  const there = lstatSync(file, { throwIfNoEntry: false })
  if (!there) return null
  const record = there.isFile() ? parsed(readFileSync(file), basename(file)) : null
  must(only(record, ['pin', 'digest', 'tag']) && DIGEST.test(record.pin) && DIGEST.test(record.digest) && record.tag === tagOf(record.digest), `${file} does not pin rebuilt buildings: take the one 'buildings.mjs pack' wrote, or delete it for the original city`)
  return record
}

/** That, for this release of the city and no other. */
function pinnedFor(pin, descriptor) {
  const record = readDescriptor(descriptor)
  if (record) must(record.pin === pin, `deploy/buildings.json is for pin ${record.pin.slice(0, 12)} but the city's is ${String(pin).slice(0, 12)}: pack a selection made for it, or delete deploy/buildings.json for the original city`)
  return record
}

/** The release sf/pilot/current.json pins, and its manifest beside it. */
function pilotOf(pilot) {
  const pointer = parsed(readFileSync(join(pilot, 'current.json')), 'sf/pilot/current.json')
  must(DIGEST.test(pointer.release) && pointer.manifest === `releases/${pointer.release}/manifest.json`, 'sf/pilot/current.json pins no release')
  return pointer
}

/**
 * A selection and everything it names, each file read by its fixed name through `read` and held to the digest over it.
 * Returns {files: path to bytes, sections: in the rules' order, far: the skyline's record or null, farSha256}.
 */
export function readSelection(read, pin) {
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
  if (!Object.hasOwn(plan, 'far')) return { files, sections, far: null, farSha256: undefined }
  must(plan.towers, 'a skyline needs the towers it was baked from')
  const far = parsed(named('far', SKYLINE), SKYLINE), keys = (list) => Array.isArray(list) && list.every((k) => KEY.test(k))
  must(only(far, ['version', 'source', 'towers', 'numbers', 'tiles', 'same', 'kept']) && isObject(far.numbers) && isObject(far.tiles) && isObject(far.kept), `${SKYLINE} is not a skyline's record`)
  must(far.version === 1 && far.source === pin && far.towers === plan.towers.sha256, `${SKYLINE} was made for another survey or other towers`)
  must(keys(far.same) && keys(Object.keys(far.numbers)) && Object.values(far.numbers).every(Number.isSafeInteger) && keys(Object.keys(far.kept)) &&
    Object.values(far.kept).every((why) => typeof why === 'string' && REASON.test(why)), `${SKYLINE} says something other than keys, numbers and plain reasons`)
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
  must(sha(listing) === record.digest, `${record.tag} is not the bundle deploy/buildings.json names`)
  const index = parsed(listing, INDEX)
  must(only(index, ['pin', 'files']) && index.pin === record.pin && Array.isArray(index.files), `${INDEX} is for another pin`)
  for (const f of index.files) must(only(f, ['path', 'bytes', 'sha256']) && safePath(f.path) && f.path !== INDEX && Number.isSafeInteger(f.bytes) && f.bytes > 0 && DIGEST.test(f.sha256), `${INDEX} names an unusable file: ${JSON.stringify(f?.path)}`)
  must(new Set(index.files.map((f) => f.path)).size === index.files.length, `${INDEX} names a file twice`)
  return index.files
}

/** A restored folder read again, byte by byte: the pinned index, every file in it, no other file, and a selection of just those. */
export function readRestored(folder, record) {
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

const folderOf = (village, record) => join(village, 'sf', 'buildings', record.digest)

/** Packs a private selection for the pinned release. Its skyline is proven against the staged release first. */
export async function packSelection(selection, directory, { village = PLACES.village, pilot = PLACES.pilot } = {}) {
  const pin = pilotOf(pilot).release, out = resolve(directory), inside = relative(repo, out)
  must(inside.startsWith('..'), `${out} is inside the repository: pack private buildings somewhere else`)
  must(lstatSync(selection, { throwIfNoEntry: false })?.isFile(), `${selection} is not a selection file`)
  const root = realpathSync(dirname(resolve(selection)))
  const { files, far } = readSelection((path) => {
    const file = path === SELECTION ? join(root, basename(selection)) : join(root, path)
    must(lstatSync(file, { throwIfNoEntry: false })?.isFile() && realpathSync(file) === file, `${path} is missing beside the selection, or reached through a link`)
    return readFileSync(file)
  }, pin)
  if (far) {
    const release = join(village, 'bay', '450-city-paint', 'sf', 'releases', pin), manifest = readFileSync(join(release, 'manifest.json'))
    must(sha(manifest) === pin, 'staged manifest differs from pin')
    const { readFarDelta } = await import('../../engine/sf/far/delta.mjs')
    readFarDelta(resolve(selection), release, JSON.parse(manifest))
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
    // Read back as CI will, before anything is handed over.
    restoreBuildings(archive, record, { village: join(work, 'again') })
    mkdirSync(join(out, record.tag), { recursive: true })
    copyFileSync(archive, join(out, record.tag, 'data.tar'))
    writeFileSync(join(out, 'buildings.json'), JSON.stringify(record, null, 2) + '\n')
    return { record, count: paths.length, bytes: statSync(archive).size, archive: join(out, record.tag, 'data.tar') }
  } finally { rmSync(work, { recursive: true, force: true }) }
}

/** Restores an archive that is wholly the pinned one, under its digest. Another bundle's folder is never touched. */
export function restoreBuildings(archive, record, { village = PLACES.village } = {}) {
  const folder = folderOf(village, record)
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
  return { folder, count: index.length }
}

/** For `data.mjs fetch`: the pinned buildings restored through its `download(tag, file)`. Null where none are pinned. */
export async function fetchBuildings(pin, download, { descriptor = PLACES.descriptor, village = PLACES.village } = {}) {
  const record = pinnedFor(pin, descriptor)
  if (!record) return null
  const folder = folderOf(village, record)
  try { readRestored(folder, record); return { record, folder, fetched: false } } catch { /* restored below, or it says why not */ }
  const work = mkdtempSync(join(tmpdir(), 'sf-buildings-'))
  try {
    const archive = join(work, 'data.tar')
    await download(record.tag, archive)
    return { record, ...restoreBuildings(archive, record, { village }), fetched: true }
  } finally { rmSync(work, { recursive: true, force: true }) }
}

/** For sf/build.mjs: the selection the city of this pin is built with, checked whole just now, or null for the original city. */
export function pinnedSelection(pin, { descriptor = PLACES.descriptor, village = PLACES.village } = {}) {
  const record = pinnedFor(pin, descriptor)
  if (!record) return null
  const folder = folderOf(village, record)
  try { readRestored(folder, record) } catch (e) { throw new Error(`${e.message}. Run 'node services/deploy/data.mjs fetch', or 'node services/deploy/buildings.mjs restore ARCHIVE' for a local one`) }
  return join(folder, SELECTION)
}

/**
 * What city a folder holds: a build's (`dist-sf`) or an assembled one (`dist-world`). It must be the pinned release as
 * it is, or that release with exactly the pinned buildings: the survey's manifest with the skyline's bands and nothing
 * else changed, the place rules of this checkout with those sections behind them, and every file that is bound to it.
 */
export async function cityIn(folder, { core = null, descriptor = PLACES.descriptor, village = PLACES.village, pilot = PLACES.pilot } = {}) {
  const at = existsSync(join(folder, 'sf', 'current.json')) ? join(folder, 'sf') : folder, pin = pilotOf(pilot).release
  const pointer = parsed(readFileSync(join(at, 'current.json')), 'current.json'), record = pinnedFor(pin, descriptor)
  must(DIGEST.test(pointer.release) && pointer.manifest === `releases/${pointer.release}/manifest.json`, `${folder} names no release`)
  const bytes = readFileSync(join(at, pointer.manifest)), manifest = parsed(bytes, 'its manifest')
  must(sha(bytes) === pointer.release, `${folder}'s manifest is not the release it names`)
  if (!record) {
    must(pointer.buildings === undefined && manifest.buildings === undefined, `${folder} has rebuilt buildings, and no deploy/buildings.json pins them`)
    must(pointer.release === pin, `${folder} holds release ${pointer.release.slice(0, 12)}, not the pinned ${pin.slice(0, 12)}`)
    return { release: pointer.release, manifest: pointer.manifest, serverCoreSha256: null }
  }
  must(pointer.buildings === 1 && manifest.buildings, `${folder} has the original buildings, and deploy/buildings.json pins rebuilt ones: build it again`)
  const [{ checkBuildingIdentity }, { boundFiles }, { mergedFar }, { placeRulesBin }] = await Promise.all([
    import('../../engine/sf/building-release.mjs'), import('../../engine/page/building-inputs.ts'), import('../../engine/sf/far/delta.mjs'), import('../../engine/sf/place-rules.mjs'),
  ])
  const selection = readRestored(folderOf(village, record), record), release = join(at, dirname(pointer.manifest))
  // An assembled city keeps only the Brotli copy of a binary file.
  const served = (path) => { const file = join(release, path); return existsSync(file) ? readFileSync(file) : brotliDecompressSync(readFileSync(`${file}.br`)) }
  const rules = Buffer.concat([placeRulesBin(manifest.levels[0].tiles), ...selection.sections]), { buildings } = manifest
  must(sha(rules) === pointer.rulesSha256, `${folder} was built with other building rules than the pinned selection's`)
  checkBuildingIdentity(pointer, bytes, rules, pin)
  must(buildings.farSha256 === selection.farSha256, `${folder} was built with another skyline than the pinned selection's`)
  const survey = readFileSync(join(pilot, 'releases', pin, 'manifest.json')), source = parsed(survey, "the survey's manifest")
  must(sha(survey) === pin, `sf/pilot/releases/${pin.slice(0, 12)}… is not the pinned manifest`)
  const tiles = Object.fromEntries(Object.entries(selection.far?.tiles ?? {}).map(([tile, { bands }]) => [tile, bands.map((rec, band) => {
    if (!rec) return source.far.tiles[tile][band]
    const { was: _, ...now } = rec
    return now
  })]))
  must(sha(JSON.stringify({ ...source, ...(selection.far && { far: mergedFar(source.far, { tiles }) }), buildings }) + '\n') === pointer.release, `${folder} differs from the pinned survey in more than the pinned buildings`)
  for (const [path, body] of selection.files) if (path.startsWith('far/')) must(served(path).equals(body), `${folder} holds another ${path} than the pinned selection`)
  for (const [name, digest] of Object.entries(boundFiles(buildings))) must(sha(served(`bay/${name}`)) === digest, `${folder} holds another bay/${name} than its release names`)
  if (core) checkServerCore(buildings.serverCoreSha256, [core], { descriptor })
  return { release: pointer.release, manifest: pointer.manifest, serverCoreSha256: buildings.serverCoreSha256 }
}

/** Whether every core here (a .wasm, or the .json scripts/packages.mjs writes beside a server) is the one the city's servers must run. */
export function checkServerCore(wanted, files, { descriptor = PLACES.descriptor } = {}) {
  const pinned = readDescriptor(descriptor) !== null
  must(pinned === !!wanted, pinned ? 'deploy/buildings.json pins rebuilt buildings, and the city named no server core' : 'the city names a server core, and no deploy/buildings.json pins rebuilt buildings')
  if (!wanted) return false
  must(DIGEST.test(wanted) && files.length, 'name the digest of a server core and what to compare with it')
  for (const file of files) {
    const bytes = readFileSync(file), has = file.endsWith('.json') ? parsed(bytes, file).serverCoreSha256 : sha(bytes)
    must(has === wanted, `${file} has server core ${String(has).slice(0, 12)}, and the city was checked with ${wanted.slice(0, 12)}: servers with it refuse this city. Build both from one core`)
  }
  return true
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  const [command, ...args] = process.argv.slice(2)
  try {
    if (command === 'pack' && args.length === 2) {
      const { record, count, bytes, archive } = await packSelection(...args)
      console.log(`${record.tag}: ${count} files, ${bytes} bytes, index SHA-256 ${record.digest}\n${archive}`)
    } else if (command === 'restore' && args.length === 1) {
      const record = pinnedFor(pilotOf(PLACES.pilot).release, PLACES.descriptor)
      must(record, 'no deploy/buildings.json pins rebuilt buildings: nothing to restore')
      const { count, folder } = restoreBuildings(resolve(args[0]), record)
      console.log(`${record.tag}: ${count} files restored at ${folder}`)
    } else if (command === 'check' && (args.length === 1 || args.length === 2)) {
      const { release, manifest, serverCoreSha256 } = await cityIn(args[0], { core: args[1] ?? null })
      console.log([release, manifest, ...(serverCoreSha256 ? [serverCoreSha256] : [])].join(' '))
    } else if (command === 'server-core' && args.length >= 2) {
      const [wanted, ...files] = args
      console.log(checkServerCore(wanted, files) ? `the server has the city's core ${wanted.slice(0, 12)}` : 'the ordinary city: any server core fits')
    } else throw new Error('usage: node deploy/buildings.mjs pack SELECTION DIRECTORY | restore ARCHIVE | check FOLDER [CORE] | server-core DIGEST FILE...')
  } catch (error) {
    console.error(`buildings: ${error.message}`)
    process.exitCode = 1
  }
}
