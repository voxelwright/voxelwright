// A car at one speed goes on at one speed in the picture, as far from the world's corner as San Francisco is (#2590).
// The mover told where bodies are in 32 bits, which half a million cells out go in steps of 3 to 6 mm. The page draws a
// car on from the last two places it was told, so what was 1 to 3 % of a step's way came out as a shake of the car, and of
// the eye behind it, of a centimetre a frame. The picture's own places now come with what those bits leave out.
//
//   node test/even-car.mjs
import { ASPHALT, createLab, loadCar, openCore, PAD_Y } from './lib/drive-lab.mjs'
import { createToldScratch, extrapolatePose, readInto } from '../page/told.ts'

const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }
const module = openCore()

/** The most the drawn way of a car on a straight road changes from one frame to the next, as a part of a frame's way. */
function unevenness(at, frame) {
  const lab = createLab(module, [[at[0] - 200, at[0] + 20000, PAD_Y - 2, PAD_Y, at[2] - 200, at[2] + 200, ASPHALT]]), id = lab.spawn(loadCar('hoshi_wrt'), [at[0], PAD_Y + 3, at[2]])
  lab.settle(id)
  for (let i = 0; i < 1500 && lab.get(id).speed < 220; i++) lab.step(id, 1)
  const pools = [createToldScratch(), createToldScratch()], ways = [], out = [0, 0, 0], turn = [0, 0, 0, 1]
  let from = null, last = null
  for (let i = 0; i < 90; i++) {
    lab.drive(id, 0.3)
    lab.advance(frame)
    const { core } = lab, start = core.bodies_draw_moves(), n = 2 + new Uint32Array(core.memory.buffer, start, 2)[1]
    const to = readInto(new Uint32Array(core.memory.buffer, start, n).slice(), pools[i & 1]).moves.find((m) => m.id === id)
    // The page's frame comes half a frame after the answer.
    if (from && extrapolatePose(from.pos, from.rot, to.pos, to.rot, frame / 2, core.bodies_last_pose_dt(), out, turn)) {
      if (last) ways.push(Math.hypot(out[0] - last[0], out[2] - last[2]))
      last = [...out]
    }
    from = to
  }
  return { most: Math.max(...ways.slice(1).map((w, i) => Math.abs(w - ways[i]) / w)), way: ways.at(-1) }
}

for (const [where, at] of [['by the corner of the world', [1000, 0, 4000]], ['as far out as Clay St', [450000, 0, 4000]]]) {
  for (const fps of [165, 82.5, 55]) {
    const { most, way } = unevenness(at, 1 / fps)
    check(way > 1 && most < 0.006, `${where} at ${fps} frames a second a car that goes ${(way / 10).toFixed(2)} m a frame is drawn that far each time, to ${(most * 100).toFixed(2)} % (${(most * way * 100).toFixed(1)} mm)`)
  }
}
if (failures.length) { console.error(`even-car: ${failures.length} failed`); process.exit(1) }
console.log('even-car: ok')
