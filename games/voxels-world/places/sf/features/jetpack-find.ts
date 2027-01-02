// Where the jetpack is found (#2451): an open flight case on the balcony round the Golden Gate's north tower, on the bay
// side, the pack standing in it and a strobe on its mast. Who takes it has it for good (jetpack-kept.ts). The strobe is
// seen from the roadway; after some minutes of play Mack mentions it, and hours later he sends where it is.
//
// The models are engine/sf/weapons/jetpack-case.glb and jetpack.glb (engine/sf/gear/build_jetpack.py). They are drawn as
// things worn are (people.ts `mounts`), hung from the case instead of a chest.
import { heroes, place } from '../../../../../engine/page/bay.ts'
import { actions } from '../../../../../engine/page/actions.ts'
import type { Landmark } from '../../../../../engine/page/bay/context.ts'
import type { EngineFrame, Feature } from '../../../../../engine/page/feature-registry.ts'
import { claimKey, offerInteraction } from '../../../../../engine/page/hud-enter.ts'
import type { Hud } from '../../../../../engine/page/hud.ts'
import type { Input } from '../../../../../engine/page/input.ts'
import type { V3 } from '../../../../../engine/page/jetpack.ts'
import { createPack, type JetpackPack } from '../../../../../engine/page/jetpack-pack.ts'
import type { LocalLightSink } from '../../../../../engine/page/lights.ts'
import type { Me } from '../../../../../engine/page/person.ts'
import type { WeaponMount } from '../../../../../engine/page/weapon-mesh.ts'
import { hunt, jetpackFound, keepHunt, keepJetpack } from '../jetpack-kept.ts'

/** The bridge (`sort` in heroes.json), which of the core's line of it (`hero_line`) is its roadway's height, and how far along it its north tower is (m, bridge.rs `GG_TOWER`). */
const BRIDGE = 2, ROAD_HIGH = 1, TOWER = 640
/**
 * Where the case stands from the tower's middle, m: back along the bridge, its back to the leg's south face (the leg is
 * 7.3 m deep either way there, bridge.rs `LEG`), and out from the bridge's middle on the bay side. The way round the leg
 * goes past in front of it.
 */
export const CASE = { back: 7.53, out: 16.5 } as const
/** The pack's own place in the case from the case's foot (m): its nozzles on the foam, its straps through the back. */
const STANDS = { up: 0.5, back: 0.272 } as const
/** The strobe's lens from the case's foot, and how wide it is (m). */
const LENS: Readonly<V3> = [0.32, 1.935, -0.15], LENS_WIDE = 0.056
/**
 * The strobe flashes twice, then waits: `FLASH` seconds each, the second `AGAIN` after the first, every `EVERY`. From far
 * off its lens is drawn as wide as `SEEN` of the distance, about three pixels, or it would be lost between them.
 */
const EVERY = 1.6, FLASH = 0.08, AGAIN = 0.2, SEEN = 0.004
const LIT = 45, UNLIT = 0.15
/** How far off the case and the strobe are drawn (cells), and how far from the case one can take the pack. */
const DRAWN = 2500, STROBE_SEEN = 9000, REACH = 24
/** Minutes of play, without a story on, till Mack mentions it, and till he sends its place. */
export const HINT_AFTER = 12, PIN_AFTER = 120

const CASE_GLB = '/weapons/jetpack-case.glb'
/** A pack that is out, its charge full. */
const COLD = { on: false, cruising: 0, boosting: 0, throttle: 0, charge: 1, bank: 0, stalled: 0 } as const

export interface CasePlace {
  /** Its foot, world cells. */
  readonly at: Readonly<V3>
  /** The way it faces, a unit vector (x, z). */
  readonly front: readonly [number, number]
}

/** Where the case stands for this bridge. `line` is the core's `hero_line`. */
export function casePlace(bridge: Pick<Landmark, 'at' | 'toward' | 'foot'>, line: (sort: number, u: number, which: number) => number): CasePlace | null {
  const c = place(bridge.at[0], bridge.at[1]), to = place(bridge.toward[0], bridge.toward[1]), long = Math.hypot(to.x - c.x, to.z - c.z)
  const ax = (to.x - c.x) / long, az = (to.z - c.z) / long, u = TOWER - CASE.back
  const high = line(BRIDGE, u, ROAD_HIGH)
  if (!Number.isFinite(high)) return null
  return { at: [c.x + (u * ax - CASE.out * az) * 10, (bridge.foot + high) * 10, c.z + (u * az + CASE.out * ax) * 10], front: [-ax, -az] }
}
/** Where this world has it, or null for one without the bridge. */
export async function jetpackCaseAt(line: (sort: number, u: number, which: number) => number): Promise<CasePlace | null> {
  const bridge = (await heroes()).find((h) => h.sort === BRIDGE)
  return bridge ? casePlace(bridge, line) : null
}

/** How bright the strobe is `t` seconds on: 1 in a flash, else 0. */
export const strobe = (t: number): number => { const at = ((t % EVERY) + EVERY) % EVERY; return at < FLASH || (at >= AGAIN && at < AGAIN + FLASH) ? 1 : 0 }

export interface JetpackFindInit {
  readonly place: CasePlace
  readonly me: Pick<Me, 'on' | 'feet' | 'lift' | 'jet'>
  /** Puts the pack on its finder (features/jetpack.ts). */
  readonly wear: () => void
  /** Whether something else has the player: a car, an open phone, a scene. */
  readonly busy: () => boolean
  /** Whether a job, a chase or a race is on: Mack does not write then, and it is not counted as looking about. */
  readonly working: () => boolean
  readonly hud: Pick<Hud, 'cue' | 'notice'>
  readonly input: Pick<Input, 'push' | 'device'>
  readonly smoke: { steam(at: Readonly<V3>, n?: number): void }
  /** The catches let go. */
  readonly click: (at: Readonly<V3>) => void
  /** A message from Mack; `open` is what touching it does. */
  readonly write: (text: string, open?: () => void) => void
  /** Sets the map on it. */
  readonly route: (to: { x: number; z: number; name: string }) => void
  readonly told?: (what: 'hint' | 'pin' | 'found', minutes: number) => void
}

export interface JetpackFindFeature extends Feature<'jetpackFind', JetpackFindInit> {
  readonly place: CasePlace | null
  /** Whether the pack stands in the case now. */
  readonly there: boolean
  /** What people.ts draws of it: nothing from far off. */
  mounts(): readonly WeaponMount[]
}

let init: JetpackFindInit | null = null
let pack: JetpackPack | null = null
let there = false, off = Infinity, time = 0, stepped = 0
let offered: (() => void) | null = null, keyed = ''
/** Set by taking it, until it is lit the first time: then its keys are said, in place of what `yours` said. */
let teach = false, yours: (() => void) | null = null
let minutes = 0, told: 0 | 1 | 2 = 0, kept = 0
const chest = new Float64Array(12), shown: WeaponMount[] = []
const body = { weaponMesh: { id: 'jetpack' as const, glbUrl: CASE_GLB, part: 'Body', glow: 1, muzzle: [0, 0, 0] as V3, vertices: new Float32Array(0) }, handR: new Float64Array(12) }
const lamp = { weaponMesh: { ...body.weaponMesh, part: 'Lamp' }, handR: new Float64Array(12) }

/** A place of the case's own (m), in the world (cells). */
function placed(p: Readonly<V3>): V3 {
  const { at, front: [fx, fz] } = init!.place
  return [at[0] + 10 * (fz * p[0] + fx * p[2]), at[1] + 10 * p[1], at[2] + 10 * (-fx * p[0] + fz * p[2])]
}
/** A held thing's frame has the model's X, its Z and its Y turned over (weapon-mesh.ts). `wide`: how many times its size it is, about `about`. */
function stand(f: Float64Array, wide = 1, about: Readonly<V3> = [0, 0, 0]) {
  const [fx, fz] = init!.place.front, from = placed([about[0] * (1 - wide), about[1] * (1 - wide), about[2] * (1 - wide)])
  f.set([fz * wide, 0, -fx * wide, fx * wide, 0, fz * wide, 0, -wide, 0, ...from])
}

const withdraw = () => { offered?.(); offered = null; keyed = '' }

function take() {
  const o = init!
  withdraw()
  there = false
  teach = true
  keepJetpack()
  o.me.lift = 'jet'
  o.wear()
  const at = placed([0, 0.5, 0.1])
  o.click(at)
  o.smoke.steam(at, 6)
  const device = o.input.device === 'pad' ? 'pad' : o.input.device === 'touch' ? 'touch' : 'keyboard'
  yours = o.hud.notice(`The jetpack is yours to keep. ${device === 'touch' ? 'Tap Jetpack' : `Press ${actions.glyph('fly', device)}`} to light it.`, 9000) ?? null
  o.told?.('found', Math.round(minutes))
}

/** Offers it while the player stands by it, by the key that uses things or by touch. */
function offer() {
  const o = init!, feet = o.me.on && !o.me.jet.on ? o.me.feet : null, { at } = o.place
  const near = there && feet && !o.busy() && Math.hypot(feet.at[0] - at[0], feet.at[2] - at[2]) < REACH && Math.abs(feet.at[1] - at[1]) < 25
  const touch = o.input.device === 'touch', glyph = actions.glyph('interact', o.input.device === 'pad' ? 'pad' : 'keyboard'), want = near ? `${touch}:${glyph}` : ''
  if (want === keyed) return
  withdraw()
  if (!near) return
  keyed = want
  const above = placed([0, 1.15, 0.1])
  const label = touch ? offerInteraction('Take the jetpack', take) : o.hud.cue(`${glyph}  Take the jetpack`, () => above, take).remove
  const key = o.input.push({ name: 'jetpack-case', key: (code, e) => { if (!there || e.repeat || !actions.matches('interact', code)) return false; take(); return true } })
  const claim = claimKey('interact')
  offered = () => { label(); key(); claim() }
}

/** Counts the play without it, and has Mack speak of it. */
function mention(dt: number) {
  const o = init!
  if (jetpackFound() || told === 2 || o.busy() || o.working()) return
  minutes += dt / 60
  if (told === 0 && minutes >= HINT_AFTER) {
    told = 1
    o.write('Bridges are cool again. Funny thing: the crew on the Golden Gate says somebody left a case out by the north tower, light still blinking on it. Not one of mine.')
    o.told?.('hint', Math.round(minutes))
  } else if (told === 1 && minutes >= PIN_AFTER) {
    told = 2
    const to = { x: o.place.at[0] / 10, z: o.place.at[2] / 10, name: 'North tower, Golden Gate' }
    o.write('That case is STILL up there. North tower, bay side, on the walkway round the leg. It is on your map now. Go see what it is before the crew bins it.', () => o.route(to))
    o.route(to)
    o.told?.('pin', Math.round(minutes))
  } else if (minutes - kept < 1) return
  kept = minutes
  keepHunt({ minutes, told })
}

export const jetpackFindFeature: JetpackFindFeature = {
  id: 'jetpackFind',
  get place() { return init?.place ?? null },
  get there() { return there },
  init(o) {
    init = o; pack = createPack(); there = !jetpackFound(); teach = false; yours = null; time = stepped = 0; off = Infinity
    ;({ minutes, told } = hunt()); kept = minutes
    stand(body.handR)
    // The chest it hangs from: the wearer's back is the case's front.
    const [fx, fz] = o.place.front
    chest.set([fz, 0, -fx, 0, 1, 0, fx, 0, fz, ...placed([0, STANDS.up, -STANDS.back])])
  },
  onTick(dt: number, frame: EngineFrame) {
    if (!init) return
    const { at } = init.place, { me, input, hud } = init
    time += dt
    off = Math.hypot(frame.eye[0] - at[0], frame.eye[1] - at[1], frame.eye[2] - at[2])
    if (off < DRAWN) offer(); else if (keyed) withdraw()
    if (teach && me.jet.on) {
      teach = false
      yours?.(); yours = null
      const pad = input.device === 'pad', say = (id: 'moveForward' | 'sprint' | 'jump' | 'crouch') => actions.glyph(id, pad ? 'pad' : 'keyboard')
      hud.notice(input.device === 'touch' ? 'Push forward to fly where you look. Let go to hover.' : `${say('moveForward')} flies where you look, ${say('sprint')} boosts. ${say('jump')} and ${say('crouch')}: up and down.`, 9000)
    }
    mention(dt)
  },
  onLights(lights: LocalLightSink) {
    if (!init || !there || off > 900 || !strobe(time)) return
    const at = placed([LENS[0], LENS[1] + 0.1, LENS[2] + 0.1])
    lights.addPoint(at[0], at[1], at[2], 26, 7, 3, 90, 26, 0.4, 0.6)
  },
  mounts() {
    shown.length = 0
    if (!init || off > (there ? STROBE_SEEN : DRAWN)) return shown
    if (off < DRAWN) shown.push(body)
    const flash = there ? strobe(time) : 0
    if (off < DRAWN || flash) {
      stand(lamp.handR, flash ? Math.max(1, off / 10 * SEEN / LENS_WIDE) : 1, LENS)
      lamp.weaponMesh.glow = flash ? LIT : UNLIT
      shown.push(lamp)
    }
    if (there && off < DRAWN / 2) {
      pack!.step(Math.max(0, time - stepped), chest, COLD)
      shown.push(...pack!.mounts)
    }
    stepped = time
    return shown
  },
  destroy() { withdraw(); init = pack = null; there = false; shown.length = 0 },
}
