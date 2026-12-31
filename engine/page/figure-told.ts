// What a person at a page is doing, for everyone else in the shared world to see (#2447): the small optional part `act`
// of the telling of where they are (`here`, ten times a second), how the page that plays them writes it, and how the
// others play it back on the figure they draw (presence.ts). Standing there with empty hands is no `act` at all.
//
//   w  what is in the hand (weapon-mesh.ts `WeaponToolName`)
//   a  while it is raised: the way it points, up and round from north (radians), from the chest to what is aimed at
//   n  shots, swings and reloads so far. They only go up, so a telling that was lost loses none and one heard twice is one.
//      Left out while all are 0
//   f  flags, `IS`
//   c  a car's door they are on their way through (car-told.ts)
//   m  what they are going up or over (traverse.ts), and how far into it
//
// Whoever draws someone draws them a little in the past, between two places told (person-track.ts). What they do is kept
// with the time it was so and played at that same moment, so that a gun goes off where they stood when it did, and the
// shots between two tellings are spread over the time between them: ten a second sound and look like ten a second.
//
// Pure: no page, no clock of its own. The clips are the ones the player's own figure plays for the same thing.
import { type Act, DOWN, OUT } from './act.ts'
import type { Move } from './moves.ts'
import { createWeaponAnimTracker, type Person } from './people.ts'
import { WEAPON_MESHES, type WeaponToolName } from './weapon-mesh.ts'
import { TOLD_TAKES, type TakeName } from './traverse.ts'
import { weaponPose, type WeaponAction } from './weapon-pose.ts'

/** `falling` is out to the air, past a jump. `phone`: held up and looked at. `lit`: the saber's blade is out. `out`: knocked out, and down until the hospital (said with `down`, which an older page knows). */
export const IS = { crouch: 1, aloft: 2, falling: 4, canopy: 8, down: DOWN, rising: 32, vault: 64, phone: 128, lit: 256, out: OUT } as const

/** Hung from a canopy by the hands; and falling free, arms and legs out to the air. */
export const HUNG: Move = { hold: true, keys: [{ t: 0.3, liftL: 2.7, liftR: 2.7, outL: 0.3, outR: 0.3, bendL: 0.45, bendR: 0.45 }] }
export const FALLING: Move = { hold: true, keys: [{ t: 0.35, liftL: 1.45, liftR: 1.45, outL: 1.05, outR: 1.05, lean: 0.4 }] }
/** How long a vault and getting up off the ground take, and a canopy to fill, seconds. */
export const VAULT_SECONDS = 1.15, RISE_SECONDS = 1.65, CANOPY_SECONDS = 0.5

/** What a weapon is doing, as the page that plays them has it (combat-spells.ts `arms`). */
export interface Arms { tool: WeaponToolName; raised: boolean; lit: boolean; /** From the chest to what is aimed at: up, and round from north. */ aim: readonly [number, number]; shots: number; swings: number; reloads: number }
/** What the body itself is doing (person.ts). */
export interface Doings { readonly crouching: boolean; readonly aloft: boolean; readonly falling: boolean; readonly canopy: boolean; readonly down: boolean; /** Knocked out (engine/page/person.ts `out`). */ readonly out?: boolean; readonly rising: boolean; readonly vaulting: boolean; readonly phone: boolean; /** Going up or over something (traverse.ts), and seconds into the recording of it. */ readonly climbing?: { readonly take: TakeName; readonly t: number } }

const three = (v: number) => Math.round(v * 1000) / 1000
export function actOf(body: Doings, arms: Arms | null, car?: Act['c']): Act | undefined {
  const f = (body.crouching ? IS.crouch : 0) | (body.aloft ? IS.aloft : 0) | (body.falling ? IS.falling : 0) | (body.canopy ? IS.canopy : 0) |
    (body.down || body.out ? IS.down : 0) | (body.out ? IS.out : 0) | (body.rising ? IS.rising : 0) | (body.vaulting ? IS.vault : 0) | (body.phone ? IS.phone : 0) | (arms?.lit ? IS.lit : 0)
  const m = body.climbing ? TOLD_TAKES.indexOf(body.climbing.take) : -1
  if (!f && !arms && !car && m < 0) return undefined
  return { ...(arms ? { w: arms.tool, ...(arms.raised ? { a: [three(arms.aim[0]), three(arms.aim[1])] as [number, number] } : {}), ...(arms.shots || arms.swings || arms.reloads ? { n: [arms.shots, arms.swings, arms.reloads] as [number, number, number] } : {}) } : {}), ...(f ? { f } : {}), ...(car ? { c: car } : {}), ...(m >= 0 ? { m: [m, Math.max(0, Math.min(6000, Math.round(body.climbing!.t * 100)))] as [number, number] } : {}) }
}

/** Something that happened once: a shot, a swing, a reload. */
export interface Deed { readonly kind: 'shot' | 'swing' | 'reload'; readonly tool: WeaponToolName; /** The muzzle, or the hand's place where the hand is not drawn. */ readonly at: [number, number, number]; /** Where it points, a unit way. */ readonly way: [number, number, number] }

/** Tellings kept until their moment is drawn, and deeds waiting for theirs. */
const KEPT = 16, WAITING = 24
/** More in one gap than this is no burst but another count (their page was opened again); no more than MOST of a burst are played. */
const ANOTHER = 60, MOST = 8
/** One of a kind follows another by at least this, ms (a fast gun is 15 a second); one this late is let go. */
const APART = 45, STALE = 600
/** How long lowering the gun to reload lasts here, seconds, and a swing of the blade with its way back. */
const RELOAD = 2.2, SWING = 0.26, RECOVER = 0.22
/** Chest over the feet, cells. */
export const CHEST = 13.6
const KINDS = ['shot', 'swing', 'reload'] as const

export const wayOf = (pitch: number, yaw: number): [number, number, number] => [Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), -Math.cos(yaw) * Math.cos(pitch)]
export const isTool = (v: unknown): v is WeaponToolName => typeof v === 'string' && Object.hasOwn(WEAPON_MESHES, v)
const round = (from: number, to: number) => { const d = to - from; return d - Math.round(d / (Math.PI * 2)) * Math.PI * 2 }

export interface FigureActs {
  /** A telling came: what they were doing at `t`, ms on the server's clock. */
  hear(act: Act | undefined, t: number): void
  /** Brings them to the moment they are drawn at (`t`, ms), `dt` seconds after the last frame. */
  step(t: number, dt: number): void
  /** Puts what they do on the figure, whose feet and facing are set. `busy`: a move they were given, or a seat, has their arms. */
  wear(person: Person, dt: number, busy: boolean, on?: (deed: Deed) => void): void
  is(flag: number): boolean
  readonly tool: WeaponToolName | null
  readonly raised: boolean
  readonly pitch: number
  /** What has been played of them so far. */
  readonly played: { shot: number; swing: number; reload: number }
}

export function figureActs(): FigureActs {
  const rows: { t: number; act: Act }[] = [], waiting: { t: number; kind: number }[] = []
  let cur: { t: number; act: Act } = { t: -Infinity, act: {} }, last: { t: number; act: Act } | null = null
  let tool: WeaponToolName | null = null, heldFor = 0, now = 0, drawn = -Infinity
  let pitch = 0, yaw = 0, raised = false, climbing: Person['climbing'] | null = null
  /** When each last happened, on this figure's own clock, seconds; and on the clock drawn by, ms. */
  const at = [-Infinity, -Infinity, -Infinity], did = [-Infinity, -Infinity, -Infinity]
  /** When each flag's state began, on the figure's own clock. */
  const began = { vault: -Infinity, rising: -Infinity, canopy: -Infinity, air: -Infinity }
  const due: number[] = [], played = { shot: 0, swing: 0, reload: 0 }
  let side = 1, fired: WeaponToolName | null = null
  const tracker = createWeaponAnimTracker(), hand = new Float64Array(12)

  const count = (act: Act, k: number) => act.n?.[k] ?? (act.w ? 0 : undefined)
  const take = (row: { t: number; act: Act }) => {
    const was = cur.act.f ?? 0, f = row.act.f ?? 0, up = f & ~was, late = Math.max(0, Math.min(0.3, (drawn - row.t) / 1000))
    if (up & IS.vault) began.vault = now - late
    if (up & IS.rising) began.rising = now - late
    if (up & IS.canopy) began.canopy = now - late
    if (f & (IS.falling | IS.canopy) && !(was & (IS.falling | IS.canopy))) began.air = now - late
    const next = isTool(row.act.w) ? row.act.w : null
    if (next !== tool) { tool = next; heldFor = 0; at[2] = -Infinity }
    cur = row
  }
  const self = {
    get tool() { return tool }, get raised() { return raised }, get pitch() { return raised ? pitch : 0 }, played,
    is: (flag: number) => ((cur.act.f ?? 0) & flag) !== 0,
    hear(told: Act | undefined, t: number) {
      const act = told ?? {}
      if (last && t <= last.t) {
        // The clock was set back, or the same place told again.
        if (t < last.t - 1000) { rows.length = waiting.length = 0; cur = { t, act: cur.act }; drawn = t } else return
      }
      if (last && t > last.t) {
        const gap = Math.min(300, t - last.t)
        for (let k = 0; k < 3; k++) {
          const to = count(act, k), from = count(last.act, k)
          if (to === undefined || from === undefined) continue
          const more = to - from
          if (more <= 0 || more > ANOTHER) continue
          const n = Math.min(MOST, more)
          for (let i = 0; i < n && waiting.length < WAITING; i++) waiting.push({ t: t - gap + (i + 0.5) / n * gap, kind: k })
        }
        waiting.sort((a, b) => a.t - b.t)
      }
      // (Empty hands say no counts, so what is drawn next begins from its own: nothing goes off as it comes to hand.)
      last = { t, act }
      rows.push({ t, act })
      if (rows.length > KEPT) take(rows.shift()!)
    },
    step(t: number, dt: number) {
      now += dt; heldFor += dt
      // (The clock they are drawn by comes round to a new delay a little at a time, and may stand still, but never goes back.)
      drawn = t < drawn - 1000 ? t : Math.max(drawn, t)
      while (rows.length && rows[0].t <= drawn) take(rows.shift()!)
      const to = cur.act.a, ahead = rows[0]?.act.a
      if (to) {
        // Between two tellings the aim goes from one to the next as the feet do, and what is left of a gap is eased.
        const u = ahead ? Math.max(0, Math.min(1, (drawn - cur.t) / Math.max(1, rows[0].t - cur.t))) : 0
        const p = to[0] + (ahead ? (ahead[0] - to[0]) * u : 0), y = to[1] + (ahead ? round(to[1], ahead[1]) * u : 0), k = raised ? 1 - Math.exp(-dt * 25) : 1
        pitch += (p - pitch) * k; yaw += round(yaw, y) * k
      }
      raised = !!to
      // Going up or over something, the same way: between two tellings of one take its time runs from one to the other.
      const m = cur.act.m, on = rows[0]?.act.m
      if (!m || !TOLD_TAKES[m[0]]) climbing = null
      else {
        const same = on && on[0] === m[0] && on[1] >= m[1], since = Math.max(0, drawn - cur.t) / 1000
        climbing = { take: TOLD_TAKES[m[0]], t: m[1] / 100 + (same ? (on[1] - m[1]) / 100 * Math.min(1, since * 1000 / Math.max(1, rows[0].t - cur.t)) : Math.min(0.3, since)), left: null, right: null }
      }
      due.length = 0
      for (let i = 0; i < waiting.length;) {
        const w = waiting[i]
        if (w.t > drawn) break
        if (drawn - w.t > STALE) { waiting.splice(i, 1); continue }
        if (due.includes(w.kind) || drawn - did[w.kind] < APART) { i++; continue }
        waiting.splice(i, 1); did[w.kind] = drawn; due.push(w.kind)
      }
    },
    wear(person: Person, dt: number, busy: boolean, on?: (deed: Deed) => void) {
      const f = cur.act.f ?? 0, up = (flag: number) => (f & flag) !== 0, air = up(IS.canopy) || up(IS.falling), phone = up(IS.phone) && !busy
      person.crouching = up(IS.crouch); person.aloft = up(IS.aloft)
      person.climbing = busy ? undefined : climbing ?? undefined
      person.canopy = up(IS.canopy) ? Math.min(1, (now - began.canopy) / CANOPY_SECONDS) : 0
      const vault = now - began.vault, rise = now - began.rising
      person.vaulting = vault < VAULT_SECONDS ? { t: vault, duration: VAULT_SECONDS } : undefined
      person.gettingUp = rise < RISE_SECONDS && (person.down ?? 0) < 0.85 ? { t: rise, duration: RISE_SECONDS } : undefined
      person.reading = phone && !air ? 0.92 : 0
      if (air && !busy) { person.move = { move: up(IS.canopy) ? HUNG : FALLING, t: now - began.air }; person.was = undefined; person.walking = 0 }

      for (const k of due) {
        at[k] = now
        if (k === 0) fired = tool
        if (k === 1) side = -side
        if (tool) played[KINDS[k]]++
      }
      const free = !busy && !air && !phone && (person.down ?? 0) < 0.2
      const shotAge = tool && fired === tool ? now - at[0] : Infinity
      const reload = now - at[2], reloading = !!tool && !raised && reload < RELOAD
      const tracked = tracker.step({ tool: busy ? null : tool, fireAge: shotAge, ads: raised, dt, hasSkinnedPlayer: true, reload: reloading ? reload / RELOAD : undefined })
      const shown = busy || phone ? null : tracked.holsterCarryTool ?? tracked.swapCarryTool ?? tool
      person.weaponMesh = isTool(shown) ? WEAPON_MESHES[shown] : undefined
      person.weaponAnim = free ? tracked.anim ?? undefined : undefined
      person.handR = person.weaponMesh ? hand : undefined
      const way = raised ? wayOf(pitch, yaw) : wayOf(0, person.yaw), feet = person.at
      if (tool && free) {
        const swing = now - at[1]
        const action: WeaponAction = {
          tool, now, saberIgnited: up(IS.lit), saberSwinging: swing < SWING + RECOVER, saberSwingT: swing < SWING + RECOVER ? swing : -1, saberSwingSide: side, saberSwingTime: SWING, saberRecoverTime: RECOVER,
          laserFiring: false, lastFireTool: fired, lastFireAge: shotAge, crouching: up(IS.crouch), reloading: reload < RELOAD, reloadProgress: Math.min(1, reload / RELOAD),
        }
        const pose = weaponPose(action, feet, person.yaw, way, [feet[0] + way[0] * 240, feet[1] + CHEST + way[1] * 240, feet[2] + way[2] * 240], heldFor, raised)
        if (pose) { person.move = pose.move; person.was = undefined }
      }
      if (on && tool && !busy) for (const k of due) on({ kind: KINDS[k], tool, at: muzzle(person, tool, way), way })
    },
  }
  /** Where the barrel ends: by the hand as it was last drawn, or, where it was not, before the chest. */
  const muzzle = (person: Person, held: WeaponToolName, way: readonly number[]): [number, number, number] => {
    const m = WEAPON_MESHES[held].muzzle, h = hand, feet = person.at
    if (h[0] * h[0] + h[1] * h[1] + h[2] * h[2] > 0.25 && Math.hypot(h[9] - feet[0], h[11] - feet[2]) < 12 && Math.abs(h[10] - feet[1] - 10) < 14)
      return [h[9] + h[0] * m[0] + h[3] * m[1] + h[6] * m[2], h[10] + h[1] * m[0] + h[4] * m[1] + h[7] * m[2], h[11] + h[2] * m[0] + h[5] * m[1] + h[8] * m[2]]
    const reach = Math.max(3.5, -m[1] * 0.7)
    return [feet[0] + way[0] * reach, feet[1] + CHEST + way[1] * reach, feet[2] + way[2] * reach]
  }
  return self
}
