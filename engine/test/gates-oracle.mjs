// CPU checks for the output gates' spine (#584, engine/sf/gates/): the scorecard runner (statuses, exit codes, a gate
// that throws or has no input is unmeasured), the two folded-in gates (lamp amber, oracle crumple), and the checks that
// read the diff oracle's planes, each on a synthetic capture with and without its fault. No GPU.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { writePng } from '../sf/detail.mjs'
import { GATES } from '../sf/gates/index.mjs'
import { runGate, runGates, scorecardExit, scorecardText, writeScorecard } from '../sf/gates/run.mjs'
import { clearOracleShots } from '../sf/gates/oracle-shots.mjs'
import { gate as lampAmber } from '../sf/gates/lamp-amber.mjs'
import { gate as oracleCrumple } from '../sf/gates/oracle-crumple.mjs'
import { gate as oracleGrillePaint, MAX_GRILLE_PAINT_PX } from '../sf/gates/oracle-grille-paint.mjs'
import { MAX_AMBER_SHARE } from '../sf/lamp-look.mjs'
import { encodeCapture, GRILLE_INTAKE_SUBROLE, LAYER, SMOOTHNESS_DEFAULTS } from '../sf/oracle-diff.mjs'

const ok = (name) => console.log(`  ok   ${name}`)
const tmp = mkdtempSync(join(tmpdir(), 'gates-oracle-'))
process.on('exit', () => rmSync(tmp, { recursive: true, force: true }))

// ── The index ──
{
  assert.ok(GATES.length >= 2)
  const ids = new Set()
  for (const g of GATES) {
    assert.match(g.id, /^[a-z0-9-]+$/, `gate id ${g.id}`)
    assert.ok(!ids.has(g.id), `gate id ${g.id} is listed twice`)
    ids.add(g.id)
    assert.ok(['bake', 'capture', 'oracle'].includes(g.reads), `${g.id} reads ${g.reads}`)
    assert.ok(Array.isArray(g.defects) && g.defects.length, `${g.id} names its defects`)
    assert.equal(typeof g.run, 'function')
    assert.equal(typeof g.blocking, 'boolean', `${g.id} says whether it is blocking`)
  }
  assert.equal(GATES.length, 13, 'one import line per gate module')
  ok(`index lists ${GATES.length} gates, each with an id, defects, reads, blocking and run`)
}

// ── The runner ──
{
  const ctx = { id: 'x', bakeDir: null, captureDir: '/nowhere', oracleDir: null }
  const fake = (reads, run) => ({ id: `fake-${reads}`, defects: ['Z1'], reads, run })
  assert.equal((await runGate(fake('oracle', () => ({ status: 'pass' })), ctx)).status, 'unmeasured', 'no oracle dir is unmeasured')
  assert.match((await runGate(fake('oracle', () => ({ status: 'pass' })), ctx)).note, /no --oracle directory/)
  const threw = await runGate(fake('capture', () => { throw new Error('boom') }), ctx)
  assert.equal(threw.status, 'unmeasured'); assert.match(threw.note, /threw: boom/)
  assert.equal((await runGate(fake('capture', () => ({ status: 'ok' })), ctx)).status, 'unmeasured', 'an unknown status is unmeasured')
  assert.equal((await runGate(fake('capture', () => undefined), ctx)).status, 'unmeasured', 'no result is unmeasured')
  assert.equal((await runGate(fake('capture', () => ({ status: 'n/a' })), ctx)).status, 'unmeasured', 'n/a needs a reason')
  assert.equal((await runGate(fake('capture', () => ({ status: 'n/a', note: 'why' })), ctx)).status, 'n/a')
  assert.equal((await runGate(fake('elsewhere', () => ({ status: 'pass' })), ctx)).status, 'unmeasured')
  const passed = await runGate(fake('capture', () => ({ status: 'pass', measure: 0.1, limit: 0.2 })), ctx)
  assert.deepEqual([passed.status, passed.measure, passed.limit, passed.defects], ['pass', 0.1, 0.2, ['Z1']])
  const r = (status) => ({ status })
  assert.equal(scorecardExit([r('pass'), r('n/a')]), 0)
  assert.equal(scorecardExit([r('pass'), r('unmeasured')]), 0, 'unmeasured never fails a run')
  assert.equal(scorecardExit([{ status: 'unmeasured', blocking: true }, { status: 'n/a', blocking: true }]), 0, 'nor does n/a, even on a blocking gate')
  assert.equal(scorecardExit([{ status: 'unmeasured', blocking: true }, { status: 'fail', blocking: true }]), 1, 'a blocking fail fails beside an unmeasured')
  assert.equal(scorecardExit([]), 0)
  const card = await runGates({ id: 'x', captureDir: tmp, gates: [{ ...fake('capture', () => ({ status: 'fail', measure: 3, limit: 1, where: '/a.png' })), blocking: true }, fake('oracle', () => ({ status: 'pass' }))] })
  assert.equal(card.exit, 1)
  assert.deepEqual(card.counts, { pass: 0, fail: 1, unmeasured: 1, 'n/a': 0 })
  const paths = writeScorecard(join(tmp, 'card'), card)
  assert.equal(JSON.parse(readFileSync(paths.json, 'utf8')).exit, 1)
  const text = readFileSync(paths.text, 'utf8')
  assert.match(text, /FAIL\s+fake-capture\s+Z1\s+3\s+1/); assert.match(text, /-> \/a\.png/); assert.match(text, /0 pass, 1 fail \(1 blocking\), 1 unmeasured, 0 n\/a; exit 1/)
  assert.equal(scorecardText(card), text)
  ok('runner: missing input, a throw, a bad or bare status are unmeasured; exit 1 on a blocking fail, 0 on unmeasured; scorecard files')
}

// ── Blocking and report-only (the exit code a `-all` run takes from the scorecard) ──
{
  const fail = (blocking) => ({ id: `fail-${blocking}`, defects: ['Z1'], reads: 'capture', ...(blocking === undefined ? {} : { blocking }), run: () => ({ status: 'fail', measure: 3, limit: 1, where: '/a.png' }) })
  const pass = { id: 'ok', defects: ['Z1'], reads: 'capture', blocking: true, run: () => ({ status: 'pass' }) }
  const unmeasured = { id: 'none', defects: ['Z1'], reads: 'bake', blocking: true, run: () => ({ status: 'pass' }) }
  const run = (gates, opts = {}) => runGates({ id: 'x', captureDir: tmp, gates, ...opts })
  const reportOnly = await run([pass, fail(false), unmeasured])
  assert.equal(reportOnly.exit, 0, 'a failing report-only gate exits 0')
  assert.equal(reportOnly.counts.fail, 1, 'it is still printed and counted as a fail')
  assert.match(scorecardText(reportOnly), /fail \(report\)\s+fail-false/); assert.match(scorecardText(reportOnly), /1 fail \(0 blocking\)/)
  assert.equal((await run([pass, fail(true)])).exit, 1, 'a failing blocking gate exits 1')
  assert.equal((await run([pass, fail(undefined)])).exit, 0, 'a gate that does not say is report-only')
  assert.equal((await run([pass, fail(false)], { strict: true })).exit, 1, '--strict makes every fail count')
  assert.equal((await run([pass, unmeasured], { strict: true })).exit, 0, 'unmeasured still never fails')
  assert.equal(reportOnly.gates.find((g) => g.id === 'fail-false').blocking, false)
  // The real command: an amber headlamp crop fails the blocking lamp-amber gate (exit 1); with no crop it is unmeasured (exit 0).
  const { spawnSync } = await import('node:child_process')
  const { mkdirSync, writeFileSync } = await import('node:fs')
  const { writePng } = await import('../sf/detail.mjs')
  const dir = join(tmp, 'cli'); mkdirSync(join(dir, 'crops'), { recursive: true })
  const cli = (...a) => spawnSync(process.execPath, [new URL('../sf/gates/run.mjs', import.meta.url).pathname, 'patrol', '--only', 'lamp-amber', '--capture', dir, '--out', join(tmp, 'cli-out'), ...a], { encoding: 'utf8' })
  assert.equal(cli().status, 0, `no crop: unmeasured, exit 0 (${cli().stderr})`)
  const amber = new Uint8Array(40 * 40 * 4); for (let i = 0; i < 1600; i++) amber.set(i < 40 ? [240, 150, 20, 255] : [30, 30, 34, 255], i * 4)
  writeFileSync(join(dir, 'crops', 'headlight-l.png'), writePng(40, 40, amber))
  const failing = cli()
  assert.equal(failing.status, 1, failing.stdout + failing.stderr); assert.match(failing.stdout, /FAIL\s+lamp-amber/)
  ok('blocking: a failing report-only gate exits 0, a failing blocking gate exits 1, --strict counts every fail, unmeasured never fails; the CLI agrees')
}

// ── Lamp amber (folded in from sf/lamp-look.mjs) ──
{
  const crop = (amberPx, total = 100 * 100) => {
    const data = new Uint8Array(total * 4)
    for (let i = 0; i < total; i++) data.set(i < amberPx ? [240, 150, 20, 255] : [30, 30, 34, 255], i * 4)
    return writePng(100, 100, data)
  }
  const dir = join(tmp, 'lamp'), crops = join(dir, 'crops')
  mkdirSync(crops, { recursive: true })
  assert.equal((await lampAmber.run({ id: 'patrol', captureDir: dir })).status, 'unmeasured', 'no crop is unmeasured')
  writeFileSync(join(crops, 'headlight-l.png'), crop(10)) // 0.1%
  const clean = await lampAmber.run({ id: 'patrol', captureDir: dir })
  assert.deepEqual([clean.status, clean.measure, clean.limit], ['pass', 0.001, MAX_AMBER_SHARE])
  writeFileSync(join(crops, 'headlight-l-3q.png'), crop(98)) // the old patrol's 3q crop read 0.98%
  const amber = await lampAmber.run({ id: 'patrol', captureDir: dir })
  assert.equal(amber.status, 'fail'); assert.equal(amber.measure, 0.0098); assert.match(amber.where, /headlight-l-3q\.png$/)
  assert.equal((await lampAmber.run({ id: 'suv', captureDir: dir })).status, 'n/a', 'the Richter K3 has an amber brow')
  ok('lamp-amber: unmeasured with no crop, passes 0.1%, fails 0.98% with the crop as where, n/a on an amber-lamp car')
}

// ── Oracle crumple (folded in from surfaceSmoothness) ──
{
  const dir = join(tmp, 'crumple')
  mkdirSync(dir, { recursive: true })
  clearOracleShots()
  assert.equal((await oracleCrumple.run({ oracleDir: dir })).status, 'unmeasured')
  const shot = (name, fine, raw = 0.04) => ({ shot: name, beauty: `${name}.png`, overlays: { zebra: `${name}.zebra.png` }, smoothness: { baked: { fine }, raw: { fine: raw } } })
  writeFileSync(join(dir, 'defects.json'), JSON.stringify({ shots: [shot('a', 0.05), shot('b', 0.12)] }))
  clearOracleShots()
  const pass = await oracleCrumple.run({ oracleDir: dir })
  assert.deepEqual([pass.status, pass.measure, pass.limit], ['pass', 0.12, SMOOTHNESS_DEFAULTS.maxCrumple])
  writeFileSync(join(dir, 'defects.json'), JSON.stringify({ shots: [shot('a', 0.05), shot('b', 0.31)] }))
  clearOracleShots()
  const fail = await oracleCrumple.run({ oracleDir: dir })
  assert.deepEqual([fail.status, fail.measure, fail.where], ['fail', 0.31, 'b.zebra.png'])
  writeFileSync(join(dir, 'defects.json'), JSON.stringify({ shots: [shot('a', 0.05, 0.397), shot('b', 0.04)] }))
  clearOracleShots()
  const source = await oracleCrumple.run({ oracleDir: dir })
  assert.deepEqual([source.status, source.measure], ['fail', 0.397]); assert.match(source.note, /\(a, source\)/)
  ok('oracle-crumple: unmeasured with no defects.json, passes 0.12, fails 0.31 on the bake and 0.397 on the source')
}

// ── Oracle grille paint (M2, m2) on a synthetic capture ──
// 96x64 at ss 1: white paint all over, a dark trim band along the bottom, a grille backing (GRILLE_INTAKE trim) at
// x 28-67, y 20-35. The source is dark down to y 40 under the grille: the clean bake draws trim there, the faulty one
// draws a 30x4 paint tab (120 px, the patrol's white tabs in small).
function grilleCapture(tab, tabRaw = 35) {
  const W = 96, H = 64, N = W * H
  const planes = {
    bakedLayer: new Uint8Array(N), bakedAlbedo: new Uint8Array(N * 3), bakedNormal: new Int8Array(N * 3), bakedDepth: new Float32Array(N).fill(0.5),
    rawAlbedo: new Uint8Array(N * 3), rawNormal: new Int8Array(N * 3), rawWheel: new Uint8Array(N), rawDepth: new Float32Array(N).fill(0.5),
    bakedTags: new Uint8Array(N * 4),
  }
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const p = y * W + x
    const grille = x >= 28 && x < 68 && y >= 20 && y < 36, under = x >= 28 && x < 68 && y >= 36 && y < 40, band = y >= 56
    const paintTab = tab && under && x >= 33 && x < 63
    const layer = grille || band || (under && !paintTab) ? LAYER.TRIM_MATTE : LAYER.BODY_PAINT
    planes.bakedLayer[p] = layer
    planes.bakedTags.set([layer, 0, grille ? GRILLE_INTAKE_SUBROLE : 0, 1], p * 4)
    planes.bakedAlbedo.fill(layer === LAYER.BODY_PAINT ? 230 : 30, p * 3, p * 3 + 3)
    planes.rawAlbedo.fill(paintTab ? tabRaw : (grille || under || band ? 35 : 215), p * 3, p * 3 + 3)
    planes.bakedNormal[p * 3 + 2] = 127; planes.rawNormal[p * 3 + 2] = 127
  }
  return encodeCapture({ width: W, height: H, ss: 1, near: 1, far: 1000, cellScale: 1 }, planes)
}
{
  for (const [name, tab, want] of [['clean', false, 'pass'], ['tab', true, 'fail']]) {
    const dir = join(tmp, `grille-${name}`)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'defects.json'), JSON.stringify({ top: 8, shots: [{ shot: 'podium-white-front' }] }))
    writeFileSync(join(dir, 'podium-white-front.capture.bin'), grilleCapture(tab))
    clearOracleShots()
    const r = await oracleGrillePaint.run({ oracleDir: dir })
    assert.equal(r.status, want, `${name}: ${JSON.stringify(r)}`)
    assert.equal(r.limit, MAX_GRILLE_PAINT_PX)
    if (tab) { assert.ok(r.measure >= 110 && r.measure <= 120, String(r.measure)); // 1 px misregistration forgiven at the tab's ends
      assert.match(r.where, /podium-white-front\.albedo\.png$/) } else assert.equal(r.measure, 0)
  }
  const dir = join(tmp, 'grille-shaded-paint')
  mkdirSync(dir, { recursive: true })
  // Shaded white/silver paint (rawAlbedo=150 -> luma 0.59 >= MAX_DARK_TRIM_LUMA) under a grille must not fail as dark trim.
  writeFileSync(join(dir, 'defects.json'), JSON.stringify({ top: 8, shots: [{ shot: 'podium-white-front' }] }))
  writeFileSync(join(dir, 'podium-white-front.capture.bin'), grilleCapture(true, 150))
  clearOracleShots()
  const rs = await oracleGrillePaint.run({ oracleDir: dir })
  assert.equal(rs.status, 'pass', `shaded paint should pass: ${JSON.stringify(rs)}`)
  assert.equal(rs.measure, 0)
  const none = join(tmp, 'grille-none')
  mkdirSync(none, { recursive: true })
  writeFileSync(join(none, 'defects.json'), JSON.stringify({ shots: [{ shot: 'podium-white-front' }] }))
  clearOracleShots()
  assert.equal((await oracleGrillePaint.run({ oracleDir: none })).status, 'unmeasured', 'no capture.bin is unmeasured')
  ok('oracle-grille-paint: a clean grille reads 0 and passes, a 120 px paint tab under it fails, no capture is unmeasured')
}

console.log('gates-oracle: ok')
