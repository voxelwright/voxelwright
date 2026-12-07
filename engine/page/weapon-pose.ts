// Third-person character weapon models and upper-body poses (#166, #863): what the player's figure
// holds in its right hand (`handR`, wear.ts) and how its torso and arms aim, recoil, reload, crouch
// or swing for each combat weapon (`saber`, `sixSeven`, `deagle`, `mac10`, `ak47`, `awp`, `rifle`,
// `rocket`, `laser`, `grapple`, `tennis`), while keeping its legs free to walk, run and strafe.
// Pure data and math: zero GPU or DOM dependencies.
import type { Doing } from './people.ts'
import type { Extra } from './wear.ts'

export type FirearmToolName = 'sixSeven' | 'deagle' | 'mac10' | 'ak47' | 'awp'
export type WeaponToolName = 'saber' | 'rifle' | FirearmToolName | 'rocket' | 'laser' | 'grapple' | 'tennis'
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
}

const box = (
  at: [number, number, number],
  size: [number, number, number],
  colour: string,
  shiny = false,
): Extra => ({ on: 'handR', at, size, colour, shiny })

// Iconic wood-and-steel Kalashnikov silhouette: stamped steel receiver, long gas tube & barrel,
// slanted muzzle brake, warm lacquered wood stock & handguard, and curved 30-round banana magazine.
const AK47_CARRY: readonly Extra[] = [
  box([0, -2.4, -0.34], [0.56, 5.2, 0.78], '#23262b', true),   // stamped receiver
  box([0, -5.6, -0.34], [0.5, 2.2, 0.56], '#7a4a26', false),   // wood handguard
  box([0, -7.2, -0.45], [0.26, 2.5, 0.26], '#15181c', true),   // barrel + slanted brake
  box([0, -5.8, -0.68], [0.24, 1.9, 0.22], '#2d3138', true),   // upper gas tube
  box([0, -7.9, -0.78], [0.16, 0.28, 0.48], '#181a1e', true),  // front sight tower
  box([0, 2.1, -0.05], [0.56, 3.1, 1.1], '#734422', false),    // wood buttstock
  box([0, -2.6, 0.52], [0.4, 0.9, 1.1], '#24272c', true),      // upper curved mag
  box([0, -3.15, 1.38], [0.38, 0.82, 1.05], '#1e2024', true),  // lower forward-swept banana mag
  box([0, 0.15, 0.42], [0.38, 0.65, 0.88], '#4e2e18', false),  // pistol grip
]

/**
 * Voxel weapon models attached to `handR` (local `-Y` points forward along the forearm and out past
 * the fist; `-Z` is up out of the thumb when the arm aims forward).
 */
export const WEAPON_CARRY: Readonly<Record<WeaponToolName, readonly Extra[]>> = {
  // Metallic lightsaber hilt: pommel at +1.25, grip inside fist at 0, silver emitter shroud at -1.45.
  saber: [
    box([0, -0.1, 0], [0.42, 2.7, 0.42], '#3a3d42', true),
    box([0, 0.35, 0], [0.48, 1.3, 0.48], '#16181c', false),
    box([0, -1.35, 0], [0.56, 0.35, 0.56], '#c8ced6', true),
    box([0, 1.22, 0], [0.5, 0.25, 0.5], '#9aa0a8', true),
  ],
  // Six-Seven Pistol (5.7mm tactical sidearm): slim dark polymer frame, long matte-slate slide, extended 20-rd mag.
  sixSeven: [
    box([0, -1.5, -0.48], [0.38, 3.3, 0.48], '#2d333b', true),  // slim matte-slate slide
    box([0, -1.3, -0.16], [0.34, 2.9, 0.32], '#181b20', false), // polymer lower frame
    box([0, -3.3, -0.45], [0.2, 0.45, 0.2], '#a8b2bc', true),   // recessed 5.7mm barrel crown
    box([0, 0.05, 0.42], [0.34, 0.72, 1.25], '#1a1d22', false), // grip + 20-rd basepad
    box([0, -2.95, -0.78], [0.14, 0.22, 0.16], '#d8e4ec', true),// crisp tritium front sight
  ],
  // Deagle .50 (heavy hand cannon): wide brushed-chrome polygonal slide, heavy ventilated barrel, rubber grip.
  deagle: [
    box([0, -2.0, -0.54], [0.52, 4.4, 0.68], '#c4ccd4', true),  // heavy brushed-chrome slide/barrel
    box([0, -0.9, -0.15], [0.46, 2.4, 0.38], '#8d96a0', true),  // alloy frame rail
    box([0, -4.35, -0.52], [0.36, 0.5, 0.42], '#2c3036', true), // wide .50 muzzle crown
    box([0, 0.2, 0.5], [0.42, 0.85, 1.38], '#17191c', false),   // wide rubberized grip
    box([0, -3.9, -0.94], [0.16, 0.3, 0.2], '#202428', true),   // heavy front sight ramp
  ],
  // Mac-10 (compact high-ROF SMG): boxy stamped-steel receiver, stubby shrouded barrel, tall vertical stick mag, wire stock.
  mac10: [
    box([0, -1.65, -0.36], [0.64, 3.6, 0.82], '#26292e', true), // boxy stamped receiver
    box([0, -4.05, -0.38], [0.36, 1.5, 0.36], '#181a1e', true), // threaded barrel & shroud
    box([0, -0.1, 0.82], [0.38, 0.76, 1.95], '#1c1f24', true),  // long vertical 30-rd stick mag
    box([0, 1.0, -0.25], [0.42, 1.8, 0.16], '#4a5058', true),   // folded wire stock rails
    box([0, -3.2, -0.86], [0.18, 0.24, 0.24], '#383d44', true), // hooded front sight
  ],
  // AK47 and legacy 'rifle' alias share the exact wood-and-steel Kalashnikov silhouette.
  ak47: AK47_CARRY,
  rifle: AK47_CARRY,
  // AWP (.338 bolt sniper): long olive-drab thumbhole chassis, fluted dark barrel with brake, elevated telescopic scope, bipod.
  awp: [
    box([0, -1.9, -0.32], [0.58, 6.2, 0.86], '#3c5236', false),  // iconic olive-drab chassis
    box([0, 2.6, -0.14], [0.54, 3.2, 1.14], '#364a30', false),   // thumbhole rear buttstock
    box([0, -7.6, -0.48], [0.28, 5.4, 0.28], '#171a1e', true),   // long fluted heavy barrel
    box([0, -10.55, -0.48], [0.42, 0.65, 0.38], '#24282e', true),// heavy slotted muzzle brake
    box([0, -2.5, -1.12], [0.42, 3.6, 0.42], '#14171b', true),   // high-magnification telescopic scope
    box([0, -1.6, -0.82], [0.32, 0.35, 0.32], '#2e333b', true),  // rear scope ring
    box([0, -3.4, -0.82], [0.32, 0.35, 0.32], '#2e333b', true),  // front scope ring
    box([0, -2.1, 0.46], [0.4, 1.15, 0.68], '#1b1e22', true),    // 5-rd box magazine
    box([0, -5.8, 0.08], [0.68, 1.5, 0.2], '#24282e', true),     // folded front bipod
  ],
  // Shoulder-mounted rocket launcher tube with flared front ring, rear exhaust cone, grip and sight.
  rocket: [
    box([0.15, -1.4, -0.95], [1.05, 11.2, 1.05], '#3f4d36', false),
    box([0.15, -7.2, -0.95], [1.22, 0.7, 1.22], '#252923', true),
    box([0.15, 4.3, -0.95], [1.2, 0.8, 1.2], '#252923', true),
    box([0, -0.2, -0.15], [0.42, 0.7, 1.1], '#1a1c1e', false),
    box([-0.65, -2.4, -1.0], [0.35, 1.5, 0.45], '#202326', true),
  ],
  // Thermal laser cannon: gunmetal housing, heated orange-red emitter nose, rear cell pack, cooling fin.
  laser: [
    box([0, -2.4, -0.4], [0.75, 6.2, 0.9], '#2a303a', true),
    box([0, -6.0, -0.42], [0.58, 1.4, 0.58], '#d8481c', true),
    box([0, 1.6, -0.2], [0.68, 2.2, 1.0], '#1c2026', true),
    box([0, -3.6, -0.92], [0.5, 2.8, 0.22], '#e87028', true),
  ],
  // Compact grapple launcher with gold winch drum and steel hook prongs.
  grapple: [
    box([0, -1.6, -0.35], [0.55, 3.2, 0.72], '#343940', true),
    box([0.22, -1.3, -0.82], [0.55, 1.1, 0.55], '#c9962c', true),
    box([0, -3.5, -0.35], [0.72, 0.9, 0.72], '#c8ced4', true),
    box([0, -0.1, 0.15], [0.42, 0.85, 0.65], '#1a1c20', false),
  ],
  // Tennis racket: wrapped handle, throat, framed oval head and stringbed.
  tennis: [
    box([0, -1.0, 0], [0.34, 2.4, 0.34], '#1e2024', false),
    box([0, -2.8, 0], [1.0, 1.3, 0.24], '#1d4f6e', true),
    box([0, -4.9, 0], [2.2, 2.8, 0.08], '#e4e2d8', false),
    box([0, -6.35, 0], [2.3, 0.24, 0.24], '#1d4f6e', true),
    box([0, -3.45, 0], [2.1, 0.24, 0.24], '#1d4f6e', true),
    box([-1.12, -4.9, 0], [0.24, 2.9, 0.24], '#2a7d8c', true),
    box([1.12, -4.9, 0], [0.24, 2.9, 0.24], '#2a7d8c', true),
  ],
}

/**
 * Weapon muzzle / emitter tip in `handR`-local coordinates (cells).
 * For `saber`, `melee.rs` adds `+0.5` along `+bladeDir` (`-Y` in `handR`) for the emitter, so
 * placing the physics grip at `(0, -0.95, 0)` puts the plasma emitter right at `(0, -1.45, 0)`.
 */
export const WEAPON_MUZZLE: Readonly<Record<WeaponToolName, readonly [number, number, number]>> = {
  saber: [0, -1.45, 0],
  sixSeven: [0, -3.5, -0.45],
  deagle: [0, -4.6, -0.52],
  mac10: [0, -4.8, -0.38],
  ak47: [0, -8.4, -0.45],
  rifle: [0, -8.4, -0.45],
  awp: [0, -10.8, -0.48],
  rocket: [0.15, -7.6, -0.95],
  laser: [0, -6.7, -0.42],
  grapple: [0, -3.95, -0.35],
  tennis: [0, -4.9, 0],
}

/** Physics hand-grip anchor in `handR`-local coordinates for the lightsaber (`emitter_local = +0.5`). */
export const SABER_GRIP_LOCAL: readonly [number, number, number] = [0, -0.95, 0]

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
): { carry: Extra[]; move: Doing; strafe: boolean } | null {
  const tool = action.tool
  if (!tool) return null
  const carry = WEAPON_CARRY[tool] as Extra[]
  const t = Math.max(0.001, heldFor)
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
          carry,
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
          carry,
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
        carry,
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
        carry,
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
        carry,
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
        carry,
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
        carry,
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
        carry,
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
        carry,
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
        carry,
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
          carry,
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
        carry,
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
