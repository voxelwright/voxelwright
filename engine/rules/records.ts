// The records the world's process shares with its rules modules (#2877): the people, the living things, and the words
// between them. Types only: world.ts makes the records, and nothing here is in the running world.
import type { CoreExports } from '../page/core-abi.d.ts'
import type { Someone } from '../page/link.ts'
import type { Controls } from '../page/living/types.ts'
import type { Move } from '../page/moves.ts'
import type { Look } from '../page/wear.ts'

export type Vec3 = [number, number, number]
export type Quat = [number, number, number, number]
/** A place on the ground: x and z. */
export type Ground = [number, number]
export interface Pose { at: Vec3; rot: Quat }

/** The core, or a function that gives the one in use: a world may swap its core. */
export type Core = CoreExports
export type CoreNow = () => CoreExports

/** When someone was where they are told to be (sampled.ts `mark`). */
export interface Sampled {
  t: number; n: number; riding: string | null
  x: number; y: number; z: number; yaw: number
  stepped: number; quick: number; before: number; since: number; heard: number; mono: number
}

/** A move a body is in: one of the kept ones by `name`, or its own keys in `data`. */
export interface Moving {
  n: number; since: number; simSince?: number; long: number
  name?: string; data?: Move
  /** It holds its last key, or goes round, until another is given. */ stays?: boolean
  aim?: Vec3; /** Whom it is aimed at, by id. */ aimAt?: string
  /** It is the sitting of whoever rides. */ seat?: boolean
}

/** Someone an actor goes after, or runs from. */
export interface Following { by: string; flee: boolean; keep: number }

/** What a body can do, where a rule changed it (bodies.ts `CAN`). */
export interface Can { pace?: number; jump?: number; climb?: number; fly?: number; fall?: number; down?: Vec3; cling?: boolean }

/** A leap being made: from where to where, how far into it and how long it takes (seconds), and how high it goes. */
export interface Leap { from: Vec3; to: Vec3; t: number; long: number; high: number }
/** A wall being gone up: where its top is stood on. */
export interface Scaling { x: number; y: number; z: number }
/** A fall: the height it ends at, and how fast it goes by now (cells a second). */
export interface Falling { y: number; speed: number }
/** A way that was looked for and not found: to where, until when it is not looked for again, and what stopped it. */
export interface NoWay { to: Ground; until: number; why: string }
/** A place on a way, [x, z]; or [x, z, y] where it is leapt to. `move`: how the core's nav says it is reached, if not on foot. */
export type Waypoint = (Ground | [x: number, z: number, y: number]) & { move?: number }
/** Everyone with a body: someone at a page, someone who took a seat over the API (`seat`), or a rule's actor (`rule`). */
export interface Person {
  by: string; name: string
  at: Vec3; yaw: number
  /** When it was last heard of and last told, ms. */ last: number; told: number
  /** Until when it lies knocked down, and until when it starts at something, by the world's clock (ms). */ down: number; flinch: number
  /** It has no page: the world moves it. */ seat?: boolean
  /** The rule whose actor it is, and the name that rule knows it by. `~`: let go, and on its way back. */ rule?: string; short?: string
  goal?: Ground | null; goalY?: number; reach?: number; path?: Waypoint[] | undefined; pathTo?: Ground; stopped?: string; noWay?: NoWay | undefined
  follow?: Following; pace?: number; can?: Can; aloft?: boolean
  leap?: Leap | undefined; scales?: Scaling | undefined; falls?: Falling | undefined
  /** A resident taken as an actor: its seed, its home and how far along its stride it was. */ was?: number; home?: number[]; stride?: number; back?: number
  look?: Look; skin?: string; skinAt?: number; move?: Moving; act?: Someone['act']; emote?: { n: number; name: string; since: number }
  /** The turn of its body, where a page flies upside down. */ frame?: Quat
  /** The living thing it is on, by id, and the one it was on when its page went. */ riding?: string; lostRide?: string; carried?: boolean
  sampled?: Sampled; seq?: number; lead?: number
  /** Which way it was last struck, and when. */ struck?: { t: number; way: number[] }
  thinking?: unknown; asleep?: boolean; /** It moved in its last step. */ went?: boolean; /** It has left the world. */ gone?: boolean
}
export type Folk = Map<string, Person>

/** A living thing: a made thing with a motor, whose cells are a body the core keeps. */
export interface Living {
  /** The core's body. 0: it sleeps, and has none. */ body: number
  controls: Controls; name: string
  /** Where it is, once the core has said it moved; until then it is where it was `born`. */ pose: Pose | null; born: Pose
  size: number[]; awake: boolean
  /** Its cells as it was made: x0, x1, y, z, kind. */ rows: number[]
  origLow: Vec3; bornLow: Vec3; bornCom: Vec3
  speed?: number; ridden?: number | null
  /** How hard its rider last asked it to go, forward or back. */ asked?: number
  damage: Damage | null; lastDamageSig: string | null; lastDamageCommit: number; damagePending: boolean; lastPhysBits: number
}
/** A car's damage while the world works on it: what `Controls.damage` keeps, and may be changed. */
export type Damage = { -readonly [K in keyof NonNullable<Controls['damage']>]: NonNullable<Controls['damage']>[K] }
/** By their thing's id. */
export type Alive = Map<string, Living>

/** The rule something is asked by or told to. */
export interface RuleRef { id: string; by?: string; name?: string; /** What it last got wrong, shown with the rule. */ error?: string }
/** What a rule asked for, as it came out of its thread: nothing in it is checked yet. */
export type Want = Record<string, unknown>
/** Tells a rule what it got wrong. */
export type Wrong = (why: string) => void

/** Says a body again to every page, as it now is. */
export type TellPerson = (p: Person) => void
/** Says something to the server, for pages. */
export type Post = (m: Record<string, unknown>) => void
/** Something happened that every rule may hear. */
export type Happen = (event: string, e: object) => void
/** One rule hears something. */
export type Hear = (rule: string, event: string, e: object) => void
/** Whether a cell can be stood on or stops what flies. */
export type Solid = (x: number, y: number, z: number) => boolean
/** The kind of a cell, 0 for air. */
export type KindAt = (x: number, y: number, z: number) => number
/** The height of somewhere to stand at (x, z), or null. */
export type Stand = (x: number, z: number) => number | null
