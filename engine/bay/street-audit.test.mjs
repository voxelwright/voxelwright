import assert from 'node:assert/strict'
import test from 'node:test'
import { inspectCurbs } from './street-audit.mjs'

// Two adjoining 5 m curb faces running east across a tile boundary.
const curb = { pts: [[9800, 0], [10000, 0], [10200, 0]], widths: [30, 30] }
function uphill(x, z) {
  return { material: z < 0 ? 6 : 7, height: Math.round(x * 0.25) + (z > 0 ? 1 : 0) }
}

test('a steep road can carry a level walk across it', () => {
  const { findings, curbMetres } = inspectCurbs([curb], uphill)
  assert.equal(curbMetres.checked, 10)
  assert.deepEqual(findings, [])
})

test('detect a continuous bank across both faces, then remove only the bank', () => {
  const bank = (x, z) => {
    const p = uphill(x, z)
    if (z > 10) p.height += 6
    return p
  }
  const { findings } = inspectCurbs([curb], bank)
  assert.equal(findings.length, 1)
  assert.equal(findings[0].metres, 10)
  assert.equal(findings[0].kind, 'bank')
  assert.equal(findings[0].maxAcrossCm, 60)
  assert.deepEqual(findings[0].samples[0].targetOffsetsCm, [10, 70, 70])
  assert.deepEqual(inspectCurbs([curb], uphill).findings, [])
})

test('flag sustained asphalt, keep stairs and unknown widths out of measured length', () => {
  const { findings, curbMetres } = inspectCurbs([{ ...curb, widths: [30, 0] }],
    (x, z) => ({ height: 0, material: 6, steps: x < 2460 && z > 0 }))
  assert.equal(findings[0].kind, 'asphalt')
  assert.equal(findings[0].metres, 4)
  assert.equal(curbMetres.stairs, 1)
  assert.equal(curbMetres.noWidth, 5)
  assert.equal(curbMetres.checked, 4)
})
