// Which of the site's real pictures (#2475) this city's boards can hang: an ad there is, in the shape of its board. The
// build passes on what the private media has (engine/sf/ad-pictures.mjs); an ad without a picture is set in type.
import { ADS, type Ad } from './ads.ts'
import { PANEL, SHORT } from './board.ts'

/** Width over height of each board's panel, by the ad's `panel`. */
export const SHAPES = { long: PANEL.pole.wide / PANEL.pole.high, short: SHORT / PANEL.pole.high, poster: PANEL.kiosk.wide / PANEL.kiosk.high }

/** The pictures to hang, as the ground colour of each by its ad's id, and what is wrong with every other one. */
export function hangable(list: unknown, ads: readonly Pick<Ad, 'id' | 'panel'>[] = ADS): { real: Record<string, string>; refused: string[] } {
  const byId = new Map(ads.map((a) => [a.id, a])), real: Record<string, string> = {}, refused: string[] = []
  for (const [id, of] of Object.entries((list ?? {}) as Record<string, { ground?: unknown; size?: unknown } | null>)) {
    const ad = byId.get(id), [wide, high] = Array.isArray(of?.size) ? (of.size as number[]) : [0, 0]
    if (!ad) { refused.push(`${id}: no such ad (ads.ts)`); continue }
    if (typeof of?.ground !== 'string' || !/^#[0-9a-f]{6}$/.test(of.ground)) { refused.push(`${id}: no ground colour`); continue }
    const shape = SHAPES[ad.panel ?? 'long']
    if (!(Math.abs(wide / high / shape - 1) <= 0.02)) { refused.push(`${id}: ${wide} x ${high}, and its board is ${shape.toFixed(2)} times as wide as high (${ad.panel ?? 'long'})`); continue }
    real[id] = of.ground
  }
  return { real, refused }
}
