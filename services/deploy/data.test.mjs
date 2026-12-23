import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { brotliCompressSync, constants } from 'node:zlib'
import { makePack } from '../../engine/sf/stream-packs.mjs'
import {
  BR_MANIFEST,
  brCacheName,
  cleanDanglingSymlinks,
  expectedPackBrNames,
  isRestored,
  linkReleaseBrotli,
  packConfigKey,
  parseFetchArgs,
  pruneBrotliCache,
  restoreBundle,
} from './data.mjs'

const sha = (buf) => createHash('sha256').update(buf).digest('hex')
const q11 = (buf) => brotliCompressSync(buf, { params: { [constants.BROTLI_PARAM_QUALITY]: 11, [constants.BROTLI_PARAM_SIZE_HINT]: buf.length } })

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'vw-data-test-'))
  try { return fn(dir) } finally { rmSync(dir, { recursive: true, force: true }) }
}

/** Build a minimal staged release directory and a matching `data.tar` bundle in `work`. */
function makeSyntheticBundle(work, { tileBody, carBody, nameBody }) {
  const tileBytes = Buffer.from(tileBody)
  const far0Bytes = Buffer.from('far0-payload')
  const far1Bytes = Buffer.from('far1-payload')
  const landingBytes = Buffer.from('landing-payload')
  const carIndexBytes = Buffer.from(JSON.stringify({ cars: [{ id: 'test_car', path: 'test_car.json' }] }))
  const carBytes = Buffer.from(carBody)
  const carBinBytes = Buffer.from('big-binary-mesh-excluded-from-cars-pack')
  const lifeIndexBytes = Buffer.from(JSON.stringify({ squares: ['550_4180'] }))
  const lifeTransitBytes = Buffer.from(JSON.stringify({ routes: [] }))
  const lifeSqBytes = Buffer.from(JSON.stringify({ peds: 1 }))
  const nameBytes = Buffer.from(nameBody)

  const manifestObj = {
    version: 1,
    levels: [{ level: 0, size: 1024, tiles: { '0_0': { path: 'tiles/0/0_0.bay', bytes: tileBytes.length, sha256: sha(tileBytes) } }, sea: [] }],
    far: {
      landing: { tiles: { '0_0': { path: 'far/landing/0_0.far', bytes: landingBytes.length, sha256: sha(landingBytes) } } },
      tiles: {
        '0_0': [
          { path: 'far/0/0_0.far', bytes: far0Bytes.length, sha256: sha(far0Bytes) },
          { path: 'far/1/0_0.far', bytes: far1Bytes.length, sha256: sha(far1Bytes) },
        ],
      },
    },
    cars: {
      index: { path: 'cars/index.json', bytes: carIndexBytes.length, sha256: sha(carIndexBytes) },
      objects: {
        'test_car.json': { path: 'cars/test_car.json', bytes: carBytes.length, sha256: sha(carBytes) },
        'mesh.vlod': { path: 'cars/mesh.vlod', bytes: carBinBytes.length, sha256: sha(carBinBytes) },
      },
    },
    life: {
      index: { path: 'life/index.json', bytes: lifeIndexBytes.length, sha256: sha(lifeIndexBytes) },
      objects: {
        transit: { path: 'life/transit.json', bytes: lifeTransitBytes.length, sha256: sha(lifeTransitBytes) },
        '550_4180': { path: 'life/550_4180.json', bytes: lifeSqBytes.length, sha256: sha(lifeSqBytes) },
      },
    },
    names: {
      '550_4180': { path: 'names/550_4180.json', bytes: nameBytes.length, sha256: sha(nameBytes) },
    },
  }
  const manifestBytes = Buffer.from(JSON.stringify(manifestObj))
  const pin = sha(manifestBytes)
  const relPrefix = `bay/450-city-paint/sf/releases/${pin}`

  const entries = [
    [`${relPrefix}/manifest.json`, manifestBytes, true],
    [`${relPrefix}/tiles/0/0_0.bay`, tileBytes, true],
    [`${relPrefix}/far/landing/0_0.far`, landingBytes, true],
    [`${relPrefix}/far/0/0_0.far`, far0Bytes, true],
    [`${relPrefix}/far/1/0_0.far`, far1Bytes, true],
    [`${relPrefix}/cars/index.json`, carIndexBytes, true],
    [`${relPrefix}/cars/test_car.json`, carBytes, true],
    [`${relPrefix}/cars/mesh.vlod`, carBinBytes, true],
    [`${relPrefix}/life/index.json`, lifeIndexBytes, true],
    [`${relPrefix}/life/transit.json`, lifeTransitBytes, true],
    [`${relPrefix}/life/550_4180.json`, lifeSqBytes, true],
    [`${relPrefix}/names/550_4180.json`, nameBytes, true],
    ['bay/sf-450-city/packs/graph/550_4180.json', Buffer.from('{}'), false],
    ['kept-cars/shelf/1cb43f52cfc96e74e974e0a7.json', Buffer.from('{"id":"kept"}'), false],
  ]

  const stage = join(work, `stage-${pin.slice(0, 8)}`)
  const index = []
  for (const [relPath, body, isQ11] of entries) {
    const out = join(stage, 'files', `${relPath}.br`)
    mkdirSync(dirname(out), { recursive: true })
    writeFileSync(out, q11(body))
    index.push({ path: relPath, bytes: body.length, sha256: sha(body), q11: isQ11 })
  }
  index.sort((a, b) => (a.path < b.path ? -1 : 1))
  const listing = JSON.stringify({ pin, files: index })
  const digest = sha(listing)
  const tag = `sf-data-${digest.slice(0, 16)}`
  writeFileSync(join(stage, 'index.json'), listing)
  const archive = join(work, `${tag}.tar`)
  execFileSync('tar', ['--format', 'ustar', '-cf', archive, '-C', stage, 'index.json', 'files'])
  return {
    pin,
    record: { pin, digest, tag },
    archive,
    expectedPacks: {
      landing: brCacheName(makePack([['far/landing/0_0.far', landingBytes]])),
      bay0: brCacheName(makePack([['tiles/0/0_0.bay', tileBytes]])),
      far1: brCacheName(makePack([['far/1/0_0.far', far1Bytes]])),
      horizon0: brCacheName(makePack([['far/0/0_0.far', far0Bytes]])),
      cars: brCacheName(makePack([['cars/index.json', carIndexBytes], ['cars/test_car.json', carBytes]])),
      lifeMeta: brCacheName(makePack([['life/index.json', lifeIndexBytes], ['life/transit.json', lifeTransitBytes]])),
      lifeSq: brCacheName(makePack([['life/550_4180.json', lifeSqBytes]])),
      namesSq: brCacheName(makePack([['names/550_4180.json', nameBytes]])),
    },
    tileBrName: brCacheName(tileBytes),
  }
}

test('parseFetchArgs accepts default, --force, ARCHIVE, and --prune-br, and rejects invalid combinations', () => {
  assert.deepEqual(parseFetchArgs([]), { force: false, prune: false, source: null })
  assert.deepEqual(parseFetchArgs(['--force']), { force: true, prune: false, source: null })
  assert.deepEqual(parseFetchArgs(['--prune-br']), { force: false, prune: true, source: null })
  assert.deepEqual(parseFetchArgs(['--force', '--prune-br']), { force: true, prune: true, source: null })
  assert.deepEqual(parseFetchArgs(['/tmp/data.tar', '--prune-br']), { force: false, prune: true, source: '/tmp/data.tar' })
  assert.throws(() => parseFetchArgs(['--bogus']), /unknown option/)
  assert.throws(() => parseFetchArgs(['--force', '/tmp/data.tar']), /cannot be combined/)
  assert.throws(() => parseFetchArgs(['a.tar', 'b.tar']), /at most one/)
})

test('linkReleaseBrotli writes to br-release, replaces regular files with relative symlinks, and GNU tar keeps archive small', () => {
  withTempDir((dir) => {
    const sfDir = join(dir, 'sf')
    const cacheDir = join(sfDir, 'br')
    const releaseDir = join(sfDir, 'br-release')
    mkdirSync(cacheDir, { recursive: true })
    mkdirSync(releaseDir, { recursive: true })

    // A 256 KiB incompressible release blob stored outside sf/br, plus a 4 KiB generated pack inside sf/br.
    const releaseBlob = Buffer.alloc(256 * 1024)
    for (let i = 0; i < releaseBlob.length; i++) releaseBlob[i] = (i * 131 + 17) & 0xff
    const relName = 'aaaa.br'
    // Pre-seed a regular file with the same name to verify it is replaced by a symlink.
    writeFileSync(join(cacheDir, relName), Buffer.from('stale-regular-copy'))
    linkReleaseBrotli(cacheDir, releaseDir, relName, releaseBlob)

    const linkPath = join(cacheDir, relName)
    assert.equal(lstatSync(linkPath).isSymbolicLink(), true)
    assert.equal(readlinkSync(linkPath), join('..', 'br-release', relName))
    assert.equal(existsSync(linkPath), true)
    assert.equal(statSync(linkPath).size, releaseBlob.length)
    assert.equal(readFileSync(linkPath).equals(releaseBlob), true)

    // copyFileSync (as sf/build.mjs cloneFile uses) dereferences the symlink and writes the real bytes.
    const copied = join(dir, 'copied.br')
    copyFileSync(linkPath, copied)
    assert.equal(lstatSync(copied).isFile(), true)
    assert.equal(readFileSync(copied).equals(releaseBlob), true)

    const packBlob = Buffer.alloc(4096, 0x42)
    writeFileSync(join(cacheDir, 'pack.br'), packBlob)

    // Mirror actions/cache@v6 GNU tar invocation (`tar --posix -cf ... -C ... --files-from ...`):
    // archive must NOT dereference the 256 KiB symlink target, and must extract cleanly into a fresh runner without br-release.
    const manifestTxt = join(dir, 'manifest.txt')
    writeFileSync(manifestTxt, 'sf/br\n')
    const tarFile = join(dir, 'cache.tar')
    execFileSync('tar', ['--posix', '-cf', tarFile, '-C', dir, '--files-from', manifestTxt])
    assert.ok(statSync(tarFile).size < 32 * 1024, `expected tar without dereferencing 256 KiB target, got ${statSync(tarFile).size} bytes`)

    const restoredRoot = join(dir, 'fresh-runner')
    mkdirSync(restoredRoot, { recursive: true })
    execFileSync('tar', ['-xf', tarFile, '-C', restoredRoot])
    assert.equal(lstatSync(join(restoredRoot, 'sf/br', relName)).isSymbolicLink(), true)
    assert.equal(readFileSync(join(restoredRoot, 'sf/br', 'pack.br')).equals(packBlob), true)
  })
})

test('pruneBrotliCache removes dead packs, stale links and old bay files over budget, and skips hashing on exact match', () => {
  withTempDir((dir) => {
    const cacheDir = join(dir, 'br')
    const relDir = join(dir, 'br-release')
    mkdirSync(cacheDir, { recursive: true })
    mkdirSync(relDir, { recursive: true })

    const keptPack = '1111.br'
    const deadPack = '2222.br'
    const staleLink = '3333.br'
    const currentLink = '4444.br'
    const oldBay = '5555.br'
    const newBay = '6666.br'
    const strayPart = '7777.br.123.part'

    writeFileSync(join(cacheDir, BR_MANIFEST), JSON.stringify({
      version: 1,
      pin: 'pin-old',
      packKey: 'key-old',
      packs: [keptPack, deadPack],
    }))
    writeFileSync(join(cacheDir, keptPack), Buffer.alloc(1000, 1))
    writeFileSync(join(cacheDir, deadPack), Buffer.alloc(1000, 2))
    symlinkSync('../br-release/3333.br', join(cacheDir, staleLink))
    linkReleaseBrotli(cacheDir, relDir, currentLink, Buffer.from('rel'))
    writeFileSync(join(cacheDir, oldBay), Buffer.alloc(600, 5))
    writeFileSync(join(cacheDir, newBay), Buffer.alloc(600, 6))
    writeFileSync(join(cacheDir, strayPart), Buffer.from('partial'))
    utimesSync(join(cacheDir, oldBay), new Date(1_700_000_000_000), new Date(1_700_000_000_000))
    utimesSync(join(cacheDir, newBay), new Date(1_800_000_000_000), new Date(1_800_000_000_000))

    let computeCalls = 0
    const res1 = pruneBrotliCache({
      cacheDir,
      releaseBrNames: new Set([currentLink]),
      pin: 'pin-new',
      packKey: 'key-new',
      computePackNames: () => { computeCalls++; return new Set([keptPack, '8888.br']) },
      bayBudgetBytes: 1000,
    })

    assert.equal(computeCalls, 1)
    assert.equal(res1.hashedPacks, true)
    assert.equal(res1.keptPacks, 1)
    assert.equal(res1.prunedPacks, 1)
    assert.equal(res1.prunedLinks, 1)
    assert.equal(res1.keptOther, 1)
    assert.equal(res1.keptOtherBytes, 600)
    assert.equal(res1.prunedOther, 2) // oldBay + strayPart
    assert.equal(existsSync(join(cacheDir, keptPack)), true)
    assert.equal(existsSync(join(cacheDir, deadPack)), false)
    assert.equal(lstatSync(join(cacheDir, staleLink), { throwIfNoEntry: false }), undefined)
    assert.equal(lstatSync(join(cacheDir, currentLink)).isSymbolicLink(), true)
    assert.equal(existsSync(join(cacheDir, newBay)), true)
    assert.equal(existsSync(join(cacheDir, oldBay)), false)
    assert.equal(existsSync(join(cacheDir, strayPart)), false)

    // Second run with the same pin + packKey must NOT invoke computePackNames, while still enforcing bay cap.
    const extraBay = '9999.br'
    writeFileSync(join(cacheDir, extraBay), Buffer.alloc(600, 9))
    utimesSync(join(cacheDir, extraBay), new Date(1_900_000_000_000), new Date(1_900_000_000_000))

    const res2 = pruneBrotliCache({
      cacheDir,
      releaseBrNames: new Set([currentLink]),
      pin: 'pin-new',
      packKey: 'key-new',
      computePackNames: () => { computeCalls++; return new Set() },
      bayBudgetBytes: 1000,
    })
    assert.equal(computeCalls, 1)
    assert.equal(res2.hashedPacks, false)
    assert.equal(existsSync(join(cacheDir, extraBay)), true)
    assert.equal(existsSync(join(cacheDir, newBay)), false)
  })
})

test('restoreBundle end-to-end links release q11 files, computes exact pack hashes, and prunes across a pin bump', () => {
  withTempDir((dir) => {
    const village = join(dir, 'village')
    const bundleA = makeSyntheticBundle(dir, {
      tileBody: 'tile-shared-between-pins',
      carBody: JSON.stringify({ id: 'test_car', version: 1 }),
      nameBody: JSON.stringify({ streets: ['Market St'] }),
    })
    const bundleB = makeSyntheticBundle(dir, {
      tileBody: 'tile-shared-between-pins',
      carBody: JSON.stringify({ id: 'test_car', version: 2 }),
      nameBody: JSON.stringify({ streets: ['Market St'] }),
    })

    // First CI fetch for pin A.
    const workA = mkdtempSync(join(dir, 'workA-'))
    const copyA = join(workA, 'data.tar')
    copyFileSync(bundleA.archive, copyA)
    const resA = restoreBundle({ archive: copyA, work: workA, village, pin: bundleA.pin, record: bundleA.record, prune: true })
    assert.equal(resA.count, 14)
    assert.equal(resA.releaseBrCount, 12)
    assert.equal(isRestored({ village, pin: bundleA.pin, record: bundleA.record }), true)

    const relDirA = join(village, 'bay/450-city-paint/sf/releases', bundleA.pin)
    const computedA = expectedPackBrNames(relDirA)
    assert.deepEqual([...computedA].sort(), Object.values(bundleA.expectedPacks).sort())

    // Simulate sf/build.mjs having written every pack for pin A + one bay/ file into sf/br.
    const brDir = join(village, 'sf/br')
    for (const packName of computedA) writeFileSync(join(brDir, packName), Buffer.from(`pack-${packName}`))
    const bayFile = 'bbbbbbbb.br'
    writeFileSync(join(brDir, bayFile), Buffer.from('bay-landmarks'))

    // Pin B changes only cars.pack; all 7 other packs stay identical and must be kept while pin A's cars.pack is pruned.
    const workB = mkdtempSync(join(dir, 'workB-'))
    const copyB = join(workB, 'data.tar')
    copyFileSync(bundleB.archive, copyB)
    const resB = restoreBundle({ archive: copyB, work: workB, village, pin: bundleB.pin, record: bundleB.record, prune: true })

    assert.equal(resB.pruned.keptPacks, 7)
    assert.equal(resB.pruned.prunedPacks, 1)
    assert.equal(resB.pruned.keptOther, 1)
    assert.equal(existsSync(join(brDir, bundleA.expectedPacks.cars)), false)
    assert.equal(existsSync(join(brDir, bundleA.expectedPacks.bay0)), true)
    assert.equal(existsSync(join(brDir, bayFile)), true)
    assert.equal(lstatSync(join(brDir, bundleB.tileBrName)).isSymbolicLink(), true)
    assert.equal(JSON.parse(readFileSync(join(brDir, BR_MANIFEST), 'utf8')).packKey, packConfigKey(bundleB.pin))

    // Non-pruning local restore cleans only dangling symlinks and leaves regular local .br files intact.
    const localExtra = 'cccccccc.br'
    writeFileSync(join(brDir, localExtra), Buffer.from('local-branch-cache'))
    symlinkSync('../br-release/missing.br', join(brDir, 'dangling.br'))
    const removed = cleanDanglingSymlinks(brDir)
    assert.equal(removed, 1)
    assert.equal(existsSync(join(brDir, localExtra)), true)
    assert.equal(lstatSync(join(brDir, 'dangling.br'), { throwIfNoEntry: false }), undefined)
  })
})
