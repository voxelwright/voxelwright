import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { run } from './refs.mjs'

function workbook(t) {
  const root = mkdtempSync(join(tmpdir(), 'refs-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const read = file => JSON.parse(readFileSync(join(root, file)))
  function edit(change) {
    const book = read('book.json')
    change(book)
    writeFileSync(join(root, 'book.json'), JSON.stringify(book))
  }
  const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64')
  function fixture(file, data = Buffer.concat([image, Buffer.from(file)])) {
    writeFileSync(join(root, file), data)
    return createHash('sha256').update(data).digest('hex')
  }
  const plan = () => run('plan', root)
  const row = id => read('plan.json').find(r => r.id === id)
  return { root, read, edit, fixture, plan, row }
}

test('private workbook to selected studies', t => {
  const { root, read, edit, fixture, plan, row } = workbook(t)
  const dest = join(root, 'artist')
  const deliver = () => run('handoff', root, dest, 'E01')
  run('init', root)
  assert.throws(plan, /clearance/)
  edit(book => {
    book.requirements = 'Left cap'
    book.dimensions = [{ name: 'wheelbase', mm: 2900, basis: 'published', source: 'SECRET', private: 'SECRET' }]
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
    run('record', root, id, key, decision, file, fixture(file), '1x1', 'fixture review')
  }
  assert.throws(() => run('record', root, 'W01', row('W01').key, 'approved', 'bad.png',
    fixture('bad.png', 'not a picture'), '1x1', 'wrong format'), /image/)
  assert.throws(() => run('record', root, 'W01', row('W01').key, 'approved', 'bad.png',
    fixture('bad.png'), '2048x2048', 'wrong size'), /size/)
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
  assert.deepEqual(readFileSync(join(dest, 'E01.png')), readFileSync(join(root, 'new-body.png')))
})

for (const [layout, count] of [['two-seat', 10], ['2+2', 11], ['four-door', 12]]) {
  test(layout + ' starts from a sheet and keeps dependency checks', t => {
    const { root, read, edit, fixture, plan, row } = workbook(t)
    const approve = (id, file = id + '.png') =>
      run('record', root, id, row(id).key, 'approved', file, fixture(file), '1x1', 'fixture')
    assert.throws(() => run('init', root, 'unknown'), /layout/)
    run('init', root, layout)
    assert.throws(plan, /clearance/)
    edit(b => {
      b.identity = 'Test car'
      b.requirements = 'Use the separate badge and model artwork'
      b.dimensions = [{ name: 'length', mm: 4500, basis: 'published', source: 'fixture' }]
      Object.assign(b.sources.Sheet, { decision: 'cleared', origin: 'private', creator: 'fixture',
        licence: 'test', evidence: 'private', date: '2026-12-20', obligations: 'test credit',
        uses: { copy: true, provider: true, commercial: true, transform: true }, sha256: fixture('sheet.png') })
    })
    plan()
    const rows = read('plan.json')
    assert.equal(rows.length, count)
    assert.equal(!!row('I04'), count >= 11)
    assert.equal(!!row('I17'), count === 12)
    assert.deepEqual(row('O05').inputs.map(i => i.id), ['Sheet', 'E01', 'E02'])
    for (const { id } of rows) {
      assert.equal(row(id).status, 'ready', id)
      approve(id)
      plan()
    }
    const dest = join(root, 'artist')
    run('handoff', root, dest, ...rows.map(r => r.id))
    assert.equal(read('artist/brief.json').studies.length, count)
    if (count !== 12) return
    edit(b => {
      b.views.W06 = { inputs: ['W02'], brief: 'Front brake alone', review: 'Visible pads',
        ratio: '1:1', model: 'Codex Image Gen', takes: [] }
    })
    plan()
    assert.deepEqual(row('W06').files, ['W02.png'])
    assert.equal(row('W06').model, 'Codex Image Gen')
    assert.deepEqual(row('I17').files, ['E02.png', 'I01.png', 'I04.png'])
    const oldKey = row('W06').key
    edit(b => { delete b.views.W06.model })
    assert.throws(() => run('record', root, 'W06', oldKey), /changed request/)
    approve('I04', 'corrected.png')
    assert.throws(plan, /Stale/)
    assert.equal(row('I17').status, 'stale')
    assert.equal(row('I06').status, 'approved')
    assert.throws(() => run('handoff', root, join(root, 'stale'), 'I17'), /approval/)
    edit(b => { b.views.W06.inputs = ['unknown'] })
    assert.throws(plan, /input/)
  })
}

test('handoff fails until every recorded sheet-vs-dimensions conflict is resolved', t => {
  const { root, read, edit, fixture, plan, row } = workbook(t)
  run('init', root, 'two-seat')
  assert.deepEqual(read('book.json').conflicts, [])
  edit(b => {
    b.identity = 'Test car'
    b.requirements = 'Plain paint'
    b.dimensions = [{ name: 'body width', mm: 1900, basis: 'published', source: 'fixture' }]
    Object.assign(b.sources.Sheet, { decision: 'cleared', origin: 'private', creator: 'fixture',
      licence: 'test', evidence: 'private', date: '2026-12-20', obligations: 'none',
      uses: { copy: true, provider: true, commercial: true, transform: true }, sha256: fixture('sheet.png') })
  })
  plan()
  run('record', root, 'W01', row('W01').key, 'approved', 'wheel.png', fixture('wheel.png'), '1x1', 'fixture')
  const dest = join(root, 'artist')
  const deliver = () => run('handoff', root, dest, 'W01')
  // #2229: numbers taken from the old in-game car, or designed for it, never reach an artist.
  const width = { name: 'body width', mm: 1900 }
  for (const bad of [{ basis: 'measured' }, { basis: 'designed' }, { basis: 'inferred' },
    { basis: 'published' }, { basis: 'published', source: ' ' }, { basis: 'measured', source: 'game car' }]) {
    edit(b => { b.dimensions = [{ ...width, ...bad }] })
    assert.throws(deliver, /published/)
    assert.ok(!existsSync(dest))
  }
  // A car with no published figures hands off with none: the references govern.
  edit(b => { b.dimensions = [] })
  deliver()
  assert.deepEqual(read('artist/brief.json').dimensions, [])
  rmSync(dest, { recursive: true })
  edit(b => { delete b.dimensions })
  assert.throws(deliver, /Missing requirements or dimensions/)
  edit(b => { b.dimensions = [{ ...width, basis: 'published', source: 'fixture' }] })
  const refuses = (conflicts, message) => {
    edit(b => { b.conflicts = conflicts })
    assert.throws(deliver, message)
    assert.ok(!existsSync(dest))
  }
  const open = { topic: 'width', sheet: 'SECRET flares scale to 1960 mm', dimensions: '1900 mm' }
  const resolved = { ...open, authority: 'dimensions', decision: '1900 mm over the flares', notes: 'SECRET' }
  refuses(undefined, /Missing conflicts list/)
  refuses({}, /Missing conflicts list/)
  refuses([open], /conflicts\[0\] width needs authority, decision, notes/)
  for (const key of ['sheet', 'dimensions', 'authority', 'decision', 'notes'])
    refuses([{ ...resolved, [key]: ' ' }], new RegExp('width needs ' + key))
  refuses([{ ...resolved, authority: 'tbd' }], /width needs authority/)
  refuses([{ ...resolved, topic: 'widht' }], /needs a topic/)
  refuses([null], /needs a topic/)
  refuses([resolved, { ...open, topic: 'arch-gap' }], /conflicts\[1\] arch-gap needs/)
  edit(b => { b.conflicts = ['width', 'arch-gap', 'rim-tire', 'wheelbase', 'track', 'trim', 'exhaust', 'badge']
    .map(topic => ({ ...resolved, topic })) })
  deliver()
  const brief = read('artist/brief.json')
  assert.equal(brief.conflicts.length, 8)
  assert.deepEqual(brief.conflicts[0], { topic: 'width', authority: 'dimensions', decision: '1900 mm over the flares' })
  assert.doesNotMatch(JSON.stringify(brief), /SECRET/)
})
