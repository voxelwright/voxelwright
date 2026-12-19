// Orthographic UV charts for the uncut exterior. Grow from the largest faces
// (hood, roof and flanks before trim). Use the car axes on broad panels so the
// two flanks agree, and the seed face's plane for sloped glass and details.
import fs from 'node:fs'

const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
const unit = v => v.map(x => x / Math.sqrt(dot(v, v)))
const area2 = (a, b, c) => (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])

function charts(points, faces, density) {
  const edges = new Map(), adjacent = faces.map(() => [])
  const size = [], normals = [], n = points.length
  for (const [f, tri] of faces.entries()) {
    const [a, b, c] = tri.map(v => points[v])
    const normal = cross(sub(b, a), sub(c, a))
    size[f] = Math.sqrt(dot(normal, normal))
    if (!(size[f] > 0 && Number.isFinite(size[f]))) throw new Error('degenerate panel face ' + f)
    normals[f] = unit(normal)
    for (let k = 0; k < 3; k++) {
      const i = tri[k], j = tri[(k + 1) % 3], other = edges.get(j * n + i)
      if (other !== undefined) { adjacent[f].push(other); adjacent[other].push(f) }
      edges.set(i * n + j, f)
    }
  }
  const order = faces.map((_, i) => i).sort((a, b) => size[b] - size[a])
  const used = new Uint8Array(faces.length), result = []
  for (const seed of order) {
    if (used[seed]) continue
    const axis = normals[seed].map(v => Math.abs(v) > 0.96 ? Math.sign(v) : 0)
    const normal = dot(axis, axis) ? axis : normals[seed]
    const u = unit(cross(Math.abs(normal[1]) > 0.9 ? [0, 0, 1] : [0, 1, 0], normal))
    const v = cross(normal, u), group = [], uv = new Map()
    const add = coverage(density)
    function grow(f) {
      const tri = faces[f].map(i => uv.get(i) ?? [dot(u, points[i]), dot(v, points[i])])
      // Even with every face turned toward the same plane, a skirt or lip
      // can double back over another sheet. Leave those faces for a new seed.
      if (!add(tri)) return
      for (let j = 0; j < 3; ++j) uv.set(faces[f][j], tri[j])
      used[f] = 1
      group.push(f)
    }
    grow(seed)
    for (const f of group) for (const g of adjacent[f]) {
      // Positive Jacobian, with at most 1.62x stretch in any direction.
      if (!used[g] && dot(normal, normals[g]) >= 0.62 && dot(normals[f], normals[g]) >= 0.56) grow(g)
    }
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity
    for (const [x, y] of uv.values()) {
      x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y)
    }
    // Quarter-turns, never reflections. Each chart has its own storage.
    for (const [i, [x, y]] of uv) uv.set(i, x1 - x0 >= y1 - y0 ? [x - x0, y - y0] : [y - y0, x1 - x])
    const tris = group.map(f => faces[f].map(i => uv.get(i)))
    const area = tris.reduce((a, t) => a + area2(...t) / 2, 0)
    result.push({ group, uv, area, surface: group.reduce((s, f) => s + size[f] / 2, 0), w: Math.max(x1 - x0, y1 - y0), h: Math.min(x1 - x0, y1 - y0), tris })
  }
  return result.sort((a, b) => b.w - a.w)
}

// Each row of cells touching the chart is reserved, including the padding.
// Take extrema over clipped edge segments, so long thin triangles and holes
// cannot fall between sample points.
function spans(chart, scale, pad, dx = 0, dy = 0) {
  const h = Math.ceil(chart.h * scale + 2 * pad + dy), w = Math.ceil(chart.w * scale + 2 * pad + dx)
  const left = new Int32Array(h).fill(w), right = new Int32Array(h)
  for (const tri of chart.tris) for (let k = 0; k < 3; k++) {
    let a = tri[k], b = tri[(k + 1) % 3]
    if (a[1] > b[1]) [a, b] = [b, a]
    const x = a[0] * scale + pad + dx, y = a[1] * scale + pad + dy, end = b[1] * scale + pad + dy
    const run = (b[0] - a[0]) * scale, slope = run / (end - y || 1)
    for (let j = Math.floor(y - pad); j < Math.ceil(end + pad); j++) {
      const x0 = j - pad <= y ? x : x + slope * (j - pad - y)
      const x1 = j + 1 + pad >= end ? x + run : x + slope * (j + 1 + pad - y)
      left[j] = Math.min(left[j], Math.max(0, Math.floor(Math.min(x0, x1) - pad)))
      right[j] = Math.max(right[j], Math.min(w, Math.ceil(Math.max(x0, x1) + pad)))
    }
  }
  return { w, h, left, right }
}

// `tight` is the second try, for a body whose many small islands do not fit: 2 px cells, and each chart's own
// sub-texel shift is known before it is placed, so it keeps the same two pixels of padding without the spare half.
function pack(list, res, scale, tight = false) {
  const step = tight ? 2 : 4, pad = tight ? 2 : 2.5, side = res / step
  const rows = Array.from({ length: side }, () => new Int32Array(side))
  for (const chart of list) {
    const centre = axis => chart.tris[0].reduce((s, p) => s + p[axis], 0) * scale / 3
    // 0..1 px that puts the seed triangle's middle on a texel's middle.
    const [dx, dy] = tight ? [0, 1].map(axis => { const d = 0.5 - centre(axis) - pad; return d - Math.floor(d) }) : [0, 0]
    const { w, h, left, right } = spans(chart, scale / step, pad / step, dx / step, dy / step)
    let placed = false
    for (let y = 0; !placed && y + h <= side; y++) {
      next: for (let x = 0; x + w <= side;) {
        for (let j = 0; j < h; ++j) {
          const row = rows[y + j]
          for (let k = x + right[j] - 1; k >= x + left[j]; --k) if (row[k]) {
            x = row[k] - left[j]
            continue next
          }
        }
        for (let j = 0; j < h; ++j) rows[y + j].fill(x + right[j], x + left[j], x + right[j])
        // Centre one texel on the seed triangle, even on tiny trim islands.
        // The half-pixel allowance keeps at least two pixels of padding.
        chart.x = x * step + pad + (tight ? dx : Math.round(centre(0)) - centre(0))
        chart.y = y * step + pad + (tight ? dy : Math.round(centre(1)) - centre(1))
        placed = true
        break
      }
    }
    if (!placed) return false
  }
  return true
}

// Check the actual float32 triangles (including sub-texel ones). For positive
// winding the triangles overlap iff no directed edge separates them. Shared
// edges and vertices are legal. Grid buckets prune unrelated pairs.
function separates(a, b) {
  for (let j = 0; j < 3; ++j) {
    const p = a[j], q = a[(j + 1) % 3]
    if (area2(p, q, b[0]) <= 0 && area2(p, q, b[1]) <= 0 && area2(p, q, b[2]) <= 0) return true
  }
  return false
}

function coverage(density) {
  const grid = new Map()
  return tri => {
    const x = tri.map(p => Math.floor(p[0] * density)), y = tri.map(p => Math.floor(p[1] * density))
    const buckets = []
    for (let a = Math.min(...x); a <= Math.max(...x); ++a) for (let b = Math.min(...y); b <= Math.max(...y); ++b) {
      const key = a * 65536 + b
      let bucket = grid.get(key)
      if (!bucket) grid.set(key, bucket = [])
      for (const prev of bucket) {
        if (prev.seen === tri) continue
        prev.seen = tri
        if (!separates(tri, prev) && !separates(prev, tri)) return false
      }
      buckets.push(bucket)
    }
    for (const bucket of buckets) bucket.push(tri)
    return true
  }
}

export function validate(uv, indices) {
  if (uv.some(pair => pair.some(x => !Number.isFinite(x) || x < 0 || x > 1))) throw new Error('panel UV outside atlas')
  const add = coverage(128)
  for (const [i, face] of indices.entries()) {
    const tri = face.map(v => uv[v])
    if (!(area2(...tri) > 0)) throw new Error('folded panel face ' + i)
    if (!add(tri)) throw new Error('panel overlap at face ' + i)
  }
}

export function panels(points, faces, res, mm) {
  if (!(mm > 0) || !Number.isFinite(mm) || !faces.length || !Number.isInteger(res) || res < 8 || res % 4) throw new Error('invalid panel atlas dimensions')
  // Roughly 128 cells along the car, independent of source units.
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity]
  for (const p of points) for (let j = 0; j < 3; ++j) {
    lo[j] = Math.min(lo[j], p[j])
    hi[j] = Math.max(hi[j], p[j])
  }
  const list = charts(points, faces, 128 / Math.max(...sub(hi, lo)))
  const area = list.reduce((sum, c) => sum + c.area, 0)
  const first = Math.min(res * Math.sqrt(0.59 / area), (res - 5) / list[0].w)
  let scale = first
  // normalbake doubles the colour side once, up to 4096. Reserve enough
  // coverage for its 2 mm average pitch, including foreshortening.
  const surface = list.reduce((sum, c) => sum + c.surface, 0)
  const pitch = () => mm * Math.sqrt(surface / area) / scale
  while (pitch() <= 4 && !pack(list, res, scale)) scale *= 0.96
  // Only a body the pass above cannot fit gets the slower, tighter one; every other atlas stays as it was.
  if (pitch() > 4) for (scale = first; pitch() <= 4 && !pack(list, res, scale, true);) scale *= 0.99
  if (pitch() > 4) throw new Error('panel packing cannot meet texel pitch, try --atlas xatlas')
  const mapping = [], uv = [], indices = []
  for (const chart of list) {
    const local = new Map()
    for (const [i, [x, y]] of chart.uv) {
      local.set(i, mapping.length)
      mapping.push(i)
      uv.push([Math.fround((x * scale + chart.x) / res), Math.fround((y * scale + chart.y) / res)])
    }
    for (const f of chart.group) indices[f] = faces[f].map(i => local.get(i))
  }
  validate(uv, indices)
  return { mapping, uv, indices, charts: list.length, pitch: pitch() }
}

if (import.meta.main) {
  const [dir, res, mm] = process.argv.slice(2)
  function read(name, type) {
    const b = fs.readFileSync(dir + '/' + name), a = new type(b.buffer, b.byteOffset, b.byteLength / 4)
    return Array.from({ length: a.length / 3 }, (_, i) => [a[3 * i], a[3 * i + 1], a[3 * i + 2]])
  }
  const result = panels(read('pos', Float32Array), read('idx', Uint32Array), Number(res), Number(mm))
  fs.writeFileSync(dir + '/map', new Uint32Array(result.mapping))
  fs.writeFileSync(dir + '/uv', new Float32Array(result.uv.flat()))
  fs.writeFileSync(dir + '/indices', new Uint32Array(result.indices.flat()))
  console.log(JSON.stringify({ charts: result.charts, pitch: result.pitch }))
}
