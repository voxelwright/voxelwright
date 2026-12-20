// Vehicle model catalog, off-thread face/look-kit synthesis, 4-wheel static equilibrium
// settling, and piece/hero-mesh/husk rendering (#1497 Unit 2).
import { BUDGET, DEVICE, shareCore, TIER, WASM_SHARED_QUERY } from '../../../engine/page/bay.ts'
import { LOCAL } from '../../../engine/page/local.ts'
import { fetchStored } from '../../../engine/page/stored.ts'
import { carsPackUrlFor, PACKS_ENABLED, readPackedJson } from '../../../engine/page/pack.ts'
import { NEAR_CAR_CELLS } from '../../../engine/page/hero-limits.mjs'
import { parseHeroWheels } from '../../../engine/page/hero-vehicle.ts'
import {
  FLEET_LOD2_SLOT_PREFIX,
  huskStreet,
  isFleetLod2SlotName,
  type HuskCarPose,
} from '../../../engine/page/husk-car.ts'
import { isSculptedCarId } from '../../../engine/page/vehicle-damage-map.ts'
import { NEED_CAST, NEED_RIDDEN, STREET_CAST, streetCast } from '../../../engine/page/husk-residency.ts'
import { archetypeForModel, carPaintOverrideFor, type FleetArchetypeId } from '../../../engine/page/fleet-lod2.ts'
import type { HuskPaintOverride } from '../../../engine/page/husk-materials.ts'
import type { Piece } from '../../../engine/page/pieces.ts'
import {
  createStreetMesh,
  STREET_MESH_CONSTRAINED_DIST,
  STREET_MESH_DIST,
  STREET_MESH_HYSTERESIS,
  STREET_WHEEL_ID,
  streetMeshOn,
  streetMeshWanted,
  type StreetMeshCar,
} from '../../../engine/page/street-mesh.ts'
import type { WheelVehicle } from '../../../engine/page/wheels.ts'
import type { NearCarFact } from '../../../engine/page/street-api.ts'
import { ownsDetailedExterior } from './car-detail.ts'
import { rollsOnCarWheels, type WheelProfile } from '../../../engine/page/wheel-carve.ts'
import type { WorkerCarveSpec } from '../../../engine/page/streetfaces.ts'
import { detailImage } from '../../../engine/page/pieces.ts'
import { isWornLook, type Motor, type Thing } from '../../../engine/page/living.ts'
import { KIT_REACH, KITS_KEPT, KITS_PER_SECOND, kitBytes, kitPacer, kitStats, kitsWanted, type LookKit } from '../../../engine/page/look-kit.ts'
import type { View } from '../../../engine/page/march.ts'
import type { Born } from '../../../engine/page/told.ts'
import { unrun } from '../../../engine/page/runs.ts'
import { POLISHED } from '../../../engine/page/spells.ts'
import { lent } from '../../../engine/page/lent.ts'
import { buildLidarDomeBorns, buildRobotaxiModel, ROBOTAXI_SERVICES, type RobotaxiService } from '../../../engine/page/robotaxi.ts'
import { BODY_SPAWN, mark } from '../../../engine/page/pace-probe.ts'
import {
  CAR_DRAWN,
  DRAWN,
  TRAFFIC_DRAWN,
  TRANSIT_DRAWN,
  nearEnough,
  type Car,
  type Look,
  type Model,
  type StreetOptions,
} from './types.ts'
import {
  VF_GROUND_KNOWN,
  VF_HAS_GROUND,
  VF_PLACED,
  VF_SIREN_ACTIVE,
  isDriven,
  isEvicted,
  isLanding,
  vehicleDepotOf,
  vehicleRtStuckOf,
  vehicleThingOf,
  type VehicleTable,
} from './vehicles.ts'
import type { StreetWorldGraph } from './world-graph.ts'
import { onlyPolice, policeLiveryName } from './geometry.ts'
import { MARKED_PATROL, emergencyPulse } from '../../../engine/page/traffic-ai.ts'

export type FineCells = {
  cells: Uint16Array
  wheelProfile?: WheelProfile
  carvedSurface?: Uint32Array<ArrayBuffer>
  kit?: LookKit
}

interface StanceFoot {
  lx: number; ly: number; lz: number
  along: number; right: number
  comAlong: number; comRight: number
  reach: number; ride: number
}

interface Stance {
  feet: StanceFoot[]
  fit: [number, number, number][]
}

export interface ModelsRenderHooks {
  getSimTime: () => number
  getPendingCars: () => Iterable<Car>
  getParkedCars: () => Iterable<Car>
  getTrafficCars: () => readonly Car[]
  getLivingCars: () => Iterable<Car>
  onRobotaxiModelReady?: (built: Model) => void
}

/** Vehicle orientation quaternion (heading + pitch + roll around the model's front axis). */
export function turnOf(m: Pick<Model, 'front'>, heading: number, pitch: number, roll = 0): [number, number, number, number] {
  const own = m.front === 0 ? 0 : m.front === 1 ? Math.PI : m.front === 2 ? -Math.PI / 2 : Math.PI / 2
  const yaw = (own - heading) * 0.5
  const p = (m.front === 1 ? -pitch : m.front === 0 ? pitch : m.front === 2 ? -roll : roll) * 0.5
  const r = (m.front === 2 ? -pitch : m.front === 3 ? pitch : m.front === 0 ? -roll : roll) * 0.5
  const sy = Math.sin(yaw), cy = Math.cos(yaw), sp = Math.sin(p), cp = Math.cos(p), sr = Math.sin(r), cr = Math.cos(r)
  const yzX = sy * sp, yzY = sy * cp, yzZ = cy * sp, yzW = cy * cp
  return [yzW * sr + yzX * cr, yzY * cr + yzZ * sr, yzZ * cr - yzY * sr, yzW * cr - yzX * sr]
}

export function rotate(q: readonly number[], v: readonly number[]): [number, number, number] {
  const [x, y, z, w] = q
  const ix = w * v[0] + y * v[2] - z * v[1]
  const iy = w * v[1] + z * v[0] - x * v[2]
  const iz = w * v[2] + x * v[1] - y * v[0]
  const iw = -x * v[0] - y * v[1] - z * v[2]
  return [
    ix * w + iw * -x + iy * -z - iz * -y,
    iy * w + iw * -y + iz * -x - ix * -z,
    iz * w + iw * -z + ix * -y - iy * -x,
  ]
}

export function mulQ(a: readonly number[], b: readonly number[]): [number, number, number, number] {
  return [
    a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1],
    a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
    a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3],
    a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2],
  ]
}

export function createModelsRender(
  o: StreetOptions,
  vehicles: VehicleTable,
  graph: StreetWorldGraph,
  hooks: ModelsRenderHooks,
) {
  const models = new Map<string, Promise<Model | null>>()
  const ready = new Map<string, Model>()
  const patrolCar = () => ready.get(MARKED_PATROL) ?? ready.get('patrol') ?? ready.get('suv')
  /** The model the police drive in this release, loaded or not: whoever needs that very car waits for it (`hasModel`). */
  const policeModel = () => (library.some((c) => c.id === MARKED_PATROL) ? MARKED_PATROL : 'patrol')
  let library: { id: string; kind: string }[] = []

  const serviceById = new Map<string, RobotaxiService>()
  const robotaxiModels = new Map<string, Model>()
  for (const svc of ROBOTAXI_SERVICES) serviceById.set(svc.id, svc)
  if (o.robotaxis) {
    for (const svc of ROBOTAXI_SERVICES) {
      models.set(svc.id, o.robotaxis.then((made) => made.find((m) => m.id === svc.id) ?? null))
    }
    void o.robotaxis.then((made) => {
      for (const built of made) {
        if (robotaxiModels.get(built.id)?.husk) continue
        robotaxiModels.set(built.id, built)
        ready.set(built.id, built)
        hooks.onRobotaxiModelReady?.(built)
        if (prewarmOn) enqueueModelWarm(built)
      }
    })
  } else {
    for (const svc of ROBOTAXI_SERVICES) {
      const built: Model = buildRobotaxiModel(svc)
      robotaxiModels.set(svc.id, built)
      ready.set(svc.id, built)
      models.set(svc.id, Promise.resolve(built))
    }
  }

  const serviceOf = (c: Car): RobotaxiService => serviceById.get(c.model.serviceId ?? '') ?? ROBOTAXI_SERVICES[0]
  const lidarBorn = (svc: RobotaxiService, stuck: boolean) => buildLidarDomeBorns(svc)[stuck ? 'stuck' : 'normal']
  const lifePacks = PACKS_ENABLED ? LOCAL?.packs ?? null : null
  const carsPackUrl = carsPackUrlFor(o.cars, lifePacks)
  const carsJson = async <T>(relPath: string): Promise<T | null> => {
    if (carsPackUrl) {
      const packed = await readPackedJson<T>(carsPackUrl, `cars/${relPath}`)
      if (packed) return packed
    }
    return fetchStored(new URL(relPath, o.cars)).then((r) => (r.ok ? (r.json() as Promise<T>) : null), () => null)
  }

  let carsAsked = false
  const askCars = () => {
    if (carsAsked) return
    carsAsked = true
    void carsJson<{ cars: { id: string; kind: string }[] }>('index.json').then((l) => {
      if (!l) return
      library = l.cars
      for (const c of library) {
        const svc = serviceById.get(c.id)
        if (svc) void robotaxiFromLibrary(svc)
        else model(c.id)
      }
      for (const svc of ROBOTAXI_SERVICES) {
        if (!library.some((c) => c.id === svc.id)) library = [...library, { id: svc.id, kind: 'robotaxi' }]
      }
    }, () => {})
  }

  type RawModel = Omit<Model, 'id' | 'front' | 'long' | 'wide'>
  const modelFrom = (id: string, raw: RawModel): Model => {
    const synthLooks = (!raw.looks || raw.looks.length === 0) && raw.body?.runs
    const looks = synthLooks
      ? [{ size: [...raw.size] as [number, number, number], per: 1, low: [0, 0, 0] as [number, number, number], palette: raw.body.palette, runs: raw.body.runs, ...(raw.body.roles ? { roles: raw.body.roles } : {}) }]
      : (raw.looks ?? [])
    const variants = synthLooks
      ? (raw.variants ?? []).map((v) => ({ ...v, looks: [v.body] }))
      : (raw.variants ?? [])
    const front = raw.motor?.front ?? 0
    return {
      ...raw, looks, variants, id, front,
      long: (front < 2 ? raw.size[0] : raw.size[2]),
      wide: (front < 2 ? raw.size[2] : raw.size[0]),
    }
  }

  const hasMeshPack = (m: Pick<RawModel, 'husk' | 'sculpted'> | null | undefined): boolean =>
    Boolean(m?.husk?.desktop || m?.sculpted?.base)

  /** A service whose car has a full pack drives that car, in the operator's own paint. Without one it keeps the built model. */
  const robotaxiFromLibrary = async (svc: RobotaxiService) => {
    const raw = await carsJson<RawModel>(`${svc.id}.json`)
    if (!hasMeshPack(raw) || !raw?.motor) return
    const done: Model = { ...modelFrom(svc.id, raw), name: svc.name, kind: 'robotaxi', serviceId: svc.id, variants: [] }
    robotaxiModels.set(svc.id, done)
    ready.set(svc.id, done)
    models.set(svc.id, Promise.resolve(done))
    hooks.onRobotaxiModelReady?.(done)
  }

  const model = (id: string) => {
    let m = models.get(id)
    if (!m) {
      models.set(id, m = carsJson<RawModel>(`${id}.json`).then((raw) => {
        if (!raw) return null
        const done = modelFrom(id, raw)
        ready.set(id, done)
        // A kept car with no detailed exterior can only draw the fleet fallback, close up and in every tier (#1679):
        // it leaves the spawn pool until it has one. Robotaxi services build their own model and stay.
        if (!serviceById.has(id) && !ownsDetailedExterior(raw)) library = library.filter((c) => c.id !== id)
        if (done.detail) void detailImage(done.detail.png).then((image) => { done.detailId = o.pieces.detail(id, image) }, () => {})
        if (prewarmOn) enqueueModelWarm(done)
        return done
      }, () => null))
    }
    return m
  }

  const lodsKept = new Map<Model, { l: Look; i: number }[]>()
  const lods = (m: Model) => {
    let l = lodsKept.get(m)
    if (!l) {
      l = m.looks
        .map((look, i) => ({ l: look, i }))
        .filter(({ l: look }) => Math.abs(look.low[0]) < 0.5 && Math.abs(look.low[2]) < 0.5 && Math.abs(look.size[0] / look.per - m.size[0]) < 2.5 && Math.abs(look.size[2] / look.per - m.size[2]) < 2.5)
        .sort((a, b) => a.l.per - b.l.per)
      lodsKept.set(m, l)
    }
    return l
  }

  const wakeParts = (m: Model, inside: boolean) => {
    const outside = new Set(lods(m).map((x) => x.i))
    return m.looks.map((l, i) => ({ l, i })).filter(({ l, i }) => isWornLook(l) && (inside || outside.has(i)))
  }

  const drawn = new Set<Car>()
  const faces = new Map<string, Born | 'asked'>()
  const evictedFaceUntil = new Map<string, number>()
  const activeFaceScratch = new Set<string>()
  const heavyFaceCap = () => (DEVICE === 'phone' ? 2 : Math.floor(BUDGET.maxStreetFaces / 3))
  const isHeavyFace = (v: Born) => v.faces.byteLength + (v.smooth?.byteLength ?? 0) >= 262_144
  const syncActiveFaces = (protectKey?: string) => {
    activeFaceScratch.clear()
    for (const c of drawn) if (c.shown) activeFaceScratch.add(`${c.model.id}/${c.paint}/${c.shown}`)
    for (const c of hooks.getPendingCars()) {
      if (c.shown) activeFaceScratch.add(`${c.model.id}/${c.paint}/${c.shown}`)
      for (const { i } of wakeParts(c.model, true)) activeFaceScratch.add(`${c.model.id}/${c.paint}/${i}`)
    }
    if (protectKey) activeFaceScratch.add(protectKey)
    return activeFaceScratch
  }

  const carvedProfiles = new Map<string, WheelProfile>()
  const noteFaceEvicted = (k: string, now: number) => {
    carvedProfiles.delete(k)
    if (DEVICE !== 'phone') return
    evictedFaceUntil.set(k, now + 5000)
    if (evictedFaceUntil.size > 128) {
      for (const [ek, until] of evictedFaceUntil) if (until <= now || evictedFaceUntil.size > 128) evictedFaceUntil.delete(ek)
    }
  }

  const trimFaces = (protectKey?: string) => {
    const cap = BUDGET.maxStreetFaces
    if (!Number.isFinite(cap)) return
    const heavyCap = heavyFaceCap()
    const active = syncActiveFaces(protectKey)
    const now = performance.now()
    let heavyCount = 0
    for (const v of faces.values()) if (v !== 'asked' && isHeavyFace(v)) heavyCount++
    if (heavyCount > heavyCap) {
      for (const [k, v] of faces) {
        if (heavyCount <= heavyCap) break
        if (v === 'asked' || !isHeavyFace(v) || active.has(k)) continue
        faces.delete(k)
        noteFaceEvicted(k, now)
        heavyCount--
      }
      if (DEVICE === 'phone' && heavyCount > heavyCap) {
        for (const [k, v] of faces) {
          if (heavyCount <= heavyCap) break
          if (v === 'asked' || !isHeavyFace(v) || k === protectKey) continue
          let pinnedByPending = false
          for (const c of hooks.getPendingCars()) {
            if (`${c.model.id}/${c.paint}/${c.shown}` === k) { pinnedByPending = true; break }
          }
          if (pinnedByPending) continue
          // Zero voxel cars ever (#1612): evicting heavy face cache entries never falls back to `pieces.add(coarse, true)`.
          // Street cars stay on their preloaded LOD2/LOD3 polygon fleet meshes regardless of phone memory pressure.
          faces.delete(k)
          noteFaceEvicted(k, now)
          heavyCount--
        }
      }
    }
    if (faces.size > cap) {
      for (const [k, v] of faces) {
        if (faces.size <= cap) break
        if (v === 'asked' || !isHeavyFace(v) || active.has(k)) continue
        faces.delete(k)
        noteFaceEvicted(k, now)
      }
      for (const [k, v] of faces) {
        if (faces.size <= cap) break
        if (v === 'asked' || active.has(k)) continue
        faces.delete(k)
        noteFaceEvicted(k, now)
      }
    }
  }

  const KITS_ON = DEVICE !== 'phone' && TIER === 'desktop'
  const fineKeptCap = KITS_ON ? Math.max(BUDGET.maxFineKept, KITS_KEPT) : BUDGET.maxFineKept
  const askedAhead = new Map<string, number>()
  type CellsReq = { done: (res: FineCells) => void; fail: (err: Error) => void; retry: () => void; retries: number }
  const preFallbackKeys = new WeakMap<Born, Uint16Array>()
  const fineKept = new Map<string, Promise<FineCells>>()
  const fineKeptSync = new Map<string, FineCells>()
  const fineKeptAt = new Map<string, number>()
  const cellsAsked = new Map<string, CellsReq>()
  let lastFineTrimAt = 0

  const countKept = () => {
    let kept = 0, bytes = 0
    for (const f of fineKeptSync.values()) if (f.kit) { kept++; bytes += kitBytes(f.kit) + f.cells.byteLength + (f.carvedSurface?.byteLength ?? 0) }
    kitStats.kept = kept; kitStats.keptBytes = bytes
  }

  const trimIdleFineKept = (now = performance.now()) => {
    if (DEVICE !== 'phone' || !fineKept.size) return
    for (const [k, at] of fineKeptAt) {
      if (cellsAsked.has(k)) continue
      if (now - at > 5000) {
        fineKept.delete(k)
        fineKeptSync.delete(k)
        fineKeptAt.delete(k)
      }
    }
  }

  const trimEvictedFineKept = () => {
    const idleFineCap = DEVICE === 'phone' ? 1 : fineKeptCap
    for (const k of fineKept.keys()) {
      if (fineKept.size <= idleFineCap) break
      if (cellsAsked.has(k)) continue
      fineKept.delete(k)
      fineKeptAt.delete(k)
      fineKeptSync.delete(k)
    }
    countKept()
  }

  let asking = 0
  const lookOf = (key: string) => { const [id, , i] = key.split('/'); return ready.get(id)?.looks[Number(i)] }
  const madeFaces = (e: MessageEvent<{ key: string | number; faces?: Uint32Array<ArrayBuffer>; smooth?: Uint32Array<ArrayBuffer>; filled?: number; cells?: Uint16Array; wheelProfile?: WheelProfile; carvedSurface?: Uint32Array<ArrayBuffer>; kit?: LookKit; error?: string }>) => {
    if (typeof e.data?.key !== 'string') return
    if (e.data.error) {
      const req = cellsAsked.get(e.data.key)
      if (req) {
        cellsAsked.delete(e.data.key)
        fineKept.delete(e.data.key)
        fineKeptAt.delete(e.data.key)
        req.fail(new Error(e.data.error))
        maker.rest()
        return
      }
      if (faces.get(e.data.key) === 'asked') { faces.delete(e.data.key); asking = Math.max(0, asking - 1) }
      if (warmQueue.length) drainWarm()
      maker.rest()
      return
    }
    if (e.data.cells) {
      const k = e.data.key
      const result: FineCells = {
        cells: e.data.cells,
        ...(e.data.wheelProfile ? { wheelProfile: e.data.wheelProfile } : {}),
        ...(e.data.carvedSurface ? { carvedSurface: e.data.carvedSurface } : {}),
        ...(e.data.kit ? { kit: e.data.kit } : {}),
      }
      fineKept.delete(k); fineKeptAt.delete(k); fineKeptSync.delete(k)
      while (fineKept.size >= fineKeptCap) {
        const dropKey = fineKept.keys().next().value!
        fineKept.delete(dropKey); fineKeptAt.delete(dropKey); fineKeptSync.delete(dropKey)
      }
      fineKept.set(k, Promise.resolve(result))
      fineKeptAt.set(k, performance.now())
      fineKeptSync.set(k, result)
      if (result.kit) {
        kitStats.made++
        const bytes = kitBytes(result.kit) + result.cells.byteLength + (result.carvedSurface?.byteLength ?? 0)
        kitStats.mostBytes = Math.max(kitStats.mostBytes, bytes)
      }
      countKept()
      const req = cellsAsked.get(k)
      cellsAsked.delete(k)
      req?.done(result)
      maker.rest()
      return
    }
    asking = Math.max(0, asking - 1)
    const look = lookOf(e.data.key)
    if (look) {
      faces.delete(e.data.key)
      evictedFaceUntil.delete(e.data.key)
      if (e.data.wheelProfile) carvedProfiles.set(e.data.key, e.data.wheelProfile)
      else carvedProfiles.delete(e.data.key)
      faces.set(e.data.key, { id: 0, cells: e.data.filled!, size: look.size, com: [0, 0, 0], low: [0, 0, 0], faces: e.data.faces!, smooth: e.data.smooth })
      trimFaces(e.data.key)
    } else if (faces.get(e.data.key) === 'asked') {
      faces.delete(e.data.key)
    }
    if (warmQueue.length) drainWarm()
    maker.rest()
  }

  const resetMaker = () => {
    asking = 0
    for (const [k, v] of faces) if (v === 'asked') faces.delete(k)
    for (const [k, req] of [...cellsAsked.entries()]) {
      if (req.retries < 1) {
        req.retries++
        queueMicrotask(() => {
          if (cellsAsked.get(k) !== req) return
          try { req.retry() } catch (err) {
            cellsAsked.delete(k); fineKept.delete(k); fineKeptAt.delete(k); fineKeptSync.delete(k)
            req.fail(err instanceof Error ? err : new Error(String(err)))
            maker.rest()
          }
        })
      } else {
        cellsAsked.delete(k); fineKept.delete(k); fineKeptAt.delete(k); fineKeptSync.delete(k)
        req.fail(new Error('streetfaces worker reset'))
      }
    }
  }

  const maker = o.facePool
    ? o.facePool.attach({ busy: () => asking > 0 || cellsAsked.size > 0, onMessage: madeFaces, onError: resetMaker })
    : lent(
      () => {
        const w = shareCore(new Worker(new URL(`../../../engine/page/streetfaces.ts${WASM_SHARED_QUERY}`, import.meta.url), { type: 'module' }))
        w.onmessage = madeFaces
        w.onerror = (ev) => { ev.preventDefault?.(); maker.end(); resetMaker() }
        return w
      },
      () => asking > 0 || cellsAsked.size > 0,
      DEVICE === 'phone' ? 350 : undefined,
    )

  let prewarmOn = false
  const warmQueue: { m: Model; paint: number; i: number }[] = []
  const warmQueued = new Set<string>()
  const drainWarm = () => {
    if (!prewarmOn || asking >= 1) return
    while (warmQueue.length && asking < 1) {
      const next = warmQueue.shift()!
      const key = `${next.m.id}/${next.paint}/${next.i}`
      if (faces.has(key)) continue
      bornOf(next.m, next.paint, next.i)
    }
  }

  const isHuskModel = (id: string) => Boolean(huskStreet()?.names.includes(id))
  const ownWheelsOf = (m: Model): WheelProfile | undefined => {
    if (m.wheelProfile === undefined || !m.motor) return undefined
    try {
      const own = parseHeroWheels(m.wheelProfile, new URL(`${m.id}.json`, o.cars).href)
      return own && own.feet.length === m.motor.feet.length ? own : undefined
    } catch (error) { console.warn(`${m.id}: ${String(error)}`); return undefined }
  }
  const huskWheelCache = new WeakMap<Model, WheelProfile | null>()
  const huskWheelsOf = (m: Model): WheelProfile | undefined => {
    const cached = huskWheelCache.get(m)
    if (cached !== undefined) return cached ?? undefined
    let profile = ownWheelsOf(m)
    let failed = false
    if (!profile && m.heroWheels !== undefined && m.motor) {
      try {
        const parsed = parseHeroWheels(m.heroWheels, new URL(`${m.id}.json`, o.cars).href)
        if (parsed && parsed.feet.length === m.motor.feet.length) profile = parsed
      } catch (error) { failed = true; console.warn(`${m.id}: ${String(error)}`) }
    }
    if (profile || (m.motor && !failed)) huskWheelCache.set(m, profile ?? null)
    return profile
  }

  const driveModels = new WeakMap<Model, Model>()
  /** The model whose motor, size and wheel profile the wheel pass reads: a vehicle on a route keeps them in `drive`. */
  const rollingModel = (m: Model): Model => {
    if (m.motor || !m.drive) return m
    let d = driveModels.get(m)
    if (!d) driveModels.set(m, d = { ...m, ...m.drive })
    return d
  }

  const enqueueModelWarm = (m: Model) => {
    const huskHandles = isHuskModel(m.id)
    if (!huskHandles && streetMeshOn() && m.heroMesh && m.motor) streetMesh?.warm(m, -1)
    // Street cars render exclusively via polygon meshes (HSK1 / HMS1 / preloaded LOD2/LOD3 fleet, #1612),
    // so never prewarm voxel face buffers into `streetfaces.ts`.
  }

  const prewarm = () => {
    if (prewarmOn) return
    prewarmOn = true
    for (const svc of ROBOTAXI_SERVICES) buildLidarDomeBorns(svc)
    for (const m of ready.values()) enqueueModelWarm(m)
  }

  const paletteOf = (m: Model, paint: number, i: number) => {
    const p = paint >= 0 ? m.variants[paint].looks[i] : m.looks[i].palette, roles = m.looks[i].roles
    return roles ? p.map((k, j) => (roles[j] === 'paint' ? k | POLISHED : k)) : p
  }
  const bodyPaletteOf = (m: Model, paint: number) => {
    const p = paint >= 0 ? m.variants[paint].body : m.body.palette, roles = m.body.roles
    return roles ? p.map((k, j) => (roles[j] === 'paint' ? k | POLISHED : k)) : p
  }
  const wakesCoarseHero = (m: Model): boolean => Boolean(m.heroMesh || hasMeshPack(m) || huskStreet()?.names.includes(m.id) || huskStreet()?.sculptedModels?.includes(m.id))

  const carveSpecOf = (m: Model, i: number): WorkerCarveSpec | undefined => {
    const l = m.looks[i]
    const interior = i > 0 && l.per > 4
    if (!m.motor || interior || !rollsOnCarWheels(m.motor, m.controls ?? 'drive')) return undefined
    let heroFeet: WheelProfile | undefined
    if (m.heroWheels !== undefined) {
      try { heroFeet = parseHeroWheels(m.heroWheels, new URL(`${m.id}.json`, o.cars).href) } catch {}
    }
    const ownFeet = ownWheelsOf(m)
    return {
      per: l.per,
      low: l.low,
      motor: {
        front: m.motor.front,
        upright: m.motor.upright,
        feet: m.motor.feet.map((f) => ({ at: f.at, reach: f.reach })),
      },
      thingSize: m.size,
      ...(heroFeet ? { heroFeet } : {}),
      ...(ownFeet ? { ownFeet } : {}),
      ...(l.surface ? { surface: l.surface } : {}),
    }
  }

  const bornOf = (m: Model, paint: number, i: number, urgent = false): Born | null => {
    const key = `${m.id}/${paint}/${i}`, f = faces.get(key)
    if (f && f !== 'asked') { faces.delete(key); faces.set(key, f); return f }
    if (!f && (urgent || asking < 2)) {
      if (!urgent && Number.isFinite(BUDGET.maxStreetFaces)) {
        const ext = lods(m)
        const isFiner = ext.length > 1 && i !== ext[0].i
        if (isFiner) {
          if (DEVICE === 'phone' && (evictedFaceUntil.get(key) ?? 0) > performance.now()) return null
          const active = syncActiveFaces()
          let activeHeavy = 0
          for (const [fk, fv] of faces) if (fv !== 'asked' && isHeavyFace(fv) && active.has(fk)) activeHeavy++
          if (activeHeavy + asking >= heavyFaceCap() || active.size + asking >= BUDGET.maxStreetFaces) return null
        }
      }
      faces.set(key, 'asked')
      asking++
      const l = m.looks[i]
      const ext = lods(m)
      const carveSleeping = !m.heroMesh && ext.length > 0 && i === ext[ext.length - 1].i ? carveSpecOf(m, i) : undefined
      try {
        maker.get().postMessage({
          key, runs: l.runs, kinds: paletteOf(m, paint, i), size: l.size,
          reach: Math.max(2, Math.round((5 * l.per) / 4)),
          ...(l.surface ? { surface: l.surface } : {}),
          ...(carveSleeping ? { carve: carveSleeping } : {}),
        })
      } catch {
        faces.delete(key)
        asking = Math.max(0, asking - 1)
        maker.rest()
      }
    }
    return null
  }

  const fineCells = (m: Model, paint: number, i: number): Promise<FineCells> => {
    const key = `${m.id}/${paint}/${i}`
    let k = fineKept.get(key)
    if (k) { fineKept.delete(key); fineKept.set(key, k); fineKeptAt.set(key, performance.now()); return k }
    const l = m.looks[i]
    const carve = carveSpecOf(m, i)
    const kit = KITS_ON && m.motor ? { per: l.per, front: m.motor.front, outside: l.per <= 4 } : undefined
    const post = () => maker.get().postMessage({ key, runs: l.runs, kinds: paletteOf(m, paint, i), size: l.size, cells: true, ...(carve ? { carve } : {}), ...(kit ? { kit } : {}) })
    fineKept.set(key, k = new Promise((done, fail) => { cellsAsked.set(key, { done, fail, retry: post, retries: 0 }) }))
    fineKeptAt.set(key, performance.now())
    try {
      post()
    } catch (err) {
      const req = cellsAsked.get(key)
      cellsAsked.delete(key); fineKept.delete(key); fineKeptAt.delete(key)
      maker.rest()
      req?.fail(err instanceof Error ? err : new Error(String(err)))
    }
    return k
  }

  const kitPace = kitPacer(KITS_PER_SECOND, () => performance.now())
  let kitsLookedAt = -Infinity, kitsEye: number[] | null = null
  const warmKits = (eye: readonly number[]) => {
    if (!KITS_ON || !kitPace.due()) return
    const now = performance.now()
    if (now - kitsLookedAt < 1000 / KITS_PER_SECOND) return
    const lead = kitsEye && now - kitsLookedAt < 1000 ? 1000 / (now - kitsLookedAt) : 0
    const at = kitsEye ? [eye[0] + (eye[0] - kitsEye[0]) * lead, eye[1], eye[2] + (eye[2] - kitsEye[2]) * lead] : eye
    kitsEye = [eye[0], eye[1], eye[2]]
    kitsLookedAt = now
    const cars: Car[] = []
    for (const c of hooks.getParkedCars()) if (!vehicleThingOf(c.lifecycle) && !isEvicted(c.lifecycle) && c.model.motor && !wakesCoarseHero(c.model)) cars.push(c)
    for (const c of hooks.getTrafficCars()) if (!vehicleThingOf(c.lifecycle) && !isEvicted(c.lifecycle) && c.model.motor && !wakesCoarseHero(c.model)) cars.push(c)
    const keyOf = (m: Model, paint: number, i: number) => `${m.id}/${paint}/${i}`
    const partsOf = (c: Car) => wakeParts(c.model, false).map(({ i }) => keyOf(c.model, c.paint, i))
    const sent: string[] = []
    for (const m of ready.values()) {
      if (m.heroMesh) continue
      const livery = m.motor ? policeLiveryName(m) : null
      const paint = livery ? m.variants.findIndex((v) => v.name === livery) : -1
      if (paint >= 0) for (const { i } of wakeParts(m, false)) sent.push(keyOf(m, paint, i))
    }
    const near = kitsWanted(cars, at, KIT_REACH, fineKeptCap, (c) => [c.x, c.y, c.z], partsOf)
    const want = [...sent, ...near.filter((k) => !sent.includes(k))].slice(0, fineKeptCap)
    if (want.length >= fineKeptCap) kitStats.inReach = Math.max(kitStats.inReach, kitsWanted(cars, at, KIT_REACH, Infinity, (c) => [c.x, c.y, c.z], partsOf).length)
    else kitStats.inReach = Math.max(kitStats.inReach, want.length)
    for (let k = want.length - 1; k >= 0; k--) {
      const v = fineKept.get(want[k])
      if (v) { fineKept.delete(want[k]); fineKept.set(want[k], v) }
    }
    for (const key of want) {
      if (fineKept.has(key)) continue
      const [id, paintText, partText] = key.split('/'), m = ready.get(id)
      if (!m) continue
      kitStats.asked++
      kitPace.asked()
      askedAhead.set(key, now)
      void fineCells(m, Number(paintText), Number(partText)).then(
        () => { kitStats.slowestMs = Math.max(kitStats.slowestMs, Math.round(performance.now() - now)); kitPace.answered() },
        kitPace.answered,
      )
      return
    }
  }

  const streetMesh = o.heroRenderer
    ? createStreetMesh({
        renderer: o.heroRenderer,
        cars: o.cars,
        primary: (m) => wakeParts(m as Model, false)[0]?.i,
        cells: (m, paint, i) => fineCells(m as Model, paint, i),
        body: (m, paint) => {
          const full = m as Model
          return unrun(full.body.runs, full.size[0] * full.size[1] * full.size[2], bodyPaletteOf(full, paint))
        },
      })
    : undefined

  // ── 4-Wheel Spring Stance & Ground Settling ────────────────────────────────
  const SAG = 0.4, STOP = 0.05
  const WEIGHS = [0, 1.6, 2.6, 1.0, 1.6, 1.0, 2.2, 2.4, 1.9, 1.6, 0.6, 2.4, 7.8, 0.15, 1.6, 1.9]
  const solve3 = (a: number[][], b: readonly number[]): [number, number, number] | null => {
    const m = [[a[0][0], a[0][1], a[0][2], b[0]], [a[1][0], a[1][1], a[1][2], b[1]], [a[2][0], a[2][1], a[2][2], b[2]]]
    for (let c = 0; c < 3; c++) {
      let piv = c
      for (let r = c + 1; r < 3; r++) if (Math.abs(m[r][c]) > Math.abs(m[piv][c])) piv = r
      if (Math.abs(m[piv][c]) < 1e-12) return null
      if (piv !== c) { const t = m[c]; m[c] = m[piv]; m[piv] = t }
      for (let r = c + 1; r < 3; r++) {
        const f = m[r][c] / m[c][c]
        for (let k = c + 1; k < 4; k++) m[r][k] -= f * m[c][k]
      }
    }
    const x2 = m[2][3] / m[2][2], x1 = (m[1][3] - m[1][2] * x2) / m[1][1], x0 = (m[0][3] - m[0][1] * x1 - m[0][2] * x2) / m[0][0]
    return Number.isFinite(x0) && Number.isFinite(x1) && Number.isFinite(x2) ? [x0, x1, x2] : null
  }
  const stances = new WeakMap<Model, Stance | null>()
  const stanceOf = (m: Model): Stance | null => {
    const cached = stances.get(m)
    if (cached !== undefined) return cached
    const feetIn = m.motor?.feet
    if (!feetIn || feetIn.length < 3) { stances.set(m, null); return null }
    const [sx, sy, sz] = m.size
    const body = unrun(m.body.runs, sx * sy * sz, m.body.palette)
    let mass = 0, cx = 0, cy = 0, cz = 0
    for (let y = 0; y < sy; y++) for (let z = 0; z < sz; z++) for (let x = 0; x < sx; x++) {
      const k = body[x + sx * (z + sz * y)]
      if (!k) continue
      const w = WEIGHS[k & 15] || 1
      mass += w; cx += (x + 0.5) * w; cy += (y + 0.5) * w; cz += (z + 0.5) * w
    }
    const com: [number, number, number] = mass > 0 ? [cx / mass, cy / mass, cz / mass] : [sx / 2, sy / 3, sz / 2]
    const toLocal = (dx: number, dz: number): [number, number] => (
      m.front === 0 ? [dx, dz] : m.front === 1 ? [-dx, -dz] : m.front === 2 ? [dz, -dx] : [-dz, dx]
    )
    const feet: StanceFoot[] = feetIn.map((f) => {
      const lx = f.at[0] - sx / 2, ly = f.at[1], lz = f.at[2] - sz / 2
      const [alongV, rightV] = toLocal(lx, lz)
      const [comAlong, comRight] = toLocal(f.at[0] - com[0], f.at[2] - com[2])
      return { lx, ly, lz, along: alongV, right: rightV, comAlong, comRight, reach: f.reach, ride: (1 - SAG) * f.reach - ly }
    })
    let s00 = 0, s01 = 0, s02 = 0, s11 = 0, s12 = 0, s22 = 0
    for (const f of feet) { s00++; s01 += f.along; s02 += f.right; s11 += f.along * f.along; s12 += f.along * f.right; s22 += f.right * f.right }
    const normal = [[s00, s01, s02], [s01, s11, s12], [s02, s12, s22]]
    const fit: [number, number, number][] = []
    for (const f of feet) {
      const w = solve3(normal, [1, f.along, f.right])
      if (!w) { stances.set(m, null); return null }
      fit.push(w)
    }
    const st: Stance = { feet, fit }
    stances.set(m, st)
    return st
  }

  const stanceM = [[0, 0, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0]]
  const stanceStep: [number, number, number] = [0, 0, 0]
  const solve3InPlace = (a0: number[], a1: number[], a2: number[], b0: number, b1: number, b2: number, out: [number, number, number]): boolean => {
    const m = stanceM
    m[0][0] = a0[0]; m[0][1] = a0[1]; m[0][2] = a0[2]; m[0][3] = b0
    m[1][0] = a1[0]; m[1][1] = a1[1]; m[1][2] = a1[2]; m[1][3] = b1
    m[2][0] = a2[0]; m[2][1] = a2[1]; m[2][2] = a2[2]; m[2][3] = b2
    for (let c = 0; c < 3; c++) {
      let piv = c
      for (let r = c + 1; r < 3; r++) if (Math.abs(m[r][c]) > Math.abs(m[piv][c])) piv = r
      if (Math.abs(m[piv][c]) < 1e-12) return false
      if (piv !== c) { const t = m[c]; m[c] = m[piv]; m[piv] = t }
      for (let r = c + 1; r < 3; r++) {
        const f = m[r][c] / m[c][c]
        for (let k = c + 1; k < 4; k++) m[r][k] -= f * m[c][k]
      }
    }
    const x2 = m[2][3] / m[2][2], x1 = (m[1][3] - m[1][2] * x2) / m[1][1], x0 = (m[0][3] - m[0][1] * x1 - m[0][2] * x2) / m[0][0]
    if (!Number.isFinite(x0) || !Number.isFinite(x1) || !Number.isFinite(x2)) return false
    out[0] = x0; out[1] = x1; out[2] = x2
    return true
  }
  const stanceA0 = [0, 0, 0], stanceA1 = [0, 0, 0], stanceA2 = [0, 0, 0]
  const stanceRes = { r0: 0, r1: 0, r2: 0, merit: 0 }
  const solveStance = (st: Stance, g: readonly number[], yInit: number, pInit: number, rInit: number, cosTilt = 1): [number, number, number] => {
    const n = st.feet.length, invC = 1 / Math.max(0.2, cosTilt), target = invC
    let y = yInit, sp = pInit, sr = rInit
    const evalRes = (yy: number, pp: number, rr: number, buildA: boolean) => {
      let r0 = -target, r1 = 0, r2 = 0
      if (buildA) {
        stanceA0[0] = 0; stanceA0[1] = 0; stanceA0[2] = 0
        stanceA1[0] = 0; stanceA1[1] = 0; stanceA1[2] = 0
        stanceA2[0] = 0; stanceA2[1] = 0; stanceA2[2] = 0
      }
      for (let i = 0; i < n; i++) {
        const f = st.feet[i]
        const p = f.reach - f.ly - (yy + f.along * pp + f.right * rr - g[i]) * invC
        if (p <= 0) continue
        const k = 1 / (n * SAG * f.reach), more = Math.max(0, p - SAG * f.reach)
        const force = k * (p + (more * more) / (STOP * f.reach))
        r0 += force; r1 += force * f.comAlong; r2 += force * f.comRight
        if (buildA) {
          const dfdp = k * (1 + (2 * more) / (STOP * f.reach)) * invC
          stanceA0[0] += dfdp; stanceA0[1] += dfdp * f.along; stanceA0[2] += dfdp * f.right
          stanceA1[0] += dfdp * f.comAlong; stanceA1[1] += dfdp * f.comAlong * f.along; stanceA1[2] += dfdp * f.comAlong * f.right
          stanceA2[0] += dfdp * f.comRight; stanceA2[1] += dfdp * f.comRight * f.along; stanceA2[2] += dfdp * f.comRight * f.right
        }
      }
      stanceRes.r0 = r0; stanceRes.r1 = r1; stanceRes.r2 = r2; stanceRes.merit = r0 * r0 + r1 * r1 + r2 * r2
      return stanceRes.merit
    }
    for (let iter = 0; iter < 12; iter++) {
      const curMerit = evalRes(y, sp, sr, true)
      if (curMerit < 1e-10) break
      const r0 = stanceRes.r0, r1 = stanceRes.r1, r2 = stanceRes.r2
      stanceA0[0] += 1e-6; stanceA1[1] += 1e-6; stanceA2[2] += 1e-6
      if (!solve3InPlace(stanceA0, stanceA1, stanceA2, r0, r1, r2, stanceStep)) break
      let alpha = 1, accepted = false
      for (let ls = 0; ls < 8; ls++) {
        const ny = y + alpha * stanceStep[0], np = sp + alpha * stanceStep[1], nr = sr + alpha * stanceStep[2]
        if (evalRes(ny, np, nr, false) < curMerit) { y = ny; sp = np; sr = nr; accepted = true; break }
        alpha *= 0.5
      }
      if (!accepted || (Math.abs(alpha * stanceStep[0]) < 1e-5 && Math.abs(alpha * stanceStep[1]) < 1e-6 && Math.abs(alpha * stanceStep[2]) < 1e-6)) break
    }
    return [y, sp, sr]
  }

  const settleGScratch: number[] = []
  const markGroundUnsettled = (c: Car) => {
    vehicles.setFlag(c, VF_GROUND_KNOWN, true)
    if (!vehicles.hasFlag(c, VF_HAS_GROUND)) vehicles.setFlag(c, VF_HAS_GROUND, false)
    vehicles.setFlag(c, VF_PLACED, false)
  }

  const settle = (c: Car, exact = false) => {
    const simTime = hooks.getSimTime()
    if (!exact && c.kind === 'parked' && vehicles.hasFlag(c, VF_HAS_GROUND) && c.settledAt !== undefined && simTime - c.settledAt < 0.5 && !graph.changedNear(c.x, c.z)) return
    const st = stanceOf(c.model)
    const fx = Math.cos(c.heading), fz = Math.sin(c.heading)
    const cr = c.road ?? null
    const cAlt = c.road && c.s !== undefined
      ? (c.next && c.s > c.road.len - 40 ? c.next : c.prev && c.s < 40 ? c.prev : null)
      : null
    if (!st) {
      const hl = c.model.long * 0.32
      const fx0 = c.x + fx * hl, fz0 = c.z + fz * hl
      const bx0 = c.x - fx * hl, bz0 = c.z - fz * hl
      const front = graph.wheelSurfaceAt(fx0, fz0, cr, cAlt)
      if (!Number.isFinite(front) || front <= -25) {
        markGroundUnsettled(c)
        return
      }
      const back = graph.wheelSurfaceAt(bx0, bz0, cr, cAlt)
      if (!Number.isFinite(back) || back <= -25) {
        markGroundUnsettled(c)
        return
      }
      c.y = (front + back) / 2 - 0.5
      c.pitch = Math.atan2(front - back, 2 * hl)
      c.roll = 0
      vehicles.setFlag(c, VF_GROUND_KNOWN | VF_HAS_GROUND, true)
      vehicles.setFlag(c, VF_PLACED, false)
      c.settledAt = simTime
      vehicles.syncPose(c)
      return
    }
    const rx = -fz, rz = fx
    settleGScratch.length = st.feet.length
    const g = settleGScratch
    let y0 = 0, sp = 0, sr = 0
    for (let i = 0; i < st.feet.length; i++) {
      const f = st.feet[i]
      const wx = c.x + fx * f.along + rx * f.right, wz = c.z + fz * f.along + rz * f.right
      let gi: number
      if (exact) {
        if (!graph.hasLoadedGround(wx, wz, cr, cAlt)) {
          markGroundUnsettled(c)
          return
        }
        gi = graph.roadAt(wx, wz, undefined, cr)
      } else {
        gi = graph.wheelSurfaceAt(wx, wz, cr, cAlt)
      }
      if (!Number.isFinite(gi) || gi <= -25) {
        markGroundUnsettled(c)
        return
      }
      g[i] = gi
      const h = gi + f.ride
      y0 += st.fit[i][0] * h; sp += st.fit[i][1] * h; sr += st.fit[i][2] * h
    }
    if (exact) {
      ;[y0, sp, sr] = solveStance(st, g, y0, sp, sr, 1)
      const q = turnOf(c.model, c.heading, Math.atan(sp), Math.atan(sr))
      const down = rotate(q, [0, -1, 0])
      const cosTilt = Math.max(0.2, -down[1])
      let changed = cosTilt < 0.999
      for (let i = 0; i < st.feet.length; i++) {
        const f = st.feet[i]
        const start = rotate(q, [f.lx, f.ly, f.lz])
        const sx = c.x + start[0], sy = y0 + start[1], sz = c.z + start[2]
        const estDist = Math.max(0, (sy - g[i]) / cosTilt)
        const gi = graph.roadAt(sx + down[0] * estDist, sz + down[2] * estDist, sy, cr)
        if (Number.isFinite(gi) && gi > -25 && gi !== g[i]) { g[i] = gi; changed = true }
      }
      if (changed) {
        ;[y0, sp, sr] = solveStance(st, g, y0, sp, sr, cosTilt)
      }
    }
    c.y = y0
    c.pitch = Math.atan(sp)
    c.roll = Math.atan(sr)
    vehicles.setFlag(c, VF_GROUND_KNOWN | VF_HAS_GROUND, true)
    vehicles.setFlag(c, VF_PLACED, false)
    c.settledAt = simTime
    vehicles.syncPose(c)
  }

  // ── Vehicle Display & Lamps ────────────────────────────────────────────────
  const isDarkNow = () => {
    if (o.lights) return o.lights() > 0.2
    const hourNow = ((o.hour() % 24) + 24) % 24
    return hourNow < 6.5 || hourNow > 19.2
  }

  const carLampState = (c: Car, nowSec: number): { head: number; brake: number; hazard: number } => {
    const depot = vehicleDepotOf(c.lifecycle)
    if (c.kind === 'parked' && !depot && !isDriven(c.lifecycle) && c.racer === undefined) return { head: 0, brake: 0, hazard: 0 }
    const darkNow = isDarkNow()
    const beamFlashing = !!c.beamFlash && nowSec < c.beamFlash
    if (c.model.kind === 'robotaxi') {
      const rtStuck = vehicleRtStuckOf(c.lifecycle)
      const stuck = !!rtStuck
      const hazard = stuck && (((nowSec - rtStuck.at) * 2.2) % 1) < 0.65 ? 1.0 : 0.0
      const brake = stuck ? 1.0 : depot?.phase === 'charging' ? 0.25 : c.v < 12 ? 0.85 : 0.0
      const head = darkNow ? 1.0 : 0.0
      return { head, brake, hazard }
    }
    if (beamFlashing || (c.kind === 'traffic' && (darkNow || c.v < 8))) {
      return { head: beamFlashing ? 1.8 : darkNow ? 1.0 : 0, brake: c.kind === 'traffic' && c.v < 8 ? 0.65 : 0, hazard: 0 }
    }
    if ((c.kind === 'tram' || c.kind === 'cable') && darkNow) {
      return { head: 1.0, brake: 0, hazard: 0 }
    }
    return { head: 0, brake: 0, hazard: 0 }
  }

  const hide = (c: Car) => {
    if ((c.shown || c.piece) && (c.racer !== undefined || c.emergency)) mark(BODY_SPAWN)
    streetMesh?.release(c.id)
    c.piece?.destroy(); c.piece = null; c.shown = ''; c.meshDrawn = false
    vehicles.setFlag(c, VF_PLACED, false)
    c.dome?.destroy(); c.dome = null; c.domeMode = ''
    drawn.delete(c)
  }

  const hasGroundOk = (c: Car): boolean =>
    !vehicles.hasFlag(c, VF_GROUND_KNOWN) || vehicles.hasFlag(c, VF_HAS_GROUND)

  const show = (c: Car, view: View, nowShow = hooks.getSimTime()) => {
    const thing = vehicleThingOf(c.lifecycle)
    const landing = isLanding(c.lifecycle)
    const d = Math.hypot(c.x - view.eye[0], c.y - view.eye[1], c.z - view.eye[2])
    const dFlat = Math.hypot(c.x - view.eye[0], c.z - view.eye[2])
    const isMoving = c.kind === 'traffic' || c.kind === 'tram' || c.kind === 'cable'
    const isTransit = c.kind === 'tram' || c.kind === 'cable' || c.model.kind === 'bus' || c.model.kind === 'trolley'
    // Phones prewarm the shared exteriors and reserve nearby models together in meshCars.
    if (DEVICE !== 'phone' && !isHuskModel(c.model.id) && streetMesh && c.model.heroMesh && streetMeshOn() && c.model.motor && d < STREET_MESH_DIST * 1.4 && (!thing || landing)) {
      streetMesh.warm(c.model, c.paint)
    }
    const classMax = isTransit ? TRANSIT_DRAWN : CAR_DRAWN
    const maxDraw = Math.min(isMoving ? TRAFFIC_DRAWN : DRAWN, classMax)
    let visible = false
    const was = drawn.has(c)
    if (nearEnough(d, maxDraw, was) && (!isMoving || (nearEnough(dFlat, TRAFFIC_DRAWN, was) && hasGroundOk(c))) && (!thing || landing)) {
      const dx = c.x - view.eye[0], dy = c.y - view.eye[1], dz = c.z - view.eye[2]
      const ahead = dx * view.forward[0] + dy * view.forward[1] + dz * view.forward[2]
      const side = Math.hypot(dx - view.forward[0] * ahead, dy - view.forward[1] * ahead, dz - view.forward[2] * ahead)
      if (ahead > -c.model.long && side < (ahead + c.model.long) * view.tanHalf * 1.9 + c.model.long) {
        visible = true
      }
    }
    if (!visible) { hide(c); return }
    if (c.kind === 'parked' && !landing && c.shown === 'mesh' && vehicles.hasFlag(c, VF_PLACED) && c.model.kind !== 'robotaxi' && !c.beamFlash) return
    // Zero voxel cars ever (#1612): never create voxel `pieces.add(...)` car bodies; record pose & lamp state
    // directly on `Car` so `huskStreet` (full HSK1 or preloaded LOD2/LOD3 fleet) and `streetMesh` draw clean polygon meshes.
    if (c.shown !== 'mesh') {
      c.piece?.destroy(); c.piece = null
      c.shown = 'mesh'
      drawn.add(c)
    }
    const q = turnOf(c.model, c.heading, c.pitch, c.roll ?? 0)
    if (c.rot) { c.rot[0] = q[0]; c.rot[1] = q[1]; c.rot[2] = q[2]; c.rot[3] = q[3] } else { c.rot = q }
    const ls = carLampState(c, nowShow)
    const revOrHazard = c.model.kind === 'robotaxi' ? -ls.hazard : 0
    if (c.lamps) {
      c.lamps[0] = ls.brake; c.lamps[1] = revOrHazard; c.lamps[2] = ls.head; c.lamps[3] = c.model.front + 1
    } else {
      c.lamps = [ls.brake, revOrHazard, ls.head, c.model.front + 1]
    }
    vehicles.setFlag(c, VF_PLACED, true)
    if (c.beamFlash && nowShow >= c.beamFlash) c.beamFlash = undefined
  }

  const EMPTY_HIDE: readonly Piece[] = Object.freeze([])
  const FLEET_FRONT_ZERO = { front: 0 as const }
  const archetypeCache = new WeakMap<Model, FleetArchetypeId>()
  const archetypeOf = (m: Model): FleetArchetypeId => {
    let arch = archetypeCache.get(m)
    if (!arch) {
      arch = archetypeForModel(m.id, m.kind)
      archetypeCache.set(m, arch)
    }
    return arch
  }
  const paintOverrideCache = new Map<string, HuskPaintOverride | null>()
  const paintOverrideOf = (m: Model, paint: number): HuskPaintOverride | null => {
    const key = `${m.id}/${paint}`
    let hit = paintOverrideCache.get(key)
    if (hit !== undefined) return hit
    hit = carPaintOverrideFor(m, paint)
    paintOverrideCache.set(key, hit)
    return hit
  }
  // Precomputed front-axis yaw quaternion (`+x`-forward -> model's `front`) and its inverse for living fleet cars with `front !== 0`.
  const FRONT_Q: readonly (readonly [number, number, number, number])[] = [
    turnOf({ front: 0 }, 0, 0, 0),
    turnOf({ front: 1 }, 0, 0, 0),
    turnOf({ front: 2 }, 0, 0, 0),
    turnOf({ front: 3 }, 0, 0, 0),
  ]
  const FRONT_Q_INV: readonly (readonly [number, number, number, number])[] = FRONT_Q.map(([x, y, z, w]) => [-x, -y, -z, w])

  const meshShown: StreetMeshCar[] = []
  const meshWheelList: WheelVehicle[] = []
  const huskWheelLookCache = new WeakMap<Model, { wheelId: string; look: NonNullable<Motor['wheels']> }>()
  const streetHuskWheelLook = (m: Model, motor: Motor, husk: NonNullable<ReturnType<typeof huskStreet>>) => {
    if (motor.wheels?.wheelId) return motor.wheels
    const wid = husk.wheelIdOf?.(m.id)
    if (!wid) return motor.wheels
    const hit = huskWheelLookCache.get(m)
    if (hit && hit.wheelId === wid) return hit.look
    const look = { ...(motor.wheels ?? {}), wheelId: wid }
    huskWheelLookCache.set(m, { wheelId: wid, look })
    return look
  }

  // One slot buys every instance of a model. Give an already drawn skin the same
  // margin as the range cutoff so nearly equidistant cars don't swap every frame.
  const nearest = new Map<Model, number>()
  const ranked: Model[] = []
  const byDistance = (a: Model, b: Model) => nearest.get(a)! - nearest.get(b)!
  const phoneModels = (view: View, mesh: NonNullable<typeof streetMesh>) => {
    nearest.clear()
    ranked.length = 0
    for (const c of drawn) {
      const m = c.model
      if (!m.motor || !m.heroMesh || isHuskModel(m.id)) continue
      const d = Math.hypot(c.x - view.eye[0], c.y - view.eye[1], c.z - view.eye[2])
      if (!streetMeshWanted(true, d, STREET_MESH_CONSTRAINED_DIST, !!c.meshDrawn)) continue
      const score = c.meshDrawn ? d / STREET_MESH_HYSTERESIS : d
      const prev = nearest.get(m)
      if (prev === undefined) ranked.push(m)
      if (prev === undefined || score < prev) nearest.set(m, score)
    }
    ranked.sort(byDistance)
    // Reserve all models on approach, a full close-view radius before the pass.
    let nearCount = 0
    while (nearCount < ranked.length && nearest.get(ranked[nearCount])! <= 2 * NEAR_CAR_CELLS) nearCount++
    return mesh.prioritize(ranked, nearCount)
  }

  const meshCars = (view: View): readonly StreetMeshCar[] => {
    meshShown.length = 0
    meshWheelList.length = 0
    const mesh = streetMesh
    const meshOn = streetMeshOn()
    const husk = huskStreet()
    const meshMaxDist = DEVICE === 'phone' ? STREET_MESH_CONSTRAINED_DIST : STREET_MESH_DIST
    const selected = DEVICE === 'phone' && meshOn && mesh ? phoneModels(view, mesh) : undefined
    for (const c of drawn) {
      const m = c.model, motor = m.motor
      const rot = c.rot ?? turnOf(m, c.heading, c.pitch, c.roll ?? 0)
      if (husk && husk.names.includes(m.id)) {
        if (mesh) mesh.release(c.id)
        c.meshDrawn = false
        const fullReady = husk.hasFullPackReady ? husk.hasFullPackReady(m.id) : true
        c.drawnAs = fullReady ? 'full' : husk.fleetLod2Ready ? 'fleet' : 'none'
        // The fleet fallback of a bus or tram has its wheels modelled in. Its full pack leaves them to this pass.
        const roll = fullReady ? rollingModel(m) : m, drive = roll.motor
        if (drive && (fullReady || husk.fleetLod2Ready)) {
          const profile = huskWheelsOf(roll)
          meshWheelList.push({
            id: STREET_WHEEL_ID + c.id, pos: [c.x, c.y, c.z], rot, size: roll.size, low: [0, 0, 0], bornLow: [0, 0, 0],
            bornCom: [roll.size[0] / 2, 0, roll.size[2] / 2], front: drive.front, steerLimit: drive.steer, topSpeed: drive.top, feet: drive.feet,
            look: fullReady ? streetHuskWheelLook(roll, drive, husk) : drive.wheels, hasFine: true, ...(profile ? { profile } : {}),
          })
        }
        continue
      }
      const d = Math.hypot(c.x - view.eye[0], c.y - view.eye[1], c.z - view.eye[2])
      if (mesh && meshOn && motor && m.heroMesh) {
        const wantMesh = (!selected || selected.has(m)) && streetMeshWanted(true, d, meshMaxDist, !!c.meshDrawn)
        if (!selected && !wantMesh && d < meshMaxDist * 1.4) mesh.warm(m, c.paint)
        const type = wantMesh ? mesh.type(m, c.paint) : undefined
        const isParked = c.kind === 'parked' && !isDriven(c.lifecycle) && c.racer === undefined
        const sirenOn = vehicles.hasFlag(c, VF_SIREN_ACTIVE)
        const pose = type && wantMesh
          ? mesh.pose(c.id, m, c.paint, [c.x, c.y, c.z], rot, c.lamps, { parked: isParked, strobes: !!(c.emergency && sirenOn), doorFL: c.doorFL })
          : undefined
        c.meshDrawn = !!pose
        if (pose && type) {
          c.drawnAs = 'full'
          meshShown.push(pose)
          meshWheelList.push({
            id: STREET_WHEEL_ID + c.id, pos: [c.x, c.y, c.z], rot, size: m.size, low: [0, 0, 0], bornLow: [0, 0, 0],
            bornCom: [m.size[0] / 2, 0, m.size[2] / 2], front: motor.front, steerLimit: motor.steer, topSpeed: motor.top, feet: motor.feet,
            look: motor.wheels, hasFine: true, ...(type.wheels ? { profile: type.wheels } : {}),
          })
          continue
        }
        if ((!wantMesh && DEVICE === 'phone') || d > meshMaxDist * 1.35) mesh.release(c.id)
      } else {
        if (c.meshDrawn) c.meshDrawn = false
        if (mesh && !meshOn) mesh.release(c.id)
      }
      c.drawnAs = husk?.fleetLod2Ready ? 'fleet' : 'none'
      // Preloaded LOD2/LOD3 polygon fleet cars keep real 3D wheels for every motorized vehicle (#1612).
      if (motor && husk?.fleetLod2Ready) {
        const profile = huskWheelsOf(m)
        meshWheelList.push({
          id: STREET_WHEEL_ID + c.id, pos: [c.x, c.y, c.z], rot, size: m.size, low: [0, 0, 0], bornLow: [0, 0, 0],
          bornCom: [m.size[0] / 2, 0, m.size[2] / 2], front: motor.front, steerLimit: motor.steer, topSpeed: motor.top, feet: motor.feet,
          look: motor.wheels, hasFine: true, ...(profile ? { profile } : {}),
        })
      }
    }
    return meshShown
  }

  // Per-frame fleet LOD2 bucket cache: populated in ONE scan of `living` + `drawn` on the first `fleet:*` call
  // per `collectAll` pass (invalidated on `fleet:saloon` or when the bucket map is cleared), avoiding 12x scans.
  const fleetBuckets = new Map<string, HuskCarPose[]>()
  const summonedIds = new Set<string>()
  let fleetBucketsEpoch = -1
  let fleetBucketsSeen = new Set<string>()
  const fillFleetBuckets = (husk: ReturnType<typeof huskStreet>) => {
    for (const list of fleetBuckets.values()) list.length = 0
    fleetBucketsSeen.clear()
    const bucketFor = (arch: string): HuskCarPose[] => {
      let b = fleetBuckets.get(arch)
      if (!b) { b = []; fleetBuckets.set(arch, b) }
      return b
    }
    for (const c of hooks.getLivingCars()) {
      const t = vehicleThingOf(c.lifecycle)
      if (!t?.alive) continue
      if (husk?.hasFullPackReady?.(c.model.id)) { c.drawnAs = 'full'; continue }
      const {
        body, worn, partMask, shatteredGlass, planes, coarseLive, carved,
        panelHealth, detachedPanels, wheelHealth, detachedWheels, tirePressure, tireShredded, hullCrush, front, wrecked, speedMps, grounded,
      } = o.alive.pieces(t)
      // A living car wears its exterior on a separate piece. Giving that piece to the fleet hides the loaded skin.
      if (!body) { c.drawnAs = 'none'; continue }
      if (c.meshDrawn || body.hero || worn[0]?.hero) { c.drawnAs = 'full'; continue }
      if (!isSculptedCarId(c.model.id, husk?.sculptedModels) && carved && !coarseLive && !(planes?.length)) { c.drawnAs = 'carved'; continue }
      c.drawnAs = 'fleet'
      const b = body.born
      const hideList = worn.length ? (worn.includes(body) ? worn : [...worn, body]) : [body]
      const doorFL = t.doorFL ?? c.doorFL ?? 0
      const doorFR = t.doorFR ?? c.doorFR ?? 0
      const fIdx = c.model.front & 3
      const rawOff: [number, number, number] = [b.low[0] - t.low[0] + b.com[0], b.low[1] - t.low[1] + b.com[1], b.low[2] - t.low[2] + b.com[2]]
      let rot = body.rot
      let off: [number, number, number] = rawOff
      if (fIdx !== 0) {
        // Fleet LOD2 meshes always face +x (`front === 0`): strip model front yaw from `body.rot` and remap `off` into +x frame.
        rot = mulQ(body.rot, FRONT_Q_INV[fIdx])
        const delta = rotate(FRONT_Q[fIdx], [c.model.size[0] / 2 - rawOff[0], -rawOff[1], c.model.size[2] / 2 - rawOff[2]])
        off = [c.model.size[0] / 2 - delta[0], -delta[1], c.model.size[2] / 2 - delta[2]]
      }
      bucketFor(archetypeOf(c.model)).push({
        key: t.id, cabinSeed: c.seed, pos: body.pos, rot, size: c.model.size, hide: hideList, lamps: body.lamps,
        off,
        paint: paintOverrideOf(c.model, c.paint),
        ...(partMask !== undefined ? { partMask } : {}),
        ...(shatteredGlass ? { shatteredGlass } : {}),
        ...(planes?.length ? { planes } : {}),
        ...(coarseLive ? { coarseLive } : {}),
        ...(carved ? { carved } : {}),
        ...(doorFL > 0 ? { doorFL } : {}),
        ...(doorFR > 0 ? { doorFR } : {}),
        ...(panelHealth ? { panelHealth } : {}),
        ...(detachedPanels !== undefined ? { detachedPanels } : {}),
        ...(wheelHealth ? { wheelHealth } : {}),
        ...(detachedWheels !== undefined ? { detachedWheels } : {}),
        ...(tirePressure ? { tirePressure } : {}),
        ...(tireShredded !== undefined ? { tireShredded } : {}),
        ...(hullCrush ? { hullCrush } : {}),
        ...(front !== undefined ? { front } : {}),
        ...(wrecked ? { wrecked } : {}),
        ...(speedMps !== undefined ? { speedMps } : {}),
        ...(grounded !== undefined ? { grounded } : {}),
      })
    }
    // A summoned or saved car waits for its pack as the same polygon car, not as its 10 cm cells.
    summonedIds.clear()
    for (const t of o.alive.things) {
      if (!t.alive) continue
      const sid = t.husk?.id ?? (isSculptedCarId(t.modelId, husk?.sculptedModels) ? t.modelId : undefined)
      if (sid && !husk?.hasFullPackReady?.(sid)) summonedIds.add(sid)
    }
    for (const id of summonedIds) {
      const kind = library.find((c) => c.id === id)?.kind
      // No fleet shape stands for these two.
      if (kind === 'kart' || kind === 'scooter') continue
      const bucket = bucketFor(archetypeForModel(id, kind))
      const start = bucket.length
      o.alive.huskCars(id, bucket)
      const fullModel = ready.get(id)
      const fallbackPaint = fullModel ? paintOverrideOf(fullModel, -1) : carPaintOverrideFor({ id, kind }, -1)
      if (fallbackPaint) {
        for (let i = start; i < bucket.length; i++) {
          if (bucket[i].paint == null) bucket[i] = { ...bucket[i], paint: fallbackPaint }
        }
      }
    }
    for (const c of drawn) {
      const thing = vehicleThingOf(c.lifecycle)
      if (thing?.alive || c.meshDrawn) continue
      if (husk?.hasFullPackReady?.(c.model.id)) continue
      // Preloaded fleet LOD2/LOD3 meshes always face +x (`front === 0`).
      const rot = c.model.front === 0
        ? (c.rot ?? turnOf(FLEET_FRONT_ZERO, c.heading, c.pitch, c.roll ?? 0))
        : turnOf(FLEET_FRONT_ZERO, c.heading, c.pitch, c.roll ?? 0)
      bucketFor(archetypeOf(c.model)).push({
        key: -1 - c.id, cabinSeed: c.seed, pos: [c.x, c.y, c.z], rot, size: c.model.size, hide: EMPTY_HIDE, lamps: c.lamps,
        off: [c.model.size[0] / 2, 0, c.model.size[2] / 2],
        paint: paintOverrideOf(c.model, c.paint),
        ...(c.doorFL && c.doorFL > 0 ? { doorFL: c.doorFL } : {}),
        ...(c.doorFR && c.doorFR > 0 ? { doorFR: c.doorFR } : {}),
      })
    }
  }

  /** A street car's own paint over its pack. A car in its factory paint, or in a livery, keeps the pack's colours. */
  const coatOf = (c: Car): { paint?: HuskPaintOverride } => {
    const paint = c.paint >= 0 && c.model.variants[c.paint]?.name !== policeLiveryName(c.model) ? paintOverrideOf(c.model, c.paint) : null
    return paint ? { paint } : {}
  }

  /** Whether a car's warning lamps are on: its body says once it has one (a driver, a crash and an escape switch them), and its siren before that. */
  const strobesOn = (c: Car): boolean => {
    const t = vehicleThingOf(c.lifecycle)
    return t?.alive ? !!t.strobes : !!c.emergency && vehicles.hasFlag(c, VF_SIREN_ACTIVE)
  }
  /** The light bar of a marked car. The street throws its light too (`lights`), by the same word, clock and seed, whoever drives. */
  const strobeOf = (c: Car): { strobe?: readonly [number, number] } =>
    c.model.id === MARKED_PATROL ? { strobe: strobesOn(c) ? emergencyPulse('police', hooks.getSimTime(), c.seed) : [0, 0] } : {}

  const huskCars = (id: string, out: HuskCarPose[]): HuskCarPose[] => {
    out.length = 0
    const husk = huskStreet()
    if (isFleetLod2SlotName(id)) {
      const arch = id.slice(FLEET_LOD2_SLOT_PREFIX.length)
      // Rebuild buckets once per collectAll pass (whenever the first/repeated archetype is queried).
      if (fleetBucketsEpoch < 0 || fleetBucketsSeen.has(arch)) {
        fleetBucketsEpoch++
        fillFleetBuckets(husk)
      }
      fleetBucketsSeen.add(arch)
      const list = fleetBuckets.get(arch)
      if (list) for (let i = 0; i < list.length; i++) out.push(list[i])
      return out
    }
    if (husk?.hasFullPackReady && !husk.hasFullPackReady(id)) return out
    const isSculpted = isSculptedCarId(id, husk?.sculptedModels)
    for (const c of hooks.getLivingCars()) {
      const t = vehicleThingOf(c.lifecycle)
      if (c.model.id !== id || !t?.alive) continue
      const {
        body, worn, partMask, shatteredGlass, planes, coarseLive, carved,
        panelHealth, detachedPanels, wheelHealth, detachedWheels, tirePressure, tireShredded, hullCrush, front, wrecked, speedMps, grounded,
      } = o.alive.pieces(t)
      if (!body) continue
      // Sculpted cars stay on their sculpted mesh renderer through ALL damage states (zero voxel pop-back, #2166).
      if (!isSculpted && carved && !coarseLive && !(planes?.length)) continue
      const b = body.born
      const hideList = worn.length ? (worn.includes(body) ? worn : [...worn, body]) : [body]
      const doorFL = t.doorFL ?? c.doorFL ?? 0
      const doorFR = t.doorFR ?? c.doorFR ?? 0
      out.push({
        key: t.id, cabinSeed: c.seed, pos: body.pos, rot: body.rot, size: c.model.size, hide: hideList, lamps: body.lamps,
        ...coatOf(c),
        ...strobeOf(c),
        off: [b.low[0] - t.low[0] + b.com[0], b.low[1] - t.low[1] + b.com[1], b.low[2] - t.low[2] + b.com[2]],
        ...(partMask !== undefined ? { partMask } : {}),
        ...(shatteredGlass ? { shatteredGlass } : {}),
        ...(planes?.length ? { planes } : {}),
        ...(coarseLive ? { coarseLive } : {}),
        ...(carved ? { carved } : {}),
        ...(doorFL > 0 ? { doorFL } : {}),
        ...(doorFR > 0 ? { doorFR } : {}),
        ...(panelHealth ? { panelHealth } : {}),
        ...(detachedPanels !== undefined ? { detachedPanels } : {}),
        ...(wheelHealth ? { wheelHealth } : {}),
        ...(detachedWheels !== undefined ? { detachedWheels } : {}),
        ...(tirePressure ? { tirePressure } : {}),
        ...(tireShredded !== undefined ? { tireShredded } : {}),
        ...(hullCrush ? { hullCrush } : {}),
        ...(front !== undefined ? { front } : {}),
        ...(wrecked ? { wrecked } : {}),
        ...(speedMps !== undefined ? { speedMps } : {}),
        ...(grounded !== undefined ? { grounded } : {}),
      })
    }
    for (const c of drawn) {
      const thing = vehicleThingOf(c.lifecycle)
      if (c.model.id !== id || thing?.alive) continue
      const rot = c.rot ?? turnOf(c.model, c.heading, c.pitch, c.roll ?? 0)
      out.push({
        key: -1 - c.id, cabinSeed: c.seed, pos: [c.x, c.y, c.z], rot, size: c.model.size, hide: EMPTY_HIDE, lamps: c.lamps,
        off: [c.model.size[0] / 2, 0, c.model.size[2] / 2],
        ...coatOf(c),
        ...strobeOf(c),
        ...(c.doorFL && c.doorFL > 0 ? { doorFL: c.doorFL } : {}),
        ...(c.doorFR && c.doorFR > 0 ? { doorFR: c.doorFR } : {}),
      })
    }
    return out
  }

  /** Whether a model ships its own detailed exterior (an HMS1 street mesh or an HSK1 pack); without one it only ever draws the fleet. */
  const hasDetailedExterior = (m: Model): boolean => ownsDetailedExterior(m) || isHuskModel(m.id)
  /** Cars within `r` cells of `eye` (default 30 m), nearest first, with what drew each on the last frame (#1679). */
  const nearCars = (eye: readonly number[], r = NEAR_CAR_CELLS): NearCarFact[] => {
    const out: NearCarFact[] = []
    const add = (c: Car, living: boolean) => {
      const d = Math.hypot(c.x - eye[0], c.y - eye[1], c.z - eye[2])
      if (!(d < r)) return
      out.push({ model: c.model.name ?? c.model.id, m: Math.round(d / 10), as: c.drawnAs ?? 'none', living, asset: hasDetailedExterior(c.model) })
    }
    for (const c of hooks.getLivingCars()) if (vehicleThingOf(c.lifecycle)?.alive) add(c, true)
    for (const c of drawn) if (!vehicleThingOf(c.lifecycle)?.alive) add(c, false)
    out.sort((a, b) => a.m - b.m)
    if (out.length > 12) out.length = 12
    return out
  }

  /** The mesh models traffic draws from now (#1861). Null while the fleet is small enough for all of them to stay loaded. */
  const castNow = (): readonly string[] | null => {
    // (The marked patrol car is no part of it: traffic never draws it, and a pursuit asks for its own.)
    const ids = library.filter((c) => { const m = ready.get(c.id); return c.kind === 'car' && hasMeshPack(m) && !onlyPolice(m!) }).map((c) => c.id)
    const size = STREET_CAST[DEVICE === 'phone' ? 'phone' : 'desktop']
    return ids.length > size ? streetCast(ids, size, (o.clock?.() ?? hooks.getSimTime()) * 1000) : null
  }
  let castKept: ReadonlySet<string> | null = null, castAt = -Infinity
  /** Whether traffic may spawn this model. Cars already out stay out, whatever the cast does. */
  const inCast = (m: Model): boolean => {
    const t = performance.now()
    if (t - castAt > 1000) { castAt = t; const c = castNow(); castKept = c && new Set(c) }
    return !castKept || !hasMeshPack(m) || castKept.has(m.id)
  }
  /** Each model's nearest need in cells, for the pack residency (husk-residency.ts): cars on the street, then the cast. */
  const huskNeeds = (eye: readonly number[], out: Map<string, number>) => {
    const need = (id: string, d: number) => { if (d < (out.get(id) ?? Infinity)) out.set(id, d) }
    const at = (c: Car) => need(c.model.id, Math.hypot(c.x - eye[0], c.y - eye[1], c.z - eye[2]))
    for (const c of hooks.getLivingCars()) {
      const t = vehicleThingOf(c.lifecycle)
      if (t?.alive && t === o.alive.riding) need(c.model.id, NEED_RIDDEN)
      else if (t?.alive) at(c)
    }
    for (const c of drawn) at(c)
    const cast = castNow()
    cast?.forEach((id, i) => need(id, NEED_CAST + i))
    if (!cast) for (const c of library) if (hasMeshPack(ready.get(c.id))) need(c.id, NEED_CAST)
  }

  const maybeTrimPhoneFineKept = (nowMs: number) => {
    if (DEVICE === 'phone' && fineKept.size > 0 && nowMs - lastFineTrimAt >= 2000) {
      lastFineTrimAt = nowMs
      trimIdleFineKept(nowMs)
    }
  }

  return {
    models,
    ready,
    get library() { return library },
    patrolCar,
    policeModel,
    strobesOn,
    serviceById,
    robotaxiModels,
    serviceOf,
    lidarBorn,
    askCars,
    model,
    lods,
    wakeParts,
    drawn,
    faces,
    carvedProfiles,
    fineKept,
    fineKeptSync,
    askedAhead,
    preFallbackKeys,
    KITS_ON,
    fineKeptCap,
    streetMesh,
    get asking() { return asking },
    isHuskModel,
    ownWheelsOf,
    huskWheelsOf,
    paletteOf,
    bodyPaletteOf,
    wakesCoarseHero,
    bornOf,
    fineCells,
    prewarm,
    warmKits,
    trimFaces,
    trimIdleFineKept,
    trimEvictedFineKept,
    settle,
    show,
    hide,
    carLampState,
    hasGroundOk,
    meshCars,
    meshWheels: () => meshWheelList,
    huskCars,
    huskNeeds,
    inCast,
    nearCars,
    hasDetailedExterior,
    maybeTrimPhoneFineKept,
  }
}

export type StreetModelsRender = ReturnType<typeof createModelsRender>
