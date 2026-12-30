// What the realm's build reads from ~/.village and git does not hold (#450), carried to CI as one GitHub Release asset:
// the pinned release (engine/sf/pilot/current.json), the street graphs the road's marks come from, and the kept car.
// Every file is stored as Brotli: the release's as the quality-11 copies sf/build.mjs keeps in
// ~/.village/engine/sf/br (so CI links them from sf/br-release and compresses nothing again), the rest at quality 9.
//
//   node deploy/data.ts pack    on the machine that has ~/.village, after the pin moves: bundles, uploads the bundle
//                                as release `sf-data-<digest>` (once: an existing one is left as it is) and writes
//                                deploy/data.json, which is committed with the pin
//   node deploy/data.ts pack-local PIN DIRECTORY   writes DIRECTORY/TAG/data.tar and DIRECTORY/data.json for a staged release
//   node deploy/data.ts fetch [--force | ARCHIVE] [--prune-br]   restores the pinned release and verifies its contents.
//                                An explicit archive is always checked. --force downloads again. An ordinary fetch
//                                reuses a verified local restore when its stamp, manifest and files match. In CI (or
//                                with --prune-br), sf/br is pruned to current release packs plus a bounded bay/ budget.
import { brotliCompressSync, brotliDecompressSync, constants } from 'node:zlib'
import { createWriteStream } from 'node:fs'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { createHash, type BinaryLike } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { bundleHorizon, streamPacks } from '../../engine/sf/stream-packs.mjs'
import type { ReleaseAsset } from './release.ts'

/** engine/sf/pilot/current.json: the release the realm is built from, and where its manifest is. */
export interface Pin { version: number; release: string; manifest: string }
/** deploy/data.json: the bundle of what that release's build reads, by the pin, the SHA-256 of its index and its tag. */
export interface BundleRecord { pin: string; digest: string; tag: string }
/** A file as the bundle's index.json names it: its path under ~/.village/engine. `q11`: stored as the release's own copy. */
export interface BundledFile { path: string; bytes: number; sha256: string; q11: boolean }
/** The bundle's index.json. */
export interface BundleIndex { pin: string; files: BundledFile[] }
/** sf-data.stamp.json: which bundle is restored, and the size of each file it gave. */
export interface RestoreStamp extends BundleRecord { files: [path: string, bytes: number][] }
/** The parts of a release's manifest that name what sf/build.mjs packs. */
interface PackedManifest {
  far?: { landing?: { tiles?: Record<string, { path: string }> } }
  cars?: { index?: { path: string }; objects?: Record<string, { path: string }> }
  life?: { index?: { path: string }; objects?: Record<string, { path: string }> }
  names?: Record<string, { path: string }>
}
/** sf/br/.manifest.json: the packs of the pin that was last restored. */
interface BrManifest { version: number; pin: string; packKey: string; packs: string[] }
export interface PruneOptions { cacheDir: string; releaseBrNames: Set<string>; pin: string; packKey: string; computePackNames: () => Set<string>; bayBudgetBytes?: number }
export interface PruneResult { keptPacks: number; keptOther: number; keptOtherBytes: number; prunedPacks: number; prunedOther: number; prunedLinks: number; hashedPacks: boolean }
export interface RestoreOptions { archive: string; work: string; village?: string; pin: string; record: BundleRecord; repoRoot?: string; prune?: boolean; bayBudgetBytes?: number }

const here = dirname(fileURLToPath(import.meta.url)), repo = dirname(dirname(here))
const VILLAGE = join(homedir(), '.village', 'engine')
const CACHE = join(VILLAGE, 'sf', 'br')
const RELEASE_CACHE = join(VILLAGE, 'sf', 'br-release')
const RECORD = join(here, 'data.json')
export const BR_MANIFEST = '.manifest.json'
/** Cap on non-pack (bay/*) generated Brotli files retained in sf/br during CI pruning. */
export const BAY_BUDGET_BYTES = 64 * 1024 * 1024
const sha = (b: NonSharedBuffer | string) => createHash('sha256').update(b).digest('hex')
/** sf/build.mjs's filename for a file's quality-11 copy in its cache. */
export const brCacheName = (body: NonSharedBuffer) => `${createHash('sha256').update(body).update('q11').digest('hex')}.br`
/** sf/build.mjs's path for a file's quality-11 copy in its cache. */
const cached = (body: NonSharedBuffer) => join(CACHE, brCacheName(body))
const fail: (why: string) => never = (why) => { console.error(`data: ${why}`); process.exit(1) }
// Links are followed: a staged release shares library folders between generations by linking them (sf/release.md).
const files = (dir: string): string[] => readdirSync(dir).filter((name) => !name.startsWith('.')).flatMap((name) => (statSync(join(dir, name)).isDirectory() ? files(join(dir, name)) : [join(dir, name)]))
// The bundle is a release of this repository, wherever the checkout's remote points.
const REPO = process.env.GITHUB_REPOSITORY ?? 'voxelwright/voxelwright'
const gh = (command: string, ...args: string[]) => execFileSync('gh', ['release', command, '--repo', REPO, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })

/** Parse `data.ts fetch` arguments without mutating process state. */
export function parseFetchArgs(argv: string[]): { force: boolean; prune: boolean; source: string | null } {
  let force = false, prune = false, source: string | null = null
  for (const arg of argv) {
    if (arg === '--force') force = true
    else if (arg === '--prune-br') prune = true
    else if (arg.startsWith('--')) throw new Error(`unknown option ${arg}`)
    else if (source !== null) throw new Error('at most one archive path is allowed')
    else source = arg
  }
  if (force && source) throw new Error('--force cannot be combined with an explicit archive')
  return { force, prune, source }
}

/**
 * Store a release file's q11 Brotli copy outside `sf/br` (`sf/br-release/`) and place a relative symlink inside
 * `sf/br`. GNU tar (used by actions/cache) preserves symlinks without dereferencing, so the small `sf/br` cache
 * carries only build-generated copies while sf/build.mjs and sf/landing.mjs still find every release copy in `sf/br`.
 */
export function linkReleaseBrotli(cacheDir: string, releaseCacheDir: string, name: string, brotli: NonSharedBuffer) {
  const target = join(releaseCacheDir, name)
  writeFileSync(target, brotli)
  const link = join(cacheDir, name)
  const relTarget = relative(cacheDir, target)
  try {
    const existing = lstatSync(link, { throwIfNoEntry: false })
    if (existing) rmSync(link, { force: true })
    symlinkSync(relTarget, link)
  } catch (err) {
    // Unprivileged Windows without Developer Mode cannot create symlinks; fall back to a regular file.
    if ((err as NodeJS.ErrnoException | undefined)?.code === 'EPERM' || (err as NodeJS.ErrnoException | undefined)?.code === 'EACCES') writeFileSync(link, brotli)
    else throw err
  }
}

/** Remove only dangling symlinks from `cacheDir` (used outside CI so local dev caches are never pruned). */
export function cleanDanglingSymlinks(cacheDir: string) {
  let removed = 0
  if (!existsSync(cacheDir)) return removed
  for (const entry of readdirSync(cacheDir, { withFileTypes: true })) {
    if (!entry.isSymbolicLink()) continue
    const at = join(cacheDir, entry.name)
    if (!existsSync(at)) { rmSync(at, { force: true }); removed++ }
  }
  return removed
}

function packBrName(relDir: string, paths: string[]) {
  const sorted = [...paths].sort()
  const bodies = sorted.map((p) => readFileSync(join(relDir, p)))
  const dir: Record<string, [at: number, length: number]> = {}
  let at = 0
  for (let i = 0; i < sorted.length; i++) {
    dir[sorted[i]] = [at, bodies[i].length]
    at += bodies[i].length
  }
  const head = Buffer.from(JSON.stringify(dir))
  const lead = Buffer.alloc(8)
  lead.write('VXPK', 0, 'latin1')
  lead.writeUInt32LE(head.length, 4)
  const hash = createHash('sha256').update(lead).update(head)
  for (const body of bodies) hash.update(body)
  return `${hash.update('q11').digest('hex')}.br`
}

/**
 * Exact set of quality-11 `.br` filenames in `sf/br` for every VXPK release pack `sf/build.mjs` generates from
 * `relDir/manifest.json` (landing, streamPacks + bundleHorizon, cars, life, names).
 */
export function expectedPackBrNames(relDir: string) {
  // The pinned release's manifest, as the build reads it.
  const manifest: PackedManifest = JSON.parse(readFileSync(join(relDir, 'manifest.json'), 'utf8'))
  const names = new Set<string>()
  const add = (paths: string[]) => { if (paths.length) names.add(packBrName(relDir, paths)) }

  const landingPaths = Object.values(manifest.far?.landing?.tiles ?? {}).map((r) => r.path)
  add(landingPaths)

  const groups = streamPacks(manifest)
  bundleHorizon(groups, manifest)
  for (const [, paths] of groups) add(paths)

  if (manifest.cars?.index && manifest.cars?.objects) {
    add([
      manifest.cars.index.path,
      ...Object.values(manifest.cars.objects).map((r) => r.path).filter((p) => !/\.(bin|vlod|glb)$/.test(p)),
    ])
  }

  if (manifest.life?.index && manifest.life?.objects) {
    const metaPaths = [manifest.life.index.path]
    const lifeSets = new Map<string, string[]>()
    for (const [key, rec] of Object.entries(manifest.life.objects)) {
      if (key === 'transit') { metaPaths.push(rec.path); continue }
      const [e, n] = key.split('_').map(Number)
      if (!Number.isFinite(e) || !Number.isFinite(n)) continue
      const name = `life-${Math.floor(e / 4)}_${Math.floor(n / 4)}.pack`
      if (!lifeSets.has(name)) lifeSets.set(name, [])
      lifeSets.get(name)!.push(rec.path)
    }
    add(metaPaths)
    for (const [, paths] of lifeSets) add(paths)
  }

  const nameSets = new Map<string, string[]>()
  for (const [sq, rec] of Object.entries(manifest.names ?? {})) {
    const [e, n] = sq.split('_').map(Number)
    if (!Number.isFinite(e) || !Number.isFinite(n)) continue
    const name = `names-${Math.floor(e / 4)}_${Math.floor(n / 4)}.pack`
    if (!nameSets.has(name)) nameSets.set(name, [])
    nameSets.get(name)!.push(rec.path)
  }
  for (const [, paths] of nameSets) add(paths)

  return names
}

/** Digest that changes whenever the pin or pack-grouping logic changes. */
export function packConfigKey(pinValue: BinaryLike, repoRoot = repo) {
  return createHash('sha256')
    .update(pinValue)
    .update(readFileSync(join(repoRoot, 'engine/sf/stream-packs.mjs')))
    .update(readFileSync(join(repoRoot, 'engine/page/stream-packs.ts')))
    .digest('hex')
}

/**
 * Bound `sf/br` growth in CI: drop stale release symlinks, stray `.part` files, dead packs from previous pins, and any
 * non-pack (`bay/*`) copies past `bayBudgetBytes` (newest mtime kept). Reuses the recorded pack set when `pin` and
 * `packKey` match `.manifest.json` so exact hits avoid re-reading 5 GB of release inputs.
 */
export function pruneBrotliCache({ cacheDir, releaseBrNames, pin: pinValue, packKey, computePackNames, bayBudgetBytes = BAY_BUDGET_BYTES }: PruneOptions): PruneResult {
  mkdirSync(cacheDir, { recursive: true })
  const manifestPath = join(cacheDir, BR_MANIFEST)
  let prev: Partial<BrManifest> | null = null
  try {
    // This function's own file: its version and that it lists packs are checked, the rest is compared.
    const parsed: Partial<BrManifest> | null = JSON.parse(readFileSync(manifestPath, 'utf8'))
    if (parsed?.version === 1 && Array.isArray(parsed.packs)) prev = parsed
  } catch { /* no prior manifest or unreadable */ }

  const prevPacks = new Set(prev?.packs ?? [])
  const reusePacks = Boolean(prev && prev.pin === pinValue && prev.packKey === packKey)
  const currentPacks = reusePacks ? prevPacks : computePackNames()

  let keptPacks = 0, prunedPacks = 0, prunedLinks = 0, prunedOther = 0
  const otherFiles: { name: string; at: string; size: number; mtimeMs: number }[] = []
  for (const entry of readdirSync(cacheDir, { withFileTypes: true })) {
    const name = entry.name
    if (name === BR_MANIFEST) continue
    const at = join(cacheDir, name)
    if (name.endsWith('.part')) { rmSync(at, { force: true }); prunedOther++; continue }
    if (entry.isSymbolicLink()) {
      if (!releaseBrNames.has(name)) { rmSync(at, { force: true }); prunedLinks++ }
      continue
    }
    if (!entry.isFile() || !name.endsWith('.br')) continue
    if (releaseBrNames.has(name)) continue
    if (currentPacks.has(name)) { keptPacks++; continue }
    if (prevPacks.has(name)) { rmSync(at, { force: true }); prunedPacks++; continue }
    const st = statSync(at)
    otherFiles.push({ name, at, size: st.size, mtimeMs: st.mtimeMs })
  }

  otherFiles.sort((a, b) => (b.mtimeMs - a.mtimeMs) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  let keptOther = 0, keptOtherBytes = 0
  for (const file of otherFiles) {
    if (keptOtherBytes + file.size <= bayBudgetBytes) {
      keptOther++
      keptOtherBytes += file.size
    } else {
      rmSync(file.at, { force: true })
      prunedOther++
    }
  }

  writeFileSync(manifestPath, JSON.stringify({ version: 1, pin: pinValue, packKey, packs: [...currentPacks].sort() }) + '\n')
  return { keptPacks, keptOther, keptOtherBytes, prunedPacks, prunedOther, prunedLinks, hashedPacks: !reusePacks }
}

// macOS's default pax archive adds AppleDouble files and extended attributes for each member.
// ustar needs only file bodies and portable headers. Give them a neutral owner on BSD and GNU tar.
export function archiveBundle(work: string, archive: string, members = ['index.json', 'files']) {
  const owner = process.platform === 'darwin'
    ? ['--no-mac-metadata', '--uid', '0', '--gid', '0', '--uname', 'root', '--gname', 'root']
    : ['--owner=0', '--group=0', '--numeric-owner']
  execFileSync('tar', [...owner, '--format', 'ustar', '-cf', archive, '-C', work, ...members])
}

// Private Actions jobs already supply GH_TOKEN. Send it only to GitHub's API.
async function download(tag: string, archive: string) {
  const base = process.env.VOXELWRIGHT_DATA_URL
  let url = new URL(`${base ?? `https://github.com/${REPO}/releases/download`}/${tag}/data.tar`)
  let headers: Record<string, string> = {}
  if (!base && process.env.GH_TOKEN && process.env.GITHUB_REPOSITORY) {
    headers = { Authorization: `Bearer ${process.env.GH_TOKEN}` }
    const release = await fetch(`https://api.github.com/repos/${REPO}/releases/tags/${tag}`, { headers })
    if (!release.ok) throw new Error(`GitHub release lookup returned HTTP ${release.status}`)
    // What GitHub answers for a release, of which its assets are read.
    const asset = (await release.json() as { assets: ReleaseAsset[] }).assets.find((a) => a.name === 'data.tar')
    if (!asset) throw new Error(`No data.tar in ${tag}`)
    url = new URL(`https://api.github.com/repos/${REPO}/releases/assets/${asset.id}`)
    headers.Accept = 'application/octet-stream'
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))) {
    throw new Error('VOXELWRIGHT_DATA_URL requires HTTPS or a loopback mirror')
  }
  const response = await fetch(url, { headers })
  if (!response.ok) throw new Error(`Cannot download ${tag}/data.tar (HTTP ${response.status}). Check VOXELWRIGHT_DATA_URL.`)
  await pipeline(response.body!, progress(Number(response.headers.get('content-length')) || 0), createWriteStream(archive))
}

/** Passes the download through and prints MB received at most every two seconds, then once at the end. */
function progress(total: number) {
  const mb = (bytes: number) => (bytes / 1e6).toFixed(1)
  const line = (got: number) => console.log(`data: ${mb(got)}${total ? ` / ${mb(total)}` : ''} MB`)
  let got = 0, shown = performance.now()
  return new Transform({
    transform(chunk: Buffer, _encoding, done) {
      got += chunk.length
      if (performance.now() - shown >= 2000) { shown = performance.now(); line(got) }
      done(null, chunk)
    },
    flush(done) { line(got); done() },
  })
}

/** A member path from the index, as a safe relative path: no absolute path, backslash, or empty, `.` or `..` part. */
export const safePath = (path: string) => typeof path === 'string' && !path.startsWith('/') && !path.includes('\\') && path.split('/').every((part) => part !== '' && part !== '.' && part !== '..')

// What the build reads, under ~/.village/engine (sf/build.mjs: STAGED, GRAPHS and SHELF).
const releasePath = (pinValue: string) => `bay/450-city-paint/sf/releases/${pinValue}`
const inputsFor = (pinValue: string) => [releasePath(pinValue), 'bay/sf-450-city/packs/graph', 'kept-cars/shelf/1cb43f52cfc96e74e974e0a7.json']

/** True when the stamp names this bundle, the manifest hashes to the pin and every recorded file has its size. */
export function isRestored({ village = VILLAGE, pin: pinValue, record }: { village?: string; pin: string; record: BundleRecord }): boolean {
  try {
    // Written by restoreBundle; what it says is checked against the files here.
    const stamp: RestoreStamp = JSON.parse(readFileSync(join(village, 'sf-data.stamp.json'), 'utf8'))
    if (stamp.pin !== record.pin || stamp.digest !== record.digest || !Array.isArray(stamp.files)) return false
    if (sha(readFileSync(join(village, releasePath(pinValue), 'manifest.json'))) !== pinValue) return false
    return stamp.files.every(([path, bytes]) => safePath(path) && statSync(join(village, path)).size === bytes)
  } catch { return false }
}

/**
 * Verify and unpack a data bundle archive into `village`, link q11 release copies into `sf/br` from `sf/br-release`,
 * and optionally prune stale `sf/br` entries (used in CI).
 */
export function restoreBundle({ archive, work, village = VILLAGE, pin: pinValue, record, repoRoot = repo, prune = false, bayBudgetBytes = BAY_BUDGET_BYTES }: RestoreOptions): { count: number; releaseBrCount: number; pruned: PruneResult | null } {
  const listing = execFileSync('tar', ['-xOf', archive, 'index.json'], { maxBuffer: 8 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] })
  if (sha(listing) !== record.digest) throw new Error(`${record.tag} is not the bundle deploy/data.json names`)
  // JSON.parse reads a Buffer as its text. The digest above says these are the bytes data.json names.
  const { files: index }: BundleIndex = JSON.parse(listing as unknown as string)
  const inputs = inputsFor(pinValue)
  // The pinned index determines which members tar can restore. Older archives also hold private clips.
  const publicFiles = index.filter((f) => inputs.some((path) => f.path === path || f.path.startsWith(path + '/')))
  const unsafe = publicFiles.find((f) => !safePath(f.path))
  if (unsafe) throw new Error(`index.json names an unsafe path: ${JSON.stringify(unsafe.path)}`)
  const members = join(work, 'members')
  writeFileSync(members, publicFiles.map((f) => `files/${f.path}.br\n`).join(''))
  execFileSync('tar', ['-xf', archive, '-C', work, '-T', members], { stdio: ['ignore', 'ignore', 'pipe'] })
  rmSync(archive, { force: true })

  const cacheDir = join(village, 'sf', 'br')
  const releaseCacheDir = join(village, 'sf', 'br-release')
  mkdirSync(cacheDir, { recursive: true })
  mkdirSync(releaseCacheDir, { recursive: true })

  const releaseBrNames = new Set<string>()
  for (const f of publicFiles) {
    const member = join(work, 'files', `${f.path}.br`)
    if (!lstatSync(member).isFile()) throw new Error(`${f.path} is not a regular file`)
    const brotli = readFileSync(member), body = brotliDecompressSync(brotli)
    if (body.length !== f.bytes || sha(body) !== f.sha256) throw new Error(`${f.path} is not the file that was packed`)
    mkdirSync(dirname(join(village, f.path)), { recursive: true })
    writeFileSync(join(village, f.path), body)
    if (f.q11) {
      const name = brCacheName(body)
      if (!releaseBrNames.has(name)) {
        releaseBrNames.add(name)
        linkReleaseBrotli(cacheDir, releaseCacheDir, name, brotli)
      }
    }
    rmSync(member, { force: true })
  }

  let pruned: PruneResult | null = null
  if (prune) {
    const relDir = join(village, releasePath(pinValue))
    pruned = pruneBrotliCache({
      cacheDir,
      releaseBrNames,
      pin: pinValue,
      packKey: packConfigKey(pinValue, repoRoot),
      computePackNames: () => expectedPackBrNames(relDir),
      bayBudgetBytes,
    })
  } else {
    cleanDanglingSymlinks(cacheDir)
  }

  const stampPath = join(village, 'sf-data.stamp.json')
  writeFileSync(stampPath, JSON.stringify({ pin: pinValue, digest: record.digest, tag: record.tag, files: publicFiles.map((f) => [f.path, f.bytes]) }) + '\n')
  return { count: publicFiles.length, releaseBrCount: releaseBrNames.size, pruned }
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)

if (isMain) {
  const localPack = process.argv[2] === 'pack-local'
  if (localPack && (process.argv.length !== 5 || !/^[0-9a-f]{64}$/.test(process.argv[3]))) throw new Error('usage: node deploy/data.ts pack-local PIN DIRECTORY')
  const pin = localPack ? process.argv[3] : (JSON.parse(readFileSync(join(repo, 'engine/sf/pilot/current.json'), 'utf8')) as Pin).release
  const RELEASE = releasePath(pin)
  const INPUTS = inputsFor(pin)
  const STAMP = join(VILLAGE, 'sf-data.stamp.json')

  if (localPack || process.argv[2] === 'pack') {
    if (sha(readFileSync(join(VILLAGE, RELEASE, 'manifest.json'))) !== pin) fail('staged manifest differs from pin')
    const work = mkdtempSync(join(tmpdir(), 'sf-data-')), index: BundledFile[] = []
    try {
      for (const input of INPUTS) {
        let at = join(VILLAGE, input), rootBase = VILLAGE
        if (!existsSync(at)) fail(`${at} is missing`)
        // Compact-stored city releases keep tiles in `.bay-store`: export verified objects before packing.
        if (input === RELEASE && existsSync(join(at, '.bay-store')) && !existsSync(join(at, 'tiles'))) {
          const python = join(VILLAGE, 'bay', 'venv', 'bin', 'python')
          const exported = join(work, 'exported', RELEASE)
          execFileSync(python, [join(repo, 'engine/bay/compact_store.py'), join(at, 'manifest.json'), exported], { stdio: 'inherit' })
          at = exported
          rootBase = join(work, 'exported')
        }
        for (const file of statSync(at).isDirectory() ? files(at) : [at]) {
          const path = relative(rootBase, file).split(sep).join('/'), body = readFileSync(file)
          // The release's own quality-11 copy, which the build made; the rest made here, at quality 9. Without the build's
          // copies CI would compress the whole release again at quality 11, for longer than its run may take.
          if (path.startsWith(RELEASE) && !existsSync(cached(body))) fail(`${path} has no quality-11 copy in ${CACHE}: run node engine/sf/build.mjs first`)
          const brotli = path.startsWith(RELEASE) ? readFileSync(cached(body)) : brotliCompressSync(body, { params: { [constants.BROTLI_PARAM_QUALITY]: 9, [constants.BROTLI_PARAM_SIZE_HINT]: body.length } })
          mkdirSync(dirname(join(work, 'files', path)), { recursive: true })
          writeFileSync(join(work, 'files', `${path}.br`), brotli)
          index.push({ path, bytes: body.length, sha256: sha(body), q11: path.startsWith(RELEASE) })
        }
      }
      index.sort((a, b) => (a.path < b.path ? -1 : 1))
      const listing = JSON.stringify({ pin, files: index }), digest = sha(listing)
      writeFileSync(join(work, 'index.json'), listing)
      const tag = `sf-data-${digest.slice(0, 16)}`
      const archive = join(work, 'data.tar')
      const record = JSON.stringify({ pin, digest, tag }, null, 2) + '\n'
      if (localPack) {
        const directory = process.argv[4]
        mkdirSync(join(directory, tag), { recursive: true })
        archiveBundle(work, archive)
        copyFileSync(archive, join(directory, tag, 'data.tar'))
        writeFileSync(join(directory, 'data.json'), record)
        console.log(`${tag}: ${index.length} files, ${statSync(archive).size} bytes, index SHA-256 ${digest}`)
      } else {
        const there = (() => { try { gh('view', tag, '--json', 'tagName'); return true } catch { return false } })()
        if (there) console.log(`${tag} is uploaded already`)
        else {
          archiveBundle(work, archive)
          gh('create', tag, archive, '--title', `SF realm data ${pin.slice(0, 12)}`, '--notes', `The inputs the realm's build reads from ~/.village for pin ${pin} (deploy/data.ts).`, '--latest=false')
          console.log(`uploaded ${tag}: ${index.length} files`)
        }
        writeFileSync(RECORD, record)
        console.log(`wrote deploy/data.json for pin ${pin.slice(0, 12)}: commit it with the pin`)
      }
    } finally {
      rmSync(work, { recursive: true, force: true })
    }
  } else if (process.argv[2] === 'fetch') {
    let parsed: ReturnType<typeof parseFetchArgs>
    try { parsed = parseFetchArgs(process.argv.slice(3)) } catch (err) {
      fail(`${(err as Error).message}\nusage: node deploy/data.ts fetch [--force | ARCHIVE] [--prune-br]`)
    }
    const { force, source } = parsed
    const prune = parsed.prune || Boolean(process.env.CI)
    const record: BundleRecord = JSON.parse(readFileSync(RECORD, 'utf8'))
    if (record.pin !== pin) fail(`deploy/data.json is for pin ${record.pin.slice(0, 12)} but engine/sf/pilot/current.json pins ${pin.slice(0, 12)}: run node deploy/data.ts pack and commit deploy/data.json`)
    if (!source && !force && isRestored({ village: VILLAGE, pin, record })) {
      console.log(`${record.tag}: already restored for pin ${pin.slice(0, 12)} under ${VILLAGE} (--force downloads again)`)
      process.exit(0)
    }
    // A stamp is only ever written after a complete, verified restore; drop the old one before touching any file.
    rmSync(STAMP, { force: true })
    const work = mkdtempSync(join(tmpdir(), 'sf-data-'))
    try {
      const archive = join(work, 'data.tar')
      if (source) copyFileSync(source, archive)
      else await download(record.tag, archive)
      const result = restoreBundle({ archive, work, village: VILLAGE, pin, record, repoRoot: repo, prune })
      console.log(`${record.tag}: ${result.count} files restored for pin ${pin.slice(0, 12)} under ${VILLAGE}`)
      if (result.pruned) {
        const p = result.pruned
        console.log(`data: br cache kept ${p.keptPacks} packs + ${p.keptOther} bay/other (${(p.keptOtherBytes / 1048576).toFixed(1)} MiB), pruned ${p.prunedPacks} old packs + ${p.prunedOther} old other + ${p.prunedLinks} stale links`)
      }
    } catch (error) {
      console.error(`data: ${(error as Error).message}`)
      process.exitCode = 1
    } finally {
      rmSync(work, { recursive: true, force: true })
    }
  } else fail('usage: node deploy/data.ts pack|pack-local PIN DIRECTORY|fetch [--force | ARCHIVE] [--prune-br]')
}
