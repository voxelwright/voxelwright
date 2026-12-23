// The jetpack as it is worn (#2451): where each of its moving parts is this frame, from the wearer's chest and the flight.
// Pure: people.ts draws what `mounts` gives, and whoever draws flames asks `mouths`, `along` and `tips`.
//
// The model is engine/sf/weapons/jetpack.glb, made by engine/sf/gear/build_jetpack.py in the chest's own frame: metres,
// +X the wearer's right, +Y up, +Z behind them, from their upper spine. Each part that moves is a top node of it, with
// its origin on the axis it moves about: `PIVOTS`, which engine/test/jetpack.mjs holds against the file.
import type { WeaponMount } from './weapon-mesh.ts'
import type { Jetpack, V3 } from './jetpack.ts'

export const PIVOTS = {
  Body: [0, 0, 0],
  FanL: [-0.155, 0.138, 0.252], FanR: [0.155, 0.138, 0.252],
  NozzleL: [-0.155, -0.262, 0.252], NozzleR: [0.155, -0.262, 0.252],
  FinL: [-0.2525, 0, 0.252], FinR: [0.2525, 0, 0.252],
  Charge1: [0, -0.016, 0.3165], Charge2: [0, 0.012, 0.3165], Charge3: [0, 0.04, 0.3165], Charge4: [0, 0.068, 0.3165], Charge5: [0, 0.096, 0.3165],
} as const satisfies Record<string, Readonly<V3>>
export type PackPart = keyof typeof PIVOTS
const PARTS = Object.keys(PIVOTS) as PackPart[]
const URL = '/weapons/jetpack.glb'

/** From a nozzle's gimbal to its mouth, and from a fin's hinge to the lamp at its tip, folded (metres). */
const MOUTH = 0.112, TIP: Readonly<V3> = [-0.164, -0.115, 0.074]
/**
 * A fan turns `IDLES` to `ROARS` radians a second. It has 13 blades, one each 0.48 radians: at 60 frames a second a
 * faster one would seem to stand, or to turn back.
 */
const IDLES = 5, ROARS = 11
/** How far a fin stands out in the wind (radians), and how much the two differ in a full bank. */
const OPEN = 1.75, AILERON = 0.22
/** A fin's spring: it comes out in about a third of a second and goes a little past. */
const SPRING = 190, DAMP = 17
/** The most a nozzle turns on its gimbal (radians). */
const GIMBAL = 0.36

/** A glow over what the model's materials say: the burner idling, at cruise and boosting; the lamps on the fins; the strip lit, and out. */
const HEAT = { idle: 1.6, cruise: 3.2, boost: 7 }, LAMP = 5, LED = 3.2, OUT = 0.05

export interface PackFlight extends Pick<Jetpack, 'on' | 'cruising' | 'boosting' | 'throttle' | 'charge' | 'bank' | 'stalled'> {}

export interface JetpackPack {
  /** The parts to draw, hung from the chest they were last `step`ped with; none while there is no chest. */
  readonly mounts: readonly WeaponMount[]
  /** The two nozzles' mouths and the way their flames go, world cells. Good while `mounts` has any. */
  readonly mouths: readonly [V3, V3]
  readonly along: V3
  /** The lamps at the fins' tips, world cells. */
  readonly tips: readonly [V3, V3]
  /** How far out the fins are, 0 to about 1. */
  readonly spread: number
  /** Moves it on. `chest`: right, up, back and the upper spine (`Person.chest`), or null when the wearer is not drawn. */
  step(dt: number, chest: ArrayLike<number> | null, jet: PackFlight): void
}

/** Turns `v` about X, then about Z (radians). */
const turned = (v: Readonly<V3>, x: number, z: number): V3 => {
  const cx = Math.cos(x), sx = Math.sin(x), cz = Math.cos(z), sz = Math.sin(z)
  const y1 = v[1] * cx - v[2] * sx, z1 = v[1] * sx + v[2] * cx
  return [v[0] * cz - y1 * sz, v[0] * sz + y1 * cz, z1]
}
/** Turns `v` about Y. */
const spun = (v: Readonly<V3>, y: number): V3 => { const c = Math.cos(y), s = Math.sin(y); return [v[0] * c + v[2] * s, v[1], v[2] * c - v[0] * s] }

export function createPack(): JetpackPack {
  const all = PARTS.map((part) => ({ weaponMesh: { id: 'jetpack' as const, glbUrl: URL, part, glow: 1, muzzle: [0, 0, 0] as V3, vertices: new Float32Array(0) }, handR: new Float64Array(12) }))
  const of = Object.fromEntries(PARTS.map((p, i) => [p, all[i]])) as Record<PackPart, (typeof all)[number]>
  const none: WeaponMount[] = [], mouths: [V3, V3] = [[0, 0, 0], [0, 0, 0]], tips: [V3, V3] = [[0, 0, 0], [0, 0, 0]], along: V3 = [0, -1, 0]
  let shown = false, fan = 0, whirl = 0, spread = 0, spreads = 0, tilt = 0, wide = 0.94, heat = 0, time = 0

  /** A place of the model's (metres), in the world. */
  const at = (c: ArrayLike<number>, p: Readonly<V3>, out: V3): V3 => {
    for (let a = 0; a < 3; a++) out[a] = c[9 + a] + 10 * (c[a] * p[0] + c[3 + a] * p[1] + c[6 + a] * p[2])
    return out
  }
  const px: V3 = [1, 0, 0], py: V3 = [0, 1, 0], pz: V3 = [0, 0, 1]
  /**
   * Hangs a part from the chest `c`, turned by `turn` about its pivot and `broad` times as wide across it. A held thing's
   * frame has the model's X, its Z and its Y turned over, in cells (weapon-mesh.ts), and the model's own origin.
   */
  const hang = (part: PackPart, c: ArrayLike<number>, turn: (v: Readonly<V3>) => V3, broad = 1) => {
    const f = of[part].handR, p = PIVOTS[part], x = turn(px), y = turn(py), z = turn(pz)
    const from: V3 = [0, 0, 0]
    for (let i = 0; i < 3; i++) from[i] = p[i] - (x[i] * p[0] * broad + y[i] * p[1] + z[i] * p[2] * broad)
    for (let a = 0; a < 3; a++) {
      const X = c[a], Y = c[3 + a], Z = c[6 + a]
      f[a] = (X * x[0] + Y * x[1] + Z * x[2]) * broad
      f[3 + a] = (X * z[0] + Y * z[1] + Z * z[2]) * broad
      f[6 + a] = -(X * y[0] + Y * y[1] + Z * y[2])
      f[9 + a] = c[9 + a] + 10 * (X * from[0] + Y * from[1] + Z * from[2])
    }
  }
  const still = (v: Readonly<V3>): V3 => [v[0], v[1], v[2]]

  return {
    get mounts() { return shown ? all : none },
    mouths, along, tips,
    get spread() { return spread },
    step(dt, c, jet) {
      time += dt
      const ease = (rate: number) => 1 - Math.exp(-dt * rate)
      const on = jet.on ? 1 : 0, burns = on * (HEAT.idle + (HEAT.cruise - HEAT.idle) * jet.cruising + (HEAT.boost - HEAT.cruise) * jet.boosting)
      // The burner is at once hot and slow to cool; the fans wind up, and run on.
      heat += (burns - heat) * ease(burns > heat ? 14 : 1.6)
      whirl += (on * (IDLES + (ROARS - IDLES) * jet.throttle) - whirl) * ease(on ? 3 : 0.9)
      fan = (fan + whirl * dt) % (Math.PI * 2)
      tilt += (on * (1 - jet.cruising) * (jet.throttle - 0.5) * 0.4 - tilt) * ease(9)
      wide += (0.94 + 0.05 * on * jet.throttle + 0.07 * jet.boosting - wide) * ease(10)
      // (The spring in steps short enough for a slow frame.)
      const want = on * Math.min(1, jet.cruising * 1.6)
      for (let left = Math.min(dt, 0.2); left > 1e-6;) { const h = Math.min(left, 1 / 120); left -= h; spreads += ((want - spread) * SPRING - spreads * DAMP) * h; spread += spreads * h }
      shown = c !== null
      if (!c) return

      const led = on ? 1 + 0.6 * jet.boosting * (0.5 + 0.5 * Math.sin(time * 24)) : 0.6
      hang('Body', c, still)
      of.Body.weaponMesh.glow = jet.stalled > 0 ? (time * 6 % 1 < 0.5 ? LED : OUT) : LED * led
      for (let i = 1; i <= 5; i++) {
        const part = `Charge${i}` as PackPart
        hang(part, c, still)
        of[part].weaponMesh.glow = OUT + (LED * led - OUT) * Math.max(0, Math.min(1, jet.charge * 5 - (i - 1)))
      }
      for (const [k, side, s] of [[0, 'L', -1], [1, 'R', 1]] as const) {
        hang(`Fan${side}`, c, (v) => spun(v, -s * fan))
        // In a bank the two lean the same way, which is what turns the body; slow, they push where it is going.
        const lean = Math.max(-GIMBAL, Math.min(GIMBAL, tilt)), roll = Math.max(-GIMBAL, Math.min(GIMBAL, -jet.bank * 0.3)) * on
        hang(`Nozzle${side}`, c, (v) => turned(v, lean, roll), wide)
        of[`Nozzle${side}`].weaponMesh.glow = heat * (1 + 0.08 * Math.sin(time * 47 + k * 2))
        const p = PIVOTS[`Nozzle${side}`], m = turned([0, -MOUTH, 0], lean, roll)
        at(c, [p[0] + m[0], p[1] + m[1], p[2] + m[2]], mouths[k])
        if (!k) for (let a = 0; a < 3; a++) along[a] = (c[a] * m[0] + c[3 + a] * m[1] + c[6 + a] * m[2]) / MOUTH
        // Out about its hinge, away from the nacelle it lay round, and trembling in the wind.
        const out = s * (spread * OPEN + spread * (AILERON * s * jet.bank + 0.012 * Math.sin(time * 61 + k * 1.7)))
        hang(`Fin${side}`, c, (v) => spun(v, out))
        of[`Fin${side}`].weaponMesh.glow = LAMP * (on || spread > 0.05 ? 1 : 0.3)
        const h = PIVOTS[`Fin${side}`], t = spun([s * TIP[0], TIP[1], TIP[2]], out)
        at(c, [h[0] + t[0], h[1] + t[1], h[2] + t[2]], tips[k])
      }
    },
  }
}
