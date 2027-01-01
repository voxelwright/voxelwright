// Opt-in local action (#2970). A separate button releases one ground jump.
// This only measures the hold and asks. The person owns the jump from there:
// its height, its takeoff and what ends them. No changes to shared rules.
import { AS_IT_IS, type Me } from '../../engine/page/person.ts'

const TAP = 0.12, FULL = 0.8 // seconds of simulated input
const HEIGHT = 60 // cells

/** One per local person. advance runs one synchronous controller frame with
 * ordinary input unchanged.
 * Cancel before clearing input on blur, pause, reset or a change of owner. */
export function createChargedJump(me: Me) {
  let seconds = 0, down = false, blocked = false
  function cancel() {
    seconds = 0
    blocked = down // a button still down waits for up, even if control returns mid-hold
  }

  /** Returns the target height in cells only on the frame a jump is accepted. */
  function step(held: boolean, dt: number, advance: () => unknown) {
    down = held
    // Match the page's 100 ms frame limit. Discard discontinuities.
    if (blocked || !me.on || !me.feet || me.aloft || me.isDown || me.out || me.climbing || me.carEntryPose ||
        me.jet.on || me.swim.wet || me.can.fly || me.can.cling || me.can.down || !(dt > 0 && dt <= 0.1)) {
      seconds = 0
      blocked = held
    } else if (held) seconds = Math.min(FULL, seconds + dt)

    let launched: number | undefined
    if (!held && seconds > 0) {
      const base = me.can.jump ?? AS_IT_IS.jump
      const charge = Math.max(0, (seconds - TAP) / (FULL - TAP))
      const height = base > 0 && base < HEIGHT ? base + charge * (HEIGHT - base) : base
      seconds = 0
      me.requestGroundJump(height, () => { launched = height })
    }
    try {
      advance()
    } finally {
      me.requestGroundJump(null) // for this frame only, even if none ran
    }
    return launched
  }

  return { step, cancel }
}
