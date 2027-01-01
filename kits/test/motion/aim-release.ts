// The player with a gun as the page has them (#3183), for the checks of how the aim ends: the page's own mover and combat tools, in the page's
// order. The mover runs, the tools step, the weapon is posed (`syncWeapon`), the picture is drawn. A press falls between two pictures.
import { createWeaponAnimTracker, type Person } from '../../../engine/page/people.ts'
import { WEAPON_MESHES } from '../../../engine/page/weapon-mesh.ts'
import { weaponPose } from '../../../engine/page/weapon-pose.ts'
import { createCombatTools } from '../../combat/combat-tools.ts'
import { fitted, type Step } from './armed.ts'
import { course, outline } from './course.mjs'

export type V3 = [number, number, number]
export type Gun = 'sixSeven' | 'ak47' | 'mac10'
/** A round as it left: where from, which way, and what it met. */
export type Round = { frame: number; from: number[]; way: number[]; met: number[] | null }
type Course = {
  me: { weapon: unknown; frame(dt: number): unknown; feet: { at: V3; yaw: number } | null }
  pose: { x: number; y: number; z: number; yaw: number; pitch: number }; step(keys: readonly string[]): Step
}
/** One of the fleet, parked across their way. */
const CAR = { rows: outline('rove'), at: [0, 0, 90], heading: 0, vel: 0 }
/** `still`: the picture as it is without the turn back, which is what it was before #3183. `cover`: what a round can meet. `car`: one is parked across their way. */
export async function playing(tool: Gun, fps: number, { still = false, cover = null as null | ((o: readonly number[], d: readonly number[], most: number) => { pos: number[]; normal: number[]; dist: number; hard: boolean } | null), car = false } = {}) {
  let p: Person | null = null, now = 0, frames = 0, seed = 1
  const c = (course as unknown as (o: object) => Course)({ asset: fitted, fps, cars: car ? () => [CAR] : null, beforePose: (q: { lookYaw?: number }) => { if (still) q.lookYaw = undefined } })
  const tracker = createWeaponAnimTracker(), dt = 1 / fps, rounds: Round[] = [], trace: { heading: number; raised: boolean; fireAge: number }[] = []
  const way = (): V3 => [Math.sin(c.pose.yaw) * Math.cos(c.pose.pitch), Math.sin(c.pose.pitch), -Math.cos(c.pose.yaw) * Math.cos(c.pose.pitch)], eye = (): V3 => [c.pose.x * 10, c.pose.y * 10, c.pose.z * 10]
  const holder = () => { const h = p!.handR!; return { feet: p!.at, handPos: [h[9], h[10], h[11]], handRight: [h[0], h[1], h[2]], handUp: [h[3], h[4], h[5]], handBack: [h[6], h[7], h[8]], yaw: p!.yaw, drawn: p!.handDrawn } }
  const told: Record<string, unknown> = {
    holder, raycast: cover ?? (() => null), groundAt: () => p!.at[1],
    ballisticsFire: (_: unknown, from: number[], d: number[], met: { pos: number[] } | null) => { rounds.push({ frame: frames, from: [...from], way: [...d], met: met ? [...met.pos] : null }) },
  }
  const tools = await createCombatTools(null as never, 'rgba16float', new Proxy(told, {
    get: (t, k) => t[k as string] ?? (/^(probe|is|can|view|melee|combatAudio|then|sightWithin|firearmRaycast)/.test(String(k)) ? undefined : () => undefined),
  }) as never)
  const seeded = <T>(what: () => T): T => { const was = Math.random; Math.random = () => (seed = seed * 16807 % 2147483647) / 2147483647; try { return what() } finally { Math.random = was } }
  tools.select(tool)
  const sync = () => {
    if (p) seeded(() => tools.update(dt, eye() as never, way() as never))
    const from = (c.me.feet?.at ?? [0, 0, 0]) as V3, d = way(), act = tools.action(dt), raised = Boolean(tools.raised), fireAge = act.lastFireTool === tool || tool === 'ak47' && act.lastFireTool === 'rifle' ? act.lastFireAge : Infinity
    const { anim } = tracker.step({ tool, fireAge, ads: raised, dt, hasSkinnedPlayer: true }), target = from.map((v, k) => v + (k === 1 ? 15 : 0) + d[k] * 240) as V3
    c.me.weapon = { ...weaponPose(act, from as never, c.me.feet?.yaw ?? 0, d as never, target as never, now, raised), model: WEAPON_MESHES[tool], shoulder: raised, anim: anim ?? undefined }
    trace.push({ heading: c.me.feet?.yaw ?? NaN, raised, fireAge })
    now += dt
  }
  const frame = c.me.frame.bind(c.me)
  c.me.frame = (by) => { const took = frame(by); sync(); return took }
  const step = (keys: readonly string[]) => { const s = c.step(keys); p = s.p; frames++; return s }
  return {
    me: c.me, pose: c.pose, rounds, trace, tools, step,
    press: (down: boolean) => { seeded(() => tools.primary(eye() as never, way() as never, down)) },
    aim: (on: boolean) => { tools.setAim(on) },
    run: (seconds: number, keys: readonly string[]) => { let s!: Step; for (let i = 0; i < Math.round(seconds * fps); i++) s = step(keys); return s },
  }
}
export type Playing = Awaited<ReturnType<typeof playing>>
export const wrap = (a: number) => Math.atan2(Math.sin(a), Math.cos(a)), deg = (a: number) => a * 180 / Math.PI
/** The way the body is drawn facing, clockwise from -z. */
export const drawnYaw = ({ inst }: Step) => Math.atan2(-inst.model[8], inst.model[10])
