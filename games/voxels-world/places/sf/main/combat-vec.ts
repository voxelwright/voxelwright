// The vector shape combat aims, cuts and shoves with, and the one way it is made a unit vector.
export type V3 = [number, number, number]

export const unitV = (a: readonly number[]): V3 => {
  const l = Math.hypot(a[0], a[1], a[2]) || 1
  return [a[0] / l, a[1] / l, a[2] / l]
}
