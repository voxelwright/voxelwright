// Shots that read as shots (#264, the bodies lane). Something thrown fast is a ball 30 cm across that crosses
// a street in a tenth of a second: drawn only as its faces it is a speck in two or three frames. Here a body that
// goes fast is seen in flight: a streak of light along the way it came since it was last told of, a flash where
// it began to go fast and one where it stops or breaks. Nothing here knows what threw it or why: any body that
// goes that fast is drawn so.
import type { Crumbs } from './crumbs.ts'
import type { Puffs } from './puffs.ts'
import type { Told } from './told.ts'

/** Minimum speed to draw a body as a shot (cells/s: 15 m/s), maximum single-step jump (cells: further, it was teleported), and fallback step duration (s) when no tick dt is supplied. */
const FAST_SPEED = 150, FAR = 60, DEFAULT_DT = 1 / 60

export function shots(smoke: Puffs, debris: Crumbs): { heard(told: Told, dt?: number): void; readonly seen: number } {
  /** Where each body was last told to be, and whether it has been fast. */
  const last = new Map<number, { at: [number, number, number]; fast: boolean }>()
  let seen = 0
  /** The bodies that live (the solver says which, each step they move). */
  const alive = new Set<number>()
  const end = (id: number) => {
    const was = last.get(id)
    last.delete(id)
    if (!was?.fast) return
    // Where it stopped or broke: a flash, and a few bright bits.
    smoke.glint(was.at, 3)
    debris.burst(was.at, 1.5, 10, [1, 0.86, 0.55], 0.5, 0.5, 2.2)
  }
  return {
    get seen() { return seen },
    heard(told, dt = DEFAULT_DT) {
      const stepDt = Number.isFinite(dt) ? dt : 0
      // What lives is driven, not thrown: a car at 60 km/h is no shot (it trailed a streak of light down the street).
      for (const l of told.live) alive.add(l.id)
      for (const id of told.broke) alive.delete(id)
      for (const m of told.moves) {
        if (alive.has(m.id)) { last.delete(m.id); continue }
        const was = last.get(m.id)
        if (!was) { last.set(m.id, { at: [m.pos[0], m.pos[1], m.pos[2]], fast: false }); continue }
        const dx = m.pos[0] - was.at[0], dy = m.pos[1] - was.at[1], dz = m.pos[2] - was.at[2], far = Math.hypot(dx, dy, dz)
        if (stepDt > 0 && far / stepDt > FAST_SPEED && far < FAR) {
          // The first time it is fast: a flash where it set out.
          if (!was.fast) { smoke.glint(was.at, 2.5); seen++ }
          was.fast = true
          // The streak: light every cell and a half along the way it came.
          const n = Math.min(24, Math.ceil(far / 1.5))
          for (let k = 1; k <= n; k++) smoke.glint([was.at[0] + (dx * k) / n, was.at[1] + (dy * k) / n, was.at[2] + (dz * k) / n], 0.55)
        }
        was.at[0] = m.pos[0]; was.at[1] = m.pos[1]; was.at[2] = m.pos[2]
      }
      for (const g of told.gone) end(g.id)
      for (const id of told.broke) end(id)
    },
  }
}
