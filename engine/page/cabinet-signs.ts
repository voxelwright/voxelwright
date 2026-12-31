// The tall sign boxes that stand out over Chinatown's pavements (#2504): an enamelled steel cabinet about as high as a
// storey and as deep as a hand is long, on two arms off the wall, with the shop's trade in Chinese at its head, its name
// down its face, a neon tube round it and a tiled cap or a starred crown on top. Which shop has one, and whether its
// wall has room for it, is settled with every other sign (sign-slots.ts); its face is painted by the sign worker
// (sign-paint.ts `paintCabinet`) and its box is drawn in the storefront signs' one draw (storefront-signs.ts).
// This file is the design alone: the quarter, the colours, the trades' words, the sizes and the box's sides. It
// imports nothing at run time, so the places' build and Node's checks read it as the page does.
import type { SignSpec, SignStyle } from './storefront-signs.ts'

/** Cells to a metre. */
const M = 10

/**
 * Chinatown, world metres: from Powell to Kearny and Bush to Broadway. Its streets lie 9.3 degrees off the world's
 * axes, so the box is measured along them, from Grant and Clay.
 */
const GRANT = 52269, CLAY = 66845, SKEW = 0.163
export function inChinatown(x: number, z: number): boolean {
  const east = x - GRANT - SKEW * (z - CLAY), south = z - CLAY + SKEW * (x - GRANT)
  return east > -312 && east < 130 && south > -385 && south < 400
}

/**
 * Enamel, letters, tube and trim, set so the letters read by day from their paint and by night from their light. The
 * enamels are as bright as they may be without a glow of their own (`CABINET_GLOW`): darker ones were black in the shade.
 */
export const CABINET_PAINT: readonly Pick<SignStyle, 'bg' | 'ink' | 'accent' | 'trim'>[] = [
  { bg: '#9c2420', ink: '#fff1cf', accent: '#ffc24a', trim: '#3a0f10' }, // oxblood, cream, gold
  { bg: '#14665a', ink: '#fbf0d4', accent: '#ff9a7a', trim: '#0a2a26' }, // jade, cream, coral
  { bg: '#2a48a0', ink: '#ffe08a', accent: '#ff8fc0', trim: '#101b3d' }, // ink blue, yellow, pink
  { bg: '#6c2b70', ink: '#fdeee0', accent: '#6fe0e6', trim: '#2a102c' }, // plum, ivory, cyan
  { bg: '#b03a14', ink: '#fff3d6', accent: '#ffd23c', trim: '#4a1512' }, // vermilion, ivory, yellow
]

/** A trade's word as such a sign gives it. A shop whose trade is not here has its trade's emblem instead. */
const TRADE: Readonly<Record<string, string>> = {
  restaurant: '酒家', coffee: '咖啡', ice_cream: '甜品', bakery: '餅家', grocery: '雜貨', corner_store: '雜貨', market: '街市',
  supermarket: '超市', florist: '鮮花', books: '書店', salon: '髮廊', boutique: '商行', bar: '酒吧', pharmacy: '藥房', hardware: '五金',
}
export const hasTrade = (category: string) => category in TRADE

/** What a name says of the shop it is on, surest first: a bakery with tables is a bakery. */
const SAYS: readonly (readonly [string, RegExp])[] = [
  ['bakery', /\b(baker(y|ies)|bakeshop|patisserie|boulangerie)\b/i],
  ['pharmacy', /\b(pharmac(y|ies)|drug ?stores?)\b/i],
  ['salon', /\b(salon|(?<!dog )barbers?|barbershop|hair|nails?)\b/i],
  ['books', /\b(books|book ?(store|shop)s?)\b/i],
  ['restaurant', /\brestaurant\b/i],
  ['coffee', /\b(caf[eé]s?|caff[eè]s?|coffee)(?!\p{L})/iu],
  ['bar', /\b(bar|pub|tavern|saloon)\b/i],
  ['market', /\b(market|grocery|groceries|deli)\b/i],
]
const MARKETS = ['grocery', 'corner_store', 'supermarket']
/**
 * The trade a shop's sign word and window go by. The directory's category can contradict the name over the door ("G & Y
 * Bakery Cafe" is filed as a corner store): then the name has it, unless it names the category too. A gallery's "salon"
 * is filed as a cinema and is no hairdresser's, so that category stands. Restaurants, bakeries and ice-cream shops call
 * themselves cafes too: "cafe" has its way over a market or a bar alone.
 */
export function tradeOf(name: string, category: string): string {
  if (category === 'cinema') return category
  const said = SAYS.filter(([, word]) => word.test(name)).map(([trade]) => trade)
  if (!said.length || said.includes(MARKETS.includes(category) ? 'market' : category)) return category
  if (said[0] === 'coffee' && category !== 'bar' && !MARKETS.includes(category)) return category
  return said[0] === 'bar' || said[0] === 'market' ? category : said[0]
}

/** What makes a sign a cabinet. Lengths in metres. */
export interface Cabinet {
  /** Its colours, by their place in `CABINET_PAINT`. */
  paint: number
  crown: 'roof' | 'star'
  /** The trade's word down its head; empty: the trade's emblem. */
  trade: string
  /** How far its inner side stands from the wall it hangs on: the reach of its arms. */
  arm: number
}

/** The crown's height and the box's depth, metres. The box's outer side is as far out as an ordinary blade's. */
export const CROWN_H = 0.44, CABINET_D = 0.24, CABINET_REACH = 0.9
/**
 * The least height of its foot over the ground, metres: over a bus. So it needs no width of pavement, which the shops'
 * survey (`sw`) gives as under half a metre on much of Grant and Powell, where it is three.
 */
export const CABINET_FOOT = 3.8
/** Heights a box may be, tallest first. Its face is a quarter as wide as it is high, as its slot of the atlas is. */
const HEIGHTS = [2.8, 2.4, 2.0] as const

/** The whole heights (box and crown) a shop's cabinet may have, best first: neighbours start at different ones. */
export function cabinetHeights(seed: number): number[] {
  const first = (seed >>> 5) % 2
  return HEIGHTS.slice(first).map((h) => h + CROWN_H)
}
/** How wide a cabinet's face is, by its whole height. */
export const cabinetWidth = (whole: number) => (whole - CROWN_H) / 4

/** How far up and down from its box's middle an arm is, in half heights of the box; and the arms' heights over a foot. */
const ARM_AT = 0.72
export const cabinetArms = (foot: number, whole: number) => [-1, 1].map((k) => foot + ((whole - CROWN_H) / 2) * (1 + k * ARM_AT))

/** A shop's cabinet, by its seed. Its style is its own, not the trade's: a whole block of one trade is not one colour. */
export function cabinetOf(category: string, seed: number, arm: number): Cabinet {
  return { paint: (seed >>> 9) % CABINET_PAINT.length, crown: (seed >>> 14) % 5 < 3 ? 'roof' : 'star', trade: TRADE[category] ?? '', arm }
}

// ── The box ──

/** An instance's floats, and the most instances a cabinet is drawn as. */
const FLOATS = 20
export const CABINET_PARTS = 15
/** The mark (`glow`) of a cabinet's painted face, and of its other sides. */
export const CABINET_FACE = 2, CABINET_SIDE = -40
/** What a side is made of (uvRect.x). */
const TUBE = 0, STEEL = 1, IRON = 2, TILE = 3, GABLE = 4, STAR = 5

type V3 = readonly [number, number, number]

/**
 * Writes a cabinet's sides into `out` from instance `first`, and returns how many. `rect` is its face's slot in the
 * atlas, `born` when its picture came. Every side is a flat instance of the sign pass, so the box has its depth,
 * motion and fade, and nothing is drawn before its lettering is there.
 */
export function cabinetParts(
  out: Float32Array, first: number, spec: SignSpec, originX: number, originZ: number, rect: readonly [number, number, number, number], born: number,
): number {
  const cab = spec.cabinet!
  const half = Math.hypot(spec.hu[0], spec.hu[2])
  // `a` runs out from the wall, `n` along it, and up is up.
  const a: V3 = [spec.hu[0] / half, 0, spec.hu[2] / half], along = Math.hypot(spec.normal[0], spec.normal[2])
  const n: V3 = [spec.normal[0] / along, 0, spec.normal[2] / along]
  const crown = CROWN_H * M, d = (CABINET_D * M) / 2
  const boxHalf = spec.hv[1] - crown / 2, mid = -crown / 2, top = mid + boxHalf
  let i = first
  /** One side: its middle, half width and half height as (out, up, along), and which way it faces. */
  const side = (glow: number, c: V3, hu: V3, hv: V3, face: V3, both: boolean, kind: number, w = 0, h = 0) => {
    const o = i++ * FLOATS
    const put = (at: number, v: V3) => {
      out[at] = a[0] * v[0] + n[0] * v[2]
      out[at + 1] = v[1]
      out[at + 2] = a[2] * v[0] + n[2] * v[2]
    }
    put(o, c)
    out[o] += spec.at[0] - originX; out[o + 1] += spec.at[1]; out[o + 2] += spec.at[2] - originZ
    out[o + 3] = glow
    put(o + 4, hu); out[o + 7] = both ? 1 : 0
    put(o + 8, hv); out[o + 11] = born
    put(o + 12, face); out[o + 15] = spec.maxDistCells ?? 0
    if (glow === CABINET_FACE) out.set(rect, o + 16)
    else { out[o + 16] = kind; out[o + 17] = cab.paint; out[o + 18] = w; out[o + 19] = h }
  }
  for (const s of [1, -1]) side(CABINET_FACE, [0, mid, s * d], [half, 0, 0], [0, boxHalf, 0], [0, 0, s], false, 0)
  side(CABINET_SIDE, [half, mid, 0], [0, 0, d], [0, boxHalf, 0], [1, 0, 0], false, TUBE, 2 * d, 2 * boxHalf)
  side(CABINET_SIDE, [-half, mid, 0], [0, 0, d], [0, boxHalf, 0], [-1, 0, 0], false, STEEL, 2 * d, 2 * boxHalf)
  for (const s of [1, -1]) side(CABINET_SIDE, [0, mid + s * boxHalf, 0], [half, 0, 0], [0, 0, d], [0, s, 0], false, STEEL, 2 * half, 2 * d)
  // The arms run into the wall, so no gap shows where its face is set back between two mouldings.
  const reach = (cab.arm * M + 1.5) / 2
  for (const s of [1, -1]) {
    const y = mid + s * boxHalf * ARM_AT, x = -half - reach
    side(CABINET_SIDE, [x, y, 0], [reach, 0, 0], [0, 0.4, 0], [0, 0, 1], true, IRON)
    side(CABINET_SIDE, [x, y, 0], [reach, 0, 0], [0, 0, 0.4], [0, 1, 0], true, IRON)
  }
  if (cab.crown === 'roof') {
    const eave = half * 1.42, deep = d + 1.1, h = crown * 0.94, y = top + h / 2, l = Math.hypot(h, deep)
    for (const s of [1, -1]) side(CABINET_SIDE, [0, y, s * deep / 2], [eave, 0, 0], [0, h / 2, -s * deep / 2], [0, deep / l, s * h / l], true, TILE, 2 * eave, h)
    for (const s of [1, -1]) side(CABINET_SIDE, [s * half * 0.86, y, 0], [0, 0, deep], [0, h / 2, 0], [s, 0, 0], true, GABLE, 2 * deep, h)
  } else {
    const w = half * 0.66, h = crown * 0.94, y = top + h / 2
    for (const s of [1, -1]) side(CABINET_SIDE, [0, y, s * d], [w, 0, 0], [0, h / 2, 0], [0, 0, s], false, STAR, 2 * w, h)
    side(CABINET_SIDE, [w, y, 0], [0, 0, d], [0, h / 2, 0], [1, 0, 0], false, TUBE, 2 * d, h)
    side(CABINET_SIDE, [-w, y, 0], [0, 0, d], [0, h / 2, 0], [-1, 0, 0], false, STEEL, 2 * d, h)
    side(CABINET_SIDE, [0, y + h / 2, 0], [w, 0, 0], [0, 0, d], [0, 1, 0], false, STEEL, 2 * w, 2 * d)
  }
  return i - first
}

/** Linear light of a `#rrggbb`. */
export function linearOf(hex: string): [number, number, number] {
  const n = parseInt(hex.slice(1), 16)
  return [n >> 16, (n >> 8) & 255, n & 255].map((v) => (v / 255) ** 2.2) as [number, number, number]
}
/** Between these a face's paint goes from lit by the street alone to a light of its own: enamel under, letters and tubes over. */
export const CABINET_GLOW = [0.13, 0.32] as const

const table = (key: 'bg' | 'accent' | 'trim') => CABINET_PAINT.map((p) => `vec3f(${linearOf(p[key]).map((v) => v.toFixed(4)).join(',')})`).join(', ')

/**
 * How a cabinet's sides are lit, over the sign pass's own `shopFinish`: enamel, steel and tiles by the sun and sky that
 * reach them, and the letters and tubes by their own light as well, little of it by day. `px` is how much of the face
 * a pixel covers, for its lettering has no smaller copies.
 */
export const CABINET_SHADING = /* wgsl */ `
fn isCabinet(glow: f32) -> bool { return glow == ${CABINET_FACE}.0 || glow == ${CABINET_SIDE}.0; }
var<private> cabinetPx: vec2f = vec2f(0.0);

fn cabinetFace(i: Out) -> vec3f {
  let across = select(1.0 - i.uv.x, i.uv.x, i.uFront > 0.5);
  let down = 1.0 - i.uv.y;
  var sum = vec3f(0.0);
  for (var k = 0; k < 8; k++) {
    let o = vec2f(f32(k & 1) - 0.5, (f32(k >> 1u) - 1.5) * 0.5) * vec2f(0.5, 0.5) * min(cabinetPx, vec2f(0.12));
    // The picture lies on its side in its slot: its top is the slot's left.
    let q = clamp(vec2f(down + o.y, 1.0 - across - o.x), vec2f(0.0), vec2f(1.0));
    sum += pow(textureSampleLevel(atlas, samp, mix(i.uvRect.xy, i.uvRect.zw, q), 0.0).rgb, vec3f(2.2));
  }
  return sum / 8.0;
}

fn cabinetFinish(i: Out, sun: vec3f, sky: vec3f) -> vec3f {
  let light = sky + sun * 0.59;
  let hot = 0.22 + 2.5 * (1.0 - u.day);
  if (i.glow > 0.0) {
    let paint = cabinetFace(i);
    let own = smoothstep(${CABINET_GLOW[0]}, ${CABINET_GLOW[1]}, dot(paint, vec3f(0.2126, 0.7152, 0.0722)));
    // The tubes and letters light the enamel round them a little.
    return paint * (light + hot * own + 0.42 * (1.0 - u.day));
  }
  let kind = i.uvRect.x;
  let which = u32(i.uvRect.y);
  let enamel = array<vec3f, ${CABINET_PAINT.length}>(${table('bg')})[which];
  let tube = array<vec3f, ${CABINET_PAINT.length}>(${table('accent')})[which];
  let trim = array<vec3f, ${CABINET_PAINT.length}>(${table('trim')})[which];
  let size = i.uvRect.zw;
  let p = (i.uv - 0.5) * size;
  if (kind == ${TUBE}.0) {
    let rim = min(size.x * 0.5 - abs(p.x), size.y * 0.5 - abs(p.y));
    // One tube up the middle of the outer edge: the sign's line seen from across the street.
    let end = max(abs(p.y) - size.y * 0.5 + 1.1, 0.0);
    let r = length(vec2f(p.x, end));
    let body = select(enamel, trim, rim < 0.3);
    return body * light + tube * (light * smoothstep(0.45, 0.25, r) + hot / (1.0 + r * r * 22.0));
  }
  if (kind == ${IRON}.0) { return vec3f(0.030, 0.029, 0.032) * light; }
  if (kind == ${TILE}.0) {
    // Swept eaves: each end of the cap turns up, and its sides draw in towards the ridge.
    let x = abs(i.uv.x * 2.0 - 1.0);
    let lift = 0.42 * x * x * x;
    let reach = mix(1.0, 0.60, smoothstep(0.30, 1.0, i.uv.y));
    if (i.uv.y < lift || x > reach) { discard; }
    let rib = abs(fract(i.uv.x * 9.0) - 0.5) * 2.0;
    let edge = i.uv.y - lift;
    var glaze = mix(vec3f(0.030, 0.155, 0.120), vec3f(0.052, 0.235, 0.180), smoothstep(0.2, 0.9, rib));
    if (i.uv.y > 0.86) { glaze = vec3f(0.42, 0.24, 0.055); }
    // Seen from below, the cap shows its red boards.
    if (i.front < 0.5) { glaze = vec3f(0.25, 0.035, 0.026); }
    if (edge < 0.13) { return vec3f(0.62, 0.36, 0.085) * (light + 0.5 * hot); }
    return glaze * (light + 0.16 * (1.0 - u.day));
  }
  if (kind == ${GABLE}.0) {
    if (abs(i.uv.x * 2.0 - 1.0) > 1.0 - i.uv.y) { discard; }
    return vec3f(0.25, 0.035, 0.026) * light;
  }
  if (kind == ${STAR}.0) {
    let at = atan2(p.x, p.y);
    let star = abs(length(p) - (0.95 + 0.34 * cos(5.0 * at)));
    let rim = min(size.x * 0.5 - abs(p.x), size.y * 0.5 - abs(p.y));
    let ring = abs(rim - 0.32);
    let gold = vec3f(1.0, 0.58, 0.11);
    return enamel * light + gold * (light * smoothstep(0.26, 0.12, star) + hot / (1.0 + star * star * 40.0))
      + tube * (light * smoothstep(0.18, 0.08, ring) + 0.8 * hot / (1.0 + ring * ring * 70.0));
  }
  return trim * light;
}
`
