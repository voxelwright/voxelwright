// One way to measure a bullet entry hole in a pane, used for the reference photos and for rendered frames alike (#2266).
//
// `luma(x, y)` returns linear-light luminance (Rec. 709 weights on linear RGB) for an integer pixel. Starting from a
// rough centre, the hole is found as the dark pixels inside `search` px: threshold halfway between the darkest pixel
// and the median of the search disc, centre = their centroid, radius R = sqrt(count / pi) (two passes). Then:
//   core   = median luminance for r <= 0.5 R          (the punched bore)
//   collar = median luminance for 1.25 R <= r <= 2.5 R (the crushed, milky interlayer ring)
//   glass  = median luminance for 6 R <= r <= 9 R      (the pane around it, cracks included)
//   michelson = (collar - core) / (collar + core), collarToGlass = collar / glass
// A photo's sRGB pixels are linearised before this runs; a render target is linear already.

export const HOLE_RINGS = Object.freeze({ core: [0, 0.5], collar: [1.25, 2.5], glass: [6, 9] })

/** sRGB 8-bit channel to linear light. */
export const srgbToLinear = (c8) => {
  const c = c8 / 255
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
}
/** Rec. 709 luminance of linear RGB. */
export const linearLuma = (r, g, b) => 0.2126 * r + 0.7152 * g + 0.0722 * b

const median = (xs) => {
  if (!xs.length) return NaN
  const s = Float64Array.from(xs).sort()
  const m = s.length >> 1
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2
}

const ring = (luma, w, h, cx, cy, r0, r1) => {
  const out = []
  const x0 = Math.max(0, Math.floor(cx - r1)), x1 = Math.min(w - 1, Math.ceil(cx + r1))
  const y0 = Math.max(0, Math.floor(cy - r1)), y1 = Math.min(h - 1, Math.ceil(cy + r1))
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const r = Math.hypot(x - cx, y - cy)
      if (r >= r0 && r <= r1) out.push(luma(x, y))
    }
  }
  return out
}

/** Measures one hole. Returns null when no dark bore is found (no pixel below the threshold). */
export function measureBulletHole(luma, w, h, cx0, cy0, search) {
  let cx = cx0, cy = cy0, radius = 0
  for (let pass = 0; pass < 2; pass++) {
    const disc = ring(luma, w, h, cx, cy, 0, search)
    const lo = Math.min(...disc)
    const threshold = (lo + median(disc)) / 2
    let n = 0, sx = 0, sy = 0
    const x0 = Math.max(0, Math.floor(cx - search)), x1 = Math.min(w - 1, Math.ceil(cx + search))
    const y0 = Math.max(0, Math.floor(cy - search)), y1 = Math.min(h - 1, Math.ceil(cy + search))
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        if (Math.hypot(x - cx, y - cy) <= search && luma(x, y) < threshold) { n++; sx += x; sy += y }
      }
    }
    if (!n) return null
    cx = sx / n
    cy = sy / n
    radius = Math.sqrt(n / Math.PI)
  }
  const R = Math.max(radius, 0.75)
  const core = median(ring(luma, w, h, cx, cy, 0, Math.max(HOLE_RINGS.core[1] * R, 0.75)))
  const collar = median(ring(luma, w, h, cx, cy, HOLE_RINGS.collar[0] * R, HOLE_RINGS.collar[1] * R))
  const glass = median(ring(luma, w, h, cx, cy, HOLE_RINGS.glass[0] * R, HOLE_RINGS.glass[1] * R))
  return {
    cx, cy, radius: R, core, collar, glass,
    michelson: (collar - core) / Math.max(1e-9, collar + core),
    collarToGlass: collar / Math.max(1e-9, glass),
  }
}
