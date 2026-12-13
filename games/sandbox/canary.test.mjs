// Canary 1 CI Verification (`games/sandbox/`, #1509):
// Proves Voxelwright's Layer-1 `engine/` + Layer-2 `kits/vehicles/` build and run a standalone
// second game (10 cm destructible voxel courtyard + 1 drivable car) via `createEngine(config)` + `engine.use(...)`
// with ZERO imports from `games/voxels-world/` or `kits/open-world/`.
//
//   node --test games/sandbox/canary.test.mjs
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { buildSandbox } from './build.mjs'
import { bootSandboxGame } from './main.ts'

test('games/sandbox builds cleanly via engine/build with zero voxels-world or open-world modules', async (t) => {
  const outDir = mkdtempSync(join(tmpdir(), 'vw-sandbox-dist-'))
  t.after(() => rmSync(outDir, { recursive: true, force: true }))

  const built = await buildSandbox({ outDir })
  assert.ok(built.bundleBytes > 1000, `expected non-trivial bundle, got ${built.bundleBytes} bytes`)
  assert.ok(existsSync(join(outDir, built.bundleFile)), `bundle missing at ${built.bundleFile}`)
  assert.ok(existsSync(join(outDir, 'index.html')), 'rewritten index.html missing')

  const html = readFileSync(join(outDir, 'index.html'), 'utf8')
  assert.ok(html.includes(built.bundleFile), `index.html should reference ${built.bundleFile}`)

  // Belt-and-suspenders metafile boundary proof.
  assert.ok(built.inputs.some((p) => p.startsWith('engine/runtime/')), 'bundle must include engine/runtime/')
  assert.ok(built.inputs.some((p) => p.startsWith('kits/vehicles/')), 'bundle must include kits/vehicles/')
  for (const input of built.inputs) {
    assert.ok(!input.startsWith('games/voxels-world/'), `forbidden voxels-world module in sandbox bundle: ${input}`)
    assert.ok(!input.startsWith('kits/open-world/'), `forbidden open-world module in sandbox bundle: ${input}`)
  }
})

test('games/sandbox boots via createEngine + engine.use, drives a car, and destroys 10 cm courtyard voxels', async () => {
  const game = await bootSandboxGame({ fixedDt: 1 / 60 })
  try {
    assert.equal(game.engine.state, 'running')
    assert.equal(game.engine.place, null, 'standalone sandbox must boot place-free (`place: null`)')
    assert.deepEqual(game.engine.plugins, ['sandbox:courtyard', 'kit:vehicles'])

    const before = game.courtyard.snapshot()
    assert.equal(before.cellSizeM, 0.1, 'courtyard must use 10 cm voxels')
    assert.equal(before.initialSolidCells, 4800, '4 destructible 1m x 1.2m x 1m pillars at 10 cm = 4,800 cells')
    assert.equal(before.destroyedCells, 0)

    // Accelerate straight toward the +Z pillar at (0, 6.0) until impact shatters 10 cm voxels.
    game.car.setInput({ throttle: 1, brake: 0, steer: 0 })
    for (let i = 0; i < 120; i++) {
      game.engine.tick(1 / 60, (i + 1) * 16.666)
    }

    assert.ok(game.car.state.distanceM > 3.5, `expected car to drive across courtyard, moved ${game.car.state.distanceM.toFixed(2)} m`)
    assert.ok(game.car.state.impacts >= 1, 'expected car impact against destructible courtyard pillar')
    const afterCrash = game.courtyard.snapshot()
    assert.ok(afterCrash.destroyedCells > 0, `expected impact to destroy 10 cm voxels (got ${afterCrash.destroyedCells})`)
    assert.equal(afterCrash.intactSolidCells + afterCrash.destroyedCells, before.initialSolidCells)

    // Steer and trigger an explicit blast ahead to destroy additional 10 cm voxel cells.
    const destroyedBeforeBlast = afterCrash.destroyedCells
    game.car.setInput({ throttle: 0.6, brake: 0, steer: 0.5 })
    for (let i = 0; i < 30; i++) {
      game.engine.tick(1 / 60, (121 + i) * 16.666)
    }
    const extra = game.courtyard.carveSphere(5.5, 0.5, 0, 0.8)
    assert.ok(extra > 100, `expected explicit 0.8 m blast to carve >100 10 cm voxels (got ${extra})`)
    assert.equal(game.courtyard.snapshot().destroyedCells, destroyedBeforeBlast + extra)
    assert.equal(game.services.renderedFrames, 150)
  } finally {
    await game.teardown()
  }

  assert.equal(game.engine.state, 'stopped')
})
