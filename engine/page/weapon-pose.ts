// Third-person character weapon models and upper-body poses (#166, #863): what the player's figure
// holds in its right hand (`handR`, wear.ts) and how its torso and arms aim, recoil, reload, crouch
// or swing for each combat weapon (`saber`, `sixSeven`, `deagle`, `mac10`, `ak47`, `awp`, `rifle`,
// `rocket`, `laser`, `grapple`, `tennis`), while keeping its legs free to walk, run and strafe.
// Pure data and math: zero GPU or DOM dependencies.
import type { Doing } from './people.ts'
import { WEAPON_MESHES, type WeaponMesh, type WeaponToolName } from './weapon-mesh.ts'
type V3 = [number, number, number]
type Vec3 = readonly [number, number, number]

/** Snapshot of live weapon action used to animate the third-person character in lockstep. */
export interface WeaponAction {
  tool: WeaponToolName | null
  /** Elapsed clock in combat-tools (seconds). */
  now: number
  /** Saber blade ignited or extending. */
  saberIgnited: boolean
  /** Saber swing currently running. */
  saberSwinging: boolean
  /** Elapsed time inside the current saber swing (seconds), or -1 when idle. */
  saberSwingT: number
  /** Active swing side (+1 forehand from right, -1 backhand from left). */
  saberSwingSide: number
  /** Duration of the active saber slash and its recovery (seconds). */
  saberSwingTime: number
  saberRecoverTime: number
  /** Thermal laser currently held on. */
  laserFiring: boolean
  /** Something else is seen to come from the hand: a blade on its way in, or the cable of a grapple hung at one end. */
  trails?: boolean
  /** Most recently fired/swung tool and elapsed seconds since it triggered (Infinity if never). */
  lastFireTool: WeaponToolName | null
  lastFireAge: number
  /** Whether the character is currently crouching on foot (#863). */
  crouching?: boolean
  /** Whether the active firearm is currently reloading (#863). */
  reloading?: boolean
  /** Normalized reload progress (0..1) when reloading. */
  reloadProgress?: number
  /** Normalized bolt-action cycle progress (0..1) when cycling a bolt sniper. */
  boltProgress?: number
  /** Active sniper scope zoom stage (`0` hipfire, `1` 2.2x, `2` 4.5x). */
  zoomStage?: 0 | 1 | 2
  /** How many shots, swings and reloads so far, of any weapon: what everyone else in a shared world is told (figure-told.ts). */
  shots?: number
  swings?: number
  reloads?: number
}

/** Physics grip anchor. The arena adds 0.5 cells along the blade to reach the mesh emitter. */
export const SABER_GRIP_LOCAL: Vec3 = [0, WEAPON_MESHES.saber.muzzle[1] + 0.5, 0]

const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x))
const unit = (v: Vec3, fallback: Vec3 = [0, 0, -1]): V3 => {
  const l = Math.hypot(v[0], v[1], v[2])
  return l > 1e-9 ? [v[0] / l, v[1] / l, v[2] / l] : [fallback[0], fallback[1], fallback[2]]
}
const add = (a: Vec3, b: Vec3): V3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]]
const mul = (a: Vec3, k: number): V3 => [a[0] * k, a[1] * k, a[2] * k]
const lerp = (a: Vec3, b: Vec3, t: number): V3 => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t]
const cross = (a: Vec3, b: Vec3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]

function aimBasis(dir: Vec3): { fwd: V3; right: V3; up: V3 } {
  const fwd = unit(dir)
  let right = cross(fwd, [0, 1, 0])
  if (Math.hypot(right[0], right[1], right[2]) < 1e-4) right = [1, 0, 0]
  right = unit(right)
  return { fwd, right, up: cross(right, fwd) }
}

/** Whether what is in the hand gives off light, or something hangs from it: a beam, a lit blade, a cable, a shot just now. Seen with nothing in the hand, each of them floats (near-eye.ts). */
export const weaponWorks = (a: WeaponAction): boolean => a.laserFiring || a.saberIgnited || Boolean(a.trails) || a.lastFireTool === a.tool && a.lastFireAge < 0.2

/**
 * Computes the character's upper-body weapon pose (`Doing`) for a third-person figure.
 * `heldFor` is seconds since the current weapon was equipped so `moves.ts` eases in once on equip
 * and then tracks live aim, swings and recoil with zero blend lag.
 */
export function weaponPose(
  action: WeaponAction,
  feet: Vec3,
  yaw: number,
  aimDir: Vec3,
  aimTarget: Vec3,
  heldFor: number,
  raised = true,
): { model: WeaponMesh; move: Doing; strafe: boolean } | null {
  const tool = action.tool
  if (!tool) return null
  const model = WEAPON_MESHES[tool]
  const t = Math.max(0.001, heldFor)
  if (!raised && tool !== 'saber' && tool !== 'tennis' && tool !== 'grapple') {
    // Carry follows the walking body. No world-space aim target drives the arms or the hand frame.
    const longarm = tool === 'ak47' || tool === 'rifle' || tool === 'awp' || tool === 'rocket' || tool === 'laser'
    const arms = longarm
      ? { liftR: 0.45, bendR: 0.93, outR: 0.13, liftL: 0.58, bendL: 0.85, outL: -0.22, twist: -0.24 }
      : { liftR: 0.08, bendR: 0.18, outR: 0.12 }
    return { model, strafe: false, move: { t, move: { hold: true, keys: [{ t: 0, ...arms, crouch: action.crouching ? 0.38 : 0 }] } } }
  }
  const { fwd, right, up } = aimBasis(aimDir)
  // Approximate right-shoulder world origin (cells) for constructing local swing arcs in front of the torso.
  const shoulder: V3 = [
    feet[0] + Math.cos(yaw) * 2.4,
    feet[1] + 13.6,
    feet[2] + Math.sin(yaw) * 2.4,
  ]

  switch (tool) {
    case 'saber': {
      const s = action.saberSwingSide >= 0 ? 1 : -1
      if (!action.saberIgnited && !action.saberSwinging) {
        // Retracted hilt carried at the ready, elbow gently bent, legs free.
        return {
          model,
          strafe: true,
          move: {
            t,
            move: {
              hold: true,
              keys: [{ t: 0, liftR: 0.34, bendR: 0.72, outR: 0.05, twist: 0.08 }],
            },
          },
        }
      }
      const readyDir = (side: number) => unit(add(add(mul(fwd, 0.72), mul(up, 0.44)), mul(right, 0.34 * side)))
      if (action.saberSwinging && action.saberSwingT >= 0) {
        const st = action.saberSwingT
        const swingTime = Math.max(0.05, action.saberSwingTime)
        const recoverTime = Math.max(0.05, action.saberRecoverTime)
        // High-side windup -> straight through aim -> low opposite follow-through -> next side ready guard.
        const from = unit(add(add(mul(fwd, 0.52), mul(up, 0.62)), mul(right, 0.74 * s)))
        const mid = unit(add(mul(fwd, 0.96), mul(up, -0.06)))
        const to = unit(add(add(mul(fwd, 0.56), mul(up, -0.5)), mul(right, -0.74 * s)))
        const nextReady = readyDir(-s)
        let sweepDir: V3
        let lean: number
        let twist: number
        let crouch: number
        if (st < swingTime) {
          let p = clamp(st / swingTime, 0, 1)
          p = p * p * (3 - 2 * p)
          sweepDir = unit(lerp(lerp(from, mid, p), lerp(mid, to, p), p))
          lean = 0.06 + 0.16 * Math.sin(p * Math.PI)
          twist = (0.28 - 0.62 * p) * s
          crouch = 0.08 + 0.08 * Math.sin(p * Math.PI)
        } else {
          let p = clamp((st - swingTime) / recoverTime, 0, 1)
          p = p * p * (3 - 2 * p)
          const recoverMid = unit(add(to, nextReady))
          sweepDir = unit(lerp(lerp(to, recoverMid, p), lerp(recoverMid, nextReady, p), p))
          lean = 0.06 * (1 - p)
          twist = (-0.34 + 0.5 * p) * s
          crouch = 0.08
        }
        return {
          model,
          strafe: true,
          move: {
            t: Math.max(t, 0.25),
            aim: add(shoulder, mul(sweepDir, 24)),
            move: {
              hold: true,
              keys: [{ t: 0, aimR: 1, twist, lean, crouch, liftL: 0.8, bendL: 1.15, outL: -0.1 }],
            },
          },
        }
      }
      // Ignited guard stance: blade angled up and forward in front of the character, ready to slash.
      const guard = readyDir(s)
      return {
        model,
        strafe: true,
        move: {
          t,
          aim: add(shoulder, mul(guard, 24)),
          move: {
            hold: true,
            keys: [{ t: 0, aimR: 0.86, bendR: 0.9, twist: 0.16 * s, crouch: 0.08, liftL: 0.85, bendL: 1.25, outL: -0.14 }],
          },
        },
      }
    }

    case 'sixSeven':
    case 'deagle': {
      const heavy = tool === 'deagle'
      const kickDur = heavy ? 0.34 : 0.16
      const kick = action.lastFireTool === tool && action.lastFireAge < kickDur
        ? Math.sin(clamp(action.lastFireAge / kickDur, 0, 1) * Math.PI) * (1 - action.lastFireAge / kickDur)
        : 0
      const reloadDip = action.reloading ? Math.sin(clamp(action.reloadProgress ?? 0.5, 0, 1) * Math.PI) : 0
      const crouch = action.crouching ? 0.36 : 0.04
      return {
        model,
        strafe: true,
        move: {
          t,
          aim: [aimTarget[0], aimTarget[1], aimTarget[2]],
          move: {
            hold: true,
            keys: [{
              t: 0,
              aimR: 1 - (heavy ? 0.24 : 0.1) * kick - 0.38 * reloadDip,
              liftL: 0.72 - (heavy ? 0.14 : 0.06) * kick - 0.2 * reloadDip,
              bendL: 0.58 + 0.45 * reloadDip,
              outL: -0.28,
              twist: -0.14 + (heavy ? 0.16 : 0.07) * kick,
              lean: 0.06 - (heavy ? 0.18 : 0.07) * kick + 0.08 * reloadDip,
              crouch,
            }],
          },
        },
      }
    }

    case 'mac10': {
      const kick = action.lastFireTool === 'mac10' && action.lastFireAge < 0.12
        ? Math.sin(clamp(action.lastFireAge / 0.12, 0, 1) * Math.PI) * (1 - action.lastFireAge / 0.12)
        : 0
      const reloadDip = action.reloading ? Math.sin(clamp(action.reloadProgress ?? 0.5, 0, 1) * Math.PI) : 0
      const crouch = action.crouching ? 0.36 : 0.06
      return {
        model,
        strafe: true,
        move: {
          t,
          aim: [aimTarget[0], aimTarget[1], aimTarget[2]],
          move: {
            hold: true,
            keys: [{
              t: 0,
              aimR: 1 - 0.11 * kick - 0.34 * reloadDip,
              liftL: 0.64 - 0.06 * kick - 0.22 * reloadDip,
              bendL: 0.88 + 0.38 * reloadDip,
              outL: -0.24,
              twist: -0.24 + 0.09 * kick,
              lean: 0.1 - 0.08 * kick + 0.06 * reloadDip,
              crouch,
            }],
          },
        },
      }
    }

    case 'ak47':
    case 'rifle': {
      const fired = action.lastFireTool === 'ak47' || action.lastFireTool === 'rifle'
      const kick = fired && action.lastFireAge < 0.22
        ? Math.sin(clamp(action.lastFireAge / 0.22, 0, 1) * Math.PI) * (1 - action.lastFireAge / 0.22)
        : 0
      const reloadDip = action.reloading ? Math.sin(clamp(action.reloadProgress ?? 0.5, 0, 1) * Math.PI) : 0
      const crouch = action.crouching ? 0.38 : 0.04
      return {
        model,
        strafe: true,
        move: {
          t,
          aim: [aimTarget[0], aimTarget[1], aimTarget[2]],
          move: {
            hold: true,
            keys: [{
              t: 0,
              aimR: 1 - 0.14 * kick - 0.36 * reloadDip,
              liftL: 0.58 - 0.08 * kick - 0.24 * reloadDip,
              bendL: 0.92 + 0.36 * reloadDip,
              outL: -0.2,
              twist: -0.32 + 0.14 * kick,
              lean: 0.08 - 0.15 * kick + 0.07 * reloadDip,
              crouch,
            }],
          },
        },
      }
    }

    case 'awp': {
      const kick = action.lastFireTool === 'awp' && action.lastFireAge < 0.38
        ? Math.sin(clamp(action.lastFireAge / 0.38, 0, 1) * Math.PI) * (1 - action.lastFireAge / 0.38)
        : 0
      const boltCycle = (action.boltProgress ?? 0) > 0 ? Math.sin(clamp(action.boltProgress ?? 0, 0, 1) * Math.PI) : 0
      const reloadDip = action.reloading ? Math.sin(clamp(action.reloadProgress ?? 0.5, 0, 1) * Math.PI) : 0
      const crouch = action.crouching ? 0.4 : (action.zoomStage ?? 0) > 0 ? 0.1 : 0.04
      return {
        model,
        strafe: true,
        move: {
          t,
          aim: [aimTarget[0], aimTarget[1], aimTarget[2]],
          move: {
            hold: true,
            keys: [{
              t: 0,
              aimR: 1 - 0.22 * kick - 0.16 * boltCycle - 0.38 * reloadDip,
              liftL: 0.62 - 0.1 * kick - 0.18 * reloadDip,
              bendL: 0.98 + 0.3 * reloadDip,
              outL: -0.18,
              twist: -0.38 + 0.18 * kick + 0.14 * boltCycle,
              lean: 0.1 - 0.2 * kick + 0.06 * reloadDip,
              crouch,
            }],
          },
        },
      }
    }

    case 'rocket': {
      const kick = action.lastFireTool === 'rocket' && action.lastFireAge < 0.34
        ? Math.sin(clamp(action.lastFireAge / 0.34, 0, 1) * Math.PI) * (1 - action.lastFireAge / 0.34)
        : 0
      return {
        model,
        strafe: true,
        move: {
          t,
          aim: [aimTarget[0], aimTarget[1], aimTarget[2]],
          move: {
            hold: true,
            keys: [{ t: 0, aimR: 1 - 0.16 * kick, liftL: 0.62 - 0.1 * kick, bendL: 0.96, outL: -0.22, twist: -0.28 + 0.14 * kick, lean: -0.04 - 0.22 * kick, crouch: 0.06 + 0.08 * kick }],
          },
        },
      }
    }

    case 'laser': {
      const fire = action.laserFiring ? 1 : 0
      const jitter = fire ? Math.sin(action.now * 55) * 0.015 : 0
      return {
        model,
        strafe: true,
        move: {
          t,
          aim: [aimTarget[0], aimTarget[1], aimTarget[2]],
          move: {
            hold: true,
            keys: [{ t: 0, aimR: 1, liftL: 0.6, bendL: 0.94, outL: -0.2, twist: -0.32 + jitter, lean: 0.08 + 0.07 * fire, crouch: 0.08 * fire }],
          },
        },
      }
    }

    case 'grapple': {
      const kick = action.lastFireTool === 'grapple' && action.lastFireAge < 0.2
        ? Math.sin(clamp(action.lastFireAge / 0.2, 0, 1) * Math.PI) * (1 - action.lastFireAge / 0.2)
        : 0
      return {
        model,
        strafe: true,
        move: {
          t,
          aim: [aimTarget[0], aimTarget[1], aimTarget[2]],
          move: {
            hold: true,
            keys: [{ t: 0, aimR: 1 - 0.14 * kick, twist: -0.2 + 0.12 * kick, lean: 0.04 - 0.1 * kick, liftL: 0.22, bendL: 0.45 }],
          },
        },
      }
    }

    case 'tennis': {
      const swingAge = action.lastFireTool === 'tennis' ? action.lastFireAge : Infinity
      if (swingAge < 0.42) {
        // Forehand swing across the front, then smooth follow-through back to ready.
        const from = unit(add(add(mul(fwd, 0.35), mul(up, 0.1)), mul(right, 0.9)))
        const mid = unit(add(mul(fwd, 0.95), mul(up, 0.15)))
        const to = unit(add(add(mul(fwd, 0.45), mul(up, 0.48)), mul(right, -0.78)))
        let p = clamp(swingAge / 0.24, 0, 1)
        p = p * p * (3 - 2 * p)
        const dir = swingAge < 0.24
          ? unit(lerp(lerp(from, mid, p), lerp(mid, to, p), p))
          : lerp(to, unit(add(mul(fwd, 0.78), mul(up, 0.28))), clamp((swingAge - 0.24) / 0.18, 0, 1))
        const twist = swingAge < 0.24 ? 0.42 - 0.85 * p : -0.43 * (1 - clamp((swingAge - 0.24) / 0.18, 0, 1))
        return {
          model,
          strafe: true,
          move: {
            t: Math.max(t, 0.25),
            aim: add(shoulder, mul(unit(dir), 22)),
            move: {
              hold: true,
              keys: [{ t: 0, aimR: 1, twist, lean: 0.14, crouch: 0.1, liftL: 0.72, bendL: 1.15 }],
            },
          },
        }
      }
      // Athletic ready stance holding the racket up in front.
      return {
        model,
        strafe: true,
        move: {
          t,
          move: {
            hold: true,
            keys: [{ t: 0, liftR: 0.76, bendR: 1.05, outR: 0.1, liftL: 0.72, bendL: 1.1, crouch: 0.08 }],
          },
        },
      }
    }
  }
}
