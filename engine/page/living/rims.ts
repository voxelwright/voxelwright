import type { WheelLook } from './types.ts'

// The prize is a cosmetic wheel set. Keep axle positions, tyre radii,
// suspension and caches untouched, even when two cars share a model.
export const BRONZE_WHEELS: WheelLook = {
  spokes: 6, paired: true, swept: 0.16, wide: 0.065, size: 0.71,
  rim: [0.84, 0.56, 0.28], cap: [0.18, 0.13, 0.1], caliper: [0.13, 0.62, 0.52], rimFinish: [0.76, 0.33],
}
