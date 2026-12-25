import assert from 'node:assert/strict'
import test from 'node:test'
import {
  collapseMeshByMask, lobeMesh, palmMesh, stemMesh, TRIANGLE_CAPS, VERTEX_WORDS,
} from '../page/street-tree-mesh.ts'

const lobes = ['broadleaf', 'plane', 'ficus', 'gum', 'cypress'], palms = ['fan', 'feather']
const builders = [
  ['lobe', lobeMesh, lobes],
  ['palm', palmMesh, palms],
  ['stem', stemMesh, [...lobes, ...palms]],
]
const stride = 3 * VERTEX_WORDS
const bytes = mesh => new Uint8Array(mesh.buffer, mesh.byteOffset, mesh.byteLength)
const sub = (a, b) => a.map((x, i) => x - b[i])
const dot = (a, b) => a.reduce((sum, x, i) => sum + x * b[i], 0)
const cross = ([x, y, z], [u, v, w]) => [y * w - z * v, z * u - x * w, x * v - y * u]
const centroid = points => [0, 1, 2].map(i => points.reduce((s, p) => s + p[i], 0) / points.length)

function checkGeometry(mesh, kind, lod) {
  assert.ok(mesh.length > 0 && mesh.length % stride === 0)
  assert.ok(mesh.length / stride <= TRIANGLE_CAPS[kind][lod])
  assert.ok(mesh.every(Number.isFinite))
  const groups = new Map()
  for (let start = 0; start < mesh.length; start += stride) {
    const id = mesh[start + 7]
    assert.ok(Number.isInteger(id) && id >= 0 && id < 32)
    if (!groups.has(id)) groups.set(id, [])
    for (let i = start; i < start + stride; i += VERTEX_WORDS) {
      assert.equal(mesh[i + 7], id)
      const p = [...mesh.slice(i, i + 3)], n = [...mesh.slice(i + 4, i + 7)], ao = mesh[i + 3]
      assert.ok(Math.abs(Math.hypot(...n) - 1) < 1e-4)
      assert.ok(ao >= 0 && ao <= 1)
      if (kind === 'lobe') assert.ok(dot(p, p) <= 1 + 1e-4)
      groups.get(id).push({ p, n, ao })
    }
  }
  if (kind !== 'stem' && lod === 0) assert.equal(groups.size, 32)
  const vertices = [...groups.values()].flat(), centre = centroid(vertices.map(v => v.p))
  if (kind === 'lobe') {
    const mean = vs => vs.reduce((s, v) => s + v.ao, 0) / vs.length
    assert.ok(mean(vertices.filter(v => v.p[1] > 0.4)) > mean(vertices.filter(v => v.p[1] < -0.4)) + 0.15)
    if (lod === 0) assert.ok(mean(vertices.filter(v => Math.hypot(...v.p) > 0.94)) > mean(vertices.filter(v => Math.hypot(...v.p) < 0.85)))
  }
  for (const group of groups.values()) {
    const inside = kind === 'palm' ? centroid(group.map(v => v.p)) : centre
    const edges = new Set()
    if (kind === 'palm') assert.ok(group.some(v => Math.hypot(...v.p) === 0), 'detached frond')
    for (let i = 0; i < group.length; i += 3) {
      const tri = group.slice(i, i + 3), [a, b, c] = tri.map(v => v.p)
      const face = cross(sub(b, a), sub(c, a))
      assert.ok(Math.hypot(...face) > 1e-6, 'zero area in template units')
      for (const [j, { p, n }] of tri.entries()) {
        if (kind !== 'lobe') assert.ok(dot(n, sub(p, inside)) > 0, 'inward normal')
        assert.ok(dot(n, face) > 0, 'backward winding')
        if (kind === 'stem' && Math.abs(n[1]) < 0.999) assert.ok(p[0] * n[0] + p[2] * n[2] > 0, 'stem points into axis')
        if (kind === 'lobe') continue
        const q = tri[(j + 1) % 3].p
        if (!edges.delete(`${q}:${p}`)) edges.add(`${p}:${q}`)
      }
    }
    assert.equal(edges.size, 0, 'open stem or frond')
  }
  if (kind === 'lobe') {
    // Partition triangles into vertex-connected sub-puff shells via BFS.
    // Every sub-puff must be strictly watertight (0 open edges), outward-wound around its own centre,
    // and smoothly outward-shaded with zero spikes.
    const triCount = mesh.length / stride
    const keyOf = p => p.map(v => v.toFixed(5)).join(',')
    const tris = Array.from({ length: triCount }, (_, t) => {
      const start = t * stride
      return [0, 1, 2].map(k => ({
        p: [...mesh.slice(start + k * VERTEX_WORDS, start + k * VERTEX_WORDS + 3)],
        n: [...mesh.slice(start + k * VERTEX_WORDS + 4, start + k * VERTEX_WORDS + 7)],
      }))
    })
    const byVert = new Map()
    for (let t = 0; t < triCount; t++) {
      for (const { p } of tris[t]) {
        const k = keyOf(p)
        let list = byVert.get(k)
        if (!list) { list = []; byVert.set(k, list) }
        list.push(t)
      }
    }
    const visited = new Uint8Array(triCount)
    let puffCount = 0
    for (let root = 0; root < triCount; root++) {
      if (visited[root]) continue
      puffCount++
      const queue = [root]
      visited[root] = 1
      for (let qIdx = 0; qIdx < queue.length; qIdx++) {
        for (const { p } of tris[queue[qIdx]]) {
          for (const nb of byVert.get(keyOf(p))) {
            if (!visited[nb]) { visited[nb] = 1; queue.push(nb) }
          }
        }
      }
      const puffVerts = queue.flatMap(t => tris[t].map(v => v.p))
      const puffCentre = centroid(puffVerts)
      const puffEdges = new Set()
      for (const t of queue) {
        const tri = tris[t], [a, b, c] = tri.map(v => v.p)
        const face = cross(sub(b, a), sub(c, a))
        for (let j = 0; j < 3; j++) {
          const { p, n } = tri[j], q = tri[(j + 1) % 3].p
          const rel = sub(p, puffCentre), rl = Math.hypot(...rel)
          assert.ok(dot(face, rel) > 0, 'sub-puff face wound inward')
          assert.ok(dot(n, rel) / rl > 0.55, `sub-puff normal too steep (${(dot(n, rel) / rl).toFixed(3)})`)
          const r = Math.hypot(...p)
          if (r > 0.65) assert.ok(dot(n, p) / r > 0.25, `exterior lobe normal inverted (${(dot(n, p) / r).toFixed(3)})`)
          const kp = keyOf(p), kq = keyOf(q)
          if (!puffEdges.delete(`${kq}:${kp}`)) puffEdges.add(`${kp}:${kq}`)
        }
      }
      assert.equal(puffEdges.size, 0, 'every lobe sub-puff shell must be strictly watertight with zero open edges')
    }
    assert.equal(puffCount, lod === 0 ? 8 : lod === 1 ? 3 : 1, `expected ${lod === 0 ? 8 : lod === 1 ? 3 : 1} closed sub-puffs at L${lod}`)
  }
}

// Compare the exact bytes to an independent selection of source triangles.
// No indices, so this also proves there are no partial or invented vertices.
function checkMasks(mesh) {
  const triangles = Array.from({ length: mesh.length / stride }, (_, i) => mesh.subarray(i * stride, (i + 1) * stride))
  function check(mask) {
    const kept = triangles.filter(t => mask & (1 << t[7]))
    const out = collapseMeshByMask(mesh, mask)
    assert.equal(out.length, kept.length * stride)
    for (let i = 0; i < kept.length; i++) assert.deepEqual(bytes(out.subarray(i * stride, (i + 1) * stride)), bytes(kept[i]))
    return kept.length
  }
  assert.equal(check(0), 0)
  let mask = 0xffffffff, previous = check(mask)
  for (const id of new Set(triangles.map(t => t[7]))) {
    mask &= ~(1 << id)
    const count = check(mask)
    assert.ok(count < previous)
    previous = count
  }
  assert.equal(previous, 0)
  for (const bits of [0x80000000, 0x7fffffff, 0x55555555, 0xaaaaaaaa, 0xf20004c1]) check(bits)
}

for (const [kind, build, forms] of builders) for (const form of forms) {
  test(`${kind} ${form} at all three levels`, () => {
    for (const lod of [0, 1, 2]) {
      const mesh = build(form, lod)
      checkGeometry(mesh, kind, lod)
      if (kind !== 'stem') checkMasks(mesh)
      assert.deepEqual(bytes(mesh), bytes(build(form, lod)))
    }
  })
}

test('shared templates fit the mesh allocation and one instanced draw per distinct template', () => {
  assert.equal(VERTEX_WORDS, 8)
  assert.deepEqual(TRIANGLE_CAPS, { lobe: [160, 64, 24], palm: [220, 96, 36], stem: [64, 28, 16] })
  for (const [levels, maxBytes, maxDraws] of [[[0, 1, 2], 1_000_000, 24], [[0, 2], 300_000, 12]]) {
    const unique = new Map()
    for (const [, build, forms] of builders) for (const form of forms) for (const lod of levels) {
      const mesh = build(form, lod)
      unique.set(Buffer.from(bytes(mesh)).toString('base64'), mesh.byteLength)
    }
    assert.ok(unique.size <= maxDraws)
    assert.ok([...unique.values()].reduce((a, b) => a + b) <= maxBytes)
  }
})
