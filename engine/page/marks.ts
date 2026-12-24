// The paint and rails on a Bay world's roads (#450), drawn by the march as lines and not as cells: sf/marks.mjs writes
// them from the street graph as segments (marks.bin), `grid` files them by the square of 25.6 m they reach into, and
// MARKS (WGSL) lays them over the asphalt a ray meets.
//
// Drawn in 10 cm cells, a line that runs at an angle to the cells was a staircase (the rails up Powell and California),
// and a dash far off was a dot or nothing as each pixel met paint or missed it. Here every line is a band of its real
// width round the segment, and each pixel takes the share of its footprint on the road that the band covers: the
// footprint is a pixel wide across the look and longer along it by how glancing the look is, as a texture's mip
// level filters it. Near, the edge is a pixel's blur; far, a line fades into the road as its share of it.

import { ASPHALT_MATERIAL } from './asphalt-material.ts'
import { SIDEWALKS } from './sidewalks.ts'
import { ROAD_STRIDE } from './road-surface.ts'
import { ROAD_MARKINGS, ROAD_PAYLOAD_SHIFT, ROAD_RUT, ROAD_STYLES, ROAD_WIDTHS } from './road-markings.ts'

/**
 * A style's low four bits (sf/marks.mjs STYLE; 8 to 15 are road-markings.ts ROAD_STYLES, whose top byte is their payload), its colour in the next two (0 white, 1 yellow, 2 rainbow), and from bit
 * 8 its ceiling: the top of the lowest deck over it, plus one (0: none). A surface at that height less CEILING_CLEAR
 * or over it is a deck's, and the street's mark is not drawn on it (#712: the streets under the Bay Bridge's approach
 * painted its deck).
 */
export const STYLES = { whiteLine: 1, whiteDash: 2, yellowDouble: 3, crossBars: 4, crossLines: 5, railsCable: 6, rails: 7, ...ROAD_STYLES } as const

/** Where a style's ceiling begins (bit), and how far under it a surface must be for the mark to be drawn on it (cells). */
export const CEILING_SHIFT = 8, CEILING_CLEAR = 5

/** The squares the segments are filed by: 256 cells (25.6 m). */
const SHIFT = 8
// A second index in 3.2 m bins, for the road near the eye: there a square's list is mostly records that cannot reach the
// pixel, and walking it was 0.15 ms of Clay St's frame at full width (#2591). Memory-constrained devices keep just the
// 25.6 m grid.
const SUB_SHIFT = 5, SIDE = 1 << (SHIFT - SUB_SHIFT)
/** Paint wear is keyed on whole cells wrapped by this mask (2048 cells), in integers. */
const WEAR_WRAP = 2047
/** Whether a square's segments are walked a second time, for crossings, only where its lines run askew (#704, `marked` below): `?markcross=0` walks them always, as before. */
const MARK_CROSSINGS_LAZY = new URLSearchParams(globalThis.location?.search ?? '').get('markcross') !== '0'
/** How far from its segment a mark reaches (a repair's half-width, 2 m at most) and a little over for a footprint's width. */
const REACH = 24

/** Request the profiles around the eye in 10 cm cells. A stable packet
 * identity lets the installer skip work and retry refused imports at rest. */
export type RoadProfiles = (x: number, z: number) => Uint8Array

// Keep only profiles, crossing ends and their coarse bin references.
function profileWindow(grid: Uint32Array): RoadProfiles {
  const [gx, gz, nx, nz, head, list, at, ns] = grid
  const index = new Uint32Array(ns)
  let n = 0
  for (let i = 0; i < ns; i++) {
    const style = grid[at + 5 * i + 4] & 15
    if (style >= STYLES.laneWear || style === STYLES.crossBars || style === STYLES.crossLines) index[i] = ++n
  }
  const records = new Uint32Array(n * 5)
  for (let i = 0; i < ns; i++) if (index[i]) {
    const start = at + i * 5
    records.set(grid.subarray(start, start + 5), (index[i] - 1) * 5)
  }
  const bins = new Uint32Array(nx * nz + 1)
  let refs = 0
  for (let b = 0; b < nx * nz; b++) {
    for (let j = grid[head + b]; j < grid[head + b + 1]; j++) if (index[grid[list + j]]) refs++
    bins[b + 1] = refs
  }
  const ids = new Uint32Array(refs)
  let cursor = 0
  for (let j = list; j < list + grid[head + nx * nz]; j++) {
    const id = index[grid[j]]
    if (id) ids[cursor++] = id - 1
  }
  return nearbyProfiles(gx | 0, gz | 0, nx, nz, bins, ids, records)
}

function nearbyProfiles(gx: number, gz: number, nx: number, nz: number,
  bins: Uint32Array, ids: Uint32Array, records: Uint32Array): RoadProfiles {
  // 40 m field radius + one survey stride + up to 1 m survey snapping.
  // The bin index already includes the feature widths. Keep the 4096
  // reference guard local, even for an adversarial stack of repairs.
  const reach = 400 + ROAD_STRIDE + 10, limit = 4096
  const seen = new Uint8Array(records.length / 5)
  let picked = new Uint32Array(Math.min(limit, seen.length)), previous = new Uint32Array(picked.length)
  let previousCount = -1
  let cx = Infinity, cz = Infinity, packet: Uint8Array
  return (x, z) => {
    if (Math.abs(x - cx) <= ROAD_STRIDE && Math.abs(z - cz) <= ROAD_STRIDE) return packet
    cx = Math.floor(x)
    cz = Math.floor(z)
    const x0 = Math.max(0, ((x - reach) >> SHIFT) - gx), x1 = Math.min(nx - 1, ((x + reach) >> SHIFT) - gx)
    const z0 = Math.max(0, ((z - reach) >> SHIFT) - gz), z1 = Math.min(nz - 1, ((z + reach) >> SHIFT) - gz)
    let count = 0, refs = 0
    for (let j = z0; j <= z1 && x0 <= x1; j++) {
      const lo = bins[j * nx + x0], hi = bins[j * nx + x1 + 1]
      refs += hi - lo
      if (refs > limit) break
      for (let i = lo; i < hi; i++) {
        const id = ids[i]
        if (!seen[id]) {
          seen[id] = 1
          picked[count++] = id
        }
      }
    }
    // An unchanged set (even in a different bin order) can keep the
    // installed packet. Avoid invalidating the survey and ground caches.
    const size = refs > limit ? 0 : count // no order-dependent prefix
    let same = size === previousCount
    for (let i = 0; same && i < size; i++) same = seen[previous[i]] !== 0
    for (let i = 0; i < count; i++) seen[picked[i]] = 0
    if (same) return packet
    count = size
    const words = new Uint32Array(3 + count * 5)
    words[0] = 0x4b52414d
    words[2] = count
    for (let i = 0; i < count; i++) {
      for (let k = 0; k < 5; k++) words[3 + i * 5 + k] = records[picked[i] * 5 + k]
    }
    previousCount = count
    const swap = previous
    previous = picked
    picked = swap
    packet = new Uint8Array(words.buffer)
    return packet
  }
}

/**
 * marks.bin as the march reads it: the grid origin, width and height, offsets to coarse bins, segment
 * references and segment data, segment count and the optional small bins' page table offset. Both
 * indices share a reference array (coarse first) and the same segments (x0, z0, x1, z1,
 * style, cells). Null where the bytes are not marks.
 */
export function grid(bytes: ArrayBuffer, onFinish?: (profiles: RoadProfiles) => void, fine = true): Uint32Array<ArrayBuffer> | null {
  if (bytes.byteLength % 4) return null
  const w = new Int32Array(bytes)
  if (w.length < 3 || w[0] !== 0x4b52414d) return null
  const nc = w[1], ns = w[2]
  if (nc < 0 || ns < 0 || w.length !== 3 + nc * 4 + ns * 5) return null
  const segs = w.subarray(3 + nc * 4)
  let x0 = Infinity, z0 = Infinity, x1 = -Infinity, z1 = -Infinity
  for (let i = 0; i < ns; i++) {
    const s = segs.subarray(i * 5, i * 5 + 4)
    x0 = Math.min(x0, s[0], s[2]); x1 = Math.max(x1, s[0], s[2]); z0 = Math.min(z0, s[1], s[3]); z1 = Math.max(z1, s[1], s[3])
  }
  if (!ns) {
    const empty = new Uint32Array(8)
    onFinish?.(profileWindow(empty))
    return empty
  }
  const gx0 = (x0 - REACH) >> SHIFT, gz0 = (z0 - REACH) >> SHIFT, nx = ((x1 + REACH) >> SHIFT) - gx0 + 1, nz = ((z1 + REACH) >> SHIFT) - gz0 + 1
  // Both indices use the same capsule around each segment. Walk in file order
  // twice, once to count references and once to fill their exact ranges.
  const visit = (shift: number, put: (x: number, z: number, i: number) => void, only?: (kind: number) => boolean) => {
    const half = (1 << shift) / 2, radius2 = (half * Math.SQRT2 + REACH) ** 2
    for (let i = 0; i < ns; i++) {
      if (only && !only(segs[i * 5 + 4] & 15)) continue
      const x = segs[i * 5], z = segs[i * 5 + 1], ex = segs[i * 5 + 2], ez = segs[i * 5 + 3]
      const dx = ex - x, dz = ez - z, inv = 1 / (dx * dx + dz * dz || 1)
      const a0 = (Math.min(x, ex) - REACH) >> shift, a1 = (Math.max(x, ex) + REACH) >> shift
      const b0 = (Math.min(z, ez) - REACH) >> shift, b1 = (Math.max(z, ez) + REACH) >> shift
      for (let b = b0; b <= b1; b++) for (let a = a0; a <= a1; a++) {
        const cx = (a << shift) + half - x, cz = (b << shift) + half - z
        const t = Math.max(0, Math.min(1, (cx * dx + cz * dz) * inv))
        if ((cx - dx * t) ** 2 + (cz - dz * t) ** 2 > radius2) continue
        put(a, b, i)
      }
    }
  }
  const head = 9, count = new Uint32Array(nx * nz + 1)
  const square = (x: number, z: number) => (z - gz0) * nx + x - gx0
  visit(SHIFT, (x, z) => count[square(x, z) + 1]++)
  for (let k = 0; k < nx * nz; k++) count[k + 1] += count[k]
  // Keep the survey window and its bounded reference count on the coarse grid.
  // The shader walks a smaller list per pixel. Each populated square points to
  // SIDE² consecutive bins, sharing the end offset with the next square.
  const pageTable = head + count.length
  const pages = new Uint32Array(fine ? nx * nz : 0)
  const start = pageTable + pages.length
  // Empty squares all point at one page of empty bins.
  let bins = fine ? SIDE * SIDE : 0
  pages.fill(start)
  for (let i = 0; i < pages.length; i++) {
    if (count[i] === count[i + 1]) continue
    pages[i] = start + bins
    bins += SIDE * SIDE
  }
  const offsets = new Uint32Array(bins + 1)
  const bin = (x: number, z: number) => {
    const page = pages[square(x >> (SHIFT - SUB_SHIFT), z >> (SHIFT - SUB_SHIFT))]
    return page - start + (z & (SIDE - 1)) * SIDE + (x & (SIDE - 1))
  }
  offsets[0] = count[nx * nz]
  if (fine) visit(SUB_SHIFT, (x, z) => offsets[bin(x, z) + 1]++)
  for (let i = 0; i < bins; i++) offsets[i + 1] += offsets[i]
  const refs = start + offsets.length, data = refs + offsets[bins]
  const gpu = new Uint32Array(data + ns * 5)
  gpu.set([gx0, gz0, nx, nz, head, refs, data, ns, fine ? pageTable : 0])
  gpu.set(count, head)
  visit(SHIFT, (x, z, i) => { gpu[refs + count[square(x, z)]++] = i })
  gpu.set(pages, pageTable)
  gpu.set(offsets, start)
  // A small bin lists its paint and iron first: FAST_SHADE draws neither rut wear nor repair cuts, and stops at the first.
  const bare = (kind: number) => kind === STYLES.laneWear || kind === STYLES.repair
  if (fine) for (const last of [false, true]) visit(SUB_SHIFT, (x, z, i) => { gpu[refs + offsets[bin(x, z)]++] = i }, (kind) => bare(kind) === last)
  gpu.set(segs, data)
  onFinish?.(profileWindow(gpu))
  return gpu
}

/**
 * Marked asphalt at ray distance `t`. RGB carries its colour and alpha the area of raised reflector lens; `markFinish`
 * (road-markings.ts) carries what else its shading needs. What each layer covers is added up over the square's segments
 * and laid once, from the binder up (lane wear, repairs, coatings, paint, rails, iron, reflectors), so the order the
 * records come in never shows, and two pieces of one line meet with no seam.
 * Every position is whole cells (the march's corner near the eye and the cell `ro` is in) and a small remainder, so a
 * line keeps its edge to the millimetre half a megametre from the frame's origin, where a float steps by 6 mm.
 */
export const MARKS = /* wgsl */ `
@group(0) @binding(6) var<storage, read> marks: array<u32>;
${SIDEWALKS}
${ROAD_MARKINGS}
${ASPHALT_MATERIAL}
var<private> markStop: f32;
// Untested faces keep the stock finish. A successful walk also protects
// anti-aliased reflector rims and housings, independently of lens retroreflection.
var<private> markProtected: f32 = 1.0;
var<private> markFinish: MarkFinish = MarkFinish(0.0, 1.0, 0.8, 0.0, 0.0, 0.0);
// How well the road's own surface holds a film of rain: polished wheel paths, tar and new black top shine, old open stone does not.
var<private> markSheen: f32 = 1.0;
// The share of [lo, hi] a box of half-width w round x covers.
fn markBand(x: f32, lo: f32, hi: f32, w: f32) -> f32 { return clamp((min(hi, x + w) - max(lo, x - w)) / (2.0 * w), 0.0, 1.0); }
// The same for a band either side of a line, lo to hi from it.
fn markBoth(d: f32, lo: f32, hi: f32, w: f32) -> f32 { return select(markBand(d, lo, hi, w) + markBand(d, -hi, -lo, w), markBand(d, -hi, hi, w), lo <= 0.0); }
// Paint worn into the road (#810): how much of a mark's paint holds at a whole cell \`at\` and its remainder \`fr\`, 0.90
// to 0.96 of it, where the asphalt's aggregate breaks through in 40 cm patches and 10 cm flecks. Keyed on the cell wrapped
// to 2048 in integers, so it holds half a megametre out; each scale settles to the same mean as a pixel grows past it
// (\`across\`, cells), so a far line keeps its brightness and never sparkles.
fn markHash(c: vec2i) -> f32 {
  var h = (bitcast<u32>(c.x) * 0x8da6b343u) ^ (bitcast<u32>(c.y) * 0xd8163841u);
  h = (h ^ (h >> 15u)) * 0x2c1b3c6du;
  h = h ^ (h >> 13u);
  return f32(h >> 8u) * (1.0 / 16777215.0);
}
fn markWear(at: vec2i, fr: vec2f, across: f32) -> f32 {
  let c = at & vec2i(${WEAR_WRAP});
  let i = c >> vec2u(2u);
  let j = (i + vec2i(1)) & vec2i(${WEAR_WRAP >> 2});
  let l = (vec2f(c & vec2i(3)) + fr) * 0.25;
  let u = l * l * (3.0 - 2.0 * l);
  let patches = mix(mix(markHash(i), markHash(vec2i(j.x, i.y)), u.x), mix(markHash(vec2i(i.x, j.y)), markHash(j), u.x), u.y);
  // Chips are round and 2 cm across, on a lattice turned off the world's grid so they never line up with it.
  var chips = 0.0;
  let close = 1.0 - smoothstep(0.05, 0.18, across);
  if (close > 0.0) {
    let gravel = asphStone(c, fr);
    chips = fn_road_chip(gravel.z * gravel.w, patches);
  }
  let flecks = markHash(c + vec2i(4096, 0));
  let worn = 0.07 + 0.03 * (patches - 0.5) * clamp((3.0 - across) / 2.0, 0.0, 1.0)
    + 0.09 * (flecks - 0.5) * clamp((0.8 - across) / 0.5, 0.0, 1.0)
    + chips * close;
  return 1.0 - worn;
}
// How much a lane's tyres run over a point this far from its middle: two paths, each the width drivers wander over.
fn markRolled(d: f32, w: f32) -> f32 {
  let off = abs(d) - ${ROAD_RUT}.0;
  let spread = 7.5 + w * w;
  return exp(-off * off / spread) * sqrt(7.5 / spread);
}
// How much of the run to x falls on the first \`on\` of each \`period\`, and the share of [x - w, x + w] that does.
fn markOn(x: f32, period: f32, on: f32) -> f32 { let n = floor(x / period); return n * on + clamp(x - n * period, 0.0, on); }
fn markPeriodic(x: f32, period: f32, on: f32, w: f32) -> f32 { return clamp((markOn(x + w, period, on) - markOn(x - w, period, on)) / (2.0 * w), 0.0, 1.0); }
fn markLum(c: vec3f) -> f32 { return dot(c, vec3f(0.2126, 0.7152, 0.0722)); }
// A paint and the light its beads return: share of a fully beaded line's.
fn markBeaded(paint: vec3f, share: f32) -> vec4f { return vec4f(paint, markLum(paint) * share); }
// The bands of a line drawn round its nearest segment, d from it with a footprint w across: white, a cable car's
// rails, a streetcar's. Rails: the worn top of each rail 6 cm wide, the groove inside it 3 cm, 1067 mm between their
// inner faces for a cable car with the cable's slot between them (2 cm, in steel lips), 1435 mm for a streetcar. Steel
// worn bright where wheels run, the groove and the slot dark with the road's grime.
// The fourth number is the light its beads return, which steel has none of.
fn markLines(col: vec4f, skin: ptr<function, vec3f>, slot: u32, d: f32, w: f32, wear: f32) -> vec4f {
  // A continuous line covers the binder beneath it by exactly the same
  // fraction in colour, roughness and wet film, including at crossings.
  if (slot == 0u) {
    let paint = markBoth(d, 0.0, 0.5, w) * wear;
    *skin = mix(*skin, vec3f(0.66, 1.0, 0.0), paint);
    return mix(col, markBeaded(looks.palette[2].rgb, 1.0), paint);
  }
  var steel: f32;
  var groove: f32;
  if (slot == 1u) {
    steel = markBoth(d, 0.1, 0.4, w) + markBoth(d, 5.335, 5.935, w);
    groove = markBoth(d, 0.0, 0.1, w) + markBoth(d, 5.035, 5.335, w);
  } else {
    steel = markBoth(d, 7.175, 7.775, w);
    groove = markBoth(d, 6.875, 7.175, w);
  }
  *skin = mix(mix(*skin, vec3f(0.36, 1.0, 0.0), steel), vec3f(0.72, 1.0, 0.0), groove);
  let c = mix(col, vec4f(0.26, 0.26, 0.27, 0.0), steel);
  return mix(c, vec4f(0.03, 0.028, 0.026, 0.0), groove);
}
// (#704) Whether the second walk over a square's segments, for where one line crosses another of its kind, is made
// only where it can find one: where the square holds lines of that kind more than 14 degrees off the first of them.
// A crossing is a segment over 30 degrees off the nearest one, so lines all within 14 degrees of one of them (a
// straight road's lanes) have none, and most asphalt was walking its square twice to learn so. The same picture.
// Every street has been dug up (#2591): square cuts where a pipe was mended, now and then a trench down half a block. The survey
// records few of them, so the rest are laid out here, on the city's own grid, which is turned 1 in 6 off the compass and so
// stays whole numbers of cells wherever we are. x: how deep the point lies in one (cells, below 0 outside), y: whether its nearest
// edge runs across the street, z: how old it is, 0 to 1. No street off that grid has any.
fn markPatch(at: vec2i, fr: vec2f, u: vec2f) -> vec3f {
  let east = abs(u.x) > abs(u.y);
  let turn = select(-1, 1, (u.x * u.y > 0.0) == east);
  let way = vec2f(6.0, f32(turn)) * 0.1643990;
  if (max(abs(dot(u, way)), abs(u.y * way.x - u.x * way.y)) < 0.997) { return vec3f(-1e9, 0.0, 0.0); }
  let e = vec2i(6 * at.x + turn * at.y, 6 * at.y - turn * at.x);
  let ef = vec2f(6.0 * fr.x + f32(turn) * fr.y, 6.0 * fr.y - f32(turn) * fr.x);
  let c = select(e.yx, e, east);
  let cf = select(ef.yx, ef, east);
  var best = vec3f(-1e9, 0.0, 0.0);
  let i = vec2i(c.x >> 9u, c.y >> 8u);
  let h = markHash(i & vec2i(4095));
  if (h < 0.42) {
    let r = fract(h * vec4f(971.3, 1723.7, 3301.1, 5233.9));
    let size = vec2f(9.0 + 27.0 * r.x * r.x, 5.0 + 12.0 * r.y);
    let mid = vec2f(42.1, 21.0) + (r.zw * 2.0 - 1.0) * (vec2f(40.0, 19.5) - size);
    let d = size - abs((vec2f(f32(c.x & 511), f32(c.y & 255)) + cf) * 0.1643990 - mid);
    best = vec3f(min(d.x, d.y), select(0.0, 1.0, d.x < d.y), fract(h * 7919.0));
  }
  let k = vec2i(c.x >> 12u, c.y >> 10u);
  let t = markHash((k & vec2i(1023)) + vec2i(5000, 77));
  if (t < 0.6) {
    let r = fract(t * vec3f(977.1, 1861.3, 4093.7));
    let a = (f32(c.x & 4095) + cf.x) * 0.1643990;
    let b = (f32(c.y & 1023) + cf.y) * 0.1643990;
    let d = vec2f(min(a - 60.0 * r.y, 670.0 - 200.0 * r.z - a), 3.4 - abs(b - 20.0 - 128.0 * r.x));
    let deep = min(d.x, d.y);
    if (deep > best.x) { best = vec3f(deep, select(0.0, 1.0, d.x < d.y), 0.35 + 0.5 * r.y); }
  }
  return best;
}
const MARK_CROSSINGS_LAZY: bool = ${MARK_CROSSINGS_LAZY ? 'true' : 'false'};
fn marked(col: vec3f, eye: vec3f, rd: vec3f, distanceToHit: f32, railsOnly: bool) -> vec4f {
  markStop = 0.0;
  markSheen = 1.0;
  markProtected = 0.0;
  markFinish = MarkFinish(0.0, 1.0, 0.8, 0.0, 0.0, 0.0);
  let ro = eye / ROAD_UNIT;
  let t = distanceToHit / ROAD_UNIT;
  let nx = marks[2];
  if (nx == 0u || t > 4000.0) { return vec4f(col, 0.0); }
  // The march's numbers are measured from a corner near the eye (march.ts \`tell\`), which the fog's terms carry.
  let o = floor(ro);
  let oi = vec2i(i32(g.fog.w), i32(g.fogTint.a)) / i32(ROAD_UNIT) + vec2i(i32(o.x), i32(o.z));
  let lp = (ro - o) + rd * t;
  let p = vec2f(lp.x, lp.z);
  // The surface's height in the world's cells (the march's corner is at -g.sea), against each mark's ceiling.
  let wy = lp.y + o.y - g.sea / ROAD_UNIT;
  let at = oi + vec2i(floor(p));
  let gx = (at.x >> ${SHIFT}u) - i32(marks[0]);
  let gz = (at.y >> ${SHIFT}u) - i32(marks[1]);
  if (gx < 0 || gz < 0 || gx >= i32(nx) || gz >= i32(marks[3])) { return vec4f(col, 0.0); }
  // The pixel's footprint on the road: a pixel across the look, longer along it as the look glances (a mip's filter).
  let across = g.pixel * max(t, 1.0);
  let along = across / max(abs(rd.y), 0.03);
  let square = u32(gz) * nx + u32(gx);
  var k = marks[4] + square;
  // The grid includes 24 cells around a segment. At a glancing angle the
  // filtered width can extend beyond it. Use the original list there.
  let small = marks[8] != 0u && 0.5 * along <= ${REACH - 20}.0;
  if (small) {
    let page = marks[marks[8] + square];
    let sub = (vec2u(at) >> vec2u(${SUB_SHIFT}u)) & vec2u(${SIDE - 1}u);
    k = page + sub.y * ${SIDE}u + sub.x;
  }
  let first = marks[k];
  let last = marks[k + 1u];
  if (first == last) { return vec4f(col, 0.0); }
  let flat = length(rd.xz);
  let v = select(vec2f(1.0, 0.0), rd.xz / flat, flat > 1e-4);
  let white = looks.palette[2].rgb;
  let yellow = looks.palette[59].rgb;
  // Paint is worn the same at this spot whichever line it belongs to (rails are steel and are not).
  // Min keeps line coverage, beads, rail crossings and reflectors. Use mean wear
  // without sampling chips, ruts, cracks and tar in the lighting pass.
  var wear = 0.93;
  if (!FAST_SHADE) { wear = markWear(at, p - floor(p), across); }
  let reach = ${REACH}.0 + 0.5 * along;
  // What each layer covers: red and green coating (and how much of it wheels run over), white, yellow and rainbow paint.
  var red = 0.0;
  var green = 0.0;
  var rolled = 0.0;
  var inkWhite = 0.0;
  var inkYellow = 0.0;
  var inkBow = 0.0;
  var bowPaint = vec3f(0.0);
  // The nearest lane's middle (how far off, to which side, its condition), the deepest a point is inside a repair, and iron.
  var laneOff = 1e9;
  var laneSide = 0.0;
  var laneWay = vec2f(1.0, 0.0);
  var lanePci = 100.0;
  var laneWide = 1.0;
  var cutIn = -1e9;
  var cutWide = 1.0;
  var iron = vec4f(0.0);
  var reflector = 0.0;
  var rim = 0.0;
  var lens = 0.0;
  var track = 0.0;
  // Lines whose bands are drawn round the nearest of their segments (so that a track's rails bend with it): white,
  // a cable car's, a streetcar's; how far, and the footprint's half-width across that segment.
  // Keep each three-way lookup in vector lanes, including both axes of the heading.
  var near = vec3f(1e9);
  var wide = vec3f(1.0);
  var headingX = vec3f(0.0);
  var headingY = vec3f(0.0);
  // And the nearest that crosses that one (more than 30 degrees off it): where two tracks cross, each keeps its rails
  // in the square their gauges share. A gentle bend's next segment is not one, or its round end would be a spur.
  var cross = vec3f(1e9);
  var crossWide = vec3f(1.0);
  // The first line of each kind met in this square, and which kinds hold one that runs another way.
  var firstWayX = vec3f(0.0);
  var firstWayY = vec3f(0.0);
  var met = 0u;
  var askew = 0u;
  let segs = marks[6];
  for (var i = first; i < last; i++) {
    if ((SHADE_CUT & 16384u) != 0u) { tally += 1u; }
    let s = segs + marks[marks[5] + i] * 5u;
    let style = marks[s + 4u];
    let kind = style & 15u;
    if (FAST_SHADE && small && (kind == ${ROAD_STYLES.laneWear}u || kind == ${ROAD_STYLES.repair}u)) { break; }
    if (railsOnly && kind != 6u && kind != 7u) { continue; }
    let a = vec2f(vec2i(i32(marks[s]), i32(marks[s + 1u])) - oi);
    let b = vec2f(vec2i(i32(marks[s + 2u]), i32(marks[s + 3u])) - oi);
    let ceiling = (style >> ${CEILING_SHIFT}u) & 0xffffu;
    if (ceiling != 0u && wy >= f32(ceiling) - ${1 + CEILING_CLEAR}.0) { continue; }
    let d = b - a;
    let l = length(d);
    if (l < 0.5) { continue; }
    let u = d / l;
    let r = p - a;
    let tt = dot(r, u);
    let side = r.x * u.y - r.y * u.x;
    // Nothing reaches further than this (\`REACH\`), so a square's other records cost no more.
    if (abs(side) > reach || tt < -reach || tt > l + reach) { continue; }
    // The footprint's half-width across the segment and along it.
    let q = vec2f(-u.y, u.x);
    let wq = max(0.5 * length(vec2f(along * dot(q, v), across * (q.x * v.y - q.y * v.x))), 0.01);
    let wu = max(0.5 * length(vec2f(along * dot(u, v), across * (u.x * v.y - u.y * v.x))), 0.01);
    // Raised buttons sit in the dash gap or between the two yellows.
    // Filter both axes on the same footprint as the paint. The dark edge
    // and inset return stay attached to the segment through camera motion.
    if ((kind == 2u || kind == 3u) && tt >= 0.0 && tt <= l) {
      let period = select(60.0, 90.0, kind == 2u);
      let offset = select(30.0, 60.0, kind == 2u);
      let run = tt - floor(tt / period) * period - offset;
      let corner = smoothstep(0.23, 0.60, abs(side)) * 0.18;
      let button = markBand(side, -0.47, 0.47, wq) * markBand(run, -0.54 + corner, 0.54 - corner, wu);
      reflector = max(reflector, button * (1.0 - 0.46 * smoothstep(0.17, 0.5, abs(side))));
      lens = max(lens, markBand(side, -0.32, 0.32, wq) * markBand(abs(run), 0.13, 0.42, wu));
      rim = max(rim, markBand(side, -0.56, 0.56, wq) * markBand(run, -0.61 + corner, 0.61 - corner, wu));
      // A broad, slightly darker polish along the paths of passing tyres.
      let taper = smoothstep(0.0, 12.0, min(tt, l - tt));
      let rut = min(abs(abs(side) - 8.0), abs(abs(side) - 21.0));
      track = max(track, taper * (1.0 - smoothstep(0.4, 3.0, rut)));
    }
    let colour = (style >> 4u) & 3u;
    let payload = style >> ${ROAD_PAYLOAD_SHIFT}u;
    if (kind == 4u || kind == 5u || kind == ${ROAD_STYLES.stopBar}u) {
      markStop = max(markStop, 1.0 - smoothstep(5.0, 20.0, max(abs(side), max(-tt, tt - l))));
    }
    var cover = 0.0;
    switch kind {
      // A dash of 3 m in every 9 m, 10 cm wide.
      case 2u: { cover = markBoth(side, 0.0, 0.5, wq) * markBand(tt, 0.0, l, wu) * markPeriodic(tt, 90.0, 30.0, wu); }
      // Each yellow stroke ends square at the stop. A distance to a
      // clamped segment would join the two stripes in a semicircle.
      case 3u: { cover = markBoth(side, 0.5, 1.5, wq) * markBand(tt, 0.0, l, wu); }
      // Continental bars: 60 cm wide and 60 cm apart along the crossing, 3 m long across it.
      case 4u: {
        cover = markBoth(side, 0.0, 15.0, wq) * markBand(tt, 2.0, l - 2.0, wu) * markPeriodic(tt - 2.0, 12.0, 6.0, wu);
        if (colour == 2u) {
          let bar = min(u32(max(floor(((tt - 2.0) / max(l - 4.0, 12.0)) * 6.0), 0.0)), 5u);
          let bow = array<vec3f, 6>(vec3f(0.62, 0.03, 0.03), vec3f(0.8, 0.25, 0.02), vec3f(0.85, 0.66, 0.05), vec3f(0.05, 0.4, 0.08), vec3f(0.03, 0.12, 0.55), vec3f(0.3, 0.04, 0.4));
          bowPaint = select(bowPaint, bow[bar], cover > inkBow);
        }
      }
      // Two lines either side of the crossing.
      case 5u: { cover = markBoth(side, 13.0, 15.0, wq) * markBand(tt, 0.0, l, wu); }
      case ${ROAD_STYLES.transitRed}u: {
        let on = markBand(side, ${-ROAD_WIDTHS.transitRed / 2}.0, ${ROAD_WIDTHS.transitRed / 2}.0, wq) * markBand(tt, 0.0, l, wu);
        red += on;
        rolled = max(rolled, on * markRolled(side, wq));
      }
      case ${ROAD_STYLES.bikeGreen}u: {
        let on = markBand(side, ${-ROAD_WIDTHS.bikeGreen / 2}, ${ROAD_WIDTHS.bikeGreen / 2}, wq) * markBand(tt, 0.0, l, wu);
        green += on;
        // One narrower path through the green coating. Broaden and
        // attenuate it as the pixel grows, as for the paired motor ruts.
        let spread = 6.0 + wq * wq;
        rolled = max(rolled, on * 0.68 * exp(-side * side / spread) * sqrt(6.0 / spread));
      }
      // Through a junction: 1.5 m of green in every 3 m.
      case ${ROAD_STYLES.bikeCrossing}u: { green += markBand(side, ${-ROAD_WIDTHS.bikeGreen / 2}, ${ROAD_WIDTHS.bikeGreen / 2}, wq) * markBand(tt, 0.0, l, wu) * markPeriodic(tt, 30.0, 15.0, wu); }
      case ${ROAD_STYLES.stopBar}u: { cover = markBand(side, ${-ROAD_WIDTHS.stopBar / 2}, ${ROAD_WIDTHS.stopBar / 2}, wq) * markBand(tt, 0.0, l, wu); }
      // (\`side\` is to the driver's left.)
      case ${ROAD_STYLES.stencil}u: { if (abs(side) < ${ROAD_WIDTHS.stencil / 2} + wq && tt > -wu && tt < l + wu) { cover = markStencil(payload, -side, tt, l, wq, wu); } }
      case ${ROAD_STYLES.laneWear}u: {
        // Wheels do not stop at a record's end: its wear runs on for a metre, fading, and the next piece's takes over.
        let past = max(max(-tt, tt - l), 0.0);
        let off = abs(side) + past;
        if (abs(side) < ${ROAD_WIDTHS.laneWear / 2} + wq && past < 12.0 && off < laneOff) {
          laneOff = off; laneWay = u; laneSide = side; laneWide = wq; lanePci = clamp(f32(payload), 0.0, 100.0);
        }
      }
      case ${ROAD_STYLES.repair}u: {
        let across = min(f32(payload), 20.0) - abs(side);
        let ends = min(tt, l - tt);
        if (min(across, ends) > cutIn) { cutIn = min(across, ends); cutWide = select(wu, wq, across < ends); }
      }
      case ${ROAD_STYLES.iron}u: {
        let let_in = markIron(payload, -side, tt, l, wq, wu);
        if (let_in.a > iron.a) { iron = let_in; }
      }
      default: {
        var slot = -1;
        if (kind == 1u) { slot = 0; } else if (kind == 6u) { slot = 1; } else if (kind == 7u) { slot = 2; }
        if (slot >= 0) {
          let dist = length(r - u * clamp(tt, 0.0, l));
          if (dist < near[slot]) { near[slot] = dist; wide[slot] = wq; headingX[slot] = u.x; headingY[slot] = u.y; }
          let bit = 1u << u32(slot);
          if ((met & bit) == 0u) { met |= bit; firstWayX[slot] = u.x; firstWayY[slot] = u.y; }
          else if (abs(dot(u, vec2f(firstWayX[slot], firstWayY[slot]))) < 0.97) { askew |= bit; }
        }
      }
    }
    if (colour == 2u && kind == 4u) { inkBow = max(inkBow, cover); }
    else if (kind == 3u || (colour == 1u && kind < ${ROAD_STYLES.transitRed}u)) { inkYellow += cover; }
    else { inkWhite += cover; }
  }
  if (min(min(near[0], near[1]), near[2]) < 12.0 && (askew != 0u || !MARK_CROSSINGS_LAZY)) {
    for (var i = first; i < last; i++) {
      if ((SHADE_CUT & 16384u) != 0u) { tally += 1u; }
      let s = segs + marks[marks[5] + i] * 5u;
      let kind = marks[s + 4u] & 15u;
      if (FAST_SHADE && small && (kind == ${ROAD_STYLES.laneWear}u || kind == ${ROAD_STYLES.repair}u)) { break; }
      if (railsOnly && kind != 6u && kind != 7u) { continue; }
      let ceiling = (marks[s + 4u] >> ${CEILING_SHIFT}u) & 0xffffu;
      if (ceiling != 0u && wy >= f32(ceiling) - ${1 + CEILING_CLEAR}.0) { continue; }
      var slot = -1;
      if (kind == 1u) { slot = 0; } else if (kind == 6u) { slot = 1; } else if (kind == 7u) { slot = 2; }
      if (slot < 0 || near[slot] > 12.0) { continue; }
      let a = vec2f(vec2i(i32(marks[s]), i32(marks[s + 1u])) - oi);
      let d = vec2f(vec2i(i32(marks[s + 2u]), i32(marks[s + 3u])) - oi) - a;
      let l = length(d);
      if (l < 0.5) { continue; }
      let u = d / l;
      if (abs(dot(u, vec2f(headingX[slot], headingY[slot]))) > 0.866) { continue; }
      // Only beside it, not round its ends: a branch's or a tight curve's clamped end drew a ring of rail.
      let ta = dot(p - a, u);
      if (ta < 0.0 || ta > l) { continue; }
      let dist = abs((p - a).x * u.y - (p - a).y * u.x);
      if (dist < cross[slot]) { cross[slot] = dist; crossWide[slot] = max(0.5 * length(vec2f(along * dot(vec2f(-u.y, u.x), v), across * (-u.y * v.y - u.x * v.x))), 0.01); }
    }
  }
  // The road itself: old binder goes pale and stony, new stays black; tyres polish two paths a lane, which wear, dip and
  // at last craze, and oil drips between them. A mark's own rut stands in where no lane says where its wheels run.
  let fr = p - floor(p);
  let coated = min(red, 1.0) + min(green, 1.0) > 0.0;
  var mended = 0.0;
  if (!FAST_SHADE && laneOff < 1e8 && !coated && t < 900.0) {
    let old = markPatch(at, fr, laneWay);
    // A crew works one lane at a time, so a cut stops at the lane's edge.
    let rim = ${ROAD_WIDTHS.laneWear / 2} - abs(laneSide);
    if (min(old.x, rim) > cutIn) {
      cutIn = min(old.x, rim);
      mended = old.z;
      let edge = select(vec2f(-laneWay.y, laneWay.x), laneWay, old.y > 0.5 && old.x < rim);
      cutWide = max(0.5 * length(vec2f(along * dot(edge, v), across * (edge.x * v.y - edge.y * v.x))), 0.01);
    }
  }
  let lane = laneOff < 1e8 && cutIn < 1.0;
  var blot = 0.5;
  if (!FAST_SHADE && (coated || lane)) { blot = mix(0.5, markField(at, fr, 4u), clamp((12.0 - across) / 8.0, 0.0, 1.0)); }
  var tone = 1.0 - 0.19 * track * (1.0 - smoothstep(1.0, 5.0, across));
  var rut = 0.0;
  var age = 0.0;
  var tar = 0.0;
  if (!FAST_SHADE && lane) {
    let held = 1.0 - smoothstep(0.0, 12.0, laneOff - abs(laneSide));
    age = 1.0 - lanePci * 0.01;
    rut = markRolled(laneSide, laneWide) * held * (0.8 + 0.4 * blot);
    let drip = exp(-laneSide * laneSide / (7.0 + laneWide * laneWide)) * held;
    tone = 1.0 + held * (0.10 * age - 0.20 * smoothstep(0.6, 0.95, 1.0 - age));
    tone *= (1.0 - rut * (0.135 + 0.09 * age)) * (1.0 - drip * (0.06 + 0.06 * blot));
    let broken = held * (1.0 - smoothstep(0.35, 0.8, 1.0 - age));
    if (broken > 0.0) {
      let spot = markField(at, fr, 6u);
      // Poured crack seal wanders along the lane's two edges and goes off and on.
      // Each edge reads its own stretch of the noise, so the two never wander together.
      let hand = markField(at + select(vec2i(0), vec2i(701, 389), laneSide > 0.0), fr, 5u);
      let local = markField(at, fr, 2u);
      let snake = markBoth(abs(laneSide) - 12.3 - 4.4 * (hand - 0.5) - 1.1 * (local - 0.5), 0.0, 0.09 + 0.26 * local, laneWide);
      tar = 0.84 * snake * smoothstep(0.57, 0.72, mix(blot, hand, 0.5)) * smoothstep(0.2, 0.6, broken);
      // Crazing where a tired wheel path gave way: blocks near, their mean dirt once a pixel is wider than a crack.
      // A block's PCI controls how often local failures appear. A tyre
      // track is polished along its length, but cracks branch in short,
      // irregular clusters where the binder has actually failed.
      let weak = markField(at + vec2i(217, 899), fr, 3u);
      let failure = mix(weak, 1.0 - blot, 0.34) + 0.16 * (0.5 - spot);
      let gone = clamp(rut, 0.0, 1.0) * smoothstep(0.35, 0.9, broken) * smoothstep(0.51, 0.76, failure);
      if (gone > 0.01) {
        let fine = 1.0 - smoothstep(0.12, 0.35, across);
        var crack = 0.0;
        if (fine > 0.0) {
          let grain = markField(at, fr, 1u);
          let warped = fr + vec2f(grain - 0.5, blot - 0.5) * 0.6;
          crack = 1.0 - smoothstep(0.008, 0.035 + 0.03 * grain + across * 0.55, markCraze(at, warped));
        }
        tone *= 1.0 - gone * mix(0.065, (0.27 + 0.23 * blot) * crack, fine);
      }
    }
  }
  var c = vec4f(col * tone, 0.0);
  // skin: a roughness times its weight, the weight, and the share of it that is dark coating.
  let polish = clamp(rut, 0.0, 1.0) * (0.22 + 0.38 * age);
  var skin = vec3f(0.62 * polish, polish, 0.0);
  var repaired = 0.0;
  if (!FAST_SHADE && cutIn > -1.0 - cutWide) {
    // A trench filled with new black top, hand-poured tar along its saw cuts.
    let hand = cutIn + 0.5 * (markField(at, fr, 2u) - 0.5) * (1.0 - smoothstep(0.2, 0.8, across));
    let inside = markBand(cutIn, 0.0, 1e6, cutWide);
    repaired = inside;
    let fill = 0.46 + 0.42 * mended + 0.20 * (markField(at, fr, 3u) - 0.5);
    c = mix(c, vec4f(col * fill, 0.0), inside);
    skin = mix(skin, vec3f(0.22, 0.28, 0.0), inside);
    rut *= 1.0 - inside;
    tar = max(tar, markBoth(hand, 0.0, 0.26 + 0.17 * blot, cutWide) * (1.0 - 0.45 * mended));
  }
  let barePolish = skin.y;
  markSheen = mix(mix((1.0 - 0.35 * age) * (1.0 + 0.9 * clamp(rut, 0.0, 1.0)), 1.35, repaired), 2.0, tar);
  c = mix(c, vec4f(0.017, 0.017, 0.019, 0.0), tar * 0.92);
  skin = mix(skin, vec3f(0.36, 1.0, 0.0), tar * 0.92);
  var abrasion = 0.0;
  if (coated) {
    // Coating is thin: tyres take it off the stones in their paths first, in blots, and leave rubber on what holds.
    // Abrasion exposes small groups of stones. Lower-frequency traffic
    // density controls their occurrence, not a translucent grey stripe.
    let fine = 1.0 - smoothstep(0.18, 1.3, across);
    var grit = 0.5;
    if (!FAST_SHADE) { grit = markField(at + vec2i(485, 132), fr, 0u); }
    let traffic = clamp(rolled * (0.8 + 0.4 * blot), 0.0, 1.0);
    let scuff = fine * (1.0 - wear) * (0.35 + 0.65 * grit);
    abrasion = (0.05 + 0.32 * scuff + 0.10 * age) * traffic;
    let keep = 1.0 - 0.3 * scuff - abrasion;
    let aged = (0.89 + 0.22 * blot) * (1.0 - 0.40 * traffic) * (1.0 + 0.24 * fine * (grit - 0.5));
    c = mix(c, markBeaded(vec3f(0.188, 0.035, 0.026) * aged, 0.22), min(red, 1.0) * keep);
    skin = mix(skin, vec3f(0.76, 1.0, 1.0), min(red, 1.0) * keep);
    c = mix(c, markBeaded(vec3f(0.045, 0.172, 0.080) * aged, 0.32), min(green, 1.0) * keep);
    skin = mix(skin, vec3f(0.72, 1.0, 1.0), min(green, 1.0) * keep);
  }
  // Thick paint wears and loses its beads where wheels cross it.
  // The reinstated line over a utility cut has a broken, thinner coat.
  let repaint = wear * (1.0 - repaired * (0.23 + 0.26 * blot));
  let hard = repaint * (1.0 - abrasion) * (1.0 - clamp(rut, 0.0, 1.0) * (0.06 + 0.24 * blot * age));
  let beaded = 1.0 - 0.4 * clamp(rut, 0.0, 1.0);
  c = mix(c, markBeaded(yellow, beaded), min(inkYellow, 1.0) * hard);
  c = mix(c, markBeaded(bowPaint, 0.4 * beaded), inkBow * hard);
  c = mix(c, markBeaded(white, beaded), min(inkWhite, 1.0) * hard);
  skin = mix(skin, vec3f(0.66, 1.0, 0.0), clamp(inkYellow + inkBow + inkWhite, 0.0, 1.0) * hard);
  for (var k = 0u; k < 3u; k++) {
    c = markLines(c, &skin, k, near[k], wide[k], repaint);
    if (cross[k] < 12.0) { c = markLines(c, &skin, k, cross[k], crossWide[k], repaint); }
  }
  c = mix(c, vec4f(iron.rgb, 0.0), iron.a);
  skin = mix(skin, vec3f(0.42, 1.0, 0.0), iron.a);
  let lum = max(markLum(c.rgb), 0.01);
  markFinish = MarkFinish(clamp(c.a / lum, 0.0, 1.0), mix(1.0 / max(tone, 0.3), max(0.45 / lum, 1.0), skin.z), skin.x / max(skin.y, 1e-3), skin.y,
    clamp(rut, 0.0, 1.0) * (0.4 + 0.6 * age) * (1.0 - iron.a) * (1.0 - clamp(inkWhite + inkYellow, 0.0, 1.0)), skin.z);
  markProtected = max(max(rim, reflector), max(lens, skin.y - barePolish));
  let edge = mix(c.rgb, vec3f(0.028, 0.023, 0.021), rim);
  let housing = mix(edge, vec3f(0.54, 0.29, 0.045), reflector);
  return vec4f(mix(housing, vec3f(1.0, 0.78, 0.36), lens), lens);
}
`

/**
 * Shared WGSL rain wash-off attenuation & wet-surface sheen helpers (#601).
 * Used by `decals.ts` and optional road-mark shading paths so wash-off rules have one owner.
 */
export const MARK_RAIN_WGSL = /* wgsl */ `
// Computes rain-attenuated decal/mark opacity. Upward faces wash fastest; sheltered undersides resist.
fn markRainAtten(baseAlpha: f32, rainWetness: f32, washResist: f32, faceIdx: u32) -> f32 {
  let exposure = select(select(0.55, 0.15, faceIdx == 4u), 1.0, faceIdx == 3u);
  let wetFade = clamp(rainWetness * exposure * (1.0 - clamp(washResist, 0.0, 0.98)) * 0.42, 0.0, 0.85);
  return clamp(baseAlpha * (1.0 - wetFade), 0.0, 1.0);
}

// Darkens porous paint/soot slightly when rain-soaked while preserving bright markings.
fn markWetDarken(col: vec3f, rainWetness: f32, porosity: f32) -> vec3f {
  let damp = 1.0 - clamp(rainWetness, 0.0, 1.0) * clamp(porosity, 0.0, 0.65) * 0.35;
  return col * damp;
}
`

/**
 * Frame-rate-independent rain wash-off integrator (`1 - (1 - p) * exp(-rate * rain * exposure * dt)`).
 * Returns updated `washProgress` in `[0, 1]` where `1` means fully washed away.
 */
export function rainWashoffStep(
  washProgress: number,
  rainIntensity: number,
  dt: number,
  washRate: number,
  upwardExposure = 1.0,
): number {
  const p = Math.max(0, Math.min(1, washProgress))
  if (!(dt > 0) || !(rainIntensity > 0) || !(washRate > 0) || p >= 1) return p
  const h = Math.min(dt, 0.1)
  const k = washRate * Math.max(0, Math.min(2, rainIntensity)) * Math.max(0.05, Math.min(1.5, upwardExposure))
  return Math.min(1, 1 - (1 - p) * Math.exp(-k * h))
}

/** Converts a world normal into its closest cardinal `faceIdx` (`1=+X, 2=-X, 3=+Y, 4=-Y, 5=+Z, 6=-Z`) and rain exposure. */
export function surfaceRainExposure(normal: readonly [number, number, number]): { faceIdx: number; exposure: number } {
  const ax = Math.abs(normal[0])
  const ay = Math.abs(normal[1])
  const az = Math.abs(normal[2])
  if (ax + ay + az < 1e-4) return { faceIdx: 3, exposure: 1.0 }
  if (ax >= ay && ax >= az) return { faceIdx: normal[0] >= 0 ? 1 : 2, exposure: 0.55 }
  if (ay >= az) return { faceIdx: normal[1] >= 0 ? 3 : 4, exposure: normal[1] >= 0 ? 1.0 : 0.15 }
  return { faceIdx: normal[2] >= 0 ? 5 : 6, exposure: 0.55 }
}

