// Run real walks through the production WGSL. Give the same hit and ray to
// a fixed window, a moving one, and the moving one after an origin change.
// node engine/sf/sidewalk-motion.ts --dist engine/dist-sf --out motion.json
import { writeFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { ASPHALT_LOOK_WGSL } from '../page/asphalt-look.ts'
import { MARKS } from '../page/marks.ts'
import { ROAD_MARKINGS } from '../page/road-markings.ts'
import { SIDEWALKS } from '../page/sidewalks.ts'
import { launchChrome, turn } from '../test/kit.mjs'
import { prepare, sample } from '../test/lib/sidewalk-probe.ts'
import { read, stats } from './sidewalk-audit.ts'
import type { TurnOptions } from './shapes.ts'
import { digest, sites, streetCore, streetRecords, type Section, type StreetCore } from './street-core.ts'
import type { Browser, Page } from 'playwright'

/** A lid or a grate in the walk. It is `clear` when nothing stands on it. */
interface Fitting { name: string; x: number; z: number; style: number; clear: boolean }
interface Lids { stray: number; panels: number; grates: number; blocked: number; clipped: number; /** The first that was not whole, with how many of its nine points were missing. */ first?: Fitting & { missing: number } }
/** One pass along a section at one speed: its frames, how often the survey window and the shading origin moved, and the targets hidden and seen. */
interface Route { name: string; speed: number; frames: number; windows: number; origins: number; occluded: number; points: number }
/** A target of a moving view: which frame, and how far ahead it was. */
interface Target { name: string; speed: number; frame: number; along: number; px: number; pz: number }
/** A point `d` in from a bend of the curb, whose edges meet at station `joint`. */
interface Bend { name: string; px: number; pz: number; d: number; joint: number }
type Recorder = (key: string, value: number, point: Target | Bend) => void
/** The targets seen through one survey window, as the shader's twelve words each: from the first origin (`data`) and from the one that moves with the eye. */
interface Batch { data: number[]; moving: number[]; points: Target[]; packet: Float32Array }

function shaderPart(code: string, name: string) {
  const first = code.indexOf('fn ' + name + '(')
  if (first < 0) throw Error('Missing shader function ' + name)
  let i = code.indexOf('{', first), open = 1
  while (open && ++i < code.length) open += Number(code[i] === '{') - Number(code[i] === '}')
  if (open) throw Error('Unclosed function ' + name)
  return code.slice(first, i + 1)
}
const code = /* wgsl */ `
struct Scene { fog: vec4f, fogTint: vec4f, sun: vec3f, pixel: f32 }
var<private> g: Scene;
const ROAD_UNIT = 1.0;
struct Probe { point: vec2f, origin: vec2f, ray: vec4f, normal: vec4f }
struct Result { coordinates: vec4f, colour: vec4f, normal: vec4f }
@group(0) @binding(0) var<storage, read> marks: array<u32>;
@group(0) @binding(1) var<storage, read> probes: array<Probe>;
@group(0) @binding(2) var<storage, read_write> readings: array<Result>;
${shaderPart(MARKS, 'markBand')}
${shaderPart(MARKS, 'markHash')}
${shaderPart(ROAD_MARKINGS, 'markField')}
${shaderPart(ASPHALT_LOOK_WGSL, 'asphHash')}
${shaderPart(ASPHALT_LOOK_WGSL, 'asphStone')}
${SIDEWALKS}
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= arrayLength(&probes)) { return; }
  let s = probes[id.x];
  g.fog.w = s.origin.x;
  g.fogTint.a = s.origin.y;
  g.sun = normalize(vec3f(-0.5, 1.0, 0.25));
  g.pixel = 1.1127 / 1000.0;
  let dir = s.ray.xyz;
  let t = s.ray.w;
  let w = walkAt(vec2i(s.origin), s.point);
  let eye = vec3f(s.point.x, 0.0, s.point.y) - t * dir;
  let a = sidewalkLook(vec3f(0.22), eye, dir, t, s.normal.xyz, 1.0, false);
  readings[id.x] = Result(vec4f(w.station, w.d, w.width, w.joint),
    vec4f(a.colour, select(-1.0, walkRoughness(a, 0.7), a.rough >= 0.0)), vec4f(a.normal, w.pad));
}`

const down = [0, -1, 0, 14, 0, 1, 0, 0]
const iron = (rough: number) => Math.abs(rough - 0.63) < 0.0001

// Sample a joint and its field 30 cm before the back edge. A fixed
// five-metre shading radius erased both on the wider promenades.
async function rearJoints(page: Page) {
  const contrast: number[] = []
  for (const width of [46, 58, 61, 67, 91, 122]) {
    const window = [0, 0, 1, 256, 13, 14, 0, 0, 1, 0, 182, 0, width, 6]
    const result = await sample(page, window, [45, 45.6].flatMap(x => [x, width - 3, 0, 0, ...down]))
    contrast.push(result[16] - result[4])
  }
  return contrast
}

// The old procedural lid centred at station 97.5 was sliced by the
// shoulder of a dropped crossing. Neither half should be iron here.
async function clippedLid(page: Page) {
  const bank = [0, 0, 1, 0, 182, 0, 30], cut = [69.5, 0, 1, 0, 0, 0, 0]
  const window = [0, 0, 1, 256, 20, 22, ...bank, ...cut, 6, 13]
  const result = await sample(page, window, [96.5, 98.5].flatMap(x => [x, 6.3, 0, 0, ...down]))
  return [result[7], result[19]].filter(iron).length
}

// Keep looking at a fixed spot while backing through the 47.6 m
// transition at eye height. Test the finish and its grazing normal too.
async function distanceFade(page: Page) {
  const window = [0, 0, 1, 256, 13, 14, 0, 0, 1, 0, 182, 0, 30, 6]
  const data: number[] = []
  for (let t = 450; t <= 480; t += 0.5) {
    const down = 16 / t
    data.push(60.1, 11.0, 0, 0, Math.sqrt(1 - down * down), -down, 0, t, 0, 1, 0, 0)
  }
  const result = await sample(page, window, data)
  let worst = 0
  for (let i = 0; i < result.length; i += 12) {
    if (result[i + 7] < 0) result[i + 7] = 0.7
    if (i) for (let j = 4; j <= 10; j++) worst = Math.max(worst, Math.abs(result[i + j] - result[i + j - 12]))
  }
  return worst
}

// Check a ring just inside every cast rim against the rendered material
// and the installed voxel column. Include both shapes, under the same sun.
async function fittings(page: Page, core: StreetCore, { name, bank: [x, z] }: Section, packet: Float32Array, lids: Lids) {
  const data: number[] = []
  const pieces: Fitting[] = []
  const ox = snap(x), oz = snap(z)
  for (const [a, b, u, v, length, , style] of streetRecords(packet)) {
    if (length || style >= -1 || Math.hypot(x - a, z - b) > 460) continue
    const [half, depth] = style === -3 ? [3.2, 2] : [2.4, 1.5]
    let clear = true
    for (const s of [-half, 0, half]) for (const d of [-depth, 0, depth]) {
      const px = a + s * u - d * v, pz = b + s * v + d * u
      const q = read(core.api, px, pz)
      if (!q.walk || q.occupied) clear = false
      data.push(px - ox, pz - oz, ox, oz, ...down)
    }
    if (!clear) lids.blocked++
    lids[style === -3 ? 'grates' : 'panels']++
    pieces.push({ name, x: a, z: b, style, clear })
  }
  if (!data.length) return
  const result = await sample(page, packet, data)
  for (const [i, piece] of pieces.entries()) {
    let missing = 0
    for (let k = 0; k < 9; k++) {
      const j = 12 * (9 * i + k)
      if (!iron(result[j + 7]) || result[j + 11] < 400) missing++
    }
    if (missing) lids.clipped++
    if (!piece.clear || missing) lids.first ??= { ...piece, missing }
  }
}

// Exercise a full-speed view and a walking view over the same 40 m. Targets
// include the cap, the service row, joints and the inside of the walk.
// Centre the test on the captured section and include both ends of it.
const snap = (x: number) => Math.floor(x / 64) * 64
const round = (x: number) => Math.round(x * 256) / 256
function path(core: StreetCore, { name, bank: [x, z, u, v] }: Section, speed: number) {
  core.area(x, z, 900)
  const fixed = core.windowAt(x, z)
  const batches: Batch[] = []
  const counts = { frames: 0, windows: 0, origins: 0, occluded: 0 }
  let ox: number | undefined, oz: number | undefined, wx: number | undefined, wz: number | undefined, batch: Batch | undefined
  for (let frame = 0; frame <= Math.floor(2400 / speed); frame++) {
    const s = frame * speed / 6 - 200
    const seat = speed > 5 ? -21 : 12
    const a = x + s * u - seat * v, b = z + s * v + seat * u
    if (!batch || Math.max(Math.abs(a - wx!), Math.abs(b - wz!)) > 100) { // (set with the batch)
      wx = Math.floor(a)
      wz = Math.floor(b)
      batch = { data: [], moving: [], points: [], packet: core.windowAt(wx, wz) }
      batches.push(batch)
      counts.windows++
    }
    if (ox !== snap(a) || oz !== snap(b)) {
      ox = snap(a)
      oz = snap(b)
      counts.origins++
    }
    counts.frames++
    for (const [along, d] of [[8, 0.95], [21, 6.3], [49, 13.5], [120, 2.1], [240, 9.5]]) {
      const px = round(x + (s + along) * u - d * v), pz = round(z + (s + along) * v + d * u)
      const q = read(core.api, px, pz)
      if (!q.walk || q.h === undefined) { counts.occluded++; continue }
      const elevation = (i: number, j: number) => read(core.api, px + i, pz + j).h ?? q.h! // seen on the line above
      const grade = (elevation(u, v) - elevation(-u, -v)) / 2
      const dx = px - a, dz = pz - b, dy = along * grade - (speed > 5 ? 13 : 16)
      const t = Math.hypot(dx, dy, dz)
      const n = Math.hypot(1, grade)
      const ray = [dx / t, dy / t, dz / t, t, -u * grade / n, 1 / n, -v * grade / n, 0]
      batch.data.push(px - snap(x), pz - snap(z), snap(x), snap(z), ...ray)
      batch.moving.push(px - ox, pz - oz, ox, oz, ...ray)
      batch.points.push({ name, speed, frame, along, px, pz })
    }
  }
  return { counts, fixed, batches }
}

// On an inside bend the feet of the two perpendiculars stop short of
// their shared vertex. Cross that bisector by 0.4 mm on the real walk.
// Keep the two samples close enough to resolve a 16 mm tooled joint.
async function bends(page: Page, core: StreetCore, { name, bank: [x, z] }: Section, packet: Float32Array, record: Recorder) {
  const edges = streetRecords(packet), data: number[] = [], points: Bend[] = []
  const ox = snap(x), oz = snap(z)
  for (let i = 1; i < edges.length; i++) {
    const [ax, az, u, v, length, station, width] = edges[i - 1]
    const [bx, bz, e, f, next, joint, other] = edges[i]
    if (Math.min(length, next) < 9 || Math.abs(station + length - joint) > 0.01 || width !== other ||
      Math.hypot(ax + u * length - bx, az + v * length - bz) > 0.01 || Math.hypot(x - bx, z - bz) > 460) continue
    const dot = u * e + v * f, turn = u * f - v * e
    if (dot < 0.87 || turn < 0.052) continue
    const step = 0.002 / Math.hypot(u + e, v + f)
    for (const d of [3, 6.5, 10]) {
      const px = bx - (v + f) * d / (1 + dot), pz = bz + (u + e) * d / (1 + dot)
      const q = read(core.api, px, pz)
      if (!q.walk || q.h === undefined) continue
      points.push({ name, px, pz, d, joint })
      for (const t of [-step, step]) {
        data.push(px - ox + (u + e) * t, pz - oz + (v + f) * t, ox, oz, 0, -1, 0, 14, 0, 1, 0, 0)
      }
    }
  }
  if (!points.length) return { tested: 0, displaced: 0 }
  const result = await sample(page, packet, data)
  let tested = 0
  for (const [i, point] of points.entries()) {
    const j = 24 * i
    // Displaced returns and nearer curb lines have their own join.
    if (Math.max(Math.abs(result[j + 1] - point.d), Math.abs(result[j + 13] - point.d)) > 0.015) continue
    record('joinMm', Math.abs(result[j] - result[j + 12]) * 100, point)
    tested++
  }
  return { tested, displaced: points.length - tested }
}

export async function motion(dist: string, selected: readonly Section[] = sites) {
  const core = streetCore(dist)
  if (!selected.length) throw Error('No motion routes')
  const release = await turn({ maxMs: 240_000 } as TurnOptions)
  let browser: Browser | undefined
  try {
    browser = await launchChrome() as Browser
    const page = await browser.newPage()
    const adapter = await prepare(page, code)
    const routes: Route[] = [], joins: Record<string, { tested: number; displaced: number }> = {}, errors: Record<string, number[]> = {}, worst: Record<string, (Target | Bend) & { value: number }> = {}
    const lids: Lids = { stray: await clippedLid(page), panels: 0, grates: 0, blocked: 0, clipped: 0 }
    const rear = await rearJoints(page)
    const fade = await distanceFade(page)
    function record(key: string, value: number, point: Target | Bend) {
      if (!Number.isFinite(value)) throw Error('Invalid GPU output')
      ;(errors[key] ??= []).push(value)
      if (!worst[key] || value > worst[key].value) worst[key] = { ...point, value }
    }
    let total = 0, shaded = 0, cap = 0, slab = 0, joint = 0
    for (const site of selected) for (const speed of [1.5, 13]) {
      const { counts, fixed, batches } = path(core, site, speed)
      if (speed === 1.5) {
        joins[site.name] = await bends(page, core, site, fixed, record)
        await fittings(page, core, site, fixed, lids)
      }
      let points = 0
      for (const { packet, data, moving, points: coords } of batches) {
        if (!coords.length) continue
        const a = await sample(page, fixed, data), b = await sample(page, packet, data), c = await sample(page, packet, moving)
        for (let i = 0; i < a.length; i += 12) {
          const p = coords[i / 12]
          const max = (a: Float32Array<ArrayBuffer>, b: Float32Array<ArrayBuffer>, j: number, k: number) => {
            let v = 0
            for (; j < k; j++) v = Math.max(v, Math.abs(a[i + j] - b[i + j]))
            return v
          }
          record('windowMm', max(a, b, 0, 3) * 100, p)
          record('mitreMm', Math.abs(a[i + 3] - b[i + 3]) * 100, p)
          record('padMm', Math.abs(Math.sqrt(a[i + 11]) - Math.sqrt(b[i + 11])) * 100, p)
          record('originMm', max(b, c, 0, 4) * 100, p)
          record('windowColour', max(a, b, 4, 7), p)
          record('originColour', max(b, c, 4, 7), p)
          record('roughness', Math.abs(a[i + 7] - c[i + 7]), p)
          record('normal', max(a, c, 8, 11), p)
          if (a[i + 7] > 0 && a[i + 9] > 0.5) {
            shaded++
            if (a[i + 1] <= 1.85) cap++
            else slab++
            if (Math.abs(a[i] - 15 * Math.round(a[i] / 15)) < 0.1) joint++
          }
          points++
        }
      }
      routes.push({ name: site.name, speed, ...counts, points })
      total += points
    }
    if (routes.some(r => r.points < 32 || r.windows < 3 || r.origins < 4)) throw Error('Incomplete trajectories')
    if (shaded < total / 2 || !cap || !slab || !joint) throw Error('No credible material readback')
    return { identity: core.identity, shader: digest(code), adapter, routes, joins, lids, rear, fade, total, shaded, cap, slab, joint, worst,
      distributions: Object.fromEntries(Object.entries(errors).map(([k, v]) => [k, stats(v)])) }
  } finally {
    await browser?.close()
    release()
  }
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { dist: { type: 'string' }, out: { type: 'string' }, only: { type: 'string', default: '.' } } })
  if (!values.dist || !values.out) throw Error('Supply --dist and --out')
  const result = await motion(values.dist, sites.filter((s) => new RegExp(values.only).test(s.name)))
  writeFileSync(values.out, JSON.stringify(result, null, 2) + '\n')
  console.table(result.distributions)
  console.log(result.worst)
}
