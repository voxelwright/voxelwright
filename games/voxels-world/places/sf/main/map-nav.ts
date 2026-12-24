import { GARAGE_SITES } from '../garage-sites.ts'
import { surfaceHeightAt } from './bridge-surface.ts'
// 3D Minimap, Full-Screen Map, GPS Navigation, classicVisit & CarPlay wiring extracted from `engine/page/main.ts`.
import { actions } from '../../../../../engine/page/actions.ts'
import { ON as BAY_ON, STREAM, mapData, placesData, releasePlacesData, underfoot } from '../../../../../engine/page/bay.ts'
import type { CarPlayFeature } from '../../../../../engine/page/features/carplay.ts'
import type { Cleave } from '../../../../../engine/page/cleave.ts'
import type { Arrival, EntryController } from '../../../../../engine/page/entry.ts'
import type { First } from '../../../../../engine/page/first.ts'
import type { AdBoardsFeature } from '../features/ad-boards.ts'
import type { AutoStoresFeature } from '../features/auto-stores.ts'
import type { GaragesFeature } from '../features/garages.ts'
import type { PoliceFeature } from '../features/police.ts'
import type { RacingFeature } from '../../../../../engine/page/features/racing.ts'
import type { Hud } from '../../../../../engine/page/hud.ts'
import type { Input } from '../../../../../engine/page/input.ts'
import { LOCAL } from '../../../../../engine/page/local.ts'
import { loading } from '../../../../../engine/page/loading.ts'
import type { Living } from '../../../../../engine/page/living.ts'
import { MIRRORS, type Marcher } from '../../../../../engine/page/march.ts'
import type { MapCameraSnapshot, MapSystem, MapSystemOptions } from '../../../../../engine/page/minimap.ts'
import { mapName } from '../../../../../engine/page/minimap/people.ts'
import type { MapPeople } from './map-people.ts'
import type { Ask } from '../../../../../engine/page/mover.ts'
import type { PlacesPayload } from '../../../src/neighborhood.ts'
import type { Me } from '../../../../../engine/page/person.ts'
import type { PillarsLoop } from '../../../../../engine/page/pillars-loop.ts'
import type { Pose } from '../../../../../engine/page/realms.ts'
import type { Recorder } from '../../../../../engine/page/recorder.ts'
import type { RadioState } from '../../../../../engine/page/sound/radio.ts'
import { releaseBuffer } from '../../../../../engine/page/wasm.ts'
import { M, type Core } from '../../../../../engine/page/main/types.ts'

/** Minimal FeatureRegistry surface needed to start CarPlay alongside the minimap. */
export interface MapNavFeatures {
  started(id: 'carplay'): boolean
  start(id: 'carplay', init: CarPlayInit): CarPlayFeature
}

type CarPlayInit = Parameters<CarPlayFeature['init']>[0]

export interface MapNavDeps {
  readonly device: GPUDevice
  readonly gpu: { readonly format: GPUTextureFormat; readonly sceneFormat: GPUTextureFormat }
  readonly controls: Input
  readonly over: Hud
  readonly march: Pick<Marcher, 'day'>
  readonly alive: Living
  readonly me: Me
  readonly pose: Pose
  readonly core: Pick<Core, 'ground_at' | 'feet_at' | 'top_at' | 'paving_at' | 'bay_bridge_y'>
  readonly getInner: () => object
  readonly mover: { postMessage(ask: Ask): void }
  readonly getShadow: () => { postMessage(msg: unknown): void } | null
  readonly nearMain: (core: object, x: number, z: number, velocity?: readonly [number, number]) => Promise<boolean>
  readonly jumpEye: (to: Partial<Pose>) => void
  readonly first: First | null
  readonly seen: { readonly near: number }
  readonly arrivalAsked: boolean
  readonly stageWorkbench: boolean
  readonly nearPicture: Promise<void>
  readonly afterDissolve: Promise<void>
  readonly watchers: Set<(gap: number) => void>
  readonly features: MapNavFeatures
  readonly getRacing: () => Pick<RacingFeature, 'mapLayer'> | null
  readonly playLayer: NonNullable<MapSystemOptions['layer']>
  readonly getPoliceFeat: () => Pick<PoliceFeature, 'mapLayer'> | null
  readonly getGaragesFeat: () => Pick<GaragesFeature, 'markers'> | null
  readonly getStoresFeat: () => Pick<AutoStoresFeature, 'markers'> | null
  readonly getAdBoardsFeat: () => Pick<AdBoardsFeature, 'markers'> | null
  readonly getPaused: () => boolean
  readonly getCleave: () => Pick<Cleave, 'clear'> | null
  readonly getResetTeardown: () => Promise<void> | null
  readonly getResetGen: () => number
  readonly getResetInProgress: () => boolean
  readonly getTelemetry: () => Pick<Recorder, 'noteTeleport'> | null
  readonly getLoaderDismissed: () => boolean
  readonly getEars: () => { readonly radio: { readonly state: RadioState } } | null
  readonly getHour: () => number | null
  readonly getPillars: () => Pick<PillarsLoop, 'cameraFeed'> | null
  /** Who else is here and the player's own car, for both maps (map-people.ts). */
  readonly people: MapPeople
  readonly getFlags: () => number
  readonly setFlags: (flags: number) => void
  readonly onMapSys?: (mapSys: MapSystem) => void
}

export interface MapNavController {
  readonly mapSys: MapSystem | null
  readonly cachedPlaces: PlacesPayload | null
  readonly visiting: number
  entryCtrl: EntryController | null
  /** Makes the controller for trips where the page has none of the first view's own (a shared city): used the first time one is asked for. */
  makeTrips: (() => Promise<EntryController | null>) | null
  ensurePlacesPayload(): Promise<PlacesPayload | null>
  ensureMapSystem(): Promise<MapSystem | null>
  ensureMap(): Promise<boolean>
  ensureCarplay(): void
  classicVisit(x: number, z: number, name: string): Promise<void>
}

/** Sets up the 3D minimap, fullscreen map, GPS navigation, `classicVisit`, CarPlay startup, and `KeyM` binding. */
export function createMapNav(deps: MapNavDeps): MapNavController {
  const {
    device, gpu, controls, over, march, alive, me, pose, core,
    getInner, mover, getShadow, nearMain, jumpEye, first, seen,
    arrivalAsked, stageWorkbench, nearPicture, afterDissolve, watchers, features,
    getRacing, getPoliceFeat, getGaragesFeat, getStoresFeat, getAdBoardsFeat, getPaused, getCleave,
    getResetTeardown, getResetGen, getResetInProgress, getTelemetry,
    getLoaderDismissed, getEars, getHour,
    getPillars, getFlags, setFlags, onMapSys, people,
  } = deps

  let mapSys: MapSystem | null = null
  let cachedPlaces: PlacesPayload | null = null
  let mapLastX = pose.x, mapLastZ = pose.z, mapLastT = performance.now(), mapSpeed = 0
  let townCenter: [number, number] | null = null
  let entryCtrl: EntryController | null = null
  let makeTrips: (() => Promise<EntryController | null>) | null = null
  /** Trips from the map under way (`onVisit`): the Cleave is held over while any is (#332). */
  let visiting = 0
  let sfMapPromise: Promise<boolean> | null = null
  let sfPlacesPromise: Promise<PlacesPayload | null> | null = null

  const ensurePlacesPayload = (): Promise<PlacesPayload | null> => {
    if (!BAY_ON) return Promise.resolve(null)
    return (sfPlacesPromise ??= placesData().then((buf) => {
      if (!buf) { sfPlacesPromise = null; return null }
      try {
        const parsed = JSON.parse(new TextDecoder().decode(buf)) as PlacesPayload
        if (!parsed || !Array.isArray(parsed.shops) || !Array.isArray(parsed.plazas)) { sfPlacesPromise = null; return null }
        cachedPlaces = parsed
        mapSys?.setPlacesData(parsed)
        releasePlacesData()
        return parsed
      } catch {
        sfPlacesPromise = null
        return null
      } finally {
        releaseBuffer(buf)
      }
    }).catch(() => { sfPlacesPromise = null; return null }))
  }

  let navDataMod: typeof import('../../../../../engine/page/nav-data.ts') | null = null
  let mapSysPromise: Promise<MapSystem | null> | null = null
  /** A trip from the map: the arrival's drops down to a street place (entry.ts), on foot; without it the eye is put over the place. */
  const trip = async (x: number, z: number, name: string, cam: MapCameraSnapshot, spot?: Arrival['spot']) => {
    // The trip is asked for: the Cleave is over, and held so until the eye is there (`stepSpells`, #332). The mover's
    // world goes ahead to where it ends at once, and the eye follows seconds later (a dive, a still, a plain wait).
    getCleave()?.clear()
    visiting++
    try {
      const teardown = getResetTeardown()
      if (teardown) await teardown
      getTelemetry()?.noteTeleport({ reason: 'visit' })
      if (!entryCtrl && makeTrips) {
        const make = makeTrips
        entryCtrl = await make().catch((e: unknown) => { console.warn('trips from the map could not be made ready:', e); return null })
      }
      if (entryCtrl) await entryCtrl.visit(x, z, name, cam, spot)
      else await classicVisit(x, z, name)
    } finally { visiting-- }
  }
  const ensureMapSystem = (): Promise<MapSystem | null> => {
    if (mapSys) return Promise.resolve(mapSys)
    return (mapSysPromise ??= Promise.all([import('../../../../../engine/page/minimap.ts'), import('../../../../../engine/page/nav-data.ts')]).then(([{ createMapSystem }, navMod]) => {
      navDataMod = navMod
      mapSys = createMapSystem({
        garages: GARAGE_SITES,
        device, format: gpu.format, input: controls, hud: over,
        layer: (ctx, map) => { getRacing()?.mapLayer(ctx, map); getPoliceFeat()?.mapLayer(ctx, map); deps.playLayer(ctx, map) },
        markers: () => [...(getGaragesFeat()?.markers() ?? []), ...(getStoresFeat()?.markers() ?? []), ...(getAdBoardsFeat()?.markers() ?? [])],
        day: () => march.day,
        engaged: () => first?.engaged ?? true,
        paused: () => getPaused(),
        player: () => {
          const r = alive.rider, f = me.feet
          const x = r ? r.at[0] / M : f ? f.at[0] / M : pose.x
          const y = r ? r.at[1] / M : f ? f.at[1] / M : pose.y
          const z = r ? r.at[2] / M : f ? f.at[2] / M : pose.z
          // Heading: use rider yaw when driving, camera yaw when walking/flying so minimap rotates responsively with look!
          const yaw = r ? r.yaw : pose.yaw
          const now = performance.now(), dt = Math.max(0.016, (now - mapLastT) / 1000)
          if (dt > 0.04) {
            const inst = Math.hypot(x - mapLastX, z - mapLastZ) / dt
            mapSpeed += (Math.min(120, inst) - mapSpeed) * 0.25
            mapLastX = x; mapLastZ = z; mapLastT = now
          }
          const tel = alive.telemetry
          const liveSpeed = tel ? tel.kmh / 3.6 : mapSpeed
          return { x, y, z, yaw, speed: liveSpeed, driving: !!r, flying: !r && !me.on, drifting: tel?.drifting ?? false, slip: tel?.slip ?? 0 }
        },
        onEngage: () => { void ensureMap() },
        onOpen: () => { entryCtrl?.cancelDive() },
        onVisit: (x, z, name, cam) => trip(x, z, name, cam),
        people: people.people,
        myCar: people.myCar,
        goTo: {
          why: (by) => visiting ? 'You are already on your way' : people.why(by),
          go: (by, cam) => {
            const who = people.people().find((p) => p.by === by)
            if (who) void trip(who.x, who.z, mapName(who.name, 24), cam, (_stand, ground) => people.spot(by, ground))
          },
        },
      })
      if (cachedPlaces) mapSys.setPlacesData(cachedPlaces)
      onMapSys?.(mapSys)
      return mapSys
    }).catch((e: unknown) => { mapSysPromise = null; console.warn('minimap init failed:', e); return null }))
  }

  const loadSfMap = (tries: number): Promise<boolean> => Promise.all([ensureMapSystem(), mapData()]).then(([ms, bytes]) => {
    const parsed = bytes && navDataMod ? navDataMod.parseMap(bytes, LOCAL?.name ?? 'San Francisco') : null
    if (parsed && ms) {
      ms.setMapData(parsed)
      if (arrivalAsked && !getLoaderDismissed()) loading.progress(0.96)
      if (seen.near) void ensurePlacesPayload()
      return true
    }
    if (tries > 1) return new Promise<boolean>((r) => setTimeout(() => void loadSfMap(tries - 1).then(r), 8000))
    return false
  })

  const ensureMap = (): Promise<boolean> => {
    if (mapSys?.ready) { if (seen.near) void ensurePlacesPayload(); return Promise.resolve(true) }
    if (!BAY_ON) return ensureMapSystem().then((ms) => { if (!ms || !navDataMod) return false; townCenter = [pose.x, pose.z]; ms.setMapData(navDataMod.buildTownMap(core, pose.x, pose.z)); return true })
    return (sfMapPromise ??= loadSfMap(3).then((ok) => { if (!ok) sfMapPromise = null; return ok }))
  }

  const classicVisit = async (x: number, z: number, name: string) => {
    const teardown = getResetTeardown()
    if (teardown) await teardown
    const gen = getResetGen()
    const gx = Math.round(x * M), gz = Math.round(z * M)
    over.notice(`Going to ${name}…`, 2500)
    if (alive.riding) alive.mount(null)
    if (me.on) me.walk(false)
    if (STREAM) {
      const inner = getInner()
      mover.postMessage({ bay: [gx, gz] } as never)
      getShadow()?.postMessage({ bay: [gx, gz] } as never)
      await Promise.race([underfoot(inner, gx, gz), new Promise((r) => setTimeout(r, 6000))])
      if (getResetGen() !== gen) return
      void nearMain(inner, gx, gz)
    }
    const baseFloor = Math.max(core.ground_at(gx, gz), core.feet_at(gx, gz))
    const rawBridgeY = core.bay_bridge_y
    const bridgeY = rawBridgeY ? (x: number, z: number, layer: number) => rawBridgeY.call(core, x, z, layer) : undefined
    const floor = surfaceHeightAt(baseFloor, bridgeY, gx, gz) / M
    jumpEye({ x, y: Math.max(12, floor + 22), z, pitch: -0.22 })
    over.notice(`Arrived at ${name}`, 3000)
  }

  const startCarplay = () => {
    if (!alive.seatEnabled) return
    if (features.started('carplay')) return
    features.start('carplay', {
      device, format: gpu.sceneFormat, living: alive,
      minimap: () => mapSys,
      radio: () => getEars()?.radio.state ?? null,
      hour: () => getHour() ?? 12,
      district: () => document.getElementById('where')?.firstElementChild?.textContent?.trim() ?? '',
      cameraFeed: (id: string) => getPillars()?.cameraFeed(id) ?? null,
      enabled: () => alive.seatEnabled,
    })
  }

  if (BAY_ON) void nearPicture.then(() => ensureMap())
  if (!LOCAL) void ensureMapSystem().then(() => startCarplay())
  // The arrival opens on the map (#711): defer minimap + map.bin until after `nearPicture` so it overlaps the loader dissolve instead of stalling cold boot (#840).
  else {
    void nearPicture.then(() => { setTimeout(() => { void (arrivalAsked ? ensureMap() : ensureMapSystem()) }, 0) })
    if (stageWorkbench) startCarplay()
    else void afterDissolve.then(startCarplay)
  }

  watchers.add((gap) => {
    people.step(gap / 1000)
    mapSys?.frame(gap / 1000)
    if (!BAY_ON && townCenter && navDataMod && Math.hypot(pose.x - townCenter[0], pose.z - townCenter[1]) > 650) {
      townCenter = [pose.x, pose.z]
      mapSys?.setMapData(navDataMod.buildTownMap(core, pose.x, pose.z))
    }
  })

  const onMapKey = (e: KeyboardEvent) => {
    if (getResetInProgress()) return true
    if (e.repeat || e.ctrlKey || e.metaKey || e.altKey) return false
    if (e.shiftKey) { setFlags(getFlags() ^ MIRRORS); return true }
    if (first && !first.engaged) return false
    if (mapSys) mapSys.toggle()
    else void ensureMapSystem().then((ms) => ms?.toggle())
    return true
  }
  let boundMapCode = actions.codeOf('map')
  let unbindMap: (() => void) | void = controls.always(boundMapCode, onMapKey)
  actions.onChange(() => {
    const next = actions.codeOf('map')
    if (next === boundMapCode) return
    unbindMap?.()
    boundMapCode = next
    unbindMap = controls.always(boundMapCode, onMapKey)
  })

  return {
    get mapSys() { return mapSys },
    get cachedPlaces() { return cachedPlaces },
    get visiting() { return visiting },
    get entryCtrl() { return entryCtrl },
    set entryCtrl(ctrl: EntryController | null) { entryCtrl = ctrl },
    get makeTrips() { return makeTrips },
    set makeTrips(make: (() => Promise<EntryController | null>) | null) { makeTrips = make },
    ensurePlacesPayload,
    ensureMapSystem,
    ensureMap,
    ensureCarplay: startCarplay,
    classicVisit,
  }
}
