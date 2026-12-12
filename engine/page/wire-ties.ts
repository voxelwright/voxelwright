// The overhead lines tied to the poles that carry them (#1450).
//
// The bake lays a line through the places its poles were surveyed at, in pieces of about 12 m. A pole whose place is on
// the asphalt is moved to the pavement beside it, by the bake itself since release 97b6418b (a quarter of them) or by the
// core (core/src/bay.rs `clean_road_fixtures`): its line stayed behind and ran past it, metres away. Here each line goes
// to where its pole stands, and what hangs between two poles is one span, so it can go down with either (`furniture.slack`).

import { insulator, LINES_AT } from './street-furniture-mesh.ts'
import { POLE as WOODEN, rotate, STEEL_POLE as STEEL } from './street-furniture.ts'

/** A pole as the bake has it: its foot and how high it is, four numbers each. */
export const MAST_WORDS = 4
const SPAN = 8
/** How far under its pole's top the bake ties a line (cells): a wooden one's, and a steel one's. */
const UNDER = 7, UNDER_STEEL = 4
/** How much higher or lower the pavement may be that a pole was moved to than the road where its line is (cells). */
const STEP = 12
/** The furthest a pole is moved (cells): 7.2 m, and 40 cm in from the edge. */
const MOVED = 80
/** The most pieces a line has between two poles. */
const PIECES = 48
/** How far its pieces may be off the one curve that takes their place: across it, and up or down, in cells. */
const ACROSS = 3, UP = 15

/** A wooden pole that the core told of has a crossarm (`top` the pavement round it, `turnY` and `turnW` its turn): its line is three, each tied to an insulator. */
interface Pole { readonly x: number; readonly y: number; readonly z: number; readonly high: number; readonly what?: number; readonly top?: number; readonly turnY?: number; readonly turnW?: number }
/** How thick one of the three is (cells): the bake's one line stands for them all. */
const THIN = 0.06
/** How far off its insulators a line may hang and still be theirs, not a cable tied lower (cells). */
const BY_ARM = 6
interface Joint { x: number; y: number; z: number; ends: number[]; by: Tie | null }
interface Tie { dx: number; dy: number; dz: number; pole?: Pole }

/** How far each of a pole's three lines is tied from where the bake has its one, in the order they lie across `(lx, lz)`, the way it runs. None if it has no arm there. */
function across(j: Joint, lx: number, lz: number): Tie[] | null {
  const p = j.by?.pole
  if (!p || p.what !== WOODEN || p.top === undefined || p.turnY === undefined || p.turnW === undefined) return null
  if (Math.abs(p.top + insulator(p.high, 0)[1] - (j.y + j.by!.dy)) > BY_ARM) return null
  const q = [0, p.turnY, 0, p.turnW], arm = rotate(q, [1, 0, 0]), side = arm[0] * -lz + arm[2] * lx < 0 ? -1 : 1
  return LINES_AT.map((x) => { const o = rotate(q, insulator(p.high, x * side)); return { dx: p.x + o[0] - j.x, dy: p.top! + o[1] - j.y, dz: p.z + o[2] - j.z } })
}

/** Which pole each of the bake's is now: itself where it was not moved, else the nearest that no other claims. */
function pair(masts: readonly number[], poles: readonly Pole[]): Map<number, Pole> {
  const out = new Map<number, Pole>(), free = new Set(poles), there = new Map(poles.map((p) => [`${p.x},${p.z}`, p]))
  const lost: number[] = []
  for (let i = 0; i < masts.length; i += MAST_WORDS) {
    const p = there.get(`${masts[i]},${masts[i + 2]}`)
    if (p && free.delete(p)) out.set(i, p)
    else lost.push(i)
  }
  const near: [number, number, Pole][] = []
  for (const p of free) for (const i of lost) {
    const far = Math.hypot(masts[i] - p.x, masts[i + 2] - p.z)
    if (far <= MOVED && masts[i + 3] === p.high) near.push([far, i, p])
  }
  for (const [, i, p] of near.sort((a, b) => a[0] - b[0])) if (!out.has(i) && free.delete(p)) out.set(i, p)
  return out
}

/**
 * `spans` (`overheadWires`, eight numbers each) with every line tied to the poles that stand. `masts` are the bake's
 * poles (`overheadMasts`), `poles` those the core told of. A line that no pole carries (a trolley's) is left as it is.
 */
export function tieWires(spans: readonly number[], masts: readonly number[], poles: readonly Pole[]): number[] {
  const out = spans.slice(), joints = new Map<string, Joint>(), columns = new Map<string, Joint[]>()
  const of = (o: number) => `${Math.round(out[o])},${Math.round(out[o + 1])},${Math.round(out[o + 2])}`
  for (let o = 0; o + SPAN <= out.length; o += SPAN) for (const end of [o, o + 3]) {
    const key = of(end)
    let j = joints.get(key)
    if (!j) {
      joints.set(key, j = { x: out[end], y: out[end + 1], z: out[end + 2], ends: [], by: null })
      const column = `${Math.round(j.x)},${Math.round(j.z)}`, others = columns.get(column)
      if (others) others.push(j)
      else columns.set(column, [j])
    }
    j.ends.push(end)
  }
  const tied: Joint[] = []
  const bare: [number, Pole][] = []
  for (const [i, p] of pair(masts, poles)) {
    const x = masts[i], y = masts[i + 1], z = masts[i + 2], high = masts[i + 3], was = tied.length
    for (let a = -1; a <= 1; a++) for (let b = -1; b <= 1; b++) for (const j of columns.get(`${x + a},${z + b}`) ?? []) {
      if (j.by || j.y < y + high * 0.5 || j.y > y + high + 12) continue
      j.by = { dx: p.x - j.x, dy: p.y - y, dz: p.z - j.z, pole: p }
      tied.push(j)
    }
    if (tied.length === was) bare.push([i, p])
  }
  // One the bake has moved is not where its line has a joint: that is the nearest one at the height of its arm.
  const left: [number, number, Pole, Joint][] = []
  for (const [i, p] of bare) for (const j of joints.values()) {
    const far = Math.max(Math.abs(masts[i] - j.x), Math.abs(masts[i + 2] - j.z)), off = Math.abs(masts[i + 1] + masts[i + 3] - (p.what === STEEL ? UNDER_STEEL : UNDER) - j.y)
    if (!j.by && far <= MOVED && off <= STEP) left.push([Math.hypot(masts[i] - j.x, masts[i + 2] - j.z) + 2 * off, i, p, j])
  }
  const done = new Set<number>()
  for (const [far, i, p, j] of left.sort((a, b) => a[0] - b[0])) {
    if (done.has(i) || j.by || far > MOVED) continue
    done.add(i)
    j.by = { dx: p.x - j.x, dy: p.y + p.high - (p.what === STEEL ? UNDER_STEEL : UNDER) - j.y, dz: p.z - j.z, pole: p }
    tied.push(j)
  }
  if (!tied.length) return out

  const start = (end: number) => end - (end % SPAN), other = (end: number) => (end % SPAN === 0 ? end + 3 : end - 3)
  const gone = new Set<number>(), walked = new Set<number>(), made: number[] = []
  for (const from of tied) for (const first of from.ends) {
    if (walked.has(start(first))) continue
    // Along the line from this pole to the next, or to where the line ends or forks.
    const path: number[] = [], mids: Joint[] = []
    let end = first, to: Joint = from
    while (path.length < PIECES) {
      path.push(end)
      walked.add(start(end))
      to = joints.get(of(other(end)))!
      if (to.by || to.ends.length !== 2 || to === from) break
      const next = to.ends.find((e) => start(e) !== start(end))
      if (next === undefined || walked.has(start(next))) break
      mids.push(to)
      end = next
    }
    const a = from.by!, b = to.by ?? { dx: 0, dy: 0, dz: 0 }
    const lx = to.x - from.x, ly = to.y - from.y, lz = to.z - from.z, long2 = lx * lx + lz * lz || 1
    const along = mids.map((m) => ((m.x - from.x) * lx + (m.z - from.z) * lz) / long2)
    // Between two crossarms it is three lines, each from its insulator to its own on the next.
    const here = across(from, lx, lz), there = across(to, lx, lz), o = start(first)
    const lines: [Tie, Tie][] = here && there ? here.map((h, k) => [h, there[k]]) : [[here?.[1] ?? a, there?.[1] ?? b]]
    const strung = made.length
    if (to.by && (mids.length || lines.length > 1)) {
      // One span from pole to pole, hung as deep as its pieces were.
      let up = 0, down = 0
      mids.forEach((m, i) => { const t = along[i], w = 4 * t * (1 - t); up += (from.y + ly * t - m.y) * w; down += w * w })
      const sag = mids.length ? Math.max(0.12, up / Math.max(1e-6, down)) : out[o + 6]
      const one = mids.every((m, i) => {
        const t = along[i]
        return t > 0 && t < 1 && Math.hypot(from.x + lx * t - m.x, from.z + lz * t - m.z) <= ACROSS && Math.abs(from.y + ly * t - 4 * t * (1 - t) * sag - m.y) <= UP
      })
      if (one) {
        for (const [h, t] of lines) made.push(from.x + h.dx, from.y + h.dy, from.z + h.dz, to.x + t.dx, to.y + t.dy, to.z + t.dz, sag, lines.length > 1 ? Math.min(THIN, out[o + 7]) : out[o + 7])
        if (lines.length === 1) out.splice(o, SPAN, ...made.splice(strung))
        else gone.add(o)
        for (const e of path.slice(1)) gone.add(start(e))
        continue
      }
    }
    // Each joint goes as far as its two ends say, by how near it is to either.
    const set = (j: Joint, t: number, [h, l]: [Tie, Tie], into: number[], at: number) => {
      into[at] = j.x + h.dx + (l.dx - h.dx) * t
      into[at + 1] = j.y + h.dy + (l.dy - h.dy) * t
      into[at + 2] = j.z + h.dz + (l.dz - h.dz) * t
    }
    for (const [k, line] of lines.entries()) path.forEach((e, i) => {
      const s = start(e), last = k === lines.length - 1
      // (The bake's own piece is the last of the three, once the others are copied from it.)
      const into = last ? out : made, at = last ? s : made.push(...out.slice(s, s + SPAN)) - SPAN
      if (lines.length > 1) into[at + 7] = Math.min(THIN, into[at + 7])
      set(i ? mids[i - 1] : from, i ? Math.max(0, Math.min(1, along[i - 1])) : 0, line, into, at + (e - s))
      set(i < mids.length ? mids[i] : to, i < mids.length ? Math.max(0, Math.min(1, along[i])) : 1, line, into, at + (other(e) - s))
    })
  }
  for (const v of made) out.push(v)
  if (!gone.size) return out
  let w = 0
  for (let o = 0; o + SPAN <= out.length; o += SPAN) {
    if (gone.has(o)) continue
    if (w !== o) for (let k = 0; k < SPAN; k++) out[w + k] = out[o + k]
    w += SPAN
  }
  out.length = w
  return out
}
