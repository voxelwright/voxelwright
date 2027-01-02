// The dust of a powered run's breaks on the page's own puffs, over a stand-in GPU device, and how much of the picture it hides (#2969).
// Three breaks of the saved line: where the eye and the runner were (every 50 ms), and the cells that went, by the core's own lumps.
// Places are in cells from `BASE`. Used by `impact-dust.test.ts`.
import type { Crumbs } from '../../../../engine/page/crumbs.ts'
import { puffs, type Puffs } from '../../../../engine/page/puffs.ts'
import { emitToldDustEffects } from '../../places/sf/main/physics-mover-effects.ts'

export type P3 = [number, number, number]
type Args = Parameters<typeof emitToldDustEffects>
export type DustRow = Args[0][number]
export type StruckRow = NonNullable<Args[7]>[number]
/** What one answer of the mover tells, `after` seconds from the first. */
export interface Answer { after: number; dust: DustRow[]; struck: StruckRow[] }
/** `views`: ms, eye, yaw, where the runner is drawn (their soles). `slant`: how far the wall is turned from square to the run; `turned`: they steer after it. `hole`: how wide it is to each side of where they met it, if not 5. */
export interface Break { name: string; views: number[][]; answers: Answer[]; depth: number; slant?: number; turned?: boolean; hole?: number }

export const BASE: P3 = [509152, 0, 706884]
const PITCH = -0.12, TAN_HALF = Math.tan((75 * Math.PI) / 360), ASPECT = 16 / 9

const dustRows = (rows: number[][]): DustRow[] => rows.map(([x, y, z, kind, amount]) => ({ at: [x + BASE[0], y, z + BASE[2]], kind, amount }))
export const struckRow = (at: P3, push: number, kindB: number, more: Partial<StruckRow> = {}): StruckRow =>
  ({ a: 4, b: 0, at: [at[0] + BASE[0], at[1], at[2] + BASE[2]], speed: 40, push, kindA: 12, kindB, flags: 13, took: [10, 0], way: [-1, 0, 0], ...more })

export const BREAKS: Break[] = [
  {
    name: 'back wall', depth: 67,
    views: [[0,29.2,178.6,1.6,1.491,65,156.5,-4.9],[50,31.3,179.0,1.6,1.491,68.4,156.7,-5.0],[100,35.3,179.0,0.9,1.491,72.4,156.7,-5.3],[150,41.6,178.6,-0.3,1.491,76.2,156.4,-5.6],[200,50.1,177.5,-1.9,1.491,79.9,155.9,-5.9],[250,59.7,176.2,-3.4,1.491,83.6,155.5,-6.2],[300,66.3,175.3,-4.4,1.491,85.9,155.2,-6.4],[350,74.1,174.2,-5.5,1.491,89.5,154.8,-6.7],[400,79.6,173.5,-6.0,1.491,93.0,154.5,-7.0],[450,83.7,173.1,-6.2,1.491,96.5,154.2,-7.2],[500,87.6,172.9,-6.2,1.491,101.2,154,-7.6],[550,90.1,172.9,-6.1,1.491,104.7,153.9,-7.9],[600,92.2,173.0,-6.0,1.491,108.2,153.8,-8.2],[650,94.2,173.2,-5.8,1.491,111.7,153.8,-8.5],[700,96.2,173.4,-5.7,1.491,115.2,153.8,-8.7],[750,98.0,173.6,-5.5,1.491,118.6,153.8,-9.0],[800,99.8,173.9,-5.4,1.491,122.1,153.8,-9.3],[850,101.6,174.2,-5.2,1.491,125.6,153.9,-9.6],[900,103.2,174.5,-5.1,1.491,129.1,153.9,-9.8],[950,104.9,174.8,-5.0,1.491,132.6,153.9,-10.1],[1000,106.5,175.2,-4.8,1.491,136.1,154.0,-10.4]],
    answers: [
      { after: 0, struck: [struckRow([65, 166.5, -4.7], 1785, 9)], dust: dustRows([[67,157,-8,9,4],[68,157,-8,9,4],[67,159,-8,9,6],[68,159,-8,9,6],[67,162,-8,9,6],[68,162,-8,9,6],[67,165,-8,9,6],[68,165,-8,9,6],[67,168,-8,9,6],[68,168,-8,9,6],[67,171,-8,9,6],[68,171,-8,9,6],[67,174,-8,9,4],[68,174,-8,9,4],[67,157,-6,9,6],[68,157,-6,9,6],[67,159,-6,9,9],[68,159,-6,9,9],[67,162,-6,9,9],[68,162,-6,9,9],[67,165,-6,9,9],[68,165,-6,9,9],[67,168,-6,9,9],[68,168,-6,9,9],[67,171,-6,9,9],[68,171,-6,9,9],[67,174,-6,9,6],[68,174,-6,9,6],[67,157,-3,9,2],[68,157,-3,9,2],[67,159,-3,9,3],[68,159,-3,9,3],[67,162,-3,9,3],[68,162,-3,9,3],[67,165,-3,9,3],[68,165,-3,9,3],[67,168,-3,9,3],[68,168,-3,9,3],[67,171,-3,9,3],[68,171,-3,9,3],[67,174,-3,9,2],[68,174,-3,9,2]]) },
      { after: 0.016, struck: [struckRow([65.9, 166.6, -4.8], 568, 10)], dust: dustRows([[70,154,-6,10,6],[70,156,-6,10,9],[70,159,-6,10,9],[71,154,-5,10,4],[71,156,-5,10,6],[71,159,-5,10,6],[70,154,-3,10,2],[71,154,-3,10,6],[70,156,-3,10,3],[71,156,-3,10,9],[70,159,-3,10,3],[71,159,-3,10,9],[71,162,-2,10,4]]) },
    ],
  },
  {
    name: 'partition', depth: 274,
    views: [[0,220.3,178.8,-10.8,1.491,272.1,154.0,-21.2],[50,224.8,178.7,-11.3,1.491,275.9,154.0,-21.5],[100,229.5,178.4,-11.9,1.491,278.4,154.0,-21.7],[150,237.7,177.6,-13.2,1.491,282.1,154.0,-22.0],[200,246.5,176.8,-14.8,1.491,285.7,154.0,-22.3],[250,256.2,175.8,-16.5,1.491,289.3,154.0,-22.6],[300,265.4,174.9,-18.0,1.491,292.8,154.0,-22.9],[350,275.2,173.9,-19.6,1.491,296.3,154.0,-23.2],[400,284.4,173.1,-20.8,1.491,301.0,154.0,-23.5],[450,287.6,173.0,-21.2,1.491,303.3,154.0,-23.7],[500,290.1,173.0,-21.4,1.491,305.6,154.0,-23.9],[550,293.3,173.0,-21.6,1.491,309.1,154.0,-24.2],[600,295.0,173.1,-21.6,1.491,311.5,154.0,-24.4],[650,298.4,173.5,-21.6,1.491,317,154.0,-24.8],[700,299.8,173.7,-21.5,1.491,319.9,154.0,-25.1],[750,302.0,174.0,-21.4,1.491,323.7,154.0,-25.4],[800,304.0,174.3,-21.3,1.491,327.4,154.0,-25.7],[850,306.5,174.6,-21.2,1.491,332.2,154.0,-26.1],[900,307.7,174.8,-21.1,1.491,334.6,154.0,-26.2],[950,309.4,175.1,-21.0,1.491,338.1,154.0,-26.5],[1000,311.6,175.5,-20.9,1.491,342.8,154.0,-26.9]],
    answers: [{ after: 0, struck: [struckRow([272.2, 164.1, -21.3], 1063, 9)], dust: dustRows([[273,154,-24,9,8],[273,156,-24,9,12],[273,159,-24,9,12],[273,162,-24,9,12],[273,165,-24,9,12],[273,168,-24,9,12],[273,171,-24,9,12],[274,154,-21,9,6],[274,156,-21,9,9],[274,159,-21,9,9],[274,162,-21,9,9],[274,165,-21,9,9],[274,168,-21,9,9],[274,171,-21,9,9]]) }],
  },
  {
    name: 'shopfront', depth: 378,
    views: [[0,330.7,177.7,-19.2,1.491,375.4,154.0,-29.6],[50,333.5,177.9,-18.8,1.491,379.0,154.0,-29.8],[100,338.2,177.8,-18.9,1.491,382.8,154.0,-30.1],[150,345.0,177.3,-19.6,1.491,386.6,154.1,-30.4],[200,352.4,176.8,-20.5,1.491,390.2,154.4,-30.7],[250,356.0,176.5,-30.5,1.753,392.6,154.5,-30.9],[300,369.5,175.4,-30.0,1.753,397.3,154.9,-31.2],[350,380.1,174.6,-29.2,1.753,400.8,155.2,-30.8],[400,388.7,174.0,-27.9,1.753,404.2,155.4,-29.7],[450,396.3,173.6,-27.0,1.753,407.7,155.6,-28.7],[500,402.1,173.4,-26.3,1.753,411.1,155.7,-27.9],[550,402.5,173.5,-25.7,1.753,411.6,155.8,-27.1],[600,401.4,173.8,-25.3,1.753,410.6,156.3,-26.4],[650,400.0,174.1,-25.3,1.753,409.6,156.3,-26.2],[700,399.5,174.3,-25.4,1.753,409.5,156.4,-26.0],[750,398.9,174.5,-25.5,1.753,409.6,156.4,-25.8],[800,398.3,174.6,-25.4,1.753,409.7,156.3,-25.5],[850,397.3,174.7,-25.2,1.753,409.6,156.2,-25.2],[900,396.3,174.8,-25.1,1.753,409.5,156.2,-24.9],[950,395.3,174.9,-25.0,1.753,409.4,156.1,-24.7],[1000,394.5,175.0,-24.9,1.753,409.7,156.0,-24.4]],
    answers: [{ after: 0, struck: [struckRow([376, 164.1, -29.5], 689, 10)], dust: dustRows([[379,156,-29,9,9],[379,159,-29,9,9],[379,162,-29,9,9],[379,165,-29,9,9],[379,168,-29,9,9],[379,171,-29,9,9],[377,154,-33,10,12],[377,156,-33,10,15],[378,154,-30,10,6],[378,156,-30,10,9],[380,157,-30,10,1],[378,159,-29,10,3],[378,162,-29,10,3],[378,165,-29,10,3],[378,168,-29,10,3],[378,171,-29,10,3],[378,158,-33,11,3],[378,159,-33,11,9],[378,162,-33,11,9],[378,165,-33,11,9],[378,168,-33,11,9],[378,171,-33,11,9],[378,158,-30,11,1],[378,159,-30,11,3],[378,162,-30,11,3],[378,165,-30,11,3],[378,168,-30,11,3],[378,171,-30,11,3]]) }],
  },
]
/** The same partition with a wider torn hole: twelve plates more, up to 9 cells beside and over it, and no row of `struck` for them. */
export const TORN: Break = {
  ...BREAKS[1], name: 'torn partition',
  answers: [{ ...BREAKS[1].answers[0], dust: [...BREAKS[1].answers[0].dust, ...dustRows(Array.from({ length: 12 }, (_, i) =>
    [274, 156 + (i % 6) * 4.5, -21.3 + (i < 6 ? -1 : 1) * (5 + (i % 5)), 9, 20 + (i * 40) / 11]))] }],
}

/** `x` and `z` turned by `by` radians, as a yaw turns. */
const swing = (x: number, z: number, by: number): [number, number] => [x * Math.cos(by) - z * Math.sin(by), x * Math.sin(by) + z * Math.cos(by)]
/** The same run into a wall that stands at a slant: all the core tells of it is turned about where they met it, `way` (the wall's own face) too. */
export function slanted(b: Break, degrees: number): Break {
  const by = (degrees * Math.PI) / 180, hit = b.answers[0].struck[0].at
  const about = (p: P3): P3 => { const [x, z] = swing(p[0] - hit[0], p[2] - hit[2], by); return [hit[0] + x, p[1], hit[2] + z] }
  const face = (w: P3): P3 => { const [x, z] = swing(w[0], w[2], by); return [x, w[1], z] }
  return { ...b, name: `${b.name}, ${degrees} degrees off square`, slant: by, answers: b.answers.map((a) => ({ ...a, dust: a.dust.map((d) => ({ ...d, at: about(d.at) })), struck: a.struck.map((s) => ({ ...s, way: face(s.way) })) })) }
}
/** The same break, and the runner and the eye behind them turn by `degrees` in the tenth of a second after it. */
export function steered(b: Break, degrees: number): Break {
  const all = (degrees * Math.PI) / 180, at = (ms: number) => all * smooth(0, 100, ms)
  let [x, z] = [b.views[0][5], b.views[0][7]]
  const views = b.views.map((v, i) => {
    const was = b.views[i - 1] ?? v, by = at(v[0]), [dx, dz] = swing(v[5] - was[5], v[7] - was[7], (at(was[0]) + by) / 2), [ex, ez] = swing(v[1] - v[5], v[3] - v[7], by)
    x += dx; z += dz
    return [v[0], x + ex, v[2], z + ez, v[4] + by, x, v[6], z]
  })
  return { ...b, name: `${b.name}, then ${degrees} degrees to the side`, turned: true, views }
}

/** The same break with the wall torn open, as it was filmed: the hole 12 cells wide, its rows told to its edges, and the eye 1.3 m behind the runner and a little to the right of them. */
export function filmed(b: Break): Break {
  const hz = b.answers[0].struck[0].at[2]
  return {
    ...b, hole: 6,
    answers: b.answers.map((a) => ({ ...a, dust: a.dust.map((d) => ({ ...d, at: [d.at[0], d.at[1], hz + (d.at[2] - hz) * 1.6] as P3 })) })),
    // (The eye 15.5 cells before the wall at the break and through it a third of a second later, the runner 12.5 before the eye.)
    views: b.views.map(([ms, , , , yaw, , y, z]) => { const x = b.depth - 15.5 + ms * 0.045; return [ms, x, y + 22, z + 2.8, yaw, x + 12.5, y, z] }),
  }
}

/** A WebGPU device that accepts everything and keeps what is written to its buffers. */
const writes: Float32Array[] = []
const stub = (name = 'gpu'): any => new Proxy(function () {} as any, {
  get(_t, k) {
    if (k === 'then') return undefined
    if (k === 'messages') return []
    if (k === 'has') return () => false
    if (k === Symbol.toPrimitive) return () => 1 << 20
    if (k === 'writeBuffer') return (_b: unknown, _o: number, data: any, from = 0, size?: number) => { if (data.subarray) writes.push(Float32Array.from(data.subarray(from, size === undefined ? undefined : from + size))) }
    return stub(`${name}.${String(k)}`)
  },
  set: () => true,
  apply: () => stub(`${name}()`),
})
for (const g of ['GPUBufferUsage', 'GPUShaderStage', 'GPUTextureUsage', 'GPUMapMode']) (globalThis as any)[g] ??= new Proxy({}, { get: () => 1 })
export const device = stub('device')

/** One number after another that is the same every run. */
export function seeded<T>(seed: number, run: () => T): T {
  const was = Math.random
  let a = seed
  Math.random = () => { a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296 }
  try { return run() } finally { Math.random = was }
}

export interface View { eye: P3; forward: P3; right: P3; up: P3; tanHalf: number; runner: P3 }
/** The eye and the runner `t` seconds after the break. */
export function viewAt(b: Break, t: number): View {
  const rows = b.views, at = Math.min(rows.length - 1.001, Math.max(0, (t * 1000) / 50)), i = Math.floor(at), f = at - i
  const v = rows[i].map((n, k) => n + (rows[i + 1][k] - n) * f), yaw = v[4], c = Math.cos(PITCH), s = Math.sin(PITCH)
  return {
    eye: [v[1] + BASE[0], v[2], v[3] + BASE[2]], forward: [Math.sin(yaw) * c, s, -Math.cos(yaw) * c], right: [Math.cos(yaw), 0, Math.sin(yaw)],
    up: [-Math.sin(yaw) * s, c, Math.cos(yaw) * s], tanHalf: TAN_HALF, runner: [v[5] + BASE[0], v[6], v[7] + BASE[2]],
  }
}
const dot = (a: readonly number[], b: readonly number[]): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
const sub = (a: readonly number[], b: readonly number[]): P3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
const smooth = (a: number, b: number, x: number): number => { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t) }

/** A puff as the GPU is told it. */
export interface Drawn { at: P3; r: number; colour: P3; cover: number; age: number }
export function drawn(smoke: Puffs, view: View): Drawn[] {
  writes.length = 0
  if (!smoke.live) return []
  smoke.prepare(stub('encoder'), { depth: stub('depth'), size: [1280, 720], format: 'rgba16float' } as never, view as never)
  const w = writes[0], out: Drawn[] = [], anchor = view.eye.map((v) => Math.floor(v / 64) * 64)
  for (let o = 0; o + 12 <= w.length; o += 12) out.push({ at: [w[o] + anchor[0], w[o + 1] + anchor[1], w[o + 2] + anchor[2]], r: w[o + 3], colour: [w[o + 4], w[o + 5], w[o + 6]], cover: w[o + 7], age: w[o + 10] })
  return out
}
/** What the debris makes of a throw, as the GPU is told it: from where, and how fast. */
export function made(debris: Crumbs, throws: () => void): { at: P3; vel: P3 }[] {
  const view = { eye: [0, 0, 0], forward: [0, 0, -1], right: [1, 0, 0], up: [0, 1, 0], tanHalf: 1 }, out: { at: P3; vel: P3 }[] = []
  throws()
  writes.length = 0
  debris.prepare(stub('encoder'), { depth: stub('depth'), size: [1280, 720], format: 'rgba16float' } as never, view as never)
  const w = writes[0]
  for (let o = 0; o + 16 <= w.length; o += 16) out.push({ at: [w[o], w[o + 1], w[o + 2]], vel: [w[o + 8], w[o + 9], w[o + 10]] })
  return out
}
/** How thick a puff is at its middle now: the shader's own fade over its life. */
export const thick = (p: Drawn): number => p.cover * smooth(0, 0.06, p.age) * (1 - smooth(0.55, 1, p.age))
/** How much a puff hides of a thing at `to`, by the shader's rules (`puffs.ts`, with its noise at its mean). */
export function hides(p: Drawn, view: View, to: P3): number {
  const ray = sub(to, view.eye), far = dot(ray, view.forward), deep = dot(sub(p.at, view.eye), view.forward)
  if (deep <= 1 || far <= 1) return 0
  const on = ray.map((v) => (v * deep) / far), r = Math.hypot(...sub(on, sub(p.at, view.eye))) / p.r
  if (r >= 1) return 0
  const front = Math.min(p.r * Math.sqrt(1 - r * r) * 0.72, 75) * smooth(2.5, 8, p.r), behind = far - Math.max(1, deep - front)
  const body = (1 - smooth(0.24, 0.88, r)) * (1 - r) ** 1.22
  return Math.min(1, thick(p) * body * smooth(0, Math.min(18, Math.max(1.2, p.r * 1.4)) + front, behind))
}
/** How much of some places is hidden: the mean, and the share of them hidden by more than a quarter. */
export function covered(puffs: Drawn[], view: View, places: P3[]): { mean: number; lost: number } {
  let mean = 0, lost = 0
  for (const at of places) {
    let clear = 1
    for (const p of puffs) clear *= 1 - hides(p, view, at)
    mean += 1 - clear
    if (1 - clear > 0.25) lost++
  }
  return places.length ? { mean: mean / places.length, lost: lost / places.length } : { mean: 0, lost: 0 }
}
/** The runner, 5 wide and 19 tall. */
export function runnerPlaces(view: View): P3[] {
  const out: P3[] = []
  for (let u = 0.5; u < 19; u += 1.5) for (let s = -2.5; s <= 2.5; s++) out.push([view.runner[0] + view.right[0] * s, view.runner[1] + u, view.runner[2] + view.right[2] * s])
  return out
}
/** The way ahead: the floor and the air over it 12 to 60 cells past the runner; while the eye is outside, only what it sees through the hole. */
export function routePlaces(b: Break, view: View): P3[] {
  const out: P3[] = [], hole = b.answers[0].struck[0].at, heading = b.turned ? Math.atan2(view.forward[0], -view.forward[2]) : 1.491, [fx, fz] = [Math.sin(heading), -Math.cos(heading)]
  const slant = b.slant ?? 0, [nx, nz] = swing(1, 0, slant), deep = b.depth + BASE[0] - hole[0]
  const past = (p: readonly number[]): number => (p[0] - hole[0]) * nx + (p[2] - hole[2]) * nz - deep
  for (const on of [12, 20, 30, 45, 60]) for (let u = 0; u <= 20; u += 2) for (let s = -6; s <= 6; s++) {
    const at: P3 = [view.runner[0] + fx * on - fz * s, view.runner[1] + u, view.runner[2] + fz * on + fx * s]
    if (past(view.eye) < 0) {
      // (Their way through a wall at a slant is off its foot point, and wider along it.)
      const k = past(view.eye) / (past(view.eye) - past(at)), y = view.eye[1] + (at[1] - view.eye[1]) * k
      const along = (view.eye[0] + (at[0] - view.eye[0]) * k - hole[0]) * -nz + (view.eye[2] + (at[2] - view.eye[2]) * k - hole[2]) * nx
      if (Math.abs(along + deep * Math.tan(slant)) > 3.5 / Math.cos(slant) || y < hole[1] - 10 || y > hole[1] + 10) continue
    }
    out.push(at)
  }
  return out
}

const linear = (v: number): number => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)
const luma = (c: readonly number[]): number => c[0] * 0.2126 + c[1] * 0.7152 + c[2] * 0.0722
const lightness = (y: number): number => (y > 0.008856 ? 116 * Math.cbrt(y) - 16 : 903.3 * y)
/** A wall as the film shows it beside the hole, and how bright white dust before it is taken to be: in the sun as the wall is, in the room by the fill alone. */
export const WALLS: Record<string, { seen: P3; light: number }> = {
  'back wall': { seen: [0.918, 0.891, 0.815], light: 0.95 },
  partition: { seen: [0.109, 0.105, 0.086], light: 0.3 },
}
/** How far the dust moves the lightness (CIE L*, 0 to 100, minus: darker) of the wall from the hole to a metre beside it and as high as the runner's chest: the mean. */
export function stands(puffs: Drawn[], view: View, b: Break): number {
  const { seen, light } = WALLS[b.name], bare = luma(seen.map(linear)), hole = b.answers[0].struck[0].at
  let sum = 0, n = 0
  for (const side of [-1, 1]) for (let s = 4; s <= 14; s++) for (let u = 0.5; u < 14; u++) {
    let y = bare
    for (const p of [...puffs].sort((a, q) => dot(sub(q.at, view.eye), view.forward) - dot(sub(a.at, view.eye), view.forward))) {
      const a = hides(p, view, [b.depth + BASE[0], hole[1] - 10 + u, hole[2] + side * s])
      y = y * (1 - a) + luma(p.colour.map((v) => v ** 2.2)) * light * a
    }
    sum += lightness(y) - lightness(bare); n++
  }
  return sum / n
}
/** What the film shows through a hole in each wall before the eye is in it. */
const BEHIND: Record<string, P3> = { 'back wall': [0.085, 0.09, 0.09], partition: [0.25, 0.2, 0.17] }
/**
 * The dust in the opening as the eye sees it, until the eye is in it, and only what is in the picture. `low` and `edge`: how
 * far it lifts the lightness (L*) of the dark room behind, in the lowest half metre that is seen of the hole to both sides of
 * the runner, and along its torn sides up to their head: the mean of the brightest third of each, as dust is lumps and not a
 * sheet, and of the two sides the less. `middle`: the most of the room it hides in the middle of the hole, from their chest up.
 */
export function inHole(puffs: Drawn[], view: View, b: Break): { low: number; edge: number; middle: number } {
  const seen = BEHIND[b.name], half = b.hole ?? 5, { light } = WALLS[b.name], hole = b.answers[0].struck[0].at, wall = b.depth + BASE[0], bare = luma(seen.map(linear))
  const far = [...puffs].sort((a, q) => dot(sub(q.at, view.eye), view.forward) - dot(sub(a.at, view.eye), view.forward))
  const lift = (at: P3): number => { let y = bare; for (const p of far) { const a = hides(p, view, at); y = y * (1 - a) + luma(p.colour.map((v) => v ** 2.2)) * light * a } return lightness(y) - lightness(bare) }
  // (Places in the plane of the wall, and for each the room 4 m behind it on the same line from the eye.)
  const places = (from: number, to: number, low: number, high: number, side: number): { up: number; at: P3 }[] => {
    const out: { up: number; at: P3 }[] = []
    for (let s = from; s <= to; s += 0.5) for (let up = low; up <= high; up++) {
      const at: P3 = [wall, hole[1] - 10 + up, hole[2] + s * side], ray = sub(at, view.eye), deep = dot(ray, view.forward), k = (wall + 40 - view.eye[0]) / (wall - view.eye[0])
      if (Math.abs(dot(ray, view.up)) < deep * view.tanHalf && Math.abs(dot(ray, view.right)) < deep * view.tanHalf * ASPECT) out.push({ up, at: view.eye.map((e, i) => e + ray[i] * k) as P3 })
    }
    return out
  }
  const best = (of: { at: P3 }[]): number => { const all = of.map((p) => lift(p.at)).sort((a, q) => q - a), n = Math.ceil(all.length / 3); return all.slice(0, n).reduce((m, v) => m + v, 0) / n }
  const sides = (one: (side: number) => number): number => Math.min(one(-1), one(1))
  return {
    low: sides((side) => { const all = places(2.5, half, 0, 18, side), floor = Math.min(...all.map((p) => p.up)); return best(all.filter((p) => p.up < floor + 5)) }),
    edge: sides((side) => best(places(half - 1.5, half, 6, 14, side))),
    middle: covered(puffs, view, places(-1.5, 1.5, 9, 18, 1).map((p) => p.at)).mean,
  }
}
/** How much of the runner's chest and head is hidden. */
export const overRunner = (puffs: Drawn[], view: View): number => covered(puffs, view, runnerPlaces(view).filter((p) => p[1] - view.runner[1] > 9)).mean
/** Once the eye is through the hole: the share of the picture that dust hides by more than a tenth, over the floor and what stands 10 m off. */
export function inView(puffs: Drawn[], view: View, floor: number): number {
  let n = 0
  for (let i = 0; i < 32; i++) for (let j = 0; j < 18; j++) {
    const x = ((i + 0.5) / 16 - 1) * view.tanHalf * ASPECT, y = (1 - (j + 0.5) / 9) * view.tanHalf
    const ray = view.forward.map((f, k) => f + view.right[k] * x + view.up[k] * y), far = ray[1] < 0 ? Math.min(100, (floor - view.eye[1]) / ray[1]) : 100
    if (covered(puffs, view, [view.eye.map((e, k) => e + ray[k] * far) as P3]).mean > 0.1) n++
  }
  return n / (32 * 18)
}

const HUE: Record<number, number[]> = { 9: [0.78, 0.76, 0.7], 10: [0.2, 0.11, 0.06], 11: [0.7, 0.8, 0.85] }
export const hue = (kind: number): Float32Array => Float32Array.from(HUE[kind & 15] ?? [0.5, 0.5, 0.5])
/** Everything the effect is handed besides what was told. */
export const withNoBodies = (): [Args[1], Args[2], Args[3]] => [{ chunks: () => [] } as never, new Map(), hue]

/** Plays a break on the page's own puffs and calls `each` after every frame of a 60th of a second. */
export async function play(b: Break, seed: number, on: boolean, until: number, each: (t: number, puffs: Drawn[], view: View) => void, debris: Args[4] = { dust() {}, burst() {}, spark() {} } as never): Promise<void> {
  const smoke = await puffs(device, 'rgba16float')
  seeded(seed, () => {
    const left = [...b.answers]
    for (let f = 0; f <= until * 60; f++) {
      const t = f / 60
      if (f) smoke.step(1 / 60)
      while (left.length && left[0].after <= t + 1e-3) { const a = left.shift()!; emitToldDustEffects(a.dust, ...withNoBodies(), debris, smoke, { dust: 0 } as never, a.struck, on) }
      const view = viewAt(b, t)
      each(t, drawn(smoke, view), view)
    }
  })
}
