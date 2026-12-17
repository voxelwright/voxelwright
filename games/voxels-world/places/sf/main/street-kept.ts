// Local realm kept-car spawning, street life (traffic, robotaxis, junctions),
// neighborhood places/signs, and billboards/signboards extracted from `engine/page/main.ts` (#450, #584, #711).
import { behind, headway } from './behind-loader.ts'
import { offscreen, pace, type Gpu } from '../../../../../engine/probe/gpu.ts'
import { introPlant } from '../intro/plant.ts'
import { bayFile, holds, ON as BAY_ON, placesData, shareCore, STREAM, WASM_SHARED_QUERY } from '../../../../../engine/page/bay.ts'
import { names as streets } from '../bay.ts'
import { boardsHere, planesHere } from '../../../../../engine/page/boards-gate.ts'
import type { Crumbs } from '../../../../../engine/page/crumbs.ts'
import type { Edit } from '../../../../../engine/page/edits.ts'
import type { Explore } from '../../../../../engine/page/explore.ts'
import type { Far } from '../../../../../engine/page/far.ts'
import type { EngineFrame } from '../../../../../engine/page/feature-registry.ts'
import type { PoliceFeature } from '../features/police.ts'
import type { RacingFeature } from '../../../../../engine/page/features/racing.ts'
import type { First } from '../../../../../engine/page/first.ts'
import { footGroundAt } from '../../../../../engine/page/foot-ground.ts'
import type { HeroRenderer } from '../../../../../engine/page/hero-mesh.ts'
import type { VehicleHero } from '../../../../../engine/page/hero-vehicle.ts'
import { tell } from '../../../../../engine/page/host.ts'
import type { Hud } from '../../../../../engine/page/hud.ts'
import type { Input } from '../../../../../engine/page/input.ts'
import type { SharedLent } from '../../../../../engine/page/lent.ts'
import type { Link } from '../../../../../engine/page/link.ts'
import type { Living, Making, Thing } from '../../../../../engine/page/living.ts'
import { LOCAL, PUBLIC_RELEASE } from '../../../../../engine/page/local.ts'
import { onForecourt } from '../auto-stores.ts'
import type { Marcher, View } from '../../../../../engine/page/march.ts'
import type { Ask } from '../../../../../engine/page/mover.ts'
import type { Neighborhood, PlacesPayload } from '../../../src/neighborhood.ts'
import type { People, Person } from '../../../../../engine/page/people.ts'
import type { Me } from '../../../../../engine/page/person.ts'
import type { detailImage as detailImageFn, Pieces } from '../../../../../engine/page/pieces.ts'
import type { Passes } from '../../../../../engine/page/plugins.ts'
import type { Puffs } from '../../../../../engine/page/puffs.ts'
import type { Pose } from '../../../../../engine/page/realms.ts'
import type { Recorder } from '../../../../../engine/page/recorder.ts'
import type { Shock } from '../../../../../engine/page/residents.ts'
import { hexToPaint } from '../../../../../engine/page/paint.ts'
import type { RobotaxiModel } from '../../../../../engine/page/robotaxi.ts'
import type { CarKind } from '../../../../../engine/page/save.ts'
import type { Signs } from '../../../../../engine/page/signs.ts'
import type { Placements } from '../../../../../engine/page/placements.ts'
import type { Patch } from '../../../../../engine/page/sound/patch.ts'
import type { hearing as rawHearingFn } from '../../../../../engine/page/sound/world.ts'
import type { Street } from '../../../../../engine/page/street-api.ts'
import type { CarEntryTarget } from '../../../../../engine/page/car-entry.ts'
import type { Born } from '../../../../../engine/page/told.ts'
import { SIDE, type World } from '../../../../../engine/page/world.ts'
import type { PlaceManifest } from '../../../../../engine/runtime/place-manifest.ts'
import type { CompatHarness } from './compat-global.ts'
import type { FaceAnswer } from './smoother.ts'
import { FINE, M, POLISHED_BIT, type Core, type Signboards } from '../../../../../engine/page/main/types.ts'

declare global { var VW_LANDING: boolean | undefined }

/** Run-length encoded voxel palette and base64 LEB128 runs (`sf/kept.mjs`). */
export type Runs = { palette: number[]; runs: string; roles?: string[] }

/** Fine voxel look entry on a kept record (`sf/kept.mjs`). */
export type KeptLook = Runs & { size: [number, number, number]; per: number; low: [number, number, number]; surface?: string }

/** A kept thing as `sf/kept.mjs` writes it: its body's cells and each part of its look as a palette and runs. */
export type Kept = Omit<Making, 'low' | 'cells' | 'fine' | 'husk' | 'ownWheels'> & {
  wheelProfile?: unknown
  husk?: Making['husk'] | { desktop: unknown; phone?: unknown; wheel?: unknown }
  /** The body, motor and cabin of a route vehicle (bus, tram) when a player drives one. */
  drive?: Omit<Kept, 'drive'>
  body: Runs
  detail?: { png: string }
  fine?: KeptLook[]
  looks?: KeptLook[]
  heroMesh?: VehicleHero['descriptor']
  heroCharts?: VehicleHero['charts']
  heroRestBox?: VehicleHero['restBox']
  mechanical?: unknown
  heroWheels?: unknown
  heroSubMeshes?: unknown
  heroCockpit?: unknown
  heroLod1?: VehicleHero['lod1']
  heroLod1Charts?: VehicleHero['lod1Charts']
}

export interface SignPassesResult {
  world: number
  withSigns: number
  size: [number, number]
}

export interface StreetKeptDeps {
  loadStreet(): Promise<{ street(options: import('../../../../../engine/page/street-api.ts').StreetOptions): Street }>
  readonly onPlayerCollision: (speed: number, at: readonly number[], inVehicle: boolean) => void
  readonly query: URLSearchParams
  readonly far: Link | null
  readonly core: Core
  readonly getInner: () => Core
  readonly device: GPUDevice
  readonly gpu: Gpu
  readonly canvas: HTMLCanvasElement
  readonly world: World
  readonly march: Marcher
  readonly farModel: Far
  readonly pluginDraws: Passes
  readonly controls: Input
  readonly over: Hud
  readonly pose: Pose
  readonly began: Pose
  readonly view: () => View
  readonly eyeFine: (at: readonly [number, number, number]) => readonly [number, number, number]
  readonly first: First | null
  readonly firstEye: () => { at: readonly number[]; yaw: number; pitch: number; fov: number }
  readonly enter: (host: boolean) => void
  readonly seen: { readonly near: number }
  readonly arrivalAsked: boolean
  readonly stageWorkbench: boolean
  readonly garagesWanted: boolean
  readonly localRagdolls: boolean
  readonly isBeforeGarageDoor: (xM: number, zM: number, reach?: number, width?: number) => boolean
  readonly alive: Living
  readonly me: Me
  readonly falling: Pieces
  readonly debris: Crumbs
  readonly smoke: Puffs
  readonly folk: People
  readonly observeNpcFolk: (src: (v: View, s: number) => readonly Person[], outdoorOnly?: boolean) => (v: View, s: number) => readonly Person[]
  readonly folkClock: { now(): number }
  readonly shocks: readonly Shock[]
  readonly takenOff: Set<number>
  readonly shotFolkSeeds: Set<number>
  readonly limp: ReadonlyMap<number, unknown>
  readonly cuts: readonly { at: readonly [number, number, number]; radius: number }[]
  readonly inTheWay: () => readonly (readonly [number, number, number])[]
  readonly lookFaces: WeakMap<Uint16Array, Map<string, Born>>
  readonly facePool: SharedLent | null
  readonly loadHeroRenderer: (mode?: 'warm') => Promise<HeroRenderer>
  readonly askSmoother: (msg: Record<string, unknown>, timeoutMs?: number, transfer?: Transferable[]) => Promise<FaceAnswer>
  readonly prebakeLook: (kinds: Uint16Array, size: readonly [number, number, number], smooth: boolean, surface?: string) => Promise<Born>
  readonly detailImage: typeof detailImageFn
  readonly wornLooks: typeof import('../../../../../engine/page/living.ts').wornLooks
  readonly fleetModels: Readonly<Record<string, string>>
  readonly signs: Signs
  readonly engineFrame: Pick<EngineFrame, 'eyeVelocity'>
  readonly ensurePlacesPayload: () => Promise<PlacesPayload | null>
  readonly nearPicture: Promise<void>
  readonly afterNearPaint: Promise<void>
  readonly afterDissolve: Promise<void>
  readonly storefrontPlacement: NonNullable<import('../../../src/neighborhood.ts').NeighborhoodOptions['placementFor']>
  readonly getHour: () => number | null
  readonly getSoloSimTime: () => number
  readonly getFov: () => number
  readonly setFov: (v: number) => void
  readonly getWay: () => Explore | null
  readonly getHeard: () => number
  readonly getFlags: () => number
  readonly setPaused: (on: boolean) => void
  readonly isLanding: () => boolean
  readonly isPodiumActive: () => boolean
  readonly isResetting: () => boolean
  readonly getSetDownGen: () => number
  readonly nextSetDownGen: () => number
  readonly getTelemetry: () => Recorder | null
  readonly getEars: () => ReturnType<typeof rawHearingFn> | null
  readonly getRacing: () => RacingFeature | null
  readonly getPoliceFeat: () => PoliceFeature | null
  readonly getHeroVehicleMod: () => typeof import('../../../../../engine/page/hero-vehicle.ts') | null
  readonly setHeroVehicleMod: (mod: typeof import('../../../../../engine/page/hero-vehicle.ts')) => void
  readonly markGrassNeedsRefresh: () => void
  readonly put: () => void
  readonly change: (edit: Edit, farToo?: boolean) => void
  readonly mover: { postMessage(ask: Ask): void }
  readonly onEnterStreet?: (target: CarEntryTarget) => boolean
  readonly suppressEnter?: () => boolean
  readonly place?: PlaceManifest | null
  readonly compat?: CompatHarness
}

export interface StreetKeptController {
  readonly streetLife: Street | null
  readonly neighborhood: Neighborhood | null
  readonly neighborhoodReady: Promise<void>
  readonly signboards: Signboards | null
  readonly placements: Placements | null
  readonly boardsWanted: boolean
  readonly boardsPromise: Promise<Signboards | null>
  readonly carKinds: WeakMap<Thing, CarKind>
  streetMeshOn(): boolean
  setStreetMesh(on: boolean): void
  decodeKept(file: string, m: Kept, paint?: number, matte?: boolean, respray?: { hex?: string | null; finish?: number | null }): Promise<Omit<Making, 'low'>>
  kerbside(x: number, z: number, size: readonly [number, number, number]): Promise<[number, number, number] | null>
  kerbSpotOf(k: { file: string; at: readonly [number, number, number] }, size: readonly [number, number, number]): Promise<[number, number, number] | null>
  nextFrame(): Promise<void>
  setDown(gen?: number): Promise<(Thing | null)[]>
  /** Awaits street-life init, prewarms shared traffic assets + spawn-area roads/cars, and waits for `life.ready` (#1611). */
  ensureStreetReady(x: number, z: number): Promise<boolean>
  /** Ensures initial kept cars are placed behind the loader without duplicating the post-`nearPicture` timer (#1611). */
  ensureKeptReady(): Promise<boolean>
  loadSignboards(): Promise<Signboards | null>
  signPasses(rounds?: number): Promise<SignPassesResult>
  /** Recreates the neighborhood storefront/sign/plaza renderer on a replacement GPUDevice after `device.lost` recovery (#1495). */
  recreateNeighborhood(next: {
    readonly device: GPUDevice
    readonly format: GPUTextureFormat
    readonly pieces: Pieces
    readonly march: Marcher
    readonly world: World
    readonly folk: People | null
  }): Promise<Neighborhood | null>
}

const EMPTY_PEOPLE: readonly Person[] = []

/**
 * Wires kept-vehicle decoding and kerbside spawning, street life (traffic, robotaxis, junctions),
 * neighborhood storefronts/plazas, and billboards/signboards for the local realm.
 */
export function createStreetAndKept(deps: StreetKeptDeps): StreetKeptController {
  const {
    query, far, core, device, gpu, canvas, world, march, farModel, pluginDraws,
    controls, over, pose, began, view, eyeFine, first, firstEye, enter, seen,
    arrivalAsked, stageWorkbench, garagesWanted, localRagdolls, isBeforeGarageDoor,
    alive, me, falling, debris, smoke, folk, observeNpcFolk, folkClock, shocks,
    takenOff, shotFolkSeeds, limp, cuts, inTheWay, lookFaces, facePool,
    loadHeroRenderer, askSmoother, prebakeLook, detailImage, wornLooks, fleetModels,
    signs, engineFrame, ensurePlacesPayload, nearPicture, afterNearPaint, afterDissolve,
  } = deps

  // Sleeping street cars of a mesh model draw their hero mesh by default on all devices (#584, street-mesh.ts; `?streetMesh=0` opts out).
  // Unconstrained desktops draw them out to 160 m (`STREET_MESH_DIST`); constrained iOS/iPadOS/mobile devices draw them out to 100 m (`STREET_MESH_CONSTRAINED_DIST`).
  let streetMeshFlag = query.get('streetMesh') !== '0'
  let streetMeshMod: typeof import('../../../../../engine/page/street-mesh.ts') | null = null
  const streetMeshOn = () => (streetMeshMod ? streetMeshMod.streetMeshOn() : streetMeshFlag)
  const setStreetMesh = (on: boolean) => { streetMeshFlag = on; streetMeshMod?.setStreetMesh(on) }

  let streetLife: Street | null = null
  let neighborhood: Neighborhood | null = null
  let neighborhoodFolkProvider: ((v: View, s: number) => readonly Person[]) | null = null
  let neighborhoodWanted = false
  if (folk) {
    // Per-foot ground sampler for skinned characters (#1078): resolves discrete 1-voxel road camber/kerb/terrace steps
    // across a character's stance width without snapping onto overhead awnings or dropping under bridges/interiors.
    folk.footGround = (x, z, refY) => footGroundAt(core, x, z, refY)
  }
  const propPush: [number, number, number] = [0, 0, 0]
  me.footPushOut = (x, y, z, radius, out) => {
    const car = streetLife?.pushOutFoot(x, y, z, radius, out)
    const prop = neighborhood?.pushOutPlayer(x + (car?.[0] ?? 0), y, z + (car?.[2] ?? 0), radius, propPush)
    if (!prop) return car ?? null
    out[0] = (car?.[0] ?? 0) + prop[0]
    out[1] = 0
    out[2] = (car?.[2] ?? 0) + prop[2]
    return out
  }
  const lively = !!LOCAL?.street && query.get('street') !== '0'
  const storesWanted = !far && BAY_ON && !stageWorkbench && query.get('stores') !== '0'

  // ── A realm run alone (#450, local.ts) ─────────────────────────────────
  // Its living things come from a kept library: each a plain file beside the page (sf/kept.mjs), set down where the
  // realm says. Nothing is made: a visitor drives what was kept.
  /** Runs (a count and which of the palette, each unsigned LEB128, in base64) as `n` cells; throws where they do not fill exactly `n`. */
  const unrun = <T extends Int32Array | Uint16Array>(r: Runs, n: number, As: { new (n: number): T }): T => {
    const bytes = Uint8Array.from(atob(r.runs), (c) => c.charCodeAt(0)), out = new As(n)
    let at = 0, i = 0
    const leb = () => { let v = 0, shift = 1, b; do { b = bytes[i++]; v += (b & 127) * shift; shift *= 128 } while (b & 128 && i < bytes.length); return v }
    while (i < bytes.length) { const count = leb(), kind = r.palette[leb()]; if (at + count > n || kind === undefined) throw new Error('a kept thing whose runs do not fit'); out.fill(kind, at, at + count); at += count }
    if (at !== n) throw new Error('a kept thing whose runs do not fill it')
    return out
  }

  const heroModule = async () => {
    let hv = deps.getHeroVehicleMod()
    if (!hv) {
      hv = await import('../../../../../engine/page/hero-vehicle.ts')
      deps.setHeroVehicleMod(hv)
    }
    return hv
  }

  const decodeKept = async (file: string, record: Kept, paint?: number, matte = false, respray?: { hex?: string | null; finish?: number | null }): Promise<Omit<Making, 'low'>> => {
    const { wheelProfile, husk, drive: _route, ...rest } = record
    const m: typeof rest & Pick<Making, 'ownWheels' | 'husk'> = rest
    // Paint takes `paint`'s colour, and shines unless a garage sprayed it a matte finish (#711, paint.ts `coatOf`).
    const palette = (r: Runs, keepPolish = !matte) => r.palette.map((kind, i) => {
      if (!kind || r.roles?.[i] !== 'paint') return kind
      return ((paint ?? kind) & 0xff00) | (kind & 0xff & ~POLISHED_BIT) | (keepPolish ? POLISHED_BIT : 0)
    })
    const body = paint === undefined && !matte ? m.body : { ...m.body, palette: palette(m.body) }
    const cells = unrun(body, m.size[0] * m.size[1] * m.size[2], Int32Array)
    // The release stores a foot array and file descriptors. The live renderer
    // consumes a validated profile and a model ID shared with the street pass.
    if (wheelProfile !== undefined) {
      const own = (await heroModule()).parseHeroWheels(wheelProfile, file)
      if (!own || own.feet.length !== m.motor?.feet.length) throw new Error(`${file}: mismatched wheel profile`)
      m.ownWheels = own
    }
    if (husk && 'desktop' in husk) {
      if (!m.modelId) throw new Error(`${file}: missing mesh vehicle ID`)
      const { huskFinishById } = await import('../../../../../engine/page/husk-materials.ts')
      const finish = huskFinishById(respray?.finish)
      const color = respray?.hex ? hexToPaint(respray.hex) : paint !== undefined || finish
        ? (await import('../../../../../engine/page/fleet-lod2.ts')).carPaintOverrideFor({ body }, -1)?.color : undefined
      m.husk = { id: m.modelId, ...(color ? { paint: { color, ...(finish ? { finish } : {}) } } : {}) }
      m.coarseMesh = m.heroRestBox ?? { size: [m.size[0] * 4, m.size[1] * 4, m.size[2] * 4], per: 4, low: [0, 0, 0] }
    } else if (husk) m.husk = husk
    const rawLooks = m.fine ?? (m.heroMesh ? (m.looks ? wornLooks(m.looks) : undefined) : undefined)
    let hero: VehicleHero | undefined
    if (m.heroMesh && !far) {
      // Local solo mesh cars keep only the 10 cm coarse `cells` core; skip decoding/baking 2.5 cm fine & 1.25 cm cabin voxel skins (#1141).
      const hv = await heroModule()
      try {
        // Keep POLISHED_BIT intact when sampling hero factory paint so Satin/Brushed resprays preserve factory colour when no custom colour is chosen (#930).
        const heroCells = matte ? unrun({ ...m.body, palette: palette(m.body, true) }, m.size[0] * m.size[1] * m.size[2], Int32Array) : cells
        // Pass undefined paint only when Factory colour is kept without an explicit coat so factory livery & colour stay intact (#930).
        hero = hv.vehicleHero(m, file, paint === undefined && !respray?.hex ? undefined : {}, heroCells)
        if (hero && respray) {
          const [r, g, b] = respray.hex ? hexToPaint(respray.hex) : [0, 0, 0]
          const finish = respray.finish
          // Match hero-mesh ALPINE_WHITE when applying a finish-only override to an untinted factory car so
          // HAS_PAINT_TINT stays enabled instead of falling back to OEM_MATERIALS[id].baseColor (#930).
          const tint = respray.hex
            ? [Math.min(r, 0.999), g, b, 1] as const
            : finish !== null && finish !== undefined && hero.tint === undefined
              ? [0.80, 0.81, 0.82, 1] as const
              : hero.tint
          hero = {
            ...hero,
            ...(tint !== undefined ? { tint } : {}),
            ...(finish !== null && finish !== undefined ? { paintMaterialId: finish } : {}),
          }
        }
        if (hero && !hero.restBox) {
          const primaryMeta = rawLooks?.[0]
          if (primaryMeta) {
            hero.restBox = { size: [...primaryMeta.size], per: primaryMeta.per, low: [...primaryMeta.low] }
          }
        }
      } catch (error) { console.warn(`${file}: ${String(error)}`) }
      if (hero) return { ...m, cells, fine: undefined, hero }
    }
    const detailId = m.detail?.png ? await detailImage(m.detail.png).then((img) => falling.detail(file, img), () => 0) : 0
    const fine = rawLooks ? await Promise.all(rawLooks.map(async (f, idx) => {
      const polished = f.roles ? palette(f) : f.palette
      // Decode high-res fine vehicle cells & faces off the main thread so boot/landing never stalls (#129).
      const decoded = await askSmoother({ runs: f.runs, kinds: polished, size: f.size, cells: true }).catch(() => ({ key: 0 } as FaceAnswer))
      const fineCells = decoded.cells ?? unrun({ palette: polished, runs: f.runs }, f.size[0] * f.size[1] * f.size[2], Uint16Array)
      await prebakeLook(fineCells, f.size, Boolean(f.surface) || !(idx > 0 && f.per > 4), f.surface).catch(() => null)
      return { size: f.size, per: f.per, low: f.low, cells: fineCells, ...(detailId && idx === 0 ? { detail: detailId } : {}), ...(f.surface ? { surface: f.surface } : {}) }
    })) : undefined
    return { ...m, cells, fine, hero }
  }

  const keptFiles = new Map<string, Promise<Omit<Making, 'low'> | null>>()
  const nextFrame = () => new Promise<void>((done) => {
    let settled = false
    const finish = () => { if (!settled) { settled = true; done() } }
    requestAnimationFrame(finish)
    setTimeout(finish, 34)
  })

  /**
   * Where a thing `size` cells big (its length along x) may stand at a kerb near (x, z), as a parked car does: on
   * asphalt, its near side a few cells off a pavement, nothing standing in its box (a tree's crown, a pole) or in
   * the 30 m of road ahead of it. It
   * looks along the streets of the squares (bay.ts `names`) that run along x (the kept thing turns in no other way
   * yet), nearest first, within 300 m. Null where there is none; the street graph (#450, the data lane) will name
   * parking edges in its place.
   */
  const parked = new Map<string, [number, number, number] | null>()
  const parkedPending = new Map<string, Promise<[number, number, number] | null>>()
  const kerbside = async (x: number, z: number, size: readonly [number, number, number]): Promise<[number, number, number] | null> => {
    const road = (px: number, pz: number) => (core.top_at(Math.round(px), Math.round(pz)) & 15) === 6
    const clear = (px: number, pz: number) => {
      const g = core.ground_at(Math.round(px), Math.round(pz))
      if (g <= -25) return false
      for (let y = 2; y <= size[1] + 6; y += 2) if (core.world_kind(Math.round(px), g + y, Math.round(pz))) return false
      return true
    }
    const half = size[0] / 2 + 4, wide = size[2] / 2 + 3, candidates: { at: [number, number]; far: number }[] = []
    for (const square of await streets([x, z], 3200).catch(() => [])) for (const way of square.ways) for (let i = 1; i < way.line.length; i++) {
      const [ax, az] = way.line[i - 1], [bx, bz] = way.line[i], length = Math.hypot(bx - ax, bz - az)
      if (!length || Math.abs(bz - az) / length > 0.25) continue
      for (let d = 0; d <= length; d += 20) { const px = ax + ((bx - ax) * d) / length, pz = az + ((bz - az) * d) / length, far = Math.hypot(px - x, pz - z); if (far < 3000) candidates.push({ at: [px, pz], far }) }
    }
    candidates.sort((a, b) => a.far - b.far)
    // Time-slice kerb probing across frames (<= 4 ms/frame) so `setDown()` / `reset()` never stall on 300 m of `world_kind` checks (#255).
    let deadline = performance.now() + 4
    const ahead = Array.from({ length: 15 }, (_, i) => half + 20 * (i + 1))
    for (const { at: [px, pz] } of candidates) {
      if (performance.now() >= deadline) {
        await nextFrame()
        deadline = performance.now() + 4
      }
      for (const side of [1, -1]) {
        // Out from the middle of the road to where the asphalt ends: the kerb.
        let out = 0
        while (out < 160 && road(px, pz + side * (out + 2))) out += 2
        if (out < wide * 2 || out >= 160) continue
        const cz = pz + side * (out - wide), corners = [[-half, -wide], [half, -wide], [-half, wide], [half, wide], [0, 0]]
        // On a gentle grade (under 1 in 12 along it): the body stands level, and on a steep street one end would be in the hill.
        const grounds = corners.map(([dx, dz]) => core.ground_at(Math.round(px + dx), Math.round(cz + dz)))
        if (Math.min(...grounds) <= -25) continue
        if (Math.max(...grounds) - Math.min(...grounds) > (half * 2) / 12) continue
        if (streetLife?.inTrack?.(px, cz, wide)) continue
        if (corners.every(([dx, dz]) => road(px + dx, cz + dz) && clear(px + dx, cz + dz)) && ahead.every((d) => road(px + d, cz) && clear(px + d, cz))) return [Math.round(px), Math.max(...grounds), Math.round(cz)]
      }
    }
    return null
  }
  const kerbSpotOf = (k: { file: string; at: readonly [number, number, number] }, size: readonly [number, number, number]): Promise<[number, number, number] | null> => {
    if (parked.has(k.file)) return Promise.resolve(parked.get(k.file)!)
    const inflight = parkedPending.get(k.file)
    if (inflight) return inflight
    const run = kerbside(k.at[0], k.at[2], size).then((spot) => {
      if (spot !== null || core.ground_at(Math.round(k.at[0]), Math.round(k.at[2])) > -25) parked.set(k.file, spot)
      return spot
    }).finally(() => { parkedPending.delete(k.file) })
    parkedPending.set(k.file, run)
    return run
  }

  /** What each car made again from the save, or set down as the realm's kept car, is (`carKindOf`, #711). */
  const carKinds = new WeakMap<Thing, CarKind>()
  const setDown = async (gen = deps.nextSetDownGen()) => {
    const list = LOCAL?.kept ?? []
    const out: (Awaited<ReturnType<typeof alive.spawn>> | null)[] = []
    for (let i = 0; i < list.length; i += 2) {
      if (gen !== deps.getSetDownGen()) return out
      const batch = list.slice(i, i + 2)
      const spawned = await Promise.all(batch.map(async (k) => {
        if (!keptFiles.has(k.file)) keptFiles.set(k.file, fetch(new URL(k.file, location.href)).then((r) => (r.ok ? r.json() : null)).then(async (m: Kept | null) => {
          if (!m) return null
          return decodeKept(k.file, m)
        }, () => null))
        const making = await keptFiles.get(k.file)
        if (!making || gen !== deps.getSetDownGen()) return null
        // Over the ground where it stands (bay.ts has the tiles there by now: the realm begins beside it), or at the
        // kerb of a street near there.
        const spot = k.kerb ? await kerbSpotOf(k, making.size) : null
        if (gen !== deps.getSetDownGen()) return null
        // A kerb's spot says the highest ground under it.
        const [x, , z] = spot ?? k.at, low: [number, number, number] = [Math.round(x - making.size[0] / 2), Math.max(k.at[1], (spot ? spot[1] : core.ground_at(x, z)) + 2), Math.round(z - making.size[2] / 2)]
        const thing = await alive.spawn({ ...making, low })
        if (gen !== deps.getSetDownGen() && thing.alive) { alive.vanish(thing); return null }
        // The realm's kept car is a garage model too where its file says so (kept/saloon.json): made again as one (#711).
        const model = /([a-z0-9-]+)\.json$/.exec(k.file)?.[1]
        if (model && Object.hasOwn(fleetModels, model)) carKinds.set(thing, { from: 'street', model, paint: -1, name: (thing.name || making.name || model).slice(0, 128) })
        return thing
      }))
      if (gen !== deps.getSetDownGen()) return out
      out.push(...spawned)
      if (i + 2 < list.length) await nextFrame()
    }
    return out
  }

  // Defer kept-car spawn (`setDown`) until after `seen.near` so `fine.ts` `thing()` never stalls boot or first control (#83).
  let streetInitPromise: Promise<Street | null> | null = null
  if (LOCAL?.street && lively && !far && !globalThis.VW_LANDING) {
    // Start the serial car pipeline queue after the first near view, alongside the other Tier 2 passes.
    // The street's assets still wait for the dissolve, and the loader never waits on the queue (#1457).
    if (streetMeshFlag && !stageWorkbench) {
      void afterNearPaint.then(() => loadHeroRenderer('warm')).catch((error: unknown) => { console.warn('Street car pipelines failed:', error) })
    }
    const streetCfg = LOCAL.street
    const nearMissWhoosh: Patch = { how: 'struck', hard: 0.1, rough: 1, shape: 'lump', pitch: 95, ring: 0.04, damp: 0.95, air: { from: 1800, to: 220, for: 0.28, gain: 0.9, q: 1.1 }, gain: 0.55 }
    // Load street life and sculpt robotaxis dynamically after the loader dissolve so street.ts (~170 KB) stays out of initial boot (#840).
    streetInitPromise = behind('street life', afterDissolve.then(() => Promise.all([deps.loadStreet(), import('../../../../../engine/page/robotaxi.ts'), import('../../../../../engine/page/street-mesh.ts')])).then(([{ street: streetOf }, { adoptRobotaxiModels, buildRobotaxiModel, ROBOTAXI_SERVICES }, sm]) => {
      streetMeshMod = sm
      sm.setStreetMesh(streetMeshFlag)
      // On phones (`facePool`), reuse the single shared lent `streetfaces.ts` Wasm worker instead of spawning a
      // second concurrent fine-core instance (`-100 MB` peak Wasm at first view, #255).
      const robotaxis: Promise<readonly RobotaxiModel[]> = facePool
        ? askSmoother({ buildRobotaxis: true }, 20_000).then((ans) => {
            const models = ans.robotaxis ?? ROBOTAXI_SERVICES.map(buildRobotaxiModel)
            adoptRobotaxiModels(models)
            return models
          }, () => ROBOTAXI_SERVICES.map(buildRobotaxiModel))
        : new Promise<readonly RobotaxiModel[]>((resolve) => {
            const w = shareCore(new Worker(new URL(`../../../../../engine/page/robotaxi-maker.ts${WASM_SHARED_QUERY}`, import.meta.url), { type: 'module' }))
            w.onmessage = (e: MessageEvent<RobotaxiModel[]>) => { w.terminate(); adoptRobotaxiModels(e.data); resolve(e.data) }
            w.onerror = () => { w.terminate(); resolve(ROBOTAXI_SERVICES.map(buildRobotaxiModel)) }
          })
      const junctionsFile = streetCfg.junctions
      const life = streetOf({
        ignoreRacerLayers: introPlant('layerblind'),
        life: new URL(streetCfg.life, location.href), cars: new URL(streetCfg.cars, location.href), land: core,
        place: deps.place ?? undefined,
        noParking: (x, z) => (garagesWanted && isBeforeGarageDoor(x / M, z / M)) || (storesWanted && onForecourt(x / M, z / M)),
        fine: (x, z) => !STREAM || holds(deps.getInner(), x - 40, z - 40, x + 40, z + 40, 1), hour: () => deps.getHour() ?? 11, rain: () => march.rain, lights: () => march.lights, clock: () => folkClock.now(), shocks, taken: takenOff, injured: (seed) => shotFolkSeeds.has(seed) || limp.has(seed), cuts, bodies: () => inTheWay(), settled: () => neighborhood?.settled() ?? EMPTY_PEOPLE, feet: () => me.feet?.at ?? null, pieces: falling, alive, vehicleRagdolls: localRagdolls, hud: over, input: controls,
        pushOutProps: (x, y, z, radius, out) => neighborhood?.pushOutFoot(x, y, z, radius, out) ?? null,
        faces: (kinds, size, born) => { let by = lookFaces.get(kinds); if (!by) lookFaces.set(kinds, by = new Map()); by.set(size.join(), born) },
        facePool,
        heroRenderer: loadHeroRenderer,
        ...(query.get('streetModel') ? { onlyModel: query.get('streetModel')! } : {}),
        robotaxis,
        // Street life loads and keeps the squares ahead of a fast eye too (#651), and routes the cars the game steers on
        // the city's junction graph (#669, guide/macro-routing.md), which the build folds from the release's street graphs
        // (sf/build.mjs, `bay/junctions.bin`). Only a race asks for it (`macro.load`): free roam never fetches it.
        velocity: () => engineFrame.eyeVelocity,
        // Read and measured in junction-maker.ts, off this thread: the page only adopts the router's tables.
        junctions: junctionsFile ? (opts) => import('../../../../../engine/page/junction-graph.ts').then(({ loadJunctionRouter }) => loadJunctionRouter(bayFile(junctionsFile), opts, () => new Worker(new URL('../../../../../engine/page/junction-maker.ts', import.meta.url), { type: 'module' }))) : undefined,
        onNearMiss: (info) => {
          const intensity = Math.min(1, Math.max(0.35, (info.speedKmh - 55) / 110) * (1.2 - info.clearance * 0.25))
          deps.getEars()?.voice.play(nearMissWhoosh, { at: info.at, force: intensity, size: 1.15, reach: 16, travels: false })
          window.dispatchEvent(new CustomEvent('voxelwright:nearmiss', { detail: info }))
          deps.getRacing()?.nearMiss()
        },
        onPlayerCollision: deps.onPlayerCollision,
        onEnter: deps.onEnterStreet,
        suppressEnter: deps.suppressEnter,
        onCrash: (info) => {
          debris.spark(info.at, Math.round(12 + info.force * 20), { speed: 80 + info.force * 65, lasts: 0.55 + info.force * 0.35, size: 0.18 + info.force * 0.06 })
          smoke.glint(info.at, 4 + info.force * 6)
          deps.getEars()?.carCrash(info.at, info.force, info.speed)
          window.dispatchEvent(new CustomEvent('voxelwright:crash', { detail: info }))
          if (info.ridden && info.force >= 0.22) {
            const policeFeat = deps.getPoliceFeat()
            if (info.emergency === 'police' && info.carId !== undefined) {
              policeFeat?.onVehicleHit(info.carId, true, 'crash', [info.at[0], info.at[1], info.at[2]])
            } else if (info.force >= 0.35) {
              const hitCop = streetLife?.snapshot(info.at[0], info.at[2], 70).find((c) => c.emergency === 'police')
              if (hitCop) policeFeat?.onVehicleHit(hitCop.id, true, 'crash', [info.at[0], info.at[1], info.at[2]])
              else policeFeat?.reportCrime('reckless_crash', [info.at[0], info.at[1], info.at[2]])
            }
          }
        },
        onPass: (at, kmh, kind) => deps.getEars()?.environment.pass(at, kmh, kind),
        onHorn: (info) => {
          deps.getEars()?.trafficHorn(info.at, info.annoyed)
        },
        onShout: (info) => {
          window.dispatchEvent(new CustomEvent('voxelwright:robotaxi-shout', { detail: info }))
        },
        onRobotaxiAudio: (info) => {
          deps.getEars()?.robotaxiEvent(info.kind, info.at)
        },
        onWaymoNear: (info) => {
          deps.getEars()?.waymoNear(info)
        },
        onEmergencySiren: (info) => {
          deps.getEars()?.policeSiren(info, 'street')
        },
      })
      streetLife = life
      life.enabled = !((deps.isLanding() && !arrivalAsked && first && !first.engaged) || deps.isPodiumActive())
      if (!stageWorkbench && query.get('people') !== '0') folk.from.push(observeNpcFolk((view) => life.folk(view, deps.getSoloSimTime()), true))
      return life
    }).catch((e: unknown) => { console.warn('street life init failed:', e); return null }))
  }

  let neighborhoodReady: Promise<void> = Promise.resolve()
  const openNeighborhoodOn = (next: {
    readonly device: GPUDevice
    readonly format: GPUTextureFormat
    readonly pieces: Pieces
    readonly march: Marcher
    readonly world: World
    readonly folk: People | null
  }): Promise<Neighborhood | null> => import('../../../src/neighborhood.ts').then(({ createNeighborhood }) => createNeighborhood({
    device: next.device, format: next.format, pieces: next.pieces, land: core, march: next.march, world: next.world,
    hour: () => deps.getHour() ?? 11, rain: () => next.march.rain, clock: () => folkClock.now(), shocks,
    load: placesData,
    loadPayload: ensurePlacesPayload,
    placementFor: deps.storefrontPlacement,
    playerFeet: () => me.feet?.at ?? null,
    keepClear: garagesWanted ? (x, z) => isBeforeGarageDoor(x, z) : undefined,
  })).then((n) => {
    neighborhood = n
    if ((deps.isLanding() && !arrivalAsked && first && !first.engaged) || deps.isPodiumActive()) n.enabled = false
    if (next.folk && !stageWorkbench && query.get('people') !== '0') {
      if (neighborhoodFolkProvider) {
        const idx = next.folk.from.indexOf(neighborhoodFolkProvider)
        if (idx >= 0) next.folk.from.splice(idx, 1)
      }
      neighborhoodFolkProvider = observeNpcFolk(n.folk, true)
      next.folk.from.push(neighborhoodFolkProvider)
    }
    return n
  }).catch((e: unknown) => {
    console.warn(`no neighborhood places: ${e instanceof Error ? e.message : String(e)}`)
    return null
  })
  if (BAY_ON && !far && query.get('neighborhood') !== '0' && !globalThis.VW_LANDING) {
    neighborhoodWanted = true
    // On playable SF, start neighborhood + storefront-sign pipeline compilation immediately behind the held loader (#1611).
    const startNeighbor = LOCAL && !stageWorkbench ? Promise.resolve() : (arrivalAsked ? nearPicture : afterNearPaint)
    neighborhoodReady = startNeighbor
      .then(() => openNeighborhoodOn({ device, format: gpu.sceneFormat, pieces: falling, march, world, folk }))
      .then(() => undefined)
  }

  // The realm's billboards and the banner its plane tows (#450, boards.ts): decoupled from `loading.done()` so the
  // loader clears as soon as `nearPicture` is ready and boards + their screens/letterlight shaders load cleanly right after.
  // The banner planes fly everywhere (their eggs ride on them); the rooftop boards only on the landing (boards-gate.ts):
  // `?boards=1` shows the boards anywhere, `?boards=0` leaves boards and planes out, `?boards=edit` opens their editor
  // (sf/boards.mjs) immediately.
  let signboards: Signboards | null = null
  const boardsWanted = Boolean(LOCAL?.signs && !far && planesHere(query))
  const roofBoards = boardsHere(query)
  const boardsEdit = roofBoards && query.get('boards') === 'edit'
  const loadSignboards = (): Promise<Signboards | null> => {
    if (!boardsWanted) return Promise.resolve(null)
    return import('../../../../../engine/page/boards.ts').then(({ boards }) => boards({
      file: roofBoards ? LOCAL!.signs! : { ...LOCAL!.signs!, boards: [] }, device, format: gpu.sceneFormat, passes: pluginDraws, pieces: falling,
      lay: (edit) => { deps.getTelemetry()?.noteUnreplayableEdit('lay'); deps.put(); deps.change(edit, false); deps.mover.postMessage({ edit: edit.words, after: deps.getHeard() } satisfies Ask); deps.markGrassNeedsRefresh() },
      // Their letters are cells: the far model's wedge, which takes over from 100 m, leaves their box to them.
      kept: (box) => farModel.keep(box),
      lights: () => march.lights, letters: (data) => march.letters(data), neonLights: (data) => { march.neonLights = data },
      reach: () => farModel.reach * M, handover: (x, z) => (farModel.reach > 0 ? farModel.handover(x, z) : Infinity),
      cell: (x, y, z) => { const p = eyeFine([x, y, z]); for (const l of world.levels) { const size = SIDE << l.index; if (p.every((v, a) => v >= l.origin[a] * size && v < (l.origin[a] + l.grid[a]) * size)) return (1 << l.index) / FINE } return Infinity },
      done: () => world.editCount,
      edits: () => world.done(),
      editsSince: (from) => world.editsSince(from),
      kind: (x, y, z) => core.world_kind(x, y, z), feet: (x, z) => core.feet_at(x, z), ground: (x, z) => core.ground_at(x, z), top: (x, z) => core.top_at(x, z),
      pose, began, view, canvas, input: controls, hud: over, day: () => march.day, dull: () => Math.max(march.rain, march.cloud, 0.2 * march.fog), faced: () => farModel.depth, pick: () => march.pick(view()),
      aloft: () => { if (me.on) me.walk(false) }, edit: boardsEdit,
      does: (b) => { if (b.does !== 'explore' || !first || first.engaged) return false; enter(false); return true },
      home: firstEye, fov: () => deps.getFov(), setFov: (v) => { deps.setFov(v) },
      back: () => { const way = deps.getWay(); if (way?.state !== 'in') return false; void way.back(); return true },
    })).then((b) => {
      signboards = b
      const plane = b?.plane
      if (first && plane) first.during(() => { plane.call(true); return () => plane.call(false) })
      if (seen.near > 0) for (const p of b?.planes ?? []) p.begin()
      return b
    }).catch((e: unknown) => { console.warn(`no billboards: ${e instanceof Error ? e.message : String(e)}`); return null })
  }

  // On `arrivalAsked`, defer Ina Coolbrith Park billboards past `afterDissolve` so their shader/screen loads never
  // compete with `map.bin` and the 3D arrival drop.
  const boardsPromise: Promise<Signboards | null> = boardsWanted
    ? (boardsEdit ? loadSignboards() : behind('boards', (arrivalAsked ? afterDissolve : afterNearPaint).then(loadSignboards)))
    : Promise.resolve(null)
  // Real-world advertising placements (#1867, placements.ts): absent by default so the shipped city is unchanged.
  let adPlacements: Placements | null = null
  const placementsQuery = !PUBLIC_RELEASE ? query.get('placements') : null
  const placementsSpec = placementsQuery === '0' ? null : (placementsQuery || LOCAL?.placements || null)
  // Shop names (README "Shop names") are part of their buildings: a build that has them shows them, `names=0` aside.
  const namesQuery = !PUBLIC_RELEASE ? query.get('names') : null
  const namesSpec = namesQuery === '0' ? null : (namesQuery || LOCAL?.names || null)
  const placementsWanted = Boolean((placementsSpec || namesSpec) && !far)
  const listFrom = async (spec: unknown, what: string): Promise<{ file: unknown; at: string } | null> => {
    if (typeof spec !== 'string') return spec ? { file: spec, at: location.href } : null
    const url = new URL(spec, location.href)
    if (url.origin !== location.origin) {
      console.warn(`${what}: refused cross-origin file ${spec}`)
      return null
    }
    const res = await fetch(url)
    if (!res.ok) {
      console.warn(`${what}: failed to fetch ${spec} (HTTP ${res.status})`)
      return null
    }
    return { file: await res.json(), at: url.href }
  }
  const loadPlacements = async (): Promise<Placements | null> => {
    if (!placementsWanted) return null
    try {
      const [adverts, names] = await Promise.all([listFrom(placementsSpec, 'placements'), listFrom(namesSpec, 'names')])
      if (!adverts && !names) return null
      const { mountPlacements } = await import('../../../../../engine/page/placements.ts')
      const mounted = await mountPlacements({
        file: adverts?.file ?? { version: 1, placements: [] },
        ...(names ? { names } : {}),
        device,
        format: gpu.sceneFormat,
        passes: pluginDraws,
        lay: (edit) => { deps.getTelemetry()?.noteUnreplayableEdit('lay'); deps.put(); deps.change(edit, false); deps.mover.postMessage({ edit: edit.words, after: deps.getHeard() } satisfies Ask); deps.markGrassNeedsRefresh() },
        done: () => world.editCount,
        edits: () => world.done(),
        editsSince: (from) => world.editsSince(from),
        kind: (x, y, z) => core.world_kind(x, y, z),
        feet: (x, z) => core.feet_at(x, z),
        view,
        canvas,
        day: () => march.day,
        lights: () => march.lights,
        dull: () => Math.max(march.rain, march.cloud, 0.2 * march.fog),
        sun: () => march.sun.s,
        faced: () => farModel.depth,
        reach: () => farModel.reach * M,
        cell: (x, y, z) => { const p = eyeFine([x, y, z]); for (const l of world.levels) { const size = SIDE << l.index; if (p.every((v, a) => v >= l.origin[a] * size && v < (l.origin[a] + l.grid[a]) * size)) return (1 << l.index) / FINE } return Infinity },
      })
      adPlacements = mounted
      return mounted
    } catch (e: unknown) {
      console.warn(`no placements: ${e instanceof Error ? e.message : String(e)}`)
      return null
    }
  }
  const placementsPromise: Promise<Placements | null> = placementsWanted ? nearPicture.then(loadPlacements) : Promise.resolve(null)
  if (deps.compat) {
    deps.compat.defineProp('boards', { get: () => signboards, configurable: true, enumerable: true })
    deps.compat.defineProp('placements', { get: () => adPlacements, configurable: true, enumerable: true })
    deps.compat.attach({ first, placementsReady: placementsPromise })
  }
  // `loading.done()` already fired immediately on `nearPicture` before Tier 2 loaded; notify an embedding host with
  // the full board/sign manifest once `boardsPromise` settles, and start board planes + kept-car spawn.
  let keptBootStarted = false
  let keptBootPromise: Promise<boolean> | null = null
  const ensureKeptReady = (): Promise<boolean> => {
    if (!LOCAL?.kept?.length || far || globalThis.VW_LANDING) return Promise.resolve(true)
    if (keptBootPromise) return keptBootPromise
    keptBootStarted = true
    const bootGen = deps.getSetDownGen()
    keptBootPromise = setDown(bootGen).then(() => true, () => false)
    return keptBootPromise
  }
  const ensureStreetReady = async (x: number, z: number): Promise<boolean> => {
    if (!streetInitPromise) return true
    const life = await streetInitPromise
    if (!life) return false
    life.prewarm()
    life.warmAt(Math.round(x), Math.round(z))
    const lifeProgress = headway(false)
    const deadline = performance.now() + 20_000
    while (!life.ready && performance.now() < deadline) {
      if (!lifeProgress(life.progress, performance.now())) return false
      await new Promise<void>((r) => setTimeout(r, 40))
    }
    return life.ready
  }
  if (LOCAL) void Promise.all([nearPicture, boardsPromise, placementsPromise]).then(([, b]) => {
    for (const p of b?.planes ?? []) p.begin()
    tell('ready', { boards: b?.listed() ?? [], signs: signs.list().map((s) => ({ id: s.id, kind: s.kind, accepts: s.accepts })) })
    if (LOCAL?.kept?.length && !far && !globalThis.VW_LANDING && !keptBootStarted) {
      const bootGen = deps.getSetDownGen()
      setTimeout(() => { if (!keptBootStarted && deps.getSetDownGen() === bootGen && !deps.isResetting()) void ensureKeptReady() }, 0)
    }
  })

  /**
   * What the signs' screens cost the GPU here (#450): the march and the far model alone, and with the pass that draws
   * the screens, turn about, the middle of `rounds` each, ms a frame at the canvas's full size and the device's own pace.
   */
  const signPasses = async (rounds = 5): Promise<SignPassesResult> => {
    const to = offscreen(gpu, [canvas.width, canvas.height], gpu.sceneFormat), v = view(), alone: number[] = [], both: number[] = []
    deps.setPaused(true)
    const flags = deps.getFlags()
    for (let i = 0; i < rounds; i++) {
      alone.push((await pace(gpu, to, (encoder, target) => { march.draw(encoder, target, v, flags, 0); farModel.draw(encoder, target, v) }, 100)).ms)
      both.push((await pace(gpu, to, (encoder, target) => { march.draw(encoder, target, v, flags, 0); farModel.draw(encoder, target, v); pluginDraws.draw(encoder, target, v, 0) }, 100)).ms)
    }
    deps.setPaused(false)
    to.destroy()
    const middle = (xs: number[]) => [...xs].sort((x, y) => x - y)[xs.length >> 1]
    return { world: middle(alone), withSigns: middle(both), size: [canvas.width, canvas.height] }
  }
  deps.compat?.attach({ signPasses })

  return {
    get streetLife() { return streetLife },
    get neighborhood() { return neighborhood },
    neighborhoodReady,
    get signboards() { return signboards },
    get placements() { return adPlacements },
    boardsWanted,
    boardsPromise,
    carKinds,
    streetMeshOn,
    setStreetMesh,
    decodeKept,
    kerbside,
    kerbSpotOf,
    nextFrame,
    setDown,
    ensureStreetReady,
    ensureKeptReady,
    loadSignboards,
    signPasses,
    recreateNeighborhood(next) {
      if (!neighborhoodWanted) return Promise.resolve(null)
      return openNeighborhoodOn(next)
    },
  }
}
