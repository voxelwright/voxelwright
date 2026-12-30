import type { Page } from 'playwright'
import type { Living } from '../../page/living.ts'
import type { PageEngine } from '../../../scripts/typescript/page-globals.ts'

// San Francisco driving checks. Positions in metres.
export const BAY_ROUTE: [number, number][] = [[51284.5, 69845], [51284.5, 69792], [51285.5, 69783], [51288.5, 69777], [51292, 69774.8], [51299, 69774.4]]

type DriveEngine = PageEngine & { readonly alive: Living }

/** Drives the player's car along `route` (metres) as a player would, slowly at the end; stops when `until` says so. */
export async function drive(page: Page, route: [number, number][], until: (e: DriveEngine) => unknown, ms = 45_000) {
  return page.evaluate(async ({ route, until, ms }) => {
    const e = globalThis.engine as DriveEngine, car = e.alive.riding, stop = new Function('e', `return (${until})(e)`) as (e: DriveEngine) => unknown
    let i = 0
    const t0 = performance.now()
    return new Promise<{ at: number[] | null; ms: number; reached: number }>((done) => {
      const id = setInterval(() => {
        const w = car && e.alive.where(car)
        if (!w || stop(e) || performance.now() - t0 > ms) { clearInterval(id); done({ at: w ? w.at.map((v) => v / 10) : null, ms: performance.now() - t0, reached: i }); return }
        const x = w.at[0] / 10, z = w.at[2] / 10
        while (i < route.length - 1 && Math.hypot(route[i][0] - x, route[i][1] - z) < 3) i++
        const [tx, tz] = route[i]
        let d = Math.atan2(tx - x, -(tz - z)) - Math.atan2(w.front[0], -w.front[2])
        while (d > Math.PI) d -= 2 * Math.PI
        while (d < -Math.PI) d += 2 * Math.PI
        const kmh = e.alive.telemetry?.kmh ?? 0, want = i >= route.length - 2 ? 7 : i >= 3 ? 10 : 22
        e.alive.drive(car, kmh < want ? 0.55 : kmh > want + 3 ? -0.6 : 0, Math.max(-1, Math.min(1, d * 2.2)), 0)
      }, 40)
    })
  }, { route, until: until.toString(), ms })
}
