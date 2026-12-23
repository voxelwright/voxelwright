// Passive mode as this page's person has it (#2447): what they chose, kept for the next visit, and what the world last
// answered (rules/passive.mjs is the judge). One switch for the quick menu, Settings and whatever draws it. There is none
// outside a shared world, nor in one whose server is too old to know of it: then no page shows a row for it.
import type { PassiveAnswer } from './link.ts'

/** `waiting`: chosen, and refused for now; `ending`: left, and still so for a moment. */
export type PassiveState = 'off' | 'waiting' | 'on' | 'ending'
export interface PassiveSwitch {
  readonly state: PassiveState
  /** Whole seconds until it may come on (`waiting`) or is over (`ending`), else 0. */
  readonly seconds: number
  /** Whether players can hurt this page's person, and they players. */
  readonly passive: boolean
  set(on: boolean): void
  /** They come back from the hospital: safe there for a moment, passive or not. */
  back(): void
  /** What the world tells everyone of this page's person: 1 passive, 2 while it ends, 0 not. Where that is not what this says, for longer than an answer takes, it asks again. */
  told(is: number): void
  /** Called every frame, or as often as there is one. */
  step(): void
}
const KEY = 'village.passive'
/** While it is on it is asked for again this often (ms): a server that started again, or another world, knows nothing of it. */
const AGAIN = 5000
/** How long the world may say another thing than the switch before it is asked (ms). */
const DIFFERS = 1000
export const PASSIVE_WORDS = {
  on: "Passive: players can't hurt you, and you can't hurt them.",
  fight: (s: number) => `You were just in a fight. Passive in ${s} s.`,
  ending: (s: number) => `Passive ends in ${s} s.`,
  over: 'Passive is off. Players can hurt you again.',
  silent: 'The server did not answer. Try again in a moment.',
} as const

/**
 * @param ask    asks the world (link.ts `passive`): null when it did not answer
 * @param live   whether this page hears the world now
 * @param say    a line for the player
 * @param known  called once, when the server turns out to know of passive mode
 */
export function passiveSwitch(o: {
  ask(what: 'on' | 'off' | 'back'): Promise<PassiveAnswer | null>
  live(): boolean
  say(line: string): void
  known(): void
  prefs: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>
  now(): number
}): PassiveSwitch {
  const read = () => { try { return o.prefs.getItem(KEY) === '1' } catch { return false } }
  let wanted = read(), state: PassiveState = 'off', until = 0, next = 0, busy = false, heard = false
  /** Each choice of the player's makes the answers still on their way old. */
  let choice = 0
  let told = '', missed = 0
  /** Since when the world has said another thing than this. */
  let differs: number | null = null
  const left = () => Math.max(1, Math.ceil((until - o.now()) / 1000))
  const take = (a: PassiveAnswer) => {
    const was = state
    if (a.passive && a.ends) { state = 'ending'; until = o.now() + a.ends * 1000; if (was !== 'ending') o.say(PASSIVE_WORDS.ending(a.ends)) }
    else if (a.passive) { state = 'on'; next = o.now() + AGAIN; if (was !== 'on') o.say(PASSIVE_WORDS.on) }
    else if (wanted && a.wait) { state = 'waiting'; until = o.now() + a.wait * 1000; if (was !== 'waiting') o.say(PASSIVE_WORDS.fight(a.wait)) }
    else { state = 'off'; if (was === 'on' || was === 'ending') o.say(PASSIVE_WORDS.over) }
  }
  const ask = async (aloud: boolean) => {
    const mine = ++choice
    busy = true
    // (To say `off` when nothing is on changes nothing: it asks whether the server knows of this at all.)
    const a = await o.ask(wanted ? 'on' : 'off')
    if (mine !== choice) return
    busy = false
    // (A server too old to know of it never answers: it is asked ever less often.)
    if (!a) { next = o.now() + (heard ? AGAIN : AGAIN * 2 ** Math.min(missed++, 5)); if (aloud) o.say(PASSIVE_WORDS.silent); return }
    missed = 0
    if (!heard) { heard = true; o.known() }
    take(a)
  }
  const self: PassiveSwitch = {
    get state() { return state },
    get seconds() { return state === 'waiting' || state === 'ending' ? left() : 0 },
    get passive() { return state === 'on' || state === 'ending' },
    set(on) {
      // (Asked for before, and never answered: asked again.)
      if (on === wanted && (busy || (on ? state === 'on' || state === 'waiting' : state === 'off' || state === 'ending'))) return
      wanted = on
      try { if (on) o.prefs.setItem(KEY, '1'); else o.prefs.removeItem(KEY) } catch { /* a page that may keep nothing */ }
      if (!on && state === 'waiting') { state = 'off'; choice++; busy = false; return }
      void ask(true)
    },
    back() { if (heard) void o.ask('back') },
    told(is) {
      // (A wait cancelled just as it was over: `on` had been heard, and nobody was left to hear so.)
      if (!heard || busy || is === (state === 'on' ? 1 : state === 'ending' ? 2 : 0)) { differs = null; return }
      differs ??= o.now()
      if (o.now() - differs >= DIFFERS) { differs = null; void ask(false) }
    },
    step() {
      const now = passiveTag(self)
      if (heard && now !== told) { told = now; for (const f of listening) f() }
      if (busy || !o.live()) return
      const t = o.now()
      if (!heard) { if (t >= next) void ask(false) }
      else if ((state === 'waiting' || state === 'ending') && t >= until && t >= next) void ask(false)
      else if (state === 'on' && t >= next) void ask(false)
      else if (state === 'off' && wanted && t >= next) void ask(false)
    },
  }
  return self
}

const listening = new Set<() => void>()
let mine: PassiveSwitch | null = null
/** This page's switch, or null where there is no passive mode. */
export const passiveMode = (): PassiveSwitch | null => mine
export const setPassiveMode = (s: PassiveSwitch | null): void => { mine = s; for (const f of listening) f() }
/** Called when there is a switch, and whenever what its row says changes. */
export const onPassive = (f: () => void): void => { listening.add(f) }
/** What a row says on its right. */
export const passiveTag = (s: PassiveSwitch): string => (s.state === 'waiting' ? `In ${s.seconds} s` : s.state === 'ending' ? `${s.seconds} s left` : s.state === 'on' ? 'On' : 'Off')
