// Wheels and tyres (#584): one wheel spec per car, in real-world sizes, that every wheel number derives from.
//
// A car's spec (sf/hero-vehicles.mjs `wheels`) names, per axle, a tyre size as printed on its sidewall (`245/40R19`:
// section width mm / aspect % R rim diameter inches), a tyre kind and a rim design from the catalogs below, the rim's
// finish and offset; and, for the car, the caliper and centre-cap colours. From it come:
//   - the tyre's outer radius and section width (`tyreDims`): the drawn wheel's radius and width (`heroWheels`), the
//     cylinders the voxel looks' tyres fill (page/wheels.ts `fillTyres`), and the motor's foot reach (`footReach`);
//   - the drawn wheel's look (`wheelLook`): how much of the wheel the rim is (`size`, through the rim flange the eye
//     reads as the rim's edge), the spokes from the rim design, the tread, shoulder and lettering from the tyre kind;
//   - what fits instead (`proposeTyres`, the fitment command sf/wheel-fit.mjs) and what a garage may swap
//     (`swapWheel`, refused with a reason).
// Data and arithmetic only: no imports, so the bake (Node) and the page share this one owner.

/** A tyre size as printed: section width (mm), aspect ratio (sidewall height, % of the width), rim diameter (inches). */
export interface TyreSize { width: number; aspect: number; rim: number }

/** One axle's wheel: its tyre, the tyre's kind, the rim design and finish, and the rim's offset (ET, mm; + inward). */
export interface AxleSpec { tyre: string; kind: keyof typeof TYRE_KINDS | string; rim: keyof typeof RIM_DESIGNS | string; finish: keyof typeof RIM_FINISHES | string; offset: number }

/** How far a wheel may move out of (`poke`) or into (`tuck`) its arch past stock, mm. */
export interface ArchRoom { pokeMm: number; tuckMm: number }

/**
 * A car's wheels. `rear` left out: the same as `front`. `oem` is what the real car the references show wears (and
 * where that was read), kept beside the fitted sizes when the model's arches cannot take them.
 */
export interface WheelSpec {
  /** Optional decoupled reusable WHL1 wheel asset ID (`page/wheel-pack.ts`, #1094) bound to this car. */
  wheelId?: string
  front: AxleSpec
  rear?: AxleSpec
  caliper: [number, number, number]
  cap: [number, number, number]
  arch?: ArchRoom
  oem?: { car: string; front: string; rear?: string; source: string }
}

/** How a tyre's crown is cut: four ribs (road tyres), blocks (all-terrain), or plain (a slick). */
export type TreadPattern = 'rib' | 'block' | 'slick'
export interface TyreKind { name: string; tread: TreadPattern; /** 0 a square shoulder to 1 a round one. */ shoulder: number; /** Raised sidewall lettering and moulded rings. */ lettering: boolean }

/** The tyre kinds: tread pattern, shoulder roundness, sidewall lettering. */
export const TYRE_KINDS = Object.freeze({
  performance: Object.freeze({ name: 'Performance', tread: 'rib', shoulder: 0.3, lettering: true }),
  'all-season': Object.freeze({ name: 'All-season', tread: 'rib', shoulder: 0.6, lettering: true }),
  'all-terrain': Object.freeze({ name: 'All-terrain', tread: 'block', shoulder: 0.85, lettering: true }),
  slick: Object.freeze({ name: 'Slick', tread: 'slick', shoulder: 0.2, lettering: false }),
} satisfies Record<string, TyreKind>)

/**
 * How a rim's spokes are shaped: `straight` spokes; `swept` blades curving round their outer half; `split` (a Y: each
 * spoke parts in two towards the lip); `mesh` (many thin split spokes, their arms nearly meeting); `dish` (wide
 * spokes set deep behind a tall lip); `steelie` (a pressed steel wheel under a flat hubcap).
 */
export type SpokeShape = 'straight' | 'swept' | 'split' | 'mesh' | 'dish' | 'steelie'
export interface RimDesign { name: string; spokes: number; shape: SpokeShape; /** Radians a swept spoke turns. */ swept?: number; /** Half-width of a spoke at the lip, share of the rim radius. */ wide?: number; /** How deep the spokes sit behind the lip: 0 flat, 1 a deep dish. */ lip: number; /** The centre: a roundel cap, none, or a full hubcap. */ cap: 'roundel' | 'none' | 'hubcap' }

/** The rim designs. Each car's comes from its reference photos; the rest are for swapping. */
export const RIM_DESIGNS = Object.freeze({
  'split-5': Object.freeze({ name: 'Split five', spokes: 5, shape: 'split', lip: 0.3, cap: 'roundel' }),
  'star-5': Object.freeze({ name: 'Five star', spokes: 5, shape: 'straight', lip: 0.3, cap: 'roundel' }),
  'aero-6': Object.freeze({ name: 'Aero six', spokes: 6, shape: 'straight', lip: 0.2, cap: 'roundel' }),
  'turbine-10': Object.freeze({ name: 'Turbine', spokes: 10, shape: 'swept', swept: 0.4, wide: 0.085, lip: 0.3, cap: 'roundel' }),
  'mesh-10': Object.freeze({ name: 'Ten mesh', spokes: 10, shape: 'mesh', lip: 0.4, cap: 'roundel' }),
  'dish-5': Object.freeze({ name: 'Deep dish', spokes: 5, shape: 'dish', wide: 0.075, lip: 1, cap: 'roundel' }),
  steelie: Object.freeze({ name: 'Steel and hubcap', spokes: 0, shape: 'steelie', lip: 0.2, cap: 'hubcap' }),
} satisfies Record<string, RimDesign>)

/** Rim finishes: colour (sRGB 0-1) and `[metallic, roughness]` (left out: polished alloy, page/wheels.ts). */
export const RIM_FINISHES = Object.freeze({
  'machined-silver': Object.freeze({ name: 'Machined silver', colour: [0.60, 0.62, 0.66] as [number, number, number] }),
  'bright-silver': Object.freeze({ name: 'Bright silver', colour: [0.76, 0.77, 0.80] as [number, number, number] }),
  graphite: Object.freeze({ name: 'Graphite', colour: [0.32, 0.33, 0.345] as [number, number, number] }),
  'satin-black': Object.freeze({ name: 'Satin black', colour: [0.035, 0.036, 0.040] as [number, number, number], finish: [0, 0.45] as [number, number] }),
  black: Object.freeze({ name: 'Black', colour: [0.035, 0.036, 0.040] as [number, number, number], finish: [0, 0.4] as [number, number] }),
  'gloss-black': Object.freeze({ name: 'Gloss black', colour: [0.035, 0.036, 0.040] as [number, number, number], finish: [0, 0.30] as [number, number] }),
} satisfies Record<string, { name: string; colour: [number, number, number]; finish?: [number, number] }>)

// ── Sizes ──

/** The unit wheel page/wheels.ts builds: its tread crown's radius (the instance radius scales it), and how far the rim's lip stands over its bead seat (`size`). */
export const TYRE_CROWN = 0.985
export const LIP_OVER_SEAT = 0.016
/**
 * How far the rim's visible edge stands above its bead seat, mm: the flange (J, 17.5 mm) and the bead it holds. Set
 * so the two measured references read as their real tyres (sf/gates/tyres.mjs: the Interceptor's .24 is 285/30R20 at
 * .244, the Richter's .333 is 245/45R20 at .334).
 */
export const FLANGE_MM = 19
/** Cells a millimetre (a cell is 10 cm). */
export const CELLS_PER_MM = 0.01
/** How far the motor's feet are pressed in standing still, a share of their reach (core/src/bodies/living.rs `SAG`; engine/test/wheel-spec.mjs holds them equal). */
export const SUSPENSION_SAG = 0.4
/** Outer diameter a swap may move from stock (the plus-sizing rule of thumb: speedometer and ABS stay true). */
export const SWAP_DIAMETER_TOLERANCE = 0.03
/** A car with no `arch`: how far its wheels may poke out or tuck in past stock, mm. */
export const DEFAULT_ARCH: ArchRoom = Object.freeze({ pokeMm: 10, tuckMm: 15 })

/** `'245/40R19'` (also `P245/40ZR19`, `245/40 R 19`) as a `TyreSize`; throws on anything else. */
export function parseTyreSize(s: string): TyreSize {
  const m = /^\s*P?(\d{3})\s*\/\s*(\d{2})\s*Z?R\s*(\d{2}(?:\.\d)?)\s*$/i.exec(s)
  if (!m) throw new Error(`not a tyre size: "${s}" (want width/aspect R rim, like 245/40R19)`)
  return { width: +m[1], aspect: +m[2], rim: +m[3] }
}

export const formatTyreSize = (t: TyreSize) => `${t.width}/${t.aspect}R${t.rim}`

/**
 * A tyre's dimensions, mm: sidewall height, the rim's bead-seat radius and its visible edge's (the flange), the
 * outer radius, the section width, and `sidewallRatio`, the sidewall's height over the rim's visible radius, as one
 * reads it off a side photograph (sf/gates/tyres.mjs measures the drawn wheel the same way).
 */
export function tyreDims(size: TyreSize | string) {
  const t = typeof size === 'string' ? parseTyreSize(size) : size
  const sidewall = (t.width * t.aspect) / 100
  const rimRadius = (t.rim * 25.4) / 2
  const flangeRadius = rimRadius + Math.min(FLANGE_MM, sidewall * 0.5)
  const outerRadius = rimRadius + sidewall
  return { sidewall, rimRadius, flangeRadius, outerRadius, width: t.width, sidewallRatio: (outerRadius - flangeRadius) / flangeRadius }
}

/** The bead seat's radius on the unit wheel (`WheelLook.size`): the rim's lip (`size` + `LIP_OVER_SEAT`) at the flange. */
export function rimShare(size: TyreSize | string): number {
  const d = tyreDims(size)
  return +((TYRE_CROWN * d.flangeRadius) / d.outerRadius - LIP_OVER_SEAT).toFixed(4)
}

/** Axle `axle`'s spec (`rear` falls back to `front`). */
export const axleOf = (spec: WheelSpec, axle: 'front' | 'rear'): AxleSpec => (axle === 'rear' ? spec.rear ?? spec.front : spec.front)

/** An axle's tyre in cells: its outer radius and section width (what `heroWheels` draws, fills and rides on). */
export function axleCells(spec: WheelSpec, axle: 'front' | 'rear') {
  const d = tyreDims(axleOf(spec, axle).tyre)
  return { radius: +(d.outerRadius * CELLS_PER_MM).toFixed(3), width: +(d.width * CELLS_PER_MM).toFixed(3) }
}

/**
 * Where a foot's ray starts (its height in the car's cells) on axle `axle` so that standing still its hub, at
 * `hubY`, rests a tyre's radius over the road: a foot settles `reach * (1 - SAG)` under its start. The reach (the
 * spring's rate and travel, core/src/bodies/living.rs) is the motor's own and does not change with the tyre.
 */
export const footStart = (spec: WheelSpec, axle: 'front' | 'rear', hubY: number, reach: number) =>
  +(hubY + reach * (1 - SUSPENSION_SAG) - axleCells(spec, axle).radius).toFixed(3)

// ── The drawn look ──

/** The fields of page/living.ts `WheelLook` this derives (kept structural here, so this file imports nothing). */
export interface DerivedLook {
  wheelId?: string
  spokes: number; paired: boolean; swept?: number; wide?: number; shape: SpokeShape; dish: number; hubcap: boolean
  rim: [number, number, number]; rimFinish?: [number, number]; caliper: [number, number, number]; cap: [number, number, number]
  size: number; tread: TreadPattern; shoulder: number; lettering: boolean
}

function lookOfAxle(spec: WheelSpec, a: AxleSpec): DerivedLook {
  const rim = catalogEntry(RIM_DESIGNS, a.rim, 'rim design') as RimDesign
  const kind = catalogEntry(TYRE_KINDS, a.kind, 'tyre kind') as TyreKind
  const fin = catalogEntry(RIM_FINISHES, a.finish, 'rim finish') as { colour: [number, number, number]; finish?: [number, number] }
  return {
    ...(spec.wheelId ? { wheelId: spec.wheelId } : {}),
    spokes: rim.spokes, paired: rim.shape === 'split' || rim.shape === 'mesh', shape: rim.shape, dish: rim.lip, hubcap: rim.cap === 'hubcap',
    ...(rim.swept ? { swept: rim.swept } : {}), ...(rim.wide ? { wide: rim.wide } : {}),
    rim: [...fin.colour], ...(fin.finish ? { rimFinish: [...fin.finish] as [number, number] } : {}),
    caliper: [...spec.caliper], cap: [...spec.cap],
    size: rimShare(a.tyre), tread: kind.tread, shoulder: kind.shoulder, lettering: kind.lettering,
  }
}

/** The drawn wheels of a spec: the front axle's look, with the rear's as `rear` when it differs (page/wheels.ts draws each foot's own). */
export function wheelLook(spec: WheelSpec): DerivedLook & { rear?: DerivedLook } {
  const front = lookOfAxle(spec, spec.front)
  if (!spec.rear) return front
  const rear = lookOfAxle(spec, spec.rear)
  return JSON.stringify(rear) === JSON.stringify(front) ? front : { ...front, rear }
}

function catalogEntry(catalog: object, id: string, what: string): unknown {
  const e = (catalog as Record<string, unknown>)[id]
  if (!e) throw new Error(`no ${what} "${id}" (have ${Object.keys(catalog).join(', ')})`)
  return e
}

/** The spec's faults (unknown catalog ids, unparsable sizes), as sentences; empty when it is whole. */
export function specFaults(spec: WheelSpec): string[] {
  const faults: string[] = []
  for (const axle of ['front', 'rear'] as const) {
    if (axle === 'rear' && !spec.rear) continue
    const a = axleOf(spec, axle)
    try { parseTyreSize(a.tyre) } catch (e) { faults.push(`${axle}: ${(e as Error).message}`) }
    for (const [cat, id, what] of [[TYRE_KINDS, a.kind, 'tyre kind'], [RIM_DESIGNS, a.rim, 'rim design'], [RIM_FINISHES, a.finish, 'rim finish']] as const) {
      if (!(id in cat)) faults.push(`${axle}: no ${what} "${id}"`)
    }
    if (!Number.isFinite(a.offset)) faults.push(`${axle}: offset is not a number`)
  }
  return faults
}

// ── Fitment ──

/** Standard passenger and light-truck sizes: widths 145-355 mm by 10, aspects 25-85 % by 5, rims 13-24 in. */
export function* standardSizes(): Generator<TyreSize> {
  for (let width = 145; width <= 355; width += 10) for (let aspect = 25; aspect <= 85; aspect += 5) for (let rim = 13; rim <= 24; rim++) {
    // Sizes no maker builds: very low profiles on small rims, very tall ones on large rims.
    if (aspect < 35 && rim < 17) continue
    if (aspect > 70 && rim > 20) continue
    yield { width, aspect, rim }
  }
}

/** What a split measured of one axle, mm, and the reference's sidewall ratio when one was read. */
export interface Measured { radiusMm: number; widthMm: number; archRadiusMm?: number; sidewall?: number; rim?: number }

/**
 * The standard sizes nearest a measured wheel, best first: outer radius within 4%, the section width and the
 * reference's sidewall ratio as near as they go, a tyre whose top clears the arch by at least 8 mm (when the arch was
 * measured), on the measured rim diameter when given.
 */
export function proposeTyres(m: Measured, count = 3) {
  const out: { size: string; outerRadiusMm: number; sidewallRatio: number; score: number; radiusErr: number; widthErr: number }[] = []
  for (const t of standardSizes()) {
    if (m.rim && t.rim !== m.rim) continue
    const d = tyreDims(t)
    const radiusErr = (d.outerRadius - m.radiusMm) / m.radiusMm
    if (Math.abs(radiusErr) > 0.04) continue
    if (m.archRadiusMm && d.outerRadius > m.archRadiusMm - 8) continue
    const widthErr = (t.width - m.widthMm) / m.widthMm
    const sideErr = m.sidewall ? (d.sidewallRatio - m.sidewall) / m.sidewall : 0
    const score = 4 * radiusErr ** 2 + widthErr ** 2 + 2 * sideErr ** 2
    out.push({ size: formatTyreSize(t), outerRadiusMm: +d.outerRadius.toFixed(1), sidewallRatio: +d.sidewallRatio.toFixed(3), score: +score.toFixed(5), radiusErr: +radiusErr.toFixed(4), widthErr: +widthErr.toFixed(3) })
  }
  return out.sort((a, b) => a.score - b.score).slice(0, count)
}

/** A tyre may be this far (mm) from the real car's section width when the sidewall has to make up the diameter. */
export const FIT_WIDTH_SLACK_MM = 20

/**
 * The size that keeps the real car's rim diameter (`real`, a size as printed) and takes the difference up in the
 * sidewall: widths within `FIT_WIDTH_SLACK_MM` of the real one, aspects in steps of 5, the outer radius nearest the
 * measured wheel (within 4%) that clears the arch by 8 mm. Only when no size on that rim fits does it drop one inch
 * (`droppedRim`, with the reason): a different rim diameter is what a person sees, a different sidewall is what a real
 * car does. `rim` overrides the real car's rim diameter (a mate axle's, to keep both axles the same). Null: no fit.
 */
export function fitKeepingRim(m: Measured, real: TyreSize | string, rim?: number) {
  const r = typeof real === 'string' ? parseTyreSize(real) : real
  const search = (rimIn: number) => {
    let best: { t: TyreSize; err: number; widthErr: number } | null = null
    for (const t of standardSizes()) {
      if (t.rim !== rimIn || Math.abs(t.width - r.width) > FIT_WIDTH_SLACK_MM) continue
      const d = tyreDims(t)
      const err = (d.outerRadius - m.radiusMm) / m.radiusMm
      if (Math.abs(err) > 0.04) continue
      if (m.archRadiusMm && d.outerRadius > m.archRadiusMm - 8) continue
      const widthErr = Math.abs(t.width - r.width)
      if (!best || Math.abs(err) < Math.abs(best.err) - 1e-9 || (Math.abs(Math.abs(err) - Math.abs(best.err)) <= 1e-9 && widthErr < best.widthErr)) best = { t, err, widthErr }
    }
    return best
  }
  const want = rim ?? r.rim
  const kept = search(want)
  if (kept) return { size: formatTyreSize(kept.t), rim: want, droppedRim: false, radiusErr: +kept.err.toFixed(4), why: `the sidewall takes up the difference on the real ${want} in rim` }
  const lower = search(want - 1)
  if (lower) return { size: formatTyreSize(lower.t), rim: want - 1, droppedRim: true, radiusErr: +lower.err.toFixed(4), why: `no size on the real ${want} in rim is within 4% of the split's wheel and clears its arch, so one inch down` }
  return null
}

// ── Swaps ──

export type SwapResult = { ok: true; spec: WheelSpec } | { ok: false; reason: string }
export interface SwapChange { tyre?: string; kind?: string; rim?: string; finish?: string; offset?: number }

/**
 * `current` (a car instance's wheels) with `change` on axle `axle` (`both`: each axle), checked against `stock` (the
 * car's spec from its registry entry): the outer diameter within `SWAP_DIAMETER_TOLERANCE` of stock's on that axle,
 * and the wheel's outer face no more than `arch.pokeMm` further out, its inner face no more than `arch.tuckMm` further
 * in. A refused swap says why and changes nothing.
 */
export function swapWheel(current: WheelSpec, stock: WheelSpec, axle: 'front' | 'rear' | 'both', change: SwapChange): SwapResult {
  const arch = stock.arch ?? DEFAULT_ARCH
  const next: WheelSpec = { ...current, front: { ...current.front }, ...(current.rear ? { rear: { ...current.rear } } : {}) }
  const axles = axle === 'both' ? (['front', 'rear'] as const) : ([axle] as const)
  for (const which of axles) {
    if (which === 'rear' && !next.rear) next.rear = { ...next.front }
    const a = which === 'rear' ? next.rear! : next.front
    Object.assign(a, Object.fromEntries(Object.entries(change).filter(([, v]) => v !== undefined)))
    if (change.kind !== undefined && !(change.kind in TYRE_KINDS)) return { ok: false, reason: `there is no tyre kind "${change.kind}"` }
    if (change.rim !== undefined && !(change.rim in RIM_DESIGNS)) return { ok: false, reason: `there is no rim design "${change.rim}"` }
    if (change.finish !== undefined && !(change.finish in RIM_FINISHES)) return { ok: false, reason: `there is no rim finish "${change.finish}"` }
    let t: TyreSize
    try { t = parseTyreSize(a.tyre) } catch (e) { return { ok: false, reason: (e as Error).message } }
    if (![...standardSizes()].some((s) => s.width === t.width && s.aspect === t.aspect && s.rim === t.rim)) return { ok: false, reason: `${a.tyre} is not a size anyone makes` }
    const s = axleOf(stock, which), sd = tyreDims(s.tyre), nd = tyreDims(t)
    const dia = nd.outerRadius / sd.outerRadius - 1
    if (Math.abs(dia) > SWAP_DIAMETER_TOLERANCE) {
      return { ok: false, reason: `${a.tyre} is ${(Math.abs(dia) * 100).toFixed(1)}% ${dia > 0 ? 'taller' : 'shorter'} than the stock ${s.tyre} on the ${which} (at most ${SWAP_DIAMETER_TOLERANCE * 100}%)` }
    }
    // A wheel's outer face sits half its width out from the hub mount, less its offset; its inner face half in, plus.
    const poke = (nd.width / 2 - a.offset) - (sd.width / 2 - s.offset)
    const tuck = (nd.width / 2 + a.offset) - (sd.width / 2 + s.offset)
    if (poke > arch.pokeMm) return { ok: false, reason: `the ${which} wheels would stand ${poke.toFixed(0)} mm out of their arches (at most ${arch.pokeMm})` }
    if (tuck > arch.tuckMm) return { ok: false, reason: `the ${which} wheels would reach ${tuck.toFixed(0)} mm further in, into the suspension (at most ${arch.tuckMm})` }
  }
  return { ok: true, spec: next }
}

/**
 * A drawn wheel profile's feet (page/wheels.ts `FootProfile`) sized to `spec`: front pair first, then rear, as the
 * motor lists them. Each wheel's outer face stays where the split had it, flush with its arch: a narrower tyre than
 * the split's gives up width on its inner side, not by sinking into the arch.
 */
export function sizeProfile<F extends { radius: number; width: number; centerLat: number }>(feet: readonly F[], spec: WheelSpec | null | undefined): F[] {
  if (!spec) return [...feet]
  return feet.map((f, i) => {
    const sized = axleCells(spec, i < feet.length / 2 ? 'front' : 'rear')
    const mate = feet[i ^ 1], out = mate && mate.centerLat > f.centerLat ? -1 : 1
    return { ...f, ...sized, centerLat: +(f.centerLat + out * (f.width - sized.width) / 2).toFixed(3) }
  })
}
