// Regression checks for missing-release ergonomics across SF tooling (#1214):
// - ship-cars.mjs automatically fetches the pinned release when services/deploy/data.json matches it,
//   and otherwise gives an actionable error pointing at `node services/deploy/data.mjs fetch`.
// - sf/build.mjs and sf/intro/route.mjs also point to `node services/deploy/data.mjs fetch` when the
//   pinned release is not yet staged under ~/.village.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { deflateSync } from 'node:zlib'
import {
  addFactoryCar, addSculptedCar, factoryAssets, isPureSculptedOnly, localSculptedAssets, prepareSculptedAssets,
  resolveSculptedPackage, sculptedAssets,
} from '../sf/factory-car.mjs'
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
    assert.equal(record.sculpted.lods, undefined)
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
    assert.equal(busCutover.motor, undefined, 'top-level motors take vehicles off their routes')
    assert.deepEqual(busCutover.size, [90, 30, 24])
    assert.deepEqual(busCutover.body, { runs: 'route' })
    assert.deepEqual(busCutover.drive.size, core.size)
    assert.equal(busCutover.drive.motor.mass.mass, 12000)
    assert.equal(isPureSculptedOnly(busCutover), true)

    // Regression: replacing a legacy car that had husk.wheel with a pure VLOD1 car whose motor.wheels is empty
    // must drop the retired husk so factoryAssets() does not throw "Invalid wheel".
    const oldWheelHusk = { ...oldHusk, wheel: { url: `${'c'.repeat(64)}.bin`, sha256: 'c'.repeat(64) } }
    writeFileSync(join(lib, 'suv.json'), JSON.stringify({ name: 'Richter K3', kind: 'car', size: [47, 17, 21], body: { runs: 'old' }, motor: { front: 0, feet: [], wheels: { wheelId: 'richter_k3_old' }, mass: { mass: 2250 } }, husk: oldWheelHusk }))
    const idxSuv = JSON.parse(readFileSync(join(lib, 'index.json'), 'utf8'))
    idxSuv.cars.push({ id: 'suv', path: 'suv.json', name: 'Richter K3', kind: 'car', size: [47, 17, 21], front: 0, variants: [], bytes: 1, sha256: '0'.repeat(64) })
    writeFileSync(join(lib, 'index.json'), JSON.stringify(idxSuv, null, 1))
    const suvPkg = join(work, 'pkg', 'suv')
    mkdirSync(suvPkg, { recursive: true })
    writeFileSync(join(suvPkg, 'base.vlod'), vlod)
    writeFileSync(join(suvPkg, 'hi.glb'), hi)
    writeFileSync(join(suvPkg, 'suv.json'), JSON.stringify({ ...core, name: 'Richter K3', motor: { front: 0, feet: [], wheels: {}, mass: { mass: 2250 } } }))
    addSculptedCar(lib, join(work, 'pkg'), 'suv', { dropHusk: true })
    const suvCutover = JSON.parse(readFileSync(join(lib, 'suv.json'), 'utf8'))
    assert.equal(suvCutover.husk, undefined, 'dropHusk strips retired legacy husk.wheel on regular cars')
    assert.deepEqual(factoryAssets(lib, 'suv', suvCutover), [], 'pure sculpted car has zero legacy HSK1 factoryAssets')

    // Reject manifest tamper.
    writeFileSync(join(pkgDir, 'vlod-manifest.json'), JSON.stringify({ base: { sha256: '0'.repeat(64) } }))
    assert.throws(() => addSculptedCar(lib, join(work, 'pkg'), 'marconi_3'), /differs from manifest/)

    // Retiring the car removes its content-addressed .vlod and .glb sidecars.
    const dropped = retire(lib, ['marconi_3', 'bus', 'suv'])
    assert.deepEqual(dropped.sort(), ['bus', 'marconi_3', 'suv'])
    assert.deepEqual(readdirSync(lib), ['index.json'])
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
})

test('traffic and coarse GLBs ship together in level order and survive restocking', (t) => {
  const work = mkdtempSync(join(tmpdir(), 'vw-ship-lods-'))
  t.after(() => rmSync(work, { recursive: true, force: true }))
  const lib = join(work, 'cars')
  mkdirSync(lib)
  writeFileSync(join(lib, 'index.json'), JSON.stringify({ version: 1, cars: [] }))
  writeFileSync(join(work, 'pious.json'), JSON.stringify({
    size: [45, 15, 18], body: { palette: [0], runs: 'AQ==' }, motor: { front: 0, feet: [] },
    eye: [24, 11, 7], seats: [[24, 5, 7]],
  }))
  writeFileSync(join(work, 'pious_base.vlod'), makeSyntheticVlod())
  writeFileSync(join(work, 'pious_hi.glb'), makeSyntheticGlb())
  const names = ['pious_traffic.glb', 'pious_L2.glb', 'pious_L3.glb', 'pious_L4.glb']
  const glbs = names.map(name => makeSyntheticGlb({ nodes: [{ name }] }))
  const lods = glbs.map(b => ({ url: `${sha256(b)}.glb`, sha256: sha256(b), bytes: b.length }))
  const add = () => addSculptedCar(lib, work, 'pious')
  const traffic = join(work, names[0])
  for (let i = 3; i > 0; i--) writeFileSync(join(work, names[i]), glbs[i])
  assert.throws(add, /pious_traffic\.glb/)
  writeFileSync(traffic, Buffer.alloc(20))
  assert.throws(add, /pious_traffic\.glb: bad GLB magic/)
  truncateSync(traffic, 25 * 1048576 + 1)
  assert.throws(add, /pious_traffic\.glb.*25 MiB/)
  writeFileSync(traffic, glbs[0])
  const manifest = join(work, 'pious-manifest.json')
  writeFileSync(manifest, JSON.stringify({ lods: lods.slice(1) }))
  assert.throws(add, /all four L1-L4 GLBs/)
  writeFileSync(manifest, JSON.stringify({ lods: lods.toReversed() }))
  assert.throws(add, /pious_traffic\.glb.*differs from manifest/)
  writeFileSync(manifest, JSON.stringify({ lods: lods.with(3, { ...lods[3], bytes: 1 }) }))
  assert.throws(add, /pious_L4\.glb byte count mismatch/)
  assert.deepEqual(readdirSync(lib), ['index.json'])
  writeFileSync(manifest, JSON.stringify({ lods }))
  const { record } = add()
  assert.deepEqual(record.sculpted.lods, lods)
  const pinned = sculptedAssets(lib, 'pious', record)
  assert.deepEqual(pinned.lods.map(part => part.name), names)
  const local = localSculptedAssets('pious', resolveSculptedPackage(work, 'pious'))
  for (const pkg of [local, pinned]) {
    const { files, sculpted } = prepareSculptedAssets(pkg, { realm: true })
    assert.deepEqual(sculpted.lods, lods.map(({ sha256, bytes }, i) => ({
      url: `sculpted/${names[i]}?v=${sha256.slice(0, 12)}`, sha256, bytes,
    })))
    assert.deepEqual(names.map(name => files.get(name)), glbs)
  }
  const wrongHash = lods.with(3, { ...lods[3], url: lods[0].url })
  for (const bad of [null, [], lods.slice(1), [...lods, lods[0]], wrongHash]) {
    const car = { sculpted: { ...record.sculpted, lods: bad } }
    assert.throws(() => sculptedAssets(lib, 'pious', car), /sculpted/)
    const py = spawnSync('python3', ['-c', 'import json, release, sys; release.hero_sidecars(json.load(sys.stdin))'],
      { cwd: join(repo, 'engine/sf'), input: JSON.stringify(car), encoding: 'utf8' })
    assert.match(py.stderr, /ValueError: invalid sculpted/)
  }
  retire(lib, [])
  const base = '{}\n'
  const old = join(work, 'releases', sha256(base))
  mkdirSync(old, { recursive: true })
  writeFileSync(join(old, 'manifest.json'), base)
  const restock = () => spawnSync('python3', ['engine/sf/release.py', '--restock', '--cars', lib, '--base', sha256(base), '-', work],
    { cwd: repo, encoding: 'utf8' })
  const staged = restock()
  assert.equal(staged.status, 0, staged.stderr)
  const dir = join(work, 'releases', staged.stdout.split(' ')[0])
  const { cars } = JSON.parse(readFileSync(join(dir, 'manifest.json')))
  for (const [i, { url, sha256, bytes }] of lods.entries()) {
    assert.deepEqual(cars.objects[url], { path: 'cars/' + url, sha256, bytes })
    assert.deepEqual(readFileSync(join(dir, 'cars', url)), glbs[i])
  }
  writeFileSync(pinned.lods[1].file, glbs[0])
  assert.throws(() => prepareSculptedAssets(pinned, { realm: true }), /pious_L2\.glb.*SHA-256.*mismatch/)
  assert.match(restock().stderr, /differs from its name/)
  retire(lib, ['pious'])
  assert.deepEqual(readdirSync(lib), ['index.json'])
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
