// Racing bootstrap extracted from engine/page/main.ts (#704, #661):
// starts tyre rubber and racing mix, lazily loads the Race Tuner (F9), and in Bay free-roam
// wires the Quick Race feature (F6 menu, grid/reset placement, checkpoint beacons, and race always-keys).
import { actions } from '../../../../../engine/page/actions.ts'
import { getActiveAppHsm } from '../../../../../engine/runtime/app-hsm.ts'
import { RoadGraphStreamPredictor } from '../../../../../engine/page/road-stream.ts'
import { ON as BAY_ON, keepRaceCorridor, warm, withGroundAt } from '../../../../../engine/page/bay.ts'
import { boxes as boxEdit, type Edit } from '../../../../../engine/page/edits.ts'
import type { Feature } from '../../../../../engine/page/feature-registry.ts'
import type { RaceTunerFeature } from '../../../../../engine/page/features/race-tuner.ts'
import type { RacingMixFeature, RacingMixInit } from '../../../../../engine/page/features/racing-mix.ts'
import type { RacingFeature } from '../../../../../engine/page/features/racing.ts'
import type { TireRubberFeature, TireRubberInit } from '../../../../../engine/page/features/tire-rubber.ts'
import type { Fog } from '../../../../../engine/page/fog.ts'
import type { Hud } from '../../../../../engine/page/hud.ts'
import type { Input } from '../../../../../engine/page/input.ts'
import type { Link } from '../../../../../engine/page/link.ts'
import { fineCar, type Living, type Thing } from '../../../../../engine/page/living.ts'
import { LOCAL, PUBLIC_RELEASE } from '../../../../../engine/page/local.ts'
import type { Marcher } from '../../../../../engine/page/march.ts'
import type { Ask } from '../../../../../engine/page/mover.ts'
import type { PacingFeature } from '../../../../../engine/page/features/pacing.ts'
import type { Me } from '../../../../../engine/page/person.ts'
import type { PillarsLoop } from '../../../../../engine/page/pillars-loop.ts'
import type { PoliceFeature } from '../features/police.ts'
import type { Mixer } from '../../../../../engine/page/sound/mixer.ts'
import type { Street } from '../../../../../engine/page/street-api.ts'
import type { StudioExtension } from '../../../../../engine/page/studio/types.ts'

/** Cells in a metre. */
const M = 10

const headingQuat = (front: number, heading: number): [number, number, number, number] => {
  const own = [0, Math.PI, -Math.PI / 2, Math.PI / 2][front] ?? 0
  return [0, Math.sin((own - heading) * 0.5), 0, Math.cos((own - heading) * 0.5)]
}

/** Minimal FeatureRegistry surface needed to start boot racing features and register lazy ones. */
export interface RacingBootFeatures {
  start(id: 'tireRubber', init: TireRubberInit): TireRubberFeature
  start(id: 'racingMix', init: RacingMixInit): RacingMixFeature
  registerAndStart<F extends Feature<string, unknown>>(feature: F, init: F extends Feature<string, infer I> ? I : never): F
}

export interface RacingBootDeps {
  readonly features: RacingBootFeatures
  readonly alive: Living
  readonly me: Me
  readonly march: Marcher
  readonly pacing: PacingFeature
  readonly controls: Input
  readonly over: Hud
  readonly waitForGrid: (x: number, z: number) => Promise<void>
  readonly world: { raceLine?: Float64Array | null; readonly stats: { readonly stale: number } }
  readonly marine: Fog
  readonly device: GPUDevice
  readonly sceneFormat: GPUTextureFormat
  readonly studioWanted: boolean
  readonly far: Link | null
  readonly core: {
    ground_at(x: number, z: number): number
    bay_tunnel_y?(x: number, z: number): number
  }
  readonly pose: { x: number; y: number; z: number }
  readonly mover: { postMessage(ask: Ask): void }
  readonly getInner: () => object
  readonly getShadow: () => { postMessage(msg: unknown): void } | null
  readonly getPillars: () => Pick<PillarsLoop, 'onTireSkid'> | null
  readonly getEars: () => { readonly mixer: Mixer | undefined } | null
  readonly getStreetLife: () => Street | null
  readonly getPoliceFeat: () => PoliceFeature | null
  readonly getHour: () => number | null
  readonly setHour: (h: number | null) => void
  readonly make: (edit: Edit, at: [number, number, number]) => void
  readonly registerStudio: (ext: StudioExtension) => (() => void) | void
  readonly onRaceTuner?: (rt: RaceTunerFeature) => void
  readonly onRacing?: (r: RacingFeature) => void
}

export interface RacingBootHandle {
  readonly raceTuner: RaceTunerFeature | null
  readonly racing: RacingFeature | null
  readonly ensureRacing: (() => Promise<RacingFeature>) | null
}

/** Boots tyre rubber, racing mix, the Race Tuner (F9), and Bay Quick Races (F6). */
export async function initRacingBoot(deps: RacingBootDeps): Promise<RacingBootHandle> {
  const {
    features, alive, me, march, pacing, controls, over, world, marine,
    device, sceneFormat, studioWanted, far, core, pose, mover,
    getInner, getShadow, getPillars, getEars, getStreetLife, getPoliceFeat,
    getHour, setHour, make, registerStudio, onRaceTuner, onRacing,
  } = deps

  // Racing (features/): rubber that lasts lap after lap where the driven car slides, what the race does to the mix,
  // and the Race Tuner (F9), each knob reaching the engine.
  features.start('tireRubber', { stamp: (st) => getPillars()?.onTireSkid(st) })
  const racingMix = features.start('racingMix', {
    mixer: () => getEars()?.mixer,
    pursuit: () => (getStreetLife()?.trafficAiStats().activeEmergency ?? 0) > 0 || Boolean(getPoliceFeat()?.active),
  })
  if (PUBLIC_RELEASE) return { racing: null, raceTuner: null, ensureRacing: null }

  let raceTuner: RaceTunerFeature | null = null
  let raceTunerPromise: Promise<RaceTunerFeature> | null = null
  const ensureRaceTuner = () => (raceTunerPromise ??= import('../../../../../engine/page/features/race-tuner.ts').then(({ raceTunerFeature }) => {
    const rt = features.registerAndStart(raceTunerFeature, {
      apply: {
        tireGrip: (v) => { alive.tune.tireGrip = v },
        driftBias: (v) => { alive.tune.driftBias = v },
        slideHold: (v) => { alive.tune.slideHold = v },
        breakThrough: (v) => { alive.tune.breakThrough = v },
        weightBalance: (v) => { alive.tune.weightBalance = v },
        steerCurve: (v) => { alive.tune.steerCurve = v },
        chaseSpring: (v) => { alive.tune.chaseSpring = v },
        chaseFov: (v) => { alive.tune.chaseFov = v },
        chaseDistance: (v) => { alive.tune.chaseDistance = v },
        chaseHeight: (v) => { alive.tune.chaseHeight = v },
        chasePitch: (v) => { alive.tune.chasePitch = v },
        chaseJolt: (v) => { alive.tune.chaseJolt = v },
        tyreCues: (v) => { alive.tune.tyreCues = v },
        crashFeel: (v) => { alive.tune.crashFeel = v },
        // (The player's Motion blur strength at 0, off, wins over the knob.)
        motionBlur: (v) => march.setMotionBlur(pacing.motionBlur > 0 ? v : 0),
        neonIntensity: (v) => { march.neonGain = v },
        duckGain: (v) => { racingMix.duckScale = v },
      },
      register: registerStudio,
    })
    raceTuner = rt
    onRaceTuner?.(rt)
    return rt
  }))
  if (!LOCAL || studioWanted) await ensureRaceTuner()
  controls.always('F9', (e) => {
    if (e.repeat || studioWanted) return false
    if (raceTuner) raceTuner.toggle()
    else void ensureRaceTuner().then((rt) => rt.toggle())
    return true
  })

  let racing: RacingFeature | null = null
  let ensureRacing: (() => Promise<RacingFeature>) | null = null

  // Races (#704, features/racing.ts): San Francisco's courses, on a page that runs its world alone. F6 opens the Quick
  // Race menu; while a race runs R restarts it (before rain or the radio hear R), X fires the special ability and the
  // finish card takes R, N and F. A key the race does not want goes on to the page as before.
  if (BAY_ON && !far) {
    let menuMode: (() => void) | null = null
    const drivenCar = (): Thing | null => (alive.driving && (alive.driving.controls ?? 'drive') === 'drive' ? alive.driving : null)
    const placeCar = (car: Thing, x: number, y: number, z: number, heading: number) => {
      // (`heading` is clockwise from north, as the courses have it; headingQuat takes the angle of (dx, dz) from +x.)
      alive.place(car, [x, y, z], headingQuat(car.motor.front, heading - Math.PI / 2))
      alive.kick(car, [0, 0, 0])
    }
    // The solver can answer a spawn after F6. Remove only that unclaimed car, never a car the player is riding.
    const canPlace = (car: Thing, ridden: Thing | null, isCurrent: () => boolean) => {
      if (!car?.alive) return false
      if (isCurrent()) return true
      if (!ridden && alive.riding !== car) alive.vanish(car)
      return false
    }
    const grid = async (xM: number, zM: number, heading: number, isCurrent: () => boolean): Promise<boolean> => {
      const x = Math.round(xM * M), z = Math.round(zM * M)
      getStreetLife()?.warmAt(x, z)
      // The eye goes over the start first, so the ground there is made (the car follows it once it is placed).
      if (!alive.riding) { me.walk(false); pose.x = xM; pose.z = zM; pose.y = Math.max(pose.y, core.ground_at(x, z) / M + 30) }
      const ridden = drivenCar()
      // Driving already (F6 from a car, or the finish card's next race), the eye rides with the car and cannot go
      // ahead of it: the start's land is fetched, the car goes there, and the world is made round it before the grid.
      // (Before, the countdown began over the old place and the start was made round the car as it counted.)
      if (ridden) {
        mover.postMessage({ bay: [x, z] } as never); getShadow()?.postMessage({ bay: [x, z] } as never)
        const inner = getInner()
        const placed = await withGroundAt(inner, [{ x, z }], 64, 8000, ([ready]) => {
          if (!isCurrent() || !ready || getInner() !== inner || !ridden.alive) return false
          const g0 = core.ground_at(x, z)
          if (!(g0 > -25)) return false
          placeCar(ridden, x, g0 + 8, z, heading)
          return true
        })
        if (!placed || !isCurrent()) return false
        for (const until = performance.now() + 8000; performance.now() < until && Math.hypot(pose.x - xM, pose.z - zM) > 40;) {
          await new Promise((r) => setTimeout(r, 50))
          if (!isCurrent()) return false
        }
        // (The eye never came: the count would run over the old place. Better said than raced there.)
        if (Math.hypot(pose.x - xM, pose.z - zM) > 40) return false
      }
      const t0 = performance.now()
      let g = core.ground_at(x, z)
      while (performance.now() - t0 < 8000) {
        g = core.ground_at(x, z)
        if (g > -25 && world.stats.stale === 0 && performance.now() - t0 > 400) break
        await new Promise((r) => setTimeout(r, 150))
        if (!isCurrent()) return false
      }
      if (!(g > -25)) return false
      const car = ridden ?? await alive.spawn(fineCar([x, g + 5, z]))
      if (!canPlace(car, ridden, isCurrent)) return false
      placeCar(car, x, g + 8, z, heading)
      if (alive.riding !== car) alive.mount(car)
      return true
    }
    let racingPromise: Promise<RacingFeature> | null = null
    // The course's download (#1661): ending the race or asking for another course stops it.
    let corridor: AbortController | null = null
    ensureRacing = () => (racingPromise ??= import('../../../../../engine/page/features/racing.ts').then(({ racingFeature }) => {
      const r = features.registerAndStart(racingFeature, {
        courses: () => fetch(new URL('races/sf-courses.json', location.href)).then((res) => (res.ok ? res.json() : Promise.reject(new Error(`sf-courses.json: ${res.status}`)))),
        mount: over.panel('race'),
        kit: { adopt: (root) => { void import(/* @vite-ignore */ new URL('../../../../../engine/kit/src/index.js', import.meta.url).href).then((k: { adopt(root?: Element): void }) => k.adopt(root)).catch(() => {}) } },
        ground: (xM, zM) => { const g = core.ground_at(Math.round(xM * M), Math.round(zM * M)); return g > -25 ? g / M : null },
        bore: (xM, zM) => { const y = core.bay_tunnel_y?.(Math.round(xM * M), Math.round(zM * M)) ?? -1_000_000_000; return y > -1_000_000 ? y / M : null },
        car: () => {
          const r = drivenCar()
          if (!r) return null
          const w = alive.where(r), tel = alive.telemetry
          if (!w) return null
          return { x: w.at[0], y: w.at[1], z: w.at[2], yaw: Math.atan2(w.front[0], -w.front[2]), kmh: tel?.kmh ?? 0, rpm: tel?.rpm ?? 0, drifting: tel?.drifting ?? false }
        },
        grid,
        async streamCourse(line, corners) {
          world.raceLine = line
          corridor?.abort()
          corridor = null
          if (!line || line.length < 4) return
          const signal = (corridor = new AbortController()).signal
          const hint = new RoadGraphStreamPredictor().predict(null, {
            x: line[0] / M, z: line[1] / M, line, lookX: 0, lookZ: -1, vx: 0, vz: 0,
            steer: 0, brake: 0, handbrake: false, yawRate: 0,
          })
          // Every object a lap can ask for goes to the content-addressed store (#1623): what the car needs first before
          // the countdown, the rest during the race. A failure here still races: what did not come is asked for as before.
          await Promise.all([
            keepRaceCorridor(line, signal).catch(() => null),
            warm(line[0], line[1], 1100, undefined, hint, corners), deps.waitForGrid(line[0], line[1]),
          ])
        },
        drive: alive.race,
        wrecked: () => !!alive.riding?.state?.wrecked,
        // A wreck's (or R's) reset (#704): the car it drives, else one made for someone on foot, put down on the course
        // facing the race's way, still, and refitted leaving `wear` of its crumple reserve spent; its fire goes out.
        reset: async (xM, zM, heading, yM, wear, isCurrent) => {
          const x = Math.round(xM * M), z = Math.round(zM * M)
          const g = yM !== null ? yM * M : core.ground_at(x, z)
          if (!(g > -25)) return false
          const ridden = drivenCar()
          const car = ridden ?? await alive.spawn(fineCar([x, g + 5, z]))
          if (!canPlace(car, ridden, isCurrent)) return false
          placeCar(car, x, g + 8, z, heading)
          if (alive.riding !== car) alive.mount(car)
          alive.refit(car, wear)
          return true
        },
        mend: () => { const r = drivenCar(); if (r) alive.repair(r) },
        throttle: () => actions.held(controls, 'moveForward') || controls.held('ArrowUp'),
        nitroKey: () => actions.held(controls, 'sprint') || controls.held('ShiftRight'),
        look: (config) => {
          const was = { hour: getHour(), rain: march.rain, fog: marine.strength }
          setHour(config.timeOfDay.hour); march.rain = config.weather.rain; marine.strength = config.timeOfDay.fog
          return () => { setHour(was.hour); march.rain = was.rain; marine.strength = was.fog }
        },
        modal: (open) => {
          menuMode?.(); menuMode = null
          const hsm = getActiveAppHsm()
          if (open) {
            hsm.releasePointerLock('race-menu')
            const popModal = hsm.pushModal({ id: 'race-menu', kind: 'race-menu', priority: 10, pausesSim: true, releasesPointerLock: false, blocksSettingsEscape: true })
            const popInput = controls.push({ name: 'race-menu', solid: true, key: () => false })
            menuMode = () => { popModal(); popInput() }
          }
        },
        shared: () => !!far,
        street: () => getStreetLife(),
        breakers: () => fetch(new URL('races/breakers.json', location.href)).then((res) => (res.ok ? res.json() : Promise.reject(new Error(`breakers.json: ${res.status}`)))),
        edit: (data, box) => make(boxEdit(data, box), [Math.round((box[0] + box[3]) / 2), Math.round((box[1] + box[4]) / 2), Math.round((box[2] + box[5]) / 2)]),
        mixer: () => getEars()?.mixer ?? null,
        notice: (text, ms) => { over.notice(text, ms) },
        beacons: () => import('../../../../../engine/page/racing/checkpoints.ts').then(({ checkpointBeacons }) => checkpointBeacons(device, sceneFormat)),
      })
      racing = r
      onRacing?.(r)
      return r
    }))
    if (!LOCAL) await ensureRacing()
    // (`always` keeps one act a key: the menu takes its Enter and Escape on its own dialog, so the race claims no key
    // another part of the page has, such as Enter for the Make bar, hud.ts. test/racing-feature.mjs holds this.)
    const RACE_ACTIONS = ['reload', 'special', 'radioNext', 'vehicle', 'vehicleAction'] as const
    const raceKey = (e: KeyboardEvent) => {
      if (racing) {
        if (e.code !== 'F6' && !racing.menu?.isOpen) {
          const tried = new Set<string>()
          for (const id of RACE_ACTIONS) {
            if (!actions.matches(id, e.code)) continue
            const def = actions.spec(id).defaultCode
            if (tried.has(def)) continue
            tried.add(def)
            const mapped = def === e.code ? e : { code: def, repeat: e.repeat, target: e.target, preventDefault: () => e.preventDefault() }
            if (racing.key(mapped)) return true
          }
          return false
        }
        return racing.key(e)
      }
      if (e.code === 'F6' && !e.repeat) {
        void ensureRacing!().then((r) => r.key(e))
        return true
      }
      return false
    }
    controls.always('F6', raceKey)
    let unbindRace: (() => void)[] = []
    const syncRaceKeys = () => {
      for (const u of unbindRace) u()
      unbindRace = []
      const seen = new Set<string>(['F6'])
      for (const id of RACE_ACTIONS) {
        const code = actions.codeOf(id)
        if (seen.has(code)) continue
        seen.add(code)
        const u = controls.always(code, raceKey)
        if (typeof u === 'function') unbindRace.push(u)
      }
    }
    syncRaceKeys()
    actions.onChange(syncRaceKeys)
  }

  return {
    get raceTuner() { return raceTuner },
    get racing() { return racing },
    ensureRacing,
  }
}
