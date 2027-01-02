// The dust of a broken wall as a player's picture has it (#2969): the puff shader of `engine/page/puffs.ts` (`evalPuffFs`, its lumps,
// its sun and sky at three in the afternoon) and the page's GT7 display curve, worked out here over a plain wall with a hole in it and a
// dark room behind. What each pixel gets is the shader's own sum, so how pale dust is where no sun comes is not a guess. Checked beside
// frames the GPU drew of the same scene. No browser and no GPU.
import { WALL_DUST } from '../../../../engine/page/puffs.ts'
import { BASE, type Break, type Drawn, type P3, type View } from './impact-dust.ts'

const dot = (a: readonly number[], b: readonly number[]): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
const mix = (a: number, b: number, t: number): number => a + (b - a) * t
const clamp = (v: number, a: number, b: number): number => Math.min(b, Math.max(a, v))
const smooth = (a: number, b: number, x: number): number => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t) }

/** The sun at three (stage.ts `hour`), its light on smoke and the sky's (march/globals.ts `colours`, by clear day), and the exposure of the frames it was checked beside. */
const SUN: P3 = [-0.757, 0.636, -0.17], SUNLIGHT = [0.92 * 1.85, 0.78 * 1.85, 0.6 * 1.85], FILL = [0.19 * 0.95, 0.28 * 0.95, 0.5 * 0.95], FILL_DOWN = [0.1, 0.1, 0.105], HAZE = [0.28, 0.32, 0.38]
const EXPOSURE = 0.8

const LUMPS = 128
const TEXELS = (() => {
  const t = new Uint8Array(LUMPS * LUMPS * 4)
  let h = 0x9e3779b9
  for (let i = 0; i < t.length; i++) { h ^= h << 13; h ^= h >>> 17; h ^= h << 5; t[i] = h >>> 24 }
  return t
})()
/** One channel of the lumps at `x`, `y`, eased between as `clouds` in the shader. */
function lumps(x: number, y: number, ox: number, oy: number, channel: number): number {
  const cx = Math.floor(x), cy = Math.floor(y), ex = smooth(0, 1, x - cx), ey = smooth(0, 1, y - cy), at = (i: number, j: number) => TEXELS[((((cy + oy + j) % LUMPS) + LUMPS) % LUMPS * LUMPS + (((cx + ox + i) % LUMPS) + LUMPS) % LUMPS) * 4 + channel] / 255
  return mix(mix(at(0, 0), at(1, 0), ex), mix(at(0, 1), at(1, 1), ex), ey)
}
function billow(u: number, v: number, dx: number, dy: number, seed: number): number {
  const ox = (seed * 73) & 127, oy = ((seed * 151) >> 8) & 127
  const a = lumps(u * 2.1 + dx, v * 2.1 + dy, ox, oy, 0), wx = (a - 0.5) * 0.58, wy = (lumps(u * 2.1 + dx, v * 2.1 + dy, ox, oy, 1) - 0.5) * 0.58
  return a * 0.46 + lumps((u + wx) * 3.9 + dx * 1.55, (v + wy) * 3.9 + dy * 1.55, ox, oy, 2) * 0.35
    + lumps((u * 0.8 - v * 0.6) * 7.8 + wx * 1.9 - dx * 1.2, (u * 0.6 + v * 0.8) * 7.8 + wy * 1.9 - dy * 1.2, ox, oy, 3) * 0.19
}

const lms = (c: number[]) => [[0.41222147, 0.53633254, 0.05144599], [0.2119035, 0.68069955, 0.10739696], [0.08830246, 0.28171884, 0.6299787]].map((m) => Math.cbrt(dot(m, c)))
/** The page's display curve (`tonemapGt7`), to linear light of the screen. */
export function shown(c: readonly number[]): number[] {
  const x = c.map((v) => Math.max(0, v * EXPOSURE)), k = 0.556 / 0.75, light = [0.21045426, 0.79361779, -0.00407205]
  const skew = x.map((v) => { if (v >= 0.444) return 0.444 + k * (1 - Math.exp((0.444 - v) / k)); const t = Math.min(v, 0.538); return mix(0.538 * (t / 0.538) ** 1.2, t, smooth(0, 0.538, t)) })
  const src = lms(x), L = dot(src, light), to = dot(lms(skew), light), q = src.map((s) => (to + (s - L) * (1 - smooth(0.98, 1.16, L))) ** 3)
  const scaled = [[4.07674166, -3.30771159, 0.23096993], [-1.268438, 2.6097574, -0.3413194], [0.00419609, -0.70341861, 1.69906252]].map((m) => dot(m, q))
  return skew.map((v, i) => clamp(mix(v, scaled[i], 0.6), 0, 1))
}
/** Linear light of the screen as the eye has it (CIE L*a*b*): L* 0 to 100, and a step of 5 or so is plain to see. */
function lab(c: readonly number[]): number[] {
  const [x, y, z] = [dot([0.4124, 0.3576, 0.1805], c) / 0.9505, dot([0.2126, 0.7152, 0.0722], c), dot([0.0193, 0.1192, 0.9505], c) / 1.089].map((v) => (v > 0.008856 ? Math.cbrt(v) : 7.787 * v + 16 / 116))
  return [116 * y - 16, 500 * (x - y), 200 * (y - z)]
}
/** The light (before exposure) that the curve shows as these 8-bit colours: what the GPU's frames have there. */
function lightOf(srgb: number[]): number[] {
  const want = srgb.map((v) => { const s = v / 255; return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4 }), x = [...want]
  for (let i = 0; i < 60; i++) { const got = shown(x); for (let k = 0; k < 3; k++) x[k] *= (want[k] / Math.max(1e-5, got[k])) ** 0.7 }
  return x
}
const SUNNY = lightOf([245, 229, 196]), SHADED = lightOf([57, 60, 65]), JAMB = lightOf([150, 138, 120]), FLOOR = lightOf([21, 29, 44]), PATCH = lightOf([78, 72, 76]), FAR = lightOf([5, 7, 10])

/** The hole as the picture's wall has it: how wide to each side at `up` cells over the floor, 0 above it. */
export const holeAt = (up: number): number => (up < 0 || up >= 22 ? 0 : up < 12 ? 6 : up < 18 ? 5 : 3)
export interface Picture {
  w: number; h: number
  /** L* of each pixel, how far its colour is from what it is without the dust (L*a*b*), how much of what is behind is hidden, and the colours shown, 0 to 255. */
  seen: Float32Array; moved: Float32Array; hid: Float32Array; rgb: Uint8Array
  /** Of what hides a pixel, the part that the one puff does that does most of it: 1 where a puff stands by itself. */
  alone: Float32Array
  /** The light of the dust alone, before the curve, as if nothing stood behind it: as much of it as it hides. */
  own: Float32Array
  /** Where each pixel's line meets the wall: to the side of the middle of the hole and over the floor. NaN with the eye past the wall. */
  side: Float32Array; up: Float32Array
}
/** The picture of a break (one of the two walls) with these puffs, `w` pixels wide. `oneShade`: every puff the same one shade all over, as no light ever makes it. */
export function picture(puffs: readonly Drawn[], view: View, b: Break, w = 320, oneShade?: readonly number[]): Picture {
  const h = Math.round((w * 9) / 16), n = w * h, hit = b.answers[0].struck[0].at, sunny = b.depth < 100, wall = b.depth + BASE[0], floor = hit[1] - (sunny ? 12 : 10), eye = view.eye
  const open = (y: number, z: number): boolean => Math.abs(z - hit[2]) < holeAt(y - floor)
  const lit = (x: number, y: number, z: number): number => {
    if (!sunny) return 0
    for (const face of [wall, wall + 2]) if (x > face) { const t = (x - face) / -SUN[0]; if (!open(y + SUN[1] * t, z + SUN[2] * t)) return 0 }
    return 1
  }
  const out: Picture = { w, h, seen: new Float32Array(n), moved: new Float32Array(n), hid: new Float32Array(n), alone: new Float32Array(n), own: new Float32Array(n * 3), rgb: new Uint8Array(n * 3), side: new Float32Array(n).fill(NaN), up: new Float32Array(n).fill(NaN) }
  const facing = Math.sqrt(1 - 2 * 0.36)
  const all = puffs.map((p) => {
    const q = p.at.map((v, i) => v - eye[i]), deep = dot(q, view.forward), base = p.colour.map((v) => v ** 2.2), pale = smooth(0.42, 0.82, (p.colour[0] + p.colour[1] + p.colour[2]) / 3)
    const sun = [[-1, -1], [1, -1], [-1, 1], [1, 1]].map(([i, j]) => { const at = p.at.map((v, a) => v - view.forward[a] * facing * p.r * 0.45 + (view.right[a] * i + view.up[a] * j) * 0.6 * p.r); return lit(at[0], at[1], at[2]) })
    return { ...p, deep, x: dot(q, view.right), y: dot(q, view.up), base, pale, sun, drift: [p.seed & 15, p.age * 2.4 + ((p.seed >> 4) & 15)], fade: smooth(0, 0.06, p.age) * (1 - smooth(0.55, 1, p.age)) }
  }).filter((p) => p.deep > 1).sort((a, c) => c.deep - a.deep)
  const towards = [dot(SUN, view.right), dot(SUN, view.up), -dot(SUN, view.forward)], flat = Math.hypot(towards[0], towards[1]), step = [(towards[0] / flat) * 0.14, (towards[1] / flat) * 0.14]
  for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) {
    const o = j * w + i, sx = ((i + 0.5) / w * 2 - 1) * view.tanHalf * (16 / 9), sy = (1 - ((j + 0.5) / h) * 2) * view.tanHalf
    const ray = view.forward.map((f, k) => f + view.right[k] * sx + view.up[k] * sy), at = (t: number): P3 => [eye[0] + ray[0] * t, eye[1] + ray[1] * t, eye[2] + ray[2] * t]
    let far = Infinity, c = FAR
    const onto = (t: number, colour: () => number[]): void => { if (t > 0 && t < far) { far = t; c = colour() } }
    if (ray[0] > 0 && eye[0] < wall) {
      const t = (wall - eye[0]) / ray[0], p = at(t), q = at(t + 2 / ray[0])
      out.side[o] = p[2] - hit[2]; out.up[o] = p[1] - floor
      if (!open(p[1], p[2])) onto(t, () => (sunny ? SUNNY : SHADED))
      else if (!open(q[1], q[2])) onto(t + 1 / ray[0], () => (sunny && q[2] > p[2] ? JAMB : SHADED))
    }
    if (ray[1] < 0) onto((floor - eye[1]) / ray[1], () => { const p = at((floor - eye[1]) / ray[1]); return lit(p[0], p[1], p[2]) ? PATCH : FLOOR })
    if (ray[1] > 0) onto((floor + 34 - eye[1]) / ray[1], () => SHADED)
    onto((Math.sign(ray[2]) * 70 + hit[2] - eye[2]) / ray[2], () => SHADED)
    onto((wall + 104 - eye[0]) / ray[0], () => FAR)
    const light = [...c]
    let clear = 1, most = 0
    for (const p of all) {
      const u = (sx * p.deep - p.x) / p.r, v = (sy * p.deep - p.y) / p.r, r = Math.hypot(u, v)
      if (r >= 1) continue
      const z = Math.sqrt(1 - r * r), front = Math.min(p.r * z * 0.72, 75) * smooth(2.5, 8, p.r), behind = far - Math.max(1, p.deep - front)
      if (behind <= 0) continue
      const lump = billow(u, v, p.drift[0], p.drift[1], p.seed), body = p.seed >= WALL_DUST ? (1 - smooth(0, 1.16, r + (lump - 0.5) * 1.28)) * (1 - smooth(0.66, 1, r)) : (1 - smooth(0.24, 0.88, r + (lump - 0.5) * 1.12)) * (1 - r) ** 1.22
      if (body <= 0.004) continue
      const cover = clamp(p.cover * body * p.fade * smooth(0, 1, behind / (clamp(p.r * 1.4, 1.2, 18) + front)), 0, 1), over = Math.min(cover, 0.88)
      const relief = clamp((lump - billow(u + step[0], v + step[1], p.drift[0], p.drift[1], p.seed)) * 2.2, -0.45, 0.65), face = clamp((u * towards[0] + v * towards[1] + z * towards[2]) * 0.65 + 0.35 + relief * 0.55, 0, 1.25)
      const top = 0.5 + 0.5 * v, rim = (1 - z) ** 2.2 * (0.25 + 0.55 * Math.max(towards[2], 0)), a = u * 0.5 + 0.5, d = v * 0.5 + 0.5, sun = mix(mix(p.sun[0], p.sun[1], a), mix(p.sun[2], p.sun[3], a), d)
      const fold = mix(1, (0.58 + 0.42 * top) * (0.7 + 0.52 * smooth(0.28, 0.72, lump)), p.pale)
      // (What the sun throws forward through the smoke is left out: here it stands behind the eye.)
      for (let k = 0; k < 3; k++) {
        const sky = mix(FILL_DOWN[k], FILL[k], top)
        const gives = oneShade ? oneShade[k] * over : Math.min(1.75, p.base[k] * (mix(sky, Math.max(sky * 1.45, HAZE[k]), p.pale * 0.65) * fold + SUNLIGHT[k] * (face * 0.85 + rim * 0.28) * sun)) * cover
        light[k] = light[k] * (1 - over) + gives
        out.own[o * 3 + k] = out.own[o * 3 + k] * (1 - over) + gives
      }
      clear *= 1 - over
      most = Math.max(most, -Math.log(1 - over))
    }
    const was = shown(c), is = clear < 1 ? shown(light) : was
    const now = lab(is)
    out.seen[o] = now[0]; out.moved[o] = clear < 1 ? Math.hypot(...lab(was).map((v, k) => v - now[k])) : 0; out.hid[o] = 1 - clear; out.alone[o] = clear < 1 ? most / -Math.log(clear) : 0
    for (let k = 0; k < 3; k++) out.rgb[o * 3 + k] = Math.round(255 * (is[k] <= 0.0031308 ? is[k] * 12.92 : 1.055 * is[k] ** (1 / 2.4) - 0.055))
  }
  return out
}

/** What a picture shows of a burst, of each part of the torn rim: how much of it has dust to see, and how far its light and dark parts are apart. */
export interface Burst {
  /** The share of the pixels left of the hole, right of it and over it (from its outer parts to half a metre of wall beside it) whose colour the dust plainly changes. NaN: too little of it in the picture. */
  left: number; right: number; top: number
  /** L* between the tenth darkest and the tenth palest of those pixels, all laid on one background: the mean shade of the cloud itself, so that a cloud of one shade has none, however thin it is in places. */
  form: number
  /** The same of the picture as it is, where the wall and the dark hole behind the dust are in it: not the dust's own. */
  mixed: number
  /** Of the pixels round the hole that dust hides by more than a third, the share where one puff does over four fifths of it: a ball, and not a cloud. */
  balls: number
  /** Along the torn edge, both sides and the top, the longest stretch (cells) with no dust to see. */
  bare: number
  /** How much is hidden of the runner's chest and head, of the gap as wide as they are that leads on past them, and of the whole picture. */
  runner: number; gap: number; all: number
}
/** How far (L*a*b*) a colour must move to count as dust to see at the size a player has it. */
const PLAIN = 6
/** The wall within 4 cells of the torn edge, in stretches of 2 cells: up the left side, over the top from left to right and down the right side. */
const RIM = 25
const rimAt = (s: number, up: number): number => {
  if (up < 20) return Math.abs(s) > holeAt(up) && Math.abs(s) < holeAt(up) + 4 ? (s < 0 ? Math.floor(up / 2) : RIM - 1 - Math.floor(up / 2)) : -1
  return up > 22 && up < 26 && Math.abs(s) < 5 ? 10 + Math.floor((s + 5) / 2) : -1
}
export function burst(p: Picture, view: View): Burst {
  const H = p.h / 2, px = (at: readonly number[]): [number, number] => { const q = at.map((v, i) => v - view.eye[i]), d = dot(q, view.forward) * view.tanHalf; return [p.w / 2 + (dot(q, view.right) / d) * H, H - (dot(q, view.up) / d) * H] }
  const [cx, feet] = px(view.runner), [, head] = px([view.runner[0], view.runner[1] + 19, view.runner[2]]), [, chest] = px([view.runner[0], view.runner[1] + 9, view.runner[2]]), wide = ((feet - head) / 19) * 2.5
  const n = { left: [0, 0], right: [0, 0], top: [0, 0], runner: [0, 0], gap: [0, 0], all: [0, 0] }, dusty: number[] = [], own = [0, 0, 0], rim = Array.from({ length: RIM }, () => [0, 0])
  let thick = 0, lone = 0, hid = 0
  const put = (of: number[], v: number): void => { of[0] += v; of[1]++ }
  for (let o = 0; o < p.hid.length; o++) {
    const x = (o % p.w) + 0.5, y = Math.floor(o / p.w) + 0.5, s = p.side[o], up = p.up[o], across = Math.abs(x - cx)
    put(n.all, p.hid[o])
    if (across < wide && y > head && y < chest) put(n.runner, p.hid[o])
    if (across < wide && y > head && (up < 20 || Number.isNaN(up))) put(n.gap, p.hid[o])
    if (!(up > 0 && up < 28) || across < wide && y > head) continue
    const at = up > 21 && Math.abs(s) < 5 ? n.top : Math.abs(s) > holeAt(Math.min(up, 21)) - 2 && Math.abs(s) < 11 ? (s < 0 ? n.left : n.right) : null
    if (!at) continue
    const moved = p.moved[o] >= PLAIN
    put(at, moved ? 1 : 0)
    if (moved) { dusty.push(o); hid += p.hid[o]; for (let k = 0; k < 3; k++) own[k] += p.own[o * 3 + k] }
    if (p.hid[o] > 1 / 3) { thick++; if (p.alone[o] > 0.8) lone++ }
    const k = rimAt(s, up)
    if (k >= 0) put(rim[k], moved ? 1 : 0)
  }
  const mean = ([sum, count]: number[], least = 1): number => (count >= least ? sum / count : NaN), few = p.hid.length / 100
  const tenths = (of: number[]): number => { of.sort((a, b) => a - b); return of.length ? of[Math.floor(of.length * 0.9)] - of[Math.floor(of.length * 0.1)] : 0 }
  let bare = 0, run = 0
  for (const [sum, count] of rim) { run = count && sum < count / 4 ? run + 2 : 0; bare = Math.max(bare, run) }
  return { left: mean(n.left, few), right: mean(n.right, few), top: mean(n.top, few), form: tenths(dusty.map((o) => lab(shown(own.map((v, k) => p.own[o * 3 + k] + (1 - p.hid[o]) * v / hid)))[0])), mixed: tenths(dusty.map((o) => p.seen[o])), balls: thick ? lone / thick : 0, bare, runner: mean(n.runner), gap: mean(n.gap), all: mean(n.all) }
}
