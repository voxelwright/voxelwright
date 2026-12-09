// Fast unit & integration checks for iteration-speedup tooling:
//   1. `sf/workbench.mjs` (`reload` arg parsing, URL construction, CLI help/error handling)
//      + `serve.mjs` fresh no-cache serving (`Cache-Control: no-store`, zero stale JSON/.ts cache)
//   2. `sf/cars.mjs` (`--primary-only` flag parsing, cabin extraction/reuse, missing-file fallback)
//   3. `sf/trim-guard.mjs` (`LINING_KIND` & `TRIM_KIND` exterior seam / detail-atlas leakage guard)

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { heroFaceCovered, heroInstance, updateHeroOccupancy } from '../page/hero-vehicle.ts'
import { describeCoreFailure } from '../page/fine-core.ts'
import { createServer } from 'node:http'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  extractExistingCabin,
  loadExistingCabin,
  mergePrimaryWithExistingCabin,
  parseCarsArgs,
} from '../sf/cars.mjs'
import {
  bakeGlbToCar,
  decodeRuns,
  readProvenance,
  VOXEL_RULE_ID,
  VOXEL_RULE_NAMES,
  writeBakedCar,
  writeProvenance,
} from '../sf/bake-mesh.mjs'
import { readPng, writePng } from '../sf/detail.mjs'
import {
  assertCleanTrimSeams,
  auditBakedCarSeams,
  checkTrimAndLiningSeams,
  LINING_KIND,
  MAT_GLASS,
  MAT_STEEL,
  TRIM_KIND,
} from '../sf/trim-guard.mjs'
import {
  assertNonBlankFrame,
  assertZeroSessionErrors,
  buildContactSheetRgba,
  buildRefCompareRgba,
  buildReloadUrl,
  compareAndBuildDiffPng,
  computeImageLumaStats,
  cropRgbaImage,
  decodeImageFileRgba,
  DEFAULT_ASSETS_DIR,
  DEFAULT_LOG,
  DEFAULT_RENDERS_DIR,
  DEFAULT_STATE,
  DIFF_ORACLE_ROOT,
  DIFF_ORACLE_SHOTS,
  extractAndWriteShotRoiCrops,
  fitImageIntoBoxRgba,
  formatUsage,
  generateRefCompareFromDir,
  latestDaemonSourceMtimeMs,
  daemonCodeStale,
  assertStagedVariant,
  bakeThroughDaemon,
  requestNoTimeout,
  latestPageSourceMtimeMs,
  parseCropRect,
  parseWorkbenchArgs,
  DEFAULT_HERO_POSE,
  upscaleNearestRgba,
  WORKBENCH_ROOT,
  WORKTREE_ROOT,
  bakeNodeProblem,
  BAKE_NODE_MAJOR,
} from '../sf/workbench.mjs'
import {
  DEFAULT_HERO_GLB,
  resolveShotRoiCrops,
  resolveWorkbenchShot,
  resolveWorkbenchSuite,
  WORKBENCH_SUITES,
} from '../sf/workbench-suites.mjs'
import {
  applyWorkbenchKnobsPatch,
  defaultWorkbenchKnobs,
  isWorkbenchKnobsNeutral,
  packWorkbenchKnobs,
  WORKBENCH_KNOB_KEYS,
  WORKBENCH_KNOBS_BYTES,
  WORKBENCH_KNOBS_FLOATS,
} from '../page/workbench-knobs.ts'
import { bakeDefaults, HERO_VEHICLES } from '../sf/hero-vehicles.mjs'
import {
  SHADER_PROBE_SAMPLE_FLOATS,
  unpackShaderProbeSample,
} from '../page/shader-probe.ts'
import {
  buildBoxSampleGrid,
  createAssetWorkbench,
  summarizeBoxPick,
} from '../page/workbench.ts'

const here = dirname(fileURLToPath(import.meta.url))
const engineRoot = resolve(here, '..')
const tmp = mkdtempSync(join(tmpdir(), 'vw-wb-tooling-'))

function encodeRuns(cells) {
  const kinds = [0]
  const index = new Map([[0, 0]])
  const bytes = []
  const leb = (v) => {
    do {
      let b = v & 127
      v = Math.floor(v / 128)
      if (v) b |= 128
      bytes.push(b)
    } while (v)
  }
  for (let i = 0; i < cells.length;) {
    const k = cells[i]
    let j = i + 1
    while (j < cells.length && cells[j] === k) j++
    if (!index.has(k)) {
      index.set(k, kinds.length)
      kinds.push(k)
    }
    leb(j - i)
    leb(index.get(k))
    i = j
  }
  return { palette: kinds, runs: Buffer.from(bytes).toString('base64') }
}

function buildSyntheticShell({
  archLiningLeak = false,
  fenderTrimLeak = false,
  trimOutsideZone = false,
} = {}) {
  const w = 24
  const h = 14
  const d = 12
  const strideY = w * d
  const kinds = new Uint16Array(w * h * d)
  const PAINT_KIND = MAT_STEEL | (8 << 8)
  const GLASS_KIND = MAT_GLASS | (14 << 8)

  // Solid hollow car box in x=[2..21], y=[0..11], z=[2..9] (2-cell wall thickness).
  for (let y = 0; y <= 11; y++) {
    for (let z = 2; z <= 9; z++) {
      for (let x = 2; x <= 21; x++) {
        const outer = x === 2 || x === 21 || y === 0 || y === 11 || z === 2 || z === 9
        const innerWall = !outer && (x === 3 || x === 20 || y === 1 || y === 10 || z === 3 || z === 8)
        const idx = y * strideY + z * w + x
        if (outer) {
          kinds[idx] = y <= 1 ? LINING_KIND : PAINT_KIND
        } else if (innerWall) {
          // Interior lining never touches exterior air: must be allowed!
          kinds[idx] = LINING_KIND
        }
      }
    }
  }

  // Front greenhouse glass + dark trim B-pillar isolated inside the glass/trim zone (never touching paint).
  const darkTrimZone = { x0: 10, x1: 12, y0: 7, y1: 9, z0: 9, z1: 9 }
  for (let y = 6; y <= 10; y++) {
    for (let x = 8; x <= 14; x++) {
      kinds[y * strideY + 9 * w + x] = GLASS_KIND
    }
  }
  for (let y = darkTrimZone.y0; y <= darkTrimZone.y1; y++) {
    for (let x = darkTrimZone.x0; x <= darkTrimZone.x1; x++) {
      kinds[y * strideY + 9 * w + x] = TRIM_KIND
    }
  }

  if (archLiningLeak) {
    // Inject MAT_ROOFING (LINING_KIND) directly onto an exterior painted-adjacent wheel-arch lip!
    kinds[5 * strideY + 9 * w + 16] = LINING_KIND
  }
  if (fenderTrimLeak) {
    // Inject TRIM_KIND directly onto a painted front fender seam!
    kinds[4 * strideY + 9 * w + 19] = TRIM_KIND
  }
  if (trimOutsideZone) {
    // Inject TRIM_KIND in the middle of the roof, outside the declared dark trim zone.
    kinds[11 * strideY + 5 * w + 12] = TRIM_KIND
  }

  return { kinds, size: [w, h, d], PAINT_KIND, GLASS_KIND, darkTrimZone }
}

async function startEphemeralServe(wbDir) {
  return await new Promise((resolveStart, rejectStart) => {
    const child = spawn(process.execPath, ['serve.mjs', '--port', '0', '--workbench', '--workbench-dir', wbDir], {
      cwd: engineRoot,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let out = ''
    let done = false
    const timer = setTimeout(() => {
      if (!done) {
        done = true
        child.kill('SIGTERM')
        rejectStart(new Error(`ephemeral serve.mjs timed out: ${out.slice(0, 250)}`))
      }
    }, 15_000)
    const onData = (chunk) => {
      out += chunk.toString('utf8')
      const m = /(http:\/\/127\.0\.0\.1:\d+)/.exec(out)
      if (m && !done) {
        done = true
        clearTimeout(timer)
        resolveStart({ url: m[1], child })
      }
    }
    child.stdout.on('data', onData)
    child.stderr.on('data', onData)
    child.once('exit', (code) => {
      if (!done) {
        done = true
        clearTimeout(timer)
        rejectStart(new Error(`ephemeral serve.mjs exited ${code}: ${out.slice(0, 250)}`))
      }
    })
  })
}

try {
  // ── 1. workbench.mjs reload CLI parsing, URL building, error handling & serve.mjs no-cache ──
  {
    const parsed = parseWorkbenchArgs(['reload', '--wait', '--restore', '--timeout', '15000', '--state', join(tmp, 'st.json')])
    assert.equal(parsed.cmd, 'reload', 'parses reload subcommand')
    assert.equal(parsed.hasFlag('wait'), true, 'parses --wait boolean flag')
    assert.equal(parsed.hasFlag('restore'), true, 'parses --restore boolean flag')
    assert.equal(parsed.flag('timeout'), '15000', 'parses --timeout value')
    assert.equal(parsed.statePath, resolve(join(tmp, 'st.json')), 'parses --state path')

    const parsedBoolBeforeCmd = parseWorkbenchArgs(['--wait', 'reload'])
    assert.equal(parsedBoolBeforeCmd.cmd, 'reload', '--wait does not swallow reload positional')

    assert.match(formatUsage(), /\breload \[--wait\]/, 'usage includes reload [--wait]')

    const fakeState = {
      serverUrl: 'http://127.0.0.1:5740',
      studioUrl: 'http://127.0.0.1:5764',
      secret: 'test-secret-123',
      sessionId: 'headless_abc12345',
    }
    const reloadUrl = new URL(buildReloadUrl('http://127.0.0.1:5740/city?seat=1&scale=1&stage=workbench&hour=12.5', fakeState, 424242))
    assert.equal(reloadUrl.pathname, '/city', 'keeps pathname')
    assert.equal(reloadUrl.searchParams.get('seat'), '1', 'preserves existing query params')
    assert.equal(reloadUrl.searchParams.get('_r'), '424242', 'adds cache-busting _r nonce')
    assert.equal(reloadUrl.searchParams.get('studio'), '1', 'ensures studio=1')
    assert.equal(reloadUrl.searchParams.get('headless'), '1', 'ensures headless=1')
    assert.equal(reloadUrl.searchParams.get('stage'), 'workbench', 'ensures stage=workbench')
    const hashParams = new URLSearchParams(reloadUrl.hash.slice(1))
    assert.equal(hashParams.get('studio'), fakeState.studioUrl, 're-injects studio bridge URL in hash')
    assert.equal(hashParams.get('secret'), fakeState.secret, 're-injects studio bridge secret in hash')
    assert.equal(hashParams.get('session'), fakeState.sessionId, 're-injects sessionId so headless record reconnects')

    const fallbackUrl = new URL(buildReloadUrl('about:blank', fakeState, 99))
    assert.equal(fallbackUrl.origin, fakeState.serverUrl, 'falls back to serverUrl when currentHref is blank')
    assert.equal(fallbackUrl.searchParams.get('_r'), '99', 'fallback URL carries nonce')

    // Real CLI: --help exits 0 and prints reload command.
    const helpRun = spawnSync(process.execPath, [join(engineRoot, 'sf', 'workbench.mjs'), '--help'], { encoding: 'utf8' })
    assert.equal(helpRun.status, 0, `workbench.mjs --help exited 0 (stderr: ${helpRun.stderr})`)
    assert.match(helpRun.stdout, /reload \[--wait\]/, 'CLI --help output mentions reload')

    // Real CLI: reload with nonexistent state path fails cleanly without touching any real daemon.
    const missingState = join(tmp, 'no-such-daemon.json')
    const reloadErrRun = spawnSync(process.execPath, [join(engineRoot, 'sf', 'workbench.mjs'), 'reload', '--wait', '--state', missingState], { encoding: 'utf8' })
    assert.notEqual(reloadErrRun.status, 0, 'reload fails cleanly when daemon state file is missing')
    assert.match(`${reloadErrRun.stdout}\n${reloadErrRun.stderr}`, /Workbench daemon not running/, 'clear daemon-not-running error message')

    // Live serve.mjs fresh no-cache verification (ephemeral port + isolated temp dir).
    const wbDir = join(tmp, 'wb-serve')
    mkdirSync(wbDir, { recursive: true })
    const srv = await startEphemeralServe(wbDir)
    try {
      const tsRes = await fetch(`${srv.url}/page/fine.ts`)
      assert.equal(tsRes.status, 200, 'serve.mjs serves engine/page/fine.ts')
      assert.equal(tsRes.headers.get('cache-control'), 'no-store', '.ts served with Cache-Control: no-store')
      assert.equal(tsRes.headers.get('pragma'), 'no-cache', '.ts served with Pragma: no-cache')

      const carPath = join(wbDir, 'suv.json')
      writeFileSync(carPath, JSON.stringify({ id: 'suv', rev: 1 }))
      const r1 = await fetch(`${srv.url}/workbench/asset/suv.json`)
      assert.equal(r1.status, 200, 'serves workbench JSON asset')
      assert.equal(r1.headers.get('cache-control'), 'no-store', 'workbench JSON served with Cache-Control: no-store')
      assert.deepEqual(await r1.json(), { id: 'suv', rev: 1 }, 'reads initial JSON from disk')

      writeFileSync(carPath, JSON.stringify({ id: 'suv', rev: 2, fresh: true }))
      const r2 = await fetch(`${srv.url}/workbench/asset/suv.json`)
      assert.equal(r2.status, 200, 're-serves mutated workbench JSON asset')
      assert.equal(r2.headers.get('cache-control'), 'no-store', 'mutated JSON keeps Cache-Control: no-store')
      assert.deepEqual(await r2.json(), { id: 'suv', rev: 2, fresh: true }, 'zero stale in-memory cache on reload')
    } finally {
      srv.child.kill('SIGTERM')
    }
    console.log('  ok   workbench.mjs reload CLI/URL parsing + serve.mjs fresh no-cache serving')
  }

  // ── 2. cars.mjs --primary-only parsing & cabin-reuse schema preservation ──
  {
    const parsed = parseCarsArgs(['/tmp/vw-cars-final', '--cars', 'suv,saloon', '--primary-only', '--baked', '/tmp/glbs', '--no-badges', '--provenance'])
    assert.equal(parsed.out, '/tmp/vw-cars-final', 'parses output dir')
    assert.equal(parsed.primaryOnly, true, 'parses --primary-only')
    assert.equal(parsed.noBadges, true, 'parses --no-badges')
    assert.equal(parsed.wantProvenance, true, 'parses --provenance')
    assert.equal(parsed.bakedDir, '/tmp/glbs', 'parses --baked dir')
    assert.deepEqual([...parsed.wantedCars], ['suv', 'saloon'], 'parses --cars list')

    const parsedLeadingFlag = parseCarsArgs(['--primary-only', '--cars=suv', '/tmp/out-dir'])
    assert.equal(parsedLeadingFlag.out, '/tmp/out-dir', '--primary-only before outDir does not swallow positional')
    assert.equal(parsedLeadingFlag.primaryOnly, true)
    assert.equal(parsedLeadingFlag.wantProvenance, true, 'cars.mjs emits provenance by default')
    assert.deepEqual([...parsedLeadingFlag.wantedCars], ['suv'])

    const parsedNoProv = parseCarsArgs(['/tmp/out-dir', '--no-provenance'])
    assert.equal(parsedNoProv.wantProvenance, false, '--no-provenance disables provenance emission')

    const existingCabinLook = {
      size: [60, 44, 48],
      per: 8,
      low: [10, 2, 3],
      palette: [0, 3081, 3593],
      runs: 'AQID',
      roles: ['', 'trim', 'trim'],
      surface: 'CABIN_SURFACE_B64',
    }
    const existingRecord = {
      name: 'Richter K3',
      kind: 'car',
      size: [47, 17, 19],
      body: { palette: [0, 2060], runs: 'AA==', roles: ['', 'paint'] },
      looks: [
        { size: [188, 68, 76], per: 4, low: [0, 0, 0], palette: [0, 2060], runs: 'OLD_EXT', roles: ['', 'paint'], surface: 'OLD_SURF' },
        existingCabinLook,
        { size: [94, 34, 38], per: 2, low: [0, 0, 0], palette: [0, 2060], runs: 'OLD_LOD2', roles: ['', 'paint'] },
        { size: [47, 17, 19], per: 1, low: [0, 0, 0], palette: [0, 2060], runs: 'OLD_LOD1', roles: ['', 'paint'] },
      ],
      variants: [
        { name: 'white', body: [0, 268], looks: [[0, 268], [0, 3081, 3593], [0, 268], [0, 268]] },
        { name: 'beige', body: [0, 12044], looks: [[0, 12044], [0, 3081, 3593], [0, 12044], [0, 12044]] },
      ],
    }

    const carsOutDir = join(tmp, 'cars-out')
    mkdirSync(carsOutDir, { recursive: true })
    writeFileSync(join(carsOutDir, 'suv.json'), JSON.stringify(existingRecord), { flag: 'w' })
    const loaded = loadExistingCabin(carsOutDir, 'suv')
    assert.ok(loaded, 'loadExistingCabin finds valid per=8 cabin in existing suv.json')
    assert.equal(loaded.index, 1)
    assert.deepEqual(loaded.look, existingCabinLook, 'extracted cabin look preserves exact fields including surface')

    // Missing or corrupt file falls back cleanly to null (triggering full build).
    assert.equal(loadExistingCabin(carsOutDir, 'saloon'), null, 'missing file returns null cleanly')
    writeFileSync(join(carsOutDir, 'corrupt.json'), '{not-json')
    assert.equal(loadExistingCabin(carsOutDir, 'corrupt'), null, 'corrupt JSON returns null cleanly')
    assert.equal(extractExistingCabin({ looks: [{ per: 4, size: [1, 1, 1], palette: [0], runs: '' }] }), null, 'record without per=8 cabin returns null')

    // Merge freshly baked primary-only record (3 looks: per=4, per=2, per=1) with reused per=8 cabin.
    const freshPrimary = {
      name: 'Richter K3',
      kind: 'car',
      size: [47, 17, 19],
      body: { palette: [0, 2060], runs: 'NEW_BODY', roles: ['', 'paint'] },
      looks: [
        { size: [188, 68, 76], per: 4, low: [0, 0, 0], palette: [0, 2060], runs: 'NEW_EXT', roles: ['', 'paint'], surface: 'NEW_SURF' },
        { size: [94, 34, 38], per: 2, low: [0, 0, 0], palette: [0, 2060], runs: 'NEW_LOD2', roles: ['', 'paint'] },
        { size: [47, 17, 19], per: 1, low: [0, 0, 0], palette: [0, 2060], runs: 'NEW_LOD1', roles: ['', 'paint'] },
      ],
      variants: [
        { name: 'white', body: [0, 268], looks: [[0, 268], [0, 268], [0, 268]] },
        { name: 'navy', body: [0, 45324], looks: [[0, 45324], [0, 45324], [0, 45324]] },
      ],
    }

    const merged = mergePrimaryWithExistingCabin(freshPrimary, loaded)
    assert.deepEqual(merged.looks.map((l) => l.per), [4, 8, 2, 1], 'merged looks restore exact [4, 8, 2, 1] order')
    assert.equal(merged.looks[0].runs, 'NEW_EXT', 'exterior look[0] is freshly rebuilt')
    assert.equal(merged.looks[0].surface, 'NEW_SURF', 'exterior look[0] keeps fresh baked surface')
    assert.deepEqual(merged.looks[1], existingCabinLook, 'cabin look[1] reused verbatim with surface & roles')
    assert.equal(merged.looks[2].runs, 'NEW_LOD2', 'lod2 preserved at index 2')
    assert.equal(merged.looks[3].runs, 'NEW_LOD1', 'lod1 preserved at index 3')
    for (const v of merged.variants) {
      assert.equal(v.looks.length, merged.looks.length, `variant ${v.name} look count matches merged.looks`)
      for (let i = 0; i < merged.looks.length; i++) {
        assert.equal(v.looks[i].length, merged.looks[i].palette.length, `variant ${v.name} look[${i}] palette length matches`)
      }
      assert.deepEqual(v.looks[1], existingCabinLook.palette, `variant ${v.name} cabin palette matches reused cabin`)
    }
    assert.equal(mergePrimaryWithExistingCabin(existingRecord, loaded), existingRecord, 'already-complete record is not double-inserted')
    console.log('  ok   cars.mjs --primary-only arg parsing, cabin reuse, and missing-file fallback')
  }

  // ── 3. trim-guard.mjs LINING_KIND / TRIM_KIND seam & detail-atlas guard ──
  {
    // 3a. Clean shell passes with zero violations (even with interior lining + underbody lining + isolated dark trim).
    const clean = buildSyntheticShell()
    const cleanAtlasW = 256
    const cleanAtlasH = 128
    const cleanAtlas = new Uint8Array(cleanAtlasW * cleanAtlasH * 4)
    // Mark the right-view dark trim B-pillar cells opaque in the detail atlas; painted body stays transparent (alpha=0).
    for (let y = clean.darkTrimZone.y0 * 4; y < (clean.darkTrimZone.y1 + 1) * 4; y++) {
      for (let x = clean.darkTrimZone.x0 * 4; x < (clean.darkTrimZone.x1 + 1) * 4; x++) {
        const o = (y * cleanAtlasW + x) * 4
        cleanAtlas[o] = 20; cleanAtlas[o + 1] = 20; cleanAtlas[o + 2] = 22; cleanAtlas[o + 3] = 255
      }
    }
    const cleanReport = assertCleanTrimSeams({
      kinds: clean.kinds,
      size: clean.size,
      paintKind: clean.PAINT_KIND,
      underbodyY: 1,
      allowedTrimZones: [clean.darkTrimZone],
      detailRgba: cleanAtlas,
      detailSize: [cleanAtlasW, cleanAtlasH],
      detailSlots: { right: [0, 0], left: [0, 64], top: [128, 0], front: [128, 64], rear: [192, 64] },
    })
    assert.equal(cleanReport.ok, true, 'clean shell passes guard')
    assert.equal(cleanReport.counts.liningOnPaintedSeam, 0)
    assert.equal(cleanReport.counts.trimOnPaintedSeam, 0)
    assert.equal(cleanReport.counts.trimOutsideZone, 0)
    assert.equal(cleanReport.counts.trimUnderTransparentAtlas, 0)

    // 3b. Synthetic LINING_KIND (MAT_ROOFING) leak on exterior painted-adjacent arch lip is caught.
    const archLeak = buildSyntheticShell({ archLiningLeak: true })
    const archReport = checkTrimAndLiningSeams({
      kinds: archLeak.kinds,
      size: archLeak.size,
      paintKind: archLeak.PAINT_KIND,
      underbodyY: 1,
      allowedTrimZones: [archLeak.darkTrimZone],
    })
    assert.equal(archReport.ok, false, 'arch-lip LINING_KIND leak fails guard')
    assert.equal(archReport.counts.liningOnPaintedSeam, 1, 'detects exact 1 arch-lip LINING_KIND cell')
    assert.equal(archReport.violations[0].reason, 'lining-on-painted-seam')
    assert.throws(() => assertCleanTrimSeams({ kinds: archLeak.kinds, size: archLeak.size, paintKind: archLeak.PAINT_KIND, underbodyY: 1 }), /liningOnPaintedSeam=1/)

    // 3c. Synthetic TRIM_KIND leak on painted front fender seam is caught.
    const trimLeak = buildSyntheticShell({ fenderTrimLeak: true })
    const trimReport = checkTrimAndLiningSeams({
      kinds: trimLeak.kinds,
      size: trimLeak.size,
      paintKind: trimLeak.PAINT_KIND,
      underbodyY: 1,
      allowedTrimZones: [trimLeak.darkTrimZone],
    })
    assert.equal(trimReport.ok, false, 'fender TRIM_KIND leak fails guard')
    assert.equal(trimReport.counts.trimOnPaintedSeam, 1, 'detects painted-adjacent TRIM_KIND seam leak')
    assert.equal(trimReport.counts.trimOutsideZone, 1, 'detects TRIM_KIND outside dark trim zone')

    // 3d. Synthetic TRIM_KIND on roof outside dark trim zone + under transparent detail atlas is caught.
    const roofTrim = buildSyntheticShell({ trimOutsideZone: true })
    const roofReport = checkTrimAndLiningSeams({
      kinds: roofTrim.kinds,
      size: roofTrim.size,
      paintKind: roofTrim.PAINT_KIND,
      underbodyY: 1,
      allowedTrimZones: [roofTrim.darkTrimZone],
      detailRgba: cleanAtlas,
      detailSize: [cleanAtlasW, cleanAtlasH],
      detailSlots: { right: [0, 0], left: [0, 64], top: [128, 0], front: [128, 64], rear: [192, 64] },
    })
    assert.equal(roofReport.ok, false, 'roof TRIM_KIND under transparent atlas fails guard')
    assert.ok(roofReport.counts.trimOutsideZone >= 1, 'detects trim outside dark zone')
    assert.ok(roofReport.counts.trimUnderTransparentAtlas >= 1, 'detects trim under alpha=0 detail atlas')

    // 3e. auditBakedCarSeams end-to-end on encoded RLE car JSON record.
    const cleanEncoded = encodeRuns(clean.kinds)
    const rolesOf = (pal) => pal.map((k) => (!k ? '' : k === clean.PAINT_KIND ? 'paint' : (k & 15) === MAT_GLASS ? 'glass' : 'trim'))
    const cleanCarRecord = {
      looks: [{ size: clean.size, per: 4, ...cleanEncoded, roles: rolesOf(cleanEncoded.palette) }],
    }
    assert.equal(auditBakedCarSeams(cleanCarRecord, { underbodyY: 1, allowedTrimZones: [clean.darkTrimZone] }).ok, true, 'auditBakedCarSeams passes clean RLE car record')

    const dirtyEncoded = encodeRuns(archLeak.kinds)
    const dirtyCarRecord = {
      looks: [{ size: archLeak.size, per: 4, ...dirtyEncoded, roles: rolesOf(dirtyEncoded.palette) }],
    }
    const dirtyAudit = auditBakedCarSeams(dirtyCarRecord, { underbodyY: 1 })
    assert.equal(dirtyAudit.ok, false, 'auditBakedCarSeams catches arch-lip LINING_KIND leak in RLE car record')
    assert.equal(dirtyAudit.counts.liningOnPaintedSeam, 1)
    console.log('  ok   trim-guard.mjs catches LINING_KIND/TRIM_KIND seam & atlas leakage and passes clean shells')
  }

  // ── 4. Worktree-scoped workbench paths (never os.tmpdir()) ──
  {
    const expectedRoot = join(WORKTREE_ROOT, '.voxelwright', 'workbench')
    assert.equal(WORKBENCH_ROOT, expectedRoot, 'WORKBENCH_ROOT lives under <worktree>/.voxelwright/workbench')
    assert.equal(DEFAULT_STATE, join(expectedRoot, 'daemon.json'), 'DEFAULT_STATE is worktree-scoped')
    assert.equal(DEFAULT_LOG, join(expectedRoot, 'daemon.log'), 'DEFAULT_LOG is worktree-scoped')
    assert.equal(DEFAULT_ASSETS_DIR, join(expectedRoot, 'assets'), 'DEFAULT_ASSETS_DIR is worktree-scoped')
    assert.equal(DEFAULT_RENDERS_DIR, join(expectedRoot, 'renders'), 'DEFAULT_RENDERS_DIR is worktree-scoped')
    const sysTmp = resolve(tmpdir())
    for (const p of [WORKBENCH_ROOT, DEFAULT_STATE, DEFAULT_LOG, DEFAULT_ASSETS_DIR, DEFAULT_RENDERS_DIR]) {
      assert.equal(p.startsWith(sysTmp), false, `${p} must never live under os.tmpdir()`)
      assert.equal(p.startsWith(WORKTREE_ROOT), true, `${p} must stay inside worktree`)
    }
    const defaultArgs = parseWorkbenchArgs(['check'])
    assert.equal(defaultArgs.statePath, DEFAULT_STATE, 'default --state resolves to worktree daemon.json')
    console.log('  ok   worktree-scoped workbench paths under <worktree>/.voxelwright/workbench/')
  }

  // ── 5. WorkbenchKnobs neutrality, 160-byte packing, clamping, and strict validation ──
  {
    const def = defaultWorkbenchKnobs()
    assert.equal(WORKBENCH_KNOB_KEYS.length, 33, '33 live workbench knobs registered')
    assert.equal(WORKBENCH_KNOBS_FLOATS, 40, '10 vec4f = 40 floats')
    assert.equal(WORKBENCH_KNOBS_BYTES, 160, '160 bytes (16-byte WGSL uniform aligned)')
    assert.equal(isWorkbenchKnobsNeutral(def), true, 'defaultWorkbenchKnobs is neutral')

    const packedDefault = packWorkbenchKnobs(def)
    assert.equal(packedDefault.byteLength, 160, 'packed uniform buffer is 160 bytes')
    assert.equal(packedDefault[33], 0.0, 'fx1.y active flag is 0 when neutral (bit-identical rendering)')
    assert.equal(packedDefault[0], 1.0, 'default exposure scale is 1.0')
    assert.equal(packedDefault[8], -1.0, 'default floorRoughMin sentinel is -1.0')
    assert.equal(packedDefault[15], -1.0, 'default clearcoatRough sentinel is -1.0')
    assert.equal(packedDefault[21], -1.0, 'default glassOpacity sentinel is -1.0')

    const patched = applyWorkbenchKnobsPatch(def, {
      exposure: 1.35,
      clearcoatStrength: 1.8,
      glassOpacity: 0.45,
      paintRoughBias: 99, // clamps to max 1.0
    })
    assert.equal(isWorkbenchKnobsNeutral(patched), false, 'patched knobs mark active')
    assert.equal(patched.exposure, 1.35)
    assert.equal(patched.clearcoatStrength, 1.8)
    assert.equal(patched.glassOpacity, 0.45)
    assert.equal(patched.paintRoughBias, 1.0, 'out-of-range knob clamps to spec max')
    const packedPatched = packWorkbenchKnobs(patched)
    assert.equal(packedPatched[33], 1.0, 'fx1.y active flag is 1 when non-neutral')
    assert.ok(Math.abs(packedPatched[0] - 1.35) < 1e-5)
    assert.ok(Math.abs(packedPatched[21] - 0.45) < 1e-5)

    // Passing null resets individual knobs back to default.
    const reverted = applyWorkbenchKnobsPatch(patched, {
      exposure: null,
      clearcoatStrength: null,
      glassOpacity: null,
      paintRoughBias: null,
    })
    assert.equal(isWorkbenchKnobsNeutral(reverted), true, 'null patches restore neutral defaults')
    assert.equal(packWorkbenchKnobs(reverted)[33], 0.0, 'active flag returns to 0 after null reset')

    assert.throws(() => applyWorkbenchKnobsPatch(def, { bogusKnob: 1.0 }), /Unknown workbench knob/)
    assert.throws(() => applyWorkbenchKnobsPatch(def, { exposure: Number.NaN }), /must be a finite number/)
    console.log('  ok   WorkbenchKnobs neutrality, 160-byte packing, clamping, null reset, and validation')
  }

  // ── 6. Diff-crop parsing, cropping, and 3-panel before|after|4x-diff PNG generation ──
  {
    const normRect = parseCropRect('0.25,0.5,0.75,1.0', 200, 100)
    assert.deepEqual(normRect, { x: 50, y: 50, w: 100, h: 50 }, 'normalized crop rect maps to exact pixels')
    const pxRect = parseCropRect('px:10,20,30,40', 200, 100)
    assert.deepEqual(pxRect, { x: 10, y: 20, w: 30, h: 40 }, 'pixel crop rect maps directly')
    const clampedPx = parseCropRect('px:180,80,50,50', 200, 100)
    assert.deepEqual(clampedPx, { x: 180, y: 80, w: 20, h: 20 }, 'pixel crop rect clamps to image bounds')
    assert.deepEqual(parseCropRect('0.8,0.6,0.4,0.2', 100, 100), { x: 40, y: 20, w: 40, h: 40 }, 'swapped normalized coords sort cleanly')
    assert.throws(() => parseCropRect('px:10,20', 100, 100), /Invalid pixel crop/)
    assert.throws(() => parseCropRect('bad', 100, 100), /Invalid normalized crop/)

    const w = 16, h = 12
    const beforeData = new Uint8Array(w * h * 4)
    for (let i = 0; i < w * h; i++) {
      beforeData[i * 4 + 0] = 40
      beforeData[i * 4 + 1] = 80
      beforeData[i * 4 + 2] = 120
      beforeData[i * 4 + 3] = 255
    }
    const cropped = cropRgbaImage({ width: w, height: h, data: beforeData }, { x: 4, y: 2, w: 8, h: 6 })
    assert.equal(cropped.width, 8)
    assert.equal(cropped.height, 6)
    assert.equal(cropped.data.length, 8 * 6 * 4)
    assert.deepEqual([...cropped.data.subarray(0, 4)], [40, 80, 120, 255])

    // Identical images -> mae=0, rmse=0, changedPixels=0, diffPng=null.
    const sameDiff = compareAndBuildDiffPng(cropped, { width: 8, height: 6, data: Uint8Array.from(cropped.data) })
    assert.equal(sameDiff.mae, 0)
    assert.equal(sameDiff.rmse, 0)
    assert.equal(sameDiff.changedPixels, 0)
    assert.equal(sameDiff.changedBbox, null)
    assert.equal(sameDiff.diffPng, null, 'identical images emit no diff PNG')

    // Mutate a 2x2 block at (3,2)-(4,3) by +30 on R channel.
    const afterData = Uint8Array.from(cropped.data)
    for (let y = 2; y <= 3; y++) {
      for (let x = 3; x <= 4; x++) {
        afterData[(y * 8 + x) * 4 + 0] += 30
      }
    }
    const diffRes = compareAndBuildDiffPng(cropped, { width: 8, height: 6, data: afterData })
    assert.ok(diffRes.mae > 0, 'differing images yield MAE > 0')
    assert.ok(diffRes.rmse > 0, 'differing images yield RMSE > 0')
    assert.equal(diffRes.changedPixels, 4, 'detects exact 4 changed pixels')
    assert.deepEqual(diffRes.changedBbox, [3, 2, 4, 3], 'detects exact changed bounding box')
    assert.ok(diffRes.diffPng instanceof Buffer && diffRes.diffPng.length > 0, 'emits 3-panel diff PNG')
    const decodedDiff = readPng(diffRes.diffPng)
    assert.equal(decodedDiff.width, 8 * 3 + 4, '3-panel diff PNG width = w*3 + 2*gap(2)')
    assert.equal(decodedDiff.height, 6, '3-panel diff PNG preserves height')
    // Verify 4x amplified red channel in panel 3 at (x=3, y=2): 30 * 4 = 120.
    const p3x = (8 + 2) * 2 + 3
    const p3i = (2 * decodedDiff.width + p3x) * 4
    assert.equal(decodedDiff.data[p3i], 120, 'panel 3 amplifies RGB diff by 4x')
    assert.equal(decodedDiff.data[p3i + 1], 0)
    assert.equal(decodedDiff.data[p3i + 2], 0)
    console.log('  ok   crop parsing, RGBA cropping, diff metrics, and 3-panel 4x-diff PNG generation')
  }

  // ── 7. Box/pixel pick schema, shader probe unpack, and v2 voxelRule provenance round-trip ──
  {
    const grid = buildBoxSampleGrid([0.2, 0.3, 0.6, 0.7], 3)
    assert.deepEqual(grid.box, [0.2, 0.3, 0.6, 0.7])
    assert.equal(grid.grid, 3)
    assert.equal(grid.uvs.length, 9, '3x3 box grid produces 9 UV coordinates')
    assert.deepEqual(grid.uvs[0], [0.2, 0.3])
    assert.deepEqual(grid.uvs[4], [0.4, 0.5])
    assert.deepEqual(grid.uvs[8], [0.6, 0.7])

    // Unpack a synthetic ProbeSample (32 floats) matching WGSL ProbeSample layout.
    const rawFloats = new Float32Array(SHADER_PROBE_SAMPLE_FLOATS * 2)
    const o = SHADER_PROBE_SAMPLE_FLOATS // slot 1
    rawFloats[o + 0] = 0.8; rawFloats[o + 1] = 0.1; rawFloats[o + 2] = 0.05; rawFloats[o + 3] = 0.22 // albedo, roughness
    rawFloats[o + 4] = 0.4; rawFloats[o + 5] = 0.05; rawFloats[o + 6] = 0.02; rawFloats[o + 7] = 3.0 // diffuse, source='piece-solid'
    rawFloats[o + 8] = 0.3; rawFloats[o + 9] = 0.3; rawFloats[o + 10] = 0.3; rawFloats[o + 11] = 0.75 // clearcoat rgb + factor
    rawFloats[o + 12] = 0.15; rawFloats[o + 13] = 0.18; rawFloats[o + 14] = 0.22; rawFloats[o + 15] = 0.85 // env + contactShadow
    rawFloats[o + 16] = 0.0; rawFloats[o + 17] = 0.0; rawFloats[o + 18] = 0.0; rawFloats[o + 19] = 1.0 // transmission + opacity
    rawFloats[o + 20] = 1.45; rawFloats[o + 21] = 0.6; rawFloats[o + 22] = 0.5; rawFloats[o + 23] = 0.0 // preTonemapHdr + voidFade
    const s1 = unpackShaderProbeSample(rawFloats, 1, [242, 180, 165])
    assert.equal(s1.source, 'piece-solid')
    assert.deepEqual(s1.albedo, [0.8, 0.1, 0.05])
    assert.equal(s1.roughness, 0.22)
    assert.equal(s1.clearcoat.factor, 0.75)
    assert.equal(s1.contactShadow, 0.85)
    assert.equal(s1.transmission.opacity, 1)
    assert.equal(s1.voidFade, 0)
    assert.deepEqual(s1.preTonemapHdr, [1.45, 0.6, 0.5])
    assert.deepEqual(s1.postTonemapSrgb, [242, 180, 165])
    assert.equal(s1.hdrClipped, true, 'HDR > 1.0 marks hdrClipped=true')

    const s0 = unpackShaderProbeSample(new Float32Array(SHADER_PROBE_SAMPLE_FLOATS), 0, [10, 12, 14])
    assert.equal(s0.hdrClipped, false)

    const summary = summarizeBoxPick([
      { hit: true, role: 'paint', voxelRule: 'detail-mask', provenance: { rawRgb: [200, 200, 200], rawAlpha: 255, metal: 0, rough: 50, classified: 'PAINT', ruleId: 1, rule: 'paint-body', neighbors3x3: [] }, shader: s1 },
      { hit: true, role: 'paint', voxelRule: 'detail-mask', provenance: { rawRgb: [200, 200, 200], rawAlpha: 255, metal: 0, rough: 50, classified: 'PAINT', ruleId: 1, rule: 'paint-body', neighbors3x3: [] }, shader: s1 },
      { hit: true, role: 'glass', voxelRule: 'glass-shell', provenance: { rawRgb: [20, 20, 20], rawAlpha: 255, metal: 0, rough: 10, classified: 'GLASS', ruleId: 2, rule: 'glass-cut', neighbors3x3: [] }, shader: { ...s0, source: 'piece-glass', roughness: 0.04, preTonemapHdr: [0.3, 0.3, 0.3], hdrClipped: false } },
    ])
    assert.equal(summary.dominantMaterial, 'paint')
    assert.equal(summary.dominantVoxelRule, 'detail-mask')
    assert.equal(summary.dominantAtlasRule, 'paint-body')
    assert.equal(summary.dominantShaderSource, 'piece-solid')
    assert.ok(Math.abs(summary.hdrClippingFraction - 0.6667) < 1e-3, '2 of 3 samples HDR-clipped')
    assert.equal(summary.channels.roughness.min, 0.04)
    assert.equal(summary.channels.roughness.median, 0.22)
    assert.equal(summary.channels.roughness.max, 0.22)

    // Provenance v2 round-trip with per-voxel tagger rule + fairing bits.
    const provStem = join(tmp, 'test-prov-v2')
    const voxelRule = new Uint8Array(2 * 2 * 2)
    voxelRule[0] = VOXEL_RULE_ID['trim-guard']
    voxelRule[1] = VOXEL_RULE_ID['detail-mask-glass'] | 64 // + glass-corner-fair bit
    voxelRule[2] = VOXEL_RULE_ID['cabin-shell'] | 128 // + cabin-interior-fair bit
    voxelRule[3] = VOXEL_RULE_ID['chassis-fill']
    writeProvenance(provStem, {
      id: 'suv',
      size: [2, 2, 2],
      per: 4,
      hasMR: true,
      ruleNames: ['none', 'paint-body'],
      voxelRuleNames: VOXEL_RULE_NAMES,
      voxelRule,
      views: {
        front: {
          W: 2,
          H: 2,
          rgba: new Uint8Array(16).fill(128),
          mr: new Uint8Array(16).fill(64),
          cls: new Uint8Array([1, 2, 3, 4]),
          ruleId: new Uint8Array([0, 1, 1, 0]),
        },
      },
    })
    const loadedProv = readProvenance(provStem)
    assert.ok(loadedProv, 'readProvenance loads v2 sidecar')
    assert.equal(loadedProv.version, 2, 'sidecar version is 2 when voxelRule is present')
    assert.deepEqual([...loadedProv.voxelRule], [...voxelRule], 'per-voxel rule array survives round-trip')
    assert.equal(loadedProv.voxelRuleNames[loadedProv.voxelRule[0] & 63], 'trim-guard')
    assert.equal(loadedProv.voxelRuleNames[loadedProv.voxelRule[1] & 63], 'detail-mask-glass')
    assert.equal((loadedProv.voxelRule[1] & 64) !== 0, true, 'glass-corner-fair flag preserved')
    assert.equal(loadedProv.voxelRuleNames[loadedProv.voxelRule[2] & 63], 'cabin-shell')
    assert.equal((loadedProv.voxelRule[2] & 128) !== 0, true, 'cabin-interior-fair flag preserved')
    assert.equal(loadedProv.voxelRuleNames[loadedProv.voxelRule[3] & 63], 'chassis-fill')
    console.log('  ok   box/pixel pick schema, shader probe unpack, and v2 voxelRule provenance round-trip')
  }

  // ── 8. Canonical Richter K3 17-shot suite resolution & JSON spec loading ──
  {
    assert.equal(WORKBENCH_SUITES['richter-podium'].length, 9, 'richter-podium has 9 shots')
    assert.equal(WORKBENCH_SUITES['richter-city'].length, 4, 'richter-city has 4 shots')
    assert.equal(WORKBENCH_SUITES['richter-trackb'].length, 4, 'richter-trackb has 4 shots')
    assert.equal(WORKBENCH_SUITES['richter-all'].length, 17, 'richter-all has 17 shots')

    const subset = resolveWorkbenchSuite('richter-all', 'podium-white-3q,trackb-crashed-fl')
    assert.deepEqual(subset.shots.map((s) => s.name), ['podium-white-3q', 'trackb-crashed-fl'])
    assert.equal(subset.shots[0].env, 'podium')
    assert.equal(subset.shots[1].scenario, 'crashed-fl')

    const singleShot = resolveWorkbenchShot('podium-badge-rear')
    assert.equal(singleShot.preset, 'close-badge-rear')

    const specPath = join(tmp, 'custom-suite.json')
    writeFileSync(specPath, JSON.stringify({
      name: 'custom-mini',
      assetId: 'suv',
      shots: [{ name: 's1', env: 'podium', light: 'nfs-white', preset: 'front' }],
    }))
    const fromSpec = resolveWorkbenchSuite(specPath)
    assert.equal(fromSpec.suite, 'custom-mini')
    assert.equal(fromSpec.shots.length, 1)

    assert.throws(() => resolveWorkbenchSuite('no-such-suite'), /Unknown workbench suite/)
    assert.throws(() => resolveWorkbenchSuite('richter-all', 'no-such-shot'), /not found in suite/)
    assert.throws(() => resolveWorkbenchShot('no-such-shot'), /Unknown canonical shot/)
    console.log('  ok   canonical Richter K3 17-shot suites and spec file resolution')
  }

  // ── 9. Loud failure on any HTTP/console/page/WebGPU error ──
  {
    const cleanCheck = assertZeroSessionErrors({
      passed: true,
      failures: [],
      diagnostics: { consoleErrors: 0, pageErrors: 0, httpErrors: 0, recent: { consoleErrors: [], pageErrors: [], httpErrors: [] } },
      status: { gpuFaults: [], anomalies: { criticalCount: 0 } },
    }, 'clean-shot')
    assert.equal(cleanCheck.ok, true)
    assert.equal(cleanCheck.httpErrors, 0)

    assert.throws(
      () => assertZeroSessionErrors({
        passed: false,
        failures: ['1 failed request(s): 404 http://127.0.0.1/missing.json'],
        diagnostics: {
          consoleErrors: 0,
          pageErrors: 0,
          httpErrors: 1,
          recent: { consoleErrors: [], pageErrors: [], httpErrors: [{ status: 404, url: 'http://127.0.0.1/missing.json' }] },
        },
      }, 'shot-404'),
      /Workbench error check failed \(shot-404\).*404/,
      'HTTP 404 fails loudly with diagnostics',
    )

    assert.throws(
      () => assertZeroSessionErrors({
        passed: true, // even if caller missed passed=false, nonzero diagnostics must fail loudly
        failures: [],
        diagnostics: {
          consoleErrors: 1,
          pageErrors: 0,
          httpErrors: 0,
          recent: { consoleErrors: [{ text: 'WebGPU validation error' }], pageErrors: [], httpErrors: [] },
        },
      }, 'shot-console'),
      /consoleErrors=1.*WebGPU validation error/,
      'console errors fail loudly even when passed flag is omitted',
    )

    assert.throws(
      () => assertZeroSessionErrors({
        passed: false,
        failures: ['2 GPU validation/device fault(s)'],
        diagnostics: { consoleErrors: 0, pageErrors: 0, httpErrors: 0 },
        status: { gpuFaults: [{ message: 'binding mismatch' }] },
      }, 'shot-gpu'),
      /GPU validation\/device fault/,
      'WebGPU faults fail loudly',
    )
    {
      // The dev server's kit 404 (a page module's optional, caught kit import) alone passes; with any other error it fails.
      const kit = 'http://127.0.0.1:4000/kit/src/index.js'
      const res = (extra = []) => ({ passed: false, failures: ['Expected 0 console errors, found 1: Failed to load resource', `Expected 0 failed requests, found 1: 404 ${kit}`, ...extra.map(e => `Expected 0 failed requests: 404 ${e.url}`)],
        diagnostics: { consoleErrors: 1, pageErrors: 0, httpErrors: 1 + extra.length, recent: { consoleErrors: [{ text: 'Failed to load resource', url: kit }], pageErrors: [], httpErrors: [{ status: 404, url: kit }, ...extra] } } })
      assert.equal(assertZeroSessionErrors(res(), 'kit').ok, true)
      assert.throws(() => assertZeroSessionErrors(res([{ status: 404, url: 'http://127.0.0.1:4000/page/core.wasm' }]), 'kit+core'), /core\.wasm/)
    }
    console.log('  ok   assertZeroSessionErrors passes clean sessions and fails loudly on HTTP/console/page/WebGPU errors')
  }

  // ── 10. Loud blank/degenerate frame guard (`assertNonBlankFrame` / `computeImageLumaStats`) ──
  {
    const w = 16, h = 12
    const solid1Data = new Uint8Array(w * h * 4)
    for (let i = 0; i < w * h; i++) {
      solid1Data[i * 4 + 0] = 1
      solid1Data[i * 4 + 1] = 1
      solid1Data[i * 4 + 2] = 1
      solid1Data[i * 4 + 3] = 255
    }
    const solid1Png = writePng(w, h, solid1Data)
    const solid1Stats = computeImageLumaStats(solid1Png)
    assert.deepEqual(solid1Stats, { min: 1, max: 1, mean: 1, pctAbove5: 0 }, 'solid (1,1,1) PNG luma stats match exact values')

    assert.throws(
      () => assertNonBlankFrame(solid1Png, { shotName: 'trackb-crashed-fl' }),
      /Workbench blank-frame guard failed for "trackb-crashed-fl".*min=1, max=1, mean=1, pctAbove5=0%/,
      'blank-frame guard rejects solid (1,1,1) PNG loudly with shot name and stats',
    )

    // Explicit allowBlank override permits intentional blank frames and still returns stats.
    const allowedStats = assertNonBlankFrame(solid1Png, { shotName: 'intentional-black', allowBlank: true })
    assert.deepEqual(allowedStats, { min: 1, max: 1, mean: 1, pctAbove5: 0 })

    // Flat mid-grey degenerate image (max - min <= 2) is also rejected.
    const flatGreyData = new Uint8Array(w * h * 4)
    for (let i = 0; i < w * h; i++) {
      flatGreyData[i * 4 + 0] = 128
      flatGreyData[i * 4 + 1] = 128
      flatGreyData[i * 4 + 2] = 128
      flatGreyData[i * 4 + 3] = 255
    }
    assert.throws(
      () => assertNonBlankFrame(writePng(w, h, flatGreyData), { shotName: 'flat-grey' }),
      /Workbench blank-frame guard failed for "flat-grey".*flat\/degenerate frame/,
      'blank-frame guard rejects flat constant-color degenerate PNG',
    )

    // Real non-blank gradient image passes cleanly and returns accurate luma stats.
    const realData = new Uint8Array(w * h * 4)
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const o = (y * w + x) * 4
        const v = Math.round((x / (w - 1)) * 220)
        realData[o + 0] = v
        realData[o + 1] = Math.min(255, v + 10)
        realData[o + 2] = Math.min(255, v + 20)
        realData[o + 3] = 255
      }
    }
    const realPng = writePng(w, h, realData)
    const realStats = assertNonBlankFrame(realPng, { shotName: 'city-day-3q' })
    assert.ok(realStats.min >= 0 && realStats.min < 15, 'non-blank image min luma near dark end')
    assert.ok(realStats.max > 200, 'non-blank image max luma > 200')
    assert.ok(realStats.mean > 80 && realStats.mean < 160, 'non-blank image mean luma in expected range')
    assert.ok(realStats.pctAbove5 > 80, 'non-blank image has >80% pixels above luma 5')

    // CLI parser handles --allow-blank as boolean without swallowing positional arguments.
    const parsedAllowBlank = parseWorkbenchArgs(['--allow-blank', 'run', 'richter-all'])
    assert.equal(parsedAllowBlank.cmd, 'run')
    assert.equal(parsedAllowBlank.hasFlag('allow-blank'), true)
    // --no-surface-mask (the mask-off A/B, #584) is boolean too: it never takes the shot's out path.
    const parsedNoMask = parseWorkbenchArgs(['shot', '--no-surface-mask', 'out.png', '--preset', 'three-quarter'])
    assert.deepEqual(parsedNoMask.positionals, ['shot', 'out.png'])
    assert.equal(parsedNoMask.hasFlag('no-surface-mask'), true)
    console.log('  ok   assertNonBlankFrame rejects solid (1,1,1) / flat frames and accepts real images')
  }

  {
    const size = [8, 8, 8], kinds = new Uint16Array(512).fill(12)
    const original = { size, kinds, mechanical: (x, y, z) => x === 0 && y === 1 && z === 0 }
    const hero = { skin: {}, original, front: 0, planes: [] }
    const rot = [0, Math.SQRT1_2, 0, Math.SQRT1_2]
    const parent = { hero, pos: [5000, 40, -4000], rot, cell: .25, born: { com: [3, 2, 1] } }
    const chunk = { ...parent, hero: { ...hero }, texOffset: [2, 1, 3], born: { com: [1, 2, 0] },
      pos: [5000.5, 40.25, -4000] }
    for (const point of [[3, 3, 4], [5, 2, 3], [6, 3, 7]]) {
      const base = [4992, 0, -4032]
      const world = (piece) => {
        const m = heroInstance(piece, base).worldMat
        return [0, 1, 2].map(i => point[0]*m[i] + point[1]*m[i+4] + point[2]*m[i+8] + m[i+12])
      }
      const a = world(parent), b = world(chunk)
      assert.ok(a.every((v, i) => Math.abs(v - b[i]) < 1e-9), 'original-rest points stay pinned across a crop and COM change')
    }
    assert.equal(heroFaceCovered(parent, 0, 0, 0, 0, 0, 12), true, 'stock exterior face is suppressed')
    assert.equal(heroFaceCovered(parent, 0, 1, 0, 0, 0, 12), false, 'authored mechanical face is preserved')
    assert.equal(heroFaceCovered(chunk, 0, 0, 0, 0, 0, 12), false, 'crop exposes a previously internal face')
    assert.equal(heroFaceCovered(chunk, 0, 0, 0, 0, 0, 11), true, 'glass coverage is owned by hero geometry')
    const live = new Uint16Array(4 * 4 * 4).fill(12)
    updateHeroOccupancy(chunk, live, [4, 4, 4])
    const damaged = live.slice()
    damaged[(2 * 4 + 3) * 4 + 1] = 0
    updateHeroOccupancy(chunk, damaged, [4, 4, 4])
    assert.deepEqual(chunk.hero.live.dirty, { low: [1, 2, 3], size: [1, 1, 1] })
    console.log('  ok   hero crop pins three rest points, preserves exposed core, and uploads a bounded occupancy change')
  }

  // ── 11. Per-car crops, 4x nearest-neighbor upscaling, contact sheet, and new CLI flags ──
  {
    const expectedShotKeys = [
      'city-day-3q',
      'podium-white-front',
      'podium-headlight',
      'podium-wheel',
      'podium-white-side',
      'podium-white-rear',
      'podium-neon-rear',
      'driver-seat',
      'podium-badge-front',
      'podium-badge-rear',
      'city-night-front',
      'trackb-crashed-fl',
      'trackb-sliced-engine',
      'trackb-wreck-front',
      'trackb-wreck-rear',
    ]
    const RICHTER_CROPS = HERO_VEHICLES.suv.workbench.crops
    assert.deepEqual(Object.keys(RICHTER_CROPS), expectedShotKeys, 'the Richter K3 has crops for all 15 canonical shots')
    assert.equal(RICHTER_CROPS['driver-seat'].length, 3, 'driver-seat has 3 ROIs (seat-left, seat-wheel, seat-right)')
    assert.deepEqual(RICHTER_CROPS['driver-seat'].map((r) => r.roi), ['seat-left', 'seat-wheel', 'seat-right'])
    // Crops are per car: the same framing lands elsewhere on the long low Interceptor, and the asset is required.
    assert.notDeepEqual(resolveShotRoiCrops('patrol', 'podium-wheel'), resolveShotRoiCrops('suv', 'podium-wheel'))
    assert.deepEqual(resolveShotRoiCrops('patrol', 'driver-seat'), [], 'no crops the car does not list')
    assert.throws(() => resolveShotRoiCrops(undefined, 'podium-wheel'), /asset id/)

    // Proportional scaling when viewport differs from 1280x720.
    const scaled = resolveShotRoiCrops('suv', 'podium-neon-rear', 640, 360)
    assert.equal(scaled.length, 1)
    assert.deepEqual(scaled[0], { roi: 'neon-glass', x: 380, y: 85, w: 100, h: 70, scale: 4 })
    assert.deepEqual(resolveShotRoiCrops('suv', 'podium-white-3q', 1280, 720), [], 'unlisted shot returns empty ROI list')

    // Nearest-neighbor 4x upscaling: exact pixel blocks with zero blurring.
    const srcW = 4, srcH = 3
    const srcData = new Uint8Array(srcW * srcH * 4)
    for (let y = 0; y < srcH; y++) {
      for (let x = 0; x < srcW; x++) {
        const o = (y * srcW + x) * 4
        srcData[o] = x * 60 + 10
        srcData[o + 1] = y * 80 + 20
        srcData[o + 2] = (x + y) * 30
        srcData[o + 3] = 255
      }
    }
    const up = upscaleNearestRgba({ width: srcW, height: srcH, data: srcData }, 4)
    assert.equal(up.width, srcW * 4, '4x nearest-neighbor width')
    assert.equal(up.height, srcH * 4, '4x nearest-neighbor height')
    for (let y = 0; y < srcH; y++) {
      for (let x = 0; x < srcW; x++) {
        const si = (y * srcW + x) * 4
        const expected = [...srcData.subarray(si, si + 4)]
        for (let dy = 0; dy < 4; dy++) {
          for (let dx = 0; dx < 4; dx++) {
            const di = ((y * 4 + dy) * up.width + (x * 4 + dx)) * 4
            assert.deepEqual([...up.data.subarray(di, di + 4)], expected, `exact nearest-neighbor block at (${x},${y})+(${dx},${dy})`)
          }
        }
      }
    }

    // Extract & write shot ROI crops + build labeled bordered contact sheet on a 320x180 synthetic frame.
    const frameW = 320, frameH = 180
    const frameData = new Uint8Array(frameW * frameH * 4)
    for (let y = 0; y < frameH; y++) {
      for (let x = 0; x < frameW; x++) {
        const o = (y * frameW + x) * 4
        frameData[o] = (x * 2) & 255
        frameData[o + 1] = (y * 2) & 255
        frameData[o + 2] = 96
        frameData[o + 3] = 255
      }
    }
    const cropsDir = join(tmp, 'roi-crops')
    const tiles = extractAndWriteShotRoiCrops({ width: frameW, height: frameH, data: frameData }, 'suv', 'driver-seat', cropsDir)
    assert.equal(tiles.length, 3, 'driver-seat extracts 3 upscaled crop PNGs')
    for (const t of tiles) {
      assert.equal(existsSync(t.path), true, `crop PNG written: ${t.roi}`)
      const dec = readPng(readFileSync(t.path))
      assert.equal(dec.width, t.rect.w * 4, `${t.roi} width is exact 4x`)
      assert.equal(dec.height, t.rect.h * 4, `${t.roi} height is exact 4x`)
    }
    const sheet = buildContactSheetRgba(tiles)
    assert.ok(sheet && sheet.width > 0 && sheet.height > 0, 'contact sheet builds non-empty RGBA image')
    const sheetPng = writePng(sheet.width, sheet.height, sheet.data)
    const sheetDec = readPng(sheetPng)
    assert.equal(sheetDec.width, sheet.width)
    assert.equal(sheetDec.height, sheet.height)

    // CLI boolean flag parsing: --crops, --bake-hero, --hero-only must not swallow positional arguments.
    const pRun = parseWorkbenchArgs(['run', '--bake-hero', '--crops', 'richter-podium', '--shots', 'podium-white-3q'])
    assert.equal(pRun.cmd, 'run')
    assert.equal(pRun.positionals[1], 'richter-podium', '--bake-hero/--crops do not swallow suite positional')
    assert.equal(pRun.hasFlag('bake-hero'), true)
    assert.equal(pRun.hasFlag('crops'), true)

    const pBake = parseWorkbenchArgs(['bake', '--hero-only', '--swap', 'car.glb', '--id', 'suv'])
    assert.equal(pBake.cmd, 'bake')
    assert.equal(pBake.positionals[1], 'car.glb', '--hero-only/--swap do not swallow glb positional')
    assert.equal(pBake.hasFlag('hero-only'), true)
    assert.equal(pBake.hasFlag('swap'), true)
    assert.match(formatUsage(), /--bake-hero/, 'usage mentions --bake-hero')
    assert.match(formatUsage(), /--hero-only/, 'usage mentions --hero-only')
    assert.match(formatUsage(), /--crops/, 'usage mentions --crops')
    console.log('  ok   per-car crops, nearest-neighbor 4x upscaling, contact sheet, and --crops/--bake-hero/--hero-only CLI parsing')
  }

  {
    // diff-oracle (#696): flags, defaults, and the pose its source pack shares with `bake --id suv`.
    const p = parseWorkbenchArgs(['diff-oracle', '--bake', '--no-reload', '--shots', 'podium-white-3q,podium-white-rear', '--baseline', 'old/defects.json', '--ss', '3', '--top=12', '--out', 'o'])
    assert.equal(p.cmd, 'diff-oracle')
    assert.deepEqual(p.positionals, ['diff-oracle'], '--bake/--no-reload do not swallow a value')
    assert.equal(p.hasFlag('bake'), true); assert.equal(p.hasFlag('no-reload'), true)
    assert.equal(p.flag('shots'), 'podium-white-3q,podium-white-rear')
    assert.equal(p.flag('baseline'), 'old/defects.json'); assert.equal(p.flag('ss'), '3'); assert.equal(p.flag('top'), '12'); assert.equal(p.flag('out'), 'o')
    const d = parseWorkbenchArgs(['diff-oracle', '--asset', 'car.json'])
    assert.equal(d.flag('asset'), 'car.json'); assert.equal(d.flag('baseline'), undefined); assert.equal(d.hasFlag('bake'), false)
    assert.match(formatUsage(), /diff-oracle \[--shots s1,s2\]/, 'usage lists diff-oracle')
    assert.match(formatUsage(), /--baseline <defects\.json>/, 'usage documents the oracle baseline')
    assert.deepEqual(DIFF_ORACLE_SHOTS, ['podium-white-3q', 'podium-white-front', 'podium-white-rear'])
    assert.ok(DIFF_ORACLE_ROOT.endsWith(join('vw-workbench', 'diff-oracle')))
    assert.deepEqual({ ...DEFAULT_HERO_POSE }, { long: 184, pad: 2, fitTall: 0.357, fitWide: 0.4013, flipFront: false, symmetrize: true, bilateralIters: 5, creaseCos: 0.72 })
    assert.ok(Object.isFrozen(DEFAULT_HERO_POSE))
    console.log('  ok   diff-oracle CLI parsing, usage, default shots and the shared Richter bake pose')
  }

  // ── 12. Batched stageShot skips redundant env/pristine, never skips reset after wreck/night ──
  {
    const prevRaf = globalThis.requestAnimationFrame
    let rafCount = 0
    globalThis.requestAnimationFrame = (cb) => { rafCount++; queueMicrotask(() => cb(rafCount * 16)); return rafCount }
    try {
      let curEnv = 'podium'
      let envCalls = 0
      let scenarioCalls = []
      let fakeMeta = { alive: true, carved: false, riding: false, inside: false, needsRepair: false, dentCount: 0, hoodDamage: 0, chunkCount: 0 }
      const fakeHost = {
        pieces: { debugView: 'beauty' },
        pose: { x: 0, y: 0, z: 0, yaw: 0, pitch: 0 },
        canvas: { width: 1280, height: 720 },
        view: () => ({ eye: [0, 0, 0], forward: [0, 0, -1], right: [1, 0, 0], up: [0, 1, 0], tanHalf: 0.5 }),
        getEnvironment: () => curEnv,
        setEnvironment: async (e) => { envCalls++; curEnv = e },
        setHour: () => {},
        setSunAngles: () => {},
        setCloud: () => {},
        setRain: () => {},
        setFog: () => {},
        setFov: () => {},
        resetTaa: () => {},
      }
      const wb = createAssetWorkbench(fakeHost)
      wb.registerAdapter({
        type: 'vehicle',
        presets: () => [{ name: 'three-quarter', offset: [30, 10, 30], lookOffset: [0, 0, 0], fov: 46 }],
        async load() {
          fakeMeta = { alive: true, carved: false, riding: false, inside: false, needsRepair: false, dentCount: 0, hoodDamage: 0, chunkCount: 0 }
          return {
            type: 'vehicle',
            id: 'suv',
            variant: 0,
            variants: ['white', 'black'],
            origin: [0, 256, 0],
            yaw: 0,
            boundsM: [4.6, 1.7, 2.0],
            inspectPieces: () => [],
            dispose: () => {},
            meta: () => ({ ...fakeMeta }),
          }
        },
        actions: {
          async stageScenario(_h, params) {
            const sc = String(params.scenario)
            scenarioCalls.push(sc)
            if (sc === 'wreck') fakeMeta = { ...fakeMeta, alive: false, carved: true, chunkCount: 3 }
            else if (sc === 'crashed-fl') fakeMeta = { ...fakeMeta, dentCount: 2, hoodDamage: 0.42 }
            else if (sc === 'pristine') fakeMeta = { alive: true, carved: false, riding: false, inside: false, needsRepair: false, dentCount: 0, hoodDamage: 0, chunkCount: 0 }
            return { scenario: sc, ok: true }
          },
        },
      })
      await wb.load({ type: 'vehicle', id: 'suv' })
      rafCount = 0
      const r1 = await wb.stageShot({ env: 'podium', scenario: 'pristine', light: 'nfs-white', preset: 'three-quarter' })
      assert.equal(envCalls, 0, 'skips redundant setEnvironment when already in podium')
      assert.equal(scenarioCalls.length, 0, 'skips redundant stageScenario(pristine) on fresh pristine vehicle')
      assert.equal(r1.staged.skippedPristine, true)
      assert.equal(rafCount, 2, 'performs exactly ONE final nextFrames(2) settle')

      // Transition to night-front (lamps on, no damage) -> resetting back to pristine MUST NOT be skipped!
      await wb.stageShot({ env: 'podium', scenario: 'night-front', preset: 'three-quarter' })
      assert.deepEqual(scenarioCalls, ['night-front'])
      const rAfterNight = await wb.stageShot({ env: 'podium', scenario: 'pristine', light: 'nfs-white', preset: 'three-quarter' })
      assert.deepEqual(scenarioCalls, ['night-front', 'pristine'], 'pristine after night-front is never skipped')
      assert.equal(rAfterNight.staged.skippedPristine, false)

      // Transition to wreck -> resetting back to pristine MUST NOT be skipped!
      await wb.stageShot({ env: 'podium', scenario: 'wreck', preset: 'three-quarter' })
      const rAfterWreck = await wb.stageShot({ env: 'podium', scenario: 'pristine', preset: 'three-quarter' })
      assert.deepEqual(scenarioCalls, ['night-front', 'pristine', 'wreck', 'pristine'], 'pristine after wreck is never skipped')
      assert.equal(rAfterWreck.staged.skippedPristine, false)
    } finally {
      globalThis.requestAnimationFrame = prevRaf
    }
    console.log('  ok   batched stageShot skips redundant env/pristine and never skips reset after night/wreck')
  }

  // ── 13. decodeRuns inverse + --hero-only SHA-256 identity parity ──
  {
    const sample = Uint16Array.from([0, 0, 12, 12, 12, 3081, 0, 1676, 1676])
    const enc = encodeRuns(sample)
    assert.deepEqual([...decodeRuns(enc, sample.length)], [...sample], 'decodeRuns is exact inverse of encodeRuns')

    if (existsSync(DEFAULT_HERO_GLB)) {
      const heroDir = join(tmp, 'hero-only-parity')
      mkdirSync(heroDir, { recursive: true })
      const suvOpts = {
        glbPath: DEFAULT_HERO_GLB,
        id: 'suv',
        name: 'Richter K3',
        kind: 'car',
        long: 184,
        hero: true,
        fitTall: 0.357,
        fitWide: 0.4013,
        bilateralIters: 5,
        panoramicRoof: false,
        tail: 'loop',
        cabin: 'suv',
        colours: ['white', 'black', 'green', 'beige', 'navy'],
        cache: true,
        outDir: heroDir,
      }
      const full = bakeGlbToCar(suvOpts)
      writeBakedCar(heroDir, 'suv', full.record, { heroBytes: full.heroBytes })
      const fullSha = createHash('sha256').update(full.heroBytes).digest('hex')

      const repack = bakeGlbToCar({ ...suvOpts, heroOnly: true })
      assert.equal(repack.stats.heroOnly, true, '--hero-only takes fast repack path when suv.json exists')
      assert.equal(repack.stats.cacheHit, true, '--hero-only hits Stage-1 hero geometry cache')
      const repackSha = createHash('sha256').update(repack.heroBytes).digest('hex')
      assert.equal(repackSha, fullSha, '--hero-only produces byte-for-byte identical .hms SHA-256')
      assert.deepEqual(repack.record.heroCharts, full.record.heroCharts, '--hero-only preserves identical heroCharts')
      assert.deepEqual(repack.record.heroWheels, full.record.heroWheels, '--hero-only preserves identical heroWheels')
      console.log(`  ok   --hero-only SHA-256 identity parity (${repackSha.slice(0, 12)}..., full=${full.stats.ms}ms, heroOnly=${repack.stats.ms}ms)`)
    } else {
      console.log('  ok   decodeRuns round-trip verified (skipping Richter GLB --hero-only parity; GLB absent)')
    }
  }

  // ── 14. Expanded focal ROI crops (headlight-l, grille, taillight-l) + --refs ref-compare.png generator ──
  {
    const frontRois = resolveShotRoiCrops('suv', 'podium-white-front', 1280, 720).map((r) => r.roi)
    assert.ok(frontRois.includes('headlight-l'), 'podium-white-front includes headlight-l crop')
    assert.ok(frontRois.includes('grille'), 'podium-white-front includes grille crop')
    assert.ok(frontRois.includes('front-bumper'), 'podium-white-front includes front-bumper crop')
    const frontBumper = resolveShotRoiCrops('suv', 'podium-white-front', 1280, 720).find((r) => r.roi === 'front-bumper')
    assert.ok(frontBumper.y <= 350 && frontBumper.y + frontBumper.h >= 600, 'front-bumper encompasses full headlights + grille without slicing')
    const hl3qRois = resolveShotRoiCrops('suv', 'podium-headlight', 1280, 720).map((r) => r.roi)
    assert.ok(hl3qRois.includes('headlight-l-3q'), 'podium-headlight includes headlight-l-3q crop')
    const rearRois = resolveShotRoiCrops('suv', 'podium-white-rear', 1280, 720).map((r) => r.roi)
    assert.ok(rearRois.includes('taillight-l'), 'podium-white-rear includes taillight-l crop')

    const parsedRefs = parseWorkbenchArgs(['run', 'richter-all', '--crops', '--refs', join(tmp, 'refs')])
    assert.equal(parsedRefs.cmd, 'run')
    assert.equal(parsedRefs.flag('refs'), join(tmp, 'refs'), '--refs parses directory value cleanly')
    assert.match(formatUsage(), /--refs <dir>/, 'usage documents --refs <dir>')

    const refDir = join(tmp, 'mock-refs')
    const outDir = join(tmp, 'mock-out')
    const cropsDir = join(outDir, 'crops')
    mkdirSync(refDir, { recursive: true })
    mkdirSync(cropsDir, { recursive: true })
    const makeSolidPng = (w, h, rgba) => {
      const data = new Uint8Array(w * h * 4)
      for (let i = 0; i < w * h; i++) data.set(rgba, i * 4)
      return writePng(w, h, data)
    }
    writeFileSync(join(refDir, 'front-ref.png'), makeSolidPng(80, 45, [220, 40, 40, 255]))
    writeFileSync(join(refDir, 'hl-ref.png'), makeSolidPng(60, 40, [40, 220, 40, 255]))
    writeFileSync(join(refDir, 'manifest.json'), JSON.stringify({
      vehicle: 'suv',
      refs: {
        'podium-white-front': 'front-ref.png',
        'headlight-l': { primary: 'hl-ref.png' },
        'missing-shot': 'front-ref.png',
      },
    }))
    writeFileSync(join(outDir, 'podium-white-front.png'), makeSolidPng(160, 90, [40, 40, 220, 255]))
    writeFileSync(join(cropsDir, 'headlight-l.png'), makeSolidPng(120, 80, [220, 220, 40, 255]))

    const fitted = fitImageIntoBoxRgba({ width: 80, height: 40, data: new Uint8Array(80 * 40 * 4).fill(200) }, 100, 100)
    assert.equal(fitted.width, 100)
    assert.equal(fitted.height, 100)
    const cmp = generateRefCompareFromDir(refDir, outDir, cropsDir)
    assert.equal(cmp.pairs.length, 2, 'pairs both full shot and 4x crop while skipping missing shot')
    assert.ok(cmp.path && existsSync(cmp.path), 'writes crops/ref-compare.png')
    const decodedSheet = readPng(readFileSync(cmp.path))
    assert.ok(decodedSheet.width > 1280 && decodedSheet.height > 720, `2-column ref-compare sheet has valid dimensions (${decodedSheet.width}x${decodedSheet.height})`)
    const manualSheet = buildRefCompareRgba([{
      name: 'test',
      refImg: decodeImageFileRgba(join(refDir, 'front-ref.png')),
      renderedImg: readPng(readFileSync(join(outDir, 'podium-white-front.png'))),
    }], { cellW: 160, cellH: 90 })
    assert.ok(manualSheet && manualSheet.width > 320 && manualSheet.height > 90)
    console.log(`  ok   expanded focal ROI crops + --refs ref-compare.png generator (${decodedSheet.width}x${decodedSheet.height}, ${cmp.pairs.length} pairs)`)
  }

  {
    // A shot must wear the paint it asked for: an environment switch that reloaded the patrol from its load-time
    // spec staged its livery (variant 0) for `podium-white-3q` (#584).
    const asset = { variants: ['patrol', 'black', 'white'], variant: 0 }
    assert.throws(() => assertStagedVariant(asset, 'white'), /staged variant "patrol", asked for "white"/)
    assert.throws(() => assertStagedVariant(asset, 'teal'), /unknown variant "teal"/)
    assert.doesNotThrow(() => assertStagedVariant({ ...asset, variant: 2 }, 'white'))
    assert.doesNotThrow(() => assertStagedVariant({ ...asset, variant: 2 }, 2))
    assert.doesNotThrow(() => assertStagedVariant(asset, undefined))
    // A named paint the staged asset cannot show fails loudly: no variants, an index past them, or no asset at all.
    assert.throws(() => assertStagedVariant({ variants: [], variant: 0 }, 'white'), /has no paint variants/)
    assert.throws(() => assertStagedVariant({ variant: 0 }, 'white'), /has no paint variants/)
    assert.throws(() => assertStagedVariant(asset, 3), /unknown variant 3/)
    assert.throws(() => assertStagedVariant(asset, -1), /unknown variant -1/)
    assert.throws(() => assertStagedVariant(asset, 1.5), /unknown variant 1.5/)
    assert.throws(() => assertStagedVariant(null, 'white'), /no staged asset/)
    assert.doesNotThrow(() => assertStagedVariant(null, undefined))
    console.log('  ok   assertStagedVariant (a shot wears the paint it asked for)')

    // A custom asset baked in a hero's style takes that hero's shape and paints, but is not that hero (serve.mjs).
    const suvStyle = bakeDefaults('my-suv', 'suv')
    assert.deepEqual([suvStyle.fitTall, suvStyle.fitWide, suvStyle.bilateralIters, suvStyle.tail, suvStyle.cabin], [0.357, 0.4013, 5, 'loop', 'suv'])
    assert.ok(suvStyle.colours.includes('beige') && !('hero' in suvStyle) && !('name' in suvStyle))
    assert.equal(bakeDefaults('suv', 'saloon').name, 'Richter K3', 'a hero id keeps its own entry')
    assert.equal(bakeDefaults('my-patrol', 'patrol').handling, 'patrol')
    assert.deepEqual([bakeDefaults('my-saloon', 'saloon').cabin, bakeDefaults('my-saloon', 'saloon').bilateralIters], ['saloon', 3])
    assert.deepEqual(bakeDefaults('thing', 'thing'), {})
    console.log('  ok   bakeDefaults (a workbench bake inherits its style)')
  }

  {
    // Stale-daemon detection: page sources of every served kind and the daemon's own code are tracked.
    const root = join(tmp, 'mtime-engine')
    const pageDir = join(root, 'page')
    mkdirSync(join(pageDir, 'sub'), { recursive: true })
    mkdirSync(join(root, 'sf', 'cars'), { recursive: true })
    const stamp = (file, sec) => { writeFileSync(file, 'x'); utimesSync(file, sec, sec) }
    stamp(join(pageDir, 'a.ts'), 1000)
    stamp(join(pageDir, 'notes.txt'), 9000)
    assert.equal(latestPageSourceMtimeMs(pageDir), 1_000_000, 'ignores non-source files')
    for (const [name, sec] of [['sub/b.mjs', 2000], ['c.js', 3000], ['sub/core.wasm', 4000], ['x.html', 5000], ['y.css', 6000]]) {
      stamp(join(pageDir, name), sec)
      assert.equal(latestPageSourceMtimeMs(pageDir), sec * 1000, `${name} counts as a page source`)
    }
    stamp(join(root, 'serve.mjs'), 100)
    stamp(join(root, 'sf', 'workbench.mjs'), 200)
    stamp(join(root, 'sf', 'workbench-suites.mjs'), 300)
    stamp(join(root, 'sf', 'notes.md'), 9999)
    stamp(join(root, 'sf', 'cars.json'), 9999)
    stamp(join(root, 'sf', 'cars', 'notes.md'), 9999)
    assert.equal(latestDaemonSourceMtimeMs(root), 300_000, 'tracks workbench*.mjs and ignores non-module sf files')
    stamp(join(root, 'serve.mjs'), 400)
    assert.equal(latestDaemonSourceMtimeMs(root), 400_000, 'serve.mjs edits mark the daemon stale')
    stamp(join(root, 'sf', 'workbench.mjs'), 500)
    assert.equal(latestDaemonSourceMtimeMs(root), 500_000, 'workbench.mjs edits mark the daemon stale')
    // The daemon bakes in-process with the bake modules it imported once: editing one must restart it (#584).
    stamp(join(root, 'sf', 'hero-atlas.mjs'), 600)
    assert.equal(latestDaemonSourceMtimeMs(root), 600_000, 'hero-atlas.mjs edits mark the daemon stale')
    stamp(join(root, 'sf', 'bake-mesh.mjs'), 700)
    assert.equal(latestDaemonSourceMtimeMs(root), 700_000, 'bake-mesh.mjs edits mark the daemon stale')
    stamp(join(root, 'sf', 'cars', 'patrol-cuts.mjs'), 800)
    assert.equal(latestDaemonSourceMtimeMs(root), 800_000, 'a car cut spec (sf/cars/*.mjs) edit marks the daemon stale')
    assert.equal(daemonCodeStale({ daemonSourceMtime: 700_000 }, root), true, 'a daemon older than a cut spec edit bakes old code')
    assert.equal(daemonCodeStale({ daemonSourceMtime: 800_000 }, root), false, 'a daemon started after it does not')
    assert.equal(latestDaemonSourceMtimeMs(join(tmp, 'no-such-engine')), 0, 'missing sources read as 0')
    assert.ok(latestDaemonSourceMtimeMs() > 0 && latestPageSourceMtimeMs() > 0, 'real engine sources are found')
    console.log('  ok   latestPageSourceMtimeMs (.ts/.mjs/.js/.wasm/.html/.css) + latestDaemonSourceMtimeMs (serve.mjs, sf/*.mjs, sf/cars/*.mjs)')
  }

  {
    // The bake CLI waits for the server's bake however long it runs, so a `flock` around it holds until the bake ends
    // (#584: `fetch` gave up after 300 s while the server kept baking and the lock went to the next heavy step).
    const server = createServer((req, res) => {
      if (req.url === '/workbench/bake') {
        let body = ''
        req.on('data', (c) => { body += c })
        req.on('end', () => setTimeout(() => res.end(JSON.stringify({ ok: true, id: JSON.parse(body).id, slow: true })), 600))
      } else res.end(JSON.stringify({ ok: true, bake: { running: false, id: 'steiner', ended: Date.now(), ok: true, result: { ok: true, recovered: true } } }))
    })
    await new Promise((r) => server.listen(0, '127.0.0.1', r))
    const base = `http://127.0.0.1:${server.address().port}`
    try {
      const slow = await bakeThroughDaemon(base, { id: 'steiner' })
      assert.deepEqual(slow, { ok: true, id: 'steiner', slow: true }, 'a slow bake is waited for')
      // A dropped connection mid-bake: the CLI asks how the server's bake ended instead of giving up.
      let posts = 0
      const dropPost = (url, opts) => (opts?.method === 'POST' ? (posts++, Promise.reject(new Error('socket hang up'))) : requestNoTimeout(url, opts))
      const recovered = await bakeThroughDaemon(base, { id: 'steiner' }, { request: dropPost, log: () => {} })
      assert.equal(posts, 1)
      assert.deepEqual(recovered, { ok: true, recovered: true }, 'a dropped bake request recovers the server result')
      await assert.rejects(bakeThroughDaemon(base, { id: 'other' }, { request: dropPost, log: () => {} }), /no finished bake of "other"/)
    } finally {
      server.close()
    }
    // A fresh worktree has no core.wasm: the failure says what to run (it was a bare `wasmBakeMesh failed`).
    assert.match(describeCoreFailure('wasmBakeMesh', { mode: 'ts', error: 'ENOENT core.wasm' }), /npm --prefix engine run core/)
    assert.match(describeCoreFailure('wasmBakeMesh', { mode: 'wasm', error: null }, ''), /rejected the mesh \(no triangles/)
    assert.match(describeCoreFailure('wasmBakeMesh', { mode: 'wasm', error: null }, 'mesh is too large: 1 vertices'), /rejected the mesh: mesh is too large/)
    for (const file of ['bake-mesh.mjs', 'source-fair.mjs', 'generate-car-glb.mjs', 'hero-mask-draft.mjs']) {
      const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'sf', file), 'utf8')
      assert.ok(!/new Error\(['`]wasmBakeMesh failed/.test(src), `${file} throws describeCoreFailure, not a bare wasmBakeMesh failed`)
    }
    console.log('  ok   bake CLI waits out a slow bake, recovers a dropped one, and a missing core.wasm says what to run')
  }

  {
    // The lamp gate (#584) reads amber off a headlamp crop for a car whose lamps draw none.
    const { amberShare, amberGate, amberOver, MAX_AMBER_SHARE } = await import('../sf/lamp-look.mjs')
    const image = (colour, share) => {
      const width = 100, height = 100, data = new Uint8Array(width * height * 4)
      for (let i = 0; i < width * height; i++) data.set(i < share * width * height ? colour : [12, 13, 16, 255], i * 4)
      return { width, height, data }
    }
    // The brow the steiner drew (sRGB about 255, 140, 40), then tail red and white running light, which are not amber.
    assert.equal(amberShare(image([255, 140, 40, 255], 0.01)), 0.01)
    assert.equal(amberShare(image([230, 30, 20, 255], 0.2)), 0)
    assert.equal(amberShare(image([245, 248, 255, 255], 0.2)), 0)
    assert.ok(amberOver(amberGate('steiner', 'headlight-l', image([255, 140, 40, 255], 0.013))), 'an amber crop is a result over the limit, not a throw')
    assert.ok(!amberOver(amberGate('steiner', 'headlight-l', image([245, 248, 255, 255], 0.2))) && amberGate('steiner', 'headlight-l', image([245, 248, 255, 255], 0.2)) <= MAX_AMBER_SHARE)
    // The Richter's brow is its own; other crops are not read.
    assert.equal(amberGate('suv', 'headlight-l', image([255, 140, 40, 255], 0.05)), null)
    assert.equal(amberGate('steiner', 'wheel-corner', image([255, 140, 40, 255], 0.05)), null)
    console.log('  ok   the lamp gate reports an amber headlamp crop (without throwing) on a car whose lamps draw none')
  }

  {
    // #584: Colab's Node 22 has no Math.f16round and crashed the bake minutes in; the bake refuses first instead.
    assert.equal(BAKE_NODE_MAJOR, 24)
    assert.match(bakeNodeProblem('22.23.4', null), /needs Node 24 or newer.*Node 22\.23\.4/)
    assert.match(bakeNodeProblem('24.0.0', null), /needs Node 24/)
    assert.equal(bakeNodeProblem('26.12.0', Math.fround), null)
    const old = spawnSync(process.execPath, ['--import', 'data:text/javascript,delete Math.f16round', join(engineRoot, 'sf', 'workbench.mjs'), 'bake', join(tmp, 'missing.glb'), '--id', 'rove'], { cwd: engineRoot, encoding: 'utf8' })
    assert.notEqual(old.status, 0)
    assert.match(old.stderr, /workbench bake needs Node 24 or newer/)
    console.log('  ok   bake refuses a Node without Math.f16round before it reads anything')
  }

  {
    // A seat shot sees with its own preset's lens, never the one the last shot left: after a 62-degree side-glass shot,
    // the next car's seat frame came out narrower and read as a moved eye (#584, the Polygon's driver-seat frame).
    globalThis.requestAnimationFrame ??= (f) => setImmediate(() => f(0))
    const { createAssetWorkbench } = await import('../page/workbench.ts')
    let fov = 75
    const host = { pieces: {}, pose: { x: 0, y: 0, z: 0, yaw: 0, pitch: 0 }, getFov: () => fov, setFov: (v) => { fov = v } }
    const wb = createAssetWorkbench(host)
    const handle = { type: 'seated', id: 'seated', variant: 0, variants: [], origin: [0, 0, 0], yaw: 0, boundsM: [4, 1.5, 2], inspectPieces: () => [], dispose() {} }
    wb.registerAdapter({
      type: 'seated',
      load: async () => handle,
      presets: () => [{ name: 'side-glass', offset: [0, 16, 20], lookOffset: [0, 0, 0], fov: 62 }, { name: 'seat', offset: [0, 0, -20], lookOffset: [0, 0, 20], fov: 68, seat: true }],
      actions: { enterSeat: async () => ({ ok: true, inside: true }) },
    })
    await wb.load({ type: 'seated', data: {} })
    await wb.setCamera('side-glass')
    assert.equal(fov, 62)
    await wb.setCamera('seat')
    assert.equal(fov, 68, 'a seat shot takes its own lens, not the one the shot before it left')
    console.log('  ok   a seat shot sees with its own lens, whatever shot came before')
  }

  console.log('workbench-tooling: ok')
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
