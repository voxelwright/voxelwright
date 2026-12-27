// The lights built into the halls and stairs of a survey building with rooms (#2580, core/src/bay/hall_lamps.rs). They are
// cells and glow as such, but a closed stair gets no daylight, and the glow of a few cells lights nothing round them by day
// (gi-world.ts) nor at all without GI. So those by somebody's own eye are told to the local lights as well, as the lamps of a
// house made whole are (landmark-lamps.ts). The core says which are there, whole and on that floor.
//
// Each stands in a wall and lights only the side it looks to. Only the highest quality tests a wall between a light and what
// it falls on, and not a near one. So the core tells few of them, with a short reach.
import { LIGHT_EXTRA, type LocalLightSink } from './lights.ts'
import { wasmView } from './wasm.ts'

export interface HallCore {
  readonly memory?: WebAssembly.Memory
  bay_hall_lamps?(x: number, y: number, z: number): number
  bay_hall_lamps_ptr?(): number
}

/** The most the core tells, and the words of each: place, way it looks (x, z), reach, how much of it is whole. */
const MOST = 8, WORDS = 7
/** How often the core is asked, and how long one takes to come on or go out, ms. */
const ASK = 100, EASE = 250
/** An eye that moved further than this between two frames did not walk, cells. */
const JUMP = 100
/** Its strength, how much of that more by night, and how near somebody has to be, cells (as a room's lamp). */
const POWER = 1.5, NIGHT = 1.35, NEAR = 90, FAR = 130
const COOL = [1, 0.93, 0.8] as const

interface Lamp { at: Float32Array; whole: number; level: number }

export interface HallLamps {
  lights(core: HallCore, sink: Pick<LocalLightSink, 'dark' | 'eyeX' | 'eyeY' | 'eyeZ' | 'addSpot'>, now?: number): void
}

export function createHallLamps(): HallLamps {
  const lamps = new Map<string, Lamp>()
  let asked = -Infinity, last = 0, ex = 0, ey = 0, ez = 0
  return {
    lights(core, sink, now = performance.now()) {
      if (!core.bay_hall_lamps || !core.bay_hall_lamps_ptr || !core.memory) return lamps.clear()
      const { eyeX, eyeY, eyeZ } = sink
      const jumped = Math.hypot(eyeX - ex, eyeY - ey, eyeZ - ez) > JUMP
      if (jumped) lamps.clear()
      ex = eyeX; ey = eyeY; ez = eyeZ
      if (jumped || now - asked >= ASK || now < asked) {
        asked = now
        for (const lamp of lamps.values()) lamp.whole = 0
        const n = Math.min(MOST, core.bay_hall_lamps(eyeX, eyeY, eyeZ))
        if (n > 0) {
          const told = wasmView(Float32Array, core.memory, core.bay_hall_lamps_ptr(), n * WORDS)
          for (let i = 0; i < n; i++) {
            const at = told.slice(i * WORDS, (i + 1) * WORDS), key = `${at[0]},${at[1]},${at[2]}`
            const lamp = lamps.get(key)
            if (lamp) { lamp.at = at; lamp.whole = at[6] }
            else lamps.set(key, { at, whole: at[6], level: jumped ? at[6] : 0 })
          }
        }
      }
      const step = Math.min(1, Math.max(0, now - last) / EASE)
      last = now
      let shown = 0
      // Those that are told now, then those still going out, and never more than the core tells.
      for (const lit of [true, false]) for (const [key, lamp] of lamps) {
        if (lamp.whole > 0 !== lit) continue
        lamp.level += Math.max(-step, Math.min(step, lamp.whole - lamp.level))
        if (!lit && (lamp.level <= 0 || shown >= MOST)) { lamps.delete(key); continue }
        shown++
        const [x, y, z, nx, nz, reach] = lamp.at
        const near = Math.min(1, (FAR - Math.hypot(x - eyeX, y - eyeY, z - eyeZ)) / (FAR - NEAR))
        const power = POWER * (1 + (NIGHT - 1) * Math.min(1, sink.dark)) * near * lamp.level
        if (power <= 0) continue
        sink.addSpot(x, y, z, nx, 0, nz, COOL[0] * power, COOL[1] * power, COOL[2] * power, reach, reach / 3, 0, 0.3, 0, 1, 0.5, 40, LIGHT_EXTRA, true)
      }
    },
  }
}

/** The page's own. */
export const hallLamps = createHallLamps()
