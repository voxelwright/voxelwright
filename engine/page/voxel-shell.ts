// Voxel shell tools shared by every voxel look (#39): shell-preserving coarsening (`coarser`), the outside air a flood
// from a grid's edge reaches (`outsideAir`), and sealing the edge leaks a ray could pass through (`sealLeaks`). They
// outlived the procedural car sculptors they were written for (retired, #2239). Cells are laid `cells[x + w * (z + d * y)]`.

import { wasmCoarser, wasmOutsideAir } from './fine-core.ts'
import { releaseBuffer } from './wasm.ts'

const GLASS = 11, STEEL = 12, LAMP = 15

/**
 * A look made coarser by `by` along each side, keeping its shell (#39): a coarse cell is filled where a third of its
 * fine cells are, and also wherever it holds some of the skin and touches by a face a coarse cell that holds air shut
 * inside (air no flood from the box's edge reaches). A skin one or two cells thick fills a third of no coarse cell,
 * so the old rule opened the saloon's roof and pillars at 5 and 10 cm; this one cannot open a way from outside to
 * what is shut in. Its kind is the one most of its fine cells are, glass counting for less.
 */
export function coarser(kinds: ArrayLike<number>, size: readonly [number, number, number], by: number): { kinds: Uint16Array; size: [number, number, number] } {
  const fast = wasmCoarser(kinds, size, by)
  if (fast) return fast
  const [w, h, d] = size, cs: [number, number, number] = [Math.ceil(w / by), Math.ceil(h / by), Math.ceil(d / by)]
  // The air shut inside: what a flood by faces from the box's edge does not reach.
  const outside = outsideAir(kinds, size)
  const cn = cs[0] * cs[1] * cs[2], out = new Uint16Array(cn), shut = new Uint8Array(cn), best = new Uint16Array(cn)
  const count = new Map<number, number>()
  for (let y = 0; y < cs[1]; y++) for (let z = 0; z < cs[2]; z++) for (let x = 0; x < cs[0]; x++) {
    count.clear()
    let filled = 0, inside = 0
    for (let dy = 0; dy < by; dy++) for (let dz = 0; dz < by; dz++) for (let dx = 0; dx < by; dx++) {
      const X = x * by + dx, Y = y * by + dy, Z = z * by + dz
      if (X >= w || Y >= h || Z >= d) continue
      const i = X + w * (Z + d * Y), k = kinds[i]
      if (!k) { if (!outside[i]) inside++; continue }
      filled++
      count.set(k, (count.get(k) ?? 0) + ((k & 15) === GLASS ? 0.6 : 1))
    }
    const c = x + cs[0] * (z + cs[2] * y)
    if (inside) shut[c] = 1
    let b = 0, m = 0
    for (const [kk, v] of [...count].sort((p, q) => p[0] - q[0])) if (v > m) { m = v; b = kk }
    best[c] = b
    if (filled * 3 >= by * by * by) out[c] = b
  }
  // The skin's cells beside air shut in: filled, so nothing shut in shows through.
  for (let y = 0; y < cs[1]; y++) for (let z = 0; z < cs[2]; z++) for (let x = 0; x < cs[0]; x++) {
    const c = x + cs[0] * (z + cs[2] * y)
    if (out[c] || !best[c]) continue
    const near = shut[c] || (x > 0 && shut[c - 1]) || (x < cs[0] - 1 && shut[c + 1]) || (z > 0 && shut[c - cs[0]]) || (z < cs[2] - 1 && shut[c + cs[0]]) || (y > 0 && shut[c - cs[0] * cs[2]]) || (y < cs[1] - 1 && shut[c + cs[0] * cs[2]])
    if (near) out[c] = best[c]
  }
  sealLeaks(out, cs)
  return { kinds: out, size: cs }
}

const FACES = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]] as const

/** Pure TypeScript outside-air BFS fallback (bit-packed coordinates, zero division/closures in hot loop). */
export function outsideAirJs(kinds: ArrayLike<number>, [w, h, d]: readonly [number, number, number]): Uint8Array {
  const n = w * h * d
  const outside = new Uint8Array(n)
  if (n <= 0) return outside
  const wd = w * d
  const queue = new Uint32Array(n)
  try {
    let head = 0, tail = 0
    if (w <= 1024 && h <= 1024 && d <= 1024) {
      for (let y = 0; y < h; y++) {
        const yEdge = y === 0 || y === h - 1
        const yOff = y * wd, yBits = y << 20
        for (let z = 0; z < d; z++) {
          const zEdge = z === 0 || z === d - 1
          const row = yOff + z * w, yzBits = yBits | (z << 10)
          if (yEdge || zEdge) {
            for (let x = 0; x < w; x++) {
              const j = row + x
              if (!kinds[j] && !outside[j]) { outside[j] = 1; queue[tail++] = yzBits | x }
            }
          } else {
            if (!kinds[row] && !outside[row]) { outside[row] = 1; queue[tail++] = yzBits }
            if (w > 1) {
              const j = row + w - 1
              if (!kinds[j] && !outside[j]) { outside[j] = 1; queue[tail++] = yzBits | (w - 1) }
            }
          }
        }
      }
      while (head < tail) {
        const q = queue[head++]
        const x = q & 1023, z = (q >>> 10) & 1023, y = q >>> 20
        const i = y * wd + z * w + x
        if (x > 0) { const j = i - 1; if (!kinds[j] && !outside[j]) { outside[j] = 1; queue[tail++] = q - 1 } }
        if (x + 1 < w) { const j = i + 1; if (!kinds[j] && !outside[j]) { outside[j] = 1; queue[tail++] = q + 1 } }
        if (z > 0) { const j = i - w; if (!kinds[j] && !outside[j]) { outside[j] = 1; queue[tail++] = q - (1 << 10) } }
        if (z + 1 < d) { const j = i + w; if (!kinds[j] && !outside[j]) { outside[j] = 1; queue[tail++] = q + (1 << 10) } }
        if (y > 0) { const j = i - wd; if (!kinds[j] && !outside[j]) { outside[j] = 1; queue[tail++] = q - (1 << 20) } }
        if (y + 1 < h) { const j = i + wd; if (!kinds[j] && !outside[j]) { outside[j] = 1; queue[tail++] = q + (1 << 20) } }
      }
    } else {
      for (let y = 0; y < h; y++) {
        const yEdge = y === 0 || y === h - 1
        const yOff = y * wd
        for (let z = 0; z < d; z++) {
          const zEdge = z === 0 || z === d - 1
          const row = yOff + z * w
          if (yEdge || zEdge) {
            for (let x = 0; x < w; x++) {
              const j = row + x
              if (!kinds[j] && !outside[j]) { outside[j] = 1; queue[tail++] = j }
            }
          } else {
            if (!kinds[row] && !outside[row]) { outside[row] = 1; queue[tail++] = row }
            if (w > 1) {
              const j = row + w - 1
              if (!kinds[j] && !outside[j]) { outside[j] = 1; queue[tail++] = j }
            }
          }
        }
      }
      while (head < tail) {
        const i = queue[head++]
        const y = Math.floor(i / wd)
        const rem = i - y * wd
        const z = Math.floor(rem / w)
        const x = rem - z * w
        if (x > 0) { const j = i - 1; if (!kinds[j] && !outside[j]) { outside[j] = 1; queue[tail++] = j } }
        if (x + 1 < w) { const j = i + 1; if (!kinds[j] && !outside[j]) { outside[j] = 1; queue[tail++] = j } }
        if (z > 0) { const j = i - w; if (!kinds[j] && !outside[j]) { outside[j] = 1; queue[tail++] = j } }
        if (z + 1 < d) { const j = i + w; if (!kinds[j] && !outside[j]) { outside[j] = 1; queue[tail++] = j } }
        if (y > 0) { const j = i - wd; if (!kinds[j] && !outside[j]) { outside[j] = 1; queue[tail++] = j } }
        if (y + 1 < h) { const j = i + wd; if (!kinds[j] && !outside[j]) { outside[j] = 1; queue[tail++] = j } }
      }
    }
    return outside
  } finally {
    releaseBuffer(queue.buffer)
  }
}

/** Which empty cells of a grid outside air reaches by faces from the box's edge (1); the other empty ones are shut in. */
export function outsideAir(kinds: ArrayLike<number>, size: readonly [number, number, number]): Uint8Array {
  return wasmOutsideAir(kinds, size) ?? outsideAirJs(kinds, size)
}

/** The cells of air shut inside that touch outside air across an edge or a corner: where a ray passes between two cells. */
export function leaksOf(kinds: ArrayLike<number>, size: readonly [number, number, number]): number[] {
  const [w, h, d] = size, outside = outsideAir(kinds, size), found: number[] = []
  try {
    for (let y = 0; y < h; y++) for (let z = 0; z < d; z++) for (let x = 0; x < w; x++) {
      const i = x + w * (z + d * y)
      if (kinds[i] || outside[i]) continue
      let near = false
      for (let b = -1; b <= 1 && !near; b++) for (let c = -1; c <= 1 && !near; c++) for (let a = -1; a <= 1 && !near; a++) {
        const X = x + a, Y = y + b, Z = z + c
        if (X >= 0 && Y >= 0 && Z >= 0 && X < w && Y < h && Z < d && outside[X + w * (Z + d * Y)]) near = true
      }
      if (near) found.push(i)
    }
    return found
  } finally {
    releaseBuffer(outside.buffer)
  }
}

/**
 * The kind most of a cell's filled faces are: paint and glass first, a lamp only among lamps, a tie to the lower kind.
 * `paint` says which kinds are paint (steel, without it).
 */
export function mostAround(kinds: ArrayLike<number>, [w, h, d]: readonly [number, number, number], i: number, paint: (k: number) => boolean = (k) => (k & 15) === STEEL): number {
  const x = i % w, z = Math.floor(i / w) % d, y = Math.floor(i / (w * d)), tally = new Map<number, number>()
  for (const [a, b, c] of FACES) {
    const X = x + a, Y = y + b, Z = z + c
    if (X < 0 || Y < 0 || Z < 0 || X >= w || Y >= h || Z >= d) continue
    const k = kinds[X + w * (Z + d * Y)]
    if (k) tally.set(k, (tally.get(k) ?? 0) + ((k & 15) === LAMP ? 0.25 : paint(k) || (k & 15) === GLASS ? 1.5 : 1))
  }
  let best = 0, top = -1
  for (const [k, v] of [...tally].sort((p, q) => p[0] - q[0])) if (v > top) { top = v; best = k }
  return best
}

/**
 * Seals a look where a ray would pass between two cells that meet only at an edge or a corner (#39): each cell of air
 * shut inside that touches outside air so is filled from inside, with `mostAround`, so the outside does not change.
 * In place; answers how many it filled.
 */
export function sealLeaks(kinds: Uint16Array, size: readonly [number, number, number], paint?: (k: number) => boolean): number {
  // A cell shut in that meets outside air only at a corner may have no filled face until the cells beside it are filled: again, then.
  let filled = 0
  for (let pass = 0; pass < 4; pass++) {
    const fill = leaksOf(kinds, size).map((i) => [i, mostAround(kinds, size, i, paint)]).filter(([, k]) => k)
    for (const [i, k] of fill) kinds[i] = k
    filled += fill.length
    if (!fill.length) break
  }
  return filled
}
