// Headless unit & contract checks for the systemic Valet portrait pipeline (#1260):
//   - sf/valet-podium.mjs: CLI parsing, HMS1 + HSK1 target resolution, portrait completeness check, crop/tint math
//   - sf/valet-fleet.mjs: CLI parsing and HSK1/HMS1 fleet wiring
//   - sf/ship-cars.mjs: Valet portrait planning (`planShipValet`) across --add / --pin / --portraits / --skip-portraits
//   - sf/workbench.mjs: `parseLamps`, refusing retired HSK1 packs (#2239)
//   - page/oracle-glb.ts & page/husk-view.ts & page/main/frame-overlays.ts: ROLE_DEBUG + debug forwarding wired
//   - Repo completeness: every (model, colour) in carModels x carColors and every meshFleet role fixture is present
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { deflateSync } from 'node:zlib'
import {
  findMissingValetPortraits,
  parseValetPodiumArgs,
  PORTRAIT,
  portraitCrop,
  resolvePortraitTarget,
  valetTint,
} from '../sf/valet-podium.mjs'
import { parseValetFleetArgs } from '../sf/valet-fleet.mjs'
import { planShipValet } from '../sf/ship-cars.mjs'
import { portraitFaults, roleOf } from './valet-portraits.mjs'
import { buildSculptedStageCore, parseLamps } from '../sf/workbench.mjs'
import { covering } from './changed.mjs'
import { carColors, carModels } from '../page/summon.ts'
import { meshFleet } from '../page/valet-models.ts'
import { carPaintOverrideFor } from '../page/car-paint.ts'
import { BUS_MANIFEST, CABLE_CAR_MANIFEST, STREETCAR_MANIFEST, TROLLEY_MANIFEST, PAYMO_MANIFEST, CALIBER_HAWK_PATROL_MANIFEST } from '../page/sculpted-car-manifest.ts'
import { SCULPTED_MATERIAL_LAYOUT } from '../page/sculpted-car-decode.ts'
import { renderMaterials } from '../page/sculpted-car-runtime/upload.ts'
import { onlyPolice } from '../page/traffic-ai.ts'
import { unrunCells } from '../page/workbench.ts'

const here = fileURLToPath(new URL('.', import.meta.url))
const engineRoot = join(here, '..')
const tmp = mkdtempSync(join(tmpdir(), 'vw-valet-pipeline-'))

try {
  // 1. Every shipped Valet model x colour portrait and meshFleet role fixture exists in the repo.
  const repoMissing = findMissingValetPortraits({
    models: Object.keys(carModels),
    mesh: meshFleet,
    colors: Object.keys(carColors),
    outDir: join(engineRoot, 'page/valet'),
    rolesOutDir: join(engineRoot, 'test/fixtures/valet-roles'),
  })
  assert.deepEqual(repoMissing.missingFiles, [], `missing shipped Valet portrait/role files: ${repoMissing.missingFiles.join(', ')}`)

  // Paymo's fleet pack has fixed colours. An explicit respray reaches only the two body finishes.
  const { TOTAL_FLOATS, FLAGS_OFFSET } = SCULPTED_MATERIAL_LAYOUT
  const materials = ['Paymo • pearl white', 'Paymo • white returns', 'Paymo • porcelain pearl'].map(name => ({ name }))
  const mats = new Float32Array(materials.length * TOTAL_FLOATS)
  const painted = renderMaterials(PAYMO_MANIFEST, { materials, mats })
  assert.deepEqual(materials.map((_, i) => painted[i * TOTAL_FLOATS + FLAGS_OFFSET]), [1, 1, 0])
  assert.ok(mats.every(v => v === 0))
  const { body } = JSON.parse(readFileSync(join(engineRoot, 'page/valet/paymo.json')))
  assert.deepEqual(carPaintOverrideFor({ id: 'paymo', body }, -1).color, PAYMO_MANIFEST.paintFallbackRgb)
  for (const colour of Object.values(carColors)) {
    const coat = (colour << 8) | 12
    const expected = carPaintOverrideFor({ body: { palette: [coat], roles: ['paint'] } }, -1)
    assert.deepEqual(carPaintOverrideFor({ id: 'paymo', coat, body }, -1).color, expected.color)
  }
  assert.equal(renderMaterials(CALIBER_HAWK_PATROL_MANIFEST, { materials, mats }), mats)
  assert.ok(onlyPolice(CALIBER_HAWK_PATROL_MANIFEST))
  assert.ok(!meshFleet.includes('caliber_hawk_patrol') && !Object.hasOwn(carModels, 'caliber_hawk_patrol'))

  // A blank or repainted transit portrait must fail even with no paint in the role mask.
  for (const manifest of [BUS_MANIFEST, CABLE_CAR_MANIFEST, STREETCAR_MANIFEST, TROLLEY_MANIFEST]) {
    const { id } = manifest
    assert.ok(meshFleet.includes(id))
    assert.deepEqual(manifest.materials.paintPatterns, [])
    assert.equal(manifest.resprayMaterials, undefined)
    const img = { rgb: new Uint8Array(PORTRAIT[0] * PORTRAIT[1] * 3) }
    const masks = { paint: [], glass: [0], lamp: [1] }
    const { faults } = portraitFaults(img, 'Blue', masks, { id })
    assert.ok(faults.some(f => f.includes(id === 'bus' || id === 'trolley' ? 'red ribbon' : 'maroon panel')))
    if (id === 'trolley') assert.ok(faults.includes('missing or clipped trolley poles'))
    assert.ok(faults.some(f => f.includes('lamps dark')))
    img.rgb.fill(255)
    masks.paint.push(2)
    const bright = portraitFaults(img, 'White', masks, { id })
    assert.ok(bright.faults.includes('transit windows washed out'))
    assert.ok(bright.faults.includes('fixed livery has repaintable pixels'))
  }

  // 2. findMissingValetPortraits detects missing .webp and missing role fixture separately.
  const outDir = join(tmp, 'valet'), rolesDir = join(tmp, 'roles')
  mkdirSync(outDir, { recursive: true }); mkdirSync(rolesDir, { recursive: true })
  for (const c of Object.keys(carColors)) writeFileSync(join(outDir, `carA-${c}.webp`), 'ok')
  writeFileSync(join(rolesDir, 'carA.png'), 'ok')
  writeFileSync(join(outDir, 'carB-Red.webp'), 'ok')
  writeFileSync(join(rolesDir, 'carB.png'), 'ok')
  for (const c of Object.keys(carColors)) writeFileSync(join(outDir, `carC-${c}.webp`), 'ok')
  const miss = findMissingValetPortraits({
    models: ['carA', 'carB', 'carC', 'cellD'],
    mesh: ['carA', 'carB', 'carC'],
    outDir,
    rolesOutDir: rolesDir,
  })
  assert.deepEqual(miss.missingMeshIds.sort(), ['carB', 'carC'])
  assert.deepEqual(miss.missingCellIds, ['cellD'])

  // 3. resolvePortraitTarget photographs sculpted packages only: a record or loose pack with just a retired HMS1 mesh or
  //    HSK1 pack has nothing to draw it, so it is refused instead of handed to the workbench (#2239).
  const assets = join(tmp, 'assets')
  mkdirSync(assets, { recursive: true })
  writeFileSync(join(assets, 'hero1.json'), JSON.stringify({ heroMesh: { url: 'a.hms' } }))
  writeFileSync(join(assets, 'paymo.json'), JSON.stringify({ husk: { desktop: { url: `${'a'.repeat(64)}.bin`, sha256: 'a'.repeat(64) } } }))
  writeFileSync(join(assets, 'a'.repeat(64) + '.bin'), 'HSK1')
  writeFileSync(join(assets, 'scooter.bin'), 'HSK1')
  assert.throws(() => resolvePortraitTarget('hero1', { assets }), /has no sculpted package/)
  assert.throws(() => resolvePortraitTarget('paymo', { assets }), /has no sculpted package/)
  assert.throws(() => resolvePortraitTarget('scooter', { assets }), /no sculpted package for scooter/)
  assert.throws(() => resolvePortraitTarget('missing', { assets }), /no sculpted package for missing/)

  // 3b. Sculpted 5-tier VLOD1 portrait target resolution (--sculpted, --sculpted-dir, and release sculpted record) + buildSculptedStageCore.
  const sculptedDir = join(tmp, 'sculpted')
  mkdirSync(join(sculptedDir, 'valor_duelist'), { recursive: true })
  const vlodRawBytes = 10 * 44 + 5 * 12
  const vlodPayload = deflateSync(Buffer.alloc(vlodRawBytes))
  const vlodHeader = Buffer.from(JSON.stringify({
    name: 'Valor Duelist', format: 'VLOD1', rig: [], materialCount: 1, materialBytes: 96, images: [],
    pngBytes: 0, geoRawBytes: vlodRawBytes, geoDeflateOffset: 0, geoDeflateBytes: vlodPayload.byteLength,
    tiers: [1, 2, 3, 4].map((level) => ({ level, vertices: 10, triangles: 5, shadowCount: 15, batches: [{ glass: false, cabin: false, tex: [], first: 0, count: 15 }], geoOffset: 0, geoBytes: 10 * 44, idxOffset: 10 * 44, idxBytes: 5 * 12 })),
  }), 'utf8')
  const vlodPad = Math.ceil(vlodHeader.length / 4) * 4, vlodJson = Buffer.alloc(vlodPad, 0x20); vlodHeader.copy(vlodJson)
  const vlodHead = Buffer.alloc(20)
  vlodHead.write('VLOD', 0, 4, 'ascii'); vlodHead.writeUInt32LE(1, 4); vlodHead.writeUInt32LE(20 + vlodPad + vlodPayload.byteLength, 8); vlodHead.writeUInt32LE(vlodPad, 12); vlodHead.writeUInt32LE(vlodPayload.byteLength, 16)
  const vlodBytes = Buffer.concat([vlodHead, vlodJson, vlodPayload])
  const hiBytes = Buffer.from('glb-stub')
  writeFileSync(join(sculptedDir, 'valor_duelist', 'valor_duelist_base.vlod'), vlodBytes)
  writeFileSync(join(sculptedDir, 'valor_duelist', 'valor_duelist_hi.glb'), hiBytes)
  writeFileSync(join(sculptedDir, 'valor_duelist', 'valor_duelist.json'), JSON.stringify({ size: [48, 17, 21], motor: { front: 0, feet: [] } }))
  const scDirTarget = resolvePortraitTarget('valor_duelist', { assets, sculptedDirs: [sculptedDir] })
  assert.equal(scDirTarget.kind, 'sculpted')
  assert.equal(scDirTarget.basePath, join(sculptedDir, 'valor_duelist', 'valor_duelist_base.vlod'))
  assert.equal(scDirTarget.hiPath, join(sculptedDir, 'valor_duelist', 'valor_duelist_hi.glb'))
  assert.equal(scDirTarget.corePath, join(sculptedDir, 'valor_duelist', 'valor_duelist.json'))
  const scExplicitTarget = resolvePortraitTarget('valor_duelist', { assets, explicitSculpted: join(sculptedDir, 'valor_duelist') })
  assert.equal(scExplicitTarget.kind, 'sculpted')
  const scBaseSha = 'd'.repeat(64), scHiSha = 'e'.repeat(64)
  writeFileSync(join(assets, 'marconi_3.json'), JSON.stringify({
    sculpted: { format: 'vlod1', base: { url: `${scBaseSha}.vlod`, sha256: scBaseSha }, hi: { url: `${scHiSha}.glb`, sha256: scHiSha } },
  }))
  assert.throws(() => resolvePortraitTarget('marconi_3', { assets }), /Missing release sculpted base pack/)
  writeFileSync(join(assets, `${scBaseSha}.vlod`), vlodBytes)
  writeFileSync(join(assets, `${scHiSha}.glb`), hiBytes)
  const scReleaseTarget = resolvePortraitTarget('marconi_3', { assets })
  assert.equal(scReleaseTarget.kind, 'sculpted')
  assert.equal(scReleaseTarget.basePath, join(assets, `${scBaseSha}.vlod`))
  assert.equal(scReleaseTarget.hiPath, join(assets, `${scHiSha}.glb`))
  const scCore = buildSculptedStageCore(join(sculptedDir, 'valor_duelist', 'valor_duelist_base.vlod'), 'valor_duelist')
  assert.equal(scCore.name, 'Valor Duelist')
  assert.equal(scCore.motor.feet.length, 4)
  assert.equal(unrunCells(scCore.body, scCore.size[0] * scCore.size[1] * scCore.size[2], Int32Array).length, scCore.size[0] * scCore.size[1] * scCore.size[2])
  // The same debug roles before and after the studio exposure change.
  for (const rgb of [[222, 104, 114], [255, 141, 153]]) assert.equal(roleOf(...rgb), 'paint')
  assert.equal(roleOf(255, 234, 139), 'lamp')
  assert.equal(roleOf(66, 239, 251), 'glass')
  assert.equal(roleOf(250, 250, 250), null)

  // 5. CLI arg parsers & parseLamps / valetTint / portraitCrop.
  const pArgs = parseValetPodiumArgs(['--assets', assets, '--sculpted-dir', sculptedDir, '--missing', '--check', 'paymo'])
  assert.equal(pArgs.missing, true)
  assert.equal(pArgs.check, true)
  assert.deepEqual(pArgs.sculptedDirs, [sculptedDir])
  assert.deepEqual(pArgs.ids, ['paymo'])
  const fArgs = parseValetFleetArgs([assets, '--sculpted-dir', sculptedDir, '--portraits=all', '--strict'])
  assert.equal(fArgs.portraits, 'all')
  assert.equal(fArgs.strict, true)
  assert.deepEqual(fArgs.sculptedDirs, [sculptedDir])
  for (const flag of ['--husk-dir', '--husk', '--wheel']) assert.throws(() => parseValetPodiumArgs([flag, assets]), /unknown option/, `valet-podium refuses the retired ${flag}`)
  assert.throws(() => parseValetFleetArgs([assets, '--husk-dir', assets]), /unknown option/, 'valet-fleet refuses the retired --husk-dir')
  assert.deepEqual(parseLamps('1.2,0.5'), { head: 1.2, brake: 0.5 })
  assert.throws(() => parseLamps('5,0'), /0\.\.4/)
  assert.equal(valetTint('Red').length, 3)
  const role = { width: 300, height: 180, data: new Uint8Array(300 * 180 * 4) }
  for (let y = 60; y < 120; y++) for (let x = 90; x < 210; x++) {
    const i = (y * 300 + x) * 4; role.data[i] = 220; role.data[i + 1] = 40; role.data[i + 2] = 40; role.data[i + 3] = 255
  }
  const crop = portraitCrop(role)
  assert.ok(crop.w > 120 && crop.h > 60 && Math.abs(crop.w / crop.h - PORTRAIT[0] / PORTRAIT[1]) < 0.05)

  // 6. planShipValet covers --add, missing portraits on --pin, --portraits=all, --skip-portraits, --no-valet, and cell cars.
  assert.deepEqual(planShipValet({ add: ['paymo', 'voxelcar'], mesh: ['patrol', 'paymo', 'suv'], cell: ['voxelcar'], missingMeshIds: ['suv'], missingCellIds: [], pin: false }), {
    runFleet: true, portraitIds: ['paymo', 'suv'], cellIds: ['voxelcar'], verifyPortraits: false,
  })
  assert.deepEqual(planShipValet({ add: [], mesh: ['patrol', 'paymo'], cell: ['coupe'], missingMeshIds: ['paymo'], missingCellIds: ['coupe'], pin: true }), {
    runFleet: true, portraitIds: ['paymo'], cellIds: ['coupe'], verifyPortraits: true,
  })
  assert.deepEqual(planShipValet({ add: ['paymo'], mesh: ['patrol', 'paymo'], cell: ['coupe'], portraits: 'all', pin: true }), {
    runFleet: true, portraitIds: ['patrol', 'paymo'], cellIds: ['coupe'], verifyPortraits: true,
  })
  assert.deepEqual(planShipValet({ add: ['paymo'], mesh: ['patrol', 'paymo'], cell: ['coupe'], skipPortraits: true, pin: true }), {
    runFleet: true, portraitIds: [], cellIds: [], verifyPortraits: false,
  })
  assert.deepEqual(planShipValet({ add: ['paymo'], mesh: ['patrol', 'paymo'], cell: ['coupe'], skipValet: true, pin: true }), {
    runFleet: false, portraitIds: [], cellIds: [], verifyPortraits: false,
  })

  // 7. HSK1 ROLE_DEBUG, reload restoration, daemon --no-start probe, podium lock, --ids, and build/fleet invariants.
  const oracleSrc = readFileSync(join(engineRoot, 'page/oracle-glb.ts'), 'utf8')
  const huskViewSrc = readFileSync(join(engineRoot, 'page/husk-view.ts'), 'utf8')
  const overlaysSrc = readFileSync(join(engineRoot, '../games/voxels-world/places/sf/main/frame-overlays.ts'), 'utf8')
  const podiumSrc = readFileSync(join(engineRoot, 'sf/valet-podium.mjs'), 'utf8')
  const wbSrc = readFileSync(join(engineRoot, 'sf/workbench.mjs'), 'utf8')
  const shipSrc = readFileSync(join(engineRoot, 'sf/ship-cars.mjs'), 'utf8')
  const fleetSrc = readFileSync(join(engineRoot, 'sf/valet-fleet.mjs'), 'utf8')
  const portraitsCheckSrc = readFileSync(join(engineRoot, 'test/valet-portraits.mjs'), 'utf8')
  assert.ok(oracleSrc.includes('override ROLE_DEBUG: bool = false;'), 'oracle-glb declares ROLE_DEBUG override')
  assert.ok(huskViewSrc.includes('if (ROLE_DEBUG)'), 'husk-view handles ROLE_DEBUG in glass shader')
  assert.ok(overlaysSrc.includes('sourceDisplayInputScratch.debug ='), 'frame-overlays passes debug mode to sourceDisplay')
  assert.ok(podiumSrc.includes("'check', '--no-start'"), 'valet-podium probes workbench daemon without auto-starting one')
  assert.ok(podiumSrc.includes('valet-podium.lock.d') && podiumSrc.includes('renameSync'), 'valet-podium serializes captures via atomic lock-dir')
  assert.ok(podiumSrc.includes("'--ids'"), 'valet-podium forwards target ids to valet-portraits check')
  assert.ok(wbSrc.includes("hasFlag('no-start')"), 'workbench check honors --no-start')
  assert.ok(!wbSrc.includes('st.lastLoad.husk') && !wbSrc.includes("action: 'setHuskDisplay'") && wbSrc.includes('HSK1 husk packs were retired (#2239)'), 'workbench refuses retired HSK1 packs instead of loading them (#2239)')
  assert.ok(wbSrc.includes('st.lastLoad.sculpted') && wbSrc.includes("action: 'setSculptedDisplay'"), 'workbench load & reload --restore support sculpted VLOD1 display')
  const wbExtSrc = readFileSync(join(engineRoot, 'page/studio/workbench-ext.ts'), 'utf8')
  assert.ok(wbExtSrc.includes("if (act === 'setSculptedDisplay')"), 'workbench-ext forwards setSculptedDisplay')
  assert.ok(wbSrc.includes("renderer === 'sculpted'"), 'workbench resets the sculpted display before loading another asset')
  assert.ok(shipSrc.includes("'engine/sf/build.mjs'") && !shipSrc.includes('huskDirs') && shipSrc.includes('sculptedDirs'), 'ship-cars forwards --sculpted-dir (not the retired --husk-dir) to sf/build.mjs')
  assert.ok(fleetSrc.includes('if (heroMesh || husk || sculpted || hasSculptedPack(id, opts.sculptedDirs))') && !fleetSrc.includes('hasHuskPack'), 'valet-fleet lists mesh cars by their record, with no loose HSK1 pack lookup (#2239)')
  assert.ok(fleetSrc.includes('existsSync(join(opts.cars, `${DELIVERY_SCOOTER_ID}.json`))'), 'valet-fleet requires <cars>/scooter.json before promoting fallback scooter to meshFleet')
  assert.ok(fleetSrc.includes('opts.assets ?? opts.cars'), 'valet-fleet passes --assets to valet-podium')
  assert.ok(portraitsCheckSrc.includes("indexOf('--ids')"), 'valet-portraits accepts --ids for standalone Factory vehicle verification')
  const shipChecks = covering(['engine/sf/ship-cars.mjs']).names
  assert.ok(shipChecks.has('ship-cars') && shipChecks.has('valet-pipeline'), 'changed.mjs runs both ship-cars and valet-pipeline when ship-cars.mjs changes')

  // 8. CLI negative checks: invalid --portraits mode and empty --ids.
  const badPortraits = spawnSync(process.execPath, [join(engineRoot, 'sf/ship-cars.mjs'), '--portraits=missng'], { encoding: 'utf8' })
  assert.notEqual(badPortraits.status, 0, 'ship-cars rejects invalid --portraits value')
  assert.match(badPortraits.stderr, /must be "all" or "missing"/)
  const emptyIds = spawnSync(process.execPath, [join(engineRoot, 'test/valet-portraits.mjs'), '--ids', ','], { encoding: 'utf8' })
  assert.notEqual(emptyIds.status, 0, 'valet-portraits rejects empty --ids')
  assert.match(emptyIds.stderr, /--ids requires/)

  console.log('valet-pipeline: all systemic Valet portrait pipeline checks passed')
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
