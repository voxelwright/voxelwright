import { LOCAL } from '../local.ts'
import { PACKS_ENABLED, readPackedJson, squarePackName } from '../pack.ts'
import type { Requests } from './requests.ts'

/** What the page says of a square: its streets by name and its addresses, in cells. */
export interface Names { square: string; at: [number, number, number]; names: string[]; ways: { name: number; line: [number, number][] }[]; addresses: [number, number, number, string][]; credit: string }
export const nearBox = (box: readonly [number, number, number, number] | null, x: number, z: number, margin: number): boolean =>
  !box || (x >= box[0] - margin && x <= box[2] + margin && z >= box[1] - margin && z <= box[3] + margin)

export function createNamesCache<Limit extends number>({ readTimed }: Requests, NAMES_KEPT: Limit) {
  const namedCache = new Map<string, Promise<Names | null>>()
  const loadNames = (url: string, square?: string, manifestUrl?: string | null): Promise<Names | null> => {
    let p = namedCache.get(url)
    if (!p) {
      const packKm = PACKS_ENABLED && manifestUrl ? LOCAL?.packs?.names : undefined
      const packName = packKm && square ? squarePackName('names', square, packKm) : null
      const packUrl = packName && manifestUrl ? new URL(`${LOCAL!.packs!.dir ?? 'packs/'}${packName}`, manifestUrl).href : null
      const req = (packUrl ? readPackedJson<Names>(packUrl, `names/${square}.json`) : Promise.resolve(null))
        // A body that fails to read (cut off, not JSON, too slow) is null too, so the square is asked for again (#330).
        .then((packed) => packed ?? readTimed(url, (r) => (r.ok ? (r.json() as Promise<Names>) : null)).catch(() => null))
        .then((res) => { if (!res && namedCache.get(url) === req) namedCache.delete(url); return res })
      p = req
      namedCache.set(url, p)
    }
    return p
  }
  const forgetNames = (url: string) => namedCache.delete(url)

  /**
   * Lets the squares furthest from (x, z) go once more than `NAMES_KEPT` are held, never one the eye is near (the
   * margin `whereabouts` fetches by): `gone` is told each one's square and address, to forget it was asked.
   */
  function forgetFar<T extends { box: readonly [number, number, number, number] | null }>(held: Map<string, T>, x: number, z: number, gone: (square: string, url: string) => void, entries: readonly { square: string; url: string }[], most = NAMES_KEPT): void {
    if (held.size <= most) return
    const far = (b: T['box']) => (b ? Math.hypot(Math.max(b[0] - x, 0, x - b[2]), Math.max(b[1] - z, 0, z - b[3])) : 0)
    const order = [...held].filter(([, v]) => !nearBox(v.box, x, z, 600)).sort((a, b) => far(b[1].box) - far(a[1].box))
    for (const [square] of order) {
      if (held.size <= most) break
      held.delete(square)
      gone(square, entries.find((e) => e.square === square)?.url ?? '')
    }
  }

  return { loadNames, forgetNames, forgetFar }
}
