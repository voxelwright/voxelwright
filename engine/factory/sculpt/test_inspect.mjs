// Integration check. Requires the same Blender as the command under test.
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, before, test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { handle } from '../mcp.mjs'
import { inspectSculpt, watchSculpt } from './inspect.mjs'

const dir = mkdtempSync(join(tmpdir(), 'sculpt-'))
const source = join(dir, 'source.blend')
const glb = join(dir, 'export.glb')
const plan = join(dir, 'plan.json')
const out = join(dir, '.sculpt-checks')
const runs = () => readdirSync(out).map(name => join(out, name))
const read = path => JSON.parse(readFileSync(path, 'utf8'))
const save = checks => writeFileSync(plan, JSON.stringify({ source: 'source.blend', checks }))
const cli = file => spawnSync(process.execPath, [join(import.meta.dirname, 'inspect.mjs'), file], { encoding: 'utf8' })

before(() => {
  execFileSync(process.env.VW_BLENDER || 'blender', ['-b', '-t', '2', '--factory-startup', '--python-exit-code', '1', '--python-expr', `
import bpy
bpy.ops.mesh.primitive_cube_add(location=(2.25, 0, 0))
bpy.context.object.name = 'Second'
bpy.ops.wm.save_as_mainfile(filepath=${JSON.stringify(source)})
bpy.ops.export_scene.gltf(filepath=${JSON.stringify(glb)}, export_format='GLB')`])
})
after(() => rmSync(dir, { recursive: true, force: true }))

test('the local MCP path imports a real GLB and writes a private report', async () => {
  const reply = await handle({ id: 1, method: 'tools/call', params: {
    name: 'factory_sculpt_inspect', arguments: { file: glb },
  } }, { daemon: {}, fetchImpl: () => assert.fail('unexpected network call') })
  assert.ok(!reply.result.isError, reply.result.content[0].text)
  const result = JSON.parse(reply.result.content[0].text)
  assert.equal(result.status, 'complete', JSON.stringify(result.issues))
  const { inputs, results } = read(result.report)
  assert.deepEqual(Object.keys(results.geometry.objects).sort(), ['Cube', 'Second'])
  assert.match(inputs[0].sha256, /^[0-9a-f]{64}$/)
})

test('checks reopen the source after delivery resets Blender, and keep relative paths', () => {
  save({ delivery: { glb: 'export.glb' }, geometry: { sections: { X: [0] } },
    fit: { pairs: [{ a: 'Cube', b: 'Second', clearance_m: .3 }] } })
  const { stdout, stderr, status } = cli(plan)
  assert.equal(status, 1, stderr)
  const run = JSON.parse(stdout)
  const { inputs, results } = read(run.report)
  assert.deepEqual(results.delivery.issues, [])
  assert.deepEqual(inputs.map(i => i.path), [plan, source, glb])
  assert.equal(run.issueCount, 1)
  assert.match(run.issues[0], /0.25 m gap/)
  assert.ok(existsSync(join(dirname(run.report), 'geometry', results.geometry.sections[0].file)))
  assert.equal(cli(source).status, 0)
})

test('a bad plan or failed Blender command cannot publish a completed report', async () => {
  save({ typo: {} })
  await assert.rejects(inspectSculpt(plan), /Expected options/)
  const before = runs()
  save({ geometry: { objects: ['Missing'] } })
  const result = cli(plan)
  assert.equal(result.status, 2)
  assert.match(result.stderr, /blender.log/)
  const [failed] = runs().filter(run => !before.includes(run))
  assert.ok(!existsSync(join(failed, 'report.json')))
  for (const checks of [
    { alignment: { reference: 'export.glb', profiles: [] } },
    { delivery: { glb: 'export.glb', cameras: ['Missing'] } },
    { studio: { mode: 'render', cameras: ['Missing'] } },
  ]) {
    save(checks)
    const prior = runs()
    const run = cli(plan)
    const [current] = runs().filter(path => !prior.includes(path))
    const log = readFileSync(join(current, 'blender.log'), 'utf8')
    assert.match(run.stdout + log, /Unknown (alignment |delivery )?option/)
    assert.notEqual(run.status, 0)
  }
})

async function started(existing) {
  for (let i = 0; i < 500; i++) {
    const run = runs().find(path => !existing.includes(path) && existsSync(join(path, 'request.json')))
    if (run) return run
    await sleep(10)
  }
  throw Error('inspection did not start')
}

test('interruption leaves only a partial run', async () => {
  const before = runs()
  const controller = new AbortController()
  const result = inspectSculpt(source, { signal: controller.signal })
  const run = await started(before)
  controller.abort()
  await assert.rejects(result, { name: 'AbortError' })
  assert.ok(!existsSync(join(run, 'report.json')))
})

test('an edit during a check discards it and watch inspects the last save once', async () => {
  const before = runs()
  save({ geometry: {} })
  const controller = new AbortController()
  const results = []
  const stop = setTimeout(() => controller.abort(), 15000)
  const watch = watchSculpt(plan, result => results.push(result), controller.signal)
  try {
    const old = await started(before)
    save({ geometry: { objects: ['Missing'] } })
    save({ geometry: { objects: ['Second'] } })
    while (results.length < 2 && !controller.signal.aborted) await sleep(50)
    await sleep(1100)
    assert.deepEqual(results.map(r => r.status), ['error', 'complete'])
    assert.match(results[0].message, /Inputs changed/)
    assert.ok(!existsSync(join(old, 'report.json')))
    assert.deepEqual(Object.keys(read(results[1].report).results.geometry.objects), ['Second'])
    assert.equal(runs().length - before.length, 2)
  } finally {
    clearTimeout(stop)
    controller.abort()
    await watch
  }
})
