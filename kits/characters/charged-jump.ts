// Opt-in local action (#2970). A separate button releases one ground jump.
// The motor owns speed, gravity and contact. No changes to shared rules.
import { AS_IT_IS, type Me } from '../../engine/page/person.ts'

const TAP = 0.12, FULL = 0.8 // seconds of simulated input
const HEIGHT = 60 // cells

/** One per local person. advance runs one synchronous controller frame with
 * ordinary input unchanged and returns its actual solver step count.
 * Cancel before clearing input on blur, pause, reset or a change of owner. */
export function createChargedJump(me: Me) {
  let seconds = 0, blocked = false
  let takingOff = false, pendingHeight: number | undefined
  function cancel() {
    seconds = 0
    blocked = true // wait for button up even if control returns mid-hold
    // A launch already sent to the solver still needs its takeoff guard.
  }

  /** Returns the target height in cells only on the frame a jump is accepted. */
  function step(held: boolean, dt: number, advance: () => number) {
    const y = me.feet?.at[1] ?? null
    const before = me.can
    let launched: number | undefined, height = pendingHeight
    pendingHeight = undefined
    // Match the page's 100 ms frame limit. Discard discontinuities.
    if (blocked || takingOff || !me.on || y === null || me.aloft || me.isDown || me.out || me.climbing || me.carEntryPose ||
        me.jet.on || me.swim.wet || me.can.fly || me.can.cling || me.can.down || !(dt > 0 && dt <= 0.1)) {
      seconds = 0
      blocked = held
    } else if (held) {
      seconds = Math.min(FULL, seconds + dt)
    }
    const release = !held && seconds > 0
    if (release) {
      const base = before.jump ?? AS_IT_IS.jump
      const fraction = (seconds - TAP) / (FULL - TAP)
      seconds = 0
      // Traversal sees the ordinary motor and keys. Only a free body gets
      // the launch, even when an automatic vault starts on this frame.
      me.requestGroundJump(() => {
        takingOff = true
        if (fraction > 0 && base > 0 && base < HEIGHT) {
          height = base + fraction * (HEIGHT - base)
          me.can = { ...before, jump: height }
        }
        launched = height ?? base
      })
    }

    // The walker latches the jump but reads the motor only when it steps.
    // Carry just the height across empty frames, never a second request.
    if (height !== undefined) me.can = { ...before, jump: height }
    try {
      if (advance() === 0) pendingHeight = height
      else if (takingOff) {
        // Suspension can still reach the floor during takeoff. A blocked
        // jump may never leave it, so rearm once a real step stops rising.
        const after = me.feet?.at[1]
        takingOff = !me.aloft && y !== null && after !== undefined && after > y
      }
      return launched
    } finally {
      if (release) me.requestGroundJump(null)
      if (height !== undefined) me.can = before
    }
  }

  return { step, cancel }
}
