// Warm local light thrown onto the pavement by lit ground-floor storefront glass (#2648).
// Mirrors sign-light.ts: storefront-signs.ts draws the shopfront glazing after the march, so nothing in the world's
// local-light pipeline knew of them and wet pavements outside lit shops stayed cold blue. Here each lit glass panel
// stages a wide outward-and-downward warm spotlight into the shared LocalLightSink (lights.ts), ranked by distance,
// view alignment, and panel width/luminance, capped at 16 emitters, strictly below neon signs in priority, and
// emitting zero lights in daylight (zero CPU/GPU cost by day).
//
// Works for both existing StreetPanels (shop-joinery.ts, material -1) and any future whole-building (#2580) that
// publishes LitShopPane records through the same `show(owner, ...)` / `drop(owner)` interface.
//
//   ?shoplight=0      no light from storefront glass; a number up to 4 scales it
//
// Strictly erasable TypeScript so engine/test/shop-light.mjs runs it directly in Node.
import type { LocalLightSink } from './lights.ts'
import { isBurst, samePanel } from './joinery-damage.ts'

/** A single lit storefront or building glass pane (#2648, #2580). Coordinates and width are in world cells (10 cm). */
export interface LitShopPane {
  /** Center position of the lit glass pane in world cells (10 cm). */
  readonly at: readonly [number, number, number]
  /** Outward horizontal normal pointing toward the pavement/street (need not be unit length). */
  readonly normal: readonly [number, number, number]
  /** Full glass width in world cells (10 cm). */
  readonly width: number
  /** Optional linear HDR warm interior colour (defaults to warm tungsten shopfront glow). */
  readonly rgb?: readonly [number, number, number]
  /** Optional luminance multiplier (default 1; values <= 0 emit nothing). */
  readonly luminance?: number
  /** Whether this glass pane is lit at dusk/night (default true; false emits nothing). */
  readonly lit?: boolean
}

/** Packed street joinery panels as produced by shop-joinery.ts (`StreetPanels`). */
export interface ShopPanels {
  readonly originX: number
  readonly originZ: number
  readonly data: Float32Array
}

/** Packed emitter layout: world position (3, f64 cells), aim direction (3, unit), and scaled linear RGB (3). */
const STRIDE = 9
/** shop-joinery.ts panel stride and ground-floor shopfront glazing material code. */
const PANEL = 20, SHOP_GLASS = -1
/** Maximum storefront emitters per frame on High (16), Medium (8), and Low (0). */
export const SHOP_MAX_EMITTERS = 16
const MOST = { low: 0, medium: 8, high: SHOP_MAX_EMITTERS } as const
/** Half-falloff distance and maximum reach of a storefront's pavement pool (cells; 10 cells = 1 m). */
export const SHOP_HALF = 40, SHOP_RANGE = 220
/** Storefronts further from the eye than this (cells) throw no local light. */
const SHOP_REACH = 750
/** Emitter stand-off in front of the glass plane (clear of wall voxels and casing) and glazing height lift (cells). */
const STAND_OFF = 5.5, GLASS_LIFT = 3.0
/** Aim components: outward over the pavement and gently down (~39 deg), never into the wall behind. */
const AIM_OUT = 0.78, AIM_DOWN = -0.625
/** Wide soft area-spot cone: cuts off behind the glass plane, full strength over the sidewalk and wet kerb. */
const COS_OUTER = -0.05, COS_INNER = 0.50
/** Reference storefront width (4.4 m = 44 cells) and base linear HDR emitter power. */
const REF_WIDTH = 44, SHOP_POWER = 1.56
/** How far above the first shop cut a shop's worth must be to shine in full. In units of the power, so a change of power dims every shop alike. */
const FADE_IN = 0.1875 * SHOP_POWER
/**
 * Priority strictly below neon signs (sign-light.ts PRIORITY = 42, halo = 34), street lamps (65),
 * traffic signals (70), and vehicles (120..1000) so shop lights shed first under tight light-budget caps.
 */
export const SHOP_PRIORITY = 18

/**
 * Warm linear HDR interior tints per shop trade (`shop-joinery.ts` `ROOM_OF`, matching `shop-shading.ts` `shopRoom`):
 * 0 bar/general, 1 salon (vanity bulbs), 2 grocery/market, 3 bakery/coffee, 4 boutique/florist, 5 bookshop.
 */
export const SHOP_LIGHTS: readonly (readonly [number, number, number])[] = [
  [1.0, 0.58, 0.22],
  [1.0, 0.78, 0.48],
  [1.0, 0.72, 0.36],
  [1.0, 0.63, 0.24],
  [1.0, 0.69, 0.34],
  [1.0, 0.54, 0.19],
]

/** Default warm tungsten storefront tint when a LitShopPane omits an explicit `rgb`. */
const DEFAULT_SHOP_RGB: readonly [number, number, number] = [1.0, 0.64, 0.26]

/**
 * Deterministic warm linear RGB for a joinery shopfront panel by its trade (`room` 0..5) and `seed`,
 * matching `shop-shading.ts` `shopRoom` (where `floor(seed) % 4 === 2` uses a cooler sage wall under warm pendants).
 */
export function shopPaneLight(room: number, seed: number): readonly [number, number, number] {
  const idx = Number.isFinite(room) ? ((Math.trunc(room) % SHOP_LIGHTS.length) + SHOP_LIGHTS.length) % SHOP_LIGHTS.length : 0
  const base = SHOP_LIGHTS[idx]
  const bay = Number.isFinite(seed) ? ((Math.floor(seed) % 4) + 4) % 4 : 0
  if (bay === 2) return [base[0] * 0.94, base[1] * 1.04, base[2] * 1.12]
  return base
}

export interface ShopLight {
  /** Scales every shopfront's light: 0 is none, 1 as made. */
  gain: number
  /** How many lit shopfront panels are registered now, and how many emitted in the last frame. */
  readonly count: number
  readonly lit: number
  /**
   * Registers the lit storefront panels owned by `owner`. Accepts packed `StreetPanels` (`shop-joinery.ts`),
   * explicit `LitShopPane`s (e.g. whole-buildings #2580), or both. Replaces any previous set from `owner`.
   */
  show(owner: object, panels?: ShopPanels | readonly LitShopPane[] | null, panes?: readonly LitShopPane[]): void
  /** Drops all panels registered by `owner`. */
  drop(owner: object): void
  /** Hands up to 16 top-ranked lit shopfront spots to the frame's local light sink (zero allocation, 0 by day). */
  lights(sink: LocalLightSink): void
}

const isShopPanels = (v: ShopPanels | readonly LitShopPane[] | null | undefined): v is ShopPanels =>
  v !== null && v !== undefined && !Array.isArray(v) && 'data' in v

export function createShopLight(gain = 1): ShopLight {
  // Per-owner packed records allow street joinery and independent whole-buildings (#2580) to coexist cleanly.
  // `show`/`drop` are cold (run only on street sync or building load) and flatten into `at` so `lights()` is one
  // contiguous Float64Array scan with zero allocations and zero Map lookups.
  const byOwner = new Map<object, Float64Array>()
  let at = new Float64Array(64 * STRIDE)
  let worth = new Float64Array(64)
  const topVal = new Float64Array(SHOP_MAX_EMITTERS + 1)
  let count = 0
  let lit = 0

  const rebuildFlat = () => {
    let totalFloats = 0
    for (const buf of byOwner.values()) totalFloats += buf.length
    const n = totalFloats / STRIDE
    if (n > worth.length) {
      let cap = worth.length
      while (cap < n) cap *= 2
      at = new Float64Array(cap * STRIDE)
      worth = new Float64Array(cap)
    }
    let off = 0
    for (const buf of byOwner.values()) {
      at.set(buf, off)
      off += buf.length
    }
    count = n
  }

  const pushRecord = (
    out: number[],
    px: number, py: number, pz: number,
    nx: number, nz: number,
    width: number,
    r: number, g: number, b: number,
    luminance: number,
  ) => {
    if (!Number.isFinite(px) || !Number.isFinite(py) || !Number.isFinite(pz)) return
    if (!Number.isFinite(width) || width <= 0) return
    if (!Number.isFinite(luminance) || luminance <= 0) return
    const nLen = Math.hypot(nx, nz)
    if (!Number.isFinite(nLen) || nLen < 1e-4) return
    const cr = Number.isFinite(r) ? Math.max(0, r) : 0
    const cg = Number.isFinite(g) ? Math.max(0, g) : 0
    const cb = Number.isFinite(b) ? Math.max(0, b) : 0
    if (Math.max(cr, cg, cb) <= 1e-6) return
    const hnx = nx / nLen
    const hnz = nz / nLen
    const scale = Math.min(1.4, Math.max(0.6, Math.sqrt(width / REF_WIDTH))) * SHOP_POWER * luminance
    const aimLen = Math.hypot(AIM_OUT, AIM_DOWN)
    out.push(
      px + hnx * STAND_OFF,
      py,
      pz + hnz * STAND_OFF,
      (hnx * AIM_OUT) / aimLen,
      AIM_DOWN / aimLen,
      (hnz * AIM_OUT) / aimLen,
      cr * scale,
      cg * scale,
      cb * scale,
    )
  }

  return {
    gain,
    get count() { return count },
    get lit() { return lit },
    show(owner, panels, panes) {
      const packed: number[] = []
      const street = isShopPanels(panels) ? panels : undefined
      const extraPanes = Array.isArray(panels) ? panels : panes
      if (street && street.data.length >= PANEL && Number.isFinite(street.originX) && Number.isFinite(street.originZ)) {
        const { originX, originZ, data } = street
        let last = -1
        for (let i = 0; i + PANEL <= data.length; i += PANEL) {
          // Of a front that was hit, the pieces of its room are one room (joinery-damage.ts), and dark where it burst.
          if (data[i + 3] !== SHOP_GLASS || isBurst(data, i)) continue
          if (last >= 0 && samePanel(data, last, i)) continue
          last = i
          const halfW = Math.hypot(data[i + 4], data[i + 6])
          const width = data[i + 16] > 0 ? data[i + 16] : halfW * 2
          const [r, g, b] = shopPaneLight(data[i + 19], data[i + 17])
          pushRecord(
            packed,
            originX + data[i],
            data[i + 1] + GLASS_LIFT,
            originZ + data[i + 2],
            data[i + 12],
            data[i + 14],
            width,
            r, g, b,
            1,
          )
        }
      }
      if (extraPanes) {
        for (let i = 0; i < extraPanes.length; i++) {
          const p = extraPanes[i]
          if (!p || p.lit === false) continue
          const rgb = p.rgb ?? DEFAULT_SHOP_RGB
          pushRecord(
            packed,
            p.at[0], p.at[1], p.at[2],
            p.normal[0], p.normal[2],
            p.width,
            rgb[0], rgb[1], rgb[2],
            p.luminance ?? 1,
          )
        }
      }
      if (packed.length === 0) byOwner.delete(owner)
      else byOwner.set(owner, Float64Array.from(packed))
      rebuildFlat()
    },
    drop(owner) {
      if (byOwner.delete(owner)) rebuildFlat()
    },
    lights(sink) {
      lit = 0
      const most = MOST[sink.quality]
      const dark = sink.dark
      const power = this.gain * Math.min(1, Math.max(0, dark) * 1.25)
      if (!count || !most || !Number.isFinite(power) || power <= 0.02) return
      const eyeX = sink.eyeX, eyeY = sink.eyeY, eyeZ = sink.eyeZ
      if (!Number.isFinite(eyeX) || !Number.isFinite(eyeY) || !Number.isFinite(eyeZ)) return

      const rawFx = sink.fwdX, rawFy = sink.fwdY, rawFz = sink.fwdZ
      const fwdLen = Number.isFinite(rawFx) && Number.isFinite(rawFy) && Number.isFinite(rawFz)
        ? Math.hypot(rawFx, rawFy, rawFz)
        : 0
      const hasFwd = fwdLen > 1e-4
      const fx = hasFwd ? rawFx / fwdLen : 0
      const fy = hasFwd ? rawFy / fwdLen : 0
      const fz = hasFwd ? rawFz / fwdLen : 0

      // Maintain top (most + 1) worth values descending in pre-allocated `topVal` with zero allocations.
      const k = most + 1
      for (let t = 0; t < k; t++) topVal[t] = 0

      for (let i = 0; i < count; i++) {
        const o = i * STRIDE
        const vx = at[o] - eyeX
        const vy = at[o + 1] - eyeY
        const vz = at[o + 2] - eyeZ
        const d = Math.hypot(vx, vy, vz)
        if (d >= SHOP_REACH) { worth[i] = 0; continue }
        const reach = d <= SHOP_REACH - 250 ? 1 : (SHOP_REACH - d) / 250
        let onScreen = 1
        if (hasFwd && d > 120) {
          const viewAlign = (vx * fx + vy * fy + vz * fz) / d
          // Keep full weight across the forward hemisphere and within 12 m of the eye so a shop never dims as you
          // walk past its window; smoothly deprioritize farther shops behind the camera.
          const behind = Math.min(1, Math.max(0, (-viewAlign - 0.1) / 0.8))
          const f = Math.min(1, (d - 120) / 300)
          onScreen = 1 - 0.45 * behind * f * f * (3 - 2 * f)
        }
        const lum = Math.max(at[o + 6], at[o + 7], at[o + 8])
        const w = (lum * onScreen / (1 + d / 250)) * reach
        worth[i] = w
        if (w > topVal[k - 1]) {
          let pos = k - 1
          while (pos > 0 && w > topVal[pos - 1]) {
            topVal[pos] = topVal[pos - 1]
            pos--
          }
          topVal[pos] = w
        }
      }

      const best = topVal[0]
      if (best <= 0) return
      const least = count > most ? topVal[most] : 0
      const allTied = count > most && least > 0 && best === least

      for (let i = 0; i < count; i++) {
        const w = worth[i]
        if (allTied) {
          if (w < least) continue
          if (lit >= most) break
        } else {
          if (w <= least) continue
          if (lit >= most) break
        }
        const t = allTied ? 1 : Math.min(1, (w - least) / (FADE_IN + 0.45 * least))
        const p = power * t * t * (3 - 2 * t)
        if (p <= 1e-4) continue
        const o = i * STRIDE
        lit++
        sink.addSpot(
          at[o], at[o + 1], at[o + 2],
          at[o + 3], at[o + 4], at[o + 5],
          at[o + 6] * p, at[o + 7] * p, at[o + 8] * p,
          SHOP_RANGE, SHOP_HALF,
          COS_OUTER, COS_INNER,
          0, 0, 0.9,
          SHOP_PRIORITY, undefined, true,
        )
      }
    },
  }
}

const asked = Number(new URLSearchParams(globalThis.location?.search ?? '').get('shoplight') ?? 1)
/** The page's one set of storefront window lights. */
export const shopLight: ShopLight = createShopLight(Number.isFinite(asked) ? Math.max(0, Math.min(4, asked)) : 1)
