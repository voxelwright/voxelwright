// Pictures of a fitted take, drawn on the CPU: the skinned rig from the side and from behind, one column a frame.
import { deflateSync, crc32 } from 'node:zlib'
import { writeFileSync, type PathOrFileDescriptor } from 'node:fs'
import { pose, skin, fromQuat } from './rig.ts'
import { fitter } from './fit.ts'
import type { FittedFrame } from './fit.ts'

export type StripView = 'side' | 'back' | 'top'

export function png(file: PathOrFileDescriptor, w: number, h: number, rgb: Uint8Array) {
  const raw = Buffer.alloc(h * (w * 3 + 1))
  for (let y = 0; y < h; y++) Buffer.from(rgb.buffer, rgb.byteOffset + y * w * 3, w * 3).copy(raw, y * (w * 3 + 1) + 1)
  const part = (t: string, d: Buffer) => { const b = Buffer.alloc(12 + d.length); b.writeUInt32BE(d.length); b.write(t, 4, 'latin1'); d.copy(b, 8); b.writeUInt32BE(crc32(b.subarray(4, 8 + d.length)), 8 + d.length); return b }
  const head = Buffer.alloc(13); head.writeUInt32BE(w); head.writeUInt32BE(h, 4); head[8] = 8; head[9] = 2
  writeFileSync(file, Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), part('IHDR', head), part('IDAT', deflateSync(raw, { level: 6 })), part('IEND', Buffer.alloc(0))]))
}

let tint: number[][]
/** One picture a frame, `size` pixels a cell. */
export function strip(file: PathOrFileDescriptor, rows: [frames: FittedFrame[], view: StripView][], size = 260) {
  const { rig } = fitter(), A = rig.asset
  tint ??= Array.from({ length: A.vertexCount }, (_, v) => {
    let best = 0
    for (let i = 1; i < 4; i++) if (A.skinWeights[v * 4 + i] > A.skinWeights[v * 4 + best]) best = i
    const n = rig.names[A.skinJoints[v * 4 + best]]
    return n.startsWith('Left') ? [90, 170, 255] : n.startsWith('Right') ? [255, 150, 80] : [205, 205, 200]
  })
  const cols = Math.max(...rows.map((r) => r[0].length)), W = cols * size, H = rows.length * size, rgb = new Uint8Array(W * H * 3), depth = new Float32Array(W * H).fill(Infinity)
  for (let i = 0; i < rgb.length; i += 3) { rgb[i] = 26; rgb[i + 1] = 32; rgb[i + 2] = 40 }
  const s = size / 2.05, idx = A.indices
  rows.forEach(([frames, view], r) => frames.forEach((f, c) => {
    const [rx, rz, h] = f.root, V = skin(rig, pose(rig, f.local.map(fromQuat), f.hip, f.root)), S = Math.sin(h), C = Math.cos(h)
    const ox = c * size, oy = r * size, floor = view === 'top' ? size / 2 : size * 0.93, P = new Float32Array(V.length)
    for (let i = 0; i < V.length; i += 3) {
      const x = V[i] - rx, z = V[i + 2] - rz, ahead = -x * S - z * C, right = x * C - z * S
      if (view === 'side') { P[i] = ox + size / 2 + ahead * s; P[i + 1] = oy + floor - V[i + 1] * s; P[i + 2] = -right }
      else if (view === 'back') { P[i] = ox + size / 2 + right * s; P[i + 1] = oy + floor - V[i + 1] * s; P[i + 2] = ahead }
      else { P[i] = ox + size / 2 + right * s; P[i + 1] = oy + floor - ahead * s; P[i + 2] = -V[i + 1] }
    }
    if (view !== 'top') for (let x = ox + 4; x < ox + size - 4; x++) { const i = (oy + Math.round(floor)) * W + x; rgb[i * 3] = 95; rgb[i * 3 + 1] = 110; rgb[i * 3 + 2] = 125 }
    for (let t = 0; t < idx.length; t += 3) {
      const a = idx[t] * 3, b = idx[t + 1] * 3, d = idx[t + 2] * 3, ux = P[b] - P[a], uy = P[b + 1] - P[a + 1], vx = P[d] - P[a], vy = P[d + 1] - P[a + 1], area = ux * vy - uy * vx
      if (Math.abs(area) < 1e-6) continue
      const uz = (P[b + 2] - P[a + 2]) * s, vz = (P[d + 2] - P[a + 2]) * s, nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, l = Math.hypot(nx, ny, area) || 1
      const light = 0.35 + 0.45 * Math.abs(area) / l + 0.2 * Math.max(0, (ny / l) * Math.sign(area)), col = tint[idx[t]]
      const x0 = Math.max(ox, Math.floor(Math.min(P[a], P[b], P[d]))), x1 = Math.min(ox + size - 1, Math.ceil(Math.max(P[a], P[b], P[d]))), y0 = Math.max(oy, Math.floor(Math.min(P[a + 1], P[b + 1], P[d + 1]))), y1 = Math.min(oy + size - 1, Math.ceil(Math.max(P[a + 1], P[b + 1], P[d + 1])))
      for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
        const px = x + 0.5 - P[a], py = y + 0.5 - P[a + 1], u = (px * vy - py * vx) / area, v = (ux * py - uy * px) / area
        if (u < 0 || v < 0 || u + v > 1) continue
        const z = P[a + 2] + u * (P[b + 2] - P[a + 2]) + v * (P[d + 2] - P[a + 2]), i = y * W + x
        if (z < depth[i]) { depth[i] = z; for (let k = 0; k < 3; k++) rgb[i * 3 + k] = col[k] * light }
      }
    }
    // Contacts as four marks under the feet: heel and ball, left and right.
    f.contacts.forEach((on, i) => { if (on) for (let y = 0; y < 5; y++) for (let x = 0; x < 9; x++) { const q = (oy + size - 8 + y) * W + ox + 10 + i * 12 + x, m = i < 2 ? [90, 170, 255] : [255, 150, 80]; for (let e = 0; e < 3; e++) rgb[q * 3 + e] = m[e] } })
  }))
  png(file, W, H, rgb)
}
