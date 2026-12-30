// Puts a reduced car's lamps and trim back in order (#1818). Each material is its own thin sheet, about a millimetre over the one
// behind it: lens over reflector, black surround over lens, seam over paint. Reduction moves every sheet by about as much, so one
// cuts through the next and a black notch shows in a clear lamp. No budget the near mesh can afford holds a millimetre.
//
// Seen square on from five sides, wherever the full mesh shows a trim colour and the near mesh has that colour just behind another
// one, the two sheets' corners move apart along the view until they are in order. The shell never moves: its reflections were
// fitted to it.
import { MM_PER_FINE } from './husk-read.ts'
import { PACK_VERTEX_FLOATS as F } from './oracle-diff.ts'
import type { Floats, Picture } from './shapes.ts'

/** A paint part of a car: `vertex` has `PACK_VERTEX_FLOATS` floats for each corner, `texels` is its colour picture. */
export interface TrimPart { name: string; vertex: Floats; index: ArrayLike<number>; texels: Picture }
/** Which float of a corner runs across, which up and which towards the viewer, and that last one's sign. */
type View = readonly [across: number, up: number, towards: number, sign: number]
/** The samples of a view: its low corner in millimetres and how many samples it has each way. */
interface Box { x0: number; y0: number; w: number; h: number }

const VIEWS: readonly View[] = [[2, 1, 0, 1], [2, 1, 0, -1], [0, 1, 2, 1], [0, 1, 2, -1], [0, 2, 1, 1]]
/** Millimetres: the sampling step, how far a sheet may have sunk, the gap left between two, the farthest a corner ends up from where it was. */
const STEP = 2, SUNK = 6, GAP = 0.4, FAR = 2
const ROUNDS = 8

/** The texel at a UV as 0xRRGGBB. */
function texel({ width, height, data }: Picture, u: number, v: number) {
  const t = (Math.min(height - 1, Math.max(0, Math.floor(v * height))) * width + Math.min(width - 1, Math.max(0, Math.floor(u * width)))) * 4
  return data[t] << 16 | data[t + 1] << 8 | data[t + 2]
}
const alike = (a: number, b: number) => Math.abs((a >> 16) - (b >> 16)) <= 64 && Math.abs((a >> 8 & 255) - (b >> 8 & 255)) <= 64 && Math.abs((a & 255) - (b & 255)) <= 64

/** The normal of a face, as long as twice its area. */
function faceNormal(v: ArrayLike<number>, index: ArrayLike<number>, f: number) {
  const [a, b, c] = [index[f] * F, index[f + 1] * F, index[f + 2] * F]
  const e = [0, 1, 2].map((k) => v[b + k] - v[a + k]), g = [0, 1, 2].map((k) => v[c + k] - v[a + k])
  return [e[1] * g[2] - e[2] * g[1], e[2] * g[0] - e[0] * g[2], e[0] * g[1] - e[1] * g[0]]
}
/** Whether a face has turned over 60 degrees between two sets of corners. Slivers count: a lamp's edge is made of them. */
export function turnedOver(from: ArrayLike<number>, to: ArrayLike<number>, index: ArrayLike<number>, f: number): boolean {
  const m = faceNormal(from, index, f), n = faceNormal(to, index, f)
  return m[0] * n[0] + m[1] * n[1] + m[2] * n[2] < 0.5 * Math.hypot(...m) * Math.hypot(...n)
}

/** Every face over every sample: `visit(sample, depth, part, face, b, c)`, depth in mm towards the viewer, b and c barycentric. */
function scan(parts: readonly TrimPart[], [ax, ay, az, sign]: View, { x0, y0, w, h }: Box, visit: (sample: number, depth: number, part: number, face: number, b: number, c: number) => void) {
  parts.forEach((part, pi) => {
    const { vertex: v, index } = part
    for (let f = 0; f < index.length; f += 3) {
      const [a, b, c] = [index[f] * F, index[f + 1] * F, index[f + 2] * F]
      const X = (i: number) => (v[i + ax] * MM_PER_FINE - x0) / STEP, Y = (i: number) => (v[i + ay] * MM_PER_FINE - y0) / STEP, Z = (i: number) => v[i + az] * MM_PER_FINE * sign
      const xa = X(a), ya = Y(a), xb = X(b), yb = Y(b), xc = X(c), yc = Y(c), det = (xb - xa) * (yc - ya) - (xc - xa) * (yb - ya)
      if (Math.abs(det) < 1e-9) continue
      const za = Z(a), zb = Z(b), zc = Z(c)
      for (let y = Math.max(0, Math.ceil(Math.min(ya, yb, yc) - 0.5)); y < Math.min(h, Math.max(ya, yb, yc) - 0.5); y++)
        for (let x = Math.max(0, Math.ceil(Math.min(xa, xb, xc) - 0.5)); x < Math.min(w, Math.max(xa, xb, xc) - 0.5); x++) {
          const dx = x + 0.5 - xa, dy = y + 0.5 - ya
          const s = (dx * (yc - ya) - (xc - xa) * dy) / det, t = ((xb - xa) * dy - dx * (yb - ya)) / det
          if (s >= 0 && t >= 0 && s + t <= 1) visit(y * w + x, za + s * (zb - za) + t * (zc - za), pi, f, s, t)
        }
    }
  })
}

/** `near` with its trim sheets back in the order `full` shows them; both are a car's paint parts. */
export function settleTrim(full: readonly TrimPart[], near: readonly TrimPart[]): TrimPart[] {
  // Every car has its shell, the part `outside`.
  const shell = full.find((p) => p.name === 'outside')!.vertex, lo = [0, 1, 2].map(() => Infinity), hi = [0, 1, 2].map(() => -Infinity)
  for (let i = 0; i < shell.length; i += F) for (let k = 0; k < 3; k++) { lo[k] = Math.min(lo[k], shell[i + k] * MM_PER_FINE); hi[k] = Math.max(hi[k], shell[i + k] * MM_PER_FINE) }
  const colourAt = (p: TrimPart, f: number, s: number, t: number) => {
    const { vertex: v, index } = p, [a, b, c] = [index[f] * F, index[f + 1] * F, index[f + 2] * F], r = 1 - s - t
    return texel(p.texels, r * v[a + 6] + s * v[b + 6] + t * v[c + 6], r * v[a + 7] + s * v[b + 7] + t * v[c + 7])
  }
  const views = VIEWS.map((view) => {
    const box = { x0: lo[view[0]], y0: lo[view[1]], w: Math.ceil((hi[view[0]] - lo[view[0]]) / STEP), h: Math.ceil((hi[view[1]] - lo[view[1]]) / STEP) }
    const depth = new Float32Array(box.w * box.h).fill(-Infinity), colour = new Int32Array(box.w * box.h).fill(-1)
    scan(full, view, box, (i, z, p, f, s, t) => { if (z > depth[i]) { depth[i] = z; colour[i] = full[p].name === 'outside' ? -1 : colourAt(full[p], f, s, t) } })
    return { view, box, depth, colour }
  })
  const out = near.map((p) => p.name === 'outside' ? p : { ...p, vertex: p.vertex.slice() })
  // Corners at one point are one corner, so a sheet's own seams stay shut.
  const corners = out.map((p) => {
    const ids = new Map<string, number>(), of = new Int32Array(p.vertex.length / F)
    for (let i = 0; i < of.length; i++) { const k = `${p.vertex[i * F]},${p.vertex[i * F + 1]},${p.vertex[i * F + 2]}`; if (!ids.has(k)) ids.set(k, ids.size); of[i] = ids.get(k)! }
    return { of, n: ids.size }
  })
  for (let round = 0; round < ROUNDS; round++) {
    const move = corners.map((c) => new Float32Array(c.n * 3)), votes = corners.map((c) => new Float32Array(c.n * 3))
    for (const { view, box, depth, colour } of views) {
      const n = depth.length, right = new Float32Array(n).fill(-Infinity), wrong = new Float32Array(n).fill(-Infinity), r = new Float64Array(n * 4), q = new Float64Array(n * 4)
      scan(out, view, box, (i, z, p, f, s, t) => {
        if (colour[i] < 0 || Math.abs(z - depth[i]) > SUNK) return
        const ok = alike(colourAt(out[p], f, s, t), colour[i]), best = ok ? right : wrong
        if (z > best[i]) { best[i] = z; (ok ? r : q).set([p, f, s, t], i * 4) }
      })
      for (let i = 0; i < n; i++) {
        if (colour[i] < 0 || right[i] === -Infinity) continue
        const gap = wrong[i] - right[i]
        // A sample already in order votes for staying put, so a corner goes where most of its faces want it.
        const fixed = wrong[i] === -Infinity || out[q[i * 4]].name === 'outside', by = Math.max(0, Math.min(SUNK, (gap + GAP) / (fixed ? 1 : 2)))
        for (const [face, way] of fixed ? [[r, 1] as const] : [[r, 1] as const, [q, -1] as const]) {
          const p = face[i * 4], f = face[i * 4 + 1], s = face[i * 4 + 2], t = face[i * 4 + 3]
          for (const [k, weight] of [[0, 1 - s - t], [1, s], [2, t]]) {
            const at = corners[p].of[out[p].index[f + k]] * 3 + view[2], d = way * view[3] * by
            move[p][at] += d * weight; votes[p][at] += weight
          }
        }
      }
    }
    out.forEach((p, pi) => {
      if (p.name === 'outside') return
      const { of } = corners[pi], from = near[pi].vertex, last = p.vertex.slice(), far = FAR / MM_PER_FINE
      for (let i = 0; i < of.length; i++) for (let k = 0; k < 3; k++) {
        const at = of[i] * 3 + k, v = i * F + k
        if (votes[pi][at]) p.vertex[v] = Math.max(from[v] - far, Math.min(from[v] + far, p.vertex[v] + move[pi][at] / votes[pi][at] / MM_PER_FINE))
      }
      // A step that would turn a face over is not taken. Holding its corners can turn a neighbour, so look again until none does.
      // A byte array keeps `true` as 1.
      for (let held: Record<number, number | boolean> = new Uint8Array(corners[pi].n), turned = true; turned;) {
        turned = false
        for (let f = 0; f < p.index.length; f += 3) {
          if (!turnedOver(from, p.vertex, p.index, f)) continue
          for (let k = 0; k < 3; k++) if (!held[of[p.index[f + k]]]) turned = held[of[p.index[f + k]]] = true
        }
        if (turned) for (let i = 0; i < of.length; i++) if (held[of[i]]) for (let k = 0; k < 3; k++) p.vertex[i * F + k] = last[i * F + k]
      }
    })
  }
  return out
}
