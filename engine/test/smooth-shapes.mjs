// Shapes for test/smooth-cars.mjs to mesh twice, by fine.ts alone and by the core: a hollow dome, a hood, a block with a
// slot and a fin, and the default fine car.
import { fineCar } from '../page/living.ts'

export function shapes() {
  const all = []
  {
    const R = 22, w = 2 * R + 6, h = R + 6, d = w, cells = new Uint16Array(w * h * d), c = [w / 2, 2, d / 2]
    for (let y = 0; y < h; y++) for (let z = 0; z < d; z++) for (let x = 0; x < w; x++) {
      const r = Math.hypot(x + 0.5 - c[0], y + 0.5 - c[1], z + 0.5 - c[2])
      if ((y >= 2 && r <= R && r > R - 2) || (y < 2 && r <= R)) cells[(y * d + z) * w + x] = 12
    }
    all.push([cells, [w, h, d]])
  }
  {
    const w = 60, h = 24, d = 24, cells = new Uint16Array(w * h * d)
    for (let y = 0; y < h; y++) for (let z = 0; z < d; z++) for (let x = 0; x < w; x++) if (y < 4 + Math.floor(x / 3) - Math.floor(Math.abs(z - 12) / 4)) cells[(y * d + z) * w + x] = 12
    all.push([cells, [w, h, d]])
  }
  {
    const w = 40, h = 30, d = 40, cells = new Uint16Array(w * h * d)
    for (let y = 0; y < h; y++) for (let z = 4; z < 36; z++) for (let x = 4; x < 36; x++) if ((y < 12 && !(Math.abs(x - 10) <= 1 && y >= 6)) || (x === 20 && y < 24) || (x >= 28 && x <= 29 && y < 20)) cells[(y * d + z) * w + x] = 12
    all.push([cells, [w, h, d]])
  }
  const car = fineCar([0, 0, 0]).fine[0]
  all.push([car.cells, car.size])
  return all
}
