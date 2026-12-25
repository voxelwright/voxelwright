import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { parseLedgerArgs, renderLedger, resolveDefaultHour } from './frame-ledger.mjs'

const ledgerScript = fileURLToPath(new URL('./frame-ledger.mjs', import.meta.url))

test('frame-ledger.mjs defines experiment("paired") exactly once', () => {
  const src = readFileSync(ledgerScript, 'utf8')
  const matches = [...src.matchAll(/\bexperiment\(\s*['"]paired['"]/g)]
  assert.equal(matches.length, 1, `expected 1 paired experiment definition, found ${matches.length}`)
})

test('renderLedger and --report save unified paired scales schema cleanly without throwing', (t) => {
  const sampleLedger = {
    schema: 'voxelwright.frame-ledger/1',
    startedAt: '2026-12-16T00:00:00.000Z',
    finishedAt: '2026-12-16T00:01:00.000Z',
    options: { hour: '14', fog: '0.1', rain: '0', reps: '3', lock: '31' },
    page: { tier: 'med', preset: 'med', devicePixelRatio: 1, userAgent: 'Chrome/158.0.0.0' },
    machine: { cpus: 'AMD Ryzen Z1 Extreme', loadavg: [0.5, 0.4, 0.3] },
    quiet: 'every GPU turn was held',
    contended: [],
    experiments: {
      paired: [
        {
          part: 'cut:sunTaps',
          at: 'embarcadero',
          scales: [0.5, 1],
          renderMP: [0.23, 0.92],
          pairs: 5,
          frames: 30,
          a: [10.2, 18.4],
          b: [9.7, 17.5],
          diff: [-0.5, -0.9],
          diffLeast: [-0.6, -1.1],
          diffMost: [-0.4, -0.7],
          perMP: -0.58,
          wrongPipeline: false,
        },
      ],
    },
  }

  const md = renderLedger(sampleLedger)
  assert.match(md, /## Paired: each part as shipped \(A\) and switched \(B\) in turn at embarcadero/)
  assert.match(md, /`cut:sunTaps`/)
  assert.doesNotMatch(md, /## Paired switches/)

  // Paired classShade row includes tiled A/B confirmation in markdown without changing columns.
  const tiledMd = renderLedger({
    ...sampleLedger,
    experiments: {
      paired: [{ ...sampleLedger.experiments.paired[0], part: 'classShade', aTiled: true, bTiled: false }],
    },
  })
  assert.match(tiledMd, /`classShade` \(tiled A=on, B=off\)/)

  // --report CLI smoke test (simulates save() markdown generation without launching Chrome)
  const dir = mkdtempSync(join(tmpdir(), 'frame-ledger-report-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const jsonPath = join(dir, 'ledger.json')
  writeFileSync(jsonPath, JSON.stringify(sampleLedger, null, 2))
  const r = spawnSync(process.execPath, [ledgerScript, '--report', jsonPath], { encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr)
  assert.ok(existsSync(join(dir, 'ledger.md')))
  assert.equal(readFileSync(join(dir, 'ledger.md'), 'utf8'), md)
})

test('renderLedger also handles historical paired savesRange ledgers without throwing', () => {
  const legacyLedger = {
    schema: 'voxelwright.frame-ledger/1',
    startedAt: '2026-12-10T00:00:00.000Z',
    options: { hour: '22', fog: '0.1', rain: '0', reps: '3', lock: '31' },
    quiet: 'shared',
    experiments: {
      paired: [
        {
          at: 'embarcadero',
          switch: 'gi',
          savesMedianMs: 1.2,
          savesRange: [0.9, 1.5],
          aMedianMs: 15.0,
          bMedianMs: 13.8,
          pairs: 6,
          loadavg: 0.8,
        },
      ],
    },
  }
  const md = renderLedger(legacyLedger)
  assert.match(md, /## Paired switches/)
  assert.match(md, /0\.9 to 1\.5/)
})

test('paired sun-dependent cuts default --hour to daylight (14) unless explicitly overridden', () => {
  assert.equal(parseLedgerArgs([]).hour, '22')
  assert.equal(parseLedgerArgs(['--paired', 'cut:normals']).hour, '22')
  assert.equal(parseLedgerArgs(['--paired', 'taa']).hour, '22')
  assert.equal(parseLedgerArgs(['--paired', 'cut:sunTaps']).hour, '14')
  assert.equal(parseLedgerArgs(['--paired', 'cut:penumbra']).hour, '14')
  assert.equal(parseLedgerArgs(['--paired', 'cut:sunTrace']).hour, '14')
  assert.equal(parseLedgerArgs(['--paired', 'cut:normals,cut:sunTaps']).hour, '14')
  assert.equal(parseLedgerArgs(['--paired', 'cut:sunTaps', '--hour', '22']).hour, '22')
  assert.equal(parseLedgerArgs(['--paired', 'cut:penumbra', '--hour', '10.5']).hour, '10.5')
  assert.equal(resolveDefaultHour({ paired: 'cut:8' }), '14')
})
