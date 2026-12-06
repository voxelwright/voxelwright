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
import { MAX_AMBER_SHARE } from '../sf/lamp-look.mjs'
import { SMOOTHNESS_DEFAULTS } from '../sf/oracle-diff.mjs'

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
  }
  ok(`index lists ${GATES.length} gates, each with an id, defects, reads and run`)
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
  assert.equal(scorecardExit([r('pass'), r('unmeasured')]), 2)
  assert.equal(scorecardExit([r('unmeasured'), r('fail')]), 1, 'a fail outranks an unmeasured')
  assert.equal(scorecardExit([]), 0)
  const card = await runGates({ id: 'x', captureDir: tmp, gates: [fake('capture', () => ({ status: 'fail', measure: 3, limit: 1, where: '/a.png' })), fake('oracle', () => ({ status: 'pass' }))] })
  assert.equal(card.exit, 1)
  assert.deepEqual(card.counts, { pass: 0, fail: 1, unmeasured: 1, 'n/a': 0 })
  const paths = writeScorecard(join(tmp, 'card'), card)
  assert.equal(JSON.parse(readFileSync(paths.json, 'utf8')).exit, 1)
  const text = readFileSync(paths.text, 'utf8')
  assert.match(text, /FAIL\s+fake-capture\s+Z1\s+3\s+1/); assert.match(text, /-> \/a\.png/); assert.match(text, /0 pass, 1 fail, 1 unmeasured, 0 n\/a; exit 1/)
  assert.equal(scorecardText(card), text)
  ok('runner: missing input, a throw, a bad or bare status are unmeasured; exit 1 on fail, 2 on unmeasured; scorecard files')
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
  const shot = (name, fine) => ({ shot: name, beauty: `${name}.png`, overlays: { normal: `${name}.normal.png` }, smoothness: { baked: { fine }, raw: { fine: 0.4 } } })
  writeFileSync(join(dir, 'defects.json'), JSON.stringify({ shots: [shot('a', 0.05), shot('b', 0.12)] }))
  clearOracleShots()
  const pass = await oracleCrumple.run({ oracleDir: dir })
  assert.deepEqual([pass.status, pass.measure, pass.limit], ['pass', 0.12, SMOOTHNESS_DEFAULTS.maxCrumple])
  writeFileSync(join(dir, 'defects.json'), JSON.stringify({ shots: [shot('a', 0.05), shot('b', 0.31)] }))
  clearOracleShots()
  const fail = await oracleCrumple.run({ oracleDir: dir })
  assert.deepEqual([fail.status, fail.measure, fail.where], ['fail', 0.31, 'b.normal.png'])
  ok('oracle-crumple: unmeasured with no defects.json, passes 0.12, fails 0.31 on the baked paint')
}

console.log('gates-oracle: ok')
