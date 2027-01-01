// Per-frame uniforms: the colours of the hour and the weather, and `tell`, which writes the Globals buffer for a view (#1603).
import { fogArrival } from '../sky-frame.ts'
import type { MarchState } from './state.ts'
import { getSkyControls, nightWeight, BASE_SKY_CONTROLS } from '../style.ts'
import { MOON_DIRECT, GLOBALS_LIGHT_SUN_F32, MAX_LEVELS, EDITS, EDITS_AT, UNDER, FOG_THICK, FOG_TOP, NEON_LIGHTS, GLOBALS_SKY_GAIN_F32, GLOBALS_SPAN_F32, GLOBALS_SPAN_LIT_F32 } from './config.ts'
import type { View } from './types.ts'
import { packSpan } from './span.ts'
import { packSpanLit } from './span-light.ts'
import { SIDE } from '../world.ts'

const ease = (t: number): number => { const u = Math.max(0, Math.min(1, t)); return u * u * (3 - 2 * u) }
/**
 * How far the street's lamps and windows are lit, 0 by day to 1 at night: by the sun's going down, or by weather dark
 * enough for them. Anything over 0 draws the whole screen with the night shader, so a few clouds (under 0.1 of sky
 * darkness, #1880) and moderate-to-heavy daytime SF coastal fog (fog <= 0.70, #2648) keep daytime streetlamps and
 * ReSTIR off; genuine dusk/night (`day` below 0.95), rain/overcast, or extreme whiteout fog (fog > 0.70) ramp up
 * smoothly without a step.
 */
export function lampsLit(day: number, rain: number, fog: number, cloud: number): number {
  const weather = Math.max(0.7 * rain, 0.25 * cloud)
  const skyDark = weather * ease((weather - 0.1) / 0.15)
  const fogDark = 0.45 * ease((fog - 0.7) / 0.3)
  return Math.max(1 - sunUp(day), skyDark, fogDark)
}
/** The hour's part of `lampsLit` and `skyLight`: 0 up to `day` 0.55, 1 from 0.95. */
const sunUp = (day: number) => ease((day - 0.55) / 0.4)
/**
 * How bright the sky is, for what has to compete with it (#3120): 1 at a clear noon, 0.84 in the densest fog, 0.2 under full
 * cloud or rain, 0 from dusk to dawn. It falls with `dull` (`dullness`) as the sun does in `colours`. `lampsLit` is no
 * measure of this: it says when lamps come on, and gives fog at noon more than full cloud, which is far darker.
 */
export function skyLight(day: number, dull: number): number { return sunUp(day) * (1 - 0.8 * Math.min(1, dull)) }
/** Haze a full night's rain adds (the units of `air.haze`). */
const RAIN_NIGHT_HAZE = 3.6
export function lightsNow(st: MarchState) { return lampsLit(st.day, st.rain, st.lightFog, st.cloud) }

export function dullness(st: MarchState) { return Math.max(st.rain, st.cloud, 0.2 * st.lightFog) }

/** Only weather fog dims the sun and lights the street. Views without a local eye keep full strength. */
export function updateFogLight(st: MarchState, eyeX = st.lightEyeX) {
  st.lightEyeX = eyeX
  const fog = eyeX === undefined ? st.fog : st.fog * fogArrival(st.front, eyeX)
  if (fog === st.lightFog) return
  st.lightFog = fog
  colours(st)
}

export function colours(st: MarchState) {
  type Colour = readonly [number, number, number]
  const mix = (a: Colour, b: Colour, t: number): Colour => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t]
  const times = (c: Colour, k: number): Colour => [c[0] * k, c[1] * k, c[2] * k]
  const hour = (night: Colour, noon: Colour, dusk: Colour) => mix(night, mix(noon, dusk, st.low), st.day)
  // Night sky and fill come from the style's sky controls (#1117); the default controls hold today's values exactly.
  // Weight 1 at full night, 0 from day 0.35 on, so golden hour (day near 1) keeps today's light.
  const sc = getSkyControls(), nightW = nightWeight(st.day), nightFill = 1 + (sc.nightFill - 1) * nightW
  const nightZenith = mix(BASE_SKY_CONTROLS.nightZenith, sc.nightZenith, nightW), nightHorizon = mix(BASE_SKY_CONTROLS.nightHorizon, sc.nightHorizon, nightW)
  const [sx, , sz] = st.sunMaps.s, flat = Math.hypot(sx, sz) || 1, white: Colour = [1, 1, 1], dark: Colour = nightHorizon, cloudy: Colour = [0.035, 0.045, 0.075]
  const overcast = dullness(st)
  const some = 0.42 + 0.58 * st.day, grey = times(mix([0.4, 0.43, 0.48], sc.nightOvercast, nightW), some), wet = (c: Colour, by = 0.85) => mix(c, grey, overcast * by)
  const fillGrey = 0.55 * (1 - sc.nightFillChroma * nightW), fillTint = mix(white, sc.nightFillTint, nightW)
  const fill = (c: Colour): Colour => { const k = st.world.options.surveyedWalls ? mix(c, times(white, 0.299 * c[0] + 0.587 * c[1] + 0.114 * c[2]), fillGrey) : c; return [k[0] * fillTint[0], k[1] * fillTint[1], k[2] * fillTint[2]] }
  st.f.set([
    ...times(mix(times([0.45, 0.58, 0.9], MOON_DIRECT * st.moon.light), times(mix([0.92, 0.78, 0.60], [1, 0.52, 0.26], st.low), (1 - 0.45 * st.low) * st.direct), st.day), 1 - 0.8 * overcast), st.day * st.direct * (1 - 0.5 * st.low) * (1 - 0.6 * overcast),
    ...times(fill(wet(times(mix([0.19, 0.28, 0.5], [0.3, 0.26, 0.4], st.low), some), 0.7)), nightFill), some,
    ...wet(hour(nightZenith, [0.07, 0.22, 0.62], [0.07, 0.11, 0.36])), 0.42 + 0.18 * st.low,
    ...wet(hour(dark, [0.5, 0.66, 0.88], [0.62, 0.4, 0.46])), 1.1 * st.low * st.day * (1 - overcast),
    ...wet(hour(dark, [0.5, 0.66, 0.88], [1.25, 0.5, 0.1])), sx / flat,
    ...times(hour(cloudy, white, [0.4, 0.26, 0.4]), 1 - 0.5 * overcast), sz / flat,
    ...times(hour(cloudy, white, [1.5, 0.66, 0.22]), 1 - 0.5 * overcast), (30 - 18 * st.low) * (1 - overcast),
    st.rain, st.rain, lightsNow(st), st.roofed,
  ], GLOBALS_LIGHT_SUN_F32)
  const s = (144 + MAX_LEVELS * 128 + 128) / 4
  const lit = mix(mix([0.8, 0.82, 0.85], [0.95, 0.72, 0.6], st.low), [0.6, 0.62, 0.66], Math.max(st.rain, st.cloud) * 0.8)
  st.f.set(mix(mix(BASE_SKY_CONTROLS.nightFogTint, sc.nightFogTint, nightW), times(lit, 0.9), Math.min(1, st.day * 1.15)), s + 12)
  if (st.air.sky && st.day > 0.5 && !st.rain) {
    const own = Math.min(1, (st.day - 0.5) / 0.4)
    for (const [at, colour] of [[44, st.air.sky.zenith], [48, st.air.sky.horizon], [52, st.air.sky.horizon]] as const) { const i = at + MAX_LEVELS * 32; for (let k = 0; k < 3; k++) st.f[i + k] += (colour[k] - st.f[i + k]) * own }
  }
}

export function marchView(st: MarchState, v: View): View { return st.fineScale === 1 ? v : { ...v, eye: [v.eye[0] * st.fineScale, v.eye[1] * st.fineScale, v.eye[2] * st.fineScale] } }

export function tell(st: MarchState, view: View, size: readonly [number, number], flags: number, time: number, starts?: readonly [number, number, number, number]) {
  const anchor = view.eye.map((v) => Math.floor(v / SIDE) * SIDE)
  if (st.farMap[3] > 0) {
    st.farBuf[0] = st.farMap[0] - anchor[0]; st.farBuf[1] = st.farMap[1] - anchor[2]; st.farBuf[2] = st.farMap[2]; st.farBuf[3] = st.farMap[3]
    st.device.queue.writeBuffer(st.looks, 256 * 16 + 16 * 32, st.farBuf)
  }
  if (st.farWedge) {
    st.wedgeBuf[0] = st.farWedge[0] - anchor[0]; st.wedgeBuf[1] = st.farWedge[1] - anchor[2]
    st.wedgeBuf[2] = st.farWedge[2]; st.wedgeBuf[3] = st.farWedge[3]; st.wedgeBuf[4] = st.farWedge[4]; st.wedgeBuf[5] = st.farWedge[5]
    st.wedgeBuf[6] = 0; st.wedgeBuf[7] = 0
  } else st.wedgeBuf.fill(0)
  st.device.queue.writeBuffer(st.looks, 256 * 16 + 16 * 32 + 16 + 512, st.wedgeBuf)
  if (st.lit) {
    for (let i = 0; i < st.lit.length; i += 4) {
      st.litBuf[i] = st.lit[i] - anchor[0]; st.litBuf[i + 1] = st.lit[i + 1] - anchor[1]; st.litBuf[i + 2] = st.lit[i + 2] - anchor[2]; st.litBuf[i + 3] = st.lit[i + 3]
    }
    st.device.queue.writeBuffer(st.looks, 256 * 16 + 16 * 32 + 16 + 512 + 64, st.litBuf.subarray(0, st.lit.length))
  }
  if (st.farKeep) {
    st.keepBuf[0] = st.farKeep[0] - anchor[0]; st.keepBuf[1] = st.farKeep[1] - anchor[1]; st.keepBuf[2] = st.farKeep[2] - anchor[2]; st.keepBuf[3] = 0
    st.keepBuf[4] = st.farKeep[3] - anchor[0]; st.keepBuf[5] = st.farKeep[4] - anchor[1]; st.keepBuf[6] = st.farKeep[5] - anchor[2]; st.keepBuf[7] = 1
  } else st.keepBuf.fill(0)
  st.device.queue.writeBuffer(st.looks, 256 * 16 + 16 * 32 + 16 + 512 + 32, st.keepBuf)
  st.editsBuf.fill(0)
  const nEdits = Math.min(st.farEdits.length, EDITS)
  for (let i = 0; i < nEdits; i++) {
    const b = st.farEdits[i], o = i * 8
    st.editsBuf[o] = b[0] - anchor[0]; st.editsBuf[o + 1] = b[1] - anchor[1]; st.editsBuf[o + 2] = b[2] - anchor[2]; st.editsBuf[o + 3] = 0
    st.editsBuf[o + 4] = b[3] - anchor[0]; st.editsBuf[o + 5] = b[4] - anchor[1]; st.editsBuf[o + 6] = b[5] - anchor[2]; st.editsBuf[o + 7] = 1
  }
  st.device.queue.writeBuffer(st.looks, EDITS_AT, st.editsBuf)
  st.f.set([view.eye[0] - anchor[0], view.eye[1] - anchor[1], view.eye[2] - anchor[2], view.tanHalf], 0)
  st.f.set([...view.right, size[0] / size[1]], 4)
  st.f.set([...view.up, time], 8)
  st.f.set(view.forward, 12)
  st.u[15] = st.world.levels.length
  st.f.set(st.sunMaps.s, 16)
  st.u[19] = flags | (st.under ? UNDER : 0)
  st.f.set(size, 20)
  st.u[22] = st.fastShadeOn ? 128 : 384
  st.f[23] = -anchor[1]
  st.f[24] = (2 * view.tanHalf) / size[1]
  st.f[25] = st.detail
  st.f[26] = st.day
  st.f[27] = st.low
  st.f.set(st.sunMaps.u, 28)
  st.f[31] = st.sunMaps.s[0] * anchor[0] + st.sunMaps.s[1] * anchor[1] + st.sunMaps.s[2] * anchor[2]
  st.f.set(st.sunMaps.v, 32)
  st.u[35] = st.maps ? 1 : 0
  st.world.levels.forEach((level, k) => {
    const told = st.sunMaps.tell(k, anchor as [number, number, number]), sunAt = 36 + MAX_LEVELS * 20 + k * 12
    st.f.set(told.base, sunAt)
    st.u.set(told.drawn, sunAt + 4)
    const at = 36 + k * 20, cell = 1 << k, { low, high } = level.whole, g = level.grid
    for (let a = 0; a < 3; a++) {
      st.f[at + a] = low[a] * SIDE * cell - anchor[a]
      st.f[at + 4 + a] = (high[a] - low[a]) * SIDE
      st.u[at + 8 + a] = ((low[a] % g[a]) + g[a]) % g[a]
      st.i32[at + 12 + a] = low[a] * SIDE
    }
    st.f[at + 3] = 1 / cell
    st.u[at + 11] = reachWord(level.whole.low, level.topOrigin, level.unmade)
    st.f[at + 7] = level.roof - anchor[1]
    for (let q = 0; q < 4; q++) st.f[at + 16 + q] = level.roofs[q] - anchor[1]
  })
  const s = (144 + MAX_LEVELS * 128 + 128) / 4
  if (starts) st.f.set([starts[0], starts[1], starts[2], starts[3] * st.fineScale - starts[0] * anchor[0] - starts[1] * anchor[1] - starts[2] * anchor[2]], s); else st.f.fill(0, s, s + 4)
  // Rain hangs in the air between the streets and the towers: by night it is what sets the skyline back.
  st.f.set([st.air.haze + RAIN_NIGHT_HAZE * st.rain * nightWeight(st.day), st.air.clouds, st.screen.up, st.screen.moon], s + 4)
  // While the froxels fog the picture (froxel-fog.ts, over the march and the far model's depth both) the bank is
  // told as nothing: the far model reads its thickness (far.ts `shadeFar`), and the skyline past the handover was
  // fogged twice, paler than the cells in front of it (#407). The rest of the row (top, front, corner) stays.
  st.f.set([st.froxelsOwnFog ? 0 : st.fog * FOG_THICK, FOG_TOP, st.front - anchor[0], anchor[0]], s + 8)
  st.f[s + 15] = anchor[2]
  for (let i = 0; i < 8; i++) {
    const b = st.beacons[i], at = s + 16 + i * 16
    if (!b) { st.f.fill(0, at, at + 16); continue }
    st.f.set([b.at[0] - anchor[0], b.at[1] - anchor[1], b.at[2] - anchor[2], b.night[2], b.night[0], b.night[1], b.night[3], b.night[8], b.night[4], b.night[5], b.night[6], b.night[7], b.night[9], b.night[10], b.night[11], b.reach], at)
  }
  st.f.set([...st.moon.sun, st.moon.disc], s + 16 + 8 * 16)
  if (st.screen.portal && st.screen.up > 0) st.f.set(st.screen.rect, s + 16 + 8 * 16 + 4)
  else st.f.fill(0, s + 16 + 8 * 16 + 4, s + 16 + 8 * 16 + 8)
  const neonBase = s + 16 + 8 * 16 + 8
  for (let i = 0; i < NEON_LIGHTS; i++) {
    const nl = st.neonLights[i], at = neonBase + i * 20
    if (!nl || nl.span <= 0 || nl.range <= 0) { st.f.fill(0, at, at + 20); continue }
    const invR2 = 1 / (nl.range * nl.range)
    const invH2 = 1 / Math.max(1, nl.dHalf * nl.dHalf)
    const ng = st.neonGain
    st.f.set([
      nl.from[0] - anchor[0], nl.from[1] - anchor[1], nl.from[2] - anchor[2], nl.span,
      nl.cyan[0] * ng, nl.cyan[1] * ng, nl.cyan[2] * ng, invR2,
      nl.red[0] * ng, nl.red[1] * ng, nl.red[2] * ng, invH2,
      nl.top[0] - anchor[0], nl.top[1] - anchor[1], nl.top[2] - anchor[2], nl.topPower * ng,
    ], at)
    st.u[at + 16] = nl.mask >>> 0
    st.u[at + 17] = Math.min(31, Math.max(0, nl.letters | 0)) >>> 0
    st.u[at + 18] = 0
    st.u[at + 19] = 0
  }
  st.f.set(st.skyGain, GLOBALS_SKY_GAIN_F32)
  packSpan(st.f, GLOBALS_SPAN_F32, st.span, anchor)
  packSpanLit(st.f, GLOBALS_SPAN_LIT_F32, st.span?.lights ?? null)
  st.device.queue.writeBuffer(st.globals, 0, st.block)
  return anchor as [number, number, number]
}

export function wrap2048(st: MarchState, x: number) { const m = ((x % 2048) + 2048) % 2048; return m >= 1024 ? m - 2048 : m }

/**
 * How far the box's own low corner lies behind the low corner of its whole part, in sectors each way, for the march's
 * reach (#1616): the march walks the whole box and meets an unmade sector by its word (world.ts `UNREADY`), where every
 * other reader keeps to `whole`. Bit 31 says it is given; 0 (no box placed yet) has the march keep to `whole` too.
 * Bit 30 says some sector is unmade: the box's roofs are then only of what is made, and the march does not jump down
 * to them (an unmade tower may stand above them).
 */
export function reachWord(low: readonly number[], origin: readonly number[] | null, unmade = false): number {
  if (!origin) return 0
  const off = [low[0] - origin[0], low[1] - origin[1], low[2] - origin[2]]
  if (off.some((d) => !(d >= 0 && d < 256))) return 0
  return (0x80000000 | (unmade ? 0x40000000 : 0) | off[0] | (off[1] << 8) | (off[2] << 16)) >>> 0
}
