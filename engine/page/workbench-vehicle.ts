import { heroAppearance, heroEyeDist, heroInstance, heroSubMeshInstances, vehicleHero, type VehicleHero } from './hero-vehicle.ts'
// Vehicle Workbench adapter (#630): specialized vehicle inspection, destruction staging,
// camera presets, and lighting states built atop the generalized Asset Workbench (`workbench.ts`).
// Uses strictly erasable TypeScript syntax (Node stripTypeScriptTypes).
import { SEAT_FOV } from './workbench-camera.ts'
import { LIGHT_CAR, type LocalLightSink } from './lights.ts'
import { HERO_ALL_PARTS, HERO_SUBROLES } from './hero-limits.mjs'
import type { HeroInstance } from './hero-mesh.ts'
import { decodeSurface } from './fine.ts'
import type { Living, Making, Motor, Thing } from './living.ts'
import { wornLooks } from './living.ts'
import type { Ask } from './mover.ts'
import type { Piece } from './pieces.ts'
import { releaseBuffer } from './wasm.ts'
import { crashFieldStatus } from './crash-field.ts'
import { FINISHES } from './paint.ts'
import {
  decodeImageRgba,
  defaultStageAnchor,
  fetchProvenance,
  unrunCells,
  type AssetCameraPreset,
  type AssetLoadSpec,
  type AssetWorkbenchAdapter,
  type AssetWorkbenchHost,
  type InspectablePiece,
  type LoadedAssetHandle,
  type ProvenanceData,
  type RunsData,
} from './workbench.ts'

/** Spill from the lens just outside its housing. Positions arrive in baked fine cells,
 * the instance matrix places them in 10 cm world cells for the local-light grid. */
export function emitWorkbenchLamps(instance: HeroInstance, sink: LocalLightSink, phases: number, glowGain: number): void {
  if (glowGain <= 0 || instance.ejected || instance.wrecked) return
  const m = instance.worldMat
  const partMask = instance.partMask ?? HERO_ALL_PARTS
  // Place the light 10 cm outside the housing, independent of the mesh resolution.
  const clearance = 1 / Math.hypot(m[0], m[1], m[2])
  const role = HERO_SUBROLES.LAMP
  for (const lamp of instance.skin.lampSources) {
    if (((partMask >>> lamp.part) & 1) === 0) continue
    const [lx, ly, lz] = lamp.position
    if (instance.planes?.some(([x,y,z,w]) => x*lx + y*ly + z*lz + w < 0)) continue
    const strobe = lamp.sub > role.RR
    const level = strobe ? ((phases >>> lamp.phase) & 1) * 7 : (instance.lampMask?.[lamp.sub-role.FL] ?? 0) * 1.7
    const gain = level * glowGain
    if (gain <= 0) continue
    const [r, g, b] = lamp.colour
    const [nx, ny, nz] = lamp.normal
    const x = lx + clearance*nx, y = ly + clearance*ny, z = lz + clearance*nz
    sink.addPoint(m[0]*x + m[4]*y + m[8]*z + m[12], m[1]*x + m[5]*y + m[9]*z + m[13], m[2]*x + m[6]*y + m[10]*z + m[14],
      r * gain, g * gain, b * gain,
      strobe ? 13 : 9, strobe ? 4 : 3, 1, 180, LIGHT_CAR)
  }
}

interface VehicleLookSpec {
  size: [number, number, number]
  per: number
  low: [number, number, number]
  palette: number[]
  runs: string
  roles?: string[]
  surface?: string
}

interface VehicleAssetDoc {
  id?: string
  name?: string
  kind?: string
  size: [number, number, number]
  body: RunsData
  motor: Motor
  controls?: Making['controls']
  seats?: [number, number, number][]
  eye?: [number, number, number]
  detail?: { png?: string }
  heroMesh?: VehicleHero['descriptor']
  heroCharts?: VehicleHero['charts']
  heroRestBox?: VehicleHero['restBox']
  mechanical?: unknown
  heroWheels?: unknown
  heroSubMeshes?: unknown
  heroCockpit?: unknown
  heroLod1?: unknown
  heroLod1Charts?: unknown
  looks?: VehicleLookSpec[]
  fine?: VehicleLookSpec[]
  variants?: { name: string; body: number[]; looks: number[][] }[]
}

export interface VehicleWorkbenchDeps {
  readonly alive: Living
  readonly send: (ask: Ask) => void
  /** The hosted, paint-only viewer can swap a hero’s appearance without rebuilding its physical cells. */
  readonly previewPaint?: boolean
  readonly wake?: () => void
}

/** Paint finish ids `setPaint` takes: paint.ts `FINISHES` (hero-mesh OEM ids 0..4 and the matte wrap, 10). */
const PAINT_MATERIAL_IDS = new Set(FINISHES.map(([id]) => id))

const FRONTS: readonly (readonly [number, number, number])[] = [
  [1, 0, 0],
  [-1, 0, 0],
  [0, 0, 1],
  [0, 0, -1],
]

const VEHICLE_MAT_NAMES = [
  'air', 'grass', 'dirt', 'rubber/trim', 'wood', 'leaves', 'asphalt', 'brick',
  'paint', 'plaster/badge', 'tile', 'glass', 'metal/chrome', 'water', 'roof/trim', 'lamp/emissive',
] as const

const roleOfVehicleKind = (kind: number): string => {
  const mat = kind & 15
  const base = VEHICLE_MAT_NAMES[mat] ?? `mat_${mat}`
  if ((kind & 128) !== 0 && (mat === 8 || mat === 12)) return `${base}+clearcoat`
  return base
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))
const nextFrames = (n = 2) => new Promise<void>((r) => {
  const step = (left: number) => left <= 0 ? r() : requestAnimationFrame(() => step(left - 1))
  step(n)
})

function orientOffset(
  frontDir: readonly [number, number, number],
  along: number,
  up: number,
  side: number,
): [number, number, number] {
  const fwdX = frontDir[0]
  const fwdZ = frontDir[2]
  // Right-hand side axis perpendicular to ground forward
  const rightX = -fwdZ
  const rightZ = fwdX
  return [
    fwdX * along + rightX * side,
    up,
    fwdZ * along + rightZ * side,
  ]
}

interface VehicleInternalState {
  doc: VehicleAssetDoc
  spec: AssetLoadSpec
  thing: Thing
  variant: number
  detailId: number
  detail: { bitmap: ImageBitmap; rgba: Uint8ClampedArray; width: number; height: number } | null
  provenance: ProvenanceData | null
  primaryPiece: Piece | null
  cabinPiece: Piece | null
  primaryKinds: Uint16Array | null
  primarySize: [number, number, number]
  primaryPer: number
  primaryLow: [number, number, number]
  primarySurface: Uint32Array | undefined
  lamps: [number, number, number, number]
  disposed: boolean
}

/** Palette of a baked look with paint-role cells marked for clearcoat. */
function lookPalette(look: VehicleLookSpec, palette = look.palette): number[] {
  return look.roles ? palette.map((v, i) => v && look.roles![i] === 'paint' ? v | 128 : v) : palette
}

function buildMakingFromDoc(
  doc: VehicleAssetDoc,
  variantIdx: number,
  low: [number, number, number],
  detailId: number,
  url: string,
  exteriorCounts?: Uint32Array,
): { making: Making; primarySurface?: Uint32Array; primaryKinds?: Uint16Array } {
  const variants = doc.variants ?? []
  const variant = variants[variantIdx]
  const bodyRuns: RunsData = variant?.body
    ? { ...doc.body, palette: variant.body }
    : doc.body
  const cells = unrunCells(bodyRuns, doc.size[0] * doc.size[1] * doc.size[2], Int32Array)

  const srcLooks = (doc.looks?.length ? doc.looks : doc.fine) ?? []
  // The looks a page wears (living.ts `wornLooks`): the fine exterior and the cabin.
  const chosenLooks = wornLooks(srcLooks)
  const effectiveLooks = chosenLooks.length ? chosenLooks : srcLooks.slice(0, 1)

  let primarySurface: Uint32Array | undefined
  let primaryKinds: Uint16Array | undefined
  const fine = effectiveLooks.map((l, idx) => {
    const origIdx = srcLooks.indexOf(l)
    const pal = lookPalette(l, variant?.looks?.[origIdx])
    const kinds = unrunCells({ palette: pal, runs: l.runs }, l.size[0] * l.size[1] * l.size[2], Uint16Array, idx === 0 ? exteriorCounts : undefined)
    const surf = typeof l.surface === 'string' ? decodeSurface(l.surface) : undefined
    if (idx === 0) {
      primaryKinds = kinds
      primarySurface = surf
    }
    return {
      size: [...l.size] as [number, number, number],
      per: l.per,
      low: [...l.low] as [number, number, number],
      cells: kinds,
      ...(detailId && idx === 0 && l.per <= 4 ? { detail: detailId } : {}),
      ...(l.surface ? { surface: l.surface } : {}),
    }
  })

  // Fine-skin-free mesh cars (`looks: []`, #1213) resolve hero appearance from their 10 cm coarse `body` palette.
  let heroPaintSource: Uint16Array | undefined = primaryKinds
  if (!heroPaintSource && doc.heroMesh) {
    const rawPal = bodyRuns.palette
    const roles = doc.body.roles
    const paintedPal = roles ? rawPal.map((v, i) => (v && roles[i] === 'paint' ? v | 128 : v)) : rawPal
    heroPaintSource = unrunCells({ palette: paintedPal, runs: doc.body.runs }, doc.size[0] * doc.size[1] * doc.size[2], Uint16Array, exteriorCounts)
  }

  const hero = vehicleHero(doc, url, variant ? { variant: variant.name } : undefined, heroPaintSource)
  const making: Making = {
    hero,
    name: doc.name || doc.id || 'vehicle',
    cells,
    size: [...doc.size] as [number, number, number],
    low,
    motor: doc.motor,
    controls: doc.controls ?? 'drive',
    ...(doc.seats ? { seats: doc.seats } : {}),
    ...(doc.eye ? { eye: doc.eye } : {}),
    ...(fine.length ? { fine } : {}),
  }
  return { making, primarySurface, primaryKinds }
}

/** Creates the specialized Vehicle Workbench adapter layered on top of `AssetWorkbench`. */
export function createVehicleWorkbenchAdapter(deps: VehicleWorkbenchDeps): AssetWorkbenchAdapter {
  const { alive, send, wake } = deps

  const requireHero = async (thing: Thing) => {
    if (!thing.hero) return
    // The Marconi Polygon (#584), the longest hero, took over 10 s to load on a shared iGPU.
    const deadline = performance.now() + 30_000
    let status = alive.heroStatus(thing)
    while (performance.now() < deadline) {
      status = alive.heroStatus(thing)
      if (status.status === 'ready') return
      if (status.status === 'failed') throw new Error(status.error)
      if (!thing.alive) break
      await sleep(30)
    }
    const why = thing.alive ? `still ${status.status} after 30 s` : `the car left the world while ${status.status}`
    throw new Error(`Hero mesh unavailable for ${thing.name} (${thing.hero.descriptor.sha256}): ${why}`)
  }

  const spawnDoc = async (
    doc: VehicleAssetDoc,
    spec: AssetLoadSpec,
    variantIdx: number,
    detailId: number,
    host: AssetWorkbenchHost,
    oldThing: Thing | null,
    exteriorCounts?: Uint32Array,
  ): Promise<{ thing: Thing; primaryPiece: Piece | null; cabinPiece: Piece | null; primarySurface?: Uint32Array; primaryKinds?: Uint16Array }> => {
    if (oldThing) {
      if (alive.riding === oldThing) alive.mount(null)
      if (oldThing.alive) alive.vanish(oldThing)
    }
    // Also clean up any stray destruction chunks left in physics before spawning fresh vehicle
    for (const chunk of alive.chunks()) {
      send({ vanish: chunk.id })
    }
    await nextFrames(2)

    const anchor = defaultStageAnchor(host, spec)
    const low: [number, number, number] = [
      Math.round(anchor[0] - doc.size[0] / 2),
      spec.at ? anchor[1] : Math.max(-20, anchor[1]) + 1,
      Math.round(anchor[2] - doc.size[2] / 2),
    ]

    const { making, primarySurface, primaryKinds } = buildMakingFromDoc(doc, variantIdx, low, detailId, spec.url ?? location.href, exteriorCounts)
    const before = new Set(host.pieces.list())
    const thing = await alive.spawn({ ...making, parked: false, strobes: true })
    if (!thing.alive || thing.id === 0) throw new Error(`failed to spawn vehicle "${doc.name || spec.id || 'vehicle'}"`)

    // Wait until its exterior shell (coarse-hero `worn[0]` or fine voxel piece) wears cleanly.
    // Assembled coarse-only HSK1 cars (`looks: []`, no `heroMesh`) have no hero mesh or fine skin to wait for.
    const expectsWear = Boolean(doc.heroMesh || doc.looks?.length || doc.fine?.length)
    let primaryPiece: Piece | null = null
    let cabinPiece: Piece | null = null
    const deadline = performance.now() + 2500
    while (performance.now() < deadline) {
      const worn = alive.pieces?.(thing)?.worn ?? []
      if (worn.length > 0 && (doc.heroMesh || worn[0].meshDrawn)) {
        primaryPiece = worn[0] ?? null
        cabinPiece = worn.length > 1 ? worn[1] : null
        break
      }
      if (!expectsWear && alive.where(thing)) break
      const look = alive.look(thing)
      const added = host.pieces.list().filter((p) => !before.has(p) && p.cell > 0 && p.skin && p.skin.length > 0)
      if (look.parts.length > 0 && added.length > 0) {
        // Exterior piece has larger cell (1 / per <= 0.25 -> larger per-cell world size), interior has smaller cell (0.125)
        added.sort((a, b) => b.cell - a.cell)
        primaryPiece = added[0] ?? null
        cabinPiece = added.length > 1 ? added[1] : null
        break
      }
      await sleep(30)
    }
    // Let gravity + wheel suspension settle so the very first shot after `load` has all 4 tires planted flush on the floor.
    let lastY = alive.where(thing)?.at[1] ?? NaN
    let stable = 0
    for (let f = 0; f < 24; f++) {
      await nextFrames(1)
      const curY = alive.where(thing)?.at[1] ?? NaN
      if (Number.isFinite(curY) && Number.isFinite(lastY) && Math.abs(curY - lastY) < 0.025) {
        if (++stable >= 3) break
      } else {
        stable = 0
      }
      lastY = curY
    }
    try { await requireHero(thing) } catch (error) { alive.vanish(thing); throw error }
    return { thing, primaryPiece, cabinPiece, primarySurface, primaryKinds }
  }

  const load: AssetWorkbenchAdapter['load'] = async (spec, host) => {
      const doc = (spec.data ?? (spec.url ? await fetch(spec.url).then((r) => {
        if (!r.ok) throw new Error(`vehicle fetch failed (${r.status}): ${spec.url}`)
        return r.json()
      }) : null)) as VehicleAssetDoc | null
      if (!doc || typeof doc !== 'object' || !doc.motor || !doc.body || !doc.size) {
        throw new Error('vehicle adapter requires a baked vehicle JSON with body, size, and motor')
      }

      const id = spec.id || doc.id || doc.name || 'vehicle'
      const variants = (doc.variants ?? []).map((v) => v.name)
      let variantIdx = 0
      if (spec.variant !== undefined && variants.length > 0) {
        variantIdx = typeof spec.variant === 'number'
          ? Math.max(0, Math.min(variants.length - 1, Math.floor(spec.variant)))
          : Math.max(0, variants.indexOf(String(spec.variant)))
      }

      const provTarget = spec.provenanceUrl !== undefined ? spec.provenanceUrl : (doc.detail?.png ? (spec.url ?? '') : '')
      const [detail, provenance] = await Promise.all([
        doc.detail?.png ? decodeImageRgba(doc.detail.png) : Promise.resolve(null),
        provTarget ? fetchProvenance(provTarget) : Promise.resolve(null),
      ])
      const detailId = detail ? host.pieces.detail(deps.previewPaint && spec.url ? spec.url : 'workbench:active', detail.bitmap, true) : 0
      const looks = (doc.looks?.length ? doc.looks : doc.fine) ?? []
      const primaryLook = looks.find((l) => l.per >= 4) ?? looks[0]
      const restBox = doc.heroRestBox
      const counts = deps.previewPaint && doc.heroMesh ? new Uint32Array((primaryLook?.palette ?? doc.body.palette).length) : undefined
      const spawned = await spawnDoc(doc, spec, variantIdx, detailId, host, null, counts)

      // Resolve the lazy mesh analysis during showroom preload, before the visitor can select this car.
      if (deps.previewPaint) void spawned.primaryPiece?.hero?.skin.lampSources

      const frontAxis = (doc.motor.front ?? 0) & 3
      const lampZero: [number, number, number, number] = [0, 0, 0, frontAxis + 1]

      const st: VehicleInternalState = {
        doc,
        spec,
        thing: spawned.thing,
        variant: variantIdx,
        detailId,
        detail,
        provenance,
        primaryPiece: spawned.primaryPiece,
        cabinPiece: spawned.cabinPiece,
        primaryKinds: spawned.primaryKinds ?? null,
        primarySize: primaryLook?.size ? [...primaryLook.size] as [number, number, number]
          : restBox?.size ? [...restBox.size] as [number, number, number]
          : [...doc.size] as [number, number, number],
        primaryPer: primaryLook?.per ?? restBox?.per ?? 1,
        primaryLow: primaryLook?.low ? [...primaryLook.low] as [number, number, number]
          : restBox?.low ? [...restBox.low] as [number, number, number]
          : [0, 0, 0],
        primarySurface: spawned.primarySurface,
        lamps: lampZero,
        disposed: false,
      }

      // Placement is asynchronous. Keep orbit and shot targets on the requested mark while
      // the solver still reports the car in its previous bay.
      let showroomX: number | undefined
      const getCenter = (): [number, number, number] => {
        const w = alive.where(st.thing)
        if (w) return [showroomX ?? w.at[0], w.at[1], w.at[2]]
        const hulk = alive.chunks().find((c) => c.parentId === st.thing.id && c.cutKind === 4)
        if (hulk) return [hulk.piece.pos[0], hulk.piece.pos[1], hulk.piece.pos[2]]
        return [
          doc.size[0] / 2 + (spec.at?.[0] ?? Math.round(host.pose.x * 10)),
          (spec.at?.[1] ?? Math.round(host.pose.y * 10)),
          doc.size[2] / 2 + (spec.at?.[2] ?? Math.round(host.pose.z * 10)),
        ]
      }

      const applyLampsToPieces = (lamps: [number, number, number, number]) => {
        st.lamps = lamps
        if (st.primaryPiece) st.primaryPiece.lamps = lamps
        if (st.cabinPiece) st.cabinPiece.lamps = lamps
        for (const ch of alive.chunks()) {
          if (ch.parentId === st.thing.id) ch.piece.lamps = lamps
        }
      }

      const rest = alive.where(st.thing)
      const stageX = rest ? rest.at[0] - (spec.at?.[0] ?? 0) : 0
      const handle: LoadedAssetHandle & { __state: VehicleInternalState } = {
        type: 'vehicle',
        id,
        get variant() { return st.variant },
        variants,
        get origin() { return getCenter() },
        yaw: spec.yaw ?? 0,
        boundsM: [doc.size[0] / 10, doc.size[1] / 10, doc.size[2] / 10],
        __state: st,

        setShowroomX(x) {
          const pose = alive.where(st.thing)
          if (!pose) throw new Error(`Showroom vehicle unavailable: ${id}`)
          showroomX = stageX + x
          alive.place(st.thing, [showroomX, pose.at[1], pose.at[2]], pose.rot)
        },

        inspectPieces(): readonly InspectablePiece[] {
          const out: InspectablePiece[] = []
          const chunks = alive.chunks().filter((c) => c.parentId === st.thing.id)
          if (st.primaryPiece && st.thing.alive && (!alive.carved(st.thing) || st.primaryPiece.hero)) {
            const p = st.primaryPiece
            out.push({
              piece: p,
              kinds: p.skin ?? st.primaryKinds ?? new Uint16Array(0),
              size: [...p.born.size] as [number, number, number],
              per: p.cell > 0 ? Math.round(1 / p.cell) : st.primaryPer,
              low: [...st.primaryLow] as [number, number, number],
              surface: st.primarySurface,
              detailRgba: st.detail?.rgba,
              detailSize: st.detail ? [st.detail.width, st.detail.height] : undefined,
              label: `${id}:exterior`,
              roleOf: roleOfVehicleKind,
              provenance: st.provenance,
            })
          }
          const cabin = st.cabinPiece
          if (st.thing.hero && st.thing.alive && cabin?.skin) {
            out.push({ piece: cabin, kinds: cabin.skin, size: cabin.born.size, per: Math.round(1 / (cabin.cell || .125)),
              low: [0, 0, 0], label: `${id}:cabin`, roleOf: roleOfVehicleKind })
          }
          for (const c of chunks) {
            out.push({
              piece: c.piece,
              kinds: c.piece.skin ?? new Uint16Array(0),
              size: [...c.piece.born.size] as [number, number, number],
              per: c.piece.cell > 0 ? Math.round(1 / c.piece.cell) : 4,
              low: [0, 0, 0],
              detailRgba: st.detail?.rgba,
              detailSize: st.detail ? [st.detail.width, st.detail.height] : undefined,
              label: `${id}:chunk_${c.cutKind === 4 ? 'wreck' : c.cutKind === 5 ? 'panel' : c.cutKind}`,
              roleOf: roleOfVehicleKind,
              provenance: st.provenance,
            })
          }
          return out
        },

        emitLampLights(sink, phases) {
          if (!st.disposed && st.thing.alive && st.primaryPiece) {
            const instance = heroInstance(st.primaryPiece, [0, 0, 0])
            if (instance) emitWorkbenchLamps(instance, sink, phases, host.knobs?.values.lampGlowGain ?? 1)
          }
        },

        inspectHero() {
          // The skins main.ts draws from the current eye: the coarse far exterior at HERO_LOD1_DIST or more (#584).
          const eye = host.view().eye
          const insideCabin = alive.inside && alive.riding === st.thing
          return [st.primaryPiece, ...alive.chunks().filter(c => c.parentId === st.thing.id).map(c => c.piece)].flatMap(piece => {
            const cameraDistCells = piece ? heroEyeDist(piece, eye) : 0
            const instance = piece && heroInstance(piece, [0, 0, 0], { cameraDistCells, insideCabin })
            return instance ? [instance, ...heroSubMeshInstances(piece, [0, 0, 0], { parent: instance, cameraDistCells, insideCabin })] : []
          })
        },

        async setVariant(v) {
          if (!variants.length || st.disposed) return
          const nextIdx = typeof v === 'number'
            ? Math.max(0, Math.min(variants.length - 1, Math.floor(v)))
            : Math.max(0, variants.indexOf(String(v)))
          if (nextIdx === st.variant && st.thing.alive) return
          // A podium car keeps its mesh, suspension, lamps and pose. The dominant paint colour uses the same
          // baked cells as a full spawn, counted once while decoding the exterior. Only the paint uniforms change.
          const worn = st.primaryPiece?.hero
          if (counts && worn && st.thing.alive && !alive.carved(st.thing)) {
            const variant = doc.variants![nextIdx]
            const palette = primaryLook
              ? lookPalette(primaryLook, variant.looks?.[looks.indexOf(primaryLook)])
              : (doc.body.roles ? variant.body.map((val, i) => (val && doc.body.roles![i] === 'paint' ? val | 128 : val)) : variant.body)
            const appearance: Partial<VehicleHero> = heroAppearance(worn.livery, { variant: variant.name }, palette, counts)
            Object.assign(worn, { tint: appearance.tint, paintMaterialId: appearance.paintMaterialId, liveryOn: appearance.liveryOn })
            paintOriginal.delete(worn)
            st.variant = nextIdx
            host.resetTaa?.()
            return
          }
          const curCenter = getCenter()
          if (st.primarySurface) releaseBuffer(st.primarySurface.buffer)
          const resp = await spawnDoc(st.doc, { ...st.spec, at: curCenter }, nextIdx, st.detailId, host, st.thing)
          st.variant = nextIdx
          st.thing = resp.thing
          st.primaryPiece = resp.primaryPiece
          st.cabinPiece = resp.cabinPiece
          st.primaryKinds = resp.primaryKinds ?? null
          st.primarySurface = resp.primarySurface
          applyLampsToPieces(st.lamps)
        },

        async dispose() {
          if (st.disposed) return
          st.disposed = true
          if (alive.riding === st.thing) alive.mount(null)
          if (st.thing.alive) alive.vanish(st.thing)
          for (const ch of alive.chunks()) {
            send({ vanish: ch.id })
          }
          if (st.primarySurface) releaseBuffer(st.primarySurface.buffer)
          await nextFrames(2)
        },

        meta: () => ({
          renderer: handle.inspectHero?.().length ? 'hero-mesh' : 'voxel',
          ...(doc.heroMesh !== undefined ? { heroMesh: {
            descriptor: doc.heroMesh, ...(doc.heroLod1 !== undefined ? { lod1: doc.heroLod1 } : {}), ...alive.heroStatus(st.thing),
            instances: handle.inspectHero?.().map(h => ({
              id: h.skin.id, generation: h.skin.generation, size: h.live?.size ?? st.primarySize,
              bytes: h.skin.bytes, occupancyRevision: h.live?.revision ?? 0,
              occupancyBytes: h.live?.kinds.length ?? 0,
              lastDirtyBytes: h.live?.dirty?.size.reduce((a, b) => a * b, 1) ?? h.live?.kinds.length ?? 0,
              ...(h.livery ? { livery: h.livery.variant, liveryOn: !!h.liveryOn } : {}),
              ...(h.partMask !== undefined ? { partMask: h.partMask } : {}),
            })),
          } } : {}),
          thingId: st.thing.id,
          alive: st.thing.alive,
          carved: alive.carved(st.thing),
          riding: alive.riding === st.thing,
          inside: alive.inside,
          needsRepair: st.thing.state?.needsRepair ?? false,
          dentCount: alive.damage(st.thing)?.impactCount ?? 0,
          hoodDamage: Number((alive.damage(st.thing)?.hoodDamage ?? 0).toFixed(3)),
          impactCount: alive.damage(st.thing)?.impactCount ?? 0,
          crash: crashFieldStatus(),
          chunkCount: alive.chunks().filter((c) => c.parentId === st.thing.id).length,
          hasProvenance: !!st.provenance,
        }),
      }

      return handle
  }

  const presets: AssetWorkbenchAdapter['presets'] = (handle) => {
      const st = (handle as LoadedAssetHandle & { __state: VehicleInternalState }).__state
      const w = alive.where(st.thing)
      const baseFwd = FRONTS[(st.doc.motor.front ?? 0) & 3]
      let fwd: readonly [number, number, number] = w?.front ?? baseFwd
      if (!w) {
        const hulk = alive.chunks().find((c) => c.parentId === st.thing.id && c.cutKind === 4)
        if (hulk) {
          const [qx, qy, qz, qw] = hulk.piece.rot
          const tx = 2 * (qy * baseFwd[2] - qz * baseFwd[1])
          const ty = 2 * (qz * baseFwd[0] - qx * baseFwd[2])
          const tz = 2 * (qx * baseFwd[1] - qy * baseFwd[0])
          const fx = baseFwd[0] + qw * tx + (qy * tz - qz * ty)
          const fz = baseFwd[2] + qw * tz + (qx * ty - qy * tx)
          const fl = Math.hypot(fx, fz) || 1
          fwd = [fx / fl, 0, fz / fl]
        }
      }
      const axis = (st.doc.motor.front ?? 0) & 3
      const len = axis < 2 ? st.doc.size[0] : st.doc.size[2]
      const wide = axis < 2 ? st.doc.size[2] : st.doc.size[0]
      const tall = st.doc.size[1]
      // Cars keep their reviewed distances. A vehicle taller for its length (scooter, cable car) or longer than a car
      // (bus, tram) stands far enough away to be seen whole.
      const d = Math.max(len, wide, tall * (tall > 24 ? 2.8 : 2.45))
      const ahead = Math.max(22, tall * 1.15), beside = Math.max(37, len * 0.78)
      const off = (along: number, up: number, side: number) => orientOffset(fwd, along, up, side)
      // The Richter front emblem sits on the sloping bonnet, the rear one on the hatch.
      const badge = (front: boolean) => {
        const side = front ? 1 : -1
        const instance = handle.id === 'suv' && st.primaryPiece && heroInstance(st.primaryPiece, [0,0,0])
        if (!instance) return { offset: off(side * (len * 0.5 + 12),front ? 0.5 : 1.5,0),
          lookOffset: off(side * len * 0.42,-0.5,0), fov: 35 }
        // Centers in the reviewed real-GLB hero mesh's fine-cell coordinate system.
        const [x,y,z] = front ? [182.2,36.1,45] : [5.6,43.55,45]
        const matrix = instance.worldMat
        const center = handle.origin
        const target: [number,number,number] = [0,1,2].map(i =>
          matrix[i]*x + matrix[4+i]*y + matrix[8+i]*z + matrix[12+i] - center[i]) as [number,number,number]
        return { offset: front ? off(6.55,6.55,0) : off(-9.1,0.45,0), lookOffset: target, fov: 23 }
      }
      // The hosted podium can frame the driver's eye without mounting the car or transferring input to driving.
      const eye = st.doc.eye ?? st.doc.seats?.[0]?.map((v, i) => v + (i === 1 ? 12 : 0)) ?? st.doc.size.map(v => v / 2)
      const local = eye.map((v, i) => v - st.doc.size[i] / 2)
      const seat = off(local[0] * baseFwd[0] + local[2] * baseFwd[2], local[1], -local[0] * baseFwd[2] + local[2] * baseFwd[0])
      const behind = off(-10, 0.8, 0)
      // Through the driver's door glass from over it, down across the seats to the far footwell (#584).
      const eyeAlong = local[0] * baseFwd[0] + local[2] * baseFwd[2], eyeSide = -local[0] * baseFwd[2] + local[2] * baseFwd[0]
      const door = eyeSide < 0 ? -1 : 1
      return [
        // The camera stands 4 cells outside the door, 70 cm over the eye, looking down to the far footwell's floor.
        { name: 'side-glass', offset: off(-1, 16, door * (wide * 0.5 + 5)), lookOffset: off(eyeAlong + 1, local[1] - 9, -door), fov: 62 },
        { name: 'three-quarter', offset: off(d * 0.80, tall * 0.18 + 2.4, d * 0.66), lookOffset: [0, -0.5, 0], fov: 41 },
        { name: 'three-quarter-high', offset: off(d * 1.15, tall * 0.9 + 5, d * 0.95), lookOffset: [0, 0, 0], fov: 56 },
        { name: 'front', offset: off(len * 0.5 + ahead, tall * 0.18 + 1.4, 0), lookOffset: [0, -0.3, 0], fov: 40 },
        { name: 'rear', offset: off(-(len * 0.5 + ahead), tall * 0.18 + 1.4, 0), lookOffset: [0, -0.3, 0], fov: 40 },
        { name: 'side', offset: off(0, tall * 0.16 + 1.4, wide * 0.5 + beside), lookOffset: [0, -0.4, 0], fov: 41 },
        { name: 'top', offset: off(0, tall + d * 1.25, 2), lookOffset: [0, 0, 0], fov: 54 },
        { name: 'close', offset: off(d * 0.78, tall * 0.25 + 2.5, d * 0.62), lookOffset: [0, -0.4, 0], fov: 42 },
        { name: 'close-front', offset: off(len * 0.5 + 18, 1.4, wide * 0.35 + 11.5), lookOffset: off(len * 0.25, -0.8, 0), fov: 40 },
        { name: 'close-front-left', offset: off(len * 0.5 + 6.5, 4.8, -(wide * 0.54 + 23.5)), lookOffset: off(len * 0.24, -1.0, -1.2), fov: 40 },
        { name: 'close-rear', offset: off(-(len * 0.5 + 19), 1.4, -(wide * 0.40 + 12)), lookOffset: off(-len * 0.12, -0.5, 0), fov: 40 },
        { name: 'close-side', offset: off(4, 1, wide * 0.5 + 24), lookOffset: [0, -1, 0], fov: 42 },
        { name: 'close-badge-front', ...badge(true) },
        { name: 'close-badge-rear', ...badge(false) },
        { name: 'close-wheel', offset: off(len * 0.32, -1.5, wide * 0.5 + 16), lookOffset: off(len * 0.3, -4, wide * 0.38), fov: 38 },
        { name: 'engine-bay', offset: off(len * 0.88, tall * 0.44 + 7.5, wide * 0.5 + 15), lookOffset: off(len * 0.24, -1.0, 0), fov: 42 },
        { name: 'wreck-front', offset: off(len * 0.5 + 36, tall * 0.62 + 9, -(wide * 0.5 + 30)), lookOffset: off(len * 0.22, -1.5, 0), fov: 48 },
        { name: 'wreck-rear', offset: off(-(len * 0.5 + 34), tall * 0.65 + 9, wide * 0.5 + 26), lookOffset: off(-len * 0.05, -1.5, 0), fov: 48 },
        { name: 'seat', offset: behind, lookOffset: [seat[0] - behind[0], seat[1] - behind[1], seat[2] - behind[2]], fov: SEAT_FOV, seat: true },
        { name: 'night-front', offset: off(len * 0.5 + 38, 10.5, -20), lookOffset: off(len * 0.35, -4.0, 0), fov: 50, hour: 22.5 },
        { name: 'night-braking', offset: off(-(len * 0.5 + 38), 10.5, -16), lookOffset: off(-len * 0.35, -4.0, 0), fov: 50, hour: 22.5 },
        // On the car's axis (#584): the same framings with no sideways offset, so the left and right lamps are the same
        // distance from the camera and the output gates (sf/gates/night-lamps.mjs) can compare their blooms.
        { name: 'night-front-axis', offset: off(len * 0.5 + 38, 10.5, 0), lookOffset: off(len * 0.35, -4.0, 0), fov: 50, hour: 22.5 },
        { name: 'night-rear-axis', offset: off(-(len * 0.5 + 38), 10.5, 0), lookOffset: off(-len * 0.35, -4.0, 0), fov: 50, hour: 22.5 },
      ]
  }

  const paintOriginal = new WeakMap<object, { tint: VehicleHero['tint']; paintMaterialId: number | undefined }>()
  const actions: NonNullable<AssetWorkbenchAdapter['actions']> = {
      /** Inspect road effects without moving the car, its camera or its physics body. */
      async setSurface(handle, params, host) {
        const hero = (handle as LoadedAssetHandle & { __state: VehicleInternalState }).__state.primaryPiece?.hero
        if (!hero) throw new Error('setSurface requires a hero mesh')
        const speedKmh = Number(params.speedKmh ?? 0), heat = Number(params.heat ?? 0), grime = Number(params.grime ?? 0)
        const rain = params.rain === undefined ? undefined : Number(params.rain)
        if (!Number.isFinite(speedKmh) || speedKmh < 0 || [heat, grime, rain ?? 0].some(v => !Number.isFinite(v) || v < 0 || v > 1)) {
          throw new Error('setSurface requires a nonnegative speedKmh and heat, grime and rain in 0..1')
        }
        hero.surfacePreview = params.reset ? undefined : { speedKmh, heat, grime, rain }
        host.resetTaa?.()
        return { ok: true }
      },
      /** Live paint override for the viewer: `colour` is linear RGB 0..1 (omit for the variant's own),
       *  `material` an OEM paint id (0 fine flake, 1 pearl, 2 satin wrap, 3 brushed alloy, 4 solid gloss, 10 matte wrap) or null for the default. */
      async setPaint(handle, params, host) {
        const st = (handle as LoadedAssetHandle & { __state: VehicleInternalState }).__state
        const pieces = [st.primaryPiece, ...alive.chunks().filter((c) => c.parentId === st.thing.id).map((c) => c.piece)]
        const colour = Array.isArray(params.colour) ? params.colour.map(Number) : null
        if (colour && (colour.length !== 3 || colour.some((v) => !Number.isFinite(v)))) throw new Error('setPaint colour must be [r,g,b]')
        const material = params.material === null ? null : params.material === undefined ? undefined : Number(params.material)
        if (material !== undefined && material !== null && !PAINT_MATERIAL_IDS.has(material)) throw new Error('setPaint material must be a paint finish id (0..4, 10) or null')
        let painted = 0, changed = 0
        for (const piece of pieces) {
          // A viewer-only override: the worn hero is read each frame by heroInstance, and the paint is never baked back.
          const hero = piece?.hero as { tint?: VehicleHero['tint']; paintMaterialId?: number } | undefined
          if (!hero) continue
          if (!paintOriginal.has(hero)) paintOriginal.set(hero, { tint: hero.tint, paintMaterialId: hero.paintMaterialId })
          if (params.reset) {
            // Every workbench shot of a hero resets its paint (#938): a car never painted is left as it is, its frame history kept.
            const orig = paintOriginal.get(hero)!
            if (hero.tint !== orig.tint || hero.paintMaterialId !== orig.paintMaterialId) changed++
            hero.tint = orig.tint
            hero.paintMaterialId = orig.paintMaterialId
            painted++
            continue
          }
          changed++
          // Exactly [1,1,1] reads as "no custom colour" in hero-mesh, so nudge a pure white just below it.
          if (colour) hero.tint = [Math.min(colour[0], 0.999), colour[1], colour[2], 1]
          if (material === null) hero.paintMaterialId = paintOriginal.get(hero)!.paintMaterialId
          else if (material !== undefined) hero.paintMaterialId = material
          painted++
        }
        if (changed) host.resetTaa?.()
        return { ok: painted > 0, painted }
      },
      async setDamage(handle, params) {
        const st = (handle as LoadedAssetHandle & { __state: VehicleInternalState }).__state
        const w = alive.where(st.thing)
        if (!w || !st.thing.alive) return { ok: false, reason: 'vehicle not alive' }
        const corner = String(params.corner ?? 'fl').toLowerCase()
        const speed = Number(params.speed ?? 65)
        const push = Number(params.push ?? 5500)
        const count = Math.max(1, Math.min(6, Number(params.count ?? 1)))
        const axis = (st.doc.motor.front ?? 0) & 3
        const halfL = (axis < 2 ? st.doc.size[0] : st.doc.size[2]) * 0.44
        const halfW = (axis < 2 ? st.doc.size[2] : st.doc.size[0]) * 0.42
        const along = corner.startsWith('r') ? -halfL : corner.includes('hood') ? halfL * 0.84 : halfL
        const side = corner.endsWith('r') ? halfW : corner.endsWith('l') ? -halfW : corner.includes('fl') ? -halfW * 0.65 : corner.includes('fr') ? halfW * 0.65 : 0
        const upOff = Number(params.up ?? (corner.includes('hood') ? 2.2 : -1))
        const [ox, oy, oz] = orientOffset(w.front, along, upOff, side)
        const hitAt: [number, number, number] = [w.at[0] + ox, w.at[1] + oy, w.at[2] + oz]
        const nLen = Math.hypot(ox, oy, oz) || 1
        const worldNormal: [number, number, number] = [ox / nLen, 0, oz / nLen]
        for (let i = 0; i < count; i++) {
          alive.hit(st.thing, hitAt, worldNormal, speed, push)
        }
        await nextFrames(3)
        return { ok: true, corner, speed, damage: alive.damage(st.thing) }
      },

      async setLamps(handle, params) {
        const st = (handle as LoadedAssetHandle & { __state: VehicleInternalState }).__state
        const frontAxis = (st.doc.motor.front ?? 0) & 3
        const brake = Number(params.brake ?? 0)
        const reverse = Number(params.reverse ?? 0)
        const head = Number(params.head ?? 0)
        const lamps: [number, number, number, number] = [brake, reverse, head, frontAxis + 1]
        st.lamps = lamps
        if (st.primaryPiece) st.primaryPiece.lamps = lamps
        if (st.cabinPiece) st.cabinPiece.lamps = lamps
        await nextFrames(2)
        return { ok: true, lamps }
      },

      async enterSeat(handle, params) {
        const st = (handle as LoadedAssetHandle & { __state: VehicleInternalState }).__state
        const inside = params.inside !== false
        if (!st.thing.alive) return { ok: false, reason: 'vehicle not alive' }
        if (inside) {
          if (alive.riding !== st.thing) {
            alive.mount(st.thing)
            await nextFrames(2)
          }
          // A seat already taken is left and taken again: the head and the cabin's sway start from rest, as on a first
          // entry, whatever the last shot left (`view(true)` is a no-op from inside).
          if (alive.inside) alive.view(false)
          alive.view(true)
        } else {
          alive.view(false)
          if (alive.riding === st.thing) alive.mount(null)
        }
        await nextFrames(3)
        return { ok: true, riding: alive.riding === st.thing, inside: alive.inside }
      },

      async cleave(handle, params) {
        const st = (handle as LoadedAssetHandle & { __state: VehicleInternalState }).__state
        const w = alive.where(st.thing)
        if (!w || !st.thing.alive) return { ok: false, reason: 'vehicle not alive' }
        const axis = (st.doc.motor.front ?? 0) & 3
        const len = axis < 2 ? st.doc.size[0] : st.doc.size[2]
        const xFrac = Number(params.xFrac ?? 0.33)
        const cutOffset = orientOffset(w.front, len * xFrac, 0, 0)
        const right = orientOffset(w.front, 0, 0, 1)
        const eye: [number, number, number] = [
          w.at[0] + cutOffset[0] - right[0] * 16,
          w.at[1] + 1.8,
          w.at[2] + cutOffset[2] - right[2] * 16,
        ]
        send({
          cleave: {
            eye,
            normal: [w.front[0], 0, w.front[2]],
            e1: [right[0], 0.05, right[2]],
            e2: [0, 1, 0],
            theta: 0.58,
            reach: 42,
            slide: [w.front[0] * 14, 3, w.front[2] * 14],
          },
        })
        wake?.()
        await sleep(1050)
        await nextFrames(4)
        return { ok: true, carved: alive.carved(st.thing), chunks: alive.chunks().length }
      },

      async detachPanel(handle, params) {
        const st = (handle as LoadedAssetHandle & { __state: VehicleInternalState }).__state
        const w = alive.where(st.thing)
        if (!w || !st.thing.alive) return { ok: false, reason: 'vehicle not alive' }
        const corner = String(params.corner ?? 'fl').toLowerCase()
        const axis = (st.doc.motor.front ?? 0) & 3
        const halfL = (axis < 2 ? st.doc.size[0] : st.doc.size[2]) * 0.42
        const halfW = (axis < 2 ? st.doc.size[2] : st.doc.size[0]) * 0.40
        const along = corner === 'hood' ? halfL * 0.72 : corner.startsWith('r') ? -halfL : halfL
        const side = corner === 'hood' ? 0 : corner.endsWith('r') ? halfW : -halfW
        const off = orientOffset(w.front, along, 0, side)
        const hitAt: [number, number, number] = [w.at[0] + off[0], w.at[1] + off[1], w.at[2] + off[2]]
        const dirLen = Math.hypot(off[0], off[1], off[2]) || 1
        // High-speed physical sphere projectile + localized dent to trigger breakaway panel ejection in core
        send({
          ball: {
            from: [hitAt[0] + (off[0] / dirLen) * 16, hitAt[1] + 2, hitAt[2] + (off[2] / dirLen) * 16],
            speed: [-(off[0] / dirLen) * 130, -4, -(off[2] / dirLen) * 130],
            radius: 3.5,
            kind: 12 | (5 << 8),
          },
        })
        alive.hit(st.thing, hitAt, [off[0] / dirLen, 0, off[2] / dirLen], 108, 9500)
        wake?.()
        await sleep(240)
        await nextFrames(3)
        return { ok: true, corner, chunks: alive.chunks().length }
      },

      async shatter(handle) {
        const st = (handle as LoadedAssetHandle & { __state: VehicleInternalState }).__state
        const w = alive.where(st.thing)
        if (!w) return { ok: false, reason: 'vehicle position unknown' }
        // Detonate centered high above the front hood so downward blast impulse slams the charred hulk level and upright
        // onto all 4 melted tires with flames pouring out of the gutted engine bay instead of tilting it onto one side.
        send({
          blast: [w.at[0] + w.front[0] * 10, w.at[1] + 8.5, w.at[2] + w.front[2] * 10],
          radius: 10.5,
          spark: true,
        })
        wake?.()
        await sleep(2800)
        await nextFrames(4)
        return { ok: true, alive: st.thing.alive, chunks: alive.chunks().length }
      },

      async repair(handle, _params, host) {
        const st = (handle as LoadedAssetHandle & { __state: VehicleInternalState }).__state
        if (alive.riding === st.thing) {
          alive.view(false)
          alive.mount(null)
        }
        if (st.thing.alive && !alive.carved(st.thing)) {
          alive.repair(st.thing)
          st.lamps = [0, 0, 0, ((st.doc.motor.front ?? 0) & 3) + 1]
          if (st.primaryPiece) st.primaryPiece.lamps = st.lamps
          if (st.cabinPiece) st.cabinPiece.lamps = st.lamps
          for (const ch of alive.chunks()) send({ vanish: ch.id })
          // Wait for the physics worker to process the +3-cell repair lift and let gravity + suspension settle flush on the pavement!
          await sleep(160)
          let lastY = alive.where(st.thing)?.at[1] ?? NaN
          let stable = 0
          for (let f = 0; f < 30; f++) {
            await nextFrames(1)
            const curY = alive.where(st.thing)?.at[1] ?? NaN
            if (Number.isFinite(curY) && Number.isFinite(lastY) && Math.abs(curY - lastY) < 0.025) {
              if (++stable >= 4) break
            } else {
              stable = 0
            }
            lastY = curY
          }
          await nextFrames(3)
          await requireHero(st.thing)
          return { ok: true, method: 'in-place', alive: st.thing.alive }
        }
        // Respawn cleanly when cleaved/shattered into a non-living wreck — clear all leftover chunks/craters first!
        for (const ch of alive.chunks()) send({ vanish: ch.id })
        await host.clearStage?.()
        if (st.primarySurface) releaseBuffer(st.primarySurface.buffer)
        const resp = await spawnDoc(st.doc, st.spec, st.variant, st.detailId, host, st.thing)
        st.thing = resp.thing
        st.primaryPiece = resp.primaryPiece
        st.cabinPiece = resp.cabinPiece
        st.primaryKinds = resp.primaryKinds ?? null
        st.primarySurface = resp.primarySurface
        st.lamps = [0, 0, 0, ((st.doc.motor.front ?? 0) & 3) + 1]
        if (st.primaryPiece) st.primaryPiece.lamps = st.lamps
        if (st.cabinPiece) st.cabinPiece.lamps = st.lamps
        await nextFrames(3)
        return { ok: true, method: 'respawn', alive: st.thing.alive }
      },

      async stageScenario(handle, params, host) {
        const scenario = String(params.scenario ?? 'pristine')
        switch (scenario) {
          case 'pristine':
            await actions.repair(handle, {}, host)
            host.setHour?.(12.5)
            return { scenario, ok: true }
          case 'crashed-fl':
            await actions.repair(handle, {}, host)
            host.setHour?.(12.5)
            // Calibrated FL corner + hood-lip impact: unmistakable 3D crumpled sheet-metal buckling (popped FL hood
            // corner crease, crushed FL fender flare, dark shattered FL headlamp recess, bold spiderweb windshield
            // crack < 0.72, planted tilted FL wheel, and Stage-1 crisp white radiator steam hoodDamage ~0.46).
            await actions.setDamage(handle, { corner: 'fl', speed: 116, push: 10200, count: 1 }, host)
            await actions.setDamage(handle, { corner: 'fl-hood', speed: 98, push: 7400, up: 2.6, count: 1 }, host)
            // A low bumper-corner blow drives the crush back into the fender and sheds plastic and paint shards.
            await actions.setDamage(handle, { corner: 'fl', speed: 104, push: 8400, up: -3.2, count: 1 }, host)
            await sleep(1450)
            await nextFrames(4)
            return { scenario, ok: true }
          case 'sliced-engine':
            await actions.repair(handle, {}, host)
            host.setHour?.(12.5)
            await actions.cleave(handle, { xFrac: 0.33 }, host)
            return { scenario, ok: true }
          case 'wreck':
            await actions.repair(handle, {}, host)
            host.setHour?.(12.5)
            await actions.shatter(handle, {}, host)
            return { scenario, ok: true }
          case 'night-braking':
            await actions.repair(handle, {}, host)
            host.setHour?.(22.5)
            await actions.setLamps(handle, { brake: 1, head: 1, reverse: 0 }, host)
            return { scenario, ok: true }
          case 'night-front':
            await actions.repair(handle, {}, host)
            host.setHour?.(22.5)
            await actions.setLamps(handle, { brake: 0, head: 1.3, reverse: 0 }, host)
            return { scenario, ok: true }
          case 'driver-seat':
            await actions.repair(handle, {}, host)
            host.setHour?.(12.5)
            await actions.enterSeat(handle, { inside: true }, host)
            return { scenario, ok: true }
          default:
            throw new Error(`unknown vehicle scenario "${scenario}". Available: pristine, crashed-fl, sliced-engine, wreck, night-braking, night-front, driver-seat`)
        }
      },
  }

  return { type: 'vehicle', load, presets, actions }
}
