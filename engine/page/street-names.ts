// What the street-name signs over San Francisco's stop signs say (#1450): which two streets cross there, which hundred
// of each starts at that corner and which way it lies. Worked out from the squares' own ways and addresses (bay.ts
// `names`), so a player can find their way by the corners as anyone there does. The plates are drawn by
// street-furniture-view.ts.
import type { Names } from './bay.ts'

/** One street's plate on a corner's post. */
export interface Blade {
  readonly name: string
  /** The hundred that starts here (600), 0 where no house near says it, and the way it lies: along its street, level and of length 1. */
  readonly block: number
  readonly toward: readonly [number, number]
}

/** How far from a street's middle its corner's post may stand (cells): Market Street's is the widest. */
const REACH = 260
/** Least sine of the angle two streets cross at: less is one street going on by another name. */
const CROSSES = 0.38
/** How far along a street its nearest house is looked for. */
const BLOCK = 1600
const NOT_SIGNED = /\b(Ramp|Easement|Lot|Path|Walk)$/i

/** A street as its sign has it: no "ST" after a name, but after a number, where an avenue of that number is elsewhere. */
export const signName = (raw: string): string => {
  const s = raw.normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/\b0+(\d+)(St|Nd|Rd|Th)\b/gi, '$1$2').replace(/ (North|South|East|West)bound$/i, '').trim().toUpperCase()
  return /^\d/.test(s) ? s : s.replace(/ (ST|STREET)$/, '')
}

const addressed = new WeakMap<Names, Map<string, Names['addresses']>>()
const housesOf = (square: Names): Map<string, Names['addresses']> => {
  let by = addressed.get(square)
  if (!by) {
    addressed.set(square, (by = new Map()))
    for (const a of square.addresses) { const list = by.get(a[3]); if (list) list.push(a); else by.set(a[3], [a]) }
  }
  return by
}

interface Near { name: string; far: number; on: [number, number]; way: [number, number] }

/** The plates of a post at (x, z): the street it is nearest to and the one that crosses it. Fewer where there is no more. */
export function bladesAt(x: number, z: number, squares: readonly Names[]): Blade[] {
  const near = new Map<string, Near>()
  for (const square of squares) for (const way of square.ways) {
    const name = square.names[way.name]
    if (!name || NOT_SIGNED.test(name)) continue
    for (let i = 1; i < way.line.length; i++) {
      const [ax, az] = way.line[i - 1], [bx, bz] = way.line[i]
      if (Math.min(ax, bx) - REACH > x || Math.max(ax, bx) + REACH < x || Math.min(az, bz) - REACH > z || Math.max(az, bz) + REACH < z) continue
      const dx = bx - ax, dz = bz - az, long = Math.hypot(dx, dz)
      if (long < 1) continue
      const t = Math.max(0, Math.min(1, ((x - ax) * dx + (z - az) * dz) / (long * long))), on: [number, number] = [ax + dx * t, az + dz * t], far = Math.hypot(x - on[0], z - on[1])
      if (far < REACH && far < (near.get(name)?.far ?? Infinity)) near.set(name, { name, far, on, way: [dx / long, dz / long] })
    }
  }
  const all = [...near.values()].sort((a, b) => a.far - b.far || (a.name < b.name ? -1 : 1)), first = all[0]
  if (!first) return []
  const second = all.find((s) => Math.abs(s.way[0] * first.way[1] - s.way[1] * first.way[0]) > CROSSES && signName(s.name) !== signName(first.name))
  // Where the two middles meet: a block starts there, on the post's side of it.
  let mid = first.on
  if (second) {
    const turn = first.way[0] * second.way[1] - first.way[1] * second.way[0], k = ((second.on[0] - first.on[0]) * second.way[1] - (second.on[1] - first.on[1]) * second.way[0]) / turn
    mid = [first.on[0] + first.way[0] * k, first.on[1] + first.way[1] * k]
  }
  return (second ? [first, second] : [first]).map(({ name, way }) => {
    const side = (x - mid[0]) * way[0] + (z - mid[1]) * way[1] < 0 ? -1 : 1, toward: [number, number] = [way[0] * side, way[1] * side]
    let block = 0, least = BLOCK
    for (const square of squares) for (const [hx, hz, number] of housesOf(square).get(name) ?? []) {
      const along = (hx - mid[0]) * toward[0] + (hz - mid[1]) * toward[1]
      if (along < 20 || along > least || number < 100) continue
      least = along
      block = Math.floor(number / 100) * 100
    }
    return { name: signName(name), block, toward }
  })
}

/** What has signs to name: street-furniture.ts. */
export interface Signed {
  readonly revision: number
  unnamed(x: number, z: number, within: number): { readonly x: number; readonly z: number; blades: readonly Blade[] | null }[]
  named(): void
}

/**
 * Names the posts round the eye as it goes, a few milliseconds at a time. `load` gives the squares round a place. They
 * are asked for by the margin the place's own label uses, so this keeps no square the page would have let go.
 */
export function createStreetNames(from: Signed, load: (at: readonly [number, number], margin: number) => Promise<readonly Names[]>, within = 1700) {
  let seen = -1, at: [number, number] = [Infinity, Infinity], busy = false
  const name = async (x: number, z: number) => {
    const wanted = from.unnamed(x, z, within)
    if (!wanted.length) return
    const squares = await load([x, z], MARGIN)
    let until = performance.now() + 2, some = false
    for (const sign of wanted) {
      if (performance.now() > until) { await new Promise((r) => setTimeout(r, 12)); until = performance.now() + 2 }
      const blades = bladesAt(sign.x, sign.z, squares)
      // One further off may stand in a square that has not come: it is asked about again as the eye nears it.
      if (blades.length < 2 && Math.hypot(sign.x - x, sign.z - z) > MARGIN - REACH) continue
      sign.blades = blades
      some ||= blades.length > 0
    }
    if (some) from.named()
    seen = from.revision
  }
  return {
    step(x: number, z: number): void {
      if (busy || (from.revision === seen && Math.hypot(x - at[0], z - at[1]) < 200)) return
      busy = true
      at = [x, z]
      seen = from.revision
      name(x, z).catch((e: unknown) => { console.warn('street names:', e) }).finally(() => { busy = false })
    },
  }
}
const MARGIN = 600
