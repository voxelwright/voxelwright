// Standalone, run with node reduce_panels_test.mjs.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { panels, validate } from './reduce_panels.mjs'
import { simplifyTiles } from './reduce_tiles.mjs'

const points = [[0, 0, 0], [1, 0, 0], [1, 0.4, 0], [0, 0.4, 0]]
const faces = [[0, 1, 2], [2, 3, 0]]

test('a continuous flank stays continuous, including a shallow bend', () => {
  const bent = points.map(p => [...p])
  bent[2][2] = 0.04
  const result = panels(bent, faces, 2048, 4595)
  assert.equal(result.charts, 1)
  assert.equal(result.mapping.length, 4)
  assert.deepEqual(result.indices.map(t => t.map(i => result.mapping[i])), faces)
  assert.deepEqual(panels(bent, faces, 2048, 4595), result)
})

test('opposite sides keep their winding, separation and matching scale', () => {
  const mesh = points.concat(points.map(([x, y]) => [x, y, 0.4]))
  const tris = faces.concat(faces.map(t => t.map(i => i + 4).reverse()))
  const { mapping, uv, indices, charts } = panels(mesh, tris, 2048, 4595)
  assert.equal(charts, 2)
  assert.deepEqual(indices.map(t => t.map(i => mapping[i])), tris)
  const span = i => Math.abs(uv[mapping.indexOf(i)][0] - uv[mapping.indexOf(i + 1)][0])
  assert.ok(Math.abs(span(0) - span(4)) < 1e-6)
  for (const pair of uv) for (const v of pair) assert.ok(v * 2048 >= 2 && v * 2048 <= 2046)
  const ys = indices.map(t => t.map(i => uv[i][1] * 2048))
  assert.ok(Math.min(...ys[2]) - Math.max(...ys[0]) >= 4)
})

test('sharp borders split without moving a corner', () => {
  const mesh = [...points, [0, 0, 0.3]]
  const tris = [...faces, [1, 0, 4]]
  const { mapping, indices, charts } = panels(mesh, tris, 2048, 4595)
  assert.equal(charts, 2)
  assert.equal(mapping.length, 7)
  assert.deepEqual(indices.map(t => t.map(v => mapping[v])), tris)
})

test('reject folds, coincident faces and subpixel overlaps, allow shared edges', () => {
  validate(points, faces)
  assert.throws(() => validate([[0, 0], [1, 0], [0, Infinity]], [[0, 1, 2]]), /outside atlas/)
  assert.throws(() => validate(points, [[0, 2, 1]]), /fold/)
  assert.throws(() => validate(points, [[0, 1, 2], [2, 0, 1]]), /overlap/)
  assert.throws(() => validate([...points, [0.5, 0.199999]], [[0, 1, 2], [2, 3, 4]]), /overlap/)
  assert.throws(() => panels(points, [[0, 1, 1]], 2048, 4595), /degenerate/)
  assert.throws(() => panels(points, faces, 2048, 10000), /pitch/)
})

test('tiled decimation welds UV splits and leaves no interior cracks', async () => {
  const p = [], idx = [], width = 16
  for (let y = 0; y < width; y++) for (let x = 0; x < width; x++) {
    const v = p.length / 3
    p.push(x, y, 0, x + 1, y, 0, x + 1, y + 1, 0, x, y + 1, 0)
    idx.push(v, v + 1, v + 2, v + 2, v + 3, v)
  }
  const pos = Float32Array.from(p), ind = Uint32Array.from(idx)
  const nrm = pos.map((_, i) => i % 3 === 2 ? 1 : 0)
  const [n] = await simplifyTiles(pos, ind, nrm, 100, 0.01)
  assert.ok(n > 0 && n < idx.length)
  const edges = new Set()
  for (let i = 0; i < n; i++) {
    const a = ind[i], b = ind[i % 3 === 2 ? i - 2 : i + 1]
    if (!edges.delete(b + ',' + a)) edges.add(a + ',' + b)
  }
  assert.ok(edges.size > 0)
  for (const edge of edges) {
    const [a, b] = edge.split(',').map(Number)
    assert.ok([0, 1].some(d => pos[3 * a + d] === pos[3 * b + d] && [0, width].includes(pos[3 * a + d])))
  }
})

test('a shallow spiral projects two layers onto one another and needs a seam', () => {
  const positions = [], tris = []
  for (let i = 0; i <= 18; ++i) {
    const a = i * Math.PI / 8
    for (const r of [0.25, 0.4]) positions.push([r * Math.cos(a), r * Math.sin(a), i * 0.001])
    if (i > 0) {
      const v = 2 * i
      tris.push([v - 2, v - 1, v], [v, v - 1, v + 1])
    }
  }
  const { mapping, indices, charts } = panels(positions, tris, 2048, 4595)
  assert.ok(charts > 1)
  assert.deepEqual(indices.map(t => t.map(i => mapping[i])), tris)
})

test('a subpixel trim island has a texel centre of its own', () => {
  const mesh = [...points, [0, 0, 0.01], [0.0001, 0, 0.01], [0, 0.0001, 0.01]]
  const { uv, indices } = panels(mesh, [...faces, [4, 5, 6]], 2048, 4595)
  for (let d = 0; d < 2; d++) {
    const centre = indices[2].reduce((sum, i) => sum + uv[i][d], 0) * 2048 / 3
    assert.ok(Math.abs(centre % 1 - 0.5) < 0.0002)
  }
})

test('invalid source corners cannot silently weld to vertex zero', async () => {
  const pos = Float32Array.of(0, 0, 0, 1, 0, 0, 0, 1, 0)
  const nrm = Float32Array.of(0, 0, 1, 0, 0, 1, 0, 0, 1)
  await assert.rejects(simplifyTiles(pos, Uint32Array.of(0, 1, 3), nrm, 1, 0.01), /vertex index/)
  pos[0] = NaN
  await assert.rejects(simplifyTiles(pos, Uint32Array.of(0, 1, 2), nrm, 1, 0.01), /weld grid/)
})

test('a low wide wedge with many small islands packs within the pitch, keeping its padding', () => {
  // #2098: thousands of tiny charts left the 4 px grid too coarse to reach 4 mm.
  const mesh = [[0, 0, 0], [2, 0.3, 0], [2, 0.3, 1], [0, 0, 1]], tris = [[0, 2, 1], [0, 3, 2]]
  for (let i = 0; i < 2500; i++) {
    const x = (i % 50) / 25, z = 1.1 + Math.floor(i / 50) / 50, v = mesh.length
    mesh.push([x, 0, z], [x, 0, z + 0.003], [x + 0.003, 0, z])
    tris.push([v, v + 1, v + 2])
  }
  const { uv, indices, charts, pitch } = panels(mesh, tris, 512, 930)
  assert.equal(charts, 2501)
  assert.ok(pitch <= 4, 'pitch ' + pitch)
  validate(uv, indices)
  for (const pair of uv) for (const v of pair) assert.ok(v * 512 >= 1.999 && v * 512 <= 510.001)
  // Each island keeps two pixels of its own on every side, and a texel centre.
  const boxes = indices.slice(2).map(t => [0, 1].map(d => {
    const at = t.map(i => uv[i][d] * 512)
    assert.ok(Math.abs((at[0] + at[1] + at[2]) / 3 % 1 - 0.5) < 0.001)
    return [Math.min(...at), Math.max(...at)]
  }))
  for (const [i, a] of boxes.entries()) for (const b of boxes.slice(i + 1))
    assert.ok([0, 1].some(d => Math.max(a[d][0] - b[d][1], b[d][0] - a[d][1]) >= 3.999))
})
