// A fleet car's record from its file, for the checks that bring one into a real server's world.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { here } from '../kit.mjs'
import type { Model } from '../../page/street-api.ts'

/** A fleet car's record as a page asks for it (kits/vehicles/living/controller.ts `spawn`). */
export const folder = join(here, 'page', 'valet')
export const car = (model: string) => {
  const all = JSON.parse(readFileSync(join(folder, `${model}.json`), 'utf8')) as Model, m = { ...all, ...all.drive }, [w, h, d] = m.size
  const bytes = Buffer.from(m.body.runs, 'base64'), kinds = new Int32Array(w * h * d)
  for (let i = 0, at = 0; i < bytes.length;) {
    const leb = () => { let v = 0, shift = 1, b; do { b = bytes[i++]; v += (b & 127) * shift; shift *= 128 } while (b & 128); return v }
    const n = leb(), kind = m.body.palette[leb()]
    kinds.fill(kind, at, at += n)
  }
  const cells: number[] = []
  for (let y = 0; y < h; y++) for (let z = 0; z < d; z++) for (let x = 0; x < w; x++) {
    const k = kinds[x + w * (z + d * y)]
    if (!k) continue
    let x1 = x + 1
    while (x1 < w && kinds[x1 + w * (z + d * y)] === k) x1++
    cells.push(x, x1, y, z, k)
    x = x1 - 1
  }
  return { name: m.name ?? model, size: m.size, cells, controls: { scheme: 'drive' as const, motor: m.motor, ...(m.seats ? { seats: m.seats.slice(0, 8), size: m.size } : {}), ...(m.eye ? { eye: m.eye } : {}), husk: { id: model, paint: { color: [0.1, 0.2, 0.8] } } } }
}
