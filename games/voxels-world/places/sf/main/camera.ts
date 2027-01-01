// Arrival pose refinement, first-view/landing/explore/homecoming gate, camera/input mode `own`,
// and per-frame camera projection/movement (`view`, `baseAimForward`, `project`, `walk`) extracted from `engine/page/main.ts`.
import { actions } from '../../../../../engine/page/actions.ts'
import { ON as BAY_ON, START as BAY_START, STREAM, surveyReady } from '../../../../../engine/page/bay.ts'
import { whereabouts } from '../bay.ts'
import type { Explore } from '../../../../../engine/page/explore.ts'
import type { Far } from '../../../../../engine/page/far.ts'
import { firstView, type First } from '../../../../../engine/page/first.ts'
import { veil } from '../../../../../engine/page/homecoming.ts'
import { isReducedMotion, scopeZoomFovDeg } from '../../../../../engine/page/hud-shell.ts'
import { cappedVerticalFovDeg } from '../../../../../engine/page/fov.ts'
import type { Input } from '../../../../../engine/page/input.ts'
import { loading } from '../../../../../engine/page/loading.ts'
import { LOCAL, PUBLIC_RELEASE, type Local } from '../../../../../engine/page/local.ts'
import type { Marcher, View } from '../../../../../engine/page/march.ts'
import { podiumInsets, podiumFrame } from '../../../../../engine/page/podium-frame.ts'
import type { Pose } from '../../../../../engine/page/realms.ts'
import type { World } from '../../../../../engine/page/world.ts'
import { FINE, M, type Core } from '../../../../../engine/page/main/types.ts'
import { film, lensFrame } from './film.ts'

/** How often a resting first view redraws (ms, 30 Hz). */
export const REST_MS = 1000 / 30

export interface ArrivePose {
  readonly at: readonly number[]
  readonly yaw: number
  readonly pitch: number
}

export interface CameraPose extends Pose {
  tilt?: [number, number, number, number]
  /** On foot (person.ts): how much wider the lens opens (degrees), and how far it rolls (radians). */
  lens?: { wide: number; roll: number }
}

export interface CameraShot {
  before?(): void
  after(dt: number): void
}

export interface RadioControlSurface {
  readonly state: { readonly active: boolean }
  cycle(step: 1 | -1): unknown
  nextTrack(): Promise<boolean> | void
  prevTrack(): Promise<boolean> | void
}

export interface CameraAndEntryDeps {
  readonly query: Pick<URLSearchParams, 'get' | 'has'>
  readonly canvas: HTMLCanvasElement
  readonly laid: { readonly w: number; readonly h: number }
  readonly controls: Input
  readonly core: Pick<Core, 'ground_at' | 'roof_at'>
  readonly getInner: () => object
  readonly nearMain: (core: object, x: number, z: number, velocity?: readonly [number, number]) => Promise<boolean>
  readonly world: Pick<World, 'update' | 'onPoolBuffer'>
  readonly march: Pick<Marcher, 'rebind' | 'under' | 'screen'>
  readonly farModel: Pick<Far, 'listing' | 'left'>
  readonly getWorld?: () => Pick<World, 'update' | 'onPoolBuffer'>
  readonly getMarch?: () => Pick<Marcher, 'rebind' | 'under' | 'screen'>
  readonly getFarModel?: () => Pick<Far, 'listing' | 'left'>
  readonly getStreetLife: () => { enabled: boolean } | null
  readonly getNeighborhood: () => { enabled: boolean } | null
  readonly seen: { readonly near: number }
  readonly podiumHost: boolean
  readonly podiumActive: boolean
  readonly getPodiumActive?: () => boolean
  readonly stageWorkbench: boolean
  readonly startX: number
  readonly startZ: number
  readonly upright: Local['upright']
  readonly directLL: boolean
  readonly arrive: ArrivePose | null
  readonly earlyAt: readonly number[]
  readonly earlyLook: readonly number[]
  readonly earlyFov: number
  readonly applyOpeningFrustum: (eye: readonly [number, number, number], yaw: number, pitch: number, fovDeg: number) => void
  readonly underfootPromise: Promise<boolean>
  readonly afterDissolve: Promise<void>
  readonly afterNearPaint: Promise<void>
  readonly joined: boolean
  readonly chosen: boolean
  readonly soundEnabled: boolean
  readonly startSound: () => Promise<{ readonly radio: RadioControlSurface } | null>
  readonly openRadioPicker: () => void
  readonly handleQuickRadioKey?: (code: string, e?: KeyboardEvent) => boolean
  readonly getEars: () => { readonly radio: RadioControlSurface } | null
  readonly isExplored: () => boolean
  readonly setExplores: (fn: () => void) => void
  readonly setDismissArrivalCover: (fn: (() => void) | null) => void
}

export interface CameraAndEntryController {
  readonly pose: CameraPose
  readonly street: { x: number; y: number; z: number }
  readonly mainSurveyReady: boolean
  fov: number
  readonly roll: number
  speed: number
  driveFov: number
  driveRoll: number
  driveEnergy: number
  driveDrift: number
  setDriveLens(fovAdd: number, rollAdd: number, energy: number, driftBlur?: number): void
  /** What a jetpack's flight adds to the lens (features/jetpack.ts), beside the driving one: the page sets that to nothing off the wheel. */
  setFlightLens(fovAdd: number, rollAdd: number, energy: number): void
  lampPhaseOverride: number | null
  spellFov: number
  spellJolt: readonly [number, number, number]
  shooterZoomBlend: number
  /** A shot's kick to the view: up and aside (the spray's and the blow's), roll, radians, and the lens wider, degrees. Never the aim's. */
  readonly recoilKickRad: [number, number, number, number]
  baseFov(): number
  readonly scenarioAsked: string
  readonly deliveryAsked: boolean
  readonly introAsked: boolean
  readonly garagesWanted: boolean
  readonly arrivalAsked: boolean
  readonly first: First | null
  readonly own: { use: () => boolean | void; actionKey?: (code: string, e?: KeyboardEvent) => boolean; readonly keys: Map<string, (e?: KeyboardEvent) => void> }
  handleRadioKey(code: string, e?: KeyboardEvent): boolean
  ahead: readonly [number, number, number] | null
  shot: CameraShot | null
  way: Explore | null
  readonly meant: boolean
  askedAct: boolean
  bindExplore(explore: Explore): boolean
  enter(host: boolean): void
  noWayIn(): void
  readonly unveil: (() => void) | null
  hush(): void
  firstEye(): { at: readonly number[]; yaw: number; pitch: number; fov: number }
  eyeFine(at: readonly [number, number, number]): readonly [number, number, number]
  view(): View
  baseAimForward(): readonly [number, number, number]
  project(at: readonly [number, number, number]): [number, number] | null
  walk(dt: number): void
  atArrival(): boolean
  firstStill(): boolean
  readonly landing: boolean
  leaveLanding(): void
  rests: boolean
  resting: boolean
  restful(now: number): boolean
}

const numbers = (query: Pick<URLSearchParams, 'get'>, name: string, fallback: number[]): number[] =>
  query.get(name)?.split(',').map(Number) ?? fallback

const rotateQuat = (q: readonly [number, number, number, number], v: readonly [number, number, number]): readonly [number, number, number] => {
  const [x, y, z, w] = q
  const tx = 2 * (y * v[2] - z * v[1])
  const ty = 2 * (z * v[0] - x * v[2])
  const tz = 2 * (x * v[1] - y * v[0])
  return [
    v[0] + w * tx + (y * tz - z * ty),
    v[1] + w * ty + (z * tx - x * tz),
    v[2] + w * tz + (x * ty - y * tx),
  ]
}

/**
 * Awaits opening survey readiness, refines the opening pose & frustum, initializes the first-view/entry/homecoming
 * gate (`first`, `enter`, `noWayIn`, `veil`, `firstEye`, `leaveLanding`), and owns the `moving`/`landing` input modes
 * plus `eyeFine`, `view`, `baseAimForward`, `project`, and `walk`.
 */
export async function createCameraAndEntry(deps: CameraAndEntryDeps): Promise<CameraAndEntryController> {
  const {
    query, canvas, laid, controls, core, getInner, nearMain, world, march, farModel,
    getStreetLife, getNeighborhood, seen, podiumHost, podiumActive: initialPodiumActive, getPodiumActive, stageWorkbench,
    startX, startZ, upright, directLL, arrive, earlyAt, earlyLook, earlyFov,
    applyOpeningFrustum, underfootPromise, afterDissolve, afterNearPaint,
    joined, chosen, soundEnabled, startSound, openRadioPicker, getEars,
    isExplored, setExplores, setDismissArrivalCover,
  } = deps

  // Where the Bay comes in tiles, the ones round the start and round where the page was told to stand come first.
  // When `arrive` already gives exact opening coordinates, keep `underfootPromise` + `surveyReady(inner)` overlapping
  // Frame 1 (and gate `seen.near` on them) so `firstFrame` and `farModel`'s `landing.pack` fetch start immediately.
  let mainSurveyReady = false
  const street = { x: startX / M, y: 0, z: startZ / M }
  const eagerMainTiles = Boolean(LOCAL && !stageWorkbench)
  if (STREAM && !initialPodiumActive) {
    const there = query.get('at')?.split(',').map(Number)
    if (arrive && !there) {
      void Promise.all([underfootPromise, surveyReady(getInner())]).then(
        () => { street.y = core.ground_at(startX, startZ) / M },
        () => {},
      ).finally(() => { mainSurveyReady = true })
      if (eagerMainTiles) void nearMain(getInner(), startX, startZ)
      else void afterDissolve.then(() => { if (!arrivalAsked) void nearMain(getInner(), startX, startZ) })
    } else {
      await Promise.all([underfootPromise, surveyReady(getInner())])
      mainSurveyReady = true
      if (there?.length === 3) await nearMain(getInner(), Math.round(there[0] * M), Math.round(there[2] * M))
      else if (eagerMainTiles) void nearMain(getInner(), startX, startZ)
      else void afterDissolve.then(() => { void nearMain(getInner(), startX, startZ) })
    }
  } else {
    await surveyReady(getInner())
    mainSurveyReady = true
  }
  loading.step('streets')
  // A place given by latitude and longitude may be a roof: the eye starts over what stands there, not inside it.
  const at = arrive
    ? earlyAt
    : stageWorkbench && !query.has('at')
      ? (initialPodiumActive ? [5.8, Math.max(0, core.ground_at(0, 0) / M) + 2.1, 5.0] : [83.5, Math.max(-2, core.ground_at(760, 4074) / M) + 2.4, 412.9])
      : numbers(query, 'at', [startX / M, Math.max(core.ground_at(startX, startZ), BAY_START ? core.roof_at(startX, startZ) : 0) / M + 12, startZ / M])
  const look = earlyLook
  /** The eye's angle from top to bottom, degrees. */
  let fov = earlyFov
  /** How far the picture is turned about the look, clockwise as the eye sees, radians: a photograph's camera has it (#423). */
  const roll = (Number(query.get('roll') ?? (directLL ? 0 : LOCAL?.roll) ?? 0) * Math.PI) / 180
  /** Dynamic driving camera offsets set each frame by living.ts (0 whenever not driving). */
  let driveFov = 0, driveRoll = 0, driveEnergy = 0, driveDrift = 0
  let flightFov = 0, flightRoll = 0, flightEnergy = 0
  /** The strobe mask every lens and light source draws instead of the clock's (`engine.setLampPhases`, #584: a capture pins its strobes); null follows the clock. */
  let lampPhaseOverride: number | null = null
  // The arrival (#711) opens on the map, not the first view.
  const arrivalWanted = query.get('arrival') !== '0' && query.get('first') !== '1' && query.get('intro') !== '1'
  const pose: CameraPose = {
    x: at[0],
    y: at[1],
    z: at[2],
    yaw: (look[0] * Math.PI) / 180,
    pitch: (Math.max(-90, Math.min(90, look[1])) * Math.PI) / 180,
  }
  // Refresh frustum and worker queue with the refined opening pose (workers already launched right after `new World`).
  const openEye: readonly [number, number, number] = [pose.x * M * FINE, pose.y * M * FINE, pose.z * M * FINE]
  applyOpeningFrustum(openEye, pose.yaw, pose.pitch, fov)
  world.update(openEye)
  world.onPoolBuffer = () => march.rebind()
  if (mainSurveyReady) street.y = core.ground_at(startX, startZ) / M
  let speed = 12
  // A realm the page runs alone opens on its picture (#450, first.ts): its controls come when the visitor engages.
  // Not after a join the visitor chose (#526: the list's ticket, or the question answered yes in this load): they asked
  // to be in that world, and are. An address alone never skips it, nor does a join that failed.
  const scenarioAsked = query.get('scenario')?.trim() || ''
  // The standalone K3 garage check starts down the street from the shop.
  // Act 0 takes the Toro there from the bridge. Both need the garage open.
  const deliveryAsked = query.get('delivery') === '1'
  // The intro's chase (#712, features/intro.ts): `?intro=1` plays it from the Bay Bridge, then hands over to the delivery.
  const introAsked = query.get('intro') === '1' && !deliveryAsked
  const garagesWanted = deliveryAsked || introAsked || query.get('garages') !== '0'
  const first = LOCAL ? firstView(!chosen && !directLL && !scenarioAsked && !deliveryAsked && !introAsked && query.get('first') !== '0' && query.get('boards') !== 'edit', { ...(soundEnabled ? { onRadio: () => openRadioPicker() } : {}), deferKit: afterNearPaint }) : null
  // The line of numbers is for whoever measures: a realm the page runs alone shows it only when asked (`?debug=1`; first.ts hides it).
  if (LOCAL && (PUBLIC_RELEASE || query.get('debug') !== '1')) document.documentElement.classList.add('plain')
  if (BAY_ON) void whereabouts(() => [Math.round(pose.x * M), Math.round(pose.z * M)], farModel.listing?.credit ? [farModel.listing.credit] : [], first ? (credits) => first.credits(credits) : undefined, afterDissolve)

  // ── Moving ──────────────────────────────────────────────────────────────
  // The page's own mode, under any a lane adds (input.ts): the keys and the look move the eye, a click uses the
  // tool picked. `own.keys` and `own.use` are filled in below, where the things they do are made.
  const handleRadioKey = (code: string, e?: KeyboardEvent): boolean => {
    if (!soundEnabled || e?.metaKey || e?.ctrlKey || e?.altKey) return false
    if (deps.handleQuickRadioKey?.(code, e)) return true
    if (e?.repeat) return false
    if (actions.matches('radioNext', code)) {
      if (e?.shiftKey) openRadioPicker()
      else void startSound().then((h) => h?.radio.cycle(1))
      return true
    }
    const ears = getEars()
    if (actions.matches('radioNextTrack', code) && ears?.radio.state.active) { void ears.radio.nextTrack(); return true }
    if (actions.matches('radioPrevTrack', code) && ears?.radio.state.active) { void ears.radio.prevTrack(); return true }
    return false
  }
  const own: { use: () => boolean | void; actionKey?: (code: string, e?: KeyboardEvent) => boolean; readonly keys: Map<string, (e?: KeyboardEvent) => void> } = { use: (): boolean | void => {}, keys: new Map() }
  controls.push({
    name: 'moving',
    use: () => own.use(),
    key: (code, e) => {
      if (handleRadioKey(code, e)) return true
      const act = own.keys.get(code)
      if (act) { act(e); return true }
      return !!own.actionKey?.(code, e)
    },
    wheel: (deltaY) => {
      speed = Math.max(1, Math.min(400, speed * (deltaY < 0 ? 1.25 : 0.8)))
      return true
    },
  })
  // A realm's first view is a still picture (first.ts): until the visitor is in the realm a mode lies over the page's
  // own that takes every key and leaves the pointer free. Nothing done by chance moves the eye (radio keys still work).
  first?.during(() => controls.push({ name: 'landing', solid: true, still: true, key: (code, e) => handleRadioKey(code, e) }))
  // The way in (#450, explore.ts): where the world's boxes are made round in place of the eye (the roof a flight is on
  // its way to), and who places the eye after the page's own movers have.
  let ahead: readonly [number, number, number] | null = null
  let shot: CameraShot | null = null
  // Its EXPLORE board asked twice, or the host's `explore`, which is meant: kept if it comes before the flow has
  // (it is fetched once the park is shown), or before this (it is heard from the script's first line). Where nothing leads in (a realm with no such board,
  // `?boards=0`, boards or a flow that could not be had) the first view ends as it used to, on a key or a click on
  // the picture: nobody is left before a still picture with no way past it.
  let way: Explore | null = null, meant = false, askedAct = false, openly = false
  const enter = (host: boolean) => {
    if (!first || first.engaged) return
    if (way) { if (host) void way.go(); else way.act() }
    else if (openly) first.engage()
    else if (host) meant = true
    else askedAct = true
  }
  const noWayIn = () => {
    if (!first || first.engaged || openly) return
    openly = true
    if (meant || askedAct) return first.engage()
    addEventListener('keydown', (e) => { if (!['Shift', 'Control', 'Alt', 'Meta', 'Tab'].includes(e.key)) first.engage() }, true)
    canvas.addEventListener('click', () => first.engage())
  }
  setExplores(() => enter(true))
  // voxels.world opens on the map, as if PLAY had been pressed (#708: the first view is zahynailo.dev's landing now):
  // its published page says so (`data-opens="map"`, deploy/assemble.ts). `?first=1` keeps the first view there.
  // The arrival (#711, homecoming.ts; on unless `?arrival=0`): once the realm is ready the map opens over downtown and
  // comes down onto the player where they last were, their last car beside them, instead of the picker. Not for the
  // K3's delivery, the intro's chase, a scenario, a place given by the address or a world joined.
  const exploredAtBoot = isExplored()
  const arrivalAsked = arrivalWanted && !!first && !first.engaged && !exploredAtBoot && !deliveryAsked && !introAsked && !scenarioAsked && !directLL && !joined
  // While `#loading` owns the cover for `arrivalAsked`, hold the veil with no premature 25 s auto-drop so a slow mobile
  // load never exposes the zahynailo.dev first-view landscape before the 3D arrival map is ready.
  const unveil = arrivalAsked ? veil(document, 0) : null
  setDismissArrivalCover(() => { unveil?.() })
  if (!arrivalAsked && first && !first.engaged && document.documentElement.dataset.opens === 'map' && query.get('first') !== '1') enter(false)
  // A phone turned while its first view is up is framed for how it is held now (local.ts `upright`): turned upright
  // after it opened wide, the board that leads in would be off its picture. Asked once, the ask leans from the new
  // framing (explore.ts `reframed`); once the flight has begun the first view is over, and nothing is framed again
  // until the way back comes to it (explore.ts `back`), framed for how the phone is held then.
  // (The banner's round stays the one it was given as the page opened: boards.ts chooses it once.)
  const opened = { at: [pose.x, pose.y, pose.z], yaw: pose.yaw, pitch: pose.pitch, fov }
  const reframes = !!(first && arrive && LOCAL?.upright && !query.has('look') && !query.has('fov'))
  let tallNow = !!upright
  /** The first view's eye as the page opens it, framed for how the phone is held now. */
  const firstEye = () => {
    if (!reframes) return opened
    tallNow = innerHeight > innerWidth
    const tall: { yaw?: number; pitch?: number; fov?: number } = tallNow ? LOCAL!.upright! : {}
    return { at: opened.at, yaw: tall.yaw ?? LOCAL!.arrive!.yaw, pitch: tall.pitch ?? LOCAL!.arrive!.pitch, fov: tall.fov ?? LOCAL!.fov ?? opened.fov }
  }
  if (reframes) addEventListener('resize', () => {
    // (Only while the eye is where it arrived: flown to a board, it looks at that board, however the phone is held.)
    if (innerHeight > innerWidth === tallNow || first!.engaged || (way && way.state !== 'idle' && way.state !== 'armed') || Math.hypot(pose.x * M - arrive!.at[0], pose.y * M - arrive!.at[1], pose.z * M - arrive!.at[2]!) > 1) return
    const eye = firstEye()
    Object.assign(pose, { yaw: eye.yaw, pitch: eye.pitch })
    fov = eye.fov
    way?.reframed()
  })
  if (exploredAtBoot) enter(true)
  // A click that is to do nothing more than its press has done (explore.ts: the press that cut a flight short), stopped
  // before the boards or the picture hear it: the click of the press that was down then, however long it is held (it
  // comes with the press's end, or a moment after it), and no other.
  let deaf = false, deafUntil = 0
  addEventListener('pointerdown', () => { deaf = false; deafUntil = 0 }, true)
  for (const type of ['pointerup', 'pointercancel']) addEventListener(type, () => { if (deaf) { deaf = false; deafUntil = performance.now() + 400 } }, true)
  addEventListener('click', (e) => { if (deaf || performance.now() < deafUntil) { deaf = false; deafUntil = 0; e.stopImmediatePropagation(); e.preventDefault() } }, true)

  /** What the Cleave does to the eye (#226): degrees added to the view, and its blows (pitch, yaw, roll). */
  let spellFov = 0, spellJolt: readonly [number, number, number] = [0, 0, 0]
  /** Shooter scope zoom magnification (1 = hipfire, 2.2 / 4.5 = AWP) and recoil viewkick (pitch, yaw rad). */
  let shooterZoomBlend = 1
  const recoilKickRad: [number, number, number, number] = [0, 0, 0, 0]

  // A photographic lens (such as SF's 25.05° landing cut) can be narrower than the driving camera's 40° floor.
  const footWide = (): number => (pose.lens && !isReducedMotion() ? pose.lens.wide : 0)
  const baseFov = (): number =>
    footWide() + (driveFov === 0 && flightFov === 0 && fov > 0 && fov < 180 ? fov
      : Math.min(115, Math.max(40, (Number.isFinite(fov) ? fov : 70) + driveFov + flightFov))) + spellFov + recoilKickRad[3]

  /** Scales a 10 cm world-cell position to the octree's fine cells (`FINE = 1 << FINE_ASKED`, #397). */
  const eyeFine = (at: readonly [number, number, number]): readonly [number, number, number] =>
    FINE === 1 ? at : [at[0] * FINE, at[1] * FINE, at[2] * FINE]

  /** Under the sea: under its top, where the ground by itself lies under it too (not in a pit dug on land). */
  const underSea = (x: number, y: number, z: number): boolean => y < 0 && core.ground_at(Math.round(x * M), Math.round(z * M)) < -1

  const view = (): View => {
    if (film.lens) {
      const [x, y, z] = film.lens.p, eye = [x * M, y * M, z * M] as const
      ;(deps.getMarch?.() ?? march).under = underSea(x, y, z)
      return { eye, eyeFine: eyeFine(eye), ...lensFrame(film.lens) }
    }
    let pitch = pose.pitch + spellJolt[0] + recoilKickRad[0], yaw = pose.yaw + spellJolt[1] + recoilKickRad[1]
    // One cap for every lens (on foot, driving boosts, the intro): a window wider than 16:9 shows no more than the cap's horizontal angle (#1739).
    const curFov = scopeZoomFovDeg(cappedVerticalFovDeg(baseFov(), laid.w / Math.max(1, laid.h)), shooterZoomBlend)
    let tanHalf = Math.tan((curFov * Math.PI) / 360)
    if (podiumHost) {
      const framing = podiumFrame(laid.w, laid.h, tanHalf, document.documentElement.hasAttribute('data-vx-hwui') ? podiumInsets : undefined)
      tanHalf = framing.tanHalf
      yaw += framing.pan / Math.max(0.5, Math.cos(pitch))
    }
    const cp = Math.cos(pitch), forward = [Math.sin(yaw) * cp, Math.sin(pitch), -Math.cos(yaw) * cp] as const
    const level = [Math.cos(yaw), 0, Math.sin(yaw)] as const
    const plumb = [level[1] * forward[2] - level[2] * forward[1], level[2] * forward[0] - level[0] * forward[2], level[0] * forward[1] - level[1] * forward[0]] as const
    const curRoll = roll + driveRoll + flightRoll + spellJolt[2] + recoilKickRad[2] + (pose.lens && !isReducedMotion() ? pose.lens.roll : 0)
    const cr = Math.cos(curRoll), sr = Math.sin(curRoll)
    const right = curRoll ? ([level[0] * cr + plumb[0] * sr, level[1] * cr + plumb[1] * sr, level[2] * cr + plumb[2] * sr] as const) : level
    const up = curRoll ? ([plumb[0] * cr - level[0] * sr, plumb[1] * cr - level[1] * sr, plumb[2] * cr - level[2] * sr] as const) : plumb
    const eye: readonly [number, number, number] = [pose.x * M, pose.y * M, pose.z * M]
    // Someone whose down is not the world's (person.ts): the eye's whole frame is turned with them.
    if (pose.tilt) {
      const q = pose.tilt
      return { eye, eyeFine: eyeFine(eye), forward: rotateQuat(q, forward), right: rotateQuat(q, right), up: rotateQuat(q, up), tanHalf }
    }
    ;(deps.getMarch?.() ?? march).under = underSea(pose.x, pose.y, pose.z)
    return { eye, eyeFine: eyeFine(eye), forward, right, up, tanHalf }
  }

  /** Base player aim direction (without visual camera viewkick) so 1:1 firearm recoil never double-counts (#863). */
  const baseAimForward = (): readonly [number, number, number] => {
    const pitch = pose.pitch + spellJolt[0], yaw = pose.yaw + spellJolt[1]
    const cp = Math.cos(pitch), forward = [Math.sin(yaw) * cp, Math.sin(pitch), -Math.cos(yaw) * cp] as const
    if (pose.tilt) return rotateQuat(pose.tilt, forward)
    return forward
  }

  /** Where a place in the world is on the screen (CSS pixels), or null behind the eye: for what the hud keeps beside a thing. */
  const project = (at: readonly [number, number, number]): [number, number] | null => {
    const v = view()
    const dx = at[0] - v.eye[0], dy = at[1] - v.eye[1], dz = at[2] - v.eye[2]
    const z = v.forward[0] * dx + v.forward[1] * dy + v.forward[2] * dz
    if (z <= 1) return null
    const w = laid.w, h = laid.h
    const rx = v.right[0] * dx + v.right[1] * dy + v.right[2] * dz
    const ux = v.up[0] * dx + v.up[1] * dy + v.up[2] * dz
    // (With the aspect of the frame drawn, its backing store stretched over the CSS box: while a turn settles the canvas
    // keeps its old size, graphics-settings.ts `fit`, #1733, and a cue must stay on its thing in the stretched frame.)
    const aspect = canvas.width > 1 && canvas.height > 1 ? canvas.width / canvas.height : w / Math.max(1, h)
    return [w / 2 + (rx / z / v.tanHalf / aspect) * (w / 2), h / 2 - (ux / z / v.tanHalf) * (h / 2)]
  }

  const walk = (dt: number) => {
    // Only while nothing solid is over this mode: typing, the keys are letters; mounted, they are the vehicle's.
    if (!controls.live('moving')) return
    const [right, up] = controls.turn(), held = controls.held, stick = controls.stick
    pose.yaw += right
    // Keep a registered overhead view vertical until the player tilts it.
    if (up) pose.pitch = Math.max(-1.5, Math.min(1.5, pose.pitch + up))
    const v = view(), fast = actions.held(controls, 'sprint') || held('ShiftRight') ? 5 : 1
    const moveAhead = (actions.held(controls, 'moveForward') ? 1 : 0) - (actions.held(controls, 'moveBack') ? 1 : 0) - stick[1] * 2
    const side = (actions.held(controls, 'moveRight') ? 1 : 0) - (actions.held(controls, 'moveLeft') ? 1 : 0) + stick[0] * 2
    const rise = (actions.held(controls, 'jump') ? 1 : 0) - (actions.held(controls, 'crouch') || held('ControlLeft') ? 1 : 0)
    // The higher the eye, the faster it goes: at 12 m/s the way up to space would take hours.
    const step = speed * fast * dt * Math.max(1, (pose.y - core.ground_at(Math.round(pose.x * M), Math.round(pose.z * M)) / M) / 400)
    pose.x += (v.forward[0] * moveAhead + v.right[0] * side) * step
    pose.y += (v.forward[1] * moveAhead + rise) * step
    pose.z += (v.forward[2] * moveAhead + v.right[2] * side) * step
  }

  // The first view left alone (nobody has pressed, moved the pointer or a key for two seconds, the eye where it arrived,
  // the fog gone) is drawn 30 times a second, not at the screen's rate: steered to six tenths of every frame, the
  // landing kept the GPU two thirds busy (9.8 ms a frame at 69 fps) for a picture that only drifts. `?rest=0` keeps the
  // screen's rate, for checks that time frames there.
  let rests = query.get('rest') !== '0', stirred = 0, resting = false
  for (const type of ['pointermove', 'pointerdown', 'keydown', 'wheel', 'touchstart']) addEventListener(type, () => { stirred = performance.now() }, { capture: true, passive: true })
  /** Whether the eye is where the first view arrives. */
  const atArrival = () => !arrive || Math.hypot(pose.x * M - arrive.at[0], pose.y * M - arrive.at[1], pose.z * M - arrive.at[2]!) <= 1
  /** Whether the first view is up and still: as is the eggs' `still` below, and its picture is in. */
  const firstStill = () => !!first && !first.engaged && (!way || way.state === 'idle' || way.state === 'armed') && atArrival()
  // The first view as it was left needs only its own picture (#523): the far model keeps to the landing's cut of the
  // view, which from that eye draws the skyline every band does (a hundredth of the faces), and street life sleeps,
  // none of it in sight from there. Far model unlocks when the map opens; street life ticks once diving/in-world.
  let landing = true
  const leaveLanding = () => {
    if (!landing || !seen.near || (first && !first.engaged && (!way || way.state === 'idle' || way.state === 'picking') && !!arrive && atArrival())) return
    landing = false
    ;(deps.getFarModel?.() ?? farModel).left()
    const podiumActive = getPodiumActive ? getPodiumActive() : initialPodiumActive
    const streetLife = getStreetLife()
    if (streetLife && !podiumActive) streetLife.enabled = true
    const neighborhood = getNeighborhood()
    if (neighborhood && !podiumActive) neighborhood.enabled = true
  }
  // An eye that turned, or a window screen that is up (an egg playing, eggs.ts), stirs it as a hand does.
  let lookYaw = NaN, lookPitch = NaN, lookFov = NaN
  const restful = (now: number) => {
    if (pose.yaw !== lookYaw || pose.pitch !== lookPitch || fov !== lookFov || (deps.getMarch?.() ?? march).screen.up > 0) {
      lookYaw = pose.yaw; lookPitch = pose.pitch; lookFov = fov; stirred = now
    }
    return rests && seen.near > 0 && now - seen.near > 4000 && now - stirred > 2000 && firstStill()
  }

  return {
    pose,
    street,
    get mainSurveyReady() { return mainSurveyReady },
    get fov() { return fov },
    set fov(v: number) { fov = v },
    roll,
    get speed() { return speed },
    set speed(v: number) { speed = v },
    get driveFov() { return driveFov },
    set driveFov(v: number) { driveFov = v },
    get driveRoll() { return driveRoll },
    set driveRoll(v: number) { driveRoll = v },
    get driveEnergy() { return Math.max(driveEnergy, flightEnergy) },
    set driveEnergy(v: number) { driveEnergy = v },
    get driveDrift() { return driveDrift },
    set driveDrift(v: number) { driveDrift = v },
    setDriveLens(fovAdd: number, rollAdd: number, energy: number, driftBlur = 0) {
      driveFov = fovAdd; driveRoll = rollAdd; driveEnergy = energy; driveDrift = driftBlur
    },
    setFlightLens(fovAdd: number, rollAdd: number, energy: number) { flightFov = fovAdd; flightRoll = rollAdd; flightEnergy = energy },
    get lampPhaseOverride() { return lampPhaseOverride },
    set lampPhaseOverride(v: number | null) { lampPhaseOverride = v },
    get spellFov() { return spellFov },
    set spellFov(v: number) { spellFov = v },
    get spellJolt() { return spellJolt },
    set spellJolt(v: readonly [number, number, number]) { spellJolt = v },
    get shooterZoomBlend() { return shooterZoomBlend },
    set shooterZoomBlend(v: number) { shooterZoomBlend = v },
    recoilKickRad,
    baseFov,
    scenarioAsked,
    deliveryAsked,
    introAsked,
    garagesWanted,
    arrivalAsked,
    first,
    own,
    handleRadioKey,
    get ahead() { return ahead },
    set ahead(at: readonly [number, number, number] | null) { ahead = at },
    get shot() { return shot },
    set shot(by: CameraShot | null) { shot = by },
    get way() { return way },
    set way(next: Explore | null) { way = next },
    get meant() { return meant },
    get askedAct() { return askedAct },
    set askedAct(v: boolean) { askedAct = v },
    bindExplore(explore: Explore): boolean {
      way = explore
      if (meant) { void explore.go(); return true }
      if (askedAct) { askedAct = false; explore.act(); return true }
      return false
    },
    enter,
    noWayIn,
    unveil,
    hush() { deaf = true },
    firstEye,
    eyeFine,
    view,
    baseAimForward,
    project,
    walk,
    atArrival,
    firstStill,
    get landing() { return landing },
    leaveLanding,
    get rests() { return rests },
    set rests(on: boolean) { rests = on },
    get resting() { return resting },
    set resting(on: boolean) { resting = on },
    restful,
  }
}
