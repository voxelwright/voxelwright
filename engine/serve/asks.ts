// What a world is asked, as its server passes it on, keeps it and says it again (#2877): the shapes that the files of
// this folder share. Types only: `allowed` in protocol.ts makes an ask of a request, and nothing here is in the running server.
import type { Realm, readPillarAsk } from '../page/link.ts'
import type { Controls } from '../page/living/types.ts'
import type { Thing } from '../page/things.ts'
import type { BuiltTag } from '../rules/built.ts'
import type { Vec3 } from '../rules/records.ts'
import type { Hit, Shot } from '../rules/shots.ts'

/** A box of the world's cells: x0, y0, z0, x1, y1, z1, the high corner not filled. */
export type Box = number[]

/** A made thing as a world keeps it (protocol.ts `record`): the page's record without its cells, which are the edit it came with. */
export type ThingKept = Omit<Thing, 'cells' | 'box' | 'controls'> & { controls?: Controls; affordances?: unknown }
/** A made thing as an ask names it: whole, with the edit that is its cells, or its id and what of it is to change. */
export type ThingAsked = Partial<ThingKept> & { id: string; bulletGlass?: unknown }

/** What a world keeps of what its realm is: what a page reads of it, whether it has a director, and which of its rules is its own. */
export type RealmKept = Realm & { director?: boolean; rule?: string }

/** A rule as a world keeps it. */
export interface RuleKept { id: string; name: string; source: string; by: string; /** It is the engine's own. */ given?: boolean }

type Activity = ReturnType<typeof readPillarAsk>
/** What is done to a world. The world does it, and its server keeps it (the log) and says it to every page (an echo). */
export interface Ask {
  /** Who asks. */ by: string
  /** A blast, or a fire lit, at a place and so wide (cells). */ blast?: Vec3; ignite?: Vec3; radius?: number; spark?: boolean
  /** A ball of cells thrown, `speed` in cells a second. */ ball?: { from: Vec3; speed: Vec3; radius: number; kind: number }
  /** Balls and rows of cells (page/edits.ts), the box round them, and the place to ask what they left unheld. */ edit?: number[]; box?: Box; release?: Vec3
  thing?: ThingAsked
  /** The cells of a car the valet brought, as rows: a body's, and no edit of the world. */ cells?: number[]
  /** The id of a made thing that is no more, or that `thing` is made in place of. */ gone?: string
  /** What a page's weapons fired, and whom they met. */ shots?: Shot[]; hits?: Hit[]
  /** A made thing picked up, by its id; put down (`put` is true as it is asked, and the thing's id once it is done: rules/holding.ts), `at` a place if it says one; or thrown, `to` where it goes. */ hold?: string; put?: true | string; at?: Vec3; throw?: boolean; to?: Vec3
  /** A rule put in, or taken out by its id. */ rule?: RuleKept; unrule?: string
  realm?: Partial<RealmKept>
  /** The build of a rule's that the edit is of. */ built?: BuiltTag
  /** The world mended itself: which of its healings this is. */ heal?: string
  /** A world activity: one of the three. */ director?: Extract<Activity, { director: unknown }>['director']; extraction?: Extract<Activity, { extraction: unknown }>['extraction']; minigame?: Extract<Activity, { minigame: unknown }>['minigame']
  /** What it did is told again as the rows it changed. */ restated?: boolean
}

/** A frame of a world's log: 12 bytes of head (its kind, its number and how long it is), then what it holds. */
export type Frame = Buffer
