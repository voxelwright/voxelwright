// What stands between two places in the world's cells (#2447): asked by whoever judges a shot (hits.mjs) and a helping
// hand (help.mjs), and by a page of its own copy of the cells. Pure: the cells are passed in.

/**
 * Whether a cell of the world stands in a line, from its start (always looked at) to a length of it.
 * @param {(x: number, y: number, z: number) => boolean} solid @param {readonly number[]} from @param {readonly number[]} way a unit way @param {number} b
 */
export function walled(solid, from, way, b) {
  const [x, y, z] = from
  let s = 0
  let cx = Math.floor(x), cy = Math.floor(y), cz = Math.floor(z)
  const sx = Math.sign(way[0]), sy = Math.sign(way[1]), sz = Math.sign(way[2])
  const dx = sx ? 1 / Math.abs(way[0]) : Infinity, dy = sy ? 1 / Math.abs(way[1]) : Infinity, dz = sz ? 1 / Math.abs(way[2]) : Infinity
  let tx = sx ? (sx > 0 ? cx + 1 - x : x - cx) * dx : Infinity, ty = sy ? (sy > 0 ? cy + 1 - y : y - cy) * dy : Infinity, tz = sz ? (sz > 0 ? cz + 1 - z : z - cz) * dz : Infinity
  do {
    if (solid(cx, cy, cz)) return true
    if (tx <= ty && tx <= tz) { s = tx; tx += dx; cx += sx } else if (ty <= tz) { s = ty; ty += dy; cy += sy } else { s = tz; tz += dz; cz += sz }
  } while (s < b)
  return false
}
