// Opt-in local action (#2970). Hold on foot, then send one ordinary jump
// press on release. A quick tap keeps the motor untouched. Longer holds
// raise the target to two storeys in under a second. The motor owns speed,
// gravity and contact. No world edits or changes to shared rules.
import { AS_IT_IS, type Me } from '../../engine/page/person.ts'

const TAP = 0.12, FULL = 0.8 // seconds of simulated input
const HEIGHT = 60 // cells

/** One per local person. Consume the raw jump input here. advance runs one
 * synchronous controller frame and returns its actual solver step count.
 * Cancel before clearing input on blur, pause, reset or a change of owner. */
export function createChargedJump(me: Me) {
  let seconds = 0, blocked = false
  let takingOff = false, pendingHeight: number | undefined
  function cancel() {
    seconds = 0
    blocked = true // wait for button up even if control returns mid-hold
    // A launch already sent to the solver still needs its takeoff guard.
  }

  function step(held: boolean, dt: number, advance: (jump: boolean) => number) {
    const y = me.feet?.at[1] ?? null
    let press = false, height = pendingHeight
    pendingHeight = undefined
    // Match the page's 100 ms frame limit. Discard discontinuities.
    if (blocked || takingOff || !me.on || y === null || me.aloft || me.isDown || me.out || me.climbing || me.carEntryPose ||
        me.jet.on || me.swim.wet || me.can.fly || me.can.cling || me.can.down || !(dt > 0 && dt <= 0.1)) {
      seconds = 0
      blocked = held
    } else if (held) {
      seconds = Math.min(FULL, seconds + dt)
    } else if (seconds) {
      press = true
      takingOff = true
      const base = me.can.jump ?? AS_IT_IS.jump
      if (seconds > TAP && base > 0 && base < HEIGHT) {
        const fraction = (seconds - TAP) / (FULL - TAP)
        height = base + fraction * (HEIGHT - base)
      }
      seconds = 0
    }

    // The walker latches the press but reads the motor only when it steps.
    // Carry just the height across empty frames, never a second press.
    const before = me.can
    if (height !== undefined) me.can = { ...before, jump: height }
    try {
      if (advance(press) === 0) pendingHeight = height
      else if (takingOff) {
        // Suspension can still reach the floor during takeoff. A blocked
        // jump may never leave it, so rearm once a real step stops rising.
        const after = me.feet?.at[1]
        takingOff = !me.aloft && y !== null && after !== undefined && after > y
      }
    } finally {
      if (height !== undefined) me.can = before
    }
  }

  return { step, cancel }
}
