// One radio for everyone in a car (#2447). The driver's page says what its set plays when that changes and someone rides
// along; a passenger's page plays the same station and track from the same moment, by the clock every page of a world shares.
import type { Aboard, CarRadio, Link } from "../link.ts"
import type { Radio } from "./radio.ts"

/** How often a page looks (seconds), and how far two sets may drift before one is put right (ms). */
const LOOK = 0.5, DRIFT = 1500

const same = (a: CarRadio | null, b: CarRadio | null) => a === b || (!!a && !!b && a.station === b.station && (a.station === 'off' || (a.track === b.track && Math.abs(a.from - b.from) < DRIFT)))

type Set = Pick<Radio, 'playing' | 'follow'>

export function createCarRadio(world: Pick<Link, 'clock' | 'radio'>, radio: () => Set | null | undefined) {
  let said: CarRadio | null = null, heard: CarRadio | null = null, following = false, wait = 0, car = ''
  const stop = () => { said = heard = null; wait = 0; if (following) radio()?.follow(null); following = false }
  return {
    /** Each frame in a shared car: its id, whether this page's person drives it, and who else is in it. */
    frame(id: string, driving: boolean, others: () => readonly Aboard[], dt: number) {
      if (id !== car) { stop(); car = id }
      if ((wait -= dt) > 0) return
      wait = LOOK
      const set = radio(), now = world.clock() * 1000
      if (!set) return
      const all = others()
      if (driving) {
        if (following) { stop(); wait = LOOK }
        if (!all.length) { said = null; return }
        const on = set.playing()
        const next = on && { station: on.station, track: on.track, from: Math.round(now - on.sec * 1000) }
        if (!next || same(said, next)) return
        said = next
        world.radio(id, next)
        return
      }
      said = null
      const theirs = all.find((p) => p.seat === 'driver')?.radio ?? null
      // (With the wheel empty the set plays on. What a passenger tunes in themselves stays until the driver's changes.)
      if (!theirs || same(heard, theirs)) return
      heard = theirs; following = true
      set.follow({ station: theirs.station, track: theirs.track, sec: Math.max(0, (now - theirs.from) / 1000) })
    },
    /** Out of the car: this player's own choice again. */
    stop() { stop(); car = '' },
  }
}
