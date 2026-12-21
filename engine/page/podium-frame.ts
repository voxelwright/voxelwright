// The inspector measures its rail or shelf only when layout changes.
// The GPU canvas extends behind it so resin and metal can sample the showroom.
/** `right`: the width the desktop rail covers. `clear`: the height a phone's open shelf leaves above it, 0 with none. */
export const podiumInsets = { right: 0, clear: 0 }

/**
 * Keep the preset's subject in the unobstructed part of the stage without changing the orbit pose.
 *
 * A phone's shelf covers over half the window, and its upright picture is wide: turning the eye down to lift the car
 * clear put it 30 to 50 degrees off the lens's axis, where a flat picture draws it 1.2 to 1.5 times too tall (#2324).
 * So the canvas itself moves: podium-ui.ts reaches it above the window by the shelf's height, which puts its
 * middle in the middle of the clear part, and the car keeps the shape and size it has with the shelf closed.
 */
export function podiumFrame(width: number, height: number, lens: number, inset?: typeof podiumInsets) {
  const right = inset?.right ?? 0, clear = inset?.clear || height
  const h = Math.max(1, height)
  const tanHalf = lens * Math.max(1, 1.84 * h / Math.max(1, width - right), h / Math.max(1, clear))
  return { tanHalf, pan: Math.atan(right / h * tanHalf) }
}
