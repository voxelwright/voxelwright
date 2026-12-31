// Offline evidence for one continuous solver leg through a shot line (#2964).
type Vec3 = readonly [number, number, number]
type Axis = '+x' | '-x' | '+z' | '-z'
type Material = { material: number, solid: boolean }
type Snapshot = (x: number, y: number, z: number) => Material | null | undefined
type Outcome = 'panel' | 'doorway' | 'partial' | 'uncrossed' | 'ambiguous' | 'missing'

const coordinate = (n: number) => Number.isFinite(n) && Math.abs(n) < 2 ** 31
function valid(p: Vec3 | null | undefined): p is Vec3 {
  return Array.isArray(p) && p.length === 3 && coordinate(p[0]) && coordinate(p[1]) && coordinate(p[2])
}

// A single point exactly on the plane counts once if bracketed by opposite
// sides. Never splice an approach, retreat and second attempt into one pass.
function crossing(path: readonly Vec3[], axis: 0 | 2, sign: number, plane: number): Vec3 | null | 'ambiguous' {
  let at: Vec3 | null = null
  for (const [i, b] of path.entries()) {
    const a = path[i - 1]
    if (b[axis] === plane) {
      const next = path[i + 1]
      if (!a || !next || sign * (a[axis] - plane) >= 0 || sign * (next[axis] - plane) <= 0) return 'ambiguous'
      at = b
    } else if (a && a[axis] !== plane && (a[axis] < plane) !== (b[axis] < plane)) {
      if (sign * (b[axis] - a[axis]) < 0) return 'ambiguous'
      const t = (plane - a[axis]) / (b[axis] - a[axis])
      const lerp = (j: number) => a[j] + t * (b[j] - a[j])
      at = [axis === 0 ? plane : lerp(0), lerp(1), axis === 2 ? plane : lerp(2)]
    }
  }
  return at
}

function probe(snapshot: Snapshot, [x, y, z]: Vec3, height: number) {
  const cell: Vec3 = [Math.floor(x), Math.floor(y) + height, Math.floor(z)]
  const value = coordinate(cell[1]) ? snapshot(...cell) : null
  if (!value || typeof value.solid !== 'boolean' || !Number.isInteger(value.material) ||
      value.material < 0 || value.material > 15 || (!value.material && value.solid)) return { cell, material: null, solid: null }
  return { cell, material: value.material, solid: value.solid }
}

/** Pass the pre-shot layer indices in travel order and the frozen cell lookup for both legs. */
export function breachPath(path: readonly (Vec3 | null | undefined)[], axis: Axis, indices: readonly number[], before: Snapshot) {
  if (!['+x', '-x', '+z', '-z'].includes(axis)) throw new RangeError('Expected a cardinal horizontal axis')
  const dim = axis[1] === 'x' ? 0 : 2, sign = axis[0] === '+' ? 1 : -1
  if (!indices.length) throw new RangeError('Expected at least one panel layer')
  for (const [i, layer] of indices.entries()) {
    if (!coordinate(layer) || !Number.isInteger(layer) || (i && sign * (layer - indices[i - 1]) <= 0))
      throw new RangeError('Expected integer layers in crossing order')
  }
  // Array.every skips holes in a sparse recording.
  const samples = Array.from(path)
  if (samples.length < 2 || !samples.every(valid)) return { outcome: 'missing' as const, layers: [] }
  const layers = indices.map(layer => {
    const hit = crossing(samples, dim, sign, layer + 0.5)
    const ambiguous = hit === 'ambiguous'
    const at = ambiguous ? null : hit
    return { layer, ambiguous, at, torso: at && probe(before, at, 12), feet: at && probe(before, at, 1) }
  })
  function outcome(): Outcome {
    if (layers.some(l => l.ambiguous)) return 'ambiguous'
    if (layers.every(l => !l.at)) return 'uncrossed'
    if (layers.some(l => l.torso?.material === null || l.feet?.material === null)) return 'missing'
    if (layers.every(l => l.torso?.solid)) return 'panel'
    if (layers.every(l => l.torso?.material === 0)) return 'doorway'
    return 'partial'
  }
  return { outcome: outcome(), layers }
}

/** A stepped facade can cross a different depth on each leg. Sample a
 * continuous band around that wall and compare the same torso cells after
 * the shot. Do not count a surviving obstruction as proof of removal. */
export function breachBand(path: readonly (Vec3 | null | undefined)[], axis: Axis, indices: readonly number[], before: Snapshot, after: Snapshot) {
  if (indices.some((n, i) => i > 0 && Math.abs(n - indices[i - 1]) !== 1))
    throw new RangeError('Expected contiguous wall layers')
  const original = breachPath(path, axis, indices, before)
  const later = breachPath(path, axis, indices, after)
  const removed = original.layers.filter((l, i) => l.torso?.solid && later.layers[i]?.torso?.material === 0).map(l => l.layer)
  function outcome(): Exclude<Outcome, 'panel'> | 'cleared' | 'occupied' {
    for (const leg of [original, later]) {
      if (leg.outcome === 'missing' || leg.outcome === 'ambiguous' || leg.outcome === 'uncrossed') return leg.outcome
    }
    if (original.layers.some(l => !l.at || !l.torso?.solid && l.torso?.material !== 0)) return 'partial'
    if (original.outcome === 'doorway') return 'doorway'
    return removed.length > 0 && later.outcome === 'doorway' ? 'cleared' : 'occupied'
  }
  return { outcome: outcome(), removed, original, later }
}
