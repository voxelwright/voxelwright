// Fast unit & integration checks for iteration-speedup tooling:
//   1. `sf/workbench.mjs` (`reload` arg parsing, URL construction, CLI help/error handling)
//      + `serve.mjs` fresh no-cache serving (`Cache-Control: no-store`, zero stale JSON/.ts cache)
//   2. `sf/cars.mjs` (`--primary-only` flag parsing, cabin extraction/reuse, missing-file fallback)
//   3. `sf/trim-guard.mjs` (`LINING_KIND` & `TRIM_KIND` exterior seam / detail-atlas leakage guard)

import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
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
  assertCleanTrimSeams,
  auditBakedCarSeams,
  checkTrimAndLiningSeams,
  LINING_KIND,
  MAT_GLASS,
  MAT_STEEL,
  TRIM_KIND,
} from '../sf/trim-guard.mjs'
import { buildReloadUrl, formatUsage, parseWorkbenchArgs } from '../sf/workbench.mjs'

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
    assert.deepEqual([...parsedLeadingFlag.wantedCars], ['suv'])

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

  console.log('workbench-tooling: ok')
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
