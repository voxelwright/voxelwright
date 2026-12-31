// A quick source screen before filtering, in the posed 25 mm frame. Sample
// the outer envelope on both sides. Sparse scans, arch lips and fittings
// cannot be judged precisely here. Keep the detailed assembler gates.
const percentile = (values: Float32Array<ArrayBuffer> | number[], q: number): number | null => values.length ? values.sort((a, b) => a - b)[Math.floor(values.length * q)] : null
const round = <N extends number | null>(x: N) => (x === null ? null : +x.toFixed(3)) as N

/** One wheel's opening in the outer skin: how many columns in a row stand clear of the sill. */
export interface ArchScan { name: string; measured: boolean; raisedCells: number }
/** Depths in cells. A percentile is null when there was nothing to sample. */
export interface PanelScan {
  pairedCells: number
  asymmetryP95Cells: number | null
  unmatchedShare: number
  panelSamples: number
  lumpP99Cells: number | null
  arches: ArchScan[]
  warnings: string[]
}

export function scanPanels(posed: ArrayLike<number>, size: readonly [number, number, number]): PanelScan {
  const [w, h, depth] = size, mid = depth / 2
  const sides = [new Float32Array(w * h), new Float32Array(w * h)]
  for (let i = 0; i < posed.length; i += 3) {
    const x = Math.floor(posed[i]), y = Math.floor(posed[i + 1]), z = posed[i + 2] - mid
    const map = sides[+(z > 0)], id = y * w + x
    map[id] = Math.max(map[id], Math.abs(z))
  }
  const deltas: number[] = [], lumps: number[] = [], arches: ArchScan[] = [], warnings: string[] = []
  let unmatched = 0
  for (let i = 0; i < w * h; i++) {
    const a = sides[0][i], b = sides[1][i]
    if (a && b) deltas.push(Math.abs(a - b))
    else if (a || b) unmatched++
  }
  for (const [side, map] of sides.entries()) {
    // Compare only similar outer depths on opposite sides of each sample.
    // A broad side bump departs from its surrounding panel in both axes.
    for (let y = 4; y < h - 4; y++) for (let x = 4; x < w - 4; x++) {
      const i = y * w + x, z = map[i]
      if (z < mid * 0.65) continue
      const l = map[i - 4], r = map[i + 4], u = map[i + w * 4], d = map[i - w * 4]
      if (Math.min(l, r, u, d) < mid * 0.65 || Math.abs(l - r) > 1 || Math.abs(u - d) > 1) continue
      const dx = z - (l + r) / 2, dy = z - (u + d) / 2
      lumps.push(dx * dy > 0 ? Math.min(Math.abs(dx), Math.abs(dy)) : 0)
    }
    const lower = map.slice(0, w * Math.floor(h / 2)).filter((v) => v > 0)
    const width = percentile(lower, 0.95)
    if (!width) continue
    const bottom = new Float32Array(w).fill(Infinity)
    for (let y = 0; y < h * 0.65; y++) for (let x = 0; x < w; x++) {
      if (map[y * w + x] > width - 2) bottom[x] = Math.min(y, bottom[x])
    }
    for (const front of [false, true]) {
      const trace = bottom.slice(Math.round((front ? 0.6 : 0.08) * w), Math.round((front ? 0.92 : 0.4) * w))
      const seen = trace.filter(Number.isFinite), sill = percentile(seen, 0.1)
      let run = 0, longest = 0
      for (const y of trace) {
        run = Number.isFinite(y) && y >= sill! + 2 ? run + 1 : 0
        longest = Math.max(longest, run)
      }
      const name = `${side ? 'far' : 'near'}-${front ? 'front' : 'rear'}`
      const measured = seen.length >= trace.length * 0.8
      arches.push({ name, measured, raisedCells: longest })
      if (!measured || longest < 16) warnings.push(`${name}: ${measured ? 'possibly closed wheel arch' : 'insufficient outer skin for arch check'}`)
    }
  }
  const p95 = percentile(deltas, 0.95), p99 = percentile(lumps, 0.99)
  const mismatch = unmatched / Math.max(1, deltas.length + unmatched)
  if (p95 === null || deltas.length < 100) warnings.push('insufficient side samples')
  else if (p95 > 1 || mismatch > 0.02) warnings.push('asymmetric side depth or outline')
  // Null, no samples, is not over it either.
  if (p99! > 0.5) warnings.push('panel lumps over half a cell')
  return { pairedCells: deltas.length, asymmetryP95Cells: round(p95), unmatchedShare: round(mismatch), panelSamples: lumps.length, lumpP99Cells: round(p99), arches, warnings }
}

// Verify the emitted float positions, including the inverse transform and
// rounding. Reject any collapsed or flipped face, even a very small one.
export function checkMovement(before: ArrayLike<number>, after: ArrayLike<number>, indices: ArrayLike<number>, mmPerUnit: number) {
  let moved = 0, peak = 0, total = 0
  for (let j = 0; j < before.length; j += 3) {
    const d = Math.hypot(after[j] - before[j], after[j + 1] - before[j + 1], after[j + 2] - before[j + 2]) * mmPerUnit
    if (!(d <= 0.501)) throw new Error(`position fairing moved vertex ${j / 3} by ${d} mm`)
    if (d) moved++
    peak = Math.max(peak, d)
    total += d * d
  }
  function face(p: ArrayLike<number>, a: number, b: number, c: number) {
    const x = p[b] - p[a], y = p[b + 1] - p[a + 1], z = p[b + 2] - p[a + 2]
    const u = p[c] - p[a], v = p[c + 1] - p[a + 1], w = p[c + 2] - p[a + 2]
    return [y * w - z * v, z * u - x * w, x * v - y * u]
  }
  for (let i = 0; i < indices.length; i += 3) {
    const a = indices[i] * 3, b = indices[i + 1] * 3, c = indices[i + 2] * 3
    const [x, y, z] = face(before, a, b, c), [u, v, w] = face(after, a, b, c)
    if (x * u + y * v + z * w < 0.9 * (x * x + y * y + z * z)) throw new Error(`position fairing folded or shrank face ${i / 3}`)
  }
  return { moved, maxMm: peak, rmsMm: Math.sqrt(total * 3 / before.length) }
}

// A broad, measured defect can reject the generated source immediately.
// Sparse data is inconclusive. The precise lip solver in wells.py still runs.
export function rejectPanels(screen: PanelScan) {
  const defects: string[] = []
  if (screen.pairedCells >= 100 && (screen.asymmetryP95Cells! > 1 || screen.unmatchedShare > .02)) defects.push('asymmetric sides')
  if (screen.panelSamples >= 100 && screen.lumpP99Cells! > .5) defects.push('panel lumps above 12.5 mm')
  for (const end of ['front', 'rear']) {
    const pair = screen.arches.filter((a) => a.name.endsWith('-' + end))
    if (pair.length === 2 && pair.every((a) => a.measured && a.raisedCells < 16)) defects.push('closed ' + end + ' wheel arches')
  }
  if (defects.length) throw new Error('Source mesh failed before assembly: ' + defects.join(', '))
}
