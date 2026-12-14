// A sleeping street car wears the same hero mesh as an awake one (#584). Each model's GPU
// buffers, atlas and mask are shared by hash. The preloaded polygon fleet covers cars while
// skins load, outside the detail range and when phone slots go to nearer models (#1612, #1644).
// Disable with ?streetMesh=0. Lengths are in 10 cm cells.
import { DEVICE } from './bay.ts'
import type { HeroRenderer, HeroSkin } from './hero-mesh.ts'
import { vehicleHero, type HeroPosed, type VehicleHero, type WornHero } from './hero-vehicle.ts'
import type { Motor } from './living.ts'
import { carveWheelWells, rollsOnCarWheels, type WheelProfile } from './wheel-carve.ts'

type V3 = [number, number, number]
type Q = [number, number, number, number]

/** A sleeping car draws its mesh within this distance of the eye on unconstrained desktops (160 m), the fleet beyond. */
export const STREET_MESH_DIST = 1600
/** Sleeping street-mesh distance on constrained devices (iOS/iPadOS/mobile: 100 m, plus hysteresis to 115 m). */
export const STREET_MESH_CONSTRAINED_DIST = 1000
/** Hysteresis factor past `max` before releasing a sleeping car's mesh back to the fleet, preventing boundary flicker. */
export const STREET_MESH_HYSTERESIS = 1.15
export { STREET_WHEEL_ID } from './vehicle-surface.ts'
/** Maximum combined phone hero-mesh model types (sleeping street-mesh + awake player/living masks) before evicting idle types (#544). */
export const PHONE_MAX_STREET_MESH_TYPES = 2
/** How long a type counts as in use after a car asked for it: a prewarm never takes the place of one that does (#544). */
const WARM_HOLD_MS = 1000

/** Street setup enables this unless the player opts out. */
let on = false
export const streetMeshOn = () => on
export function setStreetMesh(value: boolean) { on = value }

/** What street.ts knows of a model: the record's hero fields and its looks. */
export interface StreetMeshModel {
  readonly id: string
  readonly size: readonly [number, number, number]
  readonly motor?: Motor
  readonly controls?: string
  readonly variants: readonly { name: string }[]
  readonly looks: readonly { size: [number, number, number]; per: number; low: [number, number, number] }[]
  readonly heroMesh?: unknown
  readonly heroSurfaceMask?: { readonly sha256?: unknown }
  readonly heroRestBox?: { readonly size: readonly [number, number, number]; readonly per: number; readonly low: readonly [number, number, number] }
}

interface TypeReady {
  readonly status: 'ready'
  readonly root: HeroSkin
  readonly lod1?: HeroSkin
  readonly subs: { sub: NonNullable<VehicleHero['subMeshes']>[number]; root: HeroSkin }[]
  readonly look: { size: V3; per: number; low: V3 }
  readonly kinds: Uint16Array
  readonly wheels?: WheelProfile
  readonly front: number
  readonly maskKey?: string
  lastUsed: number
  /** `performance.now()` of the last time a car asked for this type. */
  askedAt: number
  activeCars: number
}
type TypeState = { status: 'loading'; maskKey?: string } | { status: 'failed'; error: string } | TypeReady
interface PaintState { status: 'loading' | 'failed' | 'ready'; hero?: VehicleHero }

/** One sleeping car's skins and pose, as `prepareHero` draws it. */
export interface StreetMeshCar extends HeroPosed {
  readonly key: number
  hero: WornHero
}

/**
 * Pose of a car's primary fine look from the street's state: `at` the middle of its foot on the ground, `rot` its turn.
 * The same place living.ts wears it once awake (`placeOf(thing, low)` with the body put at `at` by street.ts `wake`).
 */
export function streetMeshPose(at: readonly number[], rot: Q, modelSize: readonly number[], look: { low: readonly number[]; per: number }): V3 {
  const [x, y, z, w] = rot
  const lx = look.low[0] - modelSize[0] / 2, ly = look.low[1], lz = look.low[2] - modelSize[2] / 2
  // v + 2w (q x v) + 2 q x (q x v)
  const tx = 2 * (y * lz - z * ly), ty = 2 * (z * lx - x * lz), tz = 2 * (x * ly - y * lx)
  return [
    at[0] + lx + w * tx + (y * tz - z * ty),
    at[1] + ly + w * ty + (z * tx - x * tz),
    at[2] + lz + w * tz + (x * ty - y * tx),
  ]
}

/**
 * Whether a sleeping car is drawn as its mesh this frame: the switch on, its model's skins ready, and the eye within
 * `max` (or `max * STREET_MESH_HYSTERESIS` while already drawn, to prevent boundary flicker). Pure, so the rule is
 * tested without a GPU (engine/test/street-mesh.mjs).
 */
export function streetMeshWanted(ready: boolean, distCells: number, max = STREET_MESH_DIST, wasDrawn = false): boolean {
  return on && ready && distCells < (wasDrawn ? max * STREET_MESH_HYSTERESIS : max)
}

/** The pose nearest the eye, for the hero env probe when no awake hero is in sight. */
export function nearestPosed<T extends { pos: readonly number[] }>(posed: readonly T[], eye: readonly number[]): T | undefined {
  let best: T | undefined, bestD = Infinity
  for (const p of posed) {
    const d = (p.pos[0] - eye[0]) ** 2 + (p.pos[1] - eye[1]) ** 2 + (p.pos[2] - eye[2]) ** 2
    if (d < bestD) { bestD = d; best = p }
  }
  return best
}

export function createStreetMesh(o: {
  renderer: () => Promise<HeroRenderer>
  /** The kept vehicles' folder (`cars/index.json`), for the record's own URL. */
  cars: URL
  /** A model's primary worn look index (street.ts `wakeParts(m, false)[0]`), and that look's cells in a paint. */
  primary: (m: StreetMeshModel) => number | undefined
  cells: (m: StreetMeshModel, paint: number, i: number) => Promise<{ cells: Uint16Array; wheelProfile?: WheelProfile } | Uint16Array>
  /** Optional 10 cm coarse body provider (#1141): avoids decoding 2.5 cm fine skins for sleeping mesh cars. */
  body?: (m: StreetMeshModel, paint: number) => Uint16Array | Int32Array
  /** Optional cap on cached model types before evicting idle types (defaults to `PHONE_MAX_STREET_MESH_TYPES` on phone, `Infinity` on desktop, #544). */
  maxTypes?: number
}) {
  const types = new Map<StreetMeshModel, TypeState>()
  const paints = new Map<string, PaintState>()
  const cars = new Map<number, StreetMeshCar>()
  const carModels = new Map<number, StreetMeshModel>()
  let generation = 0
  let useTick = 0
  let renderer: HeroRenderer | undefined
  const maxTypesCap = () => o.maxTypes ?? (DEVICE === 'phone' ? PHONE_MAX_STREET_MESH_TYPES : Infinity)
  const maskKeyOf = (m: StreetMeshModel): string | undefined => {
    const h = m.heroMesh as { sha256?: unknown; surfaceMask?: { sha256?: unknown } } | null | undefined
    const maskSha = m.heroSurfaceMask?.sha256 ?? h?.surfaceMask?.sha256
    return typeof h?.sha256 === 'string' && typeof maskSha === 'string'
      ? `${h.sha256}:${maskSha}`
      : undefined
  }
  /**
   * Effective street-mesh type cap after subtracting live/loading external `hero-surface-mask` textures owned by
   * awake living/player cars in `hero-mesh.ts` so combined phone masks never exceed `maxTypesCap()` (#544).
   */
  const effectiveTypeCap = (incomingMaskKey?: string): number => {
    const cap = maxTypesCap()
    if (!Number.isFinite(cap) || !renderer?.surfaceMaskKeys) return cap
    const ownMasks = new Set<string>()
    for (const st of types.values()) {
      if ((st.status === 'loading' || st.status === 'ready') && st.maskKey) ownMasks.add(st.maskKey)
    }
    let externalMasks = 0
    for (const k of renderer.surfaceMaskKeys()) {
      if (!ownMasks.has(k) && k !== incomingMaskKey) externalMasks++
    }
    return Math.max(0, cap - externalMasks)
  }

  const releaseType = (m: StreetMeshModel, state: TypeReady) => {
    types.delete(m)
    state.root.release()
    state.lod1?.release()
    for (const { root } of state.subs) root.release()
    const prefix = `${m.id}/`
    for (const k of [...paints.keys()]) if (k.startsWith(prefix)) paints.delete(k)
  }

  /** Evicts least-recently-used car model types past `limit` so phone VRAM plateaus (#544). Prefers idle (`activeCars === 0`) types; when an external awake car shrinks `limit` below `readyCount`, falls back to evicting the LRU sleeping type back to the fleet. */
  const evictIdleTypes = (protect?: StreetMeshModel, limit = effectiveTypeCap(), allowActiveEvict = false) => {
    if (!Number.isFinite(limit)) return
    let readyCount = 0
    for (const st of types.values()) if (st.status === 'ready') readyCount++
    while (readyCount > limit) {
      let victimM: StreetMeshModel | null = null
      let victimSt: TypeReady | null = null
      for (const [m, st] of types) {
        if (m === protect || st.status !== 'ready' || st.activeCars > 0) continue
        if (!victimSt || st.lastUsed < victimSt.lastUsed) { victimM = m; victimSt = st }
      }
      if (!victimM && allowActiveEvict) {
        for (const [m, st] of types) {
          if (m === protect || st.status !== 'ready') continue
          if (!victimSt || st.lastUsed < victimSt.lastUsed) { victimM = m; victimSt = st }
        }
        if (victimM) {
          for (const [key, cm] of [...carModels]) {
            if (cm !== victimM) continue
            const car = cars.get(key)
            cars.delete(key)
            carModels.delete(key)
            if (car) {
              car.hero.skin.release()
              car.hero.lod1?.release()
              for (const { skin } of car.hero.subs ?? []) skin.release()
            }
          }
          if (victimSt) victimSt.activeCars = 0
        }
      }
      if (!victimM || !victimSt) break
      releaseType(victimM, victimSt)
      readyCount--
    }
  }

  /**
   * Whether a prewarm may start a load: only while fewer types than the cap are loading, worn or lately asked for.
   * Without this, more types in range than the cap would evict and reload one another on every update (#544).
   */
  const roomToWarm = (incomingMaskKey?: string) => {
    const cap = effectiveTypeCap(incomingMaskKey)
    if (!Number.isFinite(cap)) return true
    const now = performance.now()
    let held = 0
    for (const st of types.values()) {
      if (st.status === 'loading' || (st.status === 'ready' && (st.activeCars > 0 || now - st.askedAt < WARM_HOLD_MS))) held++
    }
    return held < cap
  }

  const loadType = (m: StreetMeshModel, paint: number) => {
    types.set(m, { status: 'loading', maskKey: maskKeyOf(m) })
    void (async () => {
      try {
        const i = o.primary(m)
        const motor = m.motor
        if (!motor) throw new Error('no motor')
        let look: { size: V3; per: number; low: V3 }
        let r: HeroRenderer
        let kinds: Uint16Array
        let baseline: { size: V3; kinds: ArrayLike<number>; restSize?: V3; per?: number; origin?: V3 }
        let hero: VehicleHero | undefined
        let wheels: WheelProfile | undefined
        if (o.body) {
          // Coarse 10 cm body only — zero 2.5 cm fine voxel decode or wheel-well carving (#1141, #1213).
          r = await o.renderer()
          renderer = r
          const bodyCells = o.body(m, paint)
          kinds = bodyCells instanceof Uint16Array ? bodyCells : Uint16Array.from(bodyCells)
          hero = vehicleHero(m as Parameters<typeof vehicleHero>[0], new URL(`${m.id}.json`, o.cars).href, paint >= 0 ? { variant: m.variants[paint].name } : undefined, kinds)
          if (!hero) throw new Error('no hero mesh')
          const rb = hero.restBox ?? (i !== undefined ? m.looks[i] : undefined)
            ?? { size: [m.size[0] * 4, m.size[1] * 4, m.size[2] * 4] as V3, per: 4, low: [0, 0, 0] as V3 }
          look = { size: [rb.size[0], rb.size[1], rb.size[2]], per: rb.per, low: [rb.low[0], rb.low[1], rb.low[2]] }
          baseline = { size: [m.size[0], m.size[1], m.size[2]], kinds, restSize: [...look.size], per: look.per, origin: [...look.low] }
          wheels = hero.wheels && hero.wheels.feet.length === motor.feet.length ? hero.wheels : undefined
        } else {
          if (i === undefined) throw new Error('no worn look')
          const rawLook = m.looks[i]
          look = { size: [...rawLook.size], per: rawLook.per, low: [...rawLook.low] }
          const [rr, rawCells] = await Promise.all([o.renderer(), o.cells(m, paint, i)])
          r = rr
          renderer = r
          const cells = rawCells instanceof Uint16Array ? rawCells : rawCells.cells
          const preProfile = rawCells instanceof Uint16Array ? undefined : rawCells.wheelProfile
          hero = vehicleHero(m as Parameters<typeof vehicleHero>[0], new URL(`${m.id}.json`, o.cars).href, paint >= 0 ? { variant: m.variants[paint].name } : undefined, cells)
          if (!hero) throw new Error('no hero mesh')
          const carved = !preProfile && rollsOnCarWheels(motor, m.controls ?? 'drive') ? carveWheelWells(cells, look.size, look.per, look.low, motor, m.size) : null
          kinds = carved ? carved.kinds : cells
          baseline = { kinds, size: look.size }
          wheels = hero.wheels && hero.wheels.feet.length === motor.feet.length ? hero.wheels : (preProfile ?? carved?.profile)
        }
        // On phones, sleeping street cars omit sub-meshes (hidden engineBay / interior cockpit) and duplicate lod1
        // skins so each sleeping car type holds 1 hero-vertices + 1 hero-atlas instead of 3-6 (#544).
        const phoneTier = DEVICE === 'phone'
        const subConfigs = phoneTier ? [] : (hero.subMeshes ?? []).filter(sub => sub.slot !== 'rim')
        const lod1Desc = phoneTier ? undefined : hero.lod1
        const tag = `street-type:${m.id}`, gen = ++generation
        const settled = await Promise.allSettled([
          r.loadSkin(tag, gen, { descriptor: hero.descriptor, charts: hero.charts, baseline, ...(hero.surfaceMask ? { surfaceMask: hero.surfaceMask } : {}) }),
          ...subConfigs.map((sub, k) => r.loadSkin(`${tag}:sub:${k}`, gen, { descriptor: sub.descriptor, baseline })),
          ...(lod1Desc ? [r.loadSkin(`${tag}:lod1`, gen, { descriptor: lod1Desc, charts: hero.lod1Charts, baseline })] : []),
        ])
        const loaded = settled.flatMap(s => s.status === 'fulfilled' ? [s.value] : [])
        const failed = settled.find(s => s.status === 'rejected')
        if (failed) { for (const skin of loaded) skin.release(); throw failed.reason }
        const lod1 = lod1Desc ? loaded.pop() : undefined
        const [root, ...subRoots] = loaded
        const maskKey = hero.surfaceMask ? `${hero.descriptor.sha256}:${hero.surfaceMask.sha256}` : undefined
        types.set(m, { status: 'ready', root, ...(lod1 ? { lod1 } : {}), subs: subConfigs.map((sub, k) => ({ sub, root: subRoots[k] })),
          look: { size: [...look.size], per: look.per, low: [...look.low] }, kinds, ...(wheels ? { wheels } : {}), front: motor.front & 3,
          ...(maskKey ? { maskKey } : {}), lastUsed: ++useTick, askedAt: performance.now(), activeCars: 0 })
        paints.set(`${m.id}/${paint}`, { status: 'ready', hero })
        evictIdleTypes(m, effectiveTypeCap(), true)
      } catch (error) {
        types.set(m, { status: 'failed', error: String(error) })
        console.warn(`street mesh ${m.id}: ${String(error)}`)
      }
    })()
  }
  /** A paint's appearance (tint, finish, livery) as `vehicleHero` reads it from that paint's body/outside cells. */
  const paintOf = (m: StreetMeshModel, paint: number): VehicleHero | undefined => {
    const key = `${m.id}/${paint}`
    const known = paints.get(key)
    if (known) return known.hero
    if (o.body) {
      try {
        const hero = vehicleHero(m as Parameters<typeof vehicleHero>[0], new URL(`${m.id}.json`, o.cars).href, paint >= 0 ? { variant: m.variants[paint].name } : undefined, o.body(m, paint))
        paints.set(key, { status: hero ? 'ready' : 'failed', hero })
        return hero
      } catch {
        paints.set(key, { status: 'failed' })
        return undefined
      }
    }
    const i = o.primary(m)
    if (i === undefined) return undefined
    paints.set(key, { status: 'loading' })
    o.cells(m, paint, i).then(rawCells => {
      const cells = rawCells instanceof Uint16Array ? rawCells : rawCells.cells
      const hero = vehicleHero(m as Parameters<typeof vehicleHero>[0], new URL(`${m.id}.json`, o.cars).href, paint >= 0 ? { variant: m.variants[paint].name } : undefined, cells)
      paints.set(key, { status: hero ? 'ready' : 'failed', hero })
    }, () => paints.set(key, { status: 'failed' }))
    return undefined
  }
  const release = (key: number) => {
    const car = cars.get(key)
    if (!car) return
    cars.delete(key)
    const m = carModels.get(key)
    carModels.delete(key)
    car.hero.skin.release()
    car.hero.lod1?.release()
    for (const { skin } of car.hero.subs ?? []) skin.release()
    if (m) {
      const st = types.get(m)
      if (st?.status === 'ready') {
        st.activeCars = Math.max(0, st.activeCars - 1)
        if (st.activeCars === 0) evictIdleTypes()
      }
    }
  }
  const selected = new Set<StreetMeshModel>()
  return {
    /** Reserve the limited phone slots before posing any cars. Last frame's distant forks must
     * become idle before type() tries to admit a nearer model, even if they are still on screen. */
    prioritize(nearestFirst: readonly StreetMeshModel[]): ReadonlySet<StreetMeshModel> {
      selected.clear()
      const cap = effectiveTypeCap()
      let remaining = cap
      for (const m of nearestFirst) {
        if (selected.size >= maxTypesCap()) break
        if (types.get(m)?.status === 'failed') continue
        // A sleeping instance can reuse an awake car's mask even when no new mask fits.
        const shared = cap < maxTypesCap() && effectiveTypeCap(maskKeyOf(m)) > cap
        if (!shared && !remaining) continue
        if (!shared) remaining--
        selected.add(m)
      }
      for (const [key, m] of carModels) if (!selected.has(m)) release(key)
      evictIdleTypes(undefined, cap)
      return selected
    },
    driverDoor(m: StreetMeshModel) {
      const t = types.get(m)
      return t?.status === 'ready' ? t.root.driverDoor?.(t.front, t.look.low, t.look.per) : undefined
    },
    /** Starts loading a model's mesh skins and optional paint appearance ahead of entry to reduce time on the fleet. */
    warm(m: StreetMeshModel, paint = -1): void {
      if (!m.heroMesh || !m.motor) return
      const state = types.get(m)
      if (!state) {
        const mk = maskKeyOf(m)
        evictIdleTypes(undefined, effectiveTypeCap(), true)
        if (roomToWarm(mk)) loadType(m, paint)
        return
      }
      if (state.status === 'ready') { state.lastUsed = ++useTick; state.askedAt = performance.now(); paintOf(m, paint); const cap = effectiveTypeCap(); evictIdleTypes(cap === 0 ? undefined : m, cap, true) }
    },
    /** The model's skins once loaded (and starts loading them if within the phone type cap); undefined while loading or capped. */
    type(m: StreetMeshModel, paint: number): TypeReady | undefined {
      if (!m.heroMesh || !m.motor) return undefined
      const state = types.get(m)
      if (!state) {
        const cap = effectiveTypeCap(maskKeyOf(m))
        if (Number.isFinite(cap)) {
          // If external awake cars shrank the live budget below readyCount, actively evict sleeping types back to cap first.
          evictIdleTypes(undefined, cap, true)
          // Make room for this incoming type by evicting an idle type; if all `cap` slots are actively worn or loading, keep this car on the fleet (#544).
          evictIdleTypes(undefined, Math.max(0, cap - 1))
          let held = 0
          for (const st of types.values()) if (st.status === 'loading' || st.status === 'ready') held++
          if (held >= cap) return undefined
        }
        loadType(m, paint)
        return undefined
      }
      if (state.status === 'ready') {
        state.lastUsed = ++useTick
        state.askedAt = performance.now()
        const cap = effectiveTypeCap()
        evictIdleTypes(cap === 0 ? undefined : m, cap, true)
        return types.get(m) === state ? state : undefined
      }
      return undefined
    },
    /**
     * This frame's pose of a sleeping car drawn as its mesh, forking its skins the first time. `at` is the middle of its
     * foot, `rot` its turn and `lamps` its piece's lamps. Undefined while its type or paint is still loading.
     */
    pose(key: number, m: StreetMeshModel, paint: number, at: readonly number[], rot: Q, lamps: [number, number, number, number] | undefined, opts?: { parked?: boolean; strobes?: boolean; doorFL?: number }): StreetMeshCar | undefined {
      const t = this.type(m, paint)
      const appearance = t && paintOf(m, paint)
      if (!t || !appearance || !renderer) return undefined
      let car = cars.get(key)
      if (!car) {
        const r = renderer, id = `street-car:${key}`
        const skin = r.forkSkin(t.root, id, ++generation)
        const lod1 = t.lod1 ? r.forkSkin(t.lod1, `${id}:lod1`, ++generation) : undefined
        const subs = t.subs.map(({ sub, root }, k) => ({ sub, skin: r.forkSkin(root, `${id}:sub:${k}`, ++generation) }))
        const hero: WornHero = { skin, ...(subs.length ? { subs } : {}), ...(lod1 ? { lod1 } : {}),
          original: { kinds: t.kinds, size: t.look.size, mechanical: () => false }, front: t.front,
          tint: appearance.tint, paintMaterialId: appearance.paintMaterialId, livery: appearance.livery, liveryOn: appearance.liveryOn,
          lamps: appearance.lamps, planes: [] }
        car = { key, hero, pos: [0, 0, 0], rot: [0, 0, 0, 1], cell: 1 / t.look.per, born: { com: [0, 0, 0], size: t.look.size } }
        cars.set(key, car)
        carModels.set(key, m)
        t.activeCars++
      }
      t.lastUsed = ++useTick
      car.pos = streetMeshPose(at, rot, m.size, t.look)
      car.rot = rot
      car.lamps = lamps
      car.parked = opts?.parked
      car.strobes = opts?.strobes
      car.doorFL = opts?.doorFL
      return car
    },
    release,
    /** Every sleeping car's skins forked now, for a count. */
    get count() { return cars.size },
    /** Cached sleeping car model types currently holding GPU skins. */
    get typeCount() { return types.size },
    clear() { for (const key of [...cars.keys()]) release(key); evictIdleTypes() },
  }
}
export type StreetMesh = ReturnType<typeof createStreetMesh>
