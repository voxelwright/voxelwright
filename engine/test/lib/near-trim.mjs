// What a car's nearest reduced mesh does to its colours and its reflections (#1818), read from the pack's own triangles.
import { decodeNormalOctSection, octDecode, octFromStored } from '../../page/normal-oct.ts'
import { readPng } from '../../sf/detail.mjs'
import { downsampleNormals } from '../../sf/husk-pack.mjs'
import { MM_PER_FINE } from '../../sf/husk-read.mjs'
import { surfaceNormals, vertexCharts } from '../../sf/normal-carry.mjs'
import { PACK_VERTEX_FLOATS as F } from '../../sf/oracle-diff.mjs'

function area(v, a, b, c) {
  const e = [0, 1, 2].map((k) => v[b * F + k] - v[a * F + k]), f = [0, 1, 2].map((k) => v[c * F + k] - v[a * F + k])
  return Math.hypot(e[1] * f[2] - e[2] * f[1], e[2] * f[0] - e[0] * f[2], e[0] * f[1] - e[1] * f[0]) / 2 * (MM_PER_FINE / 10) ** 2
}

/**
 * Body faces of `near` with corners in two charts of the full mesh's atlas. Such a face draws everything that lies between
 * them, so blue paint appears in a black insert. Returns how many, and their area.
 */
export function chartJumps(full, near) {
  const body = ({ parts }) => parts.find((p) => p.name === 'outside')
  const { vertex: v, index } = body(near), charts = vertexCharts(body(full), body(near)).near
  // A corner that a door cut added is none of the full mesh's, so its faces are judged by scale: one that reaches into another
  // chart takes far more of the atlas than its size on the car.
  const scale = (corners) => Math.max(...[[0, 1], [1, 2], [2, 0]].map(([p, q]) => {
    const a = corners[p] * F, b = corners[q] * F
    return Math.hypot(v[a + 6] - v[b + 6], v[a + 7] - v[b + 7]) / Math.max(0.4, Math.hypot(v[a] - v[b], v[a + 1] - v[b + 1], v[a + 2] - v[b + 2]))
  }))
  const faceAt = (i) => [index[i], index[i + 1], index[i + 2]], scales = []
  for (let i = 0; i < index.length; i += 3) scales.push(scale(faceAt(i)))
  const usual = scales.slice().sort((a, b) => a - b)[scales.length >> 1]
  let faces = 0, cm2 = 0
  for (let i = 0; i < index.length; i += 3) {
    const own = faceAt(i).map((c) => charts[c]), known = own.filter((c) => c >= 0)
    if (known.every((c) => c === known[0]) && (known.length === 3 || scales[i / 3] < 4 * usual)) continue
    faces++
    cm2 += area(v, index[i], index[i + 1], index[i + 2])
  }
  return { faces, cm2 }
}

/** The trim's swatches (faces whose corners share one UV) of at least 1 cm² that keep less than half their surface. */
export function lostSwatches(full, near) {
  const sum = (level) => {
    const swatches = new Map()
    for (const { name, kind, vertex: v, index } of level.parts) {
      if (kind !== 'paint' || name === 'outside') continue
      for (let i = 0; i < index.length; i += 3) {
        const [a, b, c] = index.subarray(i, i + 3), uv = (k) => `${v[k * F + 6]},${v[k * F + 7]}`
        if (uv(a) !== uv(b) || uv(b) !== uv(c)) continue
        const key = `${name} ${uv(a)}`
        swatches.set(key, (swatches.get(key) ?? 0) + area(v, a, b, c))
      }
    }
    return swatches
  }
  const kept = sum(near)
  return [...sum(full)].filter(([key, cm2]) => cm2 >= 1 && (kept.get(key) ?? 0) < cm2 / 2)
    .map(([key, cm2]) => `${key}: ${(kept.get(key) ?? 0).toFixed(1)} of ${cm2.toFixed(1)} cm²`)
}

/** A pack part's stored normal map as unit normals, cut to `side` texels. */
export function partNormals(part, side) {
  const { width, height } = part.normalMap, pairs = decodeNormalOctSection(part.normalBytes, width, height)
  const normals = new Float32Array(width * height * 3)
  for (let t = 0; t < width * height; t++) normals.set(octDecode(octFromStored(pairs[t * 2]), octFromStored(pairs[t * 2 + 1])), t * 3)
  return downsampleNormals({ width, height, normals }, side)
}

/**
 * The share of the body (by texel) that the near pack shades over 20 degrees away from the full one. Reduction moves the
 * surface by millimetres, but a corner's leftover normal, or a map read in frames it was not made for, turns whole panels.
 */
export function shadingDrift(full, near) {
  const body = ({ parts, levels }) => {
    const { vertex, index, frameData: frame } = levels[0].parts.find((p) => p.name === 'outside')
    return { vertex, index, frame, part: parts.find((p) => p.name === 'outside') }
  }
  const a = body(full), b = body(near)
  if (!a.part.normalMap !== !b.part.normalMap) return 1
  if (!b.part.normalMap) return 0
  const map = partNormals(b.part, 0), fine = partNormals(a.part, Math.max(map.width, map.height))
  if (fine.width !== map.width || fine.height !== map.height) throw new Error('the two packs need maps of one shape')
  const x = surfaceNormals(a, fine), y = surfaceNormals(b, map)
  let seen = 0, off = 0
  for (let i = 0; i < x.length; i += 3) {
    const dot = x[i] * y[i] + x[i + 1] * y[i + 1] + x[i + 2] * y[i + 2]
    if ((!x[i] && !x[i + 1] && !x[i + 2]) || (!y[i] && !y[i + 1] && !y[i + 2]) || Number.isNaN(dot)) continue
    seen++
    if (dot < Math.cos(Math.PI / 9)) off++
  }
  return off / seen
}

/** The colour texture of each paint and badge part as RGBA. */
const partColours = (pack) => new Map(pack.parts.filter((p) => p.colourBytes && p.kind !== 'cabin').map((p) => [p.name, readPng(p.colourBytes)]))

/** What an observer far off along one axis sees of a pack, `step` mm a pixel: part index + 1 and RGB, the nearest face winning. */
function look({ level, colours }, [across, up, depth, sign], step, box) {
  const w = Math.ceil((box[1] - box[0]) / step), h = Math.ceil((box[3] - box[2]) / step)
  const z = new Float32Array(w * h).fill(-Infinity), part = new Uint8Array(w * h), rgb = new Uint8Array(w * h * 3)
  level.parts.forEach((p, n) => {
    const tex = colours.get(p.name), { vertex: v, index } = p
    if (!tex) return
    for (let i = 0; i < index.length; i += 3) {
      const q = [0, 1, 2].map((k) => index[i + k] * F)
      const [X, Y] = [q.map((o) => (v[o + across] * MM_PER_FINE - box[0]) / step - 0.5), q.map((o) => (v[o + up] * MM_PER_FINE - box[2]) / step - 0.5)]
      const det = (X[1] - X[0]) * (Y[2] - Y[0]) - (X[2] - X[0]) * (Y[1] - Y[0])
      if (Math.abs(det) < 1e-9) continue
      const x1 = Math.min(w - 1, Math.floor(Math.max(...X))), y1 = Math.min(h - 1, Math.floor(Math.max(...Y)))
      for (let y = Math.max(0, Math.ceil(Math.min(...Y))); y <= y1; y++) for (let x = Math.max(0, Math.ceil(Math.min(...X))); x <= x1; x++) {
        const b = ((x - X[0]) * (Y[2] - Y[0]) - (X[2] - X[0]) * (y - Y[0])) / det, c = ((X[1] - X[0]) * (y - Y[0]) - (x - X[0]) * (Y[1] - Y[0])) / det, a = 1 - b - c
        if (a < 0 || b < 0 || c < 0) continue
        const t = y * w + x, d = sign * (a * v[q[0] + depth] + b * v[q[1] + depth] + c * v[q[2] + depth])
        if (d <= z[t]) continue
        z[t] = d; part[t] = n + 1
        const at = (k) => a * v[q[0] + k] + b * v[q[1] + k] + c * v[q[2] + k]
        const s = (Math.min(tex.height - 1, Math.max(0, Math.floor(at(7) * tex.height))) * tex.width + Math.min(tex.width - 1, Math.max(0, Math.floor(at(6) * tex.width)))) * 4
        rgb.set(tex.data.subarray(s, s + 3), t * 3)
      }
    }
  })
  return { w, h, part, rgb }
}

/**
 * How much of the car the near mesh draws in another colour, seen square on from five sides: `{ trim, shell, views }`, the wrong
 * share of the lamps and trim and of the painted body, and each view's trim in cm² (wrong, all). Trim lies a millimetre over what backs it, so a coarse lens sinks and its black housing cuts through.
 * A face count or an area cannot see that. A channel 64 steps off counts.
 */
export function wrongColour(full, near, step = 2) {
  const a = { level: full.levels[0], colours: partColours(full) }, b = { level: near.levels[0], colours: partColours(near) }
  const body = a.level.parts.find((p) => p.name === 'outside').vertex
  const reach = (k) => { let lo = Infinity, hi = -Infinity; for (let i = k; i < body.length; i += F) { lo = Math.min(lo, body[i]); hi = Math.max(hi, body[i]) } return [lo * MM_PER_FINE - 50, hi * MM_PER_FINE + 50] }
  const views = {}
  const sum = { trim: [0, 0], shell: [0, 0] }
  for (const [name, across, up, depth, sign] of [['front', 2, 1, 0, 1], ['rear', 2, 1, 0, -1], ['right', 0, 1, 2, 1], ['left', 0, 1, 2, -1], ['top', 0, 2, 1, 1]]) {
    const box = [...reach(across), ...reach(up)], x = look(a, [across, up, depth, sign], step, box), y = look(b, [across, up, depth, sign], step, box)
    const seen = { trim: [0, 0], shell: [0, 0] }
    for (let t = 0; t < x.part.length; t++) {
      const part = a.level.parts[x.part[t] - 1]
      if (part?.kind !== 'paint') continue
      const group = seen[part.name === 'outside' ? 'shell' : 'trim']
      group[1]++
      if (!y.part[t] || [0, 1, 2].some((k) => Math.abs(x.rgb[t * 3 + k] - y.rgb[t * 3 + k]) > 64)) group[0]++
    }
    for (const g of ['trim', 'shell']) for (const k of [0, 1]) sum[g][k] += seen[g][k]
    views[name] = seen.trim.map((n) => n * step * step / 100)
  }
  const share = ([wrong, all]) => all ? wrong / all : 0
  return { trim: share(sum.trim), shell: share(sum.shell), views }
}
