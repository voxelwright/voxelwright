// How ragged the borders of a binary mask are, for the paint/trim mask gate (#584). A clean border is a smooth curve; a
// sawtooth or a torn strip has parts narrower than a few cells that an opening (erode then dilate) removes and notches
// that a closing fills. The deviation is the area those two change, over the length of the border, so it is the mean
// distance of the border from its smoothed self in cells, whatever the mask's shape.

import type { Floats, Mask } from '../shapes.ts'

/** Two-pass 3-4 chamfer distance (in pixels) from each pixel to the nearest pixel where `seed` is 1. */
export function distanceTo(seed: ArrayLike<number>, W: number, H: number): Floats {
  const INF = 1e9, d = new Float32Array(W * H)
  for (let p = 0; p < W * H; p++) d[p] = seed[p] ? 0 : INF
  const a = 1, b = Math.SQRT2
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const p = y * W + x
    let v = d[p]
    if (x > 0) v = Math.min(v, d[p - 1] + a)
    if (y > 0) {
      v = Math.min(v, d[p - W] + a)
      if (x > 0) v = Math.min(v, d[p - W - 1] + b)
      if (x < W - 1) v = Math.min(v, d[p - W + 1] + b)
    }
    d[p] = v
  }
  for (let y = H - 1; y >= 0; y--) for (let x = W - 1; x >= 0; x--) {
    const p = y * W + x
    let v = d[p]
    if (x < W - 1) v = Math.min(v, d[p + 1] + a)
    if (y < H - 1) {
      v = Math.min(v, d[p + W] + a)
      if (x < W - 1) v = Math.min(v, d[p + W + 1] + b)
      if (x > 0) v = Math.min(v, d[p + W - 1] + b)
    }
    d[p] = v
  }
  return d
}

/** A mask's border against its smoothed self (`maskDeviation`). */
export interface MaskDeviation { smooth: Mask; dev: Mask; border: Mask }

/**
 * Roughness of the border of `mask` (1 = inside) over the pixels `known` (1 = measured). An unknown pixel never makes
 * a border: it counts as inside for the erosion and as outside for the dilation, so a strip that runs into the edge
 * of the drawn surface keeps its length. `r` is the smoothing radius in pixels. Returns `smooth` (opened, then
 * closed), the deviation `dev` (1 where a known pixel differs from `smooth`) and `border`, the mask's border pixels.
 */
export function maskDeviation(mask: ArrayLike<number>, known: ArrayLike<number>, W: number, H: number, r: number): MaskDeviation {
  const N = W * H
  const t = new Uint8Array(N), seedOut = new Uint8Array(N)
  for (let p = 0; p < N; p++) { t[p] = known[p] ? mask[p] : 0; seedOut[p] = known[p] && !mask[p] ? 1 : 0 }
  // Opening: erode away from the known outside, dilate back, never beyond the mask (or the unknown).
  const dOut = distanceTo(seedOut, W, H)
  const eroded = Uint8Array.from(dOut, (v) => (v > r ? 1 : 0))
  const dE = distanceTo(eroded, W, H)
  const opened = new Uint8Array(N)
  for (let p = 0; p < N; p++) opened[p] = dE[p] <= r && (t[p] || !known[p]) ? 1 : 0
  // Closing: dilate, erode away from what is still known outside, never losing the opening.
  const dO = distanceTo(opened, W, H)
  const seedOut2 = new Uint8Array(N)
  for (let p = 0; p < N; p++) seedOut2[p] = known[p] && dO[p] > r ? 1 : 0
  const dOut2 = distanceTo(seedOut2, W, H)
  const smooth = new Uint8Array(N), dev = new Uint8Array(N), border = new Uint8Array(N)
  for (let p = 0; p < N; p++) {
    smooth[p] = opened[p] || dOut2[p] > r ? 1 : 0
    if (!known[p]) continue
    if (t[p] !== smooth[p]) dev[p] = 1
    const x = p % W, y = (p / W) | 0
    const out = (q: number) => known[q] && !t[q]
    if (t[p] && ((x > 0 && out(p - 1)) || (x < W - 1 && out(p + 1)) || (y > 0 && out(p - W)) || (y < H - 1 && out(p + W)))) border[p] = 1
  }
  return { smooth, dev, border }
}

/** How far a border strays within a window along x. Cells. */
export interface DeviationWindow { x: number; borderCells: number; deviationCells: number }

/**
 * Windows along x (`windowCells` wide, stepping half a window): per window the border length in cells (pixels of the
 * border over `px`) and the mean deviation = deviating area / border length, in cells. Windows with a border shorter
 * than `minBorderCells` are dropped: a few specks are not an edge.
 */
export function windowedDeviation({ dev, border }: Pick<MaskDeviation, 'dev' | 'border'>, W: number, H: number, px: number, { windowCells = 24, minBorderCells = 10 }: { windowCells?: number; minBorderCells?: number } = {}): DeviationWindow[] {
  const w = Math.round(windowCells * px), out: DeviationWindow[] = []
  for (let x0 = 0; x0 < W; x0 += w / 2) {
    let devN = 0, borderN = 0
    const x1 = Math.min(W, Math.round(x0 + w))
    for (let y = 0; y < H; y++) for (let x = Math.round(x0); x < x1; x++) { devN += dev[y * W + x]; borderN += border[y * W + x] }
    const borderCells = borderN / px
    if (borderCells < minBorderCells) continue
    out.push({ x: +((Math.round(x0) + x1) / 2 / px).toFixed(1), borderCells: +borderCells.toFixed(1), deviationCells: +(devN / px / px / borderCells).toFixed(3) })
  }
  return out
}

/** A tooth or a notch: its middle, and its area in square cells. */
export interface DeviationPiece { x: number; y: number; cells: number }

/**
 * Teeth: the connected pieces of the deviation `dev` whose area is at least `minCells` square cells. A sawtooth or a
 * torn strip leaves a row of small ones (one per tooth and notch); a tapering tip or an arch's end leaves one.
 * Returns `[{ x, y, cells }]` (centroid and area, in cells).
 */
export function deviationPieces(dev: ArrayLike<number>, W: number, H: number, px: number, { minCells = 0.12 }: { minCells?: number } = {}): DeviationPiece[] {
  const seen = new Uint8Array(W * H), out: DeviationPiece[] = [], stack: number[] = []
  for (let s = 0; s < W * H; s++) {
    if (!dev[s] || seen[s]) continue
    let n = 0, sx = 0, sy = 0
    stack.push(s); seen[s] = 1
    while (stack.length) {
      const p = stack.pop()!, x = p % W, y = (p / W) | 0
      n++; sx += x; sy += y
      for (const q of [x > 0 ? p - 1 : -1, x < W - 1 ? p + 1 : -1, y > 0 ? p - W : -1, y < H - 1 ? p + W : -1]) if (q >= 0 && dev[q] && !seen[q]) { seen[q] = 1; stack.push(q) }
    }
    const cells = n / px / px
    if (cells >= minCells) out.push({ x: sx / n / px, y: sy / n / px, cells })
  }
  return out
}
