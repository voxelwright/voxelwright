// A car lying over is put back on its wheels (#1738, engine/page/flip-back.ts holds the roll). The ridden car is offered
// the flip after it has lain over 1.5 s (hold F, or the Flip button by touch); every other car does it by itself.
import { actions } from "../../../engine/page/actions.ts"
import { FLIP_HOLD, FlipWatch, type FlipStep } from "../../../engine/page/flip-back.ts"
import type { Living } from "../../../engine/page/living/types.ts"
import type { Thing } from "../../../engine/page/living/types.ts"
import type { LivingShared } from "./state.ts"

export interface LivingFlip {
  /** Reads the cars' poses and places a rolling one. Called once a frame, before the frame's own work. */
  frame(dt: number): void
  /** Whether the ridden car is offered the flip now. */
  readonly offered: boolean
  /** Lets go of every watch and the offer (the world was forgotten, or nobody rides). */
  reset(): void
}

export function createLivingFlip(ls: LivingShared, place: Living["place"]): LivingFlip {
  const watches = new Map<Thing, FlipWatch>()
  const solid = (x: number, y: number, z: number) => {
    const k = ls.o.kind?.(x, y, z) ?? 0
    // Air, water (5) and glass panes (11) do not stop a car.
    return k !== 0 && (k & 15) !== 5 && (k & 15) !== 11
  }
  let offered = false, cue: { remove(): void } | null = null
  let leaveHeld = 0, leaveWas = false

  const offer = (step: FlipStep | null) => {
    const on = !!step?.offer
    const btn = ls.flipBtn
    if (btn) { btn.hidden = !on; btn.dataset.state = step?.righting ? "righting" : step?.blocked ? "blocked" : "ready" }
    if (on === offered) return
    offered = on
    cue?.remove(); cue = null
    const thing = ls.riding
    if (on && thing && !ls.coarse.matches) {
      cue = ls.o.hud.cue(`Hold ${actions.glyph("vehicle")} to flip back`, () => {
        const p = ls.where(thing)
        return p && [p.at[0], p.at[1] + thing.size[1] / 2 + 4, p.at[2]]
      })
    }
  }

  return {
    get offered() { return offered },
    reset() { watches.clear(); offer(null); leaveHeld = 0; leaveWas = false },
    frame(dt) {
      const world = ls.o.world
      for (const thing of ls.things) {
        const driven = thing === ls.riding && ls.seatName === "driver"
        // In a shared world the one a player drives is theirs to flip, and the world does it (#2447).
        if (world && !driven) { watches.delete(thing); continue }
        const car = thing.alive && (thing.controls ?? "drive") === "drive" && thing.motor.feet.length > 0
        const at = car ? ls.where(thing) : null
        if (!at) { watches.delete(thing); continue }
        let w = watches.get(thing)
        if (!w) { w = new FlipWatch({ solid }); watches.set(thing, w) }
        const key = driven && actions.held(ls.o.input, "vehicle")
        const step = w.step(dt, { at: at.at, rot: at.rot, size: thing.size, front: thing.motor.front }, driven && (key || ls.held.flip), !driven)
        if (step.place && world) { if (thing.ref) void world.valet({ right: thing.ref }); watches.delete(thing) }
        else if (step.place) place(thing, step.place.at, step.place.rot)
        if (driven) {
          offer(step)
          // The key that gets off is the key that flips: a tap while it is offered still gets off, a hold flips.
          if (step.offer && !step.righting) {
            if (key) { leaveHeld += dt; leaveWas = true } else { if (leaveWas && leaveHeld < FLIP_HOLD) ls.once = "leave"; leaveHeld = 0; leaveWas = false }
          } else { leaveHeld = 0; leaveWas = false }
        }
      }
      if (!ls.riding && offered) offer(null)
      for (const thing of watches.keys()) if (!thing.alive) watches.delete(thing)
    },
  }
}
