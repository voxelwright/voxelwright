// The local player's own body on the shadow worker: where they arrive, stand and walk (`me`, `settle`, `seated`), the
// on-foot worker's life and recovery, and the fly key.
import type { Act } from '../../../../../engine/page/act.ts'
import { actions } from '../../../../../engine/page/actions.ts'
import type { CarEntryPose } from '../../../../../engine/page/car-entry.ts'
import { drawnEntering } from '../../../../../engine/page/car-seat-actor.ts'
import { BAY, bootCoreURL, bootCoreModule, STREAM, TIER, TIER_CODE, lists, share, withGroundAt } from '../../../../../engine/page/bay.ts'
import type { Door } from '../../../../../engine/page/door.ts'
import { replayEdits } from '../../../../../engine/page/edits.ts'
import type { First } from '../../../../../engine/page/first.ts'
import type { Hud } from '../../../../../engine/page/hud.ts'
import type { Input } from '../../../../../engine/page/input.ts'
import type { Link } from '../../../../../engine/page/link.ts'
import type { Living } from '../../../../../engine/page/living.ts'
import { LOCAL } from '../../../../../engine/page/local.ts'
import type { Marcher } from '../../../../../engine/page/march.ts'
import type { Answer, Ask } from '../../../../../engine/page/mover.ts'
import type { NAMED } from '../../../../../engine/page/moves.ts'
import type { People, Person } from '../../../../../engine/page/people.ts'
import type { Me, behindAt as behindAtFn, person as personFn } from '../../../../../engine/page/person.ts'
import type { presence as presenceFn, seedOf as seedOfFn } from '../../../../../engine/page/presence.ts'
import type { Pose } from '../../../../../engine/page/realms.ts'
import type { Recorder } from '../../../../../engine/page/recorder.ts'
import type { SocialCandidate } from '../../../../../engine/page/social.ts'
import { actOf, type Arms } from '../../../../../engine/page/figure-told.ts'
import { HELD, streamHeld, streamOn } from '../../../../../engine/page/stream-probe.ts'
import type { read as readFn } from '../../../../../engine/page/told.ts'
import type { rehireDelay as rehireDelayFn } from '../../../../../engine/page/worker-recovery.ts'
import { wasmView } from '../../../../../engine/page/wasm.ts'
import type { World } from '../../../../../engine/page/world.ts'
import type { Report } from '../../../../../engine/probe/tell.ts'
import { M, type Core } from '../../../../../engine/page/main/types.ts'


export interface ArrivalState {
  state: 'waiting' | 'standing' | 'eye' | 'moved'
  round?: 'host' | 'own'
  at?: number[]
  yaw?: number
}

export interface PersonShadowDeps {
  /** Whether the player has died and is not yet back. */
  readonly dead: () => boolean
  readonly query: URLSearchParams
  readonly canvas: Pick<HTMLCanvasElement, 'clientWidth' | 'clientHeight'>
  readonly far: Link | null
  readonly mover: { postMessage(ask: Ask): void }
  readonly mainBudget: { readonly tier: number; readonly keeps: number; readonly maxBodies: number; readonly maxFires: number }
  readonly core: Pick<Core, 'memory' | 'world_kind' | 'world_clear_way' | 'world_columns' | 'world_road_top' | 'roof_at'>
  readonly getInner: () => object
  readonly world: Pick<World, 'done' | 'onCoreReverted'>
  readonly folk: People
  readonly takenOff: Set<number>
  readonly controls: Input
  readonly over: Hud
  readonly pose: Pose
  readonly march: Pick<Marcher, 'rain'>
  readonly first: Pick<First, 'engaged'> | null
  readonly joined: Door | null
  readonly report: Pick<Report, 'notes'>
  readonly isLost: () => boolean
  readonly getResetInProgress: () => boolean
  readonly wakeBodies: () => void
  readonly getAlive: () => Pick<Living, 'rider' | 'inside'>
  readonly getTelemetry: () => Pick<Recorder, 'event'> | null
  /** What the weapon in the player's hand is doing, for the others to see. */
  readonly arms?: () => Arms | null
  /** Whether the eye is on a trip of its own (a dive from the map, the arrival): it is over the city, and the person is not. */
  readonly tripping?: () => boolean
  /** The car door they are on their way through, for the same. */
  readonly carWay?: () => Act['c']
  /** Where they will stand beside the car they are getting out of (car-entry-runtime.ts `landsAt`). */
  readonly carLands?: () => readonly [number, number, number] | null | undefined
  /** They drive, and are still settling into the seat with the door on its way shut (car-entry-runtime.ts). */
  readonly settling?: () => CarEntryPose | null
  readonly jumpEye: (to: Partial<Pose>) => void
  readonly setFov: (fov: number) => void
  readonly setInTheWay: (fn: () => readonly (readonly [number, number, number])[]) => void
  readonly onFoot: Parameters<typeof personFn>[0]['onFoot']
  readonly person: typeof personFn
  readonly behindAt: typeof behindAtFn
  readonly presence: typeof presenceFn
  readonly seedOf: typeof seedOfFn
  readonly named: typeof NAMED
  readonly read: typeof readFn
  readonly rehireDelay: typeof rehireDelayFn
}

export interface PersonShadowController {
  readonly others: ReturnType<typeof presenceFn> | null
  readonly remoteActors: Map<string, SocialCandidate>
  readonly shadow: Worker | null
  readonly shadowAge: number
  shadowLosses: number
  shadowCoreReverted: boolean
  readonly shadowLossesTotal: number
  readonly lastShadowReason: string
  setRecoreState(url: string, module: WebAssembly.Module): void
  loseShadow(w: Worker | null, reason?: string): void
  readonly me: Me
  inTheWay(): readonly (readonly [number, number, number])[]
  readonly arrival: ArrivalState
  settle(told: unknown): Promise<void>
}

/** How long the hands take from the door and the lap to the wheel (seconds). */
const HANDS_TO_WHEEL = 0.25

/**
 * Sets up shared-world `presence` (`others`, `remoteActors`), the on-foot `shadow` worker
 * lifecycle (`hireShadow`, `loseShadow`), the local player body (`me = person(...)`),
 * lobby arrival placement (`settle`), and the `folk` rider/player source.
 */
export function createPersonShadow(deps: PersonShadowDeps): PersonShadowController {
  const {
    query,
    canvas,
    far,
    mover,
    mainBudget,
    core,
    getInner,
    world,
    folk,
    takenOff,
    controls,
    over,
    pose,
    march,
    first,
    joined,
    report,
    isLost,
    getResetInProgress,
    wakeBodies,
    getAlive,
    getTelemetry,
    jumpEye,
    setFov,
    setInTheWay,
    person,
    behindAt,
    presence,
    seedOf,
    named,
    read,
    rehireDelay,
  } = deps

  // Others in a shared world: each person and agent is drawn as the one figure, their name over it (presence.ts).
  // On foot a person is where their feet are, facing the way their body does; flying, where their eye is. While the eye
  // comes down from the map they are where they last were, and then where they are set down: not in the air over it all.
  let eyeAt: [number, number, number] | null = null, eyeYaw = 0
  const eyeTold = () => {
    if (!eyeAt || !deps.tripping?.()) { eyeAt = [pose.x * M, pose.y * M, pose.z * M]; eyeYaw = pose.yaw }
    return { at: eyeAt, yaw: eyeYaw }
  }
  const others = far ? presence(far, folk, over, () => {
    const f = me.feet, out = deps.carLands?.()
    // (Getting out of a car, they are where they will stand beside it. Their body on foot is made a moment later, and passes over the sill.)
    if (out) { eyeAt = [out[0], out[1] + 16.5, out[2]]; eyeYaw = f?.yaw ?? me.carEntryPose?.yaw ?? pose.yaw; return { at: eyeAt, yaw: eyeYaw, act: actOf(me.doings, null, deps.carWay?.()) } }
    // (On their way into one, they are where they are seen to walk. The body on foot waits where they set out.)
    const at = f && (me.carEntryPose?.at ?? f.at)
    if (at) { eyeAt = [at[0], at[1] + 16.5, at[2]]; eyeYaw = f.yaw }
    return at ? { at: [at[0], at[1] + 16.5, at[2]], yaw: f.yaw, frame: f.frame, ...(me.emoting ? { emote: me.emoting } : {}), act: actOf(me.doings, deps.arms?.() ?? null, deps.carWay?.()) } : { ...eyeTold(), ...(me.out ? { act: actOf(me.doings, null) } : {}) }
  }, takenOff) : null
  const remoteActors = new Map<string, SocialCandidate>()
  if (far) {
    const prevHere = far.onhere
    far.onhere = (who) => {
      prevHere?.(who)
      if (who.gone) { remoteActors.delete(who.by); return }
      if (who.by.includes('/')) {
        // (Where they are drawn, which moves with them: the prompt stands on who is seen.)
        remoteActors.set(who.by, { id: who.by, name: who.name || who.by.split('/').pop() || 'Resident', at: others?.where(who.by) ?? who.at, remote: true, seed: who.was ?? seedOf(who.name || who.by) })
      }
    }
  }
  // A person's own body (#264, person.ts): B gets down onto the feet and back up to fly; `?walk=1` starts on foot.
  // This page moves it: in the core that moves everything else here, or in a shared world in a core of its own that
  // is told every edit, so that the body walks on the world as it is.
  let shadow: Worker | null = null
  let shadowAge = 0, recoreUrl: string | null = bootCoreURL ?? null, recoreModule: WebAssembly.Module | null = bootCoreModule ?? null
  let shadowLosses = 0, shadowCoreReverted = false, rejectedCore: string | undefined
  world.onCoreReverted = (info) => {
    report.notes.push(`core reverted (maker): ${info.url} after ${info.failures} failures (${info.message.slice(0, 120)})`)
    getTelemetry()?.event('core_reverted', { which: 'maker', url: info.url, failures: info.failures, message: info.message.slice(0, 200) })
  }
  const hireShadow = (): Worker => {
    const tier = TIER_CODE === 2 ? 'phone' : TIER_CODE === 1 ? 'tablet' : TIER === 'phone' ? 'desktop' : ''
    const tierQuery = tier ? `&tier=${tier}` : ''
    const w = share(new Worker(new URL(`../../../../../engine/page/mover.ts${BAY}${tierQuery}`, import.meta.url), { type: 'module' }), true, {
      rejected: rejectedCore, url: recoreUrl, module: recoreModule,
    })
    w.postMessage({ budget: mainBudget })
    if (recoreUrl && !recoreModule) w.postMessage({ core: recoreUrl })
    w.postMessage({ env: { sea: 0, rain: Math.round(march.rain * 20) / 20 } } satisfies Ask)
    w.onmessage = (e: MessageEvent<Answer | { wasmOnly: number }>) => {
      if (e.data && 'wasmOnly' in e.data) return
      const ans = e.data as Answer
      if (w !== shadow) return
      const stale = ans.age !== undefined && ans.age !== shadowAge
      if (ans.failed) {
        report.notes.push(`shadow failed: ${ans.failed}`)
        // Every failure lets the shadow go (#398): its core trapped and it closed itself. Hired again later each time.
        if (!stale && ans.figure !== undefined) me.heard(ans, read(ans.words))
        loseShadow(w, `failed: ${ans.failed}`)
        return
      }
      if (stale) return
      // As for the mover (#398): only a clean step resets the back-off, not the figure a new shadow makes first.
      const t0 = streamOn() ? performance.now() : 0
      if (ans.words) {
        if (ans.step && ans.age === shadowAge) {
          shadowLosses = 0
          if (recoreUrl) shadowCoreReverted = false
        }
        me.heard(ans, read(ans.words))
      }
      if (t0) streamHeld(HELD.shadow, performance.now() - t0)
    }
    w.onerror = (e) => { e.preventDefault(); report.notes.push(`shadow: ${e.message}`); loseShadow(w, `error: ${e.message || 'worker error'}`) }
    return w
  }
  // One lost after another, until one answers, is hired again later each time, 30 s apart at most (#330), and a core
  // from Studio that three in a row failed on is let go, as world.ts lets its makers' go: a shadow that fails every
  // time was a worker, its core and the Bay's tiles made anew every 2 s for as long as the page lived.
  let shadowLossesTotal = 0
  let lastShadowReason = ''
  const loseShadow = (w: Worker | null, reason = 'lost'): void => {
    if (!w || w !== shadow) return
    shadowLossesTotal++
    lastShadowReason = reason.slice(0, 300)
    const wasOn = me.on
    w.terminate()
    shadow = null
    shadowAge++
    if (wasOn) me.walk(false)
    if (++shadowLosses >= 3 && recoreUrl) {
      const droppedUrl = recoreUrl
      rejectedCore = droppedUrl
      recoreUrl = null
      recoreModule = null
      shadowCoreReverted = true
      report.notes.push(`core reverted (shadow): ${droppedUrl} after ${shadowLosses} losses`)
      getTelemetry()?.event('core_reverted', { which: 'shadow', url: droppedUrl, failures: shadowLosses })
    }
    setTimeout(() => {
      if (shadow || isLost()) return
      const hired = shadow = hireShadow()
      if (STREAM) hired.postMessage({ bay: [Math.round(pose.x * M), Math.round(pose.z * M)] } as never)
      for (const batch of replayEdits(world.done())) hired.postMessage({ ...batch, age: shadowAge } satisfies Ask)
      if (wasOn) me.walk(true)
    }, rehireDelay(shadowLosses))
  }
  if (far) shadow = hireShadow()
  const me = person({
    kind: (x, y, z) => core.world_kind(x, y, z),
    clearWay: (hx, hy, hz, ox, oy, oz) => {
      const fn = core.world_clear_way
      return fn ? fn(hx, hy, hz, ox, oy, oz) : -1
    },
    roadTop: (x, z, top) => core.world_road_top?.(x, z, top) ?? top,
    columns: (x, y0, z, dx, dz, steps, lanes, gap) => {
      const at = core.world_columns?.(x, y0, z, dx, dz, steps, lanes, gap)
      return at ? wasmView(Uint32Array, core.memory, at, steps * lanes * 3) : null
    },
    send: (ask) => far ? shadow?.postMessage({ ...ask, age: shadowAge }) : mover.postMessage(ask),
    wake: () => { if (!far) wakeBodies() },
    own: !!far,
    input: controls,
    hud: over,
    pose,
    folk,
    seed: seedOf(others?.name ?? 'me'),
    name: others?.name,
    onFoot: deps.onFoot,
    dead: deps.dead,
  })
  // The residents go round this person's own body when it is on its feet, and round everyone else who is here.
  const waysFull: (readonly [number, number, number])[] = []
  const inTheWay = (): readonly (readonly [number, number, number])[] => {
    waysFull.length = 0
    const f = me.feet
    if (f) waysFull.push(f.at)
    if (others) for (const at of others.standing()) waysFull.push(at)
    return waysFull
  }
  setInTheWay(inTheWay)
  // In the Bay in tiles the body's own core holds the ground round the eye too, asked again as it moves: without it a
  // person who got down in a shared world fell through a world their core did not have (#526).
  if (STREAM && far) { const tell = () => shadow?.postMessage({ bay: [Math.round(pose.x * M), Math.round(pose.z * M)] } as never); tell(); setInterval(tell, 500) }
  // In a lobby (#526, arrival.ts): whoever joins is set down on their feet in a place of their own, round where the
  // host's world says one arrives if this page finds something to stand on there, else round the realm's meeting place
  // (local.ts `meet`), once the tiles there have come and the visitor is past the first view, if it is up (an address's
  // join): nothing moves under the still picture. Until then the keys move nothing; if the eye is moved from where the
  // page opened it anyway (the console, a check), it is left where it was put. `engine.arrival` says how it went.
  const arrival: ArrivalState = { state: 'waiting' }
  // (An address that says where the eye is, `?at=`, is kept as realms.ts keeps it: nothing is set down.)
  let arriving = joined && !query.has('at') ? controls.push({ name: 'arriving', solid: true }) : null
  const arrived = (state: ArrivalState['state']) => { if (arrival.state === 'waiting') arrival.state = state; arriving?.(); arriving = null }
  // (A world that never says where one arrives, in a minute: the keys are given back, and the eye stays.)
  let settling = false
  if (joined) setTimeout(() => { if (!settling) arrived('eye') }, query.has('at') ? 0 : 60_000)
  // (Any move counts: nothing of the page's own moves the eye while the keys are held still, and a check may put it a metre off.)
  const openedAt = [pose.x, pose.y, pose.z], moved = () => Math.hypot(pose.x - openedAt[0], pose.y - openedAt[1], pose.z - openedAt[2]) > 0.05
  const settle = async (told: unknown): Promise<void> => {
    settling = true
    const [{ LENS, STAND_REACH, said, stand }, within] = await Promise.all([import('../../../../../engine/page/arrival.ts'), lists()])
    const host = said(told), own = said(LOCAL?.meet ?? LOCAL?.arrive)
    if (!own) return arrived('eye')
    // A host that names no place sends the realm's own arrival (serve.ts `groundWord`): the first view's eye, no place to stand.
    const landing = LOCAL?.arrive ? said(LOCAL.arrive) : null
    const named = host && within(host.x, host.z) && !(landing && Math.hypot(host.x - landing.x, host.z - landing.z) < 1) ? host : null
    const middles = named ? [named, own] : [own]
    for (const m of middles) { mover.postMessage({ bay: [m.x, m.z] } as never); shadow?.postMessage({ bay: [m.x, m.z] } as never) }
    // A moment for where everyone already here stands to be heard; and the first view, if it is up, left.
    await new Promise((r) => setTimeout(r, 800))
    while (first && !first.engaged && arrival.state === 'waiting') await new Promise((r) => setTimeout(r, 200))
    if (arrival.state !== 'waiting') return
    if (moved()) return arrived('moved')
    const inner = getInner()
    const placement = await withGroundAt(inner, middles, STAND_REACH, 20_000, (ready) => {
      if (getInner() !== inner || moved()) return null
      const found = stand({
        host: named && ready[0] ? named : null,
        own: ready[ready.length - 1] ? own : null,
        spot: joined!.spot, others: others?.standing() ?? [],
        ground: { within, feet: (x, z) => core.roof_at(Math.round(x), Math.round(z)), kind: (x, y, z) => core.world_kind(Math.floor(x), Math.floor(y), Math.floor(z)) },
      })
      if (!found) return null
      const [x, , z] = found.at
      const ax = x + Math.sin(found.yaw) * 100, az = z - Math.cos(found.yaw) * 100
      return { found, ax, az, ay: core.roof_at(Math.round(ax), Math.round(az)) }
    })
    if (moved()) return arrived('moved')
    if (!placement) return arrived('eye')
    const { found, ax, ay, az } = placement
    const [x, f, z] = found.at
    shadow?.postMessage({ bay: [x, z] } as never)
    jumpEye({ x: x / M, y: (f + 18.5) / M, z: z / M, yaw: found.yaw, pitch: found.pitch })
    // The realm's own lens, not the first view's long one: whoever stands beside is in the picture.
    setFov(canvas.clientHeight > canvas.clientWidth ? LENS.upright : LENS.wide)
    me.view = 'behind'
    me.walk(true)
    // Its feet, once its core has said: where it was set down, or it is taken up and left an eye over that place.
    const stood = () => !!me.feet && Math.abs(me.feet.at[1] - f) <= 10 && Math.hypot(me.feet.at[0] - x, me.feet.at[2] - z) <= 10
    for (const until = performance.now() + 8000; performance.now() < until && !stood();) await new Promise((r) => setTimeout(r, 100))
    if (!stood()) { me.walk(false); jumpEye({ x: x / M, y: (f + 16.5) / M, z: z / M }); return arrived('eye') }
    // The look from where the eye rides (behind and over the body; higher and further back on a phone held upright):
    // at the ground 10 m ahead of the feet, so that a wish made at once is made there and not down the hill beyond.
    // Where it rides turns on the look itself (person.ts `behindAt`), so the two are found together, from the feet;
    // not from where the eye is this frame, which may be on its way there still (the look then fell 10.4 or 11.4 m
    // ahead by which frame it was).
    if (Number.isFinite(ay)) {
      let pitch = found.pitch
      for (let i = 0; i < 8; i++) { const eye = behindAt([x, f, z], found.yaw, pitch); pitch = Math.max(-0.6, Math.min(0.05, Math.atan2(ay - eye[1], Math.hypot(ax - eye[0], az - eye[2])))) }
      pose.pitch = pitch
    }
    Object.assign(arrival, { round: found.round, at: found.at, yaw: found.yaw })
    arrived('standing')
  }
  // Whoever rides from this page is seen in their seat (#367): from behind, the kart went up the street with nobody in it.
  // The page places its own rider each frame where the thing is, so they are not the tenth of a second behind that others see them.
  const seated: Person = { at: [0, 0, 0], yaw: 0, seed: seedOf(others?.name ?? 'me'), move: { move: named.drive, t: 10 }, own: true }
  /** When they were last seen settling into the seat (seconds): the hands go to the wheel from there. */
  let settledAt = -Infinity
  folk.from.push((_view, seconds) => {
    const alive = getAlive()
    const r = alive.rider
    if (!r || alive.inside) return []
    const [qx, qy, qz, qw] = r.frame
    const headOff = r.enclosed && r.cabinHeight ? Math.max(6, r.cabinHeight - 1.5) : 12
    // Rotate the head offset by the vehicle's frame so the near-camera hide check matches the inverted cabin.
    const hx = 2 * (qx * qy - qw * qz) * headOff, hy = (1 - 2 * (qx * qx + qz * qz)) * headOff, hz = 2 * (qy * qz + qw * qx) * headOff
    /* With the eye brought right in over them (a wall behind), their own figure is not drawn in its way: as on foot. */
    if (Math.hypot(pose.x * M - (r.at[0] + hx), pose.y * M - (r.at[1] + hy), pose.z * M - (r.at[2] + hz)) < 9) return []
    seated.at = r.at; seated.yaw = r.localYaw; seated.frame = r.frame; seated.time = seconds
    seated.inCar = r.enclosed
    seated.cabinHeight = r.cabinHeight
    seated.cabinHalfW = r.cabinHalfW
    seated.cabinFloorOffset = r.cabinFloorOffset
    seated.passenger = r.passenger
    seated.move = { move: r.enclosed ? named.drive : named.sit, t: 10 }
    seated.look = me.carry ? { ...(me.limbs.look ?? {}), carry: me.carry } : me.limbs.look
    const settling = deps.settling?.()
    if (settling) {
      settledAt = seconds
      seated.carry = undefined
      Object.assign(seated, drawnEntering(settling))
      return [seated]
    }
    seated.inCabin = seated.carEntry = seated.moveName = seated.stride = seated.walking = seated.running = seated.pace = undefined
    const u = Math.max(0, Math.min(1, (seconds - settledAt) / HANDS_TO_WHEEL))
    seated.carry = r.steeringGrip ? { left: r.steeringGrip.left, right: r.steeringGrip.right, weight: u * u * (3 - 2 * u) } : undefined
    return [seated]
  })
  const onFlyKey = () => { if (!getResetInProgress()) me.fly(); return true }
  let boundFlyCode = actions.codeOf('fly')
  let unbindFly: (() => void) | void = controls.always(boundFlyCode, onFlyKey)
  actions.onChange(() => {
    const next = actions.codeOf('fly')
    if (next === boundFlyCode) return
    unbindFly?.()
    boundFlyCode = next
    unbindFly = controls.always(boundFlyCode, onFlyKey)
  })

  return {
    others,
    remoteActors,
    get shadow() { return shadow },
    get shadowAge() { return shadowAge },
    get shadowLosses() { return shadowLosses },
    set shadowLosses(n: number) { shadowLosses = n },
    get shadowCoreReverted() { return shadowCoreReverted },
    set shadowCoreReverted(v: boolean) { shadowCoreReverted = v },
    get shadowLossesTotal() { return shadowLossesTotal },
    get lastShadowReason() { return lastShadowReason },
    setRecoreState(url, module) {
      // A reply still in flight from the previous module cannot vouch for this one.
      shadowAge++
      rejectedCore = undefined
      recoreUrl = url
      recoreModule = module
    },
    loseShadow,
    me,
    inTheWay,
    arrival,
    settle,
  }
}
