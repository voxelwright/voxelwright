import assert from 'node:assert/strict'
import test from 'node:test'
import { inspectCurbs, sameGeometry } from './street-audit.mjs'

// Two adjoining 5 m curb faces running east across a tile boundary.
const curb = { pts: [[9800, 0], [10000, 0], [10200, 0]], widths: [30, 30] }
function uphill(x, z) {
  return { drawn: z < 0 ? 0 : 1, material: z < 0 ? 6 : 7, height: Math.round(x * 0.25) + (z > 0 ? 1 : 0) }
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
    (x, z) => ({ height: 0, drawn: 0, material: 6, steps: x < 2460 && z > 0 }))
  assert.equal(findings[0].kind, 'road')
  assert.equal(findings[0].metres, 4)
  assert.equal(curbMetres.stairs, 1)
  assert.equal(curbMetres.noWidth, 5)
  assert.equal(curbMetres.checked, 4)
})

test('paint and rails keep their road class on both sides of the curb', () => {
  const { findings, curbMetres } = inspectCurbs([curb], (x, z) => ({
    height: 0, drawn: z < 0 ? 64 : 32, material: z < 0 ? 12 : 7,
  }))
  assert.equal(curbMetres.checked, 10)
  assert.equal(findings[0].kind, 'road')
})

test('a downward drop and an occupied probe are distinct from an uphill bank', () => {
  const { findings } = inspectCurbs([curb], (x, z) => ({
    ...uphill(x, z), height: z > 10 ? -6 : 0, tag: x >= 2500 && z > 10 ? 5 : 0,
  }))
  assert.deepEqual(findings.map(f => f.kind), ['drop', 'building'])
})

test('curb inputs must agree with the released axes even when names differ', () => {
  const graph = { roads: [{ id: '1', name: 'Road', line: [[1, 2], [3, 4]] }], pavements: [], crossings: [], kerbs: [] }
  const cache = structuredClone(graph)
  cache.roads[0].name = 'Street'
  assert.ok(sameGeometry(graph, cache))
  cache.roads[0].line[0][0]++
  assert.ok(!sameGeometry(graph, cache))
})

test('wide sidewalks can climb the bank beyond the inner strip', () => {
  const wide = { ...curb, widths: [46, 46] }
  const edge = (x, z) => ({ ...uphill(x, z), height: z > 25 ? 9 : 0 })
  const { findings } = inspectCurbs([wide], edge)
  assert.equal(findings[0].kind, 'bank')
  assert.deepEqual(findings[0].samples[0].outer, { fromCurbCm: 390, offsetCm: 90 })
  assert.deepEqual(inspectCurbs([wide], uphill).findings, [])
  assert.deepEqual(inspectCurbs([wide], (x, z) => ({ ...edge(x, z), tag: z > 25 ? 1 : 0 })).findings, [])
  assert.deepEqual(inspectCurbs([wide], (x, z) => ({ ...edge(x, z), steps: z > 25 })).findings, [])
})
