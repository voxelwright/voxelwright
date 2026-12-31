import assert from 'node:assert/strict'
import test from 'node:test'
import {
  awningMesh, bracketMesh, fireEscapeMesh, railingMesh, signMesh, TRIANGLE_CAPS, VERTEX_WORDS,
} from '../page/fittings-mesh.ts'

const stride = 3 * VERTEX_WORDS, forms = [0, 1, 2], lods = [0, 1]
const builders = [
  ['Awning', forms, (lod, form) => awningMesh(form, lod, 36, 8, 12)],
  ['Fascia', [0], lod => signMesh('Fascia', lod)],
  ['Blade', [0], lod => signMesh('Blade', lod)],
  ['FireEscape', [0, 1], (lod, form) => fireEscapeMesh(lod, form)],
  ['Railing', forms, (lod, form) => railingMesh(form, lod)],
  ['Bracket', [0], bracketMesh],
]
const dot = (a, b) => a.reduce((s, v, i) => s + v * b[i], 0)
const sub = (a, b) => a.map((v, i) => v - b[i])
const cross = ([x, y, z], [u, v, w]) => [y * w - z * v, z * u - x * w, x * v - y * u]
const bytes = mesh => new Uint8Array(mesh.buffer, mesh.byteOffset, mesh.byteLength)

function checkMesh(mesh, sort, lod) {
  assert.ok(mesh.length > 0 && mesh.length % stride === 0)
  assert.ok(mesh.length / stride < TRIANGLE_CAPS[sort][lod])
  assert.ok(mesh.every(Number.isFinite))
  const edges = new Set()
  let volume6 = 0, parts = 0
  for (let i = 0; i < mesh.length; i += stride) {
    const corners = [i, i + VERTEX_WORDS, i + 2 * VERTEX_WORDS]
    const points = corners.map(j => [...mesh.subarray(j, j + 3)])
    const [a, b, c] = points, face = cross(sub(b, a), sub(c, a)), area2 = Math.hypot(...face)
    assert.ok(area2 > 1e-6, 'degenerate triangle in cell units')
    for (const [k, j] of corners.entries()) {
      const n = mesh.subarray(j + 4, j + 7)
      assert.ok(Math.abs(Math.hypot(...n) - 1) < 1e-4)
      assert.ok(dot(n, face) > 0.9999 * area2, 'normal disagrees with winding')
      assert.ok(mesh[j + 3] >= 0 && mesh[j + 3] <= 1)
      assert.ok([0, 1, 2].includes(mesh[j + 7]))
      assert.equal(mesh[j + 7], mesh[i + 7])
      const p = points[k], q = points[(k + 1) % 3]
      if (!edges.delete(`${q}:${p}`)) {
        assert.ok(!edges.has(`${p}:${q}`), 'same edge twice in one direction')
        edges.add(`${p}:${q}`)
      }
    }
    // Each solid is emitted together. Opposite edge pairs prove consistent
    // orientation, signed volume distinguishes outward from inside out.
    volume6 += dot(a, face)
    if (edges.size === 0) {
      assert.ok(volume6 > 0, 'inward solid')
      volume6 = 0
      parts++
    }
  }
  assert.equal(edges.size, 0, 'open shell')
  return parts
}

for (const [sort, variants, build] of builders) test(`${sort} has closed outward faces, stable bytes and bounded triangles`, () => {
  for (const lod of lods) for (const form of variants) {
    const mesh = build(lod, form)
    const parts = checkMesh(mesh, sort, lod)
    if (sort === 'Awning') assert.equal(parts, 1)
    if (sort === 'Blade') assert.equal(parts, 3, 'cabinet and two supports')
    assert.deepEqual(bytes(mesh), bytes(build(lod, form)))
  }
})

test('shared library and a full instance pool fit the desktop and phone budgets', t => {
  let total = 0
  for (const [, variants, build] of builders) for (const lod of lods) {
    for (const form of variants) total += build(lod, form).byteLength
  }
  t.diagnostic(`${total} bytes including every form and both LODs`)
  assert.ok(total < 330_000)
  // Conservative instance allowance of twice the 64-byte fitting record.
  // Even a pool entirely of the most expensive sort can keep some near.
  const worst = lods.map(lod => Math.max(...Object.values(TRIANGLE_CAPS).map(caps => caps[lod])))
  for (const [count, near, limit, memory] of [[512, 128, 120_000, 1_000_000], [128, 8, 20_000, 350_000]]) {
    assert.ok(total + count * 128 < memory)
    assert.ok(near * worst[0] + (count - near) * worst[1] <= limit)
  }
})

test('atlas patches cover just the readable panels, upright on both blade faces', () => {
  for (const lod of lods) for (const sort of ['Blade', 'Fascia']) {
    const mesh = signMesh(sort, lod), printed = []
    for (let i = 0; i < mesh.length; i += stride) {
      const n = [...mesh.subarray(i + 4, i + 7)]
      const along = cross([0, 1, 0], n)
      const corners = [i, i + VERTEX_WORDS, i + 2 * VERTEX_WORDS]
      if (mesh[i + 8] === -1) {
        for (const j of corners) assert.ok(mesh[j + 8] === -1 && mesh[j + 9] === -1)
        continue
      }
      printed.push(n.join())
      for (const j of corners) {
        const p = mesh.subarray(j, j + 3)
        assert.equal(mesh[j + 8], Number(dot(p, along) > (sort === 'Blade' ? -n[0] * 5.5 : 0)))
        assert.equal(mesh[j + 9], Number(p[1] < (sort === 'Blade' ? -5.5 : -3.5)))
      }
    }
    assert.deepEqual(printed.sort(), sort === 'Blade' ? ['-1,0,0', '-1,0,0', '1,0,0', '1,0,0'] : ['0,0,1', '0,0,1'])
  }
})

// On a closed shell, start just inside the rear wall. If a whole triangle
// lies outside one plane of the box, no point on that triangle can enter it.
// With all faces separated, the entire connected soffit stays inside. The
// rear alone is flush. Sum the actual rear triangles to check wall coverage.
function enclosure(mesh, width, drop, out, planes) {
  const half = width / 2, bottom = 1 - drop, top = bottom + 1
  let rear = 0, roof = 0
  for (let i = 0; i < mesh.length; i += stride) {
    const j = i + VERTEX_WORDS, k = j + VERTEX_WORDS
    const ax = mesh[i], bx = mesh[j], cx = mesh[k]
    const ay = mesh[i + 1], by = mesh[j + 1], cy = mesh[k + 1]
    const az = mesh[i + 2], bz = mesh[j + 2], cz = mesh[k + 2]
    let plane
    if (az === 0 && bz === 0 && cz === 0) {
      plane = 'wall'
      assert.equal(mesh[i + 6], -1)
      rear += (by - ay) * (cx - ax) - (bx - ax) * (cy - ay)
    } else if (Math.min(ay, by, cy) > top + 0.19) {
      plane = 'top'
      roof += (bz - az) * (cx - ax) - (bx - ax) * (cz - az)
    } else if (Math.max(ay, by, cy) < bottom - 0.24) plane = 'bottom'
    else if (Math.min(az, bz, cz) > out - 0.2) plane = 'front'
    else if (Math.min(ax, bx, cx) > half - 0.01) plane = 'right'
    else if (Math.max(ax, bx, cx) < 0.01 - half) plane = 'left'
    else assert.fail(`insufficient soffit clearance at ${width} × ${drop} × ${out}`)
    planes[i / stride] ??= plane
    assert.equal(plane, planes[i / stride], 'same separating plane throughout the size range')
  }
  assert.equal(mesh.length, planes.length * stride)
  assert.ok(Math.abs(rear / (2 * width) - (drop - 0.75)) < 0.001)
  assert.ok(Math.abs(roof / (2 * width * out) - 1) < 1e-6)
}

test('soffit stays enclosed from the minimum through quarter-cell wire extremes', () => {
  // All vertex coordinates and box limits are affine in the dimensions.
  // The minima and maxima bound each plane clearance throughout that range.
  const max = 32767 / 4
  for (const lod of lods) for (const form of forms) {
    const planes = []
    for (const width of [6, 6.25, 7, 8, 12, 25.5, 36, 72, max]) {
      for (const drop of [3, 3.25, 4, 5, 6, 9.75, 12, max]) {
        for (const out of [4, 4.25, 5, 6, 8, 12, 14.5, max]) {
          const mesh = awningMesh(form, lod, width, drop, out)
          enclosure(mesh, width, drop, out, planes)
          if ([6, max].includes(width) && [3, max].includes(drop) && [4, max].includes(out)) {
            assert.equal(checkMesh(mesh, 'Awning', lod), 1)
          }
        }
      }
    }
  }
  for (const size of [[5.75, 3, 4], [6, 2.75, 4], [6, 3, 3.75], [6, NaN, 4], [Infinity, 3, 4]]) {
    assert.throws(() => awningMesh(0, 0, ...size), RangeError)
  }
})

test('scallops are cut into the silhouette, stripes alternate and ribs lift the seams', () => {
  for (const lod of lods) for (const form of forms) {
    const mesh = awningMesh(form, lod, 26, 8, 12), hem = new Set(), stripes = new Map()
    let deepest = 0
    for (let i = 0; i < mesh.length; i += VERTEX_WORDS) {
      const x = mesh[i], y = mesh[i + 1], z = mesh[i + 2]
      if (z === 12 && y === -8) hem.add(x)
      if (z === 12 && y > -7) deepest = Math.min(deepest, y)
      if (mesh[i + 5] > 0 && i % stride === 0) {
        const mid = (x + mesh[i + VERTEX_WORDS] + mesh[i + 2 * VERTEX_WORDS]) / 3
        stripes.set(mid, mesh[i + 7])
      }
    }
    assert.equal(hem.size, 5)
    const centres = [...hem].sort((a, b) => a - b)
    for (let j = 1; j < centres.length; j++) {
      assert.ok(Math.abs(centres[j] - centres[j - 1] - 25.4 / 5) < 1e-5, 'even scallops between the bindings')
    }
    const bands = [...stripes].sort(([a], [b]) => a - b).map(([, v]) => v)
    assert.deepEqual(bands.filter((v, i) => v !== bands[i - 1]), form === 1 ? [0, 1, 0, 1, 0] : [0])
    if (lod === 0) assert.equal(deepest < -5.7, form === 2)
  }
})

test('ironwork has a repeatable metre, three patterns, and a stair between landings', () => {
  for (const lod of lods) {
    const rails = forms.map(form => railingMesh(form, lod))
    for (const mesh of [...rails, bracketMesh(lod), fireEscapeMesh(lod)]) {
      for (let i = 7; i < mesh.length; i += VERTEX_WORDS) assert.equal(mesh[i], 2)
    }
    for (const mesh of rails) {
      const xs = mesh.filter((_, i) => i % VERTEX_WORDS === 0)
      assert.equal(Math.min(...xs), -5)
      assert.equal(Math.max(...xs), 5)
    }
    if (lod === 0) for (const form of forms) assert.notDeepEqual(rails[form], rails[(form + 1) % 3])
    const escape = fireEscapeMesh(lod, 0), stringers = new Set()
    for (let i = 0; i < escape.length; i += VERTEX_WORDS) {
      if (escape[i + 1] < -41) stringers.add(Math.round(escape[i + 2]))
    }
    assert.deepEqual([...stringers].sort(), [3, 9])
  }
})

test('fire-escape brackets stay compact below deck, lowest balconies omit downward stairs, and upper stringers meet the deck edge', () => {
  const deck = -10, end = 30 / 2 - 0.4 // NOMINAL.FireEscape width=30
  for (const lod of lods) {
    // 1. Lowest balcony-only module (`form = 1`) has zero downward diagonal stair geometry, and its support brackets
    // drop <= 4.0 cells (0.40 m) below deck even when scaled to a tall 48-cell SF storey (1.5x nominal height).
    const bottom = fireEscapeMesh(lod, 1)
    let minBottomY = Infinity
    for (let i = 0; i < bottom.length; i += VERTEX_WORDS) {
      minBottomY = Math.min(minBottomY, bottom[i + 1])
    }
    const dropCellsNominal = deck - minBottomY
    assert.ok(dropCellsNominal > 1.5 && dropCellsNominal <= 2.5, `LOD ${lod} compact bracket drop ${dropCellsNominal.toFixed(2)} cells`)
    assert.ok(dropCellsNominal * (48 / 32) <= 4.0, `LOD ${lod} tall-storey bracket drop ${(dropCellsNominal * 1.5).toFixed(2)} cells <= 4.0 (0.40 m)`)

    // 2. Upper landing (`form = 0`) connects storey-to-storey cleanly: brackets stay compact on the outer ends,
    // while stair stringer bars span directly from the left end deck beam (`x = -end`, `y = deck`) to `deck - rise`.
    const upper = fireEscapeMesh(lod, 0)
    let minBracketY = Infinity, stringerTopMinX = Infinity, stringerMinY = Infinity
    for (let i = 0; i < upper.length; i += stride) {
      const pts = [0, VERTEX_WORDS, 2 * VERTEX_WORDS].map(o => [upper[i + o], upper[i + o + 1], upper[i + o + 2]])
      const ys = pts.map(p => p[1]), minY = Math.min(...ys), maxY = Math.max(...ys)
      if (maxY - minY > 20) {
        stringerMinY = Math.min(stringerMinY, minY)
        for (const [x, y] of pts) if (y > deck - 1.0) stringerTopMinX = Math.min(stringerTopMinX, x)
      } else {
        for (const [x, y, z] of pts) {
          if (Math.abs(x) > end - 0.6 && z < 2.5 && y < deck) minBracketY = Math.min(minBracketY, y)
        }
      }
    }
    assert.ok(deck - minBracketY <= 2.5, `LOD ${lod} upper bracket drop ${(deck - minBracketY).toFixed(2)} cells`)
    assert.ok(stringerTopMinX <= -end + 0.5, `LOD ${lod} top stringer meets left deck beam at x=${stringerTopMinX.toFixed(2)} (deck beam x=-${end})`)
    assert.ok(stringerMinY <= deck - 31.5, `LOD ${lod} stair descends full storey to y=${stringerMinY.toFixed(2)}`)
  }
})
