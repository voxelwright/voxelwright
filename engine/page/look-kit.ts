// A look kit (#958): what a woken car's fine look needs that its own damage does not change, made once per model and
// paint, off the page's thread, before the car can be struck. Made in the street's maker worker (streetfaces.ts) in
// the same task that unpacks and carves the look's cells, handed to the page as transferable buffers beside them, and
// kept with them (street.ts `fineKept`). With its kit, `wear` (living.ts) scans no cell: in a traced night chase on a
// ROG Ally a look's exposed faces (5 to 9 ms), glass (2 to 7), outside air (7 to 16, one Wasm call) and windows
// (9 to 13) were found on the page's thread, in the task its cells came in or in the frames after it (`tendPanes`).
import { outsideAir } from './voxel-shell.ts'
import { glassPanes, type GlassPanes, type VehicleFront } from './skin-clip.ts'

/** A look's kit: everything `wear` derives from a part's cells that the car's own damage does not change. */
export interface LookKit {
  /** Its exposed faces (`exposedFaces`), counted against what a look may be. */
  faces: number
  /** Its glass cells (kind 11), `x, y, z` a cell, in index order (`glassCells`). */
  glass: Int16Array
  /** Its outside air (voxel-shell.ts `outsideAir`), for an outside part with glass: one byte a cell. */
  air?: Uint8Array
  /** Its windows (skin-clip.ts `glassPanes`), for an outside part with glass; null where none were found. */
  panes?: GlassPanes | null
}

/**
 * Work on looks done on the page's thread (living.ts increments it where a cache misses): each a whole scan of a
 * part's cells. A look worn from its kit adds nothing; the checks read it (`engine/test/look-arrival.mjs`).
 */
export const lookWork = { faces: 0, glass: 0, air: 0, panes: 0 }

/**
 * A part's exposed faces: each side of a filled cell on an empty cell or on the box's edge (`kinds[(y * d + z) * w + x]`).
 * Always even (six a cell, less two for each pair that touch). One pass, no allocation: 16 ms over the Polygon's
 * 6.74 million cell cabin on knz-omarchy (Node 26).
 */
export function exposedFaces(kinds: ArrayLike<number>, [w, h, d]: readonly number[]): number {
  const row = w, layer = w * d
  let n = 0
  for (let y = 0; y < h; y++) for (let z = 0; z < d; z++) {
    const base = y * layer + z * row
    for (let x = 0; x < w; x++) {
      const i = base + x
      if (!kinds[i]) continue
      if (x === 0 || !kinds[i - 1]) n++
      if (x === w - 1 || !kinds[i + 1]) n++
      if (z === 0 || !kinds[i - row]) n++
      if (z === d - 1 || !kinds[i + row]) n++
      if (y === 0 || !kinds[i - layer]) n++
      if (y === h - 1 || !kinds[i + layer]) n++
    }
  }
  return n
}

/** Where a part's glass cells are (kind 11): `x, y, z` a cell, in the order of their index. */
export function glassCells(kinds: ArrayLike<number>, [w, h, d]: readonly number[]): Int16Array {
  let n = 0
  const total = w * h * d
  for (let i = 0; i < total; i++) if ((kinds[i] & 15) === 11) n++
  const out = new Int16Array(n * 3)
  let k = 0
  for (let y = 0, i = 0; y < h; y++) for (let z = 0; z < d; z++) for (let x = 0; x < w; x++, i++) {
    if ((kinds[i] & 15) !== 11) continue
    out[k++] = x; out[k++] = y; out[k++] = z
  }
  return out
}

/**
 * A part's kit, from its cells as it will be worn (carved for its wheels where it is). `front` is the car's front
 * (`motor.front & 3`); `outside`: whether it is an outside part, whose windows a blow may break (a cabin is not).
 */
export function makeLookKit(kinds: Uint16Array, size: readonly [number, number, number], per: number, front: VehicleFront, outside: boolean): LookKit {
  const faces = exposedFaces(kinds, size), glass = glassCells(kinds, size)
  if (!outside || !glass.length) return { faces, glass }
  const air = outsideAir(kinds, size)
  return { faces, glass, air, panes: glassPanes(kinds, [size[0], size[1], size[2]], per, front, { outside: air, glass }) }
}

/** The buffers a kit hands over (to `postMessage`'s transfer list). */
export const kitBuffers = (kit: LookKit): ArrayBuffer[] => {
  const out = [kit.glass.buffer as ArrayBuffer]
  if (kit.air) out.push(kit.air.buffer as ArrayBuffer)
  if (kit.panes) out.push(kit.panes.idx.buffer as ArrayBuffer, kit.panes.zone.buffer as ArrayBuffer)
  return out
}

/** What a kit holds, in bytes. */
export const kitBytes = (kit: LookKit): number =>
  kit.glass.byteLength + (kit.air?.byteLength ?? 0) + (kit.panes ? kit.panes.idx.byteLength + kit.panes.zone.byteLength : 0)

/**
 * Kits made ahead (street.ts `warmKits`): how far round the eye the street looks for cars to make them for, how many
 * it asks a second, and what it keeps. A chase at 60 to 100 km/h crosses 25 to 55 m in two seconds, and the cars it
 * strikes, and those they strike, are within that of it: `KIT_REACH` (in 10 cm cells) is 50 m. One kit a time, at
 * most `KITS_PER_SECOND` (each is 30 to 80 ms of the maker worker's time for a car of a million cells), nearest first.
 * Kept with the cells they belong to, so at most `BUDGET.maxFineKept` (bay.ts) parts' kits are held at once, the least
 * lately used dropped first; the street asks only for the nearest of them, so what it made is not dropped for farther.
 */
export const KIT_REACH = 500, KITS_PER_SECOND = 4
/**
 * How many parts' cells and kits the street keeps on the desktop memory tier (bay.ts `TIER`): at least this many, or
 * the tier's `BUDGET.maxFineKept` where that is more. A street car's look with its kit is at most about 6 MB (the
 * largest made in a night chase on a ROG Ally: 5.5 MB), so 12 are at most about 72 MB. A phone or a tablet makes no
 * kits and keeps what its tier did.
 */
export const KITS_KEPT = 12

/**
 * What the street did about kits, and what living wore from them: read by the play gate (`Living.arrivals`). `woke`
 * counts each part of a car woken by the street by what its kit was then: kept, still being made (`owed`), made ahead
 * and dropped since, or never asked ahead. `inReach` is the most distinct parts seen within `KIT_REACH` at once, and
 * `slowestMs` the longest a kit asked ahead took to come. `coarseFrames` counts each frame and each woken car drawn as its
 * own cells while its look was still to come (street.ts `landed`), over `coarseCars` cars.
 */
export const kitStats = { asked: 0, made: 0, kept: 0, keptBytes: 0, mostBytes: 0, inReach: 0, slowestMs: 0, woke: { kept: 0, owed: 0, dropped: 0, unasked: 0 }, coarseFrames: 0, coarseCars: 0 }

/**
 * Paces kits made ahead (`KITS_PER_SECOND`, one at a time), by the clock it is given. `due` says whether one may be
 * asked now; `asked` and `answered` say when one was and when it came (or failed).
 */
export function kitPacer(perSecond: number, now: () => number) {
  let last = -Infinity, owed = false
  return {
    due: () => !owed && now() - last >= 1000 / perSecond,
    asked: () => { owed = true; last = now() },
    answered: () => { owed = false },
  }
}

/**
 * Which looks to make kits for: the nearest `cap` distinct keys among the cars within `reach` (`at` is a car's place,
 * `keys` its parts' keys), nearest first. The rest are not asked: kept are only `cap`, and a farther one would drop a
 * nearer.
 */
export function kitsWanted<C>(cars: Iterable<C>, eye: readonly number[], reach: number, cap: number, at: (c: C) => readonly number[], keys: (c: C) => readonly string[]): string[] {
  const near: [number, C][] = []
  for (const c of cars) {
    const p = at(c), dx = p[0] - eye[0], dz = p[2] - eye[2], d2 = dx * dx + dz * dz
    if (d2 <= reach * reach) near.push([d2, c])
  }
  near.sort((a, b) => a[0] - b[0])
  const out: string[] = []
  for (const [, c] of near) for (const k of keys(c)) {
    if (out.length >= cap) return out
    if (!out.includes(k)) out.push(k)
  }
  return out
}
