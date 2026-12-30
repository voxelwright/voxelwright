// @ts-nocheck
// What a workbench run's manifest must say about how its shots were pinned (#584), read from `manifest.json` by
// sf/workbench.ts at the end of every run and by test/workbench-determinism.mjs. A frame that depends on when or
// where it was taken (a strobe caught on or off, a seat view framed by whatever lens the page had) cannot be judged,
// so a manifest that does not say how each was pinned is a fault of the run, not of the car.
import { SEAT_FOV, strobeLights } from '../page/workbench-camera.ts'
import { NIGHT_VARIANT } from './gates/night-shots.ts'
import { strobeColours } from './gates/night-spill.ts'

const finite = (v) => typeof v === 'number' && Number.isFinite(v)

/** What is wrong with a manifest's pins for car `id`: one line each, none when every shot was taken the same way anywhere. */
export function capturePinProblems(manifest, { id }) {
  const shots = Array.isArray(manifest?.shots) ? manifest.shots : []
  const problems: string[] = []
  const colours = strobeColours(id)
  for (const shot of shots) {
    if (colours.length && !(Number.isInteger(shot.strobe?.mask) && typeof shot.strobe?.phase === 'string')) problems.push(`${shot.name}: no strobe phase pinned (${colours.join(' and ')} strobes flash on a clock)`)
    if (shot.preset === 'seat') {
      const c = shot.camera
      if (!c || !['x', 'y', 'z', 'yaw', 'pitch', 'fov'].every((k) => finite(c[k]))) problems.push(`${shot.name}: no camera pose recorded for the seat shot`)
      else if (c.fov !== SEAT_FOV) problems.push(`${shot.name}: seat lens ${c.fov}, pinned ${SEAT_FOV} (it follows the last shot's)`)
      if (shot.seatSettled === false) problems.push(`${shot.name}: the seat eye was still moving when the frame was taken`)
    }
  }
  // A livery car's run must have each strobe colour lit somewhere, or its strobe gate has nothing to read.
  if (colours.length && shots.some((s) => s.variant === NIGHT_VARIANT[id])) {
    for (const colour of colours) if (!shots.some((s) => s.variant === NIGHT_VARIANT[id] && Number.isInteger(s.strobe?.mask) && strobeLights(s.strobe.mask, colour))) problems.push(`no livery shot with the ${colour} strobe pinned lit`)
  }
  return problems
}
