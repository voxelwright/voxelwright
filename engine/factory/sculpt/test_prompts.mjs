import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  EFFORT_TIERS,
  renderCarPrompts,
  writeRenderedPrompts,
} from './render-prompts.mjs'
import {
  buildManifest,
  collectWorkableFiles,
  remoteCarPath,
  resolveRemote,
  validateCarId,
} from './drive-sync.mjs'

function makeTmpRun(t) {
  const dir = mkdtempSync(join(tmpdir(), 'vw-sculpt-prompts-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(join(dir, 'refs'), { recursive: true })
  writeFileSync(join(dir, 'refs', 'E01.png'), 'png-stub')
  writeFileSync(join(dir, 'refs', 'E02.jpg'), 'jpg-stub')
  writeFileSync(join(dir, 'refs', 'badge.svg'), '<svg/>')
  return dir
}

test('renders static 3-artist prompts with published dimensions and locked efforts', t => {
  const run = makeTmpRun(t)
  writeFileSync(
    join(run, 'book.json'),
    JSON.stringify({
      dimensions: [
        { name: 'length', value: 4682, unit: 'mm', provenance: 'published', source: 'official spec sheet' },
        { name: 'wheelbase', value: 2990, unit: 'mm', provenance: 'published', source: 'official spec sheet' },
      ],
    })
  )

  const res = renderCarPrompts(run, { sharedDir: null })
  assert.equal(res.mode, 'car')
  assert.equal(res.hasDimensions, true)
  assert.equal(res.references.length, 3)
  assert.equal(res.dispatch.reviews, false)
  assert.equal(res.dispatch.fixPasses, false)

  const [stage1, stage2] = res.dispatch.stages
  assert.equal(stage1.parallel, true)
  assert.deepEqual(
    stage1.tasks.map(x => [x.part, x.effort]),
    [
      ['exterior', EFFORT_TIERS.exterior],
      ['wheels', EFFORT_TIERS.wheels],
    ]
  )
  assert.deepEqual(
    stage2.tasks.map(x => [x.part, x.effort]),
    [['interior', EFFORT_TIERS.interior]]
  )
  assert.equal(EFFORT_TIERS.exterior, 'persistent')
  assert.equal(EFFORT_TIERS.wheels, 'high')
  assert.equal(EFFORT_TIERS.interior, 'xhigh')

  for (const text of Object.values(res.prompts)) {
    assert.doesNotMatch(text, /\{\{[A-Z0-9_]+\}\}/)
    assert.match(text, /length: 4682 mm/)
    assert.match(text, /wheelbase: 2990 mm/)
    assert.match(text, /E01\.png/)
  }

  const written = writeRenderedPrompts(res)
  assert.equal(written.length, 4)
  assert.equal(readFileSync(join(run, 'prompts', 'exterior.prompt.txt'), 'utf8'), res.prompts.exterior)
})

test('allows empty dimensions cleanly and rejects unpublished dimensions', t => {
  const run = makeTmpRun(t)
  writeFileSync(join(run, 'book.json'), JSON.stringify({ dimensions: [] }))

  const emptyRes = renderCarPrompts(run, { sharedDir: null })
  assert.equal(emptyRes.hasDimensions, false)
  assert.match(emptyRes.prompts.exterior, /No official manufacturer measurements/)

  writeFileSync(
    join(run, 'book.json'),
    JSON.stringify({
      dimensions: [{ name: 'length', value: 4500, unit: 'mm', provenance: 'in-game', source: 'old car' }],
    })
  )
  assert.throws(() => renderCarPrompts(run, { sharedDir: null }), /official published manufacturer figure/)

  // --no-dimensions explicitly omits figures even if book.json has entries
  const omitRes = renderCarPrompts(run, { sharedDir: null, noDimensions: true })
  assert.equal(omitRes.hasDimensions, false)
})

test('includes shared helpers only when curated .py files exist', t => {
  const run = makeTmpRun(t)
  const shared = mkdtempSync(join(tmpdir(), 'vw-sculpt-shared-'))
  t.after(() => rmSync(shared, { recursive: true, force: true }))
  writeFileSync(join(shared, 'README.md'), '# empty\n')

  const withoutPy = renderCarPrompts(run, { sharedDir: shared })
  assert.doesNotMatch(withoutPy.prompts.exterior, /Optional shared Blender helpers/)

  writeFileSync(join(shared, 'studio_cam.py'), '# helper\n')
  const withPy = renderCarPrompts(run, { sharedDir: shared })
  assert.match(withPy.prompts.exterior, /Optional shared Blender helpers \(read-only\):/)
  assert.match(withPy.prompts.exterior, /studio_cam\.py/)
})

test('renders additive variant template over read-only base car', t => {
  const run = makeTmpRun(t)
  const baseBlend = join(run, 'car.blend')
  writeFileSync(baseBlend, 'blend-stub')

  const res = renderCarPrompts(run, {
    variant: 'paymo',
    baseBlend,
    effort: 'high',
    sharedDir: null,
  })
  assert.equal(res.mode, 'variant')
  assert.equal(res.dispatch.stages[0].tasks[0].effort, 'high')
  assert.match(res.prompts.paymo, /Mod_paymo/)
  assert.match(res.prompts.paymo, /Read-only base car/)
  assert.doesNotMatch(res.prompts.paymo, /\{\{[A-Z0-9_]+\}\}/)
})

test('drive-sync resolves remote, filters workable masters, and builds SHA-256 manifest', t => {
  const run = makeTmpRun(t)
  writeFileSync(join(run, 'car.blend'), 'master-blend')
  writeFileSync(join(run, 'car.glb'), 'master-glb')
  writeFileSync(join(run, 'car-paymo.glb'), 'variant-glb')
  mkdirSync(join(run, 'style9'), { recursive: true })
  writeFileSync(join(run, 'style9', 'E01.png'), 'scratch-render')

  assert.equal(validateCarId('jager_t_pose'), 'jager_t_pose')
  assert.throws(() => validateCarId('Bad Name!'), /Invalid in-game car id/)

  const fakeHome = mkdtempSync(join(tmpdir(), 'vw-home-'))
  t.after(() => rmSync(fakeHome, { recursive: true, force: true }))
  assert.throws(() => resolveRemote({ env: {}, home: fakeHome }), /No backup remote configured/)
  assert.equal(resolveRemote({ env: { VW_BACKUP_REMOTE: 'drive-test:' }, home: fakeHome }), 'drive-test:')
  mkdirSync(join(fakeHome, '.village'), { recursive: true })
  writeFileSync(join(fakeHome, '.village', 'backup-remote'), 'backup:\n')
  assert.equal(resolveRemote({ env: {}, home: fakeHome }), 'backup:')

  assert.equal(remoteCarPath('backup:', 'jager_t_pose', 'masters'), 'backup:assets/vehicles/jager_t_pose/latest/masters')

  const collected = collectWorkableFiles(run)
  assert.deepEqual(
    collected.masters.map(p => p.split('/').pop()),
    ['car.blend', 'car.glb', 'car-paymo.glb']
  )
  assert.equal(collected.refsDir, join(run, 'refs'))

  const manifest = buildManifest('jager_t_pose', collected.masters)
  assert.equal(manifest.carId, 'jager_t_pose')
  assert.equal(manifest.files.length, 3)
  assert.match(manifest.files[0].sha256, /^[0-9a-f]{64}$/)
})
