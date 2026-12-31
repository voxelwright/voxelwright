// Opt-in local action (#2970). Hold on foot, then send one ordinary jump
// press on release. A quick tap keeps the motor untouched. Longer holds
// raise the target to two storeys in under a second. The motor owns speed,
// gravity and contact. No world edits or changes to shared rules.
import { AS_IT_IS, type Me } from '../../engine/page/person.ts'

const TAP = 0.12, FULL = 0.8 // seconds of simulated input
const HEIGHT = 60 // cells

/** One per local person. Consume the raw jump input here. advance must run
 * one synchronous controller + solver step with the supplied jump button.
 * Cancel before clearing input on blur, pause, reset or a change of owner. */
export function createChargedJump(me: Me) {
  let seconds = 0, blocked = false
  let leavingY: number | null = null
  function cancel() {
    seconds = 0
    blocked = true // wait for button up even if control returns mid-hold
    // A launch already sent to the solver still needs its takeoff guard.
  }

  function step(held: boolean, dt: number, advance: (jump: boolean) => void) {
    const y = me.feet?.at[1] ?? null
    // Suspension can still reach the floor for several steps after a
    // launch. Ignore re-presses until airborne or no longer rising
    // (a blocked jump may never lose contact with the floor).
    const rising = y !== null && leavingY !== null && y > leavingY
    leavingY = rising ? y : null

    // Match the page's 100 ms frame limit. Discard discontinuities.
    if (blocked || rising || !me.on || y === null || me.aloft || me.isDown || me.out || me.climbing || me.carEntryPose ||
        me.jet.on || me.swim.wet || me.can.fly || me.can.cling || me.can.down || !(dt > 0 && dt <= 0.1)) {
      seconds = 0
      blocked = held
      return advance(false)
    }
    if (held) {
      seconds = Math.min(FULL, seconds + dt)
      return advance(false)
    }
    if (!seconds) return advance(false)

    const duration = seconds
    seconds = 0
    leavingY = y
    const before = me.can, base = before.jump ?? AS_IT_IS.jump
    if (duration <= TAP || base <= 0 || base >= HEIGHT) return advance(true)

    const fraction = (duration - TAP) / (FULL - TAP)
    me.can = { ...before, jump: base + fraction * (HEIGHT - base) }
    try {
      advance(true)
    } finally {
      me.can = before
    }
  }

  return { step, cancel }
}
