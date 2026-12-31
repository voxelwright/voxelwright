// What a shot does to the picture and to the one who fires, apart from where the next one goes (#2590).
//
// The spray (kits/combat/combat-tools.ts) is the aim's: how far the shots climb, and half of it shown as the camera's
// kick. For a first pistol shot that is a third of a degree, six pixels, so firing read as a click. This is the blow:
//   - the camera is knocked up, rolled a little and thrown back (a wider lens), and springs home within an eighth of a
//     second or so, past its place by a hair. The aim is not moved: `baseAimForward` (camera.ts) does not hear of it;
//   - the arms are thrown up from the shoulder and the chest back, over whatever clip plays, whatever the weapon.
// Pure and import-light, so a Node test reads it as it is (engine/test/recoil-feel.mjs).
// Strictly erasable TypeScript (Node strips the types).
import type { WeaponToolName } from './weapon-mesh.ts'
import { stepSpring } from './spring.ts'

export interface RecoilFeel {
  /** The camera at the most: up, and over to a side, degrees; the lens wider, degrees. */
  readonly pitch: number
  readonly roll: number
  readonly lens: number
  /** How fast it springs home, radians a second. */
  readonly quick: number
  /** The arms thrown up and the chest back at the most, radians, and when that is, seconds after the shot. */
  readonly arms: number
  readonly chest: number
  readonly peak: number
}

/** By weapon. A tool that throws nothing solid (a beam, a blade, a hook) has none. */
export const RECOIL_FEEL: Readonly<Partial<Record<WeaponToolName, RecoilFeel>>> = {
  sixSeven: { pitch: 1, roll: 0.45, lens: 1.2, quick: 40, arms: 0.17, chest: 0.035, peak: 0.028 },
  deagle: { pitch: 2.4, roll: 1, lens: 2.6, quick: 24, arms: 0.44, chest: 0.09, peak: 0.05 },
  mac10: { pitch: 0.55, roll: 0.5, lens: 0.6, quick: 40, arms: 0.11, chest: 0.03, peak: 0.02 },
  ak47: { pitch: 0.8, roll: 0.5, lens: 1, quick: 36, arms: 0.075, chest: 0.055, peak: 0.026 },
  rifle: { pitch: 0.7, roll: 0.4, lens: 0.9, quick: 36, arms: 0.07, chest: 0.05, peak: 0.026 },
  awp: { pitch: 3, roll: 1.2, lens: 3, quick: 20, arms: 0.2, chest: 0.13, peak: 0.06 },
  rocket: { pitch: 2.2, roll: 1.4, lens: 3.4, quick: 18, arms: 0.12, chest: 0.15, peak: 0.08 },
}

/** What a tool's shot does, by its name; nothing for one that throws nothing solid. */
export const recoilFeelOf = (tool: string | null | undefined): RecoilFeel | undefined =>
  (tool ? (RECOIL_FEEL as Readonly<Record<string, RecoilFeel | undefined>>)[tool] : undefined)

/** How thrown the body is `age` seconds after a shot, 0..1: at the most at `peak`, and as good as over by six of them. */
export function recoilKick(age: number, peak: number): number {
  if (!(age >= 0) || !(peak > 0) || age > peak * 8) return 0
  const x = age / peak
  return x * Math.exp(1 - x)
}

/** The spring's damping, as a share of critical, and the speed that takes it to a height of 1 at a quickness of 1. */
const DAMP = 0.62, THROW = Math.exp((DAMP / Math.sqrt(1 - DAMP * DAMP)) * Math.acos(DAMP))
const DEG = Math.PI / 180

export interface RecoilPunch {
  /** A shot from `tool`, seen through a lens that magnifies `zoom` times (the blow looks as large through a scope as without). */
  shot(tool: string | null | undefined, zoom?: number): void
  /** Goes on by `dt` seconds. */
  step(dt: number): void
  /** What to add to the view now: up and roll, radians, and the lens wider, degrees. */
  readonly pitch: number
  readonly roll: number
  readonly lens: number
  reset(): void
}
export function createRecoilPunch(): RecoilPunch {
  const pitch: [number, number] = [0, 0], roll: [number, number] = [0, 0], lens: [number, number] = [0, 0], all = [pitch, roll, lens]
  let quick = 30, side = 1
  return {
    shot(tool, zoom = 1) {
      const f = recoilFeelOf(tool)
      if (!f) return
      quick = f.quick
      side = -side
      const k = (quick * THROW) / Math.max(1, zoom)
      pitch[1] += f.pitch * DEG * k; roll[1] += side * f.roll * DEG * k; lens[1] += f.lens * k
    },
    step(dt) {
      for (const s of all) {
        if (s[0] === 0 && s[1] === 0) continue
        stepSpring(s, quick * quick, 2 * DAMP * quick, dt)
        if (Math.abs(s[0]) < 1e-5 && Math.abs(s[1]) < 1e-4) s[0] = s[1] = 0
      }
    },
    get pitch() { return pitch[0] },
    get roll() { return roll[0] },
    get lens() { return lens[0] },
    reset() { for (const s of all) s[0] = s[1] = 0 },
  }
}
