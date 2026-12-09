// The face a wrecked car's engine smokes from (#958): of a look's faces, the one facing out of its nose nearest the
// deepest front dent (puffs.ts engineVent). It was found by looking over every face of the look, making an array for
// each that faced forward, each time a dent landed or a new look came: 2.6 to 7.6 ms of a frame on a ROG Ally in a
// chase. A look's faces never change in place (a new look is a new array), so the faces near its nose that face out
// of it are listed once for each look and nose, and each dent looks over those only.

type Point = [number, number, number]

/** A look's nose faces, five numbers each: along the nose (cells), across, up, the run's extra length, whether painted. */
const noses = new WeakMap<Uint32Array, Map<number, { readonly sizeFront: number; readonly list: Float64Array }>>()

/** The faces of `faces` facing out of the nose (`front` axis 0 or 2, `sign` ±1) within a quarter of the length of it. */
function noseFaces(faces: Uint32Array, size: readonly number[], front: number, sign: number, count?: { looked: number }): Float64Array {
  let byNose = noses.get(faces)
  if (!byNose) noses.set(faces, byNose = new Map())
  const key = front * 2 + (sign > 0 ? 1 : 0), had = byNose.get(key)
  if (had && had.sizeFront === size[front]) return had.list
  const nose = sign > 0 ? size[front] : 0, band = size[front] * 0.24
  const out: number[] = []
  for (let i = 0; i < faces.length; i += 2) {
    const start = faces[i], packed = faces[i + 1]
    const axis = (packed >>> 8) & 3, side = (packed >>> 10) & 1, kind = packed >>> 16
    if (axis !== front || side * 2 - 1 !== sign || (kind & 15) === 11) continue
    const x = (start & 1023) + 0.5, y = ((start >>> 10) & 1023) + 0.5, z = ((start >>> 20) & 1023) + 0.5
    const along = (front === 0 ? x : z) + (side - 0.5)
    if (Math.abs(along - nose) > band) continue
    out.push(along, front === 0 ? z : x, y, (packed & 255) - 1, kind & 128 ? 1 : 0)
  }
  if (count) count.looked += faces.length / 2
  const list = Float64Array.from(out)
  byNose.set(key, { sizeFront: size[front], list })
  return list
}

/**
 * The nose face nearest `beside` (across the car) and `hoodY` (up), painted faces counting `7 / cell` farther; `face`
 * when there is none. The same face, to the last bit, as the look over every face gave.
 */
export function ventFace(faces: Uint32Array, size: readonly number[], front: number, sign: number, beside: number, hoodY: number, cell: number,
  face: Point, count?: { looked: number }): Point {
  const list = noseFaces(faces, size, front, sign, count)
  const nose = sign > 0 ? size[front] : 0, across = 2 - front, paint = 7 / cell
  let best = Infinity, at = -1, bestAcross = 0
  for (let i = 0; i < list.length; i += 5) {
    const along = list[i], y = list[i + 2]
    let a = list[i + 1]
    a += Math.max(0, Math.min(list[i + 3], beside - a))
    const paintPenalty = list[i + 4] ? paint : 0
    const distance = (a - beside) ** 2 + 0.3 * (y - hoodY) ** 2 + (along - nose) ** 2 + paintPenalty ** 2
    if (distance < best) { best = distance; at = i; bestAcross = a }
  }
  if (count) count.looked += list.length / 5
  if (at < 0) return face
  const out: Point = [0, list[at + 2], 0]
  out[front] = list[at]
  out[across] = bestAcross
  return out
}
