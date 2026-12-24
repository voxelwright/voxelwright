// The throw of a sliding tyre's smoke, on its own so a check can lay a cloud the way the game does (engine/test/tyre-smoke-gpu.mjs).
const thrown: [number, number, number] = [0, 0, 0]
/**
 * Where a tyre throws its smoke (#2573), in the units `fx.smoke` takes. The car's own air drags it along, so a fast slide leaves
 * a trail behind the car and not a puff behind the eye; a wheel that spins on the spot throws it back and out from the car's side.
 */
export function tyreThrow(vel: readonly number[], front: readonly number[], right: readonly number[], side: number, spin: number, speed: number, up: number): readonly [number, number, number] {
  const back = spin * Math.max(0, 1 - speed / 110) * 120, out = (18 + 34 * spin) * Math.sign(side)
  thrown[0] = vel[0] * 0.9 - front[0] * back + right[0] * out
  thrown[1] = up
  thrown[2] = vel[2] * 0.9 - front[2] * back + right[2] * out
  return thrown
}
