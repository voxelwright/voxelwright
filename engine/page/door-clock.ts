// The world's clock as a page behind a door keeps it (#2387). The host stamps "now" before the whole history goes down
// the line, so a page that set its clock by that stamp's arrival was slow by however long the history took: over a
// second on a clean line, fourteen with loss. The door's answer to a ping says the server's time when it answered, and
// that was about halfway between the asking and the answer. How far from halfway it can be is half the round trip, so
// the quickest of the last few is the one to go by.
//
// Everything here counts on the page's monotonic clock: setting the machine's own clock does not move the world's.

/** Answers kept: half a minute of them, at a ping every two seconds. */
const RECENT = 15
/** How fast the clock is brought to a better estimate: 100 ms for each second, so it never stops or goes back. */
const SLEW = 0.1
/** Further off than this it is set at once, ms: brought round it would be wrong for longer than anyone would wait. */
const FAR_OFF = 1000
/** With nothing heard for this long the page was asleep, ms: nobody was watching, so it is set. */
const ASLEEP = 6000
/** Two answers may disagree by this much more than their round trips allow, ms: the server's time is in whole ones, and clocks drift. */
const SLACK = 20

export interface DoorClock {
  /** An answer to a ping: when it was sent and heard (the page's monotonic clock) and what the server's clock said between, all ms. */
  heard(sent: number, server: number, got: number): void
  /** The server's time now, ms, or null while no answer has said it. */
  now(): number | null
}

export function doorClock(mono: () => number = () => performance.now()): DoorClock {
  /** The last answers: how far the server's clock is ahead of the page's by each, and its round trip. */
  let recent: { ahead: number; trip: number }[] = []
  /** What is shown, as of `at`, and what it is being brought to. */
  let ahead: number | null = null, target = 0, at = 0, last = 0
  const shown = (t: number): number | null => {
    if (ahead === null) return null
    const most = Math.max(0, t - at) * SLEW
    ahead += Math.max(-most, Math.min(most, target - ahead))
    at = t
    return ahead
  }
  return {
    heard(sent, server, got) {
      const trip = got - sent
      // What a host says is data: a time no Date can hold, or an answer from before its question, is not one.
      if (!(trip >= 0) || !(Math.abs(server) <= 8.64e15)) return
      const one = { ahead: server - (sent + got) / 2, trip }
      const best = () => recent.reduce((a, b) => (b.trip < a.trip ? b : a))
      // Both cannot be right: one of the two clocks was set, or this one stood still while the machine slept. What was
      // measured before is of no use.
      if (recent.length) { const b = best(); if (Math.abs(one.ahead - b.ahead) > (one.trip + b.trip) / 2 + SLACK) recent = [] }
      // (The newest first: of two as quick, the newer is the better.)
      recent = [one, ...recent].slice(0, RECENT)
      const slept = got - last > ASLEEP
      shown(got)
      target = best().ahead
      if (ahead === null || slept || Math.abs(target - ahead) > FAR_OFF) { ahead = target; at = got }
      last = got
    },
    now: () => { const t = mono(), a = shown(t); return a === null ? null : t + a },
  }
}
