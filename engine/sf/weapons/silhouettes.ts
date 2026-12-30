#!/usr/bin/env node
// Cut each weapon's picture for the HUD from the model the player holds.
//   node engine/sf/weapons/silhouettes.ts           write engine/page/weapon-silhouettes.ts
//   node engine/sf/weapons/silhouettes.ts --check   exit 1 when that file is older than a model
// The right side of the model, muzzle to the right, drawn flat into a depth map. A deep step between two parts is cut
// out as a thin line, so a magazine or a sight reads as a part of its own. The outline is traced as one SVG path in a
// 64 by 32 box.
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import type { Floats } from '../shapes.ts'
import { parseWeaponGlb, WEAPON_GLB_VERTEX_FLOATS as STRIDE, type WeaponGlbAsset } from '../../page/weapon-mesh.ts'

const HERE = new URL('./', import.meta.url)
export const OUT = new URL('../../page/weapon-silhouettes.ts', import.meta.url)
/**
 * The tool's name in the game, its model, how deep a step (share of its length) is cut as a line, and how long it is drawn
 * in units of the box: a pistol shorter than a rifle, though not as short as it is.
 */
const WEAPONS: [name: string, file: string, step: number, long: number][] = [
  ['6.7 Pistol', 'sixSeven', 0.022, 34],
  ['Deagle .50', 'deagle', 0.012, 38],
  ['Mac-10', 'mac10', 0.012, 46],
  ['AK47', 'ak47', 0.012, 60],
  ['AWP', 'awp', 0.012, 63],
  ['Rocket', 'rocket', 0.02, 63],
  ['Laser', 'laser', 0.02, 41],
]
const BOX_W = 64, BOX_H = 32
/** Raster pixels to one unit of the box, the width of a cut in units, and the tolerance of the traced line in units. */
const PX = 20, CUT = 0.42, TOLERANCE = 0.055, SMALLEST = 0.35

const glb = (file: string) => readFileSync(new URL(`${file}.glb`, HERE))
export const sourceHash = () => {
  const h = createHash('sha256')
  for (const [name, file, step, long] of WEAPONS) h.update(`${name}\0${step}\0${long}\0`).update(glb(file))
  return h.update([PX, CUT, TOLERANCE, SMALLEST].join()).digest('hex').slice(0, 16)
}

/** The model's side view: `depth` is `W` by `H` pixels, `length` the model's own. */
interface SideView { depth: Floats; W: number; H: number; length: number }
/** A place on the picture. */
type Point = [x: number, y: number]

/** The model's side view as a depth map: how near each pixel is to an eye on its right, NaN where it is not. */
function sideView(asset: WeaponGlbAsset, long: number): SideView {
  let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity
  const tris: number[][] = []
  for (const { vertices: v, indices } of asset.primitives) for (let i = 0; i < indices.length; i += 3) {
    const t: number[] = []
    for (let k = 0; k < 3; k++) {
      // (`handR` cells: x to the right, -y forward, -z up.)
      const o = indices[i + k] * STRIDE, u = -v[o + 1], w = v[o + 2]
      t.push(u, w, v[o])
      x0 = Math.min(x0, u); x1 = Math.max(x1, u); y0 = Math.min(y0, w); y1 = Math.max(y1, w)
    }
    tris.push(t)
  }
  const s = Math.min(long / (x1 - x0), (BOX_H - 1) / (y1 - y0)) * PX
  const W = BOX_W * PX, H = BOX_H * PX, ox = (W - (x1 - x0) * s) / 2 - x0 * s, oy = (H - (y1 - y0) * s) / 2 - y0 * s
  const depth = new Float32Array(W * H).fill(NaN)
  for (const [ax, ay, az, bx, by, bz, cx, cy, cz] of tris) {
    const X0 = ax * s + ox, Y0 = ay * s + oy, X1 = bx * s + ox, Y1 = by * s + oy, X2 = cx * s + ox, Y2 = cy * s + oy
    const det = (X1 - X0) * (Y2 - Y0) - (X2 - X0) * (Y1 - Y0)
    if (Math.abs(det) < 1e-9) continue
    const l = Math.max(0, Math.ceil(Math.min(X0, X1, X2) - 0.5)), r = Math.min(W - 1, Math.floor(Math.max(X0, X1, X2) - 0.5))
    const t = Math.max(0, Math.ceil(Math.min(Y0, Y1, Y2) - 0.5)), b = Math.min(H - 1, Math.floor(Math.max(Y0, Y1, Y2) - 0.5))
    for (let y = t; y <= b; y++) for (let x = l; x <= r; x++) {
      const px = x + 0.5 - X0, py = y + 0.5 - Y0
      const m = (px * (Y2 - Y0) - (X2 - X0) * py) / det, n = ((X1 - X0) * py - px * (Y1 - Y0)) / det
      if (m < -1e-6 || n < -1e-6 || m + n > 1 + 1e-6) continue
      const d = az + (bz - az) * m + (cz - az) * n, at = y * W + x
      if (!(depth[at] >= d)) depth[at] = d
    }
  }
  return { depth, W, H, length: x1 - x0 }
}

/** What is lit: the model, less a thin line on the far side of every deep step. Softened, so the trace runs between pixels. */
function lit({ depth, W, H, length }: SideView, step: number) {
  const on = new Float32Array(W * H), deep = step * length, r = Math.round(CUT * PX)
  for (let i = 0; i < on.length; i++) on[i] = Number.isNaN(depth[i]) ? 0 : 1
  const cut = new Uint8Array(W * H)
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = y * W + x
    if (!on[i]) continue
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const X = x + dx, Y = y + dy
      if (X < 0 || Y < 0 || X >= W || Y >= H || Number.isNaN(depth[Y * W + X]) || depth[Y * W + X] - depth[i] < deep) continue
      // (Away from the nearer part, so its own edge keeps its shape.)
      for (let k = 0; k < r; k++) { const u = x - dx * k, v = y - dy * k; if (u >= 0 && v >= 0 && u < W && v < H) cut[v * W + u] = 1 }
    }
  }
  for (let i = 0; i < on.length; i++) if (cut[i]) on[i] = 0
  const soft = new Float32Array(W * H), R = 3
  const pass = (from: Floats, to: Floats, step1: number, len: number, step2: number, count: number) => {
    for (let a = 0; a < count; a++) for (let b = 0; b < len; b++) {
      let sum = 0
      for (let k = -R; k <= R; k++) { const c = b + k; if (c >= 0 && c < len) sum += from[a * step2 + c * step1] }
      to[a * step2 + b * step1] = sum / (R * 2 + 1)
    }
  }
  pass(on, soft, 1, W, W, H)
  const out = new Float32Array(W * H)
  pass(soft, out, W, H, 1, W)
  return out
}

/** The lines where `f` crosses one half, as closed loops (marching squares). */
function loops(f: Floats, W: number, H: number) {
  const at = (x: number, y: number) => (x < 0 || y < 0 || x >= W || y >= H ? 0 : f[y * W + x])
  const next = new Map<string, [from: Point, to: Point][]>(), key = (p: Point) => `${p[0].toFixed(4)},${p[1].toFixed(4)}`
  const add = (a: Point, b: Point) => { const k = key(a); if (!next.has(k)) next.set(k, []); next.get(k)!.push([a, b]) }
  for (let y = -1; y < H; y++) for (let x = -1; x < W; x++) {
    const a = at(x, y), b = at(x + 1, y), c = at(x + 1, y + 1), d = at(x, y + 1)
    const code = (a > 0.5 ? 1 : 0) | (b > 0.5 ? 2 : 0) | (c > 0.5 ? 4 : 0) | (d > 0.5 ? 8 : 0)
    if (code === 0 || code === 15) continue
    const mix = (p: number, q: number) => (0.5 - p) / (q - p)
    const T = (): Point => [x + mix(a, b), y], R = (): Point => [x + 1, y + mix(b, c)], B = (): Point => [x + mix(d, c), y + 1], L = (): Point => [x, y + mix(a, d)]
    // (Lit on the right of every step, so each loop closes on itself.)
    switch (code) {
      case 1: add(L(), T()); break
      case 2: add(T(), R()); break
      case 3: add(L(), R()); break
      case 4: add(R(), B()); break
      case 5: add(L(), T()); add(R(), B()); break
      case 6: add(T(), B()); break
      case 7: add(L(), B()); break
      case 8: add(B(), L()); break
      case 9: add(B(), T()); break
      case 10: add(T(), R()); add(B(), L()); break
      case 11: add(B(), R()); break
      case 12: add(R(), L()); break
      case 13: add(R(), T()); break
      case 14: add(T(), L()); break
    }
  }
  const out: Point[][] = []
  for (const [k0, list] of next) while (list.length) {
    const loop: Point[] = []
    let k = k0
    for (;;) {
      const seg = next.get(k)?.pop()
      if (!seg) break
      loop.push(seg[0])
      k = key(seg[1])
    }
    if (loop.length > 3) out.push(loop)
  }
  return out
}

const area = (p: Point[]) => p.reduce((s, [x, y], i) => { const [u, v] = p[(i + 1) % p.length]; return s + x * v - u * y }, 0) / 2
/** Douglas–Peucker, on a stack. */
function simplify(p: Point[], eps: number) {
  const keep = new Uint8Array(p.length), stack = [[0, p.length - 1]]
  keep[0] = keep[p.length - 1] = 1
  while (stack.length) {
    const [a, b] = stack.pop()!
    const [ax, ay] = p[a], dx = p[b][0] - ax, dy = p[b][1] - ay, len = Math.hypot(dx, dy)
    let far = 0, at = -1
    for (let i = a + 1; i < b; i++) {
      const d = len > 1e-9 ? Math.abs((p[i][0] - ax) * dy - (p[i][1] - ay) * dx) / len : Math.hypot(p[i][0] - ax, p[i][1] - ay)
      if (d > far) { far = d; at = i }
    }
    if (far > eps) { keep[at] = 1; stack.push([a, at], [at, b]) }
  }
  return p.filter((_, i) => keep[i])
}

export function silhouette(file: string, step: number, long: number) {
  const view = sideView(parseWeaponGlb(glb(file)), long)
  const f = lit(view, step), n = (v: number) => String(Math.round(v * 100) / 100)
  let d = ''
  for (const loop of loops(f, view.W, view.H)) {
    const p = loop.map(([x, y]): Point => [(x + 0.5) / PX, (y + 0.5) / PX])
    if (Math.abs(area(p)) < SMALLEST) continue
    // (Opened at the point farthest from its first, or the closing line has no length to measure from.)
    let far = 0
    p.forEach((q, i) => { if (Math.hypot(q[0] - p[0][0], q[1] - p[0][1]) > Math.hypot(p[far][0] - p[0][0], p[far][1] - p[0][1])) far = i })
    const s = [...simplify(p.slice(0, far + 1), TOLERANCE), ...simplify([...p.slice(far), p[0]], TOLERANCE).slice(1, -1)]
    if (s.length > 2) d += `M${s.map(([x, y]) => `${n(x)} ${n(y)}`).join('L')}z`
  }
  return d
}

export function build() {
  const rows = WEAPONS.map(([name, file, step, long]) => `  '${name}': '${silhouette(file, step, long)}',`)
  return `// Generated by engine/sf/weapons/silhouettes.ts from the weapon models beside it. Do not edit: run that again.
/** The models and settings these were cut from. */
export const SILHOUETTE_SOURCE = '${sourceHash()}'
/** Each weapon from its right side, muzzle to the right: one path in a 64 by 32 box, filled even-odd. */
export const WEAPON_SILHOUETTES: Readonly<Record<string, string>> = {
${rows.join('\n')}
}
`
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv.includes('--check')) {
    const current = readFileSync(OUT, 'utf8').includes(`SILHOUETTE_SOURCE = '${sourceHash()}'`)
    console.log(current ? 'ok  weapon silhouettes match the models' : 'fail  a weapon model changed: run node engine/sf/weapons/silhouettes.ts')
    process.exit(current ? 0 : 1)
  }
  const text = build()
  writeFileSync(OUT, text)
  console.log(`wrote ${fileURLToPath(OUT)} (${(text.length / 1024).toFixed(1)} KB, ${WEAPONS.length} weapons)`)
}
