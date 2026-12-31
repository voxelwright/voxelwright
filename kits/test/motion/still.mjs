// A still picture of a posed figure and what it holds, drawn on the CPU: for looking at a pose beside its numbers without a
// browser or the graphics card's queue. Flat colours by garment, one light, the weapon in orange; what is inside the body
// is hidden by it, as in the game.
import { deflateSync } from 'node:zlib'

const crc = (() => { const t = Int32Array.from({ length: 256 }, (_, n) => { for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ n >>> 1 : n >>> 1; return n }); return (b) => { let c = -1; for (const x of b) c = t[(c ^ x) & 255] ^ c >>> 8; return (c ^ -1) >>> 0 } })()
export function png(width, height, rgb) {
  const rows = Buffer.alloc(height * (width * 3 + 1))
  for (let y = 0; y < height; y++) Buffer.from(rgb.buffer, y * width * 3, width * 3).copy(rows, y * (width * 3 + 1) + 1)
  const chunk = (name, data) => { const b = Buffer.alloc(data.length + 12); b.writeUInt32BE(data.length); b.write(name, 4); data.copy(b, 8); b.writeUInt32BE(crc(b.subarray(4, data.length + 8)), data.length + 8); return b }
  const head = Buffer.alloc(13)
  head.writeUInt32BE(width); head.writeUInt32BE(height, 4); head[8] = 8; head[9] = 2
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', head), chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))])
}

const COLOURS = [[214, 168, 140], [70, 52, 40], [224, 224, 220], [72, 92, 120], [96, 118, 150], [70, 72, 80], [40, 40, 44]]
/** `pose`: `{ h, J, m, anchor }` as drawn; `turns`: where to look from, radians round the figure from its front, one picture beside the other. */
export function picture(asset, body, pose, held, turns, { width = 760, height = 1000, high = 19.5 } = {}) {
  const W = width * turns.length, rgb = new Uint8Array(W * height * 3).fill(236), deep = new Float32Array(W * height).fill(-Infinity), scale = height / high
  body.pose(pose.J, pose.m, pose.anchor)
  const m = pose.m, long = Math.hypot(m[0], m[1], m[2]), axes = [0, 4, 8].map((o) => [m[o] / long, m[o + 1] / long, m[o + 2] / long]), feet = [m[12] + pose.anchor[0], m[13] + pose.anchor[1], m[14] + pose.anchor[2]]
  const local = (w) => { const d = [w[0] - feet[0], w[1] - feet[1], w[2] - feet[2]]; return axes.map((a) => a[0] * d[0] + a[1] * d[1] + a[2] * d[2]) }
  const all = Array.from({ length: asset.vertexCount }, (_, v) => local(body.drawn(v))), h = pose.h
  const weapon = held.corners.map((p) => local([0, 1, 2].map((k) => h[9 + k] + h[k] * p[0] + h[3 + k] * p[1] + h[6 + k] * p[2])))
  turns.forEach((turn, n) => {
    const c = Math.cos(turn), s = Math.sin(turn)
    // (Facing -z. From the front its right is on the left of the picture.)
    const see = (p) => [(n + 0.5) * width + (-c * p[0] - s * p[2]) * scale, height * 0.95 - p[1] * scale, s * p[0] - c * p[2]]
    const face = (a, b, d, colour) => {
      const A = see(a), B = see(b), C = see(d), area = (B[0] - A[0]) * (C[1] - A[1]) - (B[1] - A[1]) * (C[0] - A[0])
      if (Math.abs(area) < 1e-6) return
      const u = [B[0] - A[0], B[1] - A[1], (B[2] - A[2]) * scale], v = [C[0] - A[0], C[1] - A[1], (C[2] - A[2]) * scale], q = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]], l = Math.hypot(...q) || 1, sign = q[2] < 0 ? -1 : 1
      const light = 0.34 + 0.66 * Math.max(0, sign * (q[0] * -0.45 + q[1] * -0.62 + q[2] * 0.64) / l)
      for (let y = Math.max(0, Math.ceil(Math.min(A[1], B[1], C[1]))); y <= Math.min(height - 1, Math.max(A[1], B[1], C[1])); y++) for (let x = Math.max(n * width, Math.ceil(Math.min(A[0], B[0], C[0]))); x <= Math.min((n + 1) * width - 1, Math.max(A[0], B[0], C[0])); x++) {
        const w1 = ((x - A[0]) * (C[1] - A[1]) - (y - A[1]) * (C[0] - A[0])) / area, w2 = ((B[0] - A[0]) * (y - A[1]) - (B[1] - A[1]) * (x - A[0])) / area
        if (w1 < 0 || w2 < 0 || w1 + w2 > 1) continue
        const z = A[2] + w1 * (B[2] - A[2]) + w2 * (C[2] - A[2]), o = y * W + x
        if (z <= deep[o]) continue
        deep[o] = z
        for (let k = 0; k < 3; k++) rgb[o * 3 + k] = Math.min(255, colour[k] * light)
      }
    }
    for (const p of asset.primitives) for (let i = p.firstIndex, e = i + p.indexCount; i + 2 < e; i += 3) face(all[asset.indices[i]], all[asset.indices[i + 1]], all[asset.indices[i + 2]], COLOURS[p.materialIndex % COLOURS.length])
    for (let i = 0; i < weapon.length; i += 3) face(weapon[i], weapon[i + 1], weapon[i + 2], [240, 120, 30])
  })
  return png(W, height, rgb)
}
