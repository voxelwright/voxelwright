// #2962. A heavy landing leaves the body on top of the cells, and the smooth pavement over them lies up to half a cell lower.
// Beside a kerb the ground is no plane either, and the shoes went up to 10 cm into it as the body stood up.
//
// The ground and the paths are numbers from landings in the live game, in world cells of 10 cm. Not in a landing, a shoe beside
// a kerb goes up and down no faster than its own step has it.
import assert from 'node:assert/strict'
import type { Person } from '../../engine/page/people.ts'
import { createAnimInstance, crowdVariety, sampleClipPose, stepCharacterAnim, stepCharacterRootOnly } from '../characters/character-anim.ts'
import { forwardKinematics, limbRigFor, mulMat4Into } from '../characters/character-ik.ts'
import { takesOf } from '../characters/character-takes.ts'
import { wearMotion } from '../characters/motion-match.ts'
import { parseMotionSet } from '../characters/motion-set.ts'
import { file, player as known, roster } from './motion/cast.mjs'
import { course as anyCourse, FLOOR, START } from './motion/course.mjs'
import { lowest, shoeVertices } from './motion/skin.mjs'

/** The pavement about the landing (x, z from it): how far under the cell top it is there, and how it climbs. */
const UNDER = 0.332, ALONG_X = -0.0409, ALONG_Z = 0.0217
/** The road past the kerb is a cell lower, and the wall stands on the other side. Both run slantwise. From the nearer kerb a
 * heel hangs over the edge. */
const KERBS = [2.25, 1.7], WALL = -3.75, SLANT = 0.44
const YAW = -2.8254
/** How far a sole can be in the pavement (cm). Under one nobody sees it, and without the fix it was 4 to 10. */
const DEEPEST = 1
/** A resting sole should be within 1.5 cm of the road. The idle take can lift a foot of its own accord. */
const HOVER = 1.5
/** How far up or down a shoe can go in one frame of a walk or a turn beside a kerb (cm). Their own steps have up to 5.6, and a
 * shoe that is lifted out of the road and let go again has 8 to 11. */
const SNAP = 6
/** The same for a turn at a run, by frames a second, for a shoe its take has standing and for any (the turn's own steps have 16.5 at 30 and 8.1 at 60). */
const PUT_UP: Record<number, number> = { 30: 5, 60: 4, 120: 3 }, TURN_SNAP: Record<number, number> = { 30: 17.5, 60: 8.6, 120: SNAP }
/** The same for a shoe that leaves a landing for another move, at 60 frames a second. A run has 6.3 of its own there. */
const LETS_GO = 7
/** Additional ankle travel allowed over the same uncorrected frame, cm/s (1.5 cm at 60 Hz). */
const EXTRA = 90

type Row = readonly [t: number, x: number, y: number, z: number]
interface Landing { name: string, ends: number, follows: string, path: readonly Row[] }
/** `ends`: where in the recording the body leaves it. The path is the body's, in seconds from then. */
const LANDINGS: readonly Landing[] = [
  { name: 'played out', ends: 1.287, follows: 'idle', path: [
    [0.033, 0, 0, 0], [0.05, -0.019, -0.02, 0.012], [0.067, -0.018, -0.036, 0.011], [0.083, -0.018, -0.049, 0.011], [0.1, -0.018, -0.059, 0.011],
    [0.15, -0.017, -0.099, 0.011], [0.2, -0.017, -0.145, 0.011], [0.25, -0.017, -0.192, 0.01], [0.3, -0.016, -0.235, 0.01], [0.4, -0.016, -0.302, 0.01]] },
  { name: 'played out, sliding', ends: 1.295, follows: 'idle', path: [
    [-0.1, -0.086, 0, 0.261], [-0.083, -0.086, 0, 0.261], [-0.033, -0.068, 0, 0.209], [0, 0, 0, 0], [0.017, 0, 0, 0], [0.033, 0.013, 0, -0.038],
    [0.05, 0.002, -0.02, -0.061], [0.067, 0.008, -0.036, -0.079], [0.1, 0.006, -0.06, -0.07], [0.15, 0.004, -0.101, -0.061], [0.2, 0.002, -0.15, -0.055],
    [0.25, 0.001, -0.199, -0.052], [0.3, 0.001, -0.244, -0.05], [0.4, 0, -0.315, -0.048]] },
  // The earlier wall stop at 0.853 s. Last sampled pose at 60 Hz, then the same vertical settling as the full take.
  { name: 'early wall stop', ends: 0.837, follows: 'idle', path: [
    [-0.1, 0.026, 0, -0.081], [-0.083, 0.021, 0, -0.064], [-0.067, 0.017, 0, -0.052], [-0.05, 0.02, 0, -0.062], [-0.033, 0.021, 0, -0.063], [-0.017, 0.009, 0, -0.029], [0, 0, 0, 0],
    [0.033, 0, 0, 0], [0.05, 0, -0.02, 0], [0.1, 0, -0.059, 0], [0.2, 0, -0.145, 0], [0.3, 0, -0.235, 0], [0.4, 0, -0.302, 0]] },
  { name: 'cut short by the wall', ends: 1.12, follows: 'stop-walk', path: [
    [-0.1, 0.149, 0, -0.456], [-0.067, 0.121, 0, -0.37], [-0.033, 0.07, 0, -0.215], [-0.017, 0.036, 0, -0.111], [0, 0, 0, 0], [0.017, 0, 0, 0],
    [0.033, -0.013, 0, 0.039], [0.05, -0.057, -0.02, 0.059], [0.067, -0.065, -0.036, 0.086], [0.1, -0.061, -0.06, 0.076], [0.15, -0.056, -0.1, 0.067],
    [0.2, -0.054, -0.147, 0.062], [0.25, -0.052, -0.193, 0.058], [0.3, -0.051, -0.236, 0.056], [0.4, -0.051, -0.303, 0.054]] },
]

const isWall = (x: number, z: number): boolean => !flat && x < WALL + SLANT * z
let kerb = KERBS[0]!, under = UNDER, past = -1, flat = false
/** `past`: how much higher the ground past the kerb is, or NaN where nobody knows. */
const pavement = (x: number, z: number): number => flat ? -under + (x > kerb ? past : 0) : -under + ALONG_X * x + ALONG_Z * z + (x > kerb + SLANT * z ? past : 0)
/** As `footGroundAt` has it: a column of wall answers with the height it was asked at. */
const footGround = (x: number, z: number, y = 0): number => isWall(x, z) ? y : pavement(x, z)

function bodyAt(path: readonly Row[], t: number): [number, number, number] {
  const k = path.findIndex(row => row[0] >= t), b = path[k] ?? path[path.length - 1]!, a = path[Math.max(0, k - 1)]!
  if (k <= 0) return [b[1], b[2], b[3]]
  const u = (t - a[0]) / (b[0] - a[0])
  return [a[1] + (b[1] - a[1]) * u, a[2] + (b[2] - a[2]) * u, a[3] + (b[3] - a[3]) * u]
}

const player = known!, course = anyCourse as unknown as (of: { asset: typeof player, fps?: number, floor?: number, blocks?: number[][], beforePose?: (p: Person) => void }) => {
  step(keys: string[], stick?: [number, number]): { p: Person, inst: ReturnType<typeof createAnimInstance>, at: number[] }
  put(blocks: number[][], kind?: number): void
}
const set = parseMotionSet(file('sf/characters/player.mot'))
const failures: string[] = [], followed = new Set<string>()
const check = (ok: boolean, says: string): void => { console.log('  ' + says); if (!ok) failures.push(says) }

/** The body at a time after it leaves the recording, for as long as `ends` says it was in it. */
interface Told { at: [number, number, number], yaw?: number, aloft?: boolean, speed?: number, person?: Partial<Person>, floor?: number, lod?: 0 | 1 | 2 }
type Way = (t: number, lands: boolean) => Told
interface Landed { next: string, at: number, deepest: number[], inClip: number[], last: number[], snap: number, extra: number, hover: number, idleHover: number, lift: number, atDoor: number, released: boolean }
/** One heavy landing through the animator, a second before the body leaves the recording to two seconds after, through the return to idle. */
function land(asset: typeof player, someone: Person, shoes: readonly number[][], ends: number, way: Way, fps: number, until: number): Landed {
  const inst = createAnimInstance(asset, crowdVariety(1, asset.name, true)), rig = limbRigFor(asset), legs = [rig.legL!, rig.legR!]
  const deepest = [Infinity, Infinity], inClip = [Infinity, Infinity], ankles = [NaN, NaN]
  const raw = new Float32Array(inst.worldMats.length), previous = [NaN, NaN], added = [0, 0]
  const shiftX = [0, 0], shiftZ = [0, 0]
  let hover = 0, idleHover = 0, lift = 0, atDoor = 0
  let at = 0, next = '', extra = 0, snap = 0, last = [NaN, NaN]
  for (let i = Math.ceil(-0.95 * fps); i <= until * fps; i++) {
    const t = i / fps, lands = t <= 1e-9, told = way(t, lands), speed = told.speed ?? 0
    if (told.person?.carEntry?.t === 0) atDoor = Math.max(...added)
    const pose = stepCharacterAnim(inst, {
      ...someone, at: told.at, yaw: told.yaw ?? YAW, time: t + 10, aloft: told.aloft ?? false, own: true, walking: speed > 0 ? 1 : 0, running: speed > 20 ? 1 : 0, footGround,
      climbing: lands ? { take: 'landHeavy', t: ends + t, left: null, right: null } : undefined,
      footMotion: lands || told.aloft ? undefined : { requested: speed, measured: speed, timeScale: 1, goal: [0, 0], quick: 150 },
      ...told.person,
    }, [0, 0, 0], t + 10, null, told.lod)
    const m = inst.model, size = m[5]!
    // The blend history is the pose before the final landing correction. Compare the same ankle on the same frame,
    // so a fast descent elsewhere in the take cannot conceal a snap while the foot is nearly still.
    forwardKinematics(asset, inst.outT, inst.outR, inst.outS, raw)
    for (const [k, leg] of legs.entries()) {
      const before = 10 * (m[13]! + size * raw[leg[2] * 16 + 13]!)
      const y = 10 * (m[13]! + size * inst.worldMats[leg[2] * 16 + 13]!)
      assert.ok(Number.isFinite(y), 'the pose is a pose')
      added[k] = y - before
      lift = Math.max(lift, Math.abs(added[k]!))
      if (!lands) snap = Math.max(snap, Math.abs(y - ankles[k]!))
      if (Number.isFinite(previous[k])) extra = Math.max(extra, Math.abs(y - ankles[k]!) - Math.abs(before - previous[k]!))
      // A vertex held on the lip must also let go smoothly sideways when the next step starts.
      const f = leg[2] * 16, dx = inst.worldMats[f+12]! - raw[f+12]!, dz = inst.worldMats[f+14]! - raw[f+14]!
      const sx = 10 * (m[0]! * dx + m[8]! * dz), sz = 10 * (m[2]! * dx + m[10]! * dz)
      extra = Math.max(extra, Math.hypot(sx - shiftX[k]!, sz - shiftZ[k]!))
      shiftX[k] = sx; shiftZ[k] = sz
      previous[k] = before
      ankles[k] = y
    }
    if (!lands) next ||= pose.activeClipName
    // Over the pavement under each part of the shoe. What is in the wall, or past a kerb that the shoe may hang over, is over nothing.
    const uneven = (x: number, z: number): number => {
      const wx = m[0]! * x + m[8]! * z + m[12]!, wz = m[2]! * x + m[10]! * z + m[14]!, g = isWall(wx, wz) ? NaN : pavement(wx, wz)
      return Number.isNaN(g) ? -Infinity : g / size
    }
    // Contact is 0.32 s into Land Heavy. Check ankle travel throughout, and penetration from 0.2 s after contact.
    if (lands && ends + t < 0.52) continue
    last = [0, 1].map(k => 10 * (lowest(asset, inst.currJoints, shoes[k]!, told.floor === undefined ? uneven : undefined).y * size + m[13]! - (told.floor ?? 0)))
    for (const k of [0, 1] as const) {
      const over = last[k]!, lows = lands ? inClip : deepest
      if (t > 0.5 && k === 0 && over > 5 && added[k]! > 0.01) idleHover += 1 / fps
      if (t >= 2 && added[k]! > 0.01) hover = Math.max(hover, over)
      if (over < lows[k]!) { lows[k] = over; if (!lands && over === Math.min(...deepest)) at = t }
    }
  }
  return { next, at, deepest, inClip, last, snap, extra, hover, idleHover, lift, atDoor, released: !Number.isFinite(inst.landed?.y) }
}
const cm = (v: readonly number[]): string => v.map(q => q.toFixed(1)).join(' and ')

/** Landings with the heading turned 35 degrees from the wall, as the recording goes along it: how far under the cells the
 * pavement is there, and how far off the kerb. In three of the four the left shoe comes down half over the edge. */
const TURNED = 35 * Math.PI / 180, TURNED_FROM = 0.337, TURNED_ENDS = 1.297
const TURNED_AT = [[0.375, 1.5], [0.35, 2.4], [0.32, 2.6], [0.35, 1.7]] as const
/** The pavement over the top of the cells instead of under it. */
const OVER = [0.2, 0.33, 0.45]
const played = LANDINGS[0]!, settles = (t: number): number => bodyAt(played.path, t)[1] * under / UNDER
let count = 0
for (const figure of [player, roster.find(a => a.name === 'style-c')!]) {
  const asset = wearMotion(figure, set, sampleClipPose)
  for (let i = 0; i < 30 && !takesOf(asset).landHeavy; i++);
  const heavy = takesOf(asset).landHeavy
  assert.ok(heavy, `${figure.name} has the recording`)
  const shoes = shoeVertices(asset, limbRigFor(asset)), someone = course({ asset }).step([]).p
  for (const fps of [30, 60, 120]) {
    for (const grade of fps === 60 ? [-25, -20, -10, 15, 25] : [-25]) {
      dropped(asset, fps, (_x, along) => (along - 93) * grade / 100, `${grade}% grade`)
    }
    if (fps === 60) {
      for (const grade of [-10, -20, -30, 20]) for (const edge of [2.4, 1.8, 1.2]) {
        dropped(asset, fps, (x, along) => (along - 93) * grade / 100 - 0.33 - (x >= edge ? 1 : 0), `${grade}% grade, kerb at ${edge}`)
      }
      dropped(asset, fps, x => -0.2 * Math.abs(x), 'crown with a 20% fall to either side')
      dropped(asset, fps, (x, along) => x < 0.8 ? 0 : -1 + 0.1 * (along - 93), 'grade on the far side of the kerb')
      for (const grade of [4.7, 60]) dropped(asset, fps, x => grade * x / 100, `${grade}% crossfall`)
      const inst = dropped(asset, fps, x => x >= 1 ? -1 : 0)
      assert.ok(Number.isFinite(inst.landed.y), 'standing at the kerb after a heavy landing')
      stepCharacterRootOnly(inst, { ...someone, at: [0, 0, 0] }, [0, 0, 0], inst.lastSeconds + 1 / fps)
      check(Number.isNaN(inst.landed.y), `${asset.name}, teleport on a frame with no new pose releases landing support`)
    }
    overEdge(asset, fps, 0)
    overEdge(asset, fps, 40)
    if (fps === 60) overEdge(asset, fps, 36)
    const rests = (r: Landed): boolean => Math.min(...r.deepest, ...r.inClip) >= -DEEPEST && r.hover <= HOVER
    const ran = (name: string, ends: number, way: Way, wants: (r: Landed) => boolean = rests, until = 2): Landed => {
      const r = land(asset, someone, shoes, ends, way, fps, until)
      count++
      check(wants(r) && r.extra <= EXTRA / fps, `${figure.name}, ${name}, ${fps} Hz: into ${r.next}, lowest soles ${cm(r.deepest)} cm, ${Math.round(r.at * 1000)} ms after, ${cm(r.inClip)} before, ${cm(r.last)} at the end, ${r.snap.toFixed(1)} in a frame, ${r.extra.toFixed(2)} cm extra, ${r.hover.toFixed(2)} cm hover when supported`)
      return r
    }
    under = UNDER; past = -1
    for (kerb of KERBS) for (const landing of LANDINGS) {
      const { next } = ran(`${landing.name}, kerb at ${kerb}`, landing.ends, t => ({ at: bodyAt(landing.path, t) }))
      followed.add(next)
      assert.ok(next.startsWith('motion:' + landing.follows), next)
    }
    for (const degrees of [35, 42]) for (const landing of LANDINGS) {
      ran(`${landing.name}, turned ${degrees} degrees`, landing.ends, t => ({
        at: bodyAt(landing.path, t), yaw: YAW - degrees * Math.PI / 180,
      }))
    }
    // The same way as the recording goes, along a heading of its own.
    const gone = (t: number): number => { const u = Math.min(t, heavy.seconds) * heavy.hz, i = Math.min(heavy.way.length / 3 - 2, Math.floor(u)), a = heavy.way[i * 3]!; return a + (heavy.way[i * 3 + 3]! - a) * (u - i) }
    const turned = (name: string): Landed => ran(name, TURNED_ENDS, t => {
      const yaw = YAW - TURNED, go = gone(Math.max(TURNED_FROM, TURNED_ENDS + Math.min(0, t))) - gone(TURNED_FROM)
      return { at: [Math.sin(yaw) * go, t > 0 ? settles(t) : 0, -Math.cos(yaw) * go], yaw }
    })
    for (const [low, off] of TURNED_AT) { under = low; kerb = off; turned(`turned 35 degrees, kerb at ${off}`) }
    under = TURNED_AT[0][0]; kerb = TURNED_AT[0][1]
    past = -60; turned('turned, at the edge of a roof')
    past = NaN; turned('turned, with nothing known past the edge')
    past = -1
    kerb = KERBS[0]!
    for (const over of OVER) { under = -over; ran(`pavement ${(over * 10).toFixed(1)} cm over the cells`, played.ends, t => ({ at: [0, t > 0 ? settles(t) : 0, 0] })) }
    // A shoe rolls across the lip during the blend. It used to remember the lower road after it had reached the
    // pavement, or pop up in one frame as the higher ground took over. Cross both headings with all four heights.
    flat = true; kerb = 0.8
    for (const degrees of [35, 42]) for (under of [0.45, UNDER, 0, -0.45]) {
      ran(`flat kerb, ${degrees} degrees, pavement ${(-under * 10).toFixed(2)} cm`, played.ends, t => ({
        at: [0, t > 0 ? settles(t) : 0, 0], yaw: YAW - degrees * Math.PI / 180,
      }))
    }
    under = UNDER
    // Keep the original long take above and exercise the current cut (1.13 s) through the idle fidgets.
    const still = (t: number): Told => ({ at: [0, t > 0 ? settles(t) : 0, 0], yaw: YAW - TURNED })
    ran('current take, standing at the lip', heavy.land, still, rests, fps === 60 ? 10 : 2)
    // Let the landing settle, then watch the left shoe through several cycles of breathing.
    for (const [model, hz, degrees, edge] of [
      ['player-one', 60, 35, 0.8], ['player-one', 120, 42, 0.8], ['style-c', 30, 35, 0.8], ['style-c', 120, 35, 0.6],
    ] as const) if (figure.name === model && fps === hz) {
      kerb = edge
      for (under of [0.45, UNDER, 0, -0.45]) {
        const r = ran(`slide then stand, ${degrees} degrees, kerb at ${kerb}, pavement ${(-under * 10).toFixed(2)} cm`, heavy.land, t => {
          const at = bodyAt(LANDINGS[1]!.path, t)
          at[1] *= under / UNDER
          return { at, yaw: YAW - degrees * Math.PI / 180 }
        }, rests, 10.5)
        check(r.idleHover === 0, `${figure.name}, ${fps} Hz, ${r.idleHover.toFixed(3)} seconds above 5 cm in ten seconds standing still`)
      }
      kerb = 0.8; under = UNDER
    }
    // At 42 degrees the later shuffle really does take the left shoe back onto the kerb.
    if (figure === player && fps === 60) ran('steps back onto the lip', heavy.land, t => ({
      at: bodyAt(LANDINGS[1]!.path, t), yaw: YAW - 42 * Math.PI / 180,
    }))
    if (figure.name === 'style-c' && fps === 120) {
      const cut = LANDINGS[3]!
      under = -0.45
      ran('releases the lip sideways', cut.ends, t => {
        const at = bodyAt(cut.path, t)
        at[1] *= under / UNDER
        return { at, yaw: YAW - TURNED }
      })
      under = UNDER
    }
    // At half a second one shoe is still held about 10 cm up. Opening the door must give that back gradually.
    ran('opens a car door', played.ends, t => ({
      ...still(t), person: t < 0.5 ? undefined : { footMotion: undefined, carEntry: { phase: 'open', t: t - 0.5, duration: 1 } },
    }), r => r.released && r.atDoor > 8, 1)
    if (fps === 60) {
      for (const grade of [NaN, 0.1]) ran(`level only after touchdown (${grade})`, heavy.land, t => ({
        ...still(t), person: { footGround: heavy.land + t < heavy.down! + 0.1 ? x => grade * x : footGround },
      }), r => r.released && r.lift === 0)
      // A slow step in the idle take can take the shoe fully off the lip. It must come down to the road.
      ran('current take, slides off the lip', heavy.land, t => ({ at: bodyAt(LANDINGS[1]!.path, t) }))
      ran('changes detail level', played.ends, t => ({ ...still(t), lod: t >= 0.5 ? 2 : 0 }), r => r.released, 1)
      const echo = (_x: number, _z: number, y = 0): number => y
      ran('lands on a car going downhill', heavy.land, t => {
        const age = Math.max(0, heavy.land + t - heavy.down!), y = -15 * age, z = -40 * age
        return { at: [0, y, z], floor: y, person: { carried: { x: 0, y, z, turn: 0, vx: 0, vz: -40 }, footGround: echo } }
      }, r => r.lift < 0.01 && r.released, 0.3)
      ran('wall echoes the height it was asked at', heavy.land, t => ({
        at: [0, t > 0 ? settles(t) * 0.45 / UNDER : 0, 0], floor: -0.45,
        person: { footGround: (x, _z, y = 0) => x < -1.5 ? y : -0.45 },
      }), r => rests(r) && Math.max(...r.last) < HOVER)
      for (const move of ['remote', 'aim', 'phone', 'Sit', 'wave']) ran(`leaves without footMotion: ${move}`, played.ends, t => {
        const walks = t >= 0.5 && move !== 'Sit' && move !== 'wave'
        return { at: [0, t > 0 ? settles(t) : 0, walks ? -20 * (t - 0.5) : 0], yaw: 0, floor: -UNDER, person: {
          own: move !== 'remote', ...(move === 'remote' || t >= 0.5 ? { footMotion: undefined } : {}), walking: walks ? 1 : 0, pace: walks ? 20 : 0,
          moveName: t >= 0.5 && !walks ? move : undefined, reading: walks && move === 'phone' ? 1 : 0,
          weaponAnim: walks && move === 'aim' ? { tool: 'pistol', ads: true, fireAge: Infinity } : undefined,
          footGround: (x, z) => x >= 1.8 && z < -6 ? 3 : -UNDER,
        } }
      }, r => r.released, 1.5)
      for (const high of [0.25, 0.5, 1, 2, 3, 4]) for (const ahead of [false, true]) neighbour(asset, shoes, high, ahead)
    }
    const sliding = LANDINGS[1]!
    const stopped = ran('slides to a stop across the edge', sliding.ends, t => ({
      at: bodyAt(sliding.path, t), yaw: YAW - TURNED,
    }))
    check(Math.abs(stopped.last[0]!) < 2, `${figure.name}, ${fps} Hz, shoe rests on the lower road after sliding off the edge`)
    flat = false; under = UNDER; past = NaN; kerb = -99
    ran('nothing known of the ground', played.ends, t => ({ at: bodyAt(played.path, t) }), r => r.extra < 1e-4, 0.4)
    past = -1; kerb = KERBS[1]!
    // Off the kerb before the shoes have come to rest, and out of the landing into something else. A shoe lets go without a snap.
    const even = (r: Landed): boolean => r.snap <= LETS_GO
    ran('slides off the kerb', 0.9, t => ({ at: [Math.max(0, Math.min(6, t * 20)), t > 0.1 ? Math.max(-1.45, -(t - 0.1) * 12) : 0, 0] }), r => even(r) && Math.max(...r.last) < 4, 0.4)
    ran('runs off', 0.9, t => { const go = 40 * Math.max(0, t) ** 2 / (t + 0.1 || 1); return { at: [Math.sin(YAW) * go, t > 0 ? settles(t) : 0, -Math.cos(YAW) * go], speed: t > 0 ? 40 * Math.min(1, t / 0.1) : 0 } }, even, 0.4)
    ran('jumps', 0.9, t => ({ at: [0, t > 0 ? 45 * t - 49 * t * t : 0, 0], aloft: t > 0 }), r => Math.min(...r.last) > 20, 0.4)
    ran('turns round', 0.9, t => ({ at: [0, t > 0 ? settles(t) : 0, 0], yaw: YAW + Math.PI * Math.max(0, Math.min(1, t / 0.35)) }), even, 0.4)
  }
}

// Four metres down, two seconds after the end of the heavy take. The height of the drawn
// street is relative to the blocks, and the body comes to rest about 93 cells from the start.
function dropped(asset: typeof player, fps: number, street: Tops, unchanged?: string): ReturnType<typeof createAnimInstance> {
  const c = course({ asset, fps, floor: 60, blocks: [[-60, -44, 60, 60, -40, 400]], beforePose: p => {
    p.footGround = (x, z) => {
      const along = START[1]! - z
      return along < 60 ? FLOOR : FLOOR - 40 + street(x - START[0]!, along)
    }
  } })
  let z = 0, lastHeavy = -1, changed = 0
  for (let i = 0; i < 6 * fps; i++) {
    const { inst, at, p } = c.step(z < 62 ? ['KeyW'] : [])
    z = at[2]!
    if (p.climbing?.take === 'landHeavy') lastHeavy = i
    // outR is the pose just before the landing fit. Check every frame, including the take and the blend.
    if (unchanged && lastHeavy >= 0 && (Number.isFinite(inst.landed.y) || !inst.localR.every((v, j) => Object.is(v, inst.outR[j])))) changed++
    if (lastHeavy >= 0 && i > lastHeavy + 2 * fps) {
      if (unchanged) check(!changed, `${asset.name}, ${fps} Hz, ${unchanged}, ${changed} frames with landing support`)
      return inst
    }
  }
  assert.fail('expected two seconds of standing after a heavy landing')
}

function uncorrected(inst: ReturnType<typeof createAnimInstance>): Float32Array {
  const { asset } = inst
  const raw = new Float32Array(inst.worldMats.length), joints = new Float32Array(inst.currJoints.length)
  forwardKinematics(asset, inst.outT, inst.outR, inst.outS, raw)
  asset.jointNodes.forEach((node, j) => mulMat4Into(raw, node * 16, asset.inverseBindMatrices, j * 16, joints, j * 16))
  return joints
}

// A neighbour is a separate surface even if it, too, lies within half a cell of the block top.
function neighbour(asset: typeof player, shoes: readonly number[][], high: number, ahead: boolean): void {
  const edge = high <= 2 ? 1.5 : 2, below = high < 1 ? 0.45 : UNDER
  const inst = dropped(asset, 60, (x, along) => (ahead ? along >= 95 : x >= edge) ? high : -below)
  const m = inst.model
  const clearance = (pose: Float32Array): number[] => shoes.map(s => 10 * (m[13]! + 40 + below + m[5]! * lowest(asset, pose, s).y))
  const gaps = clearance(inst.currJoints), before = clearance(uncorrected(inst))
  // The ordinary floor fit itself raises one shoe at the 7 cm lip. Landing support must add nothing.
  check(high < 1 ? gaps.every((v, k) => Math.abs(v - before[k]!) < 0.01) : Math.max(...gaps) < HOVER && Math.min(...gaps) >= -DEEPEST,
    `${asset.name}, step ${((high + below) * 10).toFixed(1)} cm high ${ahead ? 'ahead' : 'alongside'}, resting soles ${cm(gaps)} cm above pavement`)
}

// The actual mover and the real takes. A sprint and a jump must never arm landing support. On the long drop the
// trailing shoe must stay up while the other takes the weight. With a kerb, the ground the body reaches is exactly
// the top of the blocks. The upper part of the shoe's footprint must still count there.
function overEdge(asset: typeof player, fps: number, depth: 0 | 36 | 40): void {
  const edge = depth === 36 ? 60 : 1, start = depth ? 60 : -20, off = depth === 36 ? 0.01 : depth ? 0 : 0.45
  const ground = (x: number, z: number): number => z < start ? 0 : off - depth - (x > edge ? 1 : 0)
  const blocks = [[-60, -depth - 4, start, edge, -depth, 400]]
  if (edge < 60) blocks.push([edge, -depth - 4, start, 60, -depth - 1, 400])
  const c = course({ asset, fps, blocks, floor: depth ? start : -99, beforePose: p => {
    p.footGround = (x, z) => FLOOR + ground(x - START[0]!, START[1]! - z)
  } })
  const rig = limbRigFor(asset), shoes = shoeVertices(asset, rig), foot = rig.legR![2] * 16 + 13
  let ahead = 0, heavy = false, lowestAfter = Infinity, trailing = NaN, last = 0, jumpStep = NaN
  let after = Infinity
  for (let i = 0; i < (depth ? 6 : 2) * fps; i++) {
    const leaves = depth === 40 && i > after + 2 * fps
    const { p, inst, at } = leaves ? c.step([], [0, -0.35]) : c.step(depth ? ahead < 62 ? ['KeyW'] : [] :
      i === fps / 2 ? ['KeyW', 'ShiftLeft', 'Space'] : ['KeyW', 'ShiftLeft'])
    ahead = at[2]!
    const m = inst.model, y = 10 * (m[13]! + m[5]! * inst.worldMats[foot]!)
    if (!depth) {
      if (i === 92) jumpStep = y - last
      last = y
      assert.deepEqual(inst.localR, inst.outR, 'ordinary jumps keep the original pose')
    }
    if (p.climbing?.take === 'landHeavy') {
      heavy = true
      if (depth === 36 && i === 160) trailing = y + 10 * depth
    } else if (leaves) {
      // A low shuffle can stay within a few cm of the ground for the whole step.
      if (i > after + 2.25 * fps) assert.deepEqual(inst.localR, inst.outR, 'the next walk has its own pose')
    } else if (heavy && depth === 40) {
      after = Math.min(after, i)
      const under = (x: number, z: number): number => ground(m[0]! * x + m[8]! * z + m[12]!, -m[2]! * x - m[10]! * z - m[14]!) / m[5]!
      for (const shoe of shoes) lowestAfter = Math.min(lowestAfter, 10 * (m[13]! + m[5]! * lowest(asset, inst.currJoints, shoe, under).y))
    }
  }
  assert.equal(heavy, depth > 0)
  const who = `${asset.name}, ${fps} Hz`
  // These frames are from the unmodified takes. Allow a centimetre on the fall, a millimetre on the ordinary jump.
  if (depth === 36) check(Math.abs(trailing - (asset.name === 'style-c' ? 24.52 : 25.40)) <= 1, `${who}, long drop, trailing ankle ${trailing.toFixed(2)} cm up`)
  if (!depth && fps === 60) check(Math.abs(jumpStep - (asset.name === 'style-c' ? -0.83 : -0.93)) <= 0.1, `${who}, running jump, ankle step ${jumpStep.toFixed(2)} cm`)
  if (depth === 40) check(Number.isFinite(lowestAfter) && lowestAfter >= -DEEPEST, `${who}, drop onto the block tops, lowest sole ${lowestAfter.toFixed(2)} cm`)
}

// Beside a kerb and not in a landing: the ground under a shoe is now the one level and now the other.
/** The pavement over the floor the body starts on, `x` to its right and `a` ahead (cells). The cells are its rounding. */
type Tops = (x: number, a: number) => number
function beside(name: string, asset: typeof player, fps: number, tops: Tops, keys: (t: number) => [string[], [number, number]], seconds: number, most = SNAP): void {
  const strips: number[][] = []
  for (let a = -20; a < 60; a++) for (let x = -24, from = -24, h = NaN; x <= 24; x++) {
    const top = x === 24 ? NaN : Math.round(tops(x + 0.5, a + 0.5) - 1e-6)
    if (top === h) continue
    if (x > from) strips.push([from, -60, a, x, h, a + 1])
    from = x; h = top
  }
  const ground = (x: number, z: number): number => FLOOR + tops(x - START[0]!, START[1]! - z)
  const walker = course({ asset, fps, floor: -99, blocks: strips, beforePose: p => { p.footGround = ground } }), ankles = [NaN, NaN], toes = [NaN, NaN], { legL, legR, toeL, toeR } = limbRigFor(asset)
  let snap = 0, when = 0, put = 0, putWhen = 0, was = 0
  for (let i = 0; i < seconds * fps; i++) {
    const { inst } = walker.step(...keys(i / fps)), m = inst.model
    for (const [k, leg] of [legL!, legR!].entries()) {
      const y = 10 * (m[13]! + m[5]! * inst.worldMats[leg[2] * 16 + 13]!)
      if (Math.abs(y - ankles[k]!) > snap) { snap = Math.abs(y - ankles[k]!); when = i }
      ankles[k] = y
      // A shoe its take has standing in both frames has nothing to go up for (#2962).
      const t = 10 * (m[13]! + m[5]! * inst.worldMats[(k ? toeR : toeL) * 16 + 13]!), shoe = k ? 12 : 3
      if (was & shoe && inst.matcher!.now.contacts & shoe && t - toes[k]! > put) { put = t - toes[k]!; putWhen = i }
      toes[k] = t
    }
    was = inst.matched ? inst.matcher!.now.contacts : 0
  }
  check(put < PUT_UP[fps]!, `${asset.name}, ${name}, ${fps} Hz: a shoe that stands is put up ${put.toFixed(1)} cm in a frame at most, in frame ${putWhen}`)
  check(snap < most, `${asset.name}, ${name}, ${fps} Hz: a shoe goes ${snap.toFixed(1)} cm up or down in a frame at most, in frame ${when}`)
}
const strolls = (): [string[], [number, number]] => [[], [0, -0.35]]
const turns = (t: number): [string[], [number, number]] => [[t < 1 ? 'KeyW' : 'KeyS'], [0, 0]]
for (const figure of [player, roster.find(a => a.name === 'style-c')!]) {
  const asset = wearMotion(figure, set, sampleClipPose)
  beside('a walk along the edge of a kerb', asset, 60, x => -UNDER - (x >= 1 ? 1 : 0), strolls, 5)
  // (The other figure's stride has 5.)
  if (figure === player) beside('a walk over a kerb at 15 degrees', asset, 60, (x, a) => -UNDER - (x > 0.25 - (6 - a) * Math.tan(Math.PI / 12) ? 1 : 0), strolls, 4, 4.5)
  for (const fps of [30, 60, 120]) beside('a turn round beside a kerb', asset, fps, x => -UNDER - (x > 1 ? 1 : 0), turns, 2.5, TURN_SNAP[fps])
}

// A shoe that goes up with a step by degrees is not left in it (#2962): a flight of 10 cm steps or a ledge a walk stops on, a block put under a shoe,
// a floor that comes up, and a body set down with a shoe on a kerb. `IN` is how long a sole may be over 2 cm in the ground. On stairs shoes are in
// the ground for longer anyway, as the floor is not asked for under the toe tip (#3185): `STAIRS` is what they had in all (seconds, by frames a second)
// when a shoe went up in one frame, and a frame more.
const IN = 0.101, STAIRS: Record<number, number> = { 30: 1.47, 60: 2.54, 120: 0.66 }
/** `height`: the ground over the floor the body starts on, `x` to its right and `a` ahead, at a time (cells). */
interface Ground { blocks?: number[][]; height: (x: number, a: number, t: number) => number; each?: (c: ReturnType<typeof course>, i: number) => void }
function sunk(asset: typeof player, fps: number, seconds: number, { blocks = [], height, each }: Ground, walks: [number, number], from: number, pose?: (p: Person, i: number) => void): { longest: number; deepest: number; rise: number; settled: number } {
  const rig = limbRigFor(asset), shoes = shoeVertices(asset, rig), runs = [0, 0], toes = [NaN, NaN], out = { longest: 0, deepest: 0, rise: 0, settled: 0 }
  let i = 0
  const c = course({ asset, fps, blocks, beforePose: p => { p.footGround = (x, z) => FLOOR + height(x - START[0]!, START[1]! - z, i / fps); pose?.(p, i) } })
  for (; i < seconds * fps; i++) {
    each?.(c, i)
    const t = i / fps, { inst } = c.step([], t >= walks[0] - 1e-6 && t < walks[1] - 1e-6 ? [0, -0.35] : [0, 0]), m = inst.model
    const under = (x: number, z: number): number => height(m[0]! * x + m[8]! * z + m[12]!, -m[2]! * x - m[10]! * z - m[14]!, t) / m[5]!
    for (const k of [0, 1]) {
      const y = 10 * (m[13]! + m[5]! * lowest(asset, inst.currJoints, shoes[k]!, under).y), toe = 10 * (m[13]! + m[5]! * inst.worldMats[(k ? rig.toeR : rig.toeL) * 16 + 13]!)
      runs[k] = y < -2 ? runs[k]! + 1 / fps : 0
      if (t > from) { out.longest = Math.max(out.longest, runs[k]!); out.deepest = Math.min(out.deepest, y); out.rise = Math.max(out.rise, toe - toes[k]!) }
      if (t > seconds - 1) out.settled = Math.min(out.settled, y)
      toes[k] = toe
    }
  }
  return out
}
for (const figure of [player, roster.find(a => a.name === 'style-c')!]) {
  const asset = wearMotion(figure, set, sampleClipPose), still: [number, number] = [0, 0]
  for (const fps of [30, 60, 120]) {
    const who = (what: string, { longest, deepest, rise, settled }: ReturnType<typeof sunk>): string => `${asset.name}, ${what}, ${fps} Hz: a sole is over 2 cm in the ground for ${(1000 * longest).toFixed(0)} ms at most, ${deepest.toFixed(1)} cm deep, comes up ${rise.toFixed(1)} cm in a frame, and is ${settled.toFixed(1)} cm deep in the last second`
    for (const x of [-2, 1]) for (const back of [0, -1]) {
      const put = sunk(asset, fps, 4, { height: (at, a, t) => t >= 2 - 1e-6 && at >= x && at < x + 1 && a > back && a <= back + 1 ? 1 : 0, each: (c, i) => { if (i === 2 * fps) c.put([[x, 0, back, x + 1, 1, back + 1]]) } }, still, 1)
      check(put.longest < IN && put.rise < 130 / fps && put.settled > -1, who(`a block put under the ${back ? 'middle' : 'ball'} of the ${x < 0 ? 'left' : 'right'} foot`, put))
    }
    for (const speed of [3, 12, 30]) {
      const deck = sunk(asset, fps, 4, { height: (_x, _a, t) => Math.max(0, Math.min(2, (t - 2) * speed)) }, still, 1, (p, i) => { (p.at as unknown as number[])[1] = FLOOR + Math.max(0, Math.min(2, (i / fps - 2) * speed)) })
      check(deck.longest === 0, who(`a deck that comes up at ${speed / 10} m/s`, deck))
      if (speed > 12) continue // (Faster than a shoe comes up with it.)
      const side = sunk(asset, fps, 4, { height: (at, _a, t) => at >= 0 ? Math.max(0, Math.min(1, (t - 2) * speed)) : 0 }, still, 1)
      check(side.longest < IN, who(`ground that comes up under one shoe at ${speed / 10} m/s`, side))
    }
    // Just past the edge of a ledge a walk came off, its heel over the upper level: that heel has to come up on it.
    const off = sunk(asset, fps, 6, { height: (_x, a) => a <= 18 ? 1 : 0, blocks: [[-40, 0, -60, 40, 1, 18]] }, [1 / 3, 128 / 60], 128 / 60)
    check(off.settled > -1 && off.longest < 1.3 && off.rise < 130 / fps, who('a walk stopped just past a ledge', off))
    // Set down elsewhere, more than 30 cells to the right (`teleported`), with the right shoe on a kerb.
    const moved = sunk(asset, fps, 3, { height: at => at >= 36 ? 1 : 0, blocks: [[36, 0, -40, 80, 1, 40]] }, still, 1.999, (p, i) => { if (i >= 2 * fps) (p.at as unknown as number[])[0] = START[0]! + 35 })
    check(moved.longest < IN && moved.settled > -1, who('set down with a shoe on a kerb', moved))
  }
}
{
  const asset = wearMotion(player, set, sampleClipPose), steps = Array.from({ length: 26 }, (_, n) => [-40, 0, 18 + n * 6, 40, n + 1, n === 25 ? 340 : 24 + n * 6])
  const height = (_x: number, a: number): number => Math.max(0, Math.min(26, Math.ceil((a - 18) / 6)))
  for (const fps of [30, 60, 120]) {
    const shoes = shoeVertices(asset, limbRigFor(asset))
    let worst = 0, total = 0
    for (let j = 0; j < 12; j++) {
      const stop = 1 / 3 + 1.55 + 0.05 * j, c = course({ asset, fps, blocks: steps, beforePose: p => { p.footGround = (x, z) => FLOOR + height(x, START[1]! - z) } })
      let run = [0, 0]
      for (let i = 0; i < (stop + 0.6) * fps; i++) {
        const t = i / fps, { inst } = c.step([], t > 0.33 && t < stop - 1e-6 ? [0, -0.35] : [0, 0]), m = inst.model
        if (t < stop + 0.15) continue // (The shoe that was coming down as the stick was let go.)
        const under = (x: number, z: number): number => height(0, -m[2]! * x - m[10]! * z - m[14]!) / m[5]!
        run = run.map((v, k) => inst.shoes[k]!.on && !inst.shoes[k]!.step && 10 * (m[13]! + m[5]! * lowest(asset, inst.currJoints, shoes[k]!, under).y) < -2 ? v + 1 / fps : 0)
        worst = Math.max(worst, ...run); for (const v of run) if (v) total += 1 / fps
      }
    }
    check(total < STAIRS[fps]!, `a walk stopped on stairs at 12 moments, ${fps} Hz: a standing sole is over 2 cm in a step for ${(1000 * worst).toFixed(0)} ms at most, ${(1000 * total).toFixed(0)} ms in all, ${1000 * STAIRS[fps]!} allowed`)
  }
}
assert.ok(followed.has('motion:idle-breath') && followed.has('motion:stop-walk-b'), [...followed].join())
assert.deepEqual(failures, [], `landing support must respect penetration, hover and ankle travel limits and release on departure`)
console.log(`landing-soles: ${count} landings keep both shoes on the pavement, and no shoe snaps beside a kerb`)
