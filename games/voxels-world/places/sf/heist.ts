// The Marconi heist (#2359): near the Marconi store its boss calls and asks the player to steal the gold car out of the
// showroom window (showroom.ts) and bring it to Mack's bay at Avenue Body Shop. This file decides, and touches nothing:
// when the call comes, what each step asks for, every way the job ends, what it pays and what the boss says.
// features/heist.ts tells it what is going on and does what it asks for; heist-ui.ts shows it. Solo play only.
//
//   idle ── near the store a few seconds, nothing else going on ──▶ offered ── I'm in ──▶ steal ── at its wheel ──▶ deliver
//                                                                   offered or idle ── at its wheel ───────────────▶ deliver
//   offered ── not now ──▶ idle, and quiet for a while             steal ── far away for a while ──▶ offered
//   steal, deliver ── call it off, start a race, or a door closed for good ──▶ idle, and quiet for a while
//   steal ── arrested or killed ──▶ steal (nothing is lost yet: the car still stands in the window)
//   deliver ── in the bay with no police after them ──▶ paid, idle, and quiet for longer
//   deliver ── arrested, killed, car wrecked, car left behind ──▶ offered (another try needs no second call)
//   any ── world reset ──▶ idle
//
// Every clock runs on the page's `dt`, so none runs while the game is paused. Units: metres, seconds, dollars.
// Strictly erasable TypeScript.
import { SHOWROOM_FRONT } from './auto-stores.ts'
import { DELIVERY_GARAGE, GARAGES } from './garages.ts'
import type { Respray } from '../../../../engine/page/paint.ts'

/** Who calls (the owner's name for them, 2026-12-22). */
export const BOSS = { name: 'Xelon Muxx', firm: 'Marconi', role: 'CEO of Marconi' } as const
/** The car: a Marconi 3 in brushed gold on bronze wheels. */
export const GOLD = { name: 'gold Marconi', model: 'saloon', paint: { colour: '#d4a637', finish: 3 } satisfies Respray } as const
/** Where it goes: Mack's garage, 1.8 km down Van Ness. */
export const DROP = GARAGES.find((g) => g.id === DELIVERY_GARAGE)!

/**
 * How near the store the call comes and how long after (metres, seconds: two blocks off, and long enough that driving by
 * at speed does not ring), and how far away the player must have been before it rings again.
 */
export const RING_NEAR = 160, RING_AFTER_S = 3, REARM_FAR = 260
/** Quiet after `not now`, after calling it off, and after a job is paid (seconds). */
export const QUIET_S = { declined: 240, quit: 60, paid: 600 } as const
/** A job taken on and walked away from: this far for this long and it goes back to being an offer. */
export const WANDER_FAR = 800, WANDER_S = 60
/** The gold car left on the way: this long out of it, or this far from it, and the job is lost (its owner's people find it). */
export const LEFT_S = 60, LEFT_FAR = 150
/**
 * What it pays: as much as a Marconi 3 costs (auto-stores.ts), which is 40 to 120 deliveries. Damage takes up to half,
 * and a respray a little more, so the worst that arrives still pays more than the police cost.
 */
export const PAY = { whole: 1200, dents: 600, respray: 150 } as const
/** The pay for the car as it arrives: `damage` 0 (untouched) to 1, and whether a garage painted it or hid it from the police. To ten dollars. */
export const payFor = (damage: number, worked: boolean): number =>
  Math.round((PAY.whole - PAY.dents * Math.max(0, Math.min(1, damage)) - (worked ? PAY.respray : 0)) / 10) * 10

export type Stage = 'idle' | 'offered' | 'steal' | 'deliver'
export type Lost = 'busted' | 'dead' | 'wrecked' | 'left'
export type Ended = 'paid' | 'declined' | 'quit' | 'wandered' | 'reset' | Lost

const dollars = (n: number) => `$${n.toLocaleString('en-US')}`
/** What the boss says. Plain words, to be rewritten freely: nothing reads them but the player. */
export const SAYS = {
  offer: [
    `Hi. ${BOSS.name}. I run ${BOSS.firm}. Yes, that ${BOSS.firm}.`,
    'The gold car in the window on Van Ness is mine. The board says it stays on display, so I’m not allowed to drive it.',
    `Steal it for me. Go straight out through the glass and take it to Mack at ${DROP.name}. ${dollars(PAY.whole)}, less whatever you dent.`,
  ],
  again: [
    'It’s back in the window. The insurance paid, so the board thinks it did something clever.',
    `Same car, same glass, same Mack. ${dollars(PAY.whole)}, less whatever you dent.`,
  ],
  steal: 'Good. The keys are in it. Don’t bother with the door.',
  uninvited: `Is that my car leaving through the window? Perfect, I was about to call. Take it to Mack at ${DROP.name}. ${dollars(PAY.whole)}, less whatever you dent.`,
  taken: 'That’s the one. Ignore the alarm, I pay for it monthly. Now put the car through the window and get it to Mack.',
  back: 'Is that my car again? Good. Mack’s still waiting.',
  declined: 'Shame. It’ll still be in the window.',
  quit: 'Fine. I’ll steal my own car.',
  busted: 'The police brought it back. The board clapped. Try again when you’re out.',
  dead: 'They wheeled it back in without you. The job’s still open.',
  wrecked: 'That was a one of one. Now it’s none of one. I’ll have them build another. Try again.',
  left: 'You left it on the street? Somebody returned it. Nobody returns things in this city. Try again.',
  clean: (pay: number) => `Not a scratch. ${dollars(pay)}. You were never here, and neither was I.`,
  dented: (pay: number) => `It had fewer dents behind the glass. ${dollars(pay)}.`,
  resprayed: (pay: number) => `You painted it. It was gold. That was the whole point of it. ${dollars(pay)}.`,
  hidden: (pay: number) => `A garage had to hide it from the police, and garages charge. ${dollars(pay)}.`,
} as const
/** The most damage that still counts as not a scratch: the glass alone leaves less. */
export const CLEAN = 0.1

export interface Goal { title: string; sub: string }
/** What the player can answer in Messages. */
export type Answer = 'accept' | 'decline' | 'quit'
export interface Line { from: 'boss' | 'you'; text: string }

/** What is going on, each frame. */
export interface Seen {
  /** Where the player is (metres), or null while there is no one to call (the first view, a reset). */
  player: { x: number; z: number } | null
  /** Why no job can start now, in words, or ''. */
  busy: string
  /** A delivery or a courier shift is on: a car taken meanwhile is only a stolen car until it is over. */
  shift: boolean
  /** The gold car: standing in its showroom, at the wheel, still a car (not wrecked and not gone), how far from the player (metres), its damage 0 to 1, whether it was painted over, whether a garage's work lost the police, whether it is in Mack's bay. `again`: it was out already, from a try that was lost. */
  onShow: boolean
  driving: boolean
  again: boolean
  whole: boolean
  away: number
  damage: number
  resprayed: boolean
  hidden: boolean
  delivered: boolean
  stars: number
  /** The player was arrested or killed. */
  caught: 'busted' | 'dead' | null
  /** They started a race, which has the wheel now. */
  raced: boolean
  /** The job has nowhere to go: Mack's, or the showroom while the car is still to be taken, is closed (#2580). */
  shut?: boolean
}

export interface HeistHost {
  /** The phone rings with the offer. */
  ring(): void
  /** The gold car has been taken: the job is on. */
  taken(): void
  /** A route on the map to the showroom or to Mack, or none. */
  route(to: 'showroom' | 'drop' | null): void
  /** The job is done: the money, and the car changes hands. */
  pay(dollars: number): void
  /** The boss writes: shown as it comes. */
  says(text: string): void
  ended(how: Ended): void
}

export interface Heist {
  readonly stage: Stage
  readonly goal: Goal | null
  readonly lines: readonly Line[]
  readonly answers: readonly Answer[]
  /** Seconds until the store's boss may call again. */
  readonly quiet: number
  tick(dt: number, seen: Seen): void
  /** Takes the job; else why not, in words. */
  accept(): string
  decline(): void
  /** Calls off a job that is on. */
  quit(): void
  reset(): void
}

const fromStore = (p: { x: number; z: number }) => Math.hypot(p.x - SHOWROOM_FRONT.x, p.z - SHOWROOM_FRONT.z)

export function heist(host: HeistHost): Heist {
  let stage: Stage = 'idle', goal: Goal | null = null, busy = '', quiet = 0, near = 0, far = 0, out = 0
  /** The player has been away from the store since the last call, so it may ring as they come back. True at first: a new player who starts nearby is called. */
  let armed = true
  let lines: Line[] = []
  /** Whether a job has been paid: the boss does not introduce themself twice. */
  let met = false
  const add = (from: Line['from'], ...text: readonly string[]) => { lines = [...lines, ...text.map((t) => ({ from, text: t }))] }
  const boss = (text: string) => { add('boss', text); host.says(text) }
  const you = (text: string) => add('you', text)
  const go = (s: Stage) => { stage = s; near = far = out = 0; if (s === 'idle' || s === 'offered') goal = null }
  const rest = (seconds: number) => { quiet = seconds; armed = false; go('idle') }

  const take = (line: string) => {
    go('deliver')
    goal = { title: 'Deliver the gold Marconi', sub: `To Mack at ${DROP.name}` }
    host.taken()
    boss(line)
    host.route('drop')
  }
  const lose = (how: Lost) => {
    go('offered')
    host.route(null)
    boss(SAYS[how])
    host.ended(how)
  }
  const stop = () => {
    rest(QUIET_S.quit)
    host.route(null)
    boss(SAYS.quit)
    host.ended('quit')
  }
  const deliver = (dt: number, s: Seen) => {
    if (s.caught) return lose(s.caught)
    if (!s.whole) return lose('wrecked')
    if (s.raced || s.shut) return stop()
    if (!s.driving) {
      out += dt
      if (out >= LEFT_S || s.away > LEFT_FAR) return lose('left')
      goal = { title: 'Get back in the gold Marconi', sub: `${Math.ceil(LEFT_S - out)} s before somebody returns it` }
      return
    }
    out = 0
    if (s.stars > 0) { goal = { title: 'Lose the police', sub: 'Or let Mack respray it, for less pay' }; return }
    goal = { title: 'Deliver the gold Marconi', sub: `To Mack at ${DROP.name}` }
    if (!s.delivered) return
    const pay = payFor(s.damage, s.resprayed || s.hidden)
    met = true
    rest(QUIET_S.paid)
    host.route(null)
    host.pay(pay)
    boss(s.resprayed ? SAYS.resprayed(pay) : s.hidden ? SAYS.hidden(pay) : s.damage <= CLEAN ? SAYS.clean(pay) : SAYS.dented(pay))
    host.ended('paid')
  }

  return {
    get stage() { return stage },
    get goal() { return goal },
    get lines() { return lines },
    get answers(): readonly Answer[] { return stage === 'offered' ? ['accept', 'decline'] : stage === 'idle' ? [] : ['quit'] },
    get quiet() { return quiet },
    tick(dt, s) {
      busy = s.busy
      if (!s.player) return
      quiet = Math.max(0, quiet - dt)
      if (stage === 'deliver') return deliver(dt, s)
      if (stage === 'steal' && (s.raced || s.shut)) return stop()
      // (Whoever gets in it has taken the job, asked or not, once nothing else has the player.)
      if (s.driving && s.whole && !s.shift && !s.raced && !s.shut && !s.caught) return take(s.again ? SAYS.back : stage === 'idle' ? SAYS.uninvited : SAYS.taken)
      const d = fromStore(s.player)
      if (d > REARM_FAR) armed = true
      if (stage === 'steal') {
        far = d > WANDER_FAR ? far + dt : 0
        if (far >= WANDER_S) { go('offered'); host.route(null); host.ended('wandered') }
      } else if (stage === 'idle') {
        near = armed && quiet <= 0 && s.onShow && !s.busy && !s.stars && d < RING_NEAR ? near + dt : 0
        if (near < RING_AFTER_S) return
        armed = false
        go('offered')
        add('boss', ...(met ? SAYS.again : SAYS.offer))
        host.ring()
      }
    },
    accept() {
      if (stage !== 'offered') return ''
      if (busy) return busy
      you('I’m in.')
      go('steal')
      goal = { title: 'Steal the gold Marconi', sub: 'Marconi showroom, Van Ness Avenue' }
      boss(SAYS.steal)
      host.route('showroom')
      return ''
    },
    decline() {
      if (stage !== 'offered') return
      you('Not now.')
      rest(QUIET_S.declined)
      boss(SAYS.declined)
      host.ended('declined')
    },
    quit() {
      if (stage !== 'steal' && stage !== 'deliver') return
      you('I’m out.')
      stop()
    },
    reset() {
      const was = stage
      go('idle')
      quiet = 0
      armed = true
      met = false
      lines = []
      if (was === 'steal' || was === 'deliver') host.route(null)
      if (was !== 'idle') host.ended('reset')
    },
  }
}
