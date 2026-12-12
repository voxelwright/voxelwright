import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { compare, readStudy, record, targets } from '../bay/entrance_check.mjs'
import { MAT } from '../page/ray-hit.ts'

// One 20 m street wall with a stoop, space for a cafe and a garage. The
// last one has no joinery face, only the timber cells in the wall.
const wall = { edge: 0, start: [60, 60], end: [260, 60], grade: 100 }
const home = { ...wall, source: 'entryFlag', entrance: 18, use: 5 }
const garage = { ...wall, source: 'entryFlag', entrance: 132, use: 2 }
const cafe = { ...wall, source: 'places', entrance: 70, lo: 40, hi: 100, use: 1 }
const control = [{ parent: 42, segments: [home, garage] }]
const candidate = [{ parent: 42, segments: [home, cafe, garage] }]
const bounds = [0, 0, 320, 320]
const expected = targets(control, candidate, bounds)
const stoop = { form: 17, x: 78, z: 60, grade: 100, rise: 2, width: 10, height: 28, nx: 0, nz: -1 }
const shop = { ...stoop, form: 0, x: 130, width: 60 }

function bake(rows, changes = {}, glazed = true) {
  const faces = new Map()
  for (const f of rows) record(faces, f)
  const lights = rows.filter(f => f.form === 0 && glazed)
  const world_kind = (x, y, z) => changes[[x, y, z]] ?? (
    lights.some(f => Math.abs(f.x - x) < f.width/2 && z === f.z + 1 && y === f.grade + 14) ? MAT.GLASS :
    z === 62 && (x === 78 || x === 192) ? MAT.WOOD : y <= 100 ? MAT.CONCRETE : 0)
  const world_stops = (...point) => Number(!!world_kind(...point))
  return { faces, overlays: ['road'], core: { world_kind, world_stops } }
}
const before = bake([stoop])

test('a shop has to appear on the protected wall, even when the total count stays flat', () => {
  const old = bake([stoop, { ...shop, z: 90 }])
  const report = compare(old, bake([shop, stoop]), expected)
  assert.deepEqual(report.failures, [])
  assert.equal(report.adjacent, 1)
  assert.ok(report.ok)
  assert.equal(compare(before, before, expected).ok, false)
  for (const other of [{ z: 65 }, { x: 160 }, { nx: 1, nz: 0 }, { width: 4 }, { height: 3 }, { grade: 84 }]) {
    assert.equal(compare(before, bake([stoop, { ...shop, ...other }]), expected).adjacent, 0)
  }
})

test('an existing shop shifted a cell or a sign against a solid wall is not a new display', () => {
  const shifted = bake([stoop, { ...shop, x: 131 }])
  assert.equal(compare(bake([stoop, shop], {}, false), shifted, expected).ok, false)
  assert.equal(compare(before, bake([stoop, shop], {}, false), expected).ok, false)
})

test('a shop on just one of two proposed intervals is incomplete', () => {
  const extra = { ...cafe, entrance: 180, lo: 160, hi: 200 }
  const both = targets(control, [{ parent: 42, segments: [cafe, extra] }], bounds)
  const report = compare(before, bake([stoop, shop]), both)
  assert.equal(report.missed.length, 1)
  assert.equal(report.ok, false)
})

test('a replacement entrance elsewhere cannot offset a lost, raised, turned or narrowed one', () => {
  for (const change of [{ x: 100 }, { x: 78.2 }, { grade: 101 }, { rise: 0 }, { nz: 1 }, { width: 8 }, { height: 20 }]) {
    const { failures } = compare(before, bake([shop, { ...stoop, ...change }]), expected)
    assert.equal(failures.length, 1)
    assert.equal(failures[0].x, stoop.x)
  }
})

test('unchanged trim cannot hide a blocked approach, missing tread or filled-in garage', () => {
  for (const [changes, reason, type] of [
    [{ '77,110,55': MAT.PLASTER }, /new obstacle/, 'stoop'],
    [{ '79,100,61': 0 }, /lost support/, 'stoop'],
    [{ '192,111,62': MAT.PLASTER }, /lost door timber/, 'garage'],
  ]) {
    const { failures, ok } = compare(before, bake([shop, stoop], changes), expected)
    assert.equal(ok, false)
    assert.match(failures[0].reason, reason)
    assert.equal(failures[0].type, type)
  }
  const paint = { '192,111,62': MAT.WOOD | 5 << 8 }
  assert.deepEqual(compare(before, bake([shop, stoop], paint), expected).failures, [])
})

test('camera roundoff counts a single face, a conflicting observation is an error', () => {
  const face = { ...stoop, x: 525113.49999 }
  assert.equal(bake([face, { ...face, x: 525113.50001 }]).faces.size, 1)
  assert.throws(() => bake([face, { ...face, grade: 8 }]), /Conflicting/)
})

test('the last possible garage is protected even without an explicit trim face', () => {
  const reserve = { ...garage, source: 'possibleLastBay' }
  const guarded = targets([{ parent: 42, segments: [home, reserve] }], candidate, bounds)
  const report = compare(before, bake([shop, stoop], { '192,111,62': MAT.PLASTER }), guarded)
  assert.equal(report.possibleGarages, 1)
  assert.equal(report.failures[0].source, reserve.source)
})

test('a missing control, unrelated study or different street overlay cannot pass', () => {
  assert.throws(() => targets([], candidate, bounds), /No flagged/)
  assert.throws(() => targets(control, [{ ...candidate[0], parent: 7 }], bounds), /No shops/)
  assert.throws(() => targets(control, [{ parent: 42, segments: [{ ...cafe, end: [0, 100] }] }], bounds), /wall moved/)
  assert.throws(() => compare(bake([]), bake([shop]), expected), /No baseline/)
  assert.throws(() => compare(before, { ...before, overlays: ['curb'] }, expected), /overlays differ/)
})

test('pin both sets of targets to the study even if the row counts are unchanged', t => {
  const dir = mkdtempSync(join(tmpdir(), 'entry-study-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const save = (file, data) => {
    const bytes = JSON.stringify(data)
    writeFileSync(join(dir, file + '.json'), bytes)
    return { sha256: createHash('sha256').update(bytes).digest('hex') }
  }
  const study = { experiment: 'segments', square: '500.0_4249.0', manualPhotoNotes: false,
    placesSha256: 'a'.repeat(64), before: save('before-frontages', control), after: save('after-frontages', candidate) }
  save('comparison', { study })
  assert.deepEqual(readStudy(dir).expected, expected)
  save('after-frontages', control)
  assert.throws(() => readStudy(dir), /Stale after/)
  save('before-frontages', candidate)
  assert.throws(() => readStudy(dir), /Stale before/)
  save('comparison', { study: { ...study, manualPhotoNotes: true } })
  assert.throws(() => readStudy(dir), /true !== false/)
})
