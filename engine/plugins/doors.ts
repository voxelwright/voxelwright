// What a plugin's world side (`world.ts`) is given and may answer with (#2877). plugins.mjs says what each is for.
// Types only: world.mjs makes the doors, and nothing here is in the running world.
import type { built } from '../rules/built.ts'
import type { CoreNow, Folk, Happen, Person, RuleRef, Stand, TellPerson, Vec3, Want, Wrong } from '../rules/records.ts'

/** The first cell a line of sight meets: `at` is null where it meets none. `far` in cells. */
export interface Met { at: number[] | null; kind: number; far: number }

/** The world's doors. `Was` is what the version before this one handed on (`state`). */
export interface World<Was = unknown> {
  builds: ReturnType<typeof built>
  /** The core as it is now: ask each time, never keep it. */ core: CoreNow
  folk: Folk
  /** Where a living thing is, or null. */ living(id: string): Vec3 | null
  /** Whether the world has a rule by this id. */ hasRule(id: string): boolean
  /** The event a rule is answering while its wants are done, and what was said with it. */ during(): string; duringMeta(): { askDepth?: number } | null
  /** How far `look` goes, cells. */ lookRange: number
  /** Cleans what someone wrote, and cuts it to `most` characters. */ text(v: unknown, most: number): string
  tell: TellPerson
  /** Lets a taken resident go. */ release(p: Person): void
  look(from: number[], way: number[]): Met
  stand: Stand
  /** How tall a body is, cells. */ tall: number
  happen: Happen
  hear(rule: string, event: string, e: object, meta?: object): void
  pages: {
    /** This plugin's page side is given it on every page, and on those that come later: the latest wins. */ state(state: unknown): void
    /** Given to the pages that are there now, and kept for nobody. */ once(once: unknown): void
  }
  was: Was | undefined
}

/** What a rule may ask for: `world.<name>({fields})` comes here as `want`, and nothing in it is checked yet. */
export type Does = Record<string, (rule: RuleRef, want: Want, now: number, wrong: Wrong) => void>
/** What a plugin's world side answers with. */
export interface WorldPlugin {
  does?: Does
  /** A rule was taken out: forget what was its. */ dropped?(rule: string): void
  /** What to hand the next version of this plugin. */ state?(): unknown
  /** It is being replaced or taken away: stop its timers. */ close?(): void
  /** The core was swapped for another build: set again what was set in it. */ recored?(): void
}
