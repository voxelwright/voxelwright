// The inspector measures its rail or shelf only when layout changes.
// The GPU canvas extends behind it so resin and metal can sample the showroom.
export const podiumInsets = { right: 0, bottom: 0 }

/** Keep the preset's subject in the unobstructed part of the stage without changing the orbit pose. */
export function podiumFrame(width: number, height: number, lens: number, inset?: typeof podiumInsets) {
  const right = inset?.right ?? 0, bottom = inset?.bottom ?? 0
  const h = Math.max(1, height)
  const tanHalf = lens * Math.max(1, (bottom ? 2.16 : 1.84) * h / Math.max(1, width - right), h / Math.max(1, h - bottom))
  return { tanHalf, pan: Math.atan((right + (bottom ? 0.13 * width : 0)) / h * tanHalf), tilt: Math.atan(bottom / h * tanHalf) }
}
