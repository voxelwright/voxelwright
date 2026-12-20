import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { run } from './refs.mjs'

test('private workbook to selected studies', t => {
  const root = mkdtempSync(join(tmpdir(), 'refs-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const read = file => JSON.parse(readFileSync(join(root, file)))
  function edit(change) {
    const book = read('book.json')
    change(book)
    writeFileSync(join(root, 'book.json'), JSON.stringify(book))
  }
  function fixture(file, data = file) {
    writeFileSync(join(root, file), data)
    return createHash('sha256').update(data).digest('hex')
  }
  const plan = () => run('plan', root)
  const row = id => read('plan.json').find(r => r.id === id)
  const dest = join(root, 'artist')
  const deliver = () => run('handoff', root, dest, 'E01')
  run('init', root)
  assert.throws(plan, /clearance/)
  edit(book => {
    book.requirements = 'Left cap'
    book.dimensions = [{ name: 'wheelbase', mm: 2900, basis: 'measured', private: 'SECRET' }]
    book.sources.Face = { file: 'face.png' }
    book.views.W01.photo = 'Face'
    for (const source of Object.values(book.sources)) Object.assign(source, {
      decision: 'cleared', origin: 'SECRET', creator: 'fixture', licence: 'synthetic',
      evidence: 'SECRET', date: '2026-12-19', obligations: source.file === 'face.png' ? 'Credit artist' : 'none',
      uses: { copy: true, provider: true, transform: true, commercial: true }, sha256: fixture(source.file),
    })
  })
  edit(b => { b.sources.Face.uses.provider = 'unknown' })
  assert.throws(plan, /clearance/)
  edit(b => { b.sources.Face.uses.provider = true })
  rmSync(join(root, 'face.png'))
  assert.throws(plan, /ENOENT/)
  fixture('face.png', 'changed')
  assert.throws(plan, /hash/)
  fixture('face.png')
  plan()
  assert.equal(read('plan.json').length, 60)
  assert.equal(row('E01').status, 'blocked')
  assert.deepEqual(row('W01').files, ['face.png', 'mark.png'])
  assert.ok(row('W01').prompt.startsWith("Match image 1's shape. Replace all original marks. Full wheel,"))
  assert.throws(deliver, /approval/)
  function record(id, file, decision = 'approved', key = row(id).key) {
    run('record', root, id, key, decision, file, fixture(file), '1024x1024', 'fixture review')
  }
  record('W01', 'retry.png', 'rejected')
  plan()
  assert.equal(row('E01').status, 'blocked')
  record('W01', 'wheel.png')
  record('B02', 'letters.png')
  plan()
  assert.deepEqual(row('E01').files, ['wheel.png', 'mark.png'])
  const old = row('E01').key
  record('E01', 'body.png')
  plan()
  assert.equal(row('E02').status, 'ready')
  fixture('wheel.png', 'edited')
  assert.throws(plan, /Stale/)
  assert.throws(deliver, /approval/)
  record('W01', 'new-wheel.png')
  assert.throws(plan, /Stale/)
  assert.equal(row('E01').status, 'stale')
  assert.equal(row('E02').status, 'blocked')
  assert.equal(row('B02').status, 'approved')
  assert.throws(() => record('E01', 'bad.png', 'approved', old), /changed request/)
  record('E01', 'new-body.png')
  plan()
  edit(b => { b.sources.Face.decision = 'rejected' })
  assert.throws(deliver, /cleared source/)
  assert.ok(!existsSync(dest))
  edit(b => { b.sources.Face.decision = 'cleared' })
  edit(b => { b.views.W01.takes.at(-1).decision = 'withdrawn' })
  assert.throws(deliver, /approval/)
  edit(b => { b.views.W01.takes.at(-1).decision = 'approved' })
  deliver()
  const brief = read('artist/brief.json')
  assert.equal(brief.identity, 'Valor Duelist')
  assert.equal(brief.dimensions[0].mm, 2900)
  assert.deepEqual(brief.studies[0].obligations, ['Credit artist', 'none'])
  assert.doesNotMatch(JSON.stringify(brief), /SECRET|prompt|face.png/)
  assert.equal(readFileSync(join(dest, 'E01.png'), 'utf8'), 'new-body.png')
})
