// Draws building fronts to a PNG with the core alone (#2580): no browser, no graphics card and no city, in seconds.
// It is for shaping an architectural form (core/src/bay/forms) and for looking at a real block before a page is asked.
//
//   node engine/sf/facade-bench.mjs --form Italianate [--scheme 3,7,12] [--out f.png]
//     A made-up street of five lots of that form: a house with a garage, a corner shop with flats over it, a narrow, a
//     wide and a tall one. `--fronts "76x3 76x3s 50x2 120x4 90x5e"` gives your own: width x storeys, then s for shops,
//     g for a garage, e for a fire escape, c for commercial (nobody lives there).
//     Several forms (`--form Italianate,Stick`) go round the lots.
//   node engine/sf/facade-bench.mjs --dist <built city> --at x,z [--eye 1.7] --yaw 90 [--pack architecture.bin]
//     A real street, in metres of the world, looking `yaw` degrees (0 north, 90 east), with the city's architecture.
//
// Common: --core <core.wasm> --size 1600x900 --fov 62 --yaw --pitch --hour 15 --plain (as it was without any form) --slope 0.12 (a hill)
//
// The picture is lit simply (sun, shadow, sky, corners). Judge shape, rhythm and colour here, and light in the game.
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { deflateSync } from 'node:zlib'
import { palette } from '../page/palette.ts'
import { cityArchitecture } from './architecture.mjs'
import { cityHouses } from './houses.mjs'
import { openCore, madeUpStreet, realStreet, world, FRONT } from './facade-street.mjs'

const root = new URL('.', import.meta.url).pathname
const { values: opt } = parseArgs({ options: {
  form: { type: 'string', default: 'Italianate' }, scheme: { type: 'string' }, fronts: { type: 'string' }, out: { type: 'string', default: 'facade.png' },
  core: { type: 'string', default: join(root, '../page/core.wasm') }, size: { type: 'string', default: '1600x900' }, fov: { type: 'string', default: '62' },
  yaw: { type: 'string' }, pitch: { type: 'string', default: '6' }, eye: { type: 'string', default: '1.7' }, at: { type: 'string' }, hour: { type: 'string', default: '15' },
  slope: { type: 'string', default: '0' }, dist: { type: 'string' }, pack: { type: 'string' }, plain: { type: 'boolean', default: false }, programme: { type: 'string' },
} })
const [W, H] = opt.size.split('x').map(Number)
const core = openCore(opt.core)
const started = performance.now()

function view() {
  const at = opt.at?.split(',').map(Number)
  if (opt.dist) {
    const { x, z, feet } = realStreet(core, { dist: opt.dist, at, pack: opt.plain ? null : opt.pack ? readFileSync(opt.pack) : Buffer.concat([cityArchitecture(), cityHouses()]) })
    return { eye: [x, z], yaw: Number(opt.yaw ?? 0), ground: feet }
  }
  const lots = madeUpStreet(core, {
    forms: opt.form.split(','), schemes: opt.scheme?.split(',').map(Number), lots: opt.fronts, plain: opt.plain, programme: opt.programme && Number(opt.programme), slope: Number(opt.slope),
  })
  const low = lots[0].x0, wide = lots.at(-1).x1 - low
  return { eye: at ? at.map((v) => v * 10) : [low + wide * 0.3, FRONT + 260], yaw: Number(opt.yaw ?? 14), ground: core.feet_at(Math.round(low + wide * 0.3), FRONT + 260) }
}
const scene = view()
const { at: sectorAt, kindAt, made } = world(core)
const SIDE = 64

const colours = palette()
// The colour a material has when nothing is painted on it.
const OWN = { 6: [0.09, 0.09, 0.1], 7: [0.4, 0.39, 0.37], 8: [0.32, 0.12, 0.08], 9: [0.68, 0.66, 0.6], 10: [0.25, 0.15, 0.08], 11: [0.05, 0.08, 0.11], 12: [0.3, 0.31, 0.33], 13: [0.08, 0.2, 0.05], 14: [0.16, 0.15, 0.15], 3: [0.12, 0.24, 0.06], 1: [0.18, 0.12, 0.08] }
const albedo = (k) => {
  const c = k >> 8, m = k & 15
  if (m === 11) return [0.045, 0.07, 0.095]
  if (m === 15) return [1, 0.85, 0.6]
  return c ? [colours[c * 4], colours[c * 4 + 1], colours[c * 4 + 2]] : OWN[m] ?? [0.4, 0.4, 0.4]
}

/** The first solid cell along a ray: how far, which cell, which face it came in by, and how large the cell is. */
function cast(ox, oy, oz, dx, dy, dz, most) {
  const o = [ox, oy, oz], d = [dx, dy, dz].map((v) => Math.abs(v) < 1e-9 ? 1e-9 : v), inv = d.map((v) => 1 / v)
  let t = 0, axis = -1
  const p = [Math.floor(ox), Math.floor(oy), Math.floor(oz)]
  // Leaves the cube of `size` cells the ray is in: the step to its far side, and the cell beyond.
  const leave = (size) => {
    let best = Infinity, by = 0
    for (let a = 0; a < 3; a++) {
      const low = Math.floor(p[a] / size) * size, at = ((d[a] > 0 ? low + size : low) - o[a]) * inv[a]
      if (at < best) { best = at; by = a }
    }
    const low = Math.floor(p[by] / size) * size
    const next = d[by] > 0 ? low + size : low - 1
    for (let a = 0; a < 3; a++) if (a !== by) { const from = Math.floor(p[a] / size) * size; p[a] = Math.min(from + size - 1, Math.max(from, Math.floor(o[a] + d[a] * best))) }
    p[by] = next
    t = best
    axis = by
  }
  while (t < most) {
    if (p[1] > 2600 && dy > 0 || p[1] < -200) return null
    const s = sectorAt(p[0] >> 6, p[1] >> 6, p[2] >> 6)
    if (!s.cells) { leave(64); continue }
    const x = p[0] & 63, y = p[1] & 63, z = p[2] & 63
    if (!s.mids[(x >> 4) + 4 * ((z >> 4) + 4 * (y >> 4))]) { leave(16); continue }
    if (!s.leaves[(x >> 2) + 16 * ((z >> 2) + 16 * (y >> 2))]) { leave(4); continue }
    const i = x + SIDE * (z + SIDE * y), k = s.cells[i]
    if (k && axis >= 0) {
      const f = s.fine.get(i)
      if (!f) return { t, x: p[0], y: p[1], z: p[2], k, axis, side: d[axis] > 0 ? -1 : 1, size: 1 }
      const hit = within(f, o, d, inv, p, t, axis)
      if (hit) return hit
    }
    leave(1)
  }
  return null
}
/** As `cast`, among one cell's finer cells. */
function within(f, o, d, inv, p, t, axis) {
  const n = f.side, q = [0, 1, 2].map((a) => Math.min(n - 1, Math.max(0, Math.floor((o[a] + d[a] * t - p[a]) * n))))
  if (axis >= 0) q[axis] = d[axis] > 0 ? 0 : n - 1
  for (;;) {
    const k = f.cells[q[0] + n * (q[2] + n * q[1])]
    if (k) return { t, x: p[0], y: p[1], z: p[2], k, axis, side: d[axis] > 0 ? -1 : 1, size: 1 / n }
    let best = Infinity, by = 0
    for (let a = 0; a < 3; a++) { const at = (p[a] + (q[a] + (d[a] > 0 ? 1 : 0)) / n - o[a]) * inv[a]; if (at < best) { best = at; by = a } }
    q[by] += d[by] > 0 ? 1 : -1
    t = best
    axis = by
    if (q[by] < 0 || q[by] >= n) return null
  }
}

const rad = Math.PI / 180
const yaw = scene.yaw * rad, pitch = Number(opt.pitch) * rad
const ahead = [Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), -Math.cos(yaw) * Math.cos(pitch)]
const right = [Math.cos(yaw), 0, Math.sin(yaw)]
const up = [-Math.sin(yaw) * Math.sin(pitch), Math.cos(pitch), Math.cos(yaw) * Math.sin(pitch)]
const eye = [scene.eye[0], scene.ground + Number(opt.eye) * 10, scene.eye[1]]
const lens = Math.tan(Number(opt.fov) * rad / 2)
// The sun goes from east through south to west.
const turn = (Number(opt.hour) - 12) / 6 * 80 * rad, height = (52 - Math.abs(Number(opt.hour) - 12) * 6) * rad
const sun = [-Math.sin(turn) * Math.cos(height), Math.sin(height), Math.cos(turn) * Math.cos(height)]
const SUN = [3.1, 2.75, 2.3], SKY = [0.62, 0.74, 0.95], BOUNCE = [0.3, 0.27, 0.23]
const pixels = Buffer.alloc((W * 3 + 1) * H)
const curve = (v) => Math.round(255 * Math.min(1, Math.max(0, (v * (2.51 * v + 0.03)) / (v * (2.43 * v + 0.59) + 0.14))) ** (1 / 2.2))
const skyAt = (dy) => { const h = Math.max(0, dy); return [0.62 - h * 0.45, 0.76 - h * 0.4, 0.98 - h * 0.2] }
for (let py = 0; py < H; py++) for (let px = 0; px < W; px++) {
  const a = (2 * (px + 0.5) / W - 1) * lens, b = (1 - 2 * (py + 0.5) / H) * lens * H / W
  const d = ahead.map((v, i) => v + right[i] * a + up[i] * b), n = Math.hypot(...d)
  const [dx, dy, dz] = d.map((v) => v / n)
  const hit = cast(eye[0], eye[1], eye[2], dx, dy, dz, opt.dist ? 1800 : 900)
  let c = skyAt(dy)
  if (hit) {
    const N = [0, 0, 0]
    N[hit.axis] = hit.side
    const at = [eye[0] + dx * hit.t, eye[1] + dy * hit.t, eye[2] + dz * hit.t].map((v, i) => v + N[i] * 0.02)
    // Corners: how many of the cells that touch this one's face, weighted towards the point, are solid.
    const [u, v] = [[1, 2], [0, 2], [0, 1]][hit.axis]
    const cell = [hit.x + N[0], hit.y + N[1], hit.z + N[2]]
    const fu = at[u] - Math.floor(at[u]), fv = at[v] - Math.floor(at[v])
    let shut = 0
    for (const [i, w] of [[-1, 1 - fu], [1, fu]]) { const q = [...cell]; q[u] += i; if (kindAt(...q)) shut += w * 0.5 }
    for (const [i, w] of [[-1, 1 - fv], [1, fv]]) { const q = [...cell]; q[v] += i; if (kindAt(...q)) shut += w * 0.5 }
    const open = 1 - Math.min(0.75, shut * 0.7)
    const facing = Math.max(0, N[0] * sun[0] + N[1] * sun[1] + N[2] * sun[2])
    const lit = facing > 0 && !cast(at[0], at[1], at[2], ...sun, 420) ? facing : 0
    const base = albedo(hit.k), glass = (hit.k & 15) === 11
    c = base.map((m, i) => m * (SUN[i] * lit + (SKY[i] * (0.55 + 0.45 * Math.max(0, N[1])) + BOUNCE[i]) * open * 0.62))
    if (glass) { const r = [dx, dy, dz]; r[hit.axis] *= -1; const s = skyAt(r[1]); c = c.map((m, i) => m + s[i] * (0.16 + 0.5 * (1 - Math.abs(d[hit.axis] / n)) ** 3)) }
    const haze = 1 - Math.exp(-hit.t / 14000)
    c = c.map((m, i) => m + (skyAt(0.05)[i] - m) * haze)
  }
  pixels.set(c.map(curve), py * (W * 3 + 1) + 1 + px * 3)
}

const crcs = Uint32Array.from({ length: 256 }, (_, i) => { for (let j = 0; j < 8; j++) i = i & 1 ? 0xedb88320 ^ i >>> 1 : i >>> 1; return i >>> 0 })
const chunk = (name, data) => {
  const body = Buffer.concat([Buffer.from(name), data]), out = Buffer.alloc(body.length + 8)
  let c = 0xffffffff
  for (const v of body) c = crcs[(c ^ v) & 255] ^ c >>> 8
  out.writeUInt32BE(data.length)
  body.copy(out, 4)
  out.writeUInt32BE((c ^ 0xffffffff) >>> 0, body.length + 4)
  return out
}
const size = Buffer.alloc(13)
size.writeUInt32BE(W)
size.writeUInt32BE(H, 4)
size.set([8, 2, 0, 0, 0], 8)
writeFileSync(opt.out, Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', size), chunk('IDAT', deflateSync(pixels)), chunk('IEND', Buffer.alloc(0))]))
console.log(`${opt.out}: ${W}x${H}, ${made()} sectors, ${((performance.now() - started) / 1000).toFixed(1)} s`)
