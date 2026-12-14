// #1665. Run from a checkout with the Wasm target and engine dependencies installed.
// node --test games/voxels-world/test/feature-cuts/compatibility.test.mjs
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { bundlePage } from '../../../../engine/sf/bundle.mjs'
import { formatUsage } from '../../../../engine/sf/workbench.mjs'
import { createWorkbenchHandler } from '../../../../engine/serve/workbench.mjs'
import { makeAssetWorkbenchExtension } from '../../../../engine/page/studio/workbench-ext.ts'
import { hasSportsExports, SportsWasm } from '../../../../engine/page/sports-court.ts'
import { createCombatTools } from '../../../../kits/combat/combat-tools.ts'
import { PlayerHealth } from '../../../../kits/combat/player-health.ts'
import { PoliceSystem } from '../../src/police.ts'
import { seesCar } from '../../places/sf/intro/act-zero.ts'

const root = fileURLToPath(new URL('../../../../engine/', import.meta.url))
const esbuild = createRequire(join(root, 'package.json'))('esbuild')
const out = mkdtempSync(join(tmpdir(), 'feature-cuts-'))
after(() => rmSync(out, { recursive: true, force: true }))

// Keep the developer core in place. Neither build writes to engine/page/core.wasm during the check.
const browser = join(out, 'browser.wasm')
const dev = join(out, 'dev.wasm')
execFileSync(process.execPath, ['core/build.mjs', '--release', '--browser', '--out', browser], { cwd: root })
execFileSync(process.execPath, ['core/build.mjs', '--fast', '--out', dev], { cwd: root })
const instantiate = async path => (await WebAssembly.instantiate(readFileSync(path), {})).instance
const lean = await instantiate(browser), full = await instantiate(dev)

test('only the developer core supplies sports and can start a tennis court', async () => {
  assert.deepEqual(Object.keys(lean.exports).filter(name => /^(sports|tennis)_/.test(name)), [])
  assert.throws(() => SportsWasm.fromInstance(lean), /missing required sports/)
  assert.ok(hasSportsExports(full.exports))
  for (const sports of [null, SportsWasm.fromInstance(full)]) {
    const tools = await createCombatTools(null, 'rgba16float', { sports, groundAt: () => 0 })
    assert.equal(tools.tennisSetup([0, 0, 0]), !!sports)
    assert.equal(tools.state().tennis.ready, !!sports)
  }
})

test('both static JS builds omit the tennis controller, including lazy chunks', async () => {
  const pages = []
  await bundlePage({ root, out, landing: true, fail: assert.fail, esbuild: {
    ...esbuild,
    async build(opts) {
      const built = await esbuild.build(opts)
      if (built.metafile) {
        const inputs = Object.keys(built.metafile.inputs)
        assert.deepEqual(inputs.filter(p => p.endsWith('/sports-court.ts')), [])
        pages.push(...Object.keys(opts.entryPoints))
      }
      return built
    },
  } })
  assert.ok(pages.includes('main') && pages.includes('landing'))
})

// The SF page assembles these adapters inside its startup closure. Check the wiring as
// well as exercising the consumers below so a page that stops supplying LOS fails here.
test('SF connects the shared ray query to both features and exposes no tennis tool', () => {
  const source = name => readFileSync(new URL(`../../places/sf/main/${name}.ts`, import.meta.url), 'utf8')
  const play = source('play-features')
  assert.match(play, /hasLos: [^]*?return losCore\.world_los\(from\[0\][^)]*\) !== 0/)
  assert.match(play, /const los = losCore\.world_los[^]*?losCore\.world_los![^]*?registerAndStart\(introFeature,[^]*?\{ los \}/)
  assert.doesNotMatch(source('tools-api'), /name:\s*['"]tennis['"]/i)
  assert.match(source('combat-spells'), /sports:\s*null/)
})

test('Studio offers load and mask editing without retired bake actions or CLI instructions', () => {
  const tools = makeAssetWorkbenchExtension().gameTools
  assert.ok(tools.some(t => t.name === 'load'))
  assert.ok(!tools.some(t => t.name === 'bake'))
  assert.ok(!('rebake' in tools.find(t => t.name === 'mask_patch').schema.properties))
  assert.doesNotMatch(formatUsage(), /^ +(?:bake |(?:run|diff-oracle) .*--bake)/m)
})

test('legacy bake requests get an explicit retirement response from the loopback router', async () => {
  const { handleWorkbenchRoute } = createWorkbenchHandler({
    workbenchOn: true, isLoopbackReq: () => true,
    send: (res, code, body) => Object.assign(res, { code, body: JSON.parse(body) }),
  })
  for (const [method, path] of [['POST', '/workbench/bake'], ['GET', '/workbench/bake/last']]) {
    const res = {}
    assert.ok(await handleWorkbenchRoute({ method }, res, new URL(path, 'http://localhost')))
    assert.equal(res.code, 410)
    assert.equal(res.body.ok, false)
    assert.match(res.body.error, /Car Factory/)
  }
})

for (const [build, core] of [['browser', lean.exports], ['developer', full.exports]]) {
  test(`${build} intro and free-roam cruisers see through glass and leaves but lose sight behind a building`, () => {
    const cruiser = { id: 1, x: 100, y: 4000, z: 100, heading: 0 }
    const player = { x: 600, y: 4000, z: 100, yaw: 0, speed: 100, driving: true, vehicleKey: 'car', indoors: false }
    const los = (...ray) => core.world_los(...ray) !== 0
    const police = new PoliceSystem({
      groundAt: () => 4000,
      hasLos: (from, to) => los(...from, ...to),
      spawnCruiser: () => cruiser,
      whereCruiser: (_, out) => { out.set([100, 4000, 100, 0, 100]); return true },
      guideCruiser() {}, setCruiserSiren() {}, removeCruiser() {},
    }, new PlayerHealth(() => {}, () => false), 1)
    police.setWantedLevel(1, [player.x, player.y, player.z])
    // One wall spans both pairs of eye heights. Use real world edits, including opening the gap again.
    for (const [name, kind, visible] of [['glass', 11, true], ['leaves', 13, true], ['water', 5, true], ['brick', 8, false], ['gap', 0, true]]) {
      const box = Int32Array.of(5, 1, 340, 342, 3990, 4020, 80, 120, kind)
      const ptr = core.edits_room(box.length)
      new Int32Array(core.memory.buffer, ptr, box.length).set(box)
      core.world_edit(-1)
      assert.equal(core.world_kind(340, 4009, 100) & 15, kind)
      assert.equal(seesCar(cruiser, [player.x, player.y, player.z], assert.fail, los), visible, 'intro ' + name)
      for (let i = 0; i < 4; i++) police.step(0.1, player)
      assert.equal(police.cruisers[0]?.seesPlayer, visible, 'free roam ' + name)
    }
  })
}
