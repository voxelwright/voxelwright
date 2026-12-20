// Regression checks for missing-release ergonomics across SF tooling (#1214):
// - ship-cars.mjs automatically fetches the pinned release when services/deploy/data.json matches it,
//   and otherwise gives an actionable error pointing at `node services/deploy/data.mjs fetch`.
// - sf/build.mjs and sf/intro/route.mjs also point to `node services/deploy/data.mjs fetch` when the
//   pinned release is not yet staged under ~/.village.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { deflateSync } from 'node:zlib'
import { addFactoryCar, addSculptedCar, isPureSculptedOnly, resolveSculptedPackage, sculptedAssets } from '../sf/factory-car.mjs'
import { ensureStagedRelease, retire, sidecarsOf } from '../sf/ship-cars.mjs'
import { inspectSculptedGlbFile, inspectVlodFile } from '../sf/vlod-read.mjs'
import { planPlace } from '../page/offline.ts'

const here = dirname(fileURLToPath(import.meta.url))
const repo = dirname(dirname(here))
const sha256 = (b) => createHash('sha256').update(b).digest('hex')

/** Builds a minimal valid VLOD1 container (L1-L4) with real deflated geometry bytes for headless shipping tests. */
function makeSyntheticVlod({ name = 'Test Sculpted', levels = [1, 2, 3, 4], forgedTriangles = null } = {}) {
  const geoRawBytes = 64 * 44 + 32 * 12
  const payload = deflateSync(Buffer.alloc(geoRawBytes))
  const headerObj = {
    name,
    format: 'VLOD1',
    rig: [{ name: 'Body', parent: -1 }],
    materialCount: 1,
    materialBytes: 96,
    images: [],
    pngBytes: 0,
    geoRawBytes,
    geoDeflateOffset: 0,
    geoDeflateBytes: payload.byteLength,
    tiers: levels.map((level) => {
      const vertices = 10 * (5 - level)
      const triangles = forgedTriangles ?? 5 * (5 - level)
      return {
        level,
        vertices,
        triangles,
        shadowCount: triangles * 3,
        batches: [{ glass: false, cabin: false, tex: [], first: 0, count: triangles * 3 }],
        geoOffset: 0,
        geoBytes: vertices * 44,
        idxOffset: 64 * 44,
        idxBytes: Math.min(32 * 12, triangles * 12),
      }
    }),
  }
  const jsonRaw = Buffer.from(JSON.stringify(headerObj), 'utf8')
  const jsonPad = Math.ceil(jsonRaw.length / 4) * 4
  const jsonBuf = Buffer.alloc(jsonPad, 0x20)
  jsonRaw.copy(jsonBuf)
  const head = Buffer.alloc(20)
  head.write('VLOD', 0, 4, 'ascii')
  head.writeUInt32LE(1, 4)
  head.writeUInt32LE(20 + jsonPad + payload.byteLength, 8)
  head.writeUInt32LE(jsonPad, 12)
  head.writeUInt32LE(payload.byteLength, 16)
  return Buffer.concat([head, jsonBuf, payload])
}

/** Builds a minimal valid glTF 2.0 binary GLB for headless shipping tests. */
function makeSyntheticGlb({ nodes = [{ name: 'Body', extras: { partId: 0 } }, { name: 'FL_Rotor', extras: { detachableWithWheel: false } }] } = {}) {
  const doc = { asset: { version: '2.0' }, meshes: [{ name: 'm', primitives: [{}] }], nodes }
  const jsonRaw = Buffer.from(JSON.stringify(doc), 'utf8')
  const jsonPad = Math.ceil(jsonRaw.length / 4) * 4
  const jsonChunk = Buffer.alloc(8 + jsonPad, 0x20)
  jsonChunk.writeUInt32LE(jsonPad, 0)
  jsonChunk.writeUInt32LE(0x4e4f534a, 4)
  jsonRaw.copy(jsonChunk, 8)
  const binData = Buffer.alloc(16, 1)
  const binChunk = Buffer.alloc(8 + binData.length)
  binChunk.writeUInt32LE(binData.length, 0)
  binChunk.writeUInt32LE(0x004e4942, 4)
  binData.copy(binChunk, 8)
  const total = 12 + jsonChunk.length + binChunk.length
  const head = Buffer.alloc(12)
  head.writeUInt32LE(0x46546c67, 0)
  head.writeUInt32LE(2, 4)
  head.writeUInt32LE(total, 8)
  return Buffer.concat([head, jsonChunk, binChunk])
}

test('ensureStagedRelease returns existing cars folder without fetching', () => {
  const pin = 'a'.repeat(64)
  let fetched = 0
  const from = ensureStagedRelease(pin, {
    paintDir: '/paint',
    repoDir: '/repo',
    exists: (p) => p === `/paint/releases/${pin}/cars`,
    fetchFn: () => { fetched++ },
  })
  assert.equal(from, `/paint/releases/${pin}/cars`)
  assert.equal(fetched, 0)
})

test('ensureStagedRelease auto-fetches when missing and services/deploy/data.json matches pin', () => {
  const pin = 'b'.repeat(64)
  let staged = false
  let fetched = 0
  const from = ensureStagedRelease(pin, {
    paintDir: '/paint',
    repoDir: '/repo',
    exists: (p) => p === '/repo/services/deploy/data.json' || (staged && p === `/paint/releases/${pin}/cars`),
    readFile: () => JSON.stringify({ pin }),
    fetchFn: () => { fetched++; staged = true },
  })
  assert.equal(fetched, 1)
  assert.equal(from, `/paint/releases/${pin}/cars`)
})

test('ensureStagedRelease refuses auto-fetch when disabled or pin differs, and tells caller to run services/deploy/data.mjs fetch', () => {
  const pin = 'c'.repeat(64)
  let fetched = 0
  assert.throws(
    () => ensureStagedRelease(pin, {
      paintDir: '/paint',
      repoDir: '/repo',
      autoFetch: false,
      exists: (p) => p === '/repo/services/deploy/data.json',
      readFile: () => JSON.stringify({ pin }),
      fetchFn: () => { fetched++ },
    }),
    /node services\/deploy\/data\.mjs fetch.*engine\/sf\/release\.md/,
  )
  assert.equal(fetched, 0)

  assert.throws(
    () => ensureStagedRelease(pin, {
      paintDir: '/paint',
      repoDir: '/repo',
      exists: (p) => p === '/repo/services/deploy/data.json',
      readFile: () => JSON.stringify({ pin: 'd'.repeat(64) }),
      fetchFn: () => { fetched++ },
    }),
    /node services\/deploy\/data\.mjs fetch.*engine\/sf\/release\.md/,
  )
  assert.equal(fetched, 0)
})

test('sf/build.mjs and sf/intro/route.mjs tell callers to run node services/deploy/data.mjs fetch when the pinned release is missing', () => {
  const fakeHome = mkdtempSync(join(tmpdir(), 'vw-missing-release-'))
  const outDir = join(fakeHome, 'dist-out')
  try {
    const env = { ...process.env, HOME: fakeHome }
    const build = spawnSync(process.execPath, [join(repo, 'engine/sf/build.mjs'), '--fast', '--out', outDir], { cwd: repo, env, encoding: 'utf8' })
    assert.notEqual(build.status, 0)
    assert.match(build.stderr, /node services\/deploy\/data\.mjs fetch/)

    const route = spawnSync(process.execPath, [join(repo, 'engine/sf/intro/route.mjs'), '--check'], { cwd: repo, env, encoding: 'utf8' })
    assert.notEqual(route.status, 0)
    assert.match(route.stderr, /node services\/deploy\/data\.mjs fetch/)
  } finally {
    rmSync(fakeHome, { recursive: true, force: true })
  }
})

test('vlod-read validates VLOD1 and GLB2 sculpted car binaries and rejects malformed inputs', () => {
  const vlod = makeSyntheticVlod({ name: 'Valor Duelist' })
  const info = inspectVlodFile('valor_duelist_base.vlod', vlod, { release: true })
  assert.equal(info.format, 'vlod1')
  assert.equal(info.tiers.length, 4)
  assert.deepEqual(info.tiers.map((t) => t.level), [1, 2, 3, 4])

  assert.throws(() => inspectVlodFile('bad.vlod', Buffer.from('NOPE00000000000000000000')), /expected magic VLOD/)
  assert.throws(() => inspectVlodFile('missing-l4.vlod', makeSyntheticVlod({ levels: [1, 2, 3] })), /tiers L1-L4/)
  assert.throws(() => inspectVlodFile('truncated.vlod', vlod.subarray(0, vlod.length - 4)), /inconsistent VLOD1/)
  assert.throws(() => inspectVlodFile('forged.vlod', makeSyntheticVlod({ forgedTriangles: 1_000_000 })), /malformed VLOD1 tier/)

  const glb = makeSyntheticGlb()
  const glbInfo = inspectSculptedGlbFile('valor_duelist_hi.glb', glb, { release: true })
  assert.equal(glbInfo.format, 'glb2')
  assert.equal(glbInfo.hasRotorBones, true)
  assert.equal(glbInfo.hasPartIds, true)
  assert.throws(() => inspectSculptedGlbFile('bad.glb', Buffer.from('NOTAGLB0000000000000')), /bad GLB magic/)
})

test('addSculptedCar / addFactoryCar / sculptedAssets / retire / release.py handle 5-tier sculpted packages end-to-end', () => {
  const work = mkdtempSync(join(tmpdir(), 'vw-ship-sculpted-'))
  try {
    const lib = join(work, 'lib')
    const pkgDir = join(work, 'pkg', 'marconi_3')
    mkdirSync(lib, { recursive: true })
    mkdirSync(pkgDir, { recursive: true })
    writeFileSync(join(lib, 'index.json'), JSON.stringify({ version: 1, cars: [] }))

    const vlod = makeSyntheticVlod({ name: 'Marconi 3' })
    const hi = makeSyntheticGlb()
    const under = makeSyntheticGlb({ nodes: [{ name: 'Radiator', extras: { revealZone: 'front', deformWithCrashGrid: true } }] })
    writeFileSync(join(pkgDir, 'marconi_3_base.vlod'), vlod)
    writeFileSync(join(pkgDir, 'marconi_3_hi.glb'), hi)
    writeFileSync(join(pkgDir, 'marconi_3_understructure.glb'), under)
    writeFileSync(join(pkgDir, 'vlod-manifest.json'), JSON.stringify({
      fit: 0.94,
      base: { sha256: sha256(vlod) },
      hi: { sha256: sha256(hi) },
      understructure: { sha256: sha256(under) },
    }))
    const core = {
      name: 'Marconi 3',
      kind: 'car',
      controls: 'drive',
      size: [47, 15, 20],
      body: { palette: [0], runs: 'AQ==' },
      motor: { front: 0, feet: [] },
      eye: [24, 11, 7],
      seats: [[24, 5, 7]],
    }
    writeFileSync(join(pkgDir, 'marconi_3.json'), JSON.stringify(core))

    assert.ok(resolveSculptedPackage(join(work, 'pkg'), 'marconi_3'))
    // Auto-dispatch via addFactoryCar works when a garage/package dir holds a VLOD1 package.
    addFactoryCar(lib, join(work, 'pkg'), 'marconi_3')

    const record = JSON.parse(readFileSync(join(lib, 'marconi_3.json'), 'utf8'))
    assert.equal(record.coreFrom, 'sculpted')
    assert.equal(record.sculpted.format, 'vlod1')
    assert.equal(record.sculpted.fit, 0.94)
    assert.equal(record.sculpted.base.url, `${sha256(vlod)}.vlod`)
    assert.equal(record.sculpted.hi.url, `${sha256(hi)}.glb`)
    assert.equal(record.sculpted.understructure.url, `${sha256(under)}.glb`)
    assert.ok(existsSync(join(lib, record.sculpted.base.url)))
    assert.ok(existsSync(join(lib, record.sculpted.hi.url)))
    assert.ok(existsSync(join(lib, record.sculpted.understructure.url)))

    const resolved = sculptedAssets(lib, 'marconi_3', record)
    assert.equal(resolved.base.name, 'marconi_3_base.vlod')
    assert.equal(resolved.hi.name, 'marconi_3_hi.glb')
    assert.equal(resolved.understructure.name, 'marconi_3_understructure.glb')
    assert.deepEqual(sidecarsOf(record).sort(), [record.sculpted.base.url, record.sculpted.hi.url, record.sculpted.understructure.url].sort())

    // Verify release.py's hero_sidecars accepts sculpted .vlod/.glb/understructure sidecars and rejects bad ones.
    const pyCheck = spawnSync('python3', [
      '-c',
      `import json, sys; sys.path.insert(0, ${JSON.stringify(join(repo, 'engine/sf'))}); import release; ` +
      `car = json.load(open(${JSON.stringify(join(lib, 'marconi_3.json'))})); ` +
      `print(json.dumps(sorted(release.hero_sidecars(car))))`,
    ], { encoding: 'utf8' })
    assert.equal(pyCheck.status, 0, pyCheck.stderr)
    assert.deepEqual(JSON.parse(pyCheck.stdout), sidecarsOf(record).sort())

    // Generic base.vlod / hi.glb at a shared root must NOT match unrelated ids (only inside <dir>/<id>/).
    const genericRoot = join(work, 'generic-root')
    mkdirSync(genericRoot, { recursive: true })
    writeFileSync(join(genericRoot, 'base.vlod'), vlod)
    writeFileSync(join(genericRoot, 'hi.glb'), hi)
    assert.equal(resolveSculptedPackage(genericRoot, 'saloon'), null)

    // Preserving existing live husk vs dropHusk on regular cars and route vehicles (bus).
    const oldHusk = { desktop: { url: `${'a'.repeat(64)}.bin`, sha256: 'a'.repeat(64) }, phone: { url: `${'b'.repeat(64)}.bin`, sha256: 'b'.repeat(64) } }
    writeFileSync(join(lib, 'bus.json'), JSON.stringify({ name: 'City bus', kind: 'bus', size: [90, 30, 24], body: { runs: 'route' }, husk: oldHusk }))
    const idxNow = JSON.parse(readFileSync(join(lib, 'index.json'), 'utf8'))
    idxNow.cars.push({ id: 'bus', path: 'bus.json', name: 'City bus', kind: 'bus', size: [90, 30, 24], front: 0, variants: [], bytes: 1, sha256: '0'.repeat(64) })
    writeFileSync(join(lib, 'index.json'), JSON.stringify(idxNow, null, 1))
    const busPkg = join(work, 'pkg', 'bus')
    mkdirSync(busPkg, { recursive: true })
    writeFileSync(join(busPkg, 'base.vlod'), vlod)
    writeFileSync(join(busPkg, 'hi.glb'), hi)
    writeFileSync(join(busPkg, 'bus.json'), JSON.stringify({ ...core, name: 'City bus', kind: 'bus', motor: { front: 0, feet: [], mass: { mass: 12000 } } }))
    addSculptedCar(lib, join(work, 'pkg'), 'bus')
    const busCoHosted = JSON.parse(readFileSync(join(lib, 'bus.json'), 'utf8'))
    assert.deepEqual(busCoHosted.husk, oldHusk, 'default transition mode preserves existing live husk alongside sculpted')
    assert.equal(isPureSculptedOnly(busCoHosted), false)
    addSculptedCar(lib, join(work, 'pkg'), 'bus', { dropHusk: true })
    const busCutover = JSON.parse(readFileSync(join(lib, 'bus.json'), 'utf8'))
    assert.equal(busCutover.husk, undefined, 'dropHusk strips live.husk on route vehicles too')
    assert.equal(isPureSculptedOnly(busCutover), true)

    // Reject manifest tamper.
    writeFileSync(join(pkgDir, 'vlod-manifest.json'), JSON.stringify({ base: { sha256: '0'.repeat(64) } }))
    assert.throws(() => addSculptedCar(lib, join(work, 'pkg'), 'marconi_3'), /differs from manifest/)

    // Retiring the car removes its content-addressed .vlod and .glb sidecars.
    const dropped = retire(lib, ['marconi_3', 'bus'])
    assert.deepEqual(dropped.sort(), ['bus', 'marconi_3'])
    assert.deepEqual(readdirSync(lib), ['index.json'])
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
})

test('offline planPlace accepts sculpted/ assets alongside all other sf/build.mjs offline folders', () => {
  const release = 'a'.repeat(64)
  const manifest = {
    version: 1,
    frame: '10n4250',
    levels: [{ level: 0, tiles: {}, sea: [] }],
    names: {},
    offline: {
      manifestBytes: 128,
      wire: 64,
      objects: [
        { path: 'bay/map.bin', bytes: 10, sha256: '1'.repeat(64), wire: 10 },
        { path: 'characters/style-c.chr', bytes: 10, sha256: '2'.repeat(64), wire: 10 },
        { path: 'page/valet/valor_duelist.json', bytes: 10, sha256: '3'.repeat(64), wire: 10 },
        { path: 'races/sf-courses.json', bytes: 10, sha256: '4'.repeat(64), wire: 10 },
        { path: 'kept/valor_duelist.json', bytes: 10, sha256: '5'.repeat(64), wire: 10 },
        { path: 'husk/valor_duelist.bin', bytes: 10, sha256: '6'.repeat(64), wire: 10 },
        { path: 'sculpted/valor_duelist_base.vlod', bytes: 10, sha256: '7'.repeat(64), wire: 10 },
        { path: 'sculpted/valor_duelist_hi.glb', bytes: 10, sha256: '8'.repeat(64), wire: 10 },
        { path: 'wheels/valor_duelist_5331be.bin', bytes: 10, sha256: '9'.repeat(64), wire: 10 },
      ],
    },
  }
  const plan = planPlace(manifest, release, new URL(`https://voxels.world/releases/${release}/manifest.json`), 'desktop')
  assert.ok(plan.objects.some((o) => o.url.includes('/sculpted/valor_duelist_base.vlod')))
  assert.ok(plan.objects.some((o) => o.url.includes('/sculpted/valor_duelist_hi.glb')))
})
