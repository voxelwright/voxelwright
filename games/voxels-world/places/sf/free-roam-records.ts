// One bounded local entry per landmark. The score and its map trace always
// travel together. No delivery times, job progress or rewards in this key.
import { SPOTS, type Spot } from './free-roam-spots.ts'
import { save, type PrefStorage } from '../../../../engine/page/save.ts'
import { validGhost, type Ghost } from '../../../../engine/page/street-records.ts'

const KEY = 'vw.free-roam.v1'
export const ATTEMPT_LIMIT = 25
interface Best { score: number; ghost: Ghost }
type Book = Record<string, { gap: number; best?: Best }>

function valid(spot: Spot, best?: Best): best is Best {
  if (!best || !Number.isFinite(best.score) || best.score <= 0 || best.score > 900 ||
    !validGhost(best.ghost) || best.ghost.seconds > ATTEMPT_LIMIT) return false
  const path = best.ghost.path
  for (let i = 0; i < path.length; i += 3) {
    if (Math.hypot(path[i] / 10 - spot.x, path[i + 1] / 10 - spot.z) > (i ? 460 : 30)) return false
  }
  return true
}

function read(raw: string | null): Book {
  let data
  if (raw && raw.length < 50000) {
    try { data = JSON.parse(raw) } catch { /* Leave damaged local entries blank. */ }
  }
  const book: Book = {}
  for (const spot of SPOTS) {
    const value = data?.[spot.id], gap = value?.gap, best = value?.best
    book[spot.id] = { gap: spot.cut && Number.isInteger(gap) && gap > 0 && gap <= 511 ? gap : 0 }
    if (valid(spot, best)) book[spot.id].best = { score: best.score, ghost: { seconds: best.ghost.seconds, path: best.ghost.path } }
  }
  return book
}

function merge(old: string, next: string) {
  const a = read(old), b = read(next)
  for (const { id } of SPOTS) {
    b[id].gap |= a[id].gap
    if ((a[id].best?.score ?? 0) > (b[id].best?.score ?? 0)) b[id].best = a[id].best
  }
  return JSON.stringify(b)
}

export function spotRecords(prefs: Pick<PrefStorage, 'getItem' | 'setItem' | 'reconcile'> = save.prefs) {
  prefs.reconcile?.(KEY, merge)
  let raw = prefs.getItem(KEY), book = read(raw)
  function get(spot: Spot) {
    const latest = prefs.getItem(KEY)
    if (latest !== raw) book = read(raw = latest)
    return book[spot.id]
  }
  function write() { prefs.setItem(KEY, raw = JSON.stringify(book)) }
  return {
    get,
    open(spot: Spot, bits: number) {
      const row = get(spot)
      if (!spot.cut || !(bits & ~row.gap)) return false
      row.gap |= bits & 511
      write()
      return true
    },
    finish(spot: Spot, score: number, ghost: Ghost) {
      const row = get(spot)
      if (!valid(spot, { score, ghost })) return null
      if (score <= (row.best?.score ?? 0)) return false
      row.best = { score, ghost }
      write()
      return true
    },
  }
}
